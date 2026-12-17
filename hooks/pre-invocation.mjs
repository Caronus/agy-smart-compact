import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTranscriptUnchanged, runHook } from './_run.mjs';
import { recordBehaviorSample, recordCompactionSample, recordObservedHostThreshold } from '../core/calibration.mjs';
import { buildCompactMessage, buildFallbackMessage } from '../core/message-builder.mjs';
import { getSessionReportedMaxTokens, loadLearnedModels, resolveModelProfile } from '../core/model-profiles.mjs';
import { evaluatePreInvocation } from '../core/policy.mjs';
import { cancelPendingRequests, enqueueRequest } from '../core/queue.mjs';
import {
  appendDecisionLog,
  hashCid,
  hashText,
  readSessionState,
  writeSessionState,
} from '../core/state-store.mjs';
import { computeTelemetry } from '../core/telemetry.mjs';
import { readTranscriptTail } from '../core/transcript-reader.mjs';

const NON_PAUSING_KINDS = ['post_turn_idle', 'post_turn_immediate', 'idle_edge', 'turn_end'];

export function handlePreInvocation(input, { dataDir, config, nowMs = Date.now() }) {
  if (!config) return {};

  const cid = typeof input?.conversationId === 'string' ? input.conversationId : '';
  const transcriptPath = typeof input?.transcriptPath === 'string' ? input.transcriptPath : '';
  if (!cid || !transcriptPath) return {};

  const state = readSessionState(dataDir, cid);
  const invNum = typeof input?.invocationNum === 'number' ? input.invocationNum : 0;

  if (config.mode === 'off') {
    if (invNum > 0 || isTranscriptUnchanged(state, transcriptPath)) return {};
    const tailOff = readTranscriptTail(transcriptPath);
    if (!tailOff.exists) return {};
    const telOff = computeTelemetry(tailOff.steps, state);
    const modelOff = telOff.model || state.model || (typeof input?.modelName === 'string' ? input.modelName : '');
    const reportedOff = telOff.reportedMaxTokens ?? getSessionReportedMaxTokens(state, modelOff);
    const reportedOffModel =
      telOff.reportedMaxTokens !== null
        ? telOff.reportedMaxTokensModel || modelOff
        : reportedOff !== null
          ? state.reportedMaxTokensModel || modelOff
          : '';
    if (telOff.reportedMaxTokens !== null && modelOff) {
      try {
        recordObservedHostThreshold(dataDir, {
          model: modelOff,
          maxTokens: telOff.reportedMaxTokens,
          source: 'transcript',
          nowMs,
        });
      } catch {
        // Best-effort host limit persistence
      }
    }
    const nextOff = {
      ...state,
      model: modelOff,
      lastStepIdx: telOff.lastStepIdx,
      lastOffset: tailOff.nextOffset,
      lastTranscriptSize: tailOff.size,
      lastTranscriptMtimeMs: tailOff.mtimeMs,
      contextTokens: telOff.n,
      hitRate: telOff.h,
      gAvg: telOff.gAvg,
      lastStepAt: telOff.lastStepAt,
      reportedMaxTokens: reportedOff,
      reportedMaxTokensModel: reportedOffModel,
    };
    if (telOff.compactionDetected) {
      nextOff.lastCompactionAt = telOff.lastCheckpointAt || telOff.lastEventAt || nowMs;
      nextOff.lastCompactionPreTokens = telOff.lastCheckpointPreTokens || state.contextTokens || 0;
      nextOff.lastCompactionTokens = telOff.n;
    } else if (state.lastCompactionAt > 0 && state.lastCompactionTokens === 0 && telOff.n > 0 && !telOff.compactedSinceLastPlanner) {
      nextOff.lastCompactionTokens = telOff.n;
    }
    writeSessionState(dataDir, cid, nextOff);
    return {};
  }

  // Cancel any armed post_turn / idle_edge / turn_end timer when user returns before fireAt
  let timerCancelled = false;
  if (state.phase === 'TIMER' || invNum === 0) {
    const cancelRes = cancelPendingRequests(dataDir, cid, { kinds: NON_PAUSING_KINDS });
    if (cancelRes.cancelledCount > 0 || state.phase === 'TIMER') {
      timerCancelled = true;
      state.phase = 'IDLE';
      state.timerReqId = null;
      state.timerFireAt = 0;
      state.timerKind = null;
      appendDecisionLog(dataDir, {
        cidHash: hashCid(cid),
        hook: 'PreInvocation',
        invNum,
        action: 'cancelled_timer',
        reason: 'user_returned_before_fire_at',
        cancelledCount: cancelRes.cancelledCount,
      });
    }
  }

  // D12 fast gate: if transcript stat is unchanged and we are not at turn start, skip full parse
  if (!timerCancelled && invNum > 0 && isTranscriptUnchanged(state, transcriptPath)) {
    return {};
  }

  const tail = readTranscriptTail(transcriptPath);
  if (!tail.exists) {
    if (timerCancelled) writeSessionState(dataDir, cid, state);
    return {};
  }

  const telemetry = computeTelemetry(tail.steps, state);
  const modelName = telemetry.model || state.model || (typeof input?.modelName === 'string' ? input.modelName : '');
  const sessionReportedMax = telemetry.reportedMaxTokens ?? getSessionReportedMaxTokens(state, modelName);
  const sessionReportedModel =
    telemetry.reportedMaxTokens !== null
      ? telemetry.reportedMaxTokensModel || modelName
      : sessionReportedMax !== null
        ? state.reportedMaxTokensModel || modelName
        : '';
  if (telemetry.reportedMaxTokens !== null && modelName) {
    try {
      recordObservedHostThreshold(dataDir, {
        model: modelName,
        maxTokens: telemetry.reportedMaxTokens,
        source: 'transcript',
        nowMs,
      });
    } catch {
      // Best-effort host limit persistence
    }
  }
  const learnedModels = loadLearnedModels(dataDir);
  const profile = resolveModelProfile(modelName, {
    config,
    learnedModels,
    reportedMaxTokens: sessionReportedMax,
  });

  // Sync compaction detection if a checkpoint occurred before this invocation
  if (telemetry.compactionDetected) {
    const preTokens = telemetry.lastCheckpointPreTokens || state.contextTokens || 0;
    const wasPluginDispatch = state.phase === 'DISPATCHING' || state.phase === 'PAUSED';
    if (!wasPluginDispatch && preTokens >= 50000) {
      try {
        recordCompactionSample(dataDir, {
          model: modelName,
          preTokens,
          postTokens: telemetry.n,
          checkpointHs: telemetry.lastCheckpointHs,
          nowMs,
        });
      } catch {
        // Best-effort online calibration
      }
    }
    state.lastCompactionAt = telemetry.lastCheckpointAt || telemetry.lastEventAt || nowMs;
    state.lastCompactionPreTokens = preTokens;
    state.lastCompactionTokens = telemetry.n;
    state.midTaskBackoffUntil = 0;
    state.phase = 'IDLE';
    state.lockOwner = null;
    state.lockExpiresAt = 0;
    state.timerReqId = null;
    state.timerFireAt = 0;
    state.timerKind = null;
  } else if (
    state.lastCompactionAt > 0 &&
    state.lastCompactionTokens === 0 &&
    telemetry.n > 0 &&
    !telemetry.compactedSinceLastPlanner
  ) {
    state.lastCompactionTokens = telemetry.n;
  }

  if (invNum === 0 && telemetry.lastStepIsUserInput) {
    state.midTaskBackoffUntil = 0;
  }

  // Record behavior sample when a high-context user returns after TTL expiry
  if (
    invNum === 0 &&
    telemetry.lastStepIsUserInput &&
    !telemetry.lastUserInputIsCompact &&
    state.contextTokens >= profile.thresholds.pre &&
    state.lastStepAt > 0 &&
    (nowMs - state.lastStepAt) / 1000 > profile.ttlSec
  ) {
    try {
      recordBehaviorSample(dataDir, {
        continuedAfterTtl: true,
        defaultPc: config.idleEdge?.defaultContinueProb ?? 0.5,
        nowMs,
      });
    } catch {
      // Best-effort online calibration
    }
  }

  const decision = evaluatePreInvocation({
    config,
    profile,
    telemetry,
    state,
    hookInput: input,
    nowMs,
  });

  // Update persisted session state
  const nextState = {
    ...state,
    model: modelName || state.model,
    lastStepIdx: telemetry.lastStepIdx,
    lastOffset: tail.nextOffset,
    lastTranscriptSize: tail.size,
    lastTranscriptMtimeMs: tail.mtimeMs,
    contextTokens: telemetry.n,
    hitRate: telemetry.h,
    gAvg: telemetry.gAvg,
    lastStepAt: telemetry.lastStepAt,
    reportedMaxTokens: sessionReportedMax,
    reportedMaxTokensModel: sessionReportedModel,
  };

  let hookOutput = {};

  if (decision.action === 'terminate_and_queue') {
    const rawUserInput = typeof input?.lastUserInput === 'string' ? input.lastUserInput : '';
    const effectiveUserInput =
      rawUserInput.trim() || (decision.trigger === 'mid_task' ? telemetry.lastUserInputText || '' : '');
    const built = buildCompactMessage({
      kind: decision.trigger,
      lastUserInput: effectiveUserInput,
      mediaPaths: telemetry.lastUserInputMedia,
      lang: config.lang,
    });
    const fallbackMessage = buildFallbackMessage({
      kind: decision.trigger,
      lastUserInput: effectiveUserInput,
      mediaPaths: telemetry.lastUserInputMedia,
      lang: config.lang,
    });

    // Ensure no stale non-pausing timer remains queued for this conversation
    cancelPendingRequests(dataDir, cid, { kinds: NON_PAUSING_KINDS });

    const verifyTimeoutMs = Math.max(30, Number(config.verifyTimeoutSec || 180)) * 1000;
    const queued = enqueueRequest(dataDir, {
      cid,
      kind: decision.trigger,
      transcriptPath,
      stepIdx: telemetry.lastStepIdx,
      contextTokens: telemetry.n,
      hostThreshold: profile.hostThreshold,
      model: modelName,
      slashCmd: built.slashCmd,
      tailText: built.tailText,
      message: built.fullText,
      fallbackMessage,
      deadlineAt: nowMs + verifyTimeoutMs,
    });

    nextState.phase = 'PAUSED';
    nextState.lockOwner = queued.id;
    nextState.lockExpiresAt = nowMs + verifyTimeoutMs + 60000;
    nextState.timerReqId = null;
    nextState.timerFireAt = 0;

    // S2 verified clean silent terminate: avoid host UI's hardcoded "Error" prefix on errorMessage
    // and avoid metadata.user_markdown (which host drops along with terminate).
    hookOutput = {
      terminationBehavior: 'terminate',
    };
  }

  writeSessionState(dataDir, cid, nextState);

  if (decision.action !== 'allow' || invNum === 0) {
    appendDecisionLog(dataDir, {
      cidHash: hashCid(cid),
      hook: 'PreInvocation',
      invNum,
      model: modelName,
      n: telemetry.n,
      h: telemetry.h,
      idleSec: decision.metrics?.idleSec ?? null,
      kHat: decision.metrics?.kHat ?? null,
      benefit: decision.metrics?.benefit ?? null,
      trigger: decision.trigger,
      action: decision.action,
      reason: decision.reason,
      inputHash: hashText(input?.lastUserInput || ''),
    });
  }

  return hookOutput;
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  runHook((input, ctx) => handlePreInvocation(input, ctx));
}
