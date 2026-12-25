import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_CONFIG } from '../core/config.mjs';
import { resolveModelProfile } from '../core/model-profiles.mjs';
import { evaluatePreInvocation, evaluateStop } from '../core/policy.mjs';

const LEGACY_PRE_MID_CONFIG = {
  ...DEFAULT_CONFIG,
  triggers: { ...DEFAULT_CONFIG.triggers, preTurn: true, midTask: true },
  ratios: { pre: 0.50, mid: 0.85 },
};
const profile = resolveModelProfile('gemini-4-neon-high', { config: LEGACY_PRE_MID_CONFIG });
const defaultGeminiProfile = resolveModelProfile('gemini-4-neon-high', { config: DEFAULT_CONFIG });
const defaultClaudeProfile = resolveModelProfile('claude-sonnet-5-5-high', { config: DEFAULT_CONFIG });
const baseNow = Date.parse('2026-12-04T02:00:00Z');

describe('policy state machine', () => {
  it('never intercepts user input or mid-task under v0.2 default config', () => {
    const pre = evaluatePreInvocation({
      config: DEFAULT_CONFIG,
      profile: defaultGeminiProfile,
      telemetry: {
        n: 450000,
        h: 0.99,
        gAvg: 5000,
        lastStepAt: baseNow - 60000,
        lastStepIsUserInput: true,
        lastUserInputIsCompact: false,
        hasActiveAsyncWork: false,
      },
      state: { invocationsEma: 20 },
      hookInput: { invocationNum: 0, lastUserInput: '请重构队列模块' },
      nowMs: baseNow,
    });
    assert.equal(pre.action, 'allow');
    assert.equal(pre.reason, 'pre_turn_disabled');

    const mid = evaluatePreInvocation({
      config: DEFAULT_CONFIG,
      profile: defaultGeminiProfile,
      telemetry: { n: 495000, h: 0.99, gAvg: 5000, hasActiveAsyncWork: false },
      state: {},
      hookInput: { invocationNum: 5 },
      nowMs: baseNow,
    });
    assert.equal(mid.action, 'allow');
    assert.equal(mid.reason, 'mid_task_disabled');
  });

  it('implements v0.2 Scheme A post-turn two-tier presets (balanced 70/85, conservative 80/88, guard 88)', () => {
    // Default conservative preset: 75% (< 80%) -> allow; 82% -> post_turn_idle (13m Gemini / 4m Claude); 89% -> post_turn_immediate (15s)
    const below80 = evaluateStop({
      config: DEFAULT_CONFIG,
      profile: defaultGeminiProfile,
      telemetry: { n: 384000, h: 0.98, lastStepAt: baseNow - 2000 },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      nowMs: baseNow,
    });
    assert.equal(below80.trigger, null);

    const idle82 = evaluateStop({
      config: DEFAULT_CONFIG,
      profile: defaultGeminiProfile,
      telemetry: { n: 420000, h: 0.98, lastStepAt: baseNow - 2000 },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      nowMs: baseNow,
    });
    assert.equal(idle82.trigger, 'post_turn_idle');
    assert.equal(idle82.action, 'schedule_timer');
    // Gemini TTL 900s -> 780s (13 min)
    assert.equal(idle82.fireAt, baseNow - 2000 + 780 * 1000);

    // Claude 5.5 (H = 840k -> 80% = 672k, TTL 300s -> 240s = 4 min)
    const claudeBelow80 = evaluateStop({
      config: DEFAULT_CONFIG,
      profile: defaultClaudeProfile,
      telemetry: { n: 380000, h: 0.95, lastStepAt: baseNow - 1000 },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      nowMs: baseNow,
    });
    assert.equal(claudeBelow80.trigger, null);

    const claudeIdle = evaluateStop({
      config: DEFAULT_CONFIG,
      profile: defaultClaudeProfile, // H = 840k -> 80% = 672k
      telemetry: { n: 680000, h: 0.95, lastStepAt: baseNow - 1000 },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      nowMs: baseNow,
    });
    assert.equal(claudeIdle.trigger, 'post_turn_idle');
    assert.equal(claudeIdle.fireAt, baseNow - 1000 + 240 * 1000);

    const imm89 = evaluateStop({
      config: DEFAULT_CONFIG,
      profile: defaultGeminiProfile, // 88% = 450560
      telemetry: { n: 455000, h: 0.99, lastStepAt: baseNow - 2000 },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      nowMs: baseNow,
    });
    assert.equal(imm89.trigger, 'post_turn_immediate');
    assert.equal(imm89.action, 'schedule_timer');
    assert.equal(imm89.fireAt, baseNow + 15000);

    // Balanced preset: 72% -> post_turn_idle, 86% -> post_turn_immediate
    const balCfg = { ...DEFAULT_CONFIG, preset: 'balanced' };
    const balProfile = resolveModelProfile('gemini-4-neon-high', { config: balCfg });
    const bal72 = evaluateStop({
      config: balCfg,
      profile: balProfile,
      telemetry: { n: 370000, h: 0.98, lastStepAt: baseNow - 1000 },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      nowMs: baseNow,
    });
    assert.equal(bal72.trigger, 'post_turn_idle');

    const bal86 = evaluateStop({
      config: balCfg,
      profile: balProfile,
      telemetry: { n: 440000, h: 0.98, lastStepAt: baseNow - 1000 },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      nowMs: baseNow,
    });
    assert.equal(bal86.trigger, 'post_turn_immediate');

    // Guard preset: 82% -> allow (no idle timer); 89% -> post_turn_immediate
    const guardCfg = { ...DEFAULT_CONFIG, preset: 'guard' };
    const guardProfile = resolveModelProfile('gemini-4-neon-high', { config: guardCfg });
    const guard82 = evaluateStop({
      config: guardCfg,
      profile: guardProfile,
      telemetry: { n: 420000, h: 0.98, lastStepAt: baseNow - 1000 },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      nowMs: baseNow,
    });
    assert.equal(guard82.trigger, null);

    const guard89 = evaluateStop({
      config: guardCfg,
      profile: guardProfile,
      telemetry: { n: 455000, h: 0.98, lastStepAt: baseNow - 1000 },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      nowMs: baseNow,
    });
    assert.equal(guard89.trigger, 'post_turn_immediate');

    // Per-session mute and host fullyIdle authority:
    // - fullyIdle=false blocks with not_idle_turn_end
    // - fullyIdle=true trusts host runtime even if transcript heuristics report stale hasActiveAsyncWork
    const muted = evaluateStop({
      config: DEFAULT_CONFIG,
      profile: defaultGeminiProfile,
      telemetry: { n: 460000, h: 0.98, lastStepAt: baseNow - 1000 },
      state: { autoMuted: true },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      nowMs: baseNow,
    });
    assert.equal(muted.reason, 'session_auto_muted');

    const notFullyIdle = evaluateStop({
      config: DEFAULT_CONFIG,
      profile: defaultGeminiProfile,
      telemetry: { n: 460000, h: 0.98, lastStepAt: baseNow - 1000, hasActiveAsyncWork: true },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: false },
      nowMs: baseNow,
    });
    assert.equal(notFullyIdle.reason, 'not_idle_turn_end');

    const hostIdleOverridesStaleHeuristic = evaluateStop({
      config: DEFAULT_CONFIG,
      profile: defaultGeminiProfile,
      telemetry: { n: 460000, h: 0.98, lastStepAt: baseNow - 1000, hasActiveAsyncWork: true },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      nowMs: baseNow,
    });
    assert.equal(hostIdleOverridesStaleHeuristic.trigger, 'post_turn_immediate');
    assert.equal(hostIdleOverridesStaleHeuristic.action, 'schedule_timer');
  });

  it('triggers opt-in pre_turn when N >= 0.50H and B > 0', () => {
    const res = evaluatePreInvocation({
      config: LEGACY_PRE_MID_CONFIG,
      profile,
      telemetry: {
        n: 280000,
        h: 0.94,
        gAvg: 4000,
        lastStepAt: baseNow - 60000,
        lastStepIsUserInput: true,
        lastUserInputIsCompact: false,
        hasActiveAsyncWork: false,
      },
      state: { invocationsEma: 10 },
      hookInput: { invocationNum: 0, lastUserInput: '请重构队列模块' },
      nowMs: baseNow,
    });
    assert.equal(res.trigger, 'pre_turn');
    assert.equal(res.action, 'terminate_and_queue');
    assert.ok(res.metrics.benefit > 0);
  });

  it('returns observe_only when mode === observe', () => {
    const res = evaluatePreInvocation({
      config: { ...LEGACY_PRE_MID_CONFIG, mode: 'observe' },
      profile,
      telemetry: {
        n: 290000,
        h: 0.94,
        gAvg: 5000,
        lastStepAt: baseNow - 60000,
        lastStepIsUserInput: true,
        lastUserInputIsCompact: false,
        hasActiveAsyncWork: false,
      },
      state: { invocationsEma: 12 },
      hookInput: { invocationNum: 0, lastUserInput: 'refactor all' },
      nowMs: baseNow,
    });
    assert.equal(res.action, 'observe_only');
    assert.equal(res.trigger, 'pre_turn');
  });

  it('passes through /compact commands (S3 guard) and async SYSTEM_MESSAGE steps (S5 guard)', () => {
    const compactRes = evaluatePreInvocation({
      config: LEGACY_PRE_MID_CONFIG,
      profile,
      telemetry: {
        n: 220000,
        h: 0.95,
        gAvg: 5000,
        lastStepAt: baseNow - 10000,
        lastStepIsUserInput: true,
        lastUserInputIsCompact: true,
      },
      state: {},
      hookInput: { invocationNum: 0, lastUserInput: '/compact continue' },
      nowMs: baseNow,
    });
    assert.equal(compactRes.action, 'allow');
    assert.equal(compactRes.reason, 'compact_command_passthrough');

    const asyncRes = evaluatePreInvocation({
      config: LEGACY_PRE_MID_CONFIG,
      profile,
      telemetry: {
        n: 220000,
        h: 0.95,
        gAvg: 5000,
        lastStepAt: baseNow - 10000,
        lastStepIsUserInput: false,
      },
      state: {},
      hookInput: { invocationNum: 0, lastUserInput: 'agentapi wake' },
      nowMs: baseNow,
    });
    assert.equal(asyncRes.action, 'allow');
    assert.equal(asyncRes.reason, 'not_user_input_step');
  });

  it('blocks opt-in mid_task on active async work (S9), /goal stop-hook block (S13), and backoff', () => {
    const blocked = evaluatePreInvocation({
      config: LEGACY_PRE_MID_CONFIG,
      profile,
      telemetry: {
        n: 450000,
        h: 0.95,
        gAvg: 5000,
        lastStepAt: baseNow - 5000,
        lastStepIsUserInput: false,
        hasActiveAsyncWork: true,
      },
      state: {},
      hookInput: { invocationNum: 3 },
      nowMs: baseNow,
    });
    assert.equal(blocked.action, 'allow');
    assert.equal(blocked.reason, 'active_async_work_guard');

    const goalBlocked = evaluatePreInvocation({
      config: LEGACY_PRE_MID_CONFIG,
      profile,
      telemetry: {
        n: 460000,
        h: 0.95,
        gAvg: 5000,
        lastStepAt: baseNow - 5000,
        hasActiveAsyncWork: false,
        stopHookBlockingTermination: true,
      },
      state: {},
      hookInput: { invocationNum: 3 },
      nowMs: baseNow,
    });
    assert.equal(goalBlocked.action, 'allow');
    assert.equal(goalBlocked.reason, 'stop_hook_blocking_guard');

    const backoffBlocked = evaluatePreInvocation({
      config: LEGACY_PRE_MID_CONFIG,
      profile,
      telemetry: { n: 460000, h: 0.95, gAvg: 5000, hasActiveAsyncWork: false },
      state: { midTaskBackoffUntil: baseNow + 60000 },
      hookInput: { invocationNum: 3 },
      nowMs: baseNow,
    });
    assert.equal(backoffBlocked.action, 'allow');
    assert.equal(backoffBlocked.reason, 'mid_task_backoff_active');

    const safe = evaluatePreInvocation({
      config: LEGACY_PRE_MID_CONFIG,
      profile,
      telemetry: {
        n: 450000,
        h: 0.95,
        gAvg: 5000,
        lastStepAt: baseNow - 5000,
        lastStepIsUserInput: false,
        hasActiveAsyncWork: false,
      },
      state: {},
      hookInput: { invocationNum: 3 },
      nowMs: baseNow,
    });
    assert.equal(safe.trigger, 'mid_task');
    assert.equal(safe.action, 'terminate_and_queue');
  });

  it('respects active dispatch lease and cooldown', () => {
    const locked = evaluatePreInvocation({
      config: LEGACY_PRE_MID_CONFIG,
      profile,
      telemetry: { n: 200000, h: 0.95, lastStepIsUserInput: true },
      state: { phase: 'DISPATCHING', lockExpiresAt: baseNow + 60000 },
      hookInput: { invocationNum: 0, lastUserInput: 'go' },
      nowMs: baseNow,
    });
    assert.equal(locked.action, 'allow');
    assert.equal(locked.reason, 'dispatch_in_flight');

    const cooled = evaluatePreInvocation({
      config: LEGACY_PRE_MID_CONFIG,
      profile,
      telemetry: { n: 170000, h: 0.95, lastStepIsUserInput: true },
      state: { lastCompactionAt: baseNow - 60000, lastCompactionTokens: 150000 },
      hookInput: { invocationNum: 0, lastUserInput: 'go' },
      nowMs: baseNow,
    });
    assert.equal(cooled.action, 'allow');
    assert.equal(cooled.reason, 'cooldown_active');
  });
});
