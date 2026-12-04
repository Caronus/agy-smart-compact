/**
 * Deterministic remaining model-call forecast (docs/DESIGN.md §4.4).
 */

export const DEFAULT_INVOCATIONS_EMA = 8;
export const EMA_ALPHA = 0.3;
export const MAX_K_HAT = 60;

const COMPLEX_INTENT_RE =
  /(实现|重构|迁移|批量|全部|修复所有|\bimplement\b|\brefactor\b|\bmigrate\b|\ball\b)/i;

const ACTION_INTENT_RE =
  /(写|改|修|删|跑|运行|测试|提交|推送|启动|执行|安装|同步|创建|新增|开始|继续|进行|补全|排查|调试|清理|整理|部署|\bbuild\b|\bfix\b|\bedit\b|\brun\b|\btest\b|\bpush\b|\bcommit\b|\bstart\b|\bcreate\b|\badd\b|\bupdate\b|\bdeploy\b|\bdebug\b|\bcontinue\b)/i;

const QUESTION_INTENT_RE =
  /([?？]|什么|怎么|如何|为什么|为啥|呢\s*[?？]?$|吗\s*[?？]?$|在哪|哪里|哪儿|哪个|多少|几个|能否|可以吗|是否|是不是|指的是|区别|解释|讲讲|看看|需要.*吗|\bwhat\b|\bwhy\b|\bhow\b|\bwhere\b|\bwhich\b|\bdoes\b|\bexplain\b|\bmean\b)/i;

const REQUEST_TO_ACT_RE =
  /(帮我|请帮|请把|请直接|请先|请[你您]|麻烦|顺便|能不能帮|可不可以帮|可以帮|能否帮|\bplease\b|\bcan you\b|\bcould you\b|\bhelp me\b)/i;

export function updateInvocationsEma(prevEma, observedInvocations) {
  const obs = Number(observedInvocations);
  if (!Number.isFinite(obs) || obs <= 0) {
    return Number.isFinite(prevEma) && prevEma > 0 ? prevEma : DEFAULT_INVOCATIONS_EMA;
  }
  const base = Number.isFinite(prevEma) && prevEma > 0 ? prevEma : DEFAULT_INVOCATIONS_EMA;
  const next = EMA_ALPHA * obs + (1 - EMA_ALPHA) * base;
  return Math.round(next * 100) / 100;
}

function extractUserRequestText(raw) {
  const s = String(raw || '');
  const m = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(s);
  return (m ? m[1] : s).replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '').trim();
}

export function forecastRemainingCalls({ invocationsEma, userInput = '' } = {}) {
  const base =
    Number.isFinite(invocationsEma) && invocationsEma > 0
      ? invocationsEma
      : DEFAULT_INVOCATIONS_EMA;
  const text = extractUserRequestText(typeof userInput === 'string' ? userInput : '');

  const isComplex = COMPLEX_INTENT_RE.test(text);
  const isAction = ACTION_INTENT_RE.test(text);
  const isQuestion = QUESTION_INTENT_RE.test(text);
  const isRequestToAct = isAction && REQUEST_TO_ACT_RE.test(text);

  // Downscale short pure information questions (even if they quote nouns containing action
  // verbs, e.g. "你说的执行口径呢？", "测试结果为什么是0？") unless the user is explicitly
  // requesting an action or complex task.
  if (!isComplex && !isRequestToAct && isQuestion) {
    if (text.length <= 25) {
      return 1;
    }
    if (text.length <= 60) {
      return Math.max(1, Math.min(2, Math.round(base * 0.2)));
    }
  }

  // Downscale tiny non-action conversational replies (e.g. "ok", "好的", "")
  if (!isComplex && !isAction && (text.length === 0 || text.length <= 20)) {
    return Math.max(1, Math.min(2, Math.round(base * 0.25)));
  }

  let factor = 1.0;
  if (text.length > 400) factor *= 1.5;
  if (isComplex) factor *= 1.5;

  return Math.max(1, Math.min(MAX_K_HAT, Math.round(base * factor)));
}
