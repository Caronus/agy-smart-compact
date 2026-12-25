import fs from 'node:fs';

export const DEFAULT_MAX_TAIL_BYTES = 256 * 1024;

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : ''))
      .join('\n');
  }
  if (content && typeof content === 'object') {
    if (typeof content.systemMessage === 'string') return content.systemMessage;
    if (typeof content.text === 'string') return content.text;
  }
  return '';
}

export function extractStepMaxTokenLimit(step) {
  if (!step || typeof step !== 'object') return null;
  const candidates = [
    step.max_token_limit,
    step.maxTokenLimit,
    step.maxContextTokens,
    step.max_context_tokens,
    step.model_config?.max_token_limit,
    step.model_config?.maxTokenLimit,
    step.modelConfig?.max_token_limit,
    step.modelConfig?.maxTokenLimit,
    step.metadata?.maxContextTokens,
    step.metadata?.max_token_limit,
    step.metadata?.maxTokenLimit,
  ];
  for (const c of candidates) {
    const num = typeof c === 'number' ? c : typeof c === 'string' && /^\d+$/.test(c.trim()) ? Number(c.trim()) : NaN;
    if (Number.isFinite(num) && num >= 16000) return Math.round(num);
  }
  return null;
}

const UPLOADED_MEDIA_BLOCK_RE =
  /The user has uploaded \d+ image\(s\):([\s\S]*?)(?:\nYou can embed|\n<\/ADDITIONAL_METADATA>|$)/i;

function extractUserMediaPaths(step, contentText) {
  const out = [];
  const seen = new Set();
  const pushPath = (raw) => {
    if (typeof raw !== 'string') return;
    const cleaned = raw.trim().replace(/^file:\/\/\//i, '');
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push(cleaned);
  };

  if (Array.isArray(step?.media)) {
    for (const item of step.media) {
      if (typeof item === 'string') pushPath(item);
      else if (item && typeof item === 'object') pushPath(item.uri || item.path || item.filePath);
    }
  }

  if (typeof contentText === 'string' && contentText) {
    const block = UPLOADED_MEDIA_BLOCK_RE.exec(contentText);
    if (block && block[1]) {
      for (const line of block[1].split(/\r?\n/)) {
        const m = /^\s*-\s+(.+?)\s*$/.exec(line);
        if (m && m[1]) pushPath(m[1]);
      }
    }
  }
  return out;
}

function unquoteToolArg(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim() || null;
    } catch {
      return trimmed.slice(1, -1).trim() || null;
    }
  }
  return trimmed;
}

export function normalizeStep(step) {
  const source = typeof step?.source === 'string' ? step.source : '';
  const type = typeof step?.type === 'string' ? step.type : '';
  const status = typeof step?.status === 'string' ? step.status : '';
  const t = typeof step?.created_at === 'string' ? Date.parse(step.created_at) : NaN;
  const model = typeof step?.model === 'string' ? step.model : '';
  const inTok =
    typeof step?.input_tokens === 'number' && Number.isFinite(step.input_tokens)
      ? step.input_tokens
      : null;
  const crTok =
    typeof step?.cache_read_tokens === 'number' && Number.isFinite(step.cache_read_tokens)
      ? step.cache_read_tokens
      : null;
  const outTok =
    typeof step?.output_tokens === 'number' && Number.isFinite(step.output_tokens)
      ? step.output_tokens
      : null;
  const n = inTok !== null && crTok !== null ? inTok + crTok : null;
  const toolNames = Array.isArray(step?.tool_calls)
    ? step.tool_calls
        .map((tc) => (tc && typeof tc.name === 'string' ? tc.name : ''))
        .filter(Boolean)
    : [];
  const toolArgs = Array.isArray(step?.tool_calls)
    ? step.tool_calls.map((tc) => ({
        name: typeof tc?.name === 'string' ? tc.name : '',
        recipient: unquoteToolArg(
          typeof tc?.args?.Recipient === 'string'
            ? tc.args.Recipient
            : typeof tc?.arguments?.Recipient === 'string'
              ? tc.arguments.Recipient
              : null
        ),
      }))
    : [];

  const isUserInput = source === 'USER_EXPLICIT' && type === 'USER_INPUT';
  const isCheckpoint = type === 'CHECKPOINT';
  const contentText =
    isUserInput ||
    (source === 'MODEL' && type === 'GENERIC') ||
    (source === 'SYSTEM' && type === 'SYSTEM_MESSAGE')
      ? extractText(step?.content)
      : '';

  const userInputIsCompact = isUserInput && /^\s*\/compact\b/i.test(contentText);
  const mediaPaths = isUserInput ? extractUserMediaPaths(step, contentText) : [];

  return {
    i: typeof step?.step_index === 'number' ? step.step_index : null,
    source,
    type,
    status,
    t: Number.isFinite(t) ? t : null,
    model,
    inTok,
    crTok,
    outTok,
    n,
    toolNames,
    toolArgs,
    isError: status === 'ERROR' || Boolean(step?.error),
    isUserInput,
    isCheckpoint,
    userInputIsCompact,
    userInputLen: isUserInput ? contentText.length : 0,
    mediaPaths,
    maxTokenLimit: extractStepMaxTokenLimit(step),
    contentText,
  };
}

export function statTranscript(filePath) {
  if (!filePath) return null;
  try {
    const st = fs.statSync(filePath);
    return { size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
  } catch {
    return null;
  }
}

/**
 * Bounded synchronous tail read of transcript.jsonl (max 256KB by default).
 * Supports incremental offset, tolerates trailing partial/corrupt JSON lines,
 * and deduplicates steps by step_index.
 */
export function readTranscriptTail(
  filePath,
  { maxBytes = DEFAULT_MAX_TAIL_BYTES, fromOffset = 0 } = {}
) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { exists: false, size: 0, mtimeMs: 0, nextOffset: 0, steps: [], parseErrors: 0 };
  }

  const fd = fs.openSync(filePath, 'r');
  try {
    const st = fs.fstatSync(fd);
    const size = st.size;
    const mtimeMs = Math.floor(st.mtimeMs);
    if (size === 0) {
      return { exists: true, size: 0, mtimeMs, nextOffset: 0, steps: [], parseErrors: 0 };
    }

    const safeFrom = fromOffset > 0 && fromOffset <= size ? fromOffset : 0;
    const windowStart = Math.max(0, size - maxBytes);
    const start = Math.max(safeFrom, windowStart);
    const len = size - start;
    if (len <= 0) {
      return { exists: true, size, mtimeMs, nextOffset: size, steps: [], parseErrors: 0 };
    }

    const buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    const slice = buf.subarray(0, bytesRead);

    let offsetInSlice = 0;
    if (start > 0 && start > safeFrom) {
      // Started mid-line because of maxBytes cap: skip partial first line
      const firstNl = slice.indexOf(0x0a);
      if (firstNl === -1) {
        return { exists: true, size, mtimeMs, nextOffset: start, steps: [], parseErrors: 0 };
      }
      offsetInSlice = firstNl + 1;
    }

    const text = slice.subarray(offsetInSlice).toString('utf8');
    const rawLines = text.split('\n');
    const hasTrailingNewline = text.endsWith('\n');
    const completeCount = hasTrailingNewline ? rawLines.length - 1 : rawLines.length;

    const byIndex = new Map();
    const unindexed = [];
    let parseErrors = 0;
    let consumedComplete = true;

    for (let idx = 0; idx < rawLines.length; idx++) {
      const line = rawLines[idx].replace(/\r$/, '');
      const isLast = idx === rawLines.length - 1;
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        const norm = normalizeStep(parsed);
        if (norm.i !== null) {
          byIndex.set(norm.i, norm);
        } else {
          unindexed.push(norm);
        }
      } catch {
        if (isLast && !hasTrailingNewline) {
          // Incomplete trailing line being written concurrently
          consumedComplete = false;
        } else {
          parseErrors++;
        }
      }
    }

    let nextOffset = start + bytesRead;
    if (!consumedComplete && !hasTrailingNewline) {
      const lastNl = slice.lastIndexOf(0x0a);
      nextOffset = lastNl >= 0 ? start + lastNl + 1 : start;
    }

    const steps = [...byIndex.values()].sort((a, b) => a.i - b.i).concat(unindexed);
    return {
      exists: true,
      size,
      mtimeMs,
      nextOffset,
      steps,
      parseErrors,
      completeLines: completeCount,
    };
  } finally {
    fs.closeSync(fd);
  }
}
