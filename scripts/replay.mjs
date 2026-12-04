import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadConfig, resolveDataDir } from '../core/config.mjs';
import { loadLearnedModels, resolveModelProfile } from '../core/model-profiles.mjs';
import { evaluatePreInvocation } from '../core/policy.mjs';
import { createInitialState } from '../core/state-store.mjs';
import { updateInvocationsEma } from '../core/task-forecast.mjs';
import { computeTelemetry } from '../core/telemetry.mjs';
import { normalizeStep } from '../core/transcript-reader.mjs';

function parseArgs(argv) {
  const opts = { transcript: null, mode: 'auto', json: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--transcript' && argv[i + 1]) opts.transcript = argv[++i];
    else if (a === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (a === '--json') opts.json = true;
    else if (!a.startsWith('--') && !opts.transcript) opts.transcript = a;
  }
  return opts;
}

export async function replayTranscript(filePath, { config, learnedModels = {} } = {}) {
  const steps = [];
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        steps.push(normalizeStep(JSON.parse(line)));
      } catch {
        // skip corrupt lines
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  const state = createInitialState('replay');
  const events = [];
  const seen = [];
  let turnInv = 0;

  for (const st of steps) {
    seen.push(st);

    if (st.isUserInput) {
      const telemetry = computeTelemetry(seen, state);
      const model = telemetry.model || state.model || 'unknown';
      const profile = resolveModelProfile(model, { config, learnedModels });
      const nowMs = st.t || Date.now();

      if (telemetry.compactionDetected) {
        state.lastCompactionAt = telemetry.lastEventAt || nowMs;
        state.lastCompactionTokens = telemetry.n;
      }

      const decision = evaluatePreInvocation({
        config,
        profile,
        telemetry,
        state,
        hookInput: { invocationNum: 0, lastUserInput: st.contentText || '' },
        nowMs,
      });

      events.push({
        stepIdx: st.i,
        kind: 'pre_turn_eval',
        model,
        n: telemetry.n,
        h: telemetry.h,
        idleSec: decision.metrics?.idleSec ?? 0,
        kHat: decision.metrics?.kHat ?? 0,
        benefit: decision.metrics?.benefit ?? 0,
        trigger: decision.trigger,
        action: decision.action,
        reason: decision.reason,
      });

      if (turnInv > 0) {
        state.invocationsEma = updateInvocationsEma(state.invocationsEma, turnInv);
      }
      turnInv = 0;
    } else if (st.isCheckpoint) {
      state.lastCompactionAt = st.t || state.lastCompactionAt;
      state.lastCompactionTokens = 0;
      events.push({
        stepIdx: st.i,
        kind: 'checkpoint',
        model: state.model,
        n: st.n,
        h: st.n > 0 && st.crTok !== null ? Math.round((st.crTok / st.n) * 10000) / 10000 : 0,
        idleSec: 0,
        kHat: 0,
        benefit: 0,
        trigger: null,
        action: 'host_checkpoint',
        reason: 'checkpoint_observed',
      });
    } else if (st.source === 'MODEL' && st.type === 'PLANNER_RESPONSE' && st.status === 'DONE') {
      turnInv++;
      if (st.model) state.model = st.model;
      if (st.n !== null && st.n > 0) {
        state.contextTokens = st.n;
        state.hitRate = st.crTok !== null ? Math.round((st.crTok / st.n) * 10000) / 10000 : 0;
      }
      if (st.t) state.lastStepAt = st.t;
      if (st.i !== null) state.lastStepIdx = st.i;
    }
  }

  return { totalSteps: steps.length, events };
}

async function main() {
  const opts = parseArgs(process.argv);
  if (!opts.transcript) {
    console.error('Usage: node scripts/replay.mjs --transcript <path> [--mode auto|observe] [--json]');
    process.exit(1);
  }
  const dataDir = resolveDataDir();
  const config = loadConfig(dataDir);
  config.mode = opts.mode;
  const learnedModels = loadLearnedModels(dataDir);
  const res = await replayTranscript(opts.transcript, { config, learnedModels });

  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  console.log(`Replayed ${res.totalSteps} steps (${res.events.length} decision points):`);
  console.log('step | model | N | h | idle(s) | kHat | benefit | trigger | action | reason');
  for (const e of res.events) {
    console.log(
      `${e.stepIdx ?? '-'} | ${e.model || '-'} | ${e.n ?? '-'} | ${e.h ?? '-'} | ${e.idleSec} | ${e.kHat} | ${e.benefit} | ${e.trigger || '-'} | ${e.action} | ${e.reason}`
    );
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  main().catch((err) => {
    console.error(err?.message || String(err));
    process.exit(1);
  });
}
