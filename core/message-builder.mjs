import {
  detectLang,
  formatFallbackResume,
  formatMediaAttachmentNote,
  formatMidTaskCompactTail,
  formatPreTurnCompactTail,
} from './i18n.mjs';

/**
 * Collapse newlines to ` ⏎ ` and normalize whitespace so Lexical inputs never split or
 * prematurely submit when inserting text via CDP.
 */
export function toSingleLine(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ⏎ ')
    .trim();
}

function sanitizeMediaPaths(mediaPaths) {
  if (!Array.isArray(mediaPaths)) return [];
  const out = [];
  const seen = new Set();
  for (const p of mediaPaths) {
    const cleaned = toSingleLine(String(p || ''));
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

/**
 * Build a structured compact dispatch payload.
 * S3 frozen: CDP MUST insert slashCmd ('/compact'), press Enter (Lexical chip),
 * then insert `' ' + tailText` (if non-empty) and press Enter again.
 */
export function buildCompactMessage({
  kind,
  lastUserInput = '',
  mediaPaths = [],
  lang = 'auto',
  maxRawLen = 3000,
  midGoalMaxLen = 300,
}) {
  const effectiveLang = detectLang(lang, lastUserInput);
  const slashCmd = '/compact';

  if (
    kind === 'idle_edge' ||
    kind === 'turn_end' ||
    kind === 'post_turn_idle' ||
    kind === 'post_turn_immediate'
  ) {
    return { slashCmd, tailText: '', fullText: slashCmd, lang: effectiveLang };
  }

  const single = toSingleLine(lastUserInput);
  const cleanMedia = sanitizeMediaPaths(mediaPaths);
  const mediaNote = formatMediaAttachmentNote(effectiveLang, cleanMedia);

  if (kind === 'mid_task') {
    const goalSummary = single.length > midGoalMaxLen ? single.slice(0, midGoalMaxLen) + '…' : single;
    const tailText = formatMidTaskCompactTail(effectiveLang, goalSummary, mediaNote);
    return {
      slashCmd,
      tailText,
      fullText: `${slashCmd} ${tailText}`,
      lang: effectiveLang,
    };
  }

  // pre_turn
  const isTruncated = (!single && !mediaNote) || single.length > maxRawLen;
  const tailText = formatPreTurnCompactTail(
    effectiveLang,
    isTruncated ? '' : single,
    isTruncated,
    mediaNote
  );
  return {
    slashCmd,
    tailText,
    fullText: `${slashCmd} ${tailText}`,
    lang: effectiveLang,
  };
}

/**
 * Build plain-text fallback message for `agentapi send-message` (without --as-user).
 */
export function buildFallbackMessage({
  kind,
  lastUserInput = '',
  mediaPaths = [],
  lang = 'auto',
  maxRawLen = 1500,
}) {
  const effectiveLang = detectLang(lang, lastUserInput);
  const single = toSingleLine(lastUserInput);
  const cleanMedia = sanitizeMediaPaths(mediaPaths);
  const mediaNote = formatMediaAttachmentNote(effectiveLang, cleanMedia);
  const trimmed = single.length > maxRawLen ? '' : single;
  return formatFallbackResume(effectiveLang, kind, trimmed, mediaNote);
}
