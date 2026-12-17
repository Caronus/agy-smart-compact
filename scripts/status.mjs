#!/usr/bin/env node
/**
 * Read-only runtime status viewer for agy-smart-compact.
 * Privacy-safe: hashes all conversation IDs and never displays raw prompt text.
 *
 * Usage:
 *   node scripts/status.mjs [--json] [--data-dir <dir>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, resolveDataDir } from '../core/config.mjs';
import {
  getSessionReportedMaxTokens,
  loadLearnedBehavior,
  loadLearnedModels,
  resolveModelProfile,
} from '../core/model-profiles.mjs';
import { getQueueDirs } from '../core/queue.mjs';
import { hashCid, listSessionStateFiles, readSessionState } from '../core/state-store.mjs';

function countJsonFiles(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  return fs.readdirSync(dirPath).filter((f) => f.endsWith('.json') && !f.includes('.tmp.')).length;
}

function readTodayDecisionSummary(dataDir, nowMs) {
  const d = new Date(nowMs);
  const ymd =
    String(d.getUTCFullYear()) +
    String(d.getUTCMonth() + 1).padStart(2, '0') +
    String(d.getUTCDate()).padStart(2, '0');
  const logFile = path.join(dataDir, 'logs', `decisions-${ymd}.jsonl`);
  const counts = {};
  let total = 0;
  if (!fs.existsSync(logFile)) return { total, counts };

  try {
    const lines = fs.readFileSync(logFile, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        const action = row.action || 'unknown';
        counts[action] = (counts[action] || 0) + 1;
        total++;
      } catch {
        // skip malformed line
      }
    }
  } catch {
    // ignore
  }
  return { total, counts };
}

export function collectStatus({
  dataDir = resolveDataDir(process.env),
  config = loadConfig(dataDir, process.env),
  nowMs = Date.now(),
} = {}) {
  const learnedModels = loadLearnedModels(dataDir);
  const learnedBehavior = loadLearnedBehavior(dataDir, config.idleEdge?.defaultContinueProb ?? 0.5);
  const qDirs = getQueueDirs(dataDir);

  const sessions = [];
  for (const filePath of listSessionStateFiles(dataDir)) {
    const cidKey = path.basename(filePath, '.json');
    const st = readSessionState(dataDir, cidKey);
    const profile = resolveModelProfile(st.model, {
      config,
      learnedModels,
      reportedMaxTokens: getSessionReportedMaxTokens(st, st.model),
    });
    const ratioPct = profile.hostThreshold > 0 ? Math.round((st.contextTokens / profile.hostThreshold) * 100) : 0;
    const timerInSec =
      st.phase === 'TIMER' && Number.isFinite(st.timerFireAt) && st.timerFireAt > nowMs
        ? Math.round((st.timerFireAt - nowMs) / 1000)
        : null;
    const lastCompactionAgoMin =
      Number.isFinite(st.lastCompactionAt) && st.lastCompactionAt > 0
        ? Math.round(((nowMs - st.lastCompactionAt) / 60000) * 10) / 10
        : null;

    sessions.push({
      cidHash: hashCid(st.cid || cidKey),
      model: st.model || 'unknown',
      contextTokens: st.contextTokens,
      hostThreshold: profile.hostThreshold,
      hostThresholdSource: profile.hostThresholdSource,
      ratioPct,
      hitRate: st.hitRate,
      phase: st.phase,
      autoMuted: Boolean(st.autoMuted),
      timerInSec,
      timerKind: st.timerKind || null,
      lastCompactionAgoMin,
      lastStepAt: st.lastStepAt,
    });
  }

  sessions.sort((a, b) => (b.lastStepAt || 0) - (a.lastStepAt || 0));

  return {
    mode: config.mode,
    preset: config.preset || 'conservative',
    triggers: config.triggers,
    dataDir,
    queue: {
      pending: countJsonFiles(qDirs.pending),
      processing: countJsonFiles(qDirs.processing),
      done: countJsonFiles(qDirs.done),
      failed: countJsonFiles(qDirs.failed),
    },
    learned: {
      modelCount: Object.keys(learnedModels).length,
      continueAfterTtlProb: learnedBehavior.continueAfterTtlProb,
      behaviorSamples: learnedBehavior.samples,
    },
    todayDecisions: readTodayDecisionSummary(dataDir, nowMs),
    sessions,
  };
}

export function formatStatusReport(status) {
  const lines = [];
  lines.push(`agy-smart-compact status (mode=${status.mode}, preset=${status.preset || 'conservative'})`);
  lines.push(
    `Triggers: postTurn=${status.triggers.postTurn} preTurn=${status.triggers.preTurn} midTask=${status.triggers.midTask} idleEdge=${status.triggers.idleEdge} turnEnd=${status.triggers.turnEnd}`
  );
  lines.push(
    `Queue: pending=${status.queue.pending} processing=${status.queue.processing} done=${status.queue.done} failed=${status.queue.failed}`
  );
  lines.push(
    `Learned: models=${status.learned.modelCount}, p_c=${status.learned.continueAfterTtlProb} (samples=${status.learned.behaviorSamples})`
  );
  lines.push(
    `Today decisions: total=${status.todayDecisions.total} ${JSON.stringify(status.todayDecisions.counts)}`
  );

  if (status.sessions.length === 0) {
    lines.push('Sessions: (none recorded yet)');
  } else {
    lines.push('Sessions (privacy-hashed):');
    lines.push('  cidHash  | phase       | N / H (pct)        | hitRate | model');
    for (const s of status.sessions.slice(0, 15)) {
      const nk = `${Math.round(s.contextTokens / 1000)}k/${Math.round(s.hostThreshold / 1000)}k (${s.ratioPct}%)`;
      const phaseStr = s.autoMuted
        ? 'MUTED'
        : s.timerInSec !== null
          ? `TIMER(${s.timerInSec}s)`
          : s.phase;
      lines.push(
        `  ${s.cidHash.padEnd(8)} | ${phaseStr.padEnd(11)} | ${nk.padEnd(18)} | ${String(s.hitRate).padEnd(7)} | ${s.model}`
      );
    }
  }
  return lines.join('\n');
}

function main() {
  const args = process.argv.slice(2);
  let asJson = false;
  let dataDir = resolveDataDir(process.env);

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') asJson = true;
    else if (args[i] === '--data-dir' && args[i + 1]) dataDir = path.resolve(args[++i]);
  }

  const status = collectStatus({ dataDir });
  if (asJson) {
    console.log(JSON.stringify(status, null, 2));
  } else {
    console.log(formatStatusReport(status));
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  main();
}
