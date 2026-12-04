import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dispatchCompact, getConversationRunState } from '../../core/cdp-client.mjs';
import { loadConfig, resolveDataDir } from '../../core/config.mjs';
import {
  claimRequest,
  completeRequest,
  failRequest,
  listPendingFiles,
  recoverProcessing,
  requeueRequest,
} from '../../core/queue.mjs';
import {
  appendDecisionLog,
  hashCid,
  readSessionState,
  writeSessionState,
} from '../../core/state-store.mjs';
import { computeTelemetry } from '../../core/telemetry.mjs';
import { readTranscriptTail } from '../../core/transcript-reader.mjs';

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
        const tel = computeTelemetry(tail.steps);
        return {
          verified: true,
          method: 'checkpoint_step',
          checkpointStepIdx: cp.i,
          checkpointHs: cp.n > 0 && cp.crTok !== null ? Math.round((cp.crTok / cp.n) * 10000) / 10000 : null,
          postTokens: tel.n,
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

export async function processClaimedRequest(
  claimed,
  {
    dataDir,
    config,
    dispatchImpl = dispatchCompact,
    getRunStateImpl = getConversationRunState,
    verifyImpl = verifyCompaction,
    fallbackImpl = runFallbackAgentApi,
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
  state.phase = 'DISPATCHING';
  state.lockOwner = req.id;
  state.lockExpiresAt = Math.max(state.lockExpiresAt || 0, nowMs + (config.verifyTimeoutSec + 60) * 1000);
  writeSessionState(dataDir, cid, state);

  const idleRes = await waitForIdle(cid, { maxWaitMs: 15000, getRunStateImpl });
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
      });
    } catch (err) {
      dispatchRes = { ok: false, reason: err?.message || 'dispatch_exception' };
    }
  }

  if (dispatchRes.ok) {
    const verifyRes = await verifyImpl(req, {
      verifyTimeoutMs: (config.verifyTimeoutSec ?? 180) * 1000,
    });
    if (verifyRes.verified) {
      const latest = readSessionState(dataDir, cid);
      latest.lastCompactionAt = Date.now();
      latest.lastCompactionTokens = verifyRes.postTokens || 0;
      latest.phase = 'IDLE';
      latest.lockOwner = null;
      latest.lockExpiresAt = 0;
      writeSessionState(dataDir, cid, latest);

      completeRequest(dataDir, filename, { dispatch: dispatchRes, verify: verifyRes });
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

  // Retry if attempts remain and before hard deadline
  const maxRetries = Number.isFinite(config.maxRetries) ? config.maxRetries : 1;
  if ((req.attempt || 0) < maxRetries && Date.now() < (req.deadlineAt || Infinity)) {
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

async function runDaemon() {
  const dataDir = resolveDataDir(process.env);
  recoverProcessing(dataDir);
  let busy = false;

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const config = loadConfig(dataDir, process.env);
      if (config.mode === 'off') return;
      const files = listPendingFiles(dataDir);
      for (const f of files) {
        const claimed = claimRequest(dataDir, f);
        if (!claimed) continue;
        await processClaimedRequest(claimed, { dataDir, config });
      }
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
