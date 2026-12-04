import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_CONFIG } from '../core/config.mjs';
import { resolveModelProfile } from '../core/model-profiles.mjs';
import { evaluatePreInvocation } from '../core/policy.mjs';

const profile = resolveModelProfile('gemini-4-neon-high', { config: DEFAULT_CONFIG });
const baseNow = Date.parse('2026-12-04T02:00:00Z');

describe('policy state machine', () => {
  it('triggers pre_turn when N >= 0.50H and B > 0', () => {
    const res = evaluatePreInvocation({
      config: DEFAULT_CONFIG,
      profile,
      telemetry: {
        n: 160000,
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
      config: { ...DEFAULT_CONFIG, mode: 'observe' },
      profile,
      telemetry: {
        n: 180000,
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
      config: DEFAULT_CONFIG,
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
      config: DEFAULT_CONFIG,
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

  it('blocks mid_task when active background task exists (S9) and triggers when safe', () => {
    const blocked = evaluatePreInvocation({
      config: DEFAULT_CONFIG,
      profile,
      telemetry: {
        n: 230000,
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

    const safe = evaluatePreInvocation({
      config: DEFAULT_CONFIG,
      profile,
      telemetry: {
        n: 230000,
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
      config: DEFAULT_CONFIG,
      profile,
      telemetry: { n: 200000, h: 0.95, lastStepIsUserInput: true },
      state: { phase: 'DISPATCHING', lockExpiresAt: baseNow + 60000 },
      hookInput: { invocationNum: 0, lastUserInput: 'go' },
      nowMs: baseNow,
    });
    assert.equal(locked.action, 'allow');
    assert.equal(locked.reason, 'dispatch_in_flight');

    const cooled = evaluatePreInvocation({
      config: DEFAULT_CONFIG,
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
