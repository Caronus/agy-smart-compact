import {
  computeCompactionBenefit,
  computeIdleEdgeExpectedValue,
  estimatePostCompactTokens,
} from './cost-model.mjs';
import { clampThreshold } from './model-profiles.mjs';
import { forecastRemainingCalls } from './task-forecast.mjs';

const COMPACT_CMD_RE = /^\s*\/compact(?:\s|$)/i;

export function isCompactInput(text) {
  return typeof text === 'string' && COMPACT_CMD_RE.test(text);
}

export function isCooldownActive({ config, state = {}, n = 0, nowMs = Date.now() }) {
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
  return sinceCompactMs < cooldownMs && growthSinceCompact < minGrowth;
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
    tEmergency: profile.thresholds.emergency,
    ...cost,
  };

  if (n < 16000) {
    return { trigger: null, action: 'allow', reason: 'context_too_small', metrics };
  }

  const cooldownActive = isCooldownActive({ config, state, n, nowMs });

  // --- Branch 1: pre_turn (invocationNum === 0) ---
  if (invNum === 0) {
    if (cooldownActive) {
      return { trigger: null, action: 'allow', reason: 'cooldown_active', metrics };
    }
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
  const emergencyBypass = n >= profile.thresholds.emergency;
  if (cooldownActive && !emergencyBypass) {
    return { trigger: null, action: 'allow', reason: 'cooldown_active', metrics };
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
    reason: emergencyBypass && cooldownActive ? 'mid_task_emergency_bypass_cooldown' : 'mid_task_safety_net',
    metrics,
  };
}

/**
 * Pure policy state machine (zero I/O) for Stop hook decisions:
 * - turn_end (default OFF, emergency >= 0.95H)
 * - idle_edge (default OFF per Plan A / D11, TTL-edge warm compaction with expected value E > 0)
 */
export function evaluateStop({
  config,
  profile,
  telemetry,
  state = {},
  hookInput = {},
  behavior = null,
  nowMs = Date.now(),
}) {
  const mode = config?.mode || 'auto';
  if (mode === 'off') {
    return { trigger: null, action: 'allow', reason: 'mode_off', metrics: null };
  }

  const terminationReason = typeof hookInput.terminationReason === 'string' ? hookInput.terminationReason : '';
  const fullyIdle = Boolean(hookInput.fullyIdle);

  if (terminationReason === 'TERMINAL_CUSTOM_HOOK') {
    return { trigger: null, action: 'allow', reason: 'custom_hook_termination', metrics: null };
  }
  if (terminationReason !== 'NO_TOOL_CALL' || !fullyIdle) {
    return { trigger: null, action: 'allow', reason: 'not_idle_turn_end', metrics: null };
  }

  if (
    (state.phase === 'PAUSED' || state.phase === 'DISPATCHING') &&
    Number.isFinite(state.lockExpiresAt) &&
    nowMs < state.lockExpiresAt
  ) {
    return { trigger: null, action: 'allow', reason: 'dispatch_in_flight', metrics: null };
  }

  if (telemetry?.compactionDetected) {
    return { trigger: null, action: 'allow', reason: 'compaction_just_occurred', metrics: null };
  }

  const n = Number(telemetry?.n) || 0;
  const h = Number(telemetry?.h) || 0;
  const s = estimatePostCompactTokens(n, profile);
  const pc = Number.isFinite(behavior?.continueAfterTtlProb)
    ? behavior.continueAfterTtlProb
    : Number.isFinite(config?.idleEdge?.defaultContinueProb)
      ? config.idleEdge.defaultContinueProb
      : 0.5;
  const expectedVal = computeIdleEdgeExpectedValue({
    n,
    s,
    hs: profile.hs,
    d: profile.cacheDiscount,
    o: profile.summaryOutputTokens,
    r: profile.outputPriceRatio,
    pc,
  });

  const idleMinRatio = Number.isFinite(config?.idleEdge?.minRatio) ? config.idleEdge.minRatio : 0.50;
  const idleMinThreshold = clampThreshold(profile.hostThreshold * idleMinRatio);

  const metrics = {
    n,
    h,
    s,
    hs: profile.hs,
    pc,
    ttlSec: profile.ttlSec,
    hostThreshold: profile.hostThreshold,
    tIdleEdge: idleMinThreshold,
    tEmergency: profile.thresholds.emergency,
    ...expectedVal,
  };

  if (n < 16000) {
    return { trigger: null, action: 'allow', reason: 'context_too_small', metrics };
  }

  // Priority 1: turn_end emergency mode (default OFF, bypasses cooldown at >= 0.95H)
  if (config?.triggers?.turnEnd) {
    if (n >= profile.thresholds.emergency) {
      return {
        trigger: 'turn_end',
        action: mode === 'observe' ? 'observe_only' : 'queue_only',
        reason: 'turn_end_emergency',
        metrics,
      };
    }
  }

  // Priority 2: optional idle_edge (default OFF per Plan A / D11)
  if (config?.triggers?.idleEdge) {
    if (isCooldownActive({ config, state, n, nowMs })) {
      return { trigger: null, action: 'allow', reason: 'cooldown_active', metrics };
    }
    if (n < idleMinThreshold) {
      return { trigger: null, action: 'allow', reason: 'below_idle_edge_threshold', metrics };
    }
    const minHs = Number.isFinite(config?.idleEdge?.minHs) ? config.idleEdge.minHs : 0.70;
    if ((profile.hs ?? 0) < minHs) {
      return { trigger: null, action: 'allow', reason: 'idle_edge_low_hs', metrics };
    }
    if (expectedVal.expected <= 0) {
      return { trigger: null, action: 'allow', reason: 'idle_edge_negative_expected_value', metrics };
    }

    const marginSec = Number.isFinite(config?.idleEdge?.marginSec) ? config.idleEdge.marginSec : 45;
    const baseAt = Number.isFinite(telemetry?.lastStepAt) && telemetry.lastStepAt > 0 ? telemetry.lastStepAt : nowMs;
    const delaySec = Math.max(10, profile.ttlSec - marginSec);
    const fireAt = baseAt + delaySec * 1000;

    if (fireAt <= nowMs) {
      return { trigger: null, action: 'allow', reason: 'idle_edge_past_ttl', metrics };
    }

    return {
      trigger: 'idle_edge',
      action: mode === 'observe' ? 'observe_only' : 'schedule_timer',
      reason: 'idle_edge_expected_positive',
      fireAt,
      metrics,
    };
  }

  return { trigger: null, action: 'allow', reason: 'stop_no_trigger', metrics };
}
