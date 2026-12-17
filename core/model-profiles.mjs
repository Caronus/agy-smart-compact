import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePreset } from './config.mjs';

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

export function computePostTurnIdleDelaySec(ttlSec, overrideSec = null) {
  if (Number.isFinite(overrideSec) && overrideSec >= 10) {
    return Math.round(overrideSec);
  }
  const safeTtl = Number.isFinite(ttlSec) && ttlSec > 0 ? ttlSec : 300;
  // Sit inside hot KV cache TTL: Gemini 900s -> 780s (13m), Claude 300s -> 240s (4m)
  return safeTtl >= 600 ? Math.max(60, safeTtl - 120) : Math.max(60, safeTtl - 60);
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

const EXPLICIT_1M_TAG_RE = /(?:^|[-_/\s[(])(?:1m|1000k)\b/i;
const CLAUDE_LARGE_CONTEXT_RE =
  /claude[-_.\s]*(?:(?:opus|sonnet|haiku)[-_.\s]*(?:5(?:[._-]\d+)?|4[._-][678])|(?:5(?:[._-]\d+)?|4[._-][678])[-_.\s]*(?:opus|sonnet|haiku))\b/i;

/**
 * Return a session's reportedMaxTokens only if it belongs to the active model
 * (prevents cross-model leakage when switching models inside one conversation).
 */
export function getSessionReportedMaxTokens(state, modelName = '') {
  const max = state?.reportedMaxTokens;
  if (!Number.isFinite(max) || max < MIN_THRESHOLD_TOKENS) return null;
  const boundModel = typeof state?.reportedMaxTokensModel === 'string' ? state.reportedMaxTokensModel.trim() : '';
  const activeModel = typeof modelName === 'string' ? modelName.trim() : '';
  if (boundModel && activeModel && boundModel !== activeModel) return null;
  return clampThreshold(max);
}

/**
 * Merge builtin profiles, host-reported limits, observed host limits, learned hs/ratio, and user config overrides.
 * Note (D6 revised): hostThreshold H is NEVER inferred from historical/online compaction drops
 * because Antigravity does not distinguish manual /compact from host auto-compaction in transcript.jsonl.
 * Priority for H:
 *   user absoluteThresholds -> user profile override -> live session reportedMaxTokens ->
 *   per-model hostObservedThreshold (from transcript/UI) -> builtin model spec ->
 *   explicit 1m tag -> Claude 1M-window generation (840k) -> family default (Gemini 4 = 512k).
 */
export function resolveModelProfile(
  modelName,
  { config, learnedModels = {}, reportedMaxTokens = null } = {}
) {
  const builtin = loadBuiltinProfiles();
  const key = String(modelName || '').trim();
  const family = detectModelFamily(key);
  const familyBase = builtin.families[family] || builtin.families.default;
  const modelBase = builtin.models[key] || {};
  const learned = learnedModels[key] || {};
  const userOverride = (config?.profiles && config.profiles[key]) || {};

  // TTL resolution: userOverride.ttlSec -> learned.ttlSec -> config.ttlDefaults[family] -> familyBase.ttlSec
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

  // Host threshold H resolution (strictly never using legacy drop-inferred learned.hostThreshold)
  const hasReportedLimit = Number.isFinite(reportedMaxTokens) && reportedMaxTokens >= MIN_THRESHOLD_TOKENS;
  const hasObservedHostLimit =
    Number.isFinite(learned.hostObservedThreshold) && learned.hostObservedThreshold >= MIN_THRESHOLD_TOKENS;
  const hasExplicit1m = EXPLICIT_1M_TAG_RE.test(key);
  const isClaudeLargeContext = !hasExplicit1m && CLAUDE_LARGE_CONTEXT_RE.test(key);

  let rawHostThreshold;
  let hostThresholdSource;
  if (Number.isFinite(config?.absoluteThresholds?.[key])) {
    rawHostThreshold = config.absoluteThresholds[key];
    hostThresholdSource = 'user_absolute';
  } else if (Number.isFinite(userOverride.hostThreshold)) {
    rawHostThreshold = userOverride.hostThreshold;
    hostThresholdSource = 'user_profile';
  } else if (hasReportedLimit) {
    rawHostThreshold = reportedMaxTokens;
    hostThresholdSource = 'host_session';
  } else if (hasObservedHostLimit) {
    rawHostThreshold = learned.hostObservedThreshold;
    hostThresholdSource = 'host_observed';
  } else if (Number.isFinite(modelBase.hostThreshold)) {
    rawHostThreshold = modelBase.hostThreshold;
    hostThresholdSource = 'builtin_model';
  } else if (hasExplicit1m) {
    rawHostThreshold = 1000000;
    hostThresholdSource = 'model_pattern';
  } else if (isClaudeLargeContext) {
    rawHostThreshold = 840000;
    hostThresholdSource = 'model_pattern';
  } else {
    rawHostThreshold = familyBase.hostThreshold;
    hostThresholdSource = 'family_default';
  }

  const hostThreshold = clampThreshold(rawHostThreshold);
  const baseContextWindow =
    userOverride.contextWindow ??
    modelBase.contextWindow ??
    (hasExplicit1m || isClaudeLargeContext ? 1000000 : familyBase.contextWindow);

  const profile = {
    model: key || 'unknown',
    family,
    contextWindow: Math.max(baseContextWindow || 0, hostThreshold),
    hostThreshold,
    hostThresholdSource,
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

  const preset = resolvePreset(config?.preset);
  const preRatio = Number.isFinite(config?.ratios?.pre) ? config.ratios.pre : 0.75;
  const midRatio = Number.isFinite(config?.ratios?.mid) ? config.ratios.mid : preset.midRatio;
  const emergencyRatio = Number.isFinite(config?.emergencyRatio) ? config.emergencyRatio : 0.95;

  const postTurnIdleRatio =
    config?.postTurn?.idleRatio === null
      ? preset.postTurnIdleRatio
      : Number.isFinite(config?.postTurn?.idleRatio)
        ? config.postTurn.idleRatio
        : preset.postTurnIdleRatio;
  const postTurnImmediateRatio =
    Number.isFinite(config?.postTurn?.immediateRatio)
      ? config.postTurn.immediateRatio
      : preset.postTurnImmediateRatio;
  const postTurnIdleDelaySec = computePostTurnIdleDelaySec(ttlSec, config?.postTurn?.idleDelaySec);
  const immediateDebounceSec = Number.isFinite(config?.postTurn?.immediateDebounceSec)
    ? Math.max(5, Math.round(config.postTurn.immediateDebounceSec))
    : preset.immediateDebounceSec;

  return {
    ...profile,
    postTurn: {
      preset: preset.id,
      presetLabel: preset.label,
      idleRatio: postTurnIdleRatio,
      immediateRatio: postTurnImmediateRatio,
      idleDelaySec: postTurnIdleDelaySec,
      immediateDebounceSec,
    },
    thresholds: {
      postTurnIdle: postTurnIdleRatio !== null ? clampThreshold(hostThreshold * postTurnIdleRatio) : null,
      postTurnImmediate: clampThreshold(hostThreshold * postTurnImmediateRatio),
      pre: clampThreshold(hostThreshold * preRatio),
      mid: clampThreshold(hostThreshold * midRatio),
      emergency: clampThreshold(hostThreshold * emergencyRatio),
    },
  };
}
