import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTranscriptUnchanged, runHook } from './_run.mjs';
import { recordCompactionSample, recordObservedHostThreshold } from '../core/calibration.mjs';
import { buildCompactMessage } from '../core/message-builder.mjs';
import {
  getSessionReportedMaxTokens,
  loadLearnedBehavior,
  loadLearnedModels,
  resolveModelProfile,
} from '../core/model-profiles.mjs';
import { evaluateStop } from '../core/policy.mjs';
import { cancelPendingRequests, enqueueRequest } from '../core/queue.mjs';
import {
  appendDecisionLog,
  hashCid,
  readSessionState,
  writeSessionState,
} from '../core/state-store.mjs';
import { updateInvocationsEma } from '../core/task-forecast.mjs';
import { computeTelemetry } from '../core/telemetry.mjs';
import { readTranscriptTail } from '../core/transcript-reader.mjs';

const NON_PAUSING_KINDS = ['post_turn_idle', 'post_turn_immediate', 'idle_edge', 'turn_end'];

export function handleStop(input, { dataDir, config, nowMs = Date.now() }) {
  if (!config) return {};

  const cid = typeof input?.conversationId === 'string' ? input.conversationId : '';
  const transcriptPath = typeof input?.transcriptPath === 'string' ? input.transcriptPath : '';
  if (!cid || !transcriptPath) return {};

  const state = readSessionState(dataDir, cid);
  const terminationReason = typeof input?.terminationReason === 'string' ? input.terminationReason : '';
  const fullyIdle = Boolean(input?.fullyIdle);
  const isOff = config.mode === 'off';
  const stopTriggersEnabled =
    !isOff && Boolean(config?.triggers?.postTurn || config?.triggers?.idleEdge || config?.triggers?.turnEnd);

  // Fast gate: if transcript unchanged and no state sync or stop trigger evaluation needed, skip parse
  if (
    isTranscriptUnchanged(state, transcriptPath) &&
    state.fullyIdle === fullyIdle &&
    terminationReason !== 'TERMINAL_CUSTOM_HOOK' &&
    !(stopTriggersEnabled && terminationReason === 'NO_TOOL_CALL' && fullyIdle && state.phase === 'IDLE')
  ) {
    if (isOff && state.phase === 'TIMER') {
      cancelPendingRequests(dataDir, cid, { kinds: NON_PAUSING_KINDS });
      writeSessionState(dataDir, cid, {
        ...state,
        phase: 'IDLE',
        timerReqId: null,
        timerFireAt: 0,
        timerKind: null,
      });
    }
    return {};
  }

  const tail = readTranscriptTail(transcriptPath);
  if (!tail.exists) return {};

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
  const nextState = {
    ...state,
    model: modelName,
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
    fullyIdle,
  };

  if (terminationReason === 'NO_TOOL_CALL' && telemetry.turnInvocations > 0) {
    nextState.invocationsEma = updateInvocationsEma(state.invocationsEma, telemetry.turnInvocations);
  }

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
    nextState.lastCompactionAt = telemetry.lastCheckpointAt || telemetry.lastEventAt || nowMs;
    nextState.lastCompactionPreTokens = preTokens;
    nextState.lastCompactionTokens = telemetry.n;
    nextState.midTaskBackoffUntil = 0;
    nextState.phase = 'IDLE';
    nextState.lockOwner = null;
    nextState.lockExpiresAt = 0;
    nextState.timerReqId = null;
    nextState.timerFireAt = 0;
    nextState.timerKind = null;
  } else if (
    state.lastCompactionAt > 0 &&
    state.lastCompactionTokens === 0 &&
    telemetry.n > 0 &&
    !telemetry.compactedSinceLastPlanner
  ) {
    nextState.lastCompactionTokens = telemetry.n;
    if (state.lastCompactionPreTokens >= 50000 && telemetry.n < state.lastCompactionPreTokens) {
      try {
        recordCompactionSample(dataDir, {
          model: modelName,
          preTokens: state.lastCompactionPreTokens,
          postTokens: telemetry.n,
          checkpointHs: null,
          nowMs,
        });
      } catch {
        // Best-effort post-checkpoint calibration fill-in
      }
    }
  }

  if (isOff) {
    if (nextState.phase === 'TIMER') {
      cancelPendingRequests(dataDir, cid, { kinds: NON_PAUSING_KINDS });
      nextState.phase = 'IDLE';
      nextState.timerReqId = null;
      nextState.timerFireAt = 0;
      nextState.timerKind = null;
    }
    writeSessionState(dataDir, cid, nextState);
    return {};
  }

  if (stopTriggersEnabled) {
    const learnedModels = loadLearnedModels(dataDir);
    const profile = resolveModelProfile(modelName, {
      config,
      learnedModels,
      reportedMaxTokens: sessionReportedMax,
    });
    const behavior = loadLearnedBehavior(dataDir, config.idleEdge?.defaultContinueProb ?? 0.5);

    const decision = evaluateStop({
      config,
      profile,
      telemetry,
      state: nextState,
      hookInput: input,
      behavior,
      nowMs,
    });

    if (decision.action === 'schedule_timer' || decision.action === 'queue_only') {
      cancelPendingRequests(dataDir, cid, { kinds: NON_PAUSING_KINDS });

      const built = buildCompactMessage({ kind: decision.trigger, lang: config.lang });
      const verifyTimeoutMs = Math.max(30, Number(config.verifyTimeoutSec || 180)) * 1000;
      const fireAt = decision.action === 'schedule_timer' ? decision.fireAt : null;
      const deadlineAt = (fireAt || nowMs) + verifyTimeoutMs;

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
        fireAt,
        deadlineAt,
        deferrals: 0,
      });

      if (decision.action === 'schedule_timer') {
        nextState.phase = 'TIMER';
        nextState.timerReqId = queued.id;
        nextState.timerFireAt = fireAt;
        nextState.timerKind = decision.trigger;
      }
    } else if (
      decision.action === 'allow' &&
      nextState.phase === 'TIMER' &&
      terminationReason === 'NO_TOOL_CALL' &&
      fullyIdle
    ) {
      cancelPendingRequests(dataDir, cid, { kinds: NON_PAUSING_KINDS });
      nextState.phase = 'IDLE';
      nextState.timerReqId = null;
      nextState.timerFireAt = 0;
      nextState.timerKind = null;
    }

    if (decision.action !== 'allow' || terminationReason === 'NO_TOOL_CALL') {
      appendDecisionLog(dataDir, {
        cidHash: hashCid(cid),
        hook: 'Stop',
        terminationReason,
        fullyIdle,
        model: modelName,
        n: telemetry.n,
        h: telemetry.h,
        expected: decision.metrics?.expected ?? null,
        fireAt: decision.fireAt ?? null,
        trigger: decision.trigger,
        action: decision.action,
        reason: decision.reason,
      });
    }
  }

  writeSessionState(dataDir, cid, nextState);
  return {};
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  runHook((input, ctx) => handleStop(input, ctx));
}
