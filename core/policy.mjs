import { computeCompactionBenefit, estimatePostCompactTokens } from './cost-model.mjs';
import { forecastRemainingCalls } from './task-forecast.mjs';

const COMPACT_CMD_RE = /^\s*\/compact(?:\s|$)/i;

export function isCompactInput(text) {
  return typeof text === 'string' && COMPACT_CMD_RE.test(text);
}

/**
 * Pure policy state machine (zero I/O) for PreInvocation decisions.
 * Enforces all Phase 0 frozen guards:
 * - S3: pass through /compact commands and active DISPATCHING/PAUSED leases
 * - S5: pre_turn only fires on USER_EXPLICIT|USER_INPUT (never async SYSTEM_MESSAGE)
 * - S9: mid_task blocked whenever active background tasks or subagents exist
 */
export function evaluatePreInvocation({
  config,
  profile,
  telemetry,
  state = {},
  hookInput = {},
  nowMs = Date.now(),
}) {
  const mode = config?.mode || 'auto';
  if (mode === 'off') {
    return { trigger: null, action: 'allow', reason: 'mode_off', metrics: null };
  }

  const invNum = typeof hookInput.invocationNum === 'number' ? hookInput.invocationNum : 0;
  const lastUserInput = typeof hookInput.lastUserInput === 'string' ? hookInput.lastUserInput : '';

  // Active lock / dispatch guard (prevents self-reentrancy while sidecar is compacting/resuming)
  if (
    (state.phase === 'PAUSED' || state.phase === 'DISPATCHING') &&
    Number.isFinite(state.lockExpiresAt) &&
    nowMs < state.lockExpiresAt
  ) {
    return { trigger: null, action: 'allow', reason: 'dispatch_in_flight', metrics: null };
  }

  const n = Number(telemetry?.n) || 0;
  const h = Number(telemetry?.h) || 0;
  const gAvg = Number(telemetry?.gAvg) || 0;
  const lastStepAt = Number(telemetry?.lastStepAt) || 0;
  const idleSec = lastStepAt > 0 ? Math.max(0, Math.round((nowMs - lastStepAt) / 1000)) : 0;
  const isCold = idleSec > profile.ttlSec;

  const kHat = forecastRemainingCalls({
    invocationsEma: state.invocationsEma,
    userInput: lastUserInput,
  });
  const s = estimatePostCompactTokens(n, profile);
  const cost = computeCompactionBenefit({
    n,
    s,
    h,
    hs: profile.hs,
    d: profile.cacheDiscount,
    o: profile.summaryOutputTokens,
    r: profile.outputPriceRatio,
    kHat,
    isCold,
  });
  const projected = Math.round(n + kHat * gAvg);

  const metrics = {
    n,
    h,
    idleSec,
    isCold,
    kHat,
    gAvg,
    projected,
    s,
    hostThreshold: profile.hostThreshold,
    tPre: profile.thresholds.pre,
    tMid: profile.thresholds.mid,
    ...cost,
  };

  if (n < 16000) {
    return { trigger: null, action: 'allow', reason: 'context_too_small', metrics };
  }

  // Cooldown & minimum growth guard since last compaction
  const cooldownMs = Math.max(0, Number(config?.cooldownMinutes ?? 15)) * 60000;
  const minGrowth = Math.max(0, Number(config?.minGrowthTokens ?? 40000));
  const sinceCompactMs =
    Number.isFinite(state.lastCompactionAt) && state.lastCompactionAt > 0
      ? nowMs - state.lastCompactionAt
      : Infinity;
  const growthSinceCompact =
    Number.isFinite(state.lastCompactionTokens) && state.lastCompactionTokens > 0
      ? n - state.lastCompactionTokens
      : Infinity;

  if (sinceCompactMs < cooldownMs && growthSinceCompact < minGrowth) {
    return { trigger: null, action: 'allow', reason: 'cooldown_active', metrics };
  }

  // --- Branch 1: pre_turn (invocationNum === 0) ---
  if (invNum === 0) {
    if (!config?.triggers?.preTurn) {
      return { trigger: null, action: 'allow', reason: 'pre_turn_disabled', metrics };
    }
    // S5 guard: never terminate unconsumed async SYSTEM_MESSAGE (e.g. agentapi wake)
    if (!telemetry?.lastStepIsUserInput) {
      return { trigger: null, action: 'allow', reason: 'not_user_input_step', metrics };
    }
    // S3 guard: never intercept /compact itself
    if (isCompactInput(lastUserInput) || telemetry?.lastUserInputIsCompact) {
      return { trigger: null, action: 'allow', reason: 'compact_command_passthrough', metrics };
    }

    const hitByCost = n >= profile.thresholds.pre && cost.benefit > 0;
    const hitByProjection = projected >= profile.thresholds.mid && n >= profile.thresholds.pre * 0.6;

    if (!hitByCost && !hitByProjection) {
      const reason = n < profile.thresholds.pre ? 'below_pre_threshold' : 'negative_benefit';
      return { trigger: null, action: 'allow', reason, metrics };
    }

    const reason = hitByCost ? 'pre_turn_cost_positive' : 'pre_turn_projected_mid';
    return {
      trigger: 'pre_turn',
      action: mode === 'observe' ? 'observe_only' : 'terminate_and_queue',
      reason,
      metrics,
    };
  }

  // --- Branch 2: mid_task (invocationNum > 0) ---
  if (!config?.triggers?.midTask) {
    return { trigger: null, action: 'allow', reason: 'mid_task_disabled', metrics };
  }
  if (n < profile.thresholds.mid) {
    return { trigger: null, action: 'allow', reason: 'below_mid_threshold', metrics };
  }
  if (telemetry?.hasActiveAsyncWork) {
    return { trigger: null, action: 'allow', reason: 'active_async_work_guard', metrics };
  }

  return {
    trigger: 'mid_task',
    action: mode === 'observe' ? 'observe_only' : 'terminate_and_queue',
    reason: 'mid_task_safety_net',
    metrics,
  };
}
