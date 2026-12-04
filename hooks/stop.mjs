import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTranscriptUnchanged, runHook } from './_run.mjs';
import { recordCompactionSample } from '../core/calibration.mjs';
import { buildCompactMessage } from '../core/message-builder.mjs';
import { loadLearnedBehavior, loadLearnedModels, resolveModelProfile } from '../core/model-profiles.mjs';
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

export function handleStop(input, { dataDir, config, nowMs = Date.now() }) {
  if (!config || config.mode === 'off') return {};

  const cid = typeof input?.conversationId === 'string' ? input.conversationId : '';
  const transcriptPath = typeof input?.transcriptPath === 'string' ? input.transcriptPath : '';
  if (!cid || !transcriptPath) return {};

  const state = readSessionState(dataDir, cid);
  const terminationReason = typeof input?.terminationReason === 'string' ? input.terminationReason : '';
  const fullyIdle = Boolean(input?.fullyIdle);
  const stopTriggersEnabled = Boolean(config?.triggers?.idleEdge || config?.triggers?.turnEnd);

  // Fast gate: if transcript unchanged and no state sync or stop trigger evaluation needed, skip parse
  if (
    isTranscriptUnchanged(state, transcriptPath) &&
    state.fullyIdle === fullyIdle &&
    terminationReason !== 'TERMINAL_CUSTOM_HOOK' &&
    !(stopTriggersEnabled && terminationReason === 'NO_TOOL_CALL' && fullyIdle && state.phase === 'IDLE')
  ) {
    return {};
  }

  const tail = readTranscriptTail(transcriptPath);
  if (!tail.exists) return {};

  const telemetry = computeTelemetry(tail.steps, state);
  const modelName = telemetry.model || state.model || (typeof input?.modelName === 'string' ? input.modelName : '');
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
    reportedMaxTokens: telemetry.reportedMaxTokens ?? state.reportedMaxTokens ?? null,
    fullyIdle,
  };

  if (terminationReason === 'NO_TOOL_CALL' && telemetry.turnInvocations > 0) {
    nextState.invocationsEma = updateInvocationsEma(state.invocationsEma, telemetry.turnInvocations);
  }

  if (telemetry.compactionDetected) {
    const wasPluginDispatch = state.phase === 'DISPATCHING' || state.phase === 'PAUSED';
    if (!wasPluginDispatch && state.contextTokens >= 50000) {
      try {
        recordCompactionSample(dataDir, {
          model: modelName,
          preTokens: state.contextTokens,
          postTokens: telemetry.n,
          checkpointHs: telemetry.lastCheckpointHs,
          nowMs,
        });
      } catch {
        // Best-effort online calibration
      }
    }
    nextState.lastCompactionAt = telemetry.lastEventAt || nowMs;
    nextState.lastCompactionTokens = telemetry.n;
    nextState.phase = 'IDLE';
    nextState.lockOwner = null;
    nextState.lockExpiresAt = 0;
    nextState.timerReqId = null;
    nextState.timerFireAt = 0;
  }

  if (stopTriggersEnabled) {
    const learnedModels = loadLearnedModels(dataDir);
    const profile = resolveModelProfile(modelName, {
      config,
      learnedModels,
      reportedMaxTokens: telemetry.reportedMaxTokens ?? state.reportedMaxTokens ?? null,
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
      cancelPendingRequests(dataDir, cid, { kinds: ['idle_edge', 'turn_end'] });

      const built = buildCompactMessage({ kind: decision.trigger, lang: config.lang });
      const verifyTimeoutMs = Math.max(30, Number(config.verifyTimeoutSec || 180)) * 1000;
      const fireAt = decision.trigger === 'idle_edge' ? decision.fireAt : null;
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
      });

      if (decision.trigger === 'idle_edge') {
        nextState.phase = 'TIMER';
        nextState.timerReqId = queued.id;
        nextState.timerFireAt = fireAt;
      }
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
