import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTranscriptUnchanged, runHook } from './_run.mjs';
import { readSessionState, writeSessionState } from '../core/state-store.mjs';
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

  // Fast gate: if transcript unchanged and no state sync needed, skip parse
  if (
    isTranscriptUnchanged(state, transcriptPath) &&
    state.fullyIdle === Boolean(input?.fullyIdle) &&
    terminationReason !== 'TERMINAL_CUSTOM_HOOK'
  ) {
    return {};
  }

  const tail = readTranscriptTail(transcriptPath);
  if (!tail.exists) return {};

  const telemetry = computeTelemetry(tail.steps, state);
  const nextState = {
    ...state,
    model: telemetry.model || state.model,
    lastStepIdx: telemetry.lastStepIdx,
    lastOffset: tail.nextOffset,
    lastTranscriptSize: tail.size,
    lastTranscriptMtimeMs: tail.mtimeMs,
    contextTokens: telemetry.n,
    hitRate: telemetry.h,
    gAvg: telemetry.gAvg,
    lastStepAt: telemetry.lastStepAt,
    fullyIdle: Boolean(input?.fullyIdle),
  };

  if (terminationReason === 'NO_TOOL_CALL' && telemetry.turnInvocations > 0) {
    nextState.invocationsEma = updateInvocationsEma(state.invocationsEma, telemetry.turnInvocations);
  }

  if (telemetry.compactionDetected) {
    nextState.lastCompactionAt = telemetry.lastEventAt || nowMs;
    nextState.lastCompactionTokens = telemetry.n;
    nextState.phase = 'IDLE';
    nextState.lockOwner = null;
    nextState.lockExpiresAt = 0;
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
