import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTranscriptUnchanged, runHook } from './_run.mjs';
import { formatPauseNotice } from '../core/i18n.mjs';
import { buildCompactMessage, buildFallbackMessage } from '../core/message-builder.mjs';
import { loadLearnedModels, resolveModelProfile } from '../core/model-profiles.mjs';
import { evaluatePreInvocation } from '../core/policy.mjs';
import { enqueueRequest } from '../core/queue.mjs';
import {
  appendDecisionLog,
  hashCid,
  hashText,
  readSessionState,
  writeSessionState,
} from '../core/state-store.mjs';
import { computeTelemetry } from '../core/telemetry.mjs';
import { readTranscriptTail } from '../core/transcript-reader.mjs';

export function handlePreInvocation(input, { dataDir, config, nowMs = Date.now() }) {
  if (!config || config.mode === 'off') return {};

  const cid = typeof input?.conversationId === 'string' ? input.conversationId : '';
  const transcriptPath = typeof input?.transcriptPath === 'string' ? input.transcriptPath : '';
  if (!cid || !transcriptPath) return {};

  const state = readSessionState(dataDir, cid);
  const invNum = typeof input?.invocationNum === 'number' ? input.invocationNum : 0;

  // D12 fast gate: if transcript stat is unchanged and we are not at turn start, skip full parse
  if (invNum > 0 && isTranscriptUnchanged(state, transcriptPath)) {
    return {};
  }

  const tail = readTranscriptTail(transcriptPath);
  if (!tail.exists) return {};

  const telemetry = computeTelemetry(tail.steps, state);
  const modelName = telemetry.model || (typeof input?.modelName === 'string' ? input.modelName : '');
  const learnedModels = loadLearnedModels(dataDir);
  const profile = resolveModelProfile(modelName, { config, learnedModels });

  // Sync compaction detection if a checkpoint occurred before this invocation
  if (telemetry.compactionDetected) {
    state.lastCompactionAt = telemetry.lastEventAt || nowMs;
    state.lastCompactionTokens = telemetry.n;
    state.phase = 'IDLE';
    state.lockOwner = null;
    state.lockExpiresAt = 0;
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
  };

  let hookOutput = {};

  if (decision.action === 'terminate_and_queue') {
    const lastUserInput = typeof input?.lastUserInput === 'string' ? input.lastUserInput : '';
    const built = buildCompactMessage({
      kind: decision.trigger,
      lastUserInput,
      lang: config.lang,
    });
    const fallbackMessage = buildFallbackMessage({
      kind: decision.trigger,
      lastUserInput,
      lang: config.lang,
    });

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

    // S2 frozen contract: MUST use errorMessage + terminate (NEVER systemMessage.metadata.user_markdown)
    hookOutput = {
      injectSteps: [
        {
          errorMessage: {
            userMessage: formatPauseNotice(built.lang, {
              trigger: decision.trigger,
              n: telemetry.n,
              hostThreshold: profile.hostThreshold,
            }),
          },
        },
      ],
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
