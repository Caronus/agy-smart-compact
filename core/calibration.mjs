import path from 'node:path';
import {
  clampThreshold,
  loadLearnedBehavior,
  loadLearnedModels,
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
 * - Always updates hs & postCompactRatio when valid samples arrive
 * - ONLY updates hostThreshold (and `samples`) when `isHostAuto === true` so early
 *   plugin compactions (0.50H / 0.85H) never ratchet down the learned host threshold H.
 */
export function recordCompactionSample(
  dataDir,
  {
    model,
    preTokens = 0,
    postTokens = 0,
    checkpointHs = null,
    isHostAuto = false,
    nowMs = Date.now(),
  } = {}
) {
  const key = typeof model === 'string' ? model.trim() : '';
  if (!dataDir || !key) return null;

  const models = loadLearnedModels(dataDir);
  const entry = { ...(models[key] || {}) };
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

  if (isHostAuto && Number.isFinite(preTokens) && preTokens >= 50000) {
    const clampedH = clampThreshold(preTokens);
    const prevSamples = Number(entry.samples) || 0;
    entry.hostThreshold =
      prevSamples === 0
        ? clampedH
        : clampThreshold(Math.round(emaUpdate(entry.hostThreshold, clampedH)));
    entry.samples = prevSamples + 1;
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
 * Write bootstrapped calibration baseline (used by scripts/scan-history.mjs).
 */
export function saveCalibrationBaseline(dataDir, { models = null, behavior = null } = {}) {
  if (!dataDir) throw new Error('dataDir is required');
  const paths = getLearnedPaths(dataDir);
  if (models && typeof models === 'object') {
    atomicWriteJson(paths.modelsPath, models);
  }
  if (behavior && typeof behavior === 'object') {
    atomicWriteJson(paths.behaviorPath, behavior);
  }
  return paths;
}
