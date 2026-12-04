const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;

export function detectLang(configLang = 'auto', sampleText = '') {
  if (configLang === 'zh' || configLang === 'en') return configLang;
  if (typeof sampleText === 'string' && CJK_RE.test(sampleText)) return 'zh';
  return 'en';
}

function fmtK(tokens) {
  if (!Number.isFinite(tokens)) return '?';
  return `${Math.round(tokens / 1000)}k`;
}

/**
 * User-visible pause notice injected via errorMessage.userMessage
 * (S2 frozen: never use systemMessage.metadata.user_markdown).
 */
export function formatPauseNotice(lang, { trigger, n, hostThreshold }) {
  const pct =
    Number.isFinite(n) && Number.isFinite(hostThreshold) && hostThreshold > 0
      ? Math.round((n / hostThreshold) * 100)
      : null;
  const stats = pct !== null ? `${fmtK(n)}/${fmtK(hostThreshold)} (${pct}%)` : fmtK(n);

  if (lang === 'zh') {
    if (trigger === 'mid_task') {
      return `⏸ [agy-smart-compact] 上下文已达安全网水位 ${stats}，正在自动压缩并从中断处续跑…`;
    }
    return `⏸ [agy-smart-compact] 上下文已达 ${stats}，正在任务开始前自动压缩并续跑你的请求…`;
  }
  if (trigger === 'mid_task') {
    return `⏸ [agy-smart-compact] Context reached safety net ${stats}; auto-compacting and resuming from checkpoint...`;
  }
  return `⏸ [agy-smart-compact] Context reached ${stats}; auto-compacting before running your request...`;
}

export function formatMediaAttachmentNote(lang, mediaPaths = []) {
  if (!Array.isArray(mediaPaths) || mediaPaths.length === 0) return '';
  const joined = mediaPaths.join(', ');
  if (lang === 'zh') {
    return `（附：压缩前我同时上传了 ${mediaPaths.length} 个图片/附件，请务必先用 read_file 查看后再回答：${joined}）`;
  }
  return `(Attached: I also uploaded ${mediaPaths.length} image/file(s) before compaction; please inspect them with read_file before answering: ${joined})`;
}

export function formatPreTurnCompactTail(lang, singleLineInput, isTruncated, mediaNote = '') {
  const noteSuffix = mediaNote ? ` ${mediaNote}` : '';
  if (lang === 'zh') {
    if (!singleLineInput && mediaNote) {
      return `请先查看压缩前我刚上传的图片/附件并直接处理${noteSuffix}`;
    }
    if (isTruncated || !singleLineInput) {
      return `请继续执行压缩前我最后一条请求（已包含在摘要中）${noteSuffix}`;
    }
    return `以下是压缩前我刚发送的请求原文，请在压缩后直接执行：${singleLineInput}${noteSuffix}`;
  }
  if (!singleLineInput && mediaNote) {
    return `Please inspect and handle the image/file(s) I just uploaded before compaction.${noteSuffix}`;
  }
  if (isTruncated || !singleLineInput) {
    return `Please continue executing my last request before compaction (included in the summary).${noteSuffix}`;
  }
  return `Here is my exact request sent right before compaction; please execute it directly after compacting: ${singleLineInput}${noteSuffix}`;
}

export function formatMidTaskCompactTail(lang, goalSummary, mediaNote = '') {
  const noteSuffix = mediaNote ? ` ${mediaNote}` : '';
  if (lang === 'zh') {
    const suffix = goalSummary ? `当前目标：${goalSummary}` : '';
    return `继续完成压缩前正在进行的任务，从中断处接着做，不要重复已完成的步骤。${suffix}${noteSuffix}`.trim();
  }
  const suffix = goalSummary ? ` Current goal: ${goalSummary}` : '';
  return `Continue completing the in-progress task from where it paused before compaction without repeating finished steps.${suffix}${noteSuffix}`.trim();
}

export function formatFallbackResume(lang, kind, singleLineInput, mediaNote = '') {
  const noteSuffix = mediaNote ? ` ${mediaNote}` : '';
  if (lang === 'zh') {
    if (kind === 'pre_turn' && singleLineInput) {
      return `自动压缩暂未完成，请直接继续执行刚才被暂停的请求：${singleLineInput}${noteSuffix}`;
    }
    return `自动压缩暂未完成，请直接继续执行刚才被暂停的任务。${noteSuffix}`.trim();
  }
  if (kind === 'pre_turn' && singleLineInput) {
    return `Auto-compaction did not complete; please proceed directly with the paused request: ${singleLineInput}${noteSuffix}`;
  }
  return `Auto-compaction did not complete; please continue executing the paused task directly.${noteSuffix}`.trim();
}
