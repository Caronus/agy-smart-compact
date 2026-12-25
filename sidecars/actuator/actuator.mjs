import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordCompactionSample } from '../../core/calibration.mjs';
import { dispatchCompact, getConversationRunState } from '../../core/cdp-client.mjs';
import { loadConfig, resolveDataDir } from '../../core/config.mjs';
import {
  cancelRequest,
  claimRequest,
  completeRequest,
  failRequest,
  listPendingFiles,
  listPendingRequests,
  readPendingPayload,
  recoverProcessing,
  requeueRequest,
} from '../../core/queue.mjs';
import {
  appendDecisionLog,
  hashCid,
  listSessionStateFiles,
  prunePluginData,
  readSessionState,
  writeSessionState,
} from '../../core/state-store.mjs';
import { computeTelemetry } from '../../core/telemetry.mjs';
import { readTranscriptTail } from '../../core/transcript-reader.mjs';
import { startComposerUi } from './composer-ui.mjs';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * S5 frozen contract: run `agentapi send-message` WITHOUT `--as-user` so the conversation
 * preserves its original model and hot KV cache.
 */
export function runFallbackAgentApi(cid, content, { env = process.env, timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    const exe = env.ANTIGRAVITY_AGENTAPI_EXE || 'agentapi';
    const isWin = process.platform === 'win32';
    const cmd = isWin ? 'cmd.exe' : exe;
    const args = isWin
      ? ['/d', '/s', '/c', exe, 'send-message', cid, content]
      : ['send-message', cid, content];

    const t0 = Date.now();
    const child = spawn(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      resolve({ ok: false, exitCode: -1, reason: 'timeout', elapsedMs: Date.now() - t0 });
    }, timeoutMs);

    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, exitCode: -1, reason: err.message, elapsedMs: Date.now() - t0 });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        exitCode: code,
        stdout: stdout.trim().slice(0, 300),
        stderr: stderr.trim().slice(0, 300),
        elapsedMs: Date.now() - t0,
      });
    });
  });
}

async function waitForIdle(cid, { maxWaitMs = 15000, pollMs = 1000, getRunStateImpl = getConversationRunState } = {}) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const rs = await getRunStateImpl(cid);
      if (!rs || rs === 'RUN_STATE_IDLE') return { idle: true, runState: rs || 'UNKNOWN' };
    } catch {
      return { idle: true, runState: 'LS_UNAVAILABLE' };
    }
    await sleep(pollMs);
  }
  return { idle: false, runState: 'TIMEOUT' };
}

/**
 * Poll transcript.jsonl until a new SYSTEM|CHECKPOINT appears after req.stepIdx
 * or context tokens drop below 0.6 * req.contextTokens on the same model.
 */
export async function verifyCompaction(
  req,
  { verifyTimeoutMs = 180000, pollMs = 2000, readTailImpl = readTranscriptTail } = {}
) {
  const deadline = Date.now() + verifyTimeoutMs;
  const baselineIdx = Number.isFinite(req.stepIdx) ? req.stepIdx : -1;
  const baselineN = Number.isFinite(req.contextTokens) ? req.contextTokens : 0;

  while (Date.now() < deadline) {
    const tail = readTailImpl(req.transcriptPath);
    if (tail.exists) {
      const cp = tail.steps.find((s) => s.isCheckpoint && s.i !== null && s.i > baselineIdx);
      if (cp) {
        // Only record postTokens when a post-checkpoint PLANNER_RESPONSE already exists;
        // otherwise telemetry.n still reflects the pre-compact input read by CHECKPOINT itself.
        const postPlanner = [...tail.steps]
          .reverse()
          .find((s) => s.type === 'PLANNER_RESPONSE' && s.i !== null && s.i > cp.i && s.n > 0);
        return {
          verified: true,
          method: 'checkpoint_step',
          checkpointStepIdx: cp.i,
          checkpointHs: cp.n > 0 && cp.crTok !== null ? Math.round((cp.crTok / cp.n) * 10000) / 10000 : null,
          postTokens: postPlanner ? postPlanner.n : null,
        };
      }
      const tel = computeTelemetry(tail.steps);
      if (
        baselineN > 0 &&
        tel.lastStepIdx > baselineIdx &&
        tel.n > 0 &&
        tel.n < baselineN * 0.6 &&
        (!req.model || !tel.model || req.model === tel.model)
      ) {
        return {
          verified: true,
          method: 'token_drop',
          postTokens: tel.n,
        };
      }
    }
    await sleep(pollMs);
  }
  return { verified: false, reason: 'verify_timeout' };
}

const KIND_PRIORITY = {
  pre_turn: 0,
  mid_task: 0,
  turn_end: 1,
  post_turn_immediate: 2,
  post_turn_idle: 3,
  idle_edge: 4,
};

const TIMER_KINDS = new Set(['post_turn_idle', 'post_turn_immediate', 'idle_edge']);
const MID_TASK_TIMEOUT_BACKOFF_MS = 10 * 60 * 1000;

function isUserBusyReason(reason) {
  const r = String(reason || '');
  return r === 'input_not_empty' || r.startsWith('conversation_not_idle:');
}

function isDeferrableBusyReason(reason) {
  const r = String(reason || '');
  return r === 'other_tab_input_not_empty' || r === 'user_active_in_other_tab';
}

/**
 * Recover stale session locks or orphaned TIMER phases (e.g. after a sidecar crash or manual kill).
 */
export function recoverStaleSessions(dataDir, { nowMs = Date.now() } = {}) {
  const pending = listPendingRequests(dataDir);
  const pendingCids = new Set(pending.map((p) => p.payload.cid));
  const pendingTimerIds = new Set(
    pending.filter((p) => TIMER_KINDS.has(p.payload.kind) && p.payload.id).map((p) => p.payload.id)
  );

  let recovered = 0;
  for (const filePath of listSessionStateFiles(dataDir)) {
    const cid = path.basename(filePath, '.json');
    const state = readSessionState(dataDir, cid);
    let dirty = false;

    if (
      (state.phase === 'PAUSED' || state.phase === 'DISPATCHING') &&
      nowMs >= (state.lockExpiresAt || 0) &&
      !pendingCids.has(state.cid)
    ) {
      state.phase = 'IDLE';
      state.lockOwner = null;
      state.lockExpiresAt = 0;
      dirty = true;
    }

    if (state.phase === 'TIMER' && (!state.timerReqId || !pendingTimerIds.has(state.timerReqId))) {
      state.phase = 'IDLE';
      state.timerReqId = null;
      state.timerFireAt = 0;
      state.timerKind = null;
      dirty = true;
    }

    if (dirty) {
      writeSessionState(dataDir, state.cid, state);
      recovered++;
    }
  }
  return recovered;
}

/**
 * Phase 2 / v0.2 pre-dispatch recheck for non-pausing triggers (post_turn_* / idle_edge / turn_end):
 * verify not muted, no new steps occurred, no active async work, not superseded, and host runState is IDLE.
 */
async function recheckNonPausingRequest(req, state, { readTailImpl, getRunStateImpl }) {
  if (state.autoMuted) {
    return { ok: false, reason: 'session_auto_muted' };
  }
  if ((state.phase === 'PAUSED' || state.phase === 'DISPATCHING') && state.lockOwner !== req.id) {
    return { ok: false, reason: 'superseded_by_active_dispatch' };
  }
  if (TIMER_KINDS.has(req.kind) && state.timerReqId && state.timerReqId !== req.id) {
    return { ok: false, reason: 'superseded_by_newer_timer' };
  }
  if (
    Number.isFinite(req.stepIdx) &&
    Number.isFinite(state.lastStepIdx) &&
    state.lastStepIdx > req.stepIdx
  ) {
    return { ok: false, reason: 'new_steps_since_armed' };
  }

  if (req.transcriptPath) {
    const tail = readTailImpl(req.transcriptPath);
    if (tail.exists) {
      const tel = computeTelemetry(tail.steps);
      if (Number.isFinite(req.stepIdx) && tel.lastStepIdx > req.stepIdx) {
        return { ok: false, reason: 'new_steps_since_armed' };
      }
      if (
        tel.compactionDetected ||
        tel.compactedSinceLastPlanner ||
        (Number.isFinite(req.contextTokens) &&
          req.contextTokens > 0 &&
          tel.n > 0 &&
          tel.n < req.contextTokens * 0.6)
      ) {
        return { ok: false, reason: 'already_compacted' };
      }
      if (!state.fullyIdle && tel.hasActiveAsyncWork) {
        return { ok: false, reason: 'active_async_work' };
      }
    }
  }

  try {
    const rs = await getRunStateImpl(req.cid);
    if (rs && rs !== 'RUN_STATE_IDLE') {
      return { ok: false, reason: `conversation_active:${rs}` };
    }
  } catch {
    // LS unavailable: proceed to CDP checks (which still enforce route + empty input)
  }

  return { ok: true };
}

/**
 * Proactively cancel future-scheduled armed timers as soon as the user starts a new turn
 * or mutes the conversation (replaces per-step PreInvocation hook cancellation with zero latency).
 */
export function sweepArmedTimers({ dataDir, nowMs = Date.now(), readTailImpl = readTranscriptTail }) {
  let cancelled = 0;
  for (const filename of listPendingFiles(dataDir)) {
    const req = readPendingPayload(dataDir, filename);
    if (!req || !TIMER_KINDS.has(req.kind)) continue;
    if (!Number.isFinite(req.fireAt) || nowMs >= req.fireAt) continue;

    const state = readSessionState(dataDir, req.cid);
    let cancelReason = null;
    if (state.autoMuted) {
      cancelReason = 'session_auto_muted';
    } else if (state.phase === 'TIMER' && state.timerReqId && state.timerReqId !== req.id) {
      cancelReason = 'superseded_by_newer_timer';
    } else if (Number.isFinite(req.stepIdx) && Number.isFinite(state.lastStepIdx) && state.lastStepIdx > req.stepIdx) {
      cancelReason = 'new_steps_since_armed';
    } else if (req.transcriptPath && fs.existsSync(req.transcriptPath)) {
      try {
        const st = fs.statSync(req.transcriptPath);
        const unchanged =
          st.size === state.lastTranscriptSize &&
          Math.round(st.mtimeMs) === Math.round(state.lastTranscriptMtimeMs);
        if (!unchanged) {
          const tail = readTailImpl(req.transcriptPath);
          if (tail.exists) {
            const tel = computeTelemetry(tail.steps);
            if (tel.compactionDetected || tel.compactedSinceLastPlanner) {
              cancelReason = 'already_compacted';
            } else if (Number.isFinite(req.stepIdx) && tel.lastStepIdx > req.stepIdx) {
              cancelReason = 'new_steps_since_armed';
            }
          }
        }
      } catch {
        // ignore transient read error; recheck will verify at fireAt
      }
    }

    if (!cancelReason) continue;
    const claimed = claimRequest(dataDir, filename);
    if (!claimed) continue;
    cancelRequest(dataDir, filename, { reason: cancelReason });
    const latest = readSessionState(dataDir, req.cid);
    if (latest.phase === 'TIMER' && (!latest.timerReqId || latest.timerReqId === req.id)) {
      latest.phase = 'IDLE';
      latest.timerReqId = null;
      latest.timerFireAt = 0;
      latest.timerKind = null;
      writeSessionState(dataDir, req.cid, latest);
    }
    appendDecisionLog(dataDir, {
      cidHash: hashCid(req.cid),
      hook: 'Actuator',
      trigger: req.kind,
      action: 'cancelled',
      reason: cancelReason,
    });
    cancelled++;
  }
  return cancelled;
}

export async function processClaimedRequest(
  claimed,
  {
    dataDir,
    config,
    dispatchImpl = dispatchCompact,
    getRunStateImpl = getConversationRunState,
    readTailImpl = readTranscriptTail,
    verifyImpl = verifyCompaction,
    fallbackImpl = runFallbackAgentApi,
    idleWaitTimeoutMs = 15000,
    idlePollMs = 1000,
    nowMs = Date.now(),
  }
) {
  const { filename, payload: req } = claimed;
  const cid = req.cid;
  const needsResume = req.kind === 'pre_turn' || req.kind === 'mid_task';

  // Honor scheduled fireAt (for optional idle_edge)
  if (Number.isFinite(req.fireAt) && nowMs < req.fireAt) {
    requeueRequest(dataDir, filename, req);
    return { status: 'deferred' };
  }

  const state = readSessionState(dataDir, cid);

  // Phase 2: recheck idle_edge / turn_end right before taking dispatch lock
  if (!needsResume) {
    const recheck = await recheckNonPausingRequest(req, state, { readTailImpl, getRunStateImpl });
    if (!recheck.ok) {
      if (state.phase === 'TIMER' || state.timerReqId === req.id) {
        state.phase = 'IDLE';
        state.timerReqId = null;
        state.timerFireAt = 0;
        state.timerKind = null;
        writeSessionState(dataDir, cid, state);
      }
      cancelRequest(dataDir, filename, { reason: recheck.reason });
      appendDecisionLog(dataDir, {
        cidHash: hashCid(cid),
        hook: 'Actuator',
        trigger: req.kind,
        action: 'cancelled',
        reason: recheck.reason,
      });
      return { status: 'cancelled', reason: recheck.reason };
    }
  }

  state.phase = 'DISPATCHING';
  state.lockOwner = req.id;
  state.lockExpiresAt = Math.max(state.lockExpiresAt || 0, nowMs + (config.verifyTimeoutSec + 60) * 1000);
  writeSessionState(dataDir, cid, state);

  const idleRes = needsResume
    ? await waitForIdle(cid, { maxWaitMs: idleWaitTimeoutMs, pollMs: idlePollMs, getRunStateImpl })
    : { idle: true, runState: 'RUN_STATE_IDLE' };

  let dispatchRes;
  if (!idleRes.idle) {
    dispatchRes = { ok: false, reason: `wait_idle_failed:${idleRes.runState}` };
  } else {
    try {
      dispatchRes = await dispatchImpl({
        targetCid: cid,
        slashCmd: req.slashCmd || '/compact',
        tailText: req.tailText || '',
        portConfig: config.cdp?.port ?? 'auto',
        dispatchTimeoutMs: (config.cdp?.dispatchTimeoutSec ?? 20) * 1000,
        checkRunState: false,
        yieldIfOtherTabBusy: !needsResume,
      });
    } catch (err) {
      dispatchRes = { ok: false, reason: err?.message || 'dispatch_exception' };
    }
  }

  // Non-pausing triggers defer smoothly when user is actively typing/clicking in another tab
  if (!dispatchRes.ok && !needsResume && isDeferrableBusyReason(dispatchRes.reason)) {
    const maxDeferrals = Math.max(0, Number(config.postTurn?.maxDeferrals ?? 5));
    const deferDelayMs = Math.max(15, Number(config.postTurn?.deferDelaySec ?? 60)) * 1000;
    const nextDeferrals = (req.deferrals || 0) + 1;
    const latest = readSessionState(dataDir, cid);

    if (nextDeferrals <= maxDeferrals) {
      const nextFireAt = nowMs + deferDelayMs;
      const verifyTimeoutMs = Math.max(30, Number(config.verifyTimeoutSec || 180)) * 1000;
      latest.phase = 'TIMER';
      latest.lockOwner = null;
      latest.lockExpiresAt = 0;
      latest.timerReqId = req.id;
      latest.timerFireAt = nextFireAt;
      latest.timerKind = req.kind;
      writeSessionState(dataDir, cid, latest);

      requeueRequest(dataDir, filename, {
        ...req,
        fireAt: nextFireAt,
        deadlineAt: Math.max(req.deadlineAt || 0, nextFireAt + verifyTimeoutMs),
        deferrals: nextDeferrals,
      });
      appendDecisionLog(dataDir, {
        cidHash: hashCid(cid),
        hook: 'Actuator',
        trigger: req.kind,
        action: 'deferred',
        reason: dispatchRes.reason,
        deferrals: nextDeferrals,
        fireAt: nextFireAt,
      });
      return { status: 'deferred', reason: dispatchRes.reason, fireAt: nextFireAt };
    }

    latest.phase = 'IDLE';
    latest.lockOwner = null;
    latest.lockExpiresAt = 0;
    latest.timerReqId = null;
    latest.timerFireAt = 0;
    latest.timerKind = null;
    writeSessionState(dataDir, cid, latest);
    cancelRequest(dataDir, filename, { reason: `max_deferrals_exceeded:${dispatchRes.reason}` });
    appendDecisionLog(dataDir, {
      cidHash: hashCid(cid),
      hook: 'Actuator',
      trigger: req.kind,
      action: 'cancelled',
      reason: `max_deferrals_exceeded:${dispatchRes.reason}`,
    });
    return { status: 'cancelled', reason: 'max_deferrals_exceeded' };
  }

  // Non-pausing triggers (post_turn_* / idle_edge / turn_end) immediately yield if the target conversation is busy
  if (!dispatchRes.ok && !needsResume && isUserBusyReason(dispatchRes.reason)) {
    const latest = readSessionState(dataDir, cid);
    latest.phase = 'IDLE';
    latest.lockOwner = null;
    latest.lockExpiresAt = 0;
    latest.timerReqId = null;
    latest.timerFireAt = 0;
    latest.timerKind = null;
    writeSessionState(dataDir, cid, latest);

    cancelRequest(dataDir, filename, { reason: dispatchRes.reason });
    appendDecisionLog(dataDir, {
      cidHash: hashCid(cid),
      hook: 'Actuator',
      trigger: req.kind,
      action: 'cancelled',
      reason: dispatchRes.reason,
    });
    return { status: 'cancelled', reason: dispatchRes.reason };
  }

  if (dispatchRes.ok) {
    const verifyRes = await verifyImpl(req, {
      verifyTimeoutMs: (config.verifyTimeoutSec ?? 180) * 1000,
      readTailImpl,
    });
    if (verifyRes.verified) {
      const latest = readSessionState(dataDir, cid);
      latest.lastCompactionAt = Date.now();
      latest.lastCompactionPreTokens = req.contextTokens || latest.contextTokens || 0;
      latest.lastCompactionTokens = verifyRes.postTokens || 0;
      latest.contextTokens = verifyRes.postTokens || 0;
      latest.midTaskBackoffUntil = 0;
      latest.phase = 'IDLE';
      latest.lockOwner = null;
      latest.lockExpiresAt = 0;
      latest.timerReqId = null;
      latest.timerFireAt = 0;
      latest.timerKind = null;
      writeSessionState(dataDir, cid, latest);

      completeRequest(dataDir, filename, { dispatch: dispatchRes, verify: verifyRes });
      try {
        recordCompactionSample(dataDir, {
          model: req.model || latest.model,
          preTokens: req.contextTokens,
          postTokens: verifyRes.postTokens || 0,
          checkpointHs: verifyRes.checkpointHs,
          isHostAuto: false,
          nowMs: Date.now(),
        });
      } catch {
        // Calibration is best-effort and must never fail actuation
      }
      appendDecisionLog(dataDir, {
        cidHash: hashCid(cid),
        hook: 'Actuator',
        trigger: req.kind,
        action: 'compacted',
        reason: verifyRes.method,
        postTokens: verifyRes.postTokens ?? null,
        checkpointHs: verifyRes.checkpointHs ?? null,
      });
      return { status: 'completed', dispatchRes, verifyRes };
    }
    dispatchRes = { ok: false, reason: verifyRes.reason || 'verify_failed' };
  }

  // S13 fix: if waitForIdle timed out on mid_task (e.g. /goal Stop hook blocked termination and resumed the agent),
  // the conversation is ALREADY running. Do NOT retry storm or inject fallback wake; apply a 10-min mid_task backoff.
  if (needsResume && req.kind === 'mid_task' && dispatchRes.reason === 'wait_idle_failed:TIMEOUT') {
    const backoffState = readSessionState(dataDir, cid);
    backoffState.phase = 'IDLE';
    backoffState.lockOwner = null;
    backoffState.lockExpiresAt = 0;
    backoffState.timerReqId = null;
    backoffState.timerFireAt = 0;
    backoffState.timerKind = null;
    backoffState.midTaskBackoffUntil = nowMs + MID_TASK_TIMEOUT_BACKOFF_MS;
    writeSessionState(dataDir, cid, backoffState);

    failRequest(dataDir, filename, { reason: dispatchRes.reason, backoffUntil: backoffState.midTaskBackoffUntil });
    appendDecisionLog(dataDir, {
      cidHash: hashCid(cid),
      hook: 'Actuator',
      trigger: req.kind,
      action: 'backed_off',
      reason: dispatchRes.reason,
      backoffUntil: backoffState.midTaskBackoffUntil,
    });
    return { status: 'backed_off', reason: dispatchRes.reason };
  }

  // Retry if attempts remain and before hard deadline
  const baseMaxRetries = Number.isFinite(config.maxRetries) ? config.maxRetries : 1;
  const allowedRetries = needsResume ? baseMaxRetries : Math.min(1, baseMaxRetries);
  if ((req.attempt || 0) < allowedRetries && nowMs < (req.deadlineAt || Infinity)) {
    if (!needsResume) {
      const retryState = readSessionState(dataDir, cid);
      retryState.phase = TIMER_KINDS.has(req.kind) ? 'TIMER' : 'IDLE';
      retryState.lockOwner = null;
      retryState.lockExpiresAt = 0;
      writeSessionState(dataDir, cid, retryState);
    }
    requeueRequest(dataDir, filename, { ...req, attempt: (req.attempt || 0) + 1 });
    appendDecisionLog(dataDir, {
      cidHash: hashCid(cid),
      hook: 'Actuator',
      trigger: req.kind,
      action: 'retry',
      reason: dispatchRes.reason,
      attempt: (req.attempt || 0) + 1,
    });
    return { status: 'retried', reason: dispatchRes.reason };
  }

  // Retries exhausted: release lock FIRST so fallback wake is not blocked
  const finalState = readSessionState(dataDir, cid);
  finalState.phase = 'IDLE';
  finalState.lockOwner = null;
  finalState.lockExpiresAt = 0;
  finalState.timerReqId = null;
  finalState.timerFireAt = 0;
  finalState.timerKind = null;
  writeSessionState(dataDir, cid, finalState);

  let fallbackRes = null;
  if (needsResume && config.fallbackResume !== false) {
    fallbackRes = await fallbackImpl(cid, req.fallbackMessage || 'Please continue the paused task.');
  }

  failRequest(dataDir, filename, { reason: dispatchRes.reason, fallback: fallbackRes });
  appendDecisionLog(dataDir, {
    cidHash: hashCid(cid),
    hook: 'Actuator',
    trigger: req.kind,
    action: fallbackRes?.ok ? 'fallback_resumed' : 'failed',
    reason: dispatchRes.reason,
  });
  return { status: 'failed', reason: dispatchRes.reason, fallbackRes };
}

/**
 * Run one prioritized actuator tick:
 * - Skips future-scheduled idle_edge requests without unnecessary file churn
 * - Processes pausing triggers (pre_turn / mid_task) before turn_end / idle_edge
 */
export async function runActuatorTick({
  dataDir,
  config,
  nowMs = Date.now(),
  dispatchImpl = dispatchCompact,
  getRunStateImpl = getConversationRunState,
  readTailImpl = readTranscriptTail,
  verifyImpl = verifyCompaction,
  fallbackImpl = runFallbackAgentApi,
}) {
  if (!config || config.mode === 'off') return [];

  // Proactively cancel future armed timers if user resumed or muted the conversation
  sweepArmedTimers({ dataDir, nowMs, readTailImpl });

  const ready = [];
  for (const filename of listPendingFiles(dataDir)) {
    const payload = readPendingPayload(dataDir, filename);
    if (!payload) continue;
    if (Number.isFinite(payload.fireAt) && nowMs < payload.fireAt) {
      continue;
    }
    ready.push({ filename, payload });
  }

  ready.sort((a, b) => {
    const pa = KIND_PRIORITY[a.payload.kind] ?? 9;
    const pb = KIND_PRIORITY[b.payload.kind] ?? 9;
    if (pa !== pb) return pa - pb;
    return (a.payload.createdAt || 0) - (b.payload.createdAt || 0);
  });

  const results = [];
  for (const item of ready) {
    const claimed = claimRequest(dataDir, item.filename);
    if (!claimed) continue;
    const res = await processClaimedRequest(claimed, {
      dataDir,
      config,
      nowMs,
      dispatchImpl,
      getRunStateImpl,
      readTailImpl,
      verifyImpl,
      fallbackImpl,
    });
    results.push({ id: claimed.payload.id, kind: claimed.payload.kind, ...res });
  }
  return results;
}

async function runDaemon() {
  const dataDir = resolveDataDir(process.env);
  recoverProcessing(dataDir);
  recoverStaleSessions(dataDir);
  try {
    prunePluginData(dataDir, { retention: loadConfig(dataDir, process.env).retention });
  } catch {
    // Best-effort startup maintenance cleanup
  }
  const composerUi = startComposerUi({
    dataDir,
    env: process.env,
    dispatchImpl: dispatchCompact,
    getRunStateImpl: getConversationRunState,
  });
  const cleanup = () => {
    try {
      composerUi.stop();
    } catch {
      // ignore
    }
  };
  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);

  let busy = false;
  let tickCount = 0;

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const config = loadConfig(dataDir, process.env);
      tickCount++;
      if (tickCount % 3600 === 0) {
        try {
          prunePluginData(dataDir, { retention: config.retention });
        } catch {
          // Best-effort hourly maintenance cleanup
        }
      }
      if (config.mode === 'off') return;
      if (tickCount % 60 === 0) {
        recoverStaleSessions(dataDir);
      }
      await runActuatorTick({ dataDir, config });
    } catch {
      // Keep sidecar alive across transient errors
    } finally {
      busy = false;
    }
  };

  setInterval(tick, 1000);
  await tick();
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  runDaemon();
}
