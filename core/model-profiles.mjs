import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_PROFILES_PATH = path.resolve(__dirname, '..', 'profiles', 'models.json');

export const MIN_THRESHOLD_TOKENS = 16000;
export const MAX_THRESHOLD_TOKENS = 2000000;

let cachedBuiltinProfiles = null;

function loadBuiltinProfiles() {
  if (!cachedBuiltinProfiles) {
    cachedBuiltinProfiles = JSON.parse(fs.readFileSync(BUILTIN_PROFILES_PATH, 'utf8'));
  }
  return cachedBuiltinProfiles;
}

export function detectModelFamily(modelName) {
  const m = String(modelName || '').toLowerCase();
  if (m.includes('gemini')) return 'gemini';
  if (m.includes('claude')) return 'claude';
  return 'default';
}

export function clampThreshold(tokens) {
  const n = Math.round(Number(tokens) || 0);
  return Math.max(MIN_THRESHOLD_TOKENS, Math.min(MAX_THRESHOLD_TOKENS, n));
}

export function loadLearnedModels(dataDir) {
  if (!dataDir) return {};
  const p = path.join(dataDir, 'learned', 'models.json');
  try {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, 'utf8')) || {};
    }
  } catch {
    return {};
  }
  return {};
}

export function loadLearnedBehavior(dataDir, defaultPc = 0.5) {
  if (!dataDir) return { continueAfterTtlProb: defaultPc, samples: 0 };
  const p = path.join(dataDir, 'learned', 'behavior.json');
  try {
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (Number.isFinite(parsed?.continueAfterTtlProb)) {
        return {
          continueAfterTtlProb: parsed.continueAfterTtlProb,
          samples: Number(parsed.samples) || 0,
        };
      }
    }
  } catch {
    // ignore
  }
  return { continueAfterTtlProb: defaultPc, samples: 0 };
}

/**
 * Merge builtin profiles, learned models, and user config overrides for a given model name.
 */
export function resolveModelProfile(modelName, { config, learnedModels = {} } = {}) {
  const builtin = loadBuiltinProfiles();
  const key = String(modelName || '').trim();
  const family = detectModelFamily(key);
  const familyBase = builtin.families[family] || builtin.families.default;
  const modelBase = builtin.models[key] || {};
  const learned = learnedModels[key] || {};
  const userOverride = (config?.profiles && config.profiles[key]) || {};

  // TTL resolution: learned.ttlSec -> userOverride.ttlSec -> config.ttlDefaults[family] -> familyBase.ttlSec
  const familyTtlDefault =
    config?.ttlDefaults && Number.isFinite(config.ttlDefaults[family])
      ? config.ttlDefaults[family]
      : config?.ttlDefaults && Number.isFinite(config.ttlDefaults.default)
        ? config.ttlDefaults.default
        : familyBase.ttlSec;

  const ttlSec = Number.isFinite(userOverride.ttlSec)
    ? userOverride.ttlSec
    : Number.isFinite(learned.ttlSec) && learned.ttlSec > 0
      ? learned.ttlSec
      : familyTtlDefault;

  // Host threshold H: user absoluteThresholds -> userOverride -> learned (if samples >= 3) -> modelBase -> familyBase
  const rawHostThreshold =
    Number.isFinite(config?.absoluteThresholds?.[key])
      ? config.absoluteThresholds[key]
      : Number.isFinite(userOverride.hostThreshold)
        ? userOverride.hostThreshold
        : Number.isFinite(learned.hostThreshold) && (learned.samples ?? 0) >= 3
          ? learned.hostThreshold
          : Number.isFinite(modelBase.hostThreshold)
            ? modelBase.hostThreshold
            : familyBase.hostThreshold;

  const hostThreshold = clampThreshold(rawHostThreshold);

  const profile = {
    model: key || 'unknown',
    family,
    contextWindow: userOverride.contextWindow ?? modelBase.contextWindow ?? familyBase.contextWindow,
    hostThreshold,
    ttlSec,
    cacheDiscount: userOverride.cacheDiscount ?? modelBase.cacheDiscount ?? familyBase.cacheDiscount,
    outputPriceRatio:
      userOverride.outputPriceRatio ?? modelBase.outputPriceRatio ?? familyBase.outputPriceRatio,
    summaryOutputTokens:
      userOverride.summaryOutputTokens ??
      modelBase.summaryOutputTokens ??
      familyBase.summaryOutputTokens,
    postCompactRatio:
      userOverride.postCompactRatio ??
      (Number.isFinite(learned.postCompactRatio) ? learned.postCompactRatio : undefined) ??
      modelBase.postCompactRatio ??
      familyBase.postCompactRatio,
    postCompactFloor:
      userOverride.postCompactFloor ?? modelBase.postCompactFloor ?? familyBase.postCompactFloor,
    hs:
      userOverride.hs ??
      (Number.isFinite(learned.hs) ? learned.hs : undefined) ??
      modelBase.hs ??
      familyBase.hs,
  };

  const preRatio = config?.ratios?.pre ?? 0.50;
  const midRatio = config?.ratios?.mid ?? 0.85;
  const emergencyRatio = config?.emergencyRatio ?? 0.95;

  return {
    ...profile,
    thresholds: {
      pre: clampThreshold(hostThreshold * preRatio),
      mid: clampThreshold(hostThreshold * midRatio),
      emergency: clampThreshold(hostThreshold * emergencyRatio),
    },
  };
}
