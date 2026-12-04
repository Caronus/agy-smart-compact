import crypto from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline';

const KEYWORDS = ['CONTEXT_SUMMARY', 'checkpoint', 'summar', 'compact'];

export async function* readSteps(filePath, stats = null) {
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line || !line.trim()) continue;
      try {
        yield JSON.parse(line);
      } catch {
        if (stats) stats.parseErrors = (stats.parseErrors || 0) + 1;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

function extractTextForMeta(content) {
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

export function toRecord(step, { inspectSysKeywords = false } = {}) {
  const source = typeof step?.source === 'string' ? step.source : '';
  const type = typeof step?.type === 'string' ? step.type : '';
  const status = typeof step?.status === 'string' ? step.status : '';
  const t = typeof step?.created_at === 'string' ? Date.parse(step.created_at) : NaN;
  const model = typeof step?.model === 'string' ? step.model : '';
  const inTok = typeof step?.input_tokens === 'number' && Number.isFinite(step.input_tokens) ? step.input_tokens : null;
  const crTok = typeof step?.cache_read_tokens === 'number' && Number.isFinite(step.cache_read_tokens) ? step.cache_read_tokens : null;
  const outTok = typeof step?.output_tokens === 'number' && Number.isFinite(step.output_tokens) ? step.output_tokens : null;
  const n = inTok !== null && crTok !== null ? inTok + crTok : null;
  const toolNames = Array.isArray(step?.tool_calls)
    ? step.tool_calls.map((tc) => (tc && typeof tc.name === 'string' ? tc.name : '')).filter(Boolean)
    : [];
  const isError = status === 'ERROR' || Boolean(step?.error);

  let userInputIsCompact = false;
  let userInputLen = 0;
  if (type === 'USER_INPUT') {
    const txt = extractTextForMeta(step?.content);
    userInputLen = txt.length;
    userInputIsCompact = txt.trimStart().toLowerCase().startsWith('/compact');
  }

  let sysKeywordHits = null;
  if (inspectSysKeywords && type === 'SYSTEM_MESSAGE') {
    const lower = extractTextForMeta(step?.content).toLowerCase();
    sysKeywordHits = {};
    for (const kw of KEYWORDS) {
      sysKeywordHits[kw] = lower.includes(kw.toLowerCase());
    }
  }

  return {
    i: typeof step?.step_index === 'number' ? step.step_index : null,
    source,
    type,
    status,
    t,
    model,
    inTok,
    crTok,
    outTok,
    n,
    toolNames,
    isError,
    userInputIsCompact,
    userInputLen,
    ...(sysKeywordHits ? { sysKeywordHits } : {}),
  };
}

export function hashCid(cid) {
  return crypto.createHash('sha256').update(String(cid)).digest('hex').slice(0, 8);
}

export function quantiles(arr, ps) {
  if (!Array.isArray(arr) || arr.length === 0) return ps.map(() => null);
  const sorted = [...arr].filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return ps.map(() => null);
  return ps.map((p) => {
    if (sorted.length === 1) return sorted[0];
    const idx = p * (sorted.length - 1);
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  });
}
