import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_CONFIG } from '../core/config.mjs';
import { resolveModelProfile } from '../core/model-profiles.mjs';
import { evaluatePreInvocation, evaluateStop } from '../core/policy.mjs';
import {
  claimRequest,
  enqueueRequest,
  getQueueDirs,
  listPendingFiles,
  listPendingRequests,
  recoverProcessing,
} from '../core/queue.mjs';
import { readSessionState, writeSessionState } from '../core/state-store.mjs';
import { handlePreInvocation } from '../hooks/pre-invocation.mjs';
import { handleStop } from '../hooks/stop.mjs';
import {
  processClaimedRequest,
  recoverStaleSessions,
  runActuatorTick,
} from '../sidecars/actuator/actuator.mjs';

const baseNow = Date.parse('2026-12-04T04:00:00Z');
const geminiProfile = resolveModelProfile('gemini-4-neon-high', { config: DEFAULT_CONFIG });
const claudeProfile = resolveModelProfile('claude-4-sonnet', { config: DEFAULT_CONFIG });

function writeJsonl(filePath, rows) {
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

describe('Phase 2: mid_task safety net & emergency cooldown bypass', () => {
  it('blocks mid_task during cooldown below 0.95H, but bypasses cooldown at >= 0.95H when safe', () => {
    // Gemini H = 512000 -> 0.85H = 435200, 0.95H = 486400
    const recentState = {
      lastCompactionAt: baseNow - 60000, // 1 min ago (< 15 min)
      lastCompactionTokens: 460000, // growth < 40000 even at 490k
    };

    const blockedByCooldown = evaluatePreInvocation({
      config: DEFAULT_CONFIG,
      profile: geminiProfile,
      telemetry: { n: 450000, h: 0.95, gAvg: 5000, hasActiveAsyncWork: false },
      state: recentState,
      hookInput: { invocationNum: 4 },
      nowMs: baseNow,
    });
    assert.equal(blockedByCooldown.action, 'allow');
    assert.equal(blockedByCooldown.reason, 'cooldown_active');

    const emergencyBypass = evaluatePreInvocation({
      config: DEFAULT_CONFIG,
      profile: geminiProfile,
      telemetry: { n: 490000, h: 0.95, gAvg: 5000, hasActiveAsyncWork: false },
      state: recentState,
      hookInput: { invocationNum: 4 },
      nowMs: baseNow,
    });
    assert.equal(emergencyBypass.trigger, 'mid_task');
    assert.equal(emergencyBypass.action, 'terminate_and_queue');
    assert.equal(emergencyBypass.reason, 'mid_task_emergency_bypass_cooldown');

    // Even at >= 0.95H, active background work still blocks mid_task (S9 zero false triggers)
    const blockedByAsync = evaluatePreInvocation({
      config: DEFAULT_CONFIG,
      profile: geminiProfile,
      telemetry: { n: 495000, h: 0.95, gAvg: 5000, hasActiveAsyncWork: true },
      state: recentState,
      hookInput: { invocationNum: 4 },
      nowMs: baseNow,
    });
    assert.equal(blockedByAsync.action, 'allow');
    assert.equal(blockedByAsync.reason, 'active_async_work_guard');
  });

  it('extracts user goal from transcript for mid_task when hookInput.lastUserInput is omitted', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-mid-'));
    try {
      const trPath = path.join(tmp, 'transcript.jsonl');
      writeJsonl(trPath, [
        {
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: new Date(baseNow - 20000).toISOString(),
          content: 'Implement Phase 2 idle_edge and crash recovery',
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(baseNow - 5000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 20000,
          cache_read_tokens: 430000,
          output_tokens: 400,
        },
      ]);

      const out = handlePreInvocation(
        {
          conversationId: 'conv-mid-goal',
          transcriptPath: trPath,
          invocationNum: 3,
          lastUserInput: '', // omitted on invNum > 0
        },
        { dataDir: tmp, config: DEFAULT_CONFIG, nowMs: baseNow }
      );

      assert.equal(out.terminationBehavior, 'terminate');
      const pending = listPendingRequests(tmp, 'conv-mid-goal');
      assert.equal(pending.length, 1);
      assert.equal(pending[0].payload.kind, 'mid_task');
      assert.match(pending[0].payload.tailText, /Implement Phase 2 idle_edge and crash recovery/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Phase 2: Stop policy (idle_edge & turn_end)', () => {
  it('produces zero triggers under default config (idleEdge=false, turnEnd=false)', () => {
    const res = evaluateStop({
      config: DEFAULT_CONFIG,
      profile: geminiProfile,
      telemetry: { n: 255000, h: 0.95, lastStepAt: baseNow - 2000, compactionDetected: false },
      state: {},
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      nowMs: baseNow,
    });
    assert.equal(res.trigger, null);
    assert.equal(res.action, 'allow');
    assert.equal(res.reason, 'stop_no_trigger');
  });

  it('never arms idle_edge or turn_end on TERMINAL_CUSTOM_HOOK or non-idle stop', () => {
    const cfg = {
      ...DEFAULT_CONFIG,
      triggers: { ...DEFAULT_CONFIG.triggers, idleEdge: true, turnEnd: true },
    };
    const r1 = evaluateStop({
      config: cfg,
      profile: geminiProfile,
      telemetry: { n: 255000, h: 0.95, lastStepAt: baseNow - 2000 },
      hookInput: { terminationReason: 'TERMINAL_CUSTOM_HOOK', fullyIdle: true },
      nowMs: baseNow,
    });
    assert.equal(r1.action, 'allow');
    assert.equal(r1.reason, 'custom_hook_termination');

    const r2 = evaluateStop({
      config: cfg,
      profile: geminiProfile,
      telemetry: { n: 255000, h: 0.95, lastStepAt: baseNow - 2000 },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: false },
      nowMs: baseNow,
    });
    assert.equal(r2.action, 'allow');
    assert.equal(r2.reason, 'not_idle_turn_end');
  });

  it('enforces idle_edge minHs, expected value E > 0, and computes TTL - marginSec fireAt', () => {
    const cfg = {
      ...DEFAULT_CONFIG,
      triggers: { ...DEFAULT_CONFIG.triggers, idleEdge: true },
    };

    const lowHs = evaluateStop({
      config: cfg,
      profile: { ...claudeProfile, hs: 0.5 },
      telemetry: { n: 180000, h: 0.95, lastStepAt: baseNow - 5000 },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      behavior: { continueAfterTtlProb: 0.6 },
      nowMs: baseNow,
    });
    assert.equal(lowHs.action, 'allow');
    assert.equal(lowHs.reason, 'idle_edge_low_hs');

    const negE = evaluateStop({
      config: cfg,
      profile: { ...claudeProfile, hs: 0.9 },
      telemetry: { n: 180000, h: 0.95, lastStepAt: baseNow - 5000 },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      behavior: { continueAfterTtlProb: 0.05 }, // almost never continues -> E < 0
      nowMs: baseNow,
    });
    assert.equal(negE.action, 'allow');
    assert.equal(negE.reason, 'idle_edge_negative_expected_value');

    const armed = evaluateStop({
      config: cfg,
      profile: { ...claudeProfile, hs: 0.95 }, // TTL 300s, margin 45s -> +255s
      telemetry: { n: 180000, h: 0.95, lastStepAt: baseNow - 5000 },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      behavior: { continueAfterTtlProb: 0.6 },
      nowMs: baseNow,
    });
    assert.equal(armed.trigger, 'idle_edge');
    assert.equal(armed.action, 'schedule_timer');
    assert.equal(armed.fireAt, baseNow - 5000 + (300 - 45) * 1000);
    assert.ok(armed.metrics.expected > 0);
  });

  it('triggers turn_end emergency mode only when enabled and N >= 0.95H', () => {
    const cfg = {
      ...DEFAULT_CONFIG,
      triggers: { ...DEFAULT_CONFIG.triggers, turnEnd: true },
    };

    const below = evaluateStop({
      config: cfg,
      profile: geminiProfile, // 0.95H = 486400
      telemetry: { n: 480000, h: 0.95, lastStepAt: baseNow - 2000 },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      nowMs: baseNow,
    });
    assert.equal(below.trigger, null);

    const hit = evaluateStop({
      config: cfg,
      profile: geminiProfile,
      telemetry: { n: 490000, h: 0.95, lastStepAt: baseNow - 2000 },
      hookInput: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      nowMs: baseNow,
    });
    assert.equal(hit.trigger, 'turn_end');
    assert.equal(hit.action, 'queue_only');
    assert.equal(hit.reason, 'turn_end_emergency');
  });
});

describe('Phase 2: End-to-end Stop -> PreInvocation cancel -> Actuator recheck & recovery', () => {
  it('100% cancels armed idle_edge timer when user returns before fireAt (both allow and pre_turn handoff)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-idle-cancel-'));
    try {
      const trPath = path.join(tmp, 'transcript.jsonl');
      // N = 265000 (>= 0.50H = 256000) -> arms idle_edge
      writeJsonl(trPath, [
        {
          step_index: 10,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(baseNow - 2000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 13000,
          cache_read_tokens: 252000,
          output_tokens: 300,
        },
      ]);

      const cfg = {
        ...DEFAULT_CONFIG,
        triggers: { ...DEFAULT_CONFIG.triggers, idleEdge: true },
      };

      // Quick Q&A session (invocationsEma = 1): short follow-up has benefit < 0 for pre_turn
      writeSessionState(tmp, 'conv-timer-1', { invocationsEma: 1 });

      // Step 1: Stop arms idle_edge
      handleStop(
        {
          conversationId: 'conv-timer-1',
          transcriptPath: trPath,
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
        },
        { dataDir: tmp, config: cfg, nowMs: baseNow }
      );

      assert.equal(listPendingRequests(tmp, 'conv-timer-1').length, 1);
      assert.equal(listPendingRequests(tmp, 'conv-timer-1')[0].payload.kind, 'idle_edge');
      const stArmed = readSessionState(tmp, 'conv-timer-1');
      assert.equal(stArmed.phase, 'TIMER');
      assert.ok(stArmed.timerFireAt > baseNow);

      // Step 2a: User returns before fireAt with a tiny follow-up (pre_turn benefit <= 0 -> allow)
      writeJsonl(trPath, [
        {
          step_index: 10,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(baseNow - 2000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 13000,
          cache_read_tokens: 252000,
          output_tokens: 300,
        },
        {
          step_index: 11,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: new Date(baseNow + 30000).toISOString(),
          content: 'ok',
        },
      ]);

      const outAllow = handlePreInvocation(
        {
          conversationId: 'conv-timer-1',
          transcriptPath: trPath,
          invocationNum: 0,
          lastUserInput: 'ok',
        },
        { dataDir: tmp, config: cfg, nowMs: baseNow + 30000 }
      );

      assert.deepEqual(outAllow, {});
      assert.equal(listPendingRequests(tmp, 'conv-timer-1').length, 0);
      const stAfter = readSessionState(tmp, 'conv-timer-1');
      assert.equal(stAfter.phase, 'IDLE');
      assert.equal(stAfter.timerReqId, null);

      // Step 2b: Re-arm idle_edge (multi-step session), then user returns with a heavy task -> cancels idle_edge & replaces with pre_turn
      writeSessionState(tmp, 'conv-timer-1', { ...stAfter, invocationsEma: 8 });
      handleStop(
        {
          conversationId: 'conv-timer-1',
          transcriptPath: trPath,
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
        },
        { dataDir: tmp, config: cfg, nowMs: baseNow + 35000 }
      );
      assert.equal(listPendingRequests(tmp, 'conv-timer-1')[0].payload.kind, 'idle_edge');

      writeJsonl(trPath, [
        {
          step_index: 10,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(baseNow - 2000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 13000,
          cache_read_tokens: 252000,
          output_tokens: 300,
        },
        {
          step_index: 12,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: new Date(baseNow + 60000).toISOString(),
          content: '请重构整个队列和重试状态机并补充全部集成测试',
        },
      ]);

      const outPreTurn = handlePreInvocation(
        {
          conversationId: 'conv-timer-1',
          transcriptPath: trPath,
          invocationNum: 0,
          lastUserInput: '请重构整个队列和重试状态机并补充全部集成测试',
        },
        { dataDir: tmp, config: cfg, nowMs: baseNow + 60000 }
      );

      assert.equal(outPreTurn.terminationBehavior, 'terminate');
      const remaining = listPendingRequests(tmp, 'conv-timer-1');
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0].payload.kind, 'pre_turn');
      assert.equal(readSessionState(tmp, 'conv-timer-1').phase, 'PAUSED');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('actuator cancels idle_edge at fireAt when transcript has new steps or input box is non-empty', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-idle-recheck-'));
    try {
      const trPath = path.join(tmp, 'transcript.jsonl');
      // Transcript already advanced to step 12 after armed step 10
      writeJsonl(trPath, [
        {
          step_index: 12,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: new Date(baseNow).toISOString(),
          content: 'new turn',
        },
      ]);

      writeSessionState(tmp, 'conv-recheck-1', { phase: 'TIMER', timerReqId: 'req_idle_1', lastStepIdx: 10 });
      enqueueRequest(tmp, {
        id: 'req_idle_1',
        cid: 'conv-recheck-1',
        kind: 'idle_edge',
        transcriptPath: trPath,
        stepIdx: 10,
        contextTokens: 170000,
        fireAt: baseNow - 1000,
        deadlineAt: baseNow + 60000,
      });

      let dispatchCalled = false;
      let fallbackCalled = false;
      const claimed1 = claimRequest(tmp, listPendingFiles(tmp)[0]);
      const res1 = await processClaimedRequest(claimed1, {
        dataDir: tmp,
        config: DEFAULT_CONFIG,
        nowMs: baseNow,
        getRunStateImpl: async () => 'RUN_STATE_IDLE',
        dispatchImpl: async () => {
          dispatchCalled = true;
          return { ok: true };
        },
        fallbackImpl: async () => {
          fallbackCalled = true;
          return { ok: true };
        },
      });
      assert.equal(res1.status, 'cancelled');
      assert.equal(res1.reason, 'new_steps_since_armed');
      assert.equal(dispatchCalled, false);
      assert.equal(fallbackCalled, false);
      assert.equal(readSessionState(tmp, 'conv-recheck-1').phase, 'IDLE');

      // Case 2: No new steps, but user is typing (CDP returns input_not_empty) -> cancel, no retry, no fallback
      writeJsonl(trPath, [
        {
          step_index: 10,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(baseNow - 900000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 10000,
          cache_read_tokens: 160000,
        },
      ]);
      writeSessionState(tmp, 'conv-recheck-2', { phase: 'TIMER', timerReqId: 'req_idle_2', lastStepIdx: 10 });
      enqueueRequest(tmp, {
        id: 'req_idle_2',
        cid: 'conv-recheck-2',
        kind: 'idle_edge',
        transcriptPath: trPath,
        stepIdx: 10,
        contextTokens: 170000,
        fireAt: baseNow - 1000,
        deadlineAt: baseNow + 60000,
      });

      const claimed2 = claimRequest(tmp, listPendingFiles(tmp)[0]);
      const res2 = await processClaimedRequest(claimed2, {
        dataDir: tmp,
        config: DEFAULT_CONFIG,
        nowMs: baseNow,
        getRunStateImpl: async () => 'RUN_STATE_IDLE',
        dispatchImpl: async () => ({ ok: false, reason: 'input_not_empty' }),
        fallbackImpl: async () => {
          fallbackCalled = true;
          return { ok: true };
        },
      });
      assert.equal(res2.status, 'cancelled');
      assert.equal(res2.reason, 'input_not_empty');
      assert.equal(fallbackCalled, false);
      assert.equal(listPendingFiles(tmp).length, 0); // NOT retried
      assert.equal(readSessionState(tmp, 'conv-recheck-2').phase, 'IDLE');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('recovers stale locks/timers, prioritizes pausing triggers in tick, and 100% falls back on CDP faults', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-recover-'));
    try {
      // Stale expired PAUSED lock & orphaned TIMER
      writeSessionState(tmp, 'conv-stale-lock', {
        phase: 'DISPATCHING',
        lockOwner: 'dead_req',
        lockExpiresAt: baseNow - 5000,
      });
      writeSessionState(tmp, 'conv-orphan-timer', {
        phase: 'TIMER',
        timerReqId: 'missing_timer',
        timerFireAt: baseNow + 60000,
      });
      writeSessionState(tmp, 'conv-active-lock', {
        phase: 'PAUSED',
        lockOwner: 'live_req',
        lockExpiresAt: baseNow + 60000,
      });

      const recovered = recoverStaleSessions(tmp, { nowMs: baseNow });
      assert.equal(recovered, 2);
      assert.equal(readSessionState(tmp, 'conv-stale-lock').phase, 'IDLE');
      assert.equal(readSessionState(tmp, 'conv-orphan-timer').phase, 'IDLE');
      assert.equal(readSessionState(tmp, 'conv-active-lock').phase, 'PAUSED');

      // Priority tick + deferred future timer + fault injection -> 100% fallback for pre_turn/mid_task
      const trPath = path.join(tmp, 'tr.jsonl');
      writeJsonl(trPath, [
        {
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(baseNow - 2000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 10000,
          cache_read_tokens: 240000,
        },
      ]);

      enqueueRequest(tmp, {
        id: 'req_future_idle',
        cid: 'conv-future',
        kind: 'idle_edge',
        transcriptPath: trPath,
        stepIdx: 5,
        contextTokens: 250000,
        fireAt: baseNow + 60000, // future -> must stay untouched
        deadlineAt: baseNow + 240000,
      });
      enqueueRequest(tmp, {
        id: 'req_turn_end',
        cid: 'conv-te',
        kind: 'turn_end',
        transcriptPath: trPath,
        stepIdx: 5,
        contextTokens: 250000,
        attempt: 1, // exhausted
        deadlineAt: baseNow + 60000,
      });
      enqueueRequest(tmp, {
        id: 'req_mid_fault',
        cid: 'conv-mid',
        kind: 'mid_task',
        transcriptPath: trPath,
        stepIdx: 5,
        contextTokens: 250000,
        attempt: 1, // exhausted
        fallbackMessage: 'resume mid_task after CDP fault',
        deadlineAt: baseNow + 60000,
      });

      const processedOrder = [];
      const fallbackCalls = [];
      const results = await runActuatorTick({
        dataDir: tmp,
        config: { ...DEFAULT_CONFIG, maxRetries: 1, fallbackResume: true },
        nowMs: baseNow,
        getRunStateImpl: async () => 'RUN_STATE_IDLE',
        dispatchImpl: async ({ targetCid }) => {
          processedOrder.push(targetCid);
          if (targetCid === 'conv-mid') {
            throw new Error('ECONNREFUSED 127.0.0.1:59999');
          }
          return { ok: false, reason: 'input_not_unique:0' };
        },
        fallbackImpl: async (cid, msg) => {
          // Verify lock was already released BEFORE fallback runs
          assert.equal(readSessionState(tmp, cid).phase, 'IDLE');
          fallbackCalls.push({ cid, msg });
          return { ok: true, exitCode: 0 };
        },
      });

      // mid_task processed BEFORE turn_end; future idle_edge left untouched in pending
      assert.deepEqual(processedOrder, ['conv-mid', 'conv-te']);
      assert.equal(results.length, 2);
      // Only mid_task gets fallback resume; turn_end MUST NOT get fallback resume
      assert.deepEqual(fallbackCalls, [{ cid: 'conv-mid', msg: 'resume mid_task after CDP fault' }]);
      assert.equal(listPendingRequests(tmp).length, 1);
      assert.equal(listPendingRequests(tmp)[0].payload.id, 'req_future_idle');
      assert.equal(fs.readdirSync(getQueueDirs(tmp).failed).length, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('completes idle_edge cleanly when idle, retries once on transient failure without fallback, and deduplicates turn_end', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-idle-ok-'));
    try {
      const trPath = path.join(tmp, 'tr.jsonl');
      writeJsonl(trPath, [
        {
          step_index: 20,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(baseNow - 2000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 25000,
          cache_read_tokens: 470000,
        },
      ]);

      // turn_end deduplication & observe mode check
      const obsCfg = {
        ...DEFAULT_CONFIG,
        mode: 'observe',
        triggers: { ...DEFAULT_CONFIG.triggers, idleEdge: true, turnEnd: true },
      };
      handleStop(
        {
          conversationId: 'conv-obs',
          transcriptPath: trPath,
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
        },
        { dataDir: tmp, config: obsCfg, nowMs: baseNow }
      );
      assert.equal(listPendingRequests(tmp, 'conv-obs').length, 0);

      const teCfg = {
        ...DEFAULT_CONFIG,
        triggers: { ...DEFAULT_CONFIG.triggers, turnEnd: true },
      };
      handleStop(
        { conversationId: 'conv-dedup', transcriptPath: trPath, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
        { dataDir: tmp, config: teCfg, nowMs: baseNow }
      );
      handleStop(
        { conversationId: 'conv-dedup', transcriptPath: trPath, terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
        { dataDir: tmp, config: teCfg, nowMs: baseNow + 1000 }
      );
      const dedupList = listPendingRequests(tmp, 'conv-dedup');
      assert.equal(dedupList.length, 1);
      assert.equal(dedupList[0].payload.kind, 'turn_end');
      assert.equal(dedupList[0].payload.tailText, '');

      // idle_edge happy path: pure /compact dispatched & verified
      writeSessionState(tmp, 'conv-idle-ok', { phase: 'TIMER', timerReqId: 'req_ok', lastStepIdx: 20 });
      enqueueRequest(tmp, {
        id: 'req_ok',
        cid: 'conv-idle-ok',
        kind: 'idle_edge',
        transcriptPath: trPath,
        stepIdx: 20,
        contextTokens: 255000,
        slashCmd: '/compact',
        tailText: '',
        fireAt: baseNow - 500,
        deadlineAt: baseNow + 60000,
      });

      let dispatchedArgs = null;
      const okClaim = claimRequest(
        tmp,
        listPendingRequests(tmp, 'conv-idle-ok')[0].filename
      );
      const okRes = await processClaimedRequest(okClaim, {
        dataDir: tmp,
        config: DEFAULT_CONFIG,
        nowMs: baseNow,
        getRunStateImpl: async () => 'RUN_STATE_IDLE',
        dispatchImpl: async (args) => {
          dispatchedArgs = args;
          return { ok: true, method: 'enter_twice' };
        },
        verifyImpl: async () => ({ verified: true, method: 'checkpoint_step', postTokens: 22000, checkpointHs: 0.94 }),
      });
      assert.equal(okRes.status, 'completed');
      assert.equal(dispatchedArgs.slashCmd, '/compact');
      assert.equal(dispatchedArgs.tailText, '');
      const okState = readSessionState(tmp, 'conv-idle-ok');
      assert.equal(okState.phase, 'IDLE');
      assert.equal(okState.timerReqId, null);
      assert.equal(okState.lastCompactionTokens, 22000);

      // idle_edge retry once then fail WITHOUT fallback
      writeSessionState(tmp, 'conv-idle-fail', { phase: 'TIMER', timerReqId: 'req_fail', lastStepIdx: 20 });
      enqueueRequest(tmp, {
        id: 'req_fail',
        cid: 'conv-idle-fail',
        kind: 'idle_edge',
        transcriptPath: trPath,
        stepIdx: 20,
        contextTokens: 255000,
        fireAt: baseNow - 500,
        deadlineAt: baseNow + 60000,
      });

      let fallbackInvoked = false;
      const fClaim1 = claimRequest(tmp, listPendingRequests(tmp, 'conv-idle-fail')[0].filename);
      const rTry1 = await processClaimedRequest(fClaim1, {
        dataDir: tmp,
        config: { ...DEFAULT_CONFIG, maxRetries: 3 }, // idle_edge caps retries at 1
        nowMs: baseNow,
        getRunStateImpl: async () => 'RUN_STATE_IDLE',
        dispatchImpl: async () => ({ ok: false, reason: 'cdp_disconnected' }),
        fallbackImpl: async () => {
          fallbackInvoked = true;
          return { ok: true };
        },
      });
      assert.equal(rTry1.status, 'retried');
      assert.equal(readSessionState(tmp, 'conv-idle-fail').phase, 'TIMER');

      const fClaim2 = claimRequest(tmp, listPendingRequests(tmp, 'conv-idle-fail')[0].filename);
      const rTry2 = await processClaimedRequest(fClaim2, {
        dataDir: tmp,
        config: { ...DEFAULT_CONFIG, maxRetries: 3 },
        nowMs: baseNow + 5000,
        getRunStateImpl: async () => 'RUN_STATE_IDLE',
        dispatchImpl: async () => ({ ok: false, reason: 'cdp_disconnected' }),
        fallbackImpl: async () => {
          fallbackInvoked = true;
          return { ok: true };
        },
      });
      assert.equal(rTry2.status, 'failed');
      assert.equal(fallbackInvoked, false);
      assert.equal(readSessionState(tmp, 'conv-idle-fail').phase, 'IDLE');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
