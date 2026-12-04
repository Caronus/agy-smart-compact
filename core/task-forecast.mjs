/**
 * Deterministic remaining model-call forecast (docs/DESIGN.md §4.4).
 */

export const DEFAULT_INVOCATIONS_EMA = 8;
export const EMA_ALPHA = 0.3;
export const MAX_K_HAT = 60;

const COMPLEX_INTENT_RE =
  /(实现|重构|迁移|批量|全部|修复所有|\bimplement\b|\brefactor\b|\bmigrate\b|\ball\b)/i;

export function updateInvocationsEma(prevEma, observedInvocations) {
  const obs = Number(observedInvocations);
  if (!Number.isFinite(obs) || obs <= 0) {
    return Number.isFinite(prevEma) && prevEma > 0 ? prevEma : DEFAULT_INVOCATIONS_EMA;
  }
  const base = Number.isFinite(prevEma) && prevEma > 0 ? prevEma : DEFAULT_INVOCATIONS_EMA;
  const next = EMA_ALPHA * obs + (1 - EMA_ALPHA) * base;
  return Math.round(next * 100) / 100;
}

export function forecastRemainingCalls({ invocationsEma, userInput = '' } = {}) {
  const base =
    Number.isFinite(invocationsEma) && invocationsEma > 0
      ? invocationsEma
      : DEFAULT_INVOCATIONS_EMA;
  const text = typeof userInput === 'string' ? userInput : '';

  let factor = 1.0;
  if (text.length > 400) factor *= 1.5;
  if (COMPLEX_INTENT_RE.test(text)) factor *= 1.5;

  return Math.max(1, Math.min(MAX_K_HAT, Math.round(base * factor)));
}
