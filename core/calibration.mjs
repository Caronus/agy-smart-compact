import path from 'node:path';
import {
  clampThreshold,
  loadLearnedBehavior,
  loadLearnedModels,
  MAX_THRESHOLD_TOKENS,
  MIN_THRESHOLD_TOKENS,
} from './model-profiles.mjs';
import { atomicWriteJson } from './state-store.mjs';

const EMA_ALPHA = 0.25;

function round4(v) {
  return Math.round(v * 10000) / 10000;
}

function emaUpdate(prev, next, alpha = EMA_ALPHA) {
  if (!Number.isFinite(prev)) return next;
  return prev * (1 - alpha) + next * alpha;
}

export function getLearnedPaths(dataDir) {
  const dir = path.join(dataDir, 'learned');
  return {
    dir,
    modelsPath: path.join(dir, 'models.json'),
    behaviorPath: path.join(dir, 'behavior.json'),
  };
}

/**
 * Online calibration for PLUGIN_DATA/learned/models.json:
 * - Calibrates ONLY `hs` (compaction cache hit rate) and `postCompactRatio` (S/N).
 * - NEVER learns `hostThreshold` from token drops because Antigravity does not
 *   distinguish manual /compact from host auto-compaction in transcript.jsonl (D6 revised).
 */
export function recordCompactionSample(
  dataDir,
  {
    model,
    preTokens = 0,
    postTokens = 0,
    checkpointHs = null,
    nowMs = Date.now(),
  } = {}
) {
  const key = typeof model === 'string' ? model.trim() : '';
  if (!dataDir || !key) return null;

  const models = loadLearnedModels(dataDir);
  const entry = { ...(models[key] || {}) };
  // Strip any legacy drop-inferred hostThreshold to prevent stale contamination
  delete entry.hostThreshold;
  delete entry.samples;
  let updated = false;

  if (Number.isFinite(checkpointHs) && checkpointHs >= 0 && checkpointHs <= 1) {
    entry.hs = round4(emaUpdate(entry.hs, checkpointHs));
    updated = true;
  }

  if (
    Number.isFinite(preTokens) &&
    Number.isFinite(postTokens) &&
    preTokens >= 16000 &&
    postTokens > 0 &&
    postTokens < preTokens
  ) {
    const rawRatio = postTokens / preTokens;
    const clampedRatio = Math.max(0.02, Math.min(0.70, rawRatio));
    entry.postCompactRatio = round4(emaUpdate(entry.postCompactRatio, clampedRatio));
    entry.compactionSamples = (Number(entry.compactionSamples) || 0) + 1;
    updated = true;
  }

  if (!updated) return null;

  entry.updatedAt = nowMs;
  models[key] = entry;
  atomicWriteJson(getLearnedPaths(dataDir).modelsPath, models);
  return entry;
}

/**
 * Online calibration for PLUGIN_DATA/learned/behavior.json (continue-after-TTL probability p_c).
 */
export function recordBehaviorSample(
  dataDir,
  { continuedAfterTtl, defaultPc = 0.5, nowMs = Date.now() } = {}
) {
  if (!dataDir || typeof continuedAfterTtl !== 'boolean') return null;
  const current = loadLearnedBehavior(dataDir, defaultPc);
  const prevSamples = Number(current.samples) || 0;
  const nextSamples = prevSamples + 1;
  const obs = continuedAfterTtl ? 1 : 0;
  const weight = Math.max(0.05, 1 / nextSamples);
  const prevProb = Number.isFinite(current.continueAfterTtlProb) ? current.continueAfterTtlProb : defaultPc;
  const rawNext = prevSamples === 0 ? obs * 0.5 + defaultPc * 0.5 : prevProb * (1 - weight) + obs * weight;
  const clamped = round4(Math.max(0.05, Math.min(0.95, rawNext)));

  const out = {
    continueAfterTtlProb: clamped,
    samples: nextSamples,
    updatedAt: nowMs,
  };
  atomicWriteJson(getLearnedPaths(dataDir).behaviorPath, out);
  return out;
}

/**
 * Persist a directly observed host context threshold (from transcript metadata or live host UI)
 * into PLUGIN_DATA/learned/models.json under `hostObservedThreshold`.
 * Strictly distinct from legacy drop-inferred `hostThreshold` (which stays stripped).
 */
export function recordObservedHostThreshold(
  dataDir,
  {
    model,
    maxTokens,
    source = 'host',
    nowMs = Date.now(),
    minRefreshMs = 3600000,
  } = {}
) {
  const key = typeof model === 'string' ? model.trim() : '';
  const num = Number(maxTokens);
  if (
    !dataDir ||
    !key ||
    !Number.isFinite(num) ||
    num < MIN_THRESHOLD_TOKENS ||
    num > MAX_THRESHOLD_TOKENS
  ) {
    return null;
  }

  const clamped = clampThreshold(num);
  const safeSource = typeof source === 'string' && source.trim() ? source.trim() : 'host';
  const models = loadLearnedModels(dataDir);
  const existing = models[key] || {};

  if (
    existing.hostObservedThreshold === clamped &&
    existing.hostObservedSource === safeSource &&
    Number.isFinite(existing.hostObservedAt) &&
    nowMs - existing.hostObservedAt < minRefreshMs
  ) {
    return { updated: false, entry: existing };
  }

  const entry = { ...existing };
  delete entry.hostThreshold;
  delete entry.samples;
  entry.hostObservedThreshold = clamped;
  entry.hostObservedSource = safeSource;
  entry.hostObservedAt = nowMs;
  entry.updatedAt = nowMs;
  models[key] = entry;
  atomicWriteJson(getLearnedPaths(dataDir).modelsPath, models);
  return { updated: true, entry };
}

/**
 * Write bootstrapped calibration baseline (used by scripts/scan-history.mjs).
 * Preserves any previously observed host thresholds (`hostObservedThreshold`).
 */
export function saveCalibrationBaseline(dataDir, { models = null, behavior = null } = {}) {
  if (!dataDir) throw new Error('dataDir is required');
  const paths = getLearnedPaths(dataDir);
  if (models && typeof models === 'object') {
    const existing = loadLearnedModels(dataDir);
    const merged = {};
    for (const [k, v] of Object.entries(existing)) {
      if (Number.isFinite(v?.hostObservedThreshold)) {
        merged[k] = {
          hostObservedThreshold: v.hostObservedThreshold,
          hostObservedSource: v.hostObservedSource || 'host',
          hostObservedAt: v.hostObservedAt || Date.now(),
          updatedAt: v.updatedAt || Date.now(),
        };
      }
    }
    for (const [k, v] of Object.entries(models)) {
      merged[k] = {
        ...(merged[k] || {}),
        ...v,
      };
    }
    atomicWriteJson(paths.modelsPath, merged);
  }
  if (behavior && typeof behavior === 'object') {
    atomicWriteJson(paths.behaviorPath, behavior);
  }
  return paths;
}
