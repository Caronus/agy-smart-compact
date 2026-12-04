#!/usr/bin/env node
/**
 * Read-only historical transcript scanner (productionized from Phase 0 S7).
 * Computes per-model host compaction threshold H, post-compact ratio S/N, checkpoint hs,
 * and continue-after-TTL probability p_c without ever outputting raw UUIDs or user text.
 *
 * Usage:
 *   node scripts/scan-history.mjs [--root <brainDir>] [--write] [--data-dir <dir>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveCalibrationBaseline } from '../core/calibration.mjs';
import { resolveDataDir } from '../core/config.mjs';
import { clampThreshold, detectModelFamily } from '../core/model-profiles.mjs';
import { normalizeStep } from '../core/transcript-reader.mjs';

function quantile(arr, q) {
  if (!arr || arr.length === 0) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sorted[base + 1] !== undefined) {
    return sorted[base] + rest * (sorted[base + 1] - sorted[base]);
  }
  return sorted[base];
}

function round4(v) {
  return Math.round(v * 10000) / 10000;
}

export function scanHistoryDirectory(rootDir, { nowMs = Date.now(), ttlDefaults = { claude: 300, gemini: 900, default: 300 } } = {}) {
  const summary = {
    scannedDirs: 0,
    transcriptFiles: 0,
    totalSteps: 0,
    parseErrors: 0,
    models: {},
    behavior: { continueAfterTtlProb: 0.5, samples: 0, updatedAt: nowMs },
  };

  if (!rootDir || !fs.existsSync(rootDir)) {
    return summary;
  }

  const byModel = new Map();
  const ensureModel = (m) => {
    if (!byModel.has(m)) {
      byModel.set(m, { hostPreNs: [], ratios: [], hsSamples: [] });
    }
    return byModel.get(m);
  };

  let continuedAfterTtl = 0;
  let totalTtlOpportunities = 0;

  const entries = fs.readdirSync(rootDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  summary.scannedDirs = entries.length;

  for (const dir of entries) {
    const txPath = path.join(rootDir, dir.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(txPath)) continue;
    summary.transcriptFiles++;

    let raw;
    try {
      raw = fs.readFileSync(txPath, 'utf8');
    } catch {
      continue;
    }

    const steps = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        steps.push(normalizeStep(JSON.parse(trimmed)));
        summary.totalSteps++;
      } catch {
        summary.parseErrors++;
      }
    }
    if (steps.length === 0) continue;

    // 1. Collect compaction drops and checkpoint hs
    let prevPlanner = null;
    let sawManualCompact = false;
    for (const st of steps) {
      if (st.isUserInput && st.userInputIsCompact) {
        sawManualCompact = true;
      }
      if (st.isCheckpoint && st.n > 0 && st.crTok !== null && prevPlanner?.model) {
        ensureModel(prevPlanner.model).hsSamples.push(Math.max(0, Math.min(1, st.crTok / st.n)));
      }
      if (st.source === 'MODEL' && st.type === 'PLANNER_RESPONSE' && st.status === 'DONE' && st.n > 0) {
        if (prevPlanner && prevPlanner.model && prevPlanner.model === st.model) {
          if (prevPlanner.n >= 50000 && st.n < prevPlanner.n * 0.6) {
            const bucket = ensureModel(st.model);
            const ratio = Math.max(0.02, Math.min(0.70, st.n / prevPlanner.n));
            bucket.ratios.push(ratio);
            if (!sawManualCompact) {
              bucket.hostPreNs.push(prevPlanner.n);
            }
          }
        }
        prevPlanner = st;
        sawManualCompact = false;
      }
    }

    // 2. Collect continue-after-TTL behavior on high-context turns (>= 100k)
    let lastHighTurn = null;
    for (const st of steps) {
      if (st.source === 'MODEL' && st.type === 'PLANNER_RESPONSE' && st.status === 'DONE' && st.n >= 100000 && st.t) {
        lastHighTurn = st;
      } else if (st.isUserInput && lastHighTurn && st.t) {
        const fam = detectModelFamily(lastHighTurn.model);
        const ttlSec = ttlDefaults[fam] ?? ttlDefaults.default ?? 300;
        const gapSec = (st.t - lastHighTurn.t) / 1000;
        if (gapSec > ttlSec) {
          totalTtlOpportunities++;
          continuedAfterTtl++;
        }
        lastHighTurn = null;
      }
    }
    if (lastHighTurn && lastHighTurn.t) {
      const fam = detectModelFamily(lastHighTurn.model);
      const ttlSec = ttlDefaults[fam] ?? ttlDefaults.default ?? 300;
      if ((nowMs - lastHighTurn.t) / 1000 > ttlSec * 2) {
        totalTtlOpportunities++;
      }
    }
  }

  for (const [model, data] of byModel.entries()) {
    const entry = { updatedAt: nowMs };
    if (data.hostPreNs.length > 0) {
      entry.hostThreshold = clampThreshold(Math.round(quantile(data.hostPreNs, 0.25)));
      entry.samples = data.hostPreNs.length;
    }
    if (data.ratios.length > 0) {
      entry.postCompactRatio = round4(quantile(data.ratios, 0.5));
      entry.compactionSamples = data.ratios.length;
    }
    if (data.hsSamples.length > 0) {
      entry.hs = round4(quantile(data.hsSamples, 0.5));
    }
    if (entry.hostThreshold || entry.postCompactRatio || entry.hs !== undefined) {
      summary.models[model] = entry;
    }
  }

  if (totalTtlOpportunities > 0) {
    summary.behavior = {
      continueAfterTtlProb: round4(Math.max(0.05, Math.min(0.95, continuedAfterTtl / totalTtlOpportunities))),
      samples: totalTtlOpportunities,
      updatedAt: nowMs,
    };
  }

  return summary;
}

function main() {
  const args = process.argv.slice(2);
  let root = path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'antigravity', 'brain');
  let write = false;
  let dataDir = resolveDataDir(process.env);

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--root' && args[i + 1]) root = path.resolve(args[++i]);
    else if (args[i] === '--data-dir' && args[i + 1]) dataDir = path.resolve(args[++i]);
    else if (args[i] === '--write') write = true;
  }

  const res = scanHistoryDirectory(root);
  console.log(JSON.stringify(res, null, 2));

  if (write) {
    const paths = saveCalibrationBaseline(dataDir, { models: res.models, behavior: res.behavior });
    console.log(`\nSaved calibration baseline to:\n  - ${paths.modelsPath}\n  - ${paths.behaviorPath}`);
  } else {
    console.log('\nDry run only. Pass --write to save baseline into PLUGIN_DATA/learned/.');
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  main();
}
