import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const COMPACT_PRESETS = Object.freeze({
  balanced: Object.freeze({
    id: 'balanced',
    label: '均衡',
    postTurnIdleRatio: 0.70,
    postTurnImmediateRatio: 0.85,
    immediateDebounceSec: 15,
    midRatio: 0.88,
  }),
  conservative: Object.freeze({
    id: 'conservative',
    label: '保守',
    postTurnIdleRatio: 0.80,
    postTurnImmediateRatio: 0.88,
    immediateDebounceSec: 15,
    midRatio: 0.90,
  }),
  guard: Object.freeze({
    id: 'guard',
    label: '仅兜底',
    postTurnIdleRatio: null,
    postTurnImmediateRatio: 0.88,
    immediateDebounceSec: 15,
    midRatio: 0.92,
  }),
});

export function resolvePreset(presetName) {
  const key = typeof presetName === 'string' ? presetName.trim().toLowerCase() : '';
  return COMPACT_PRESETS[key] || COMPACT_PRESETS.conservative;
}

export const DEFAULT_CONFIG = Object.freeze({
  mode: 'auto', // 'off' | 'observe' | 'auto'
  preset: 'conservative', // 'balanced' | 'conservative' | 'guard'
  lang: 'auto', // 'zh' | 'en' | 'auto'
  triggers: {
    postTurn: true,
    idleEdge: false,
    preTurn: false,
    midTask: false,
    turnEnd: false,
  },
  postTurn: {
    idleRatio: null,
    immediateRatio: null,
    idleDelaySec: null,
    immediateDebounceSec: 15,
    deferDelaySec: 60,
    maxDeferrals: 5,
  },
  idleEdge: {
    marginSec: 45,
    minRatio: 0.50,
    minHs: 0.70,
    defaultContinueProb: 0.50,
  },
  ratios: {
    pre: 0.75,
    mid: 0.90,
  },
  emergencyRatio: 0.95,
  absoluteThresholds: {},
  cooldownMinutes: 15,
  minGrowthTokens: 40000,
  cdp: {
    port: 'auto',
    dispatchTimeoutSec: 20,
  },
  verifyTimeoutSec: 180,
  maxRetries: 1,
  fallbackResume: true,
  profiles: {},
  ttlDefaults: {
    claude: 300,
    gemini: 900,
    default: 300,
  },
  retention: {
    doneDays: 7,
    failedDays: 7,
    logDays: 30,
    stateDays: 30,
  },
  anchor: {
    enabled: false,
  },
  ui: {
    composerButton: true,
    warnRatio: 0.65,
    highRatio: 0.80,
  },
});

export function resolveDataDir(env = process.env) {
  if (env.PLUGIN_DATA && env.PLUGIN_DATA.trim()) {
    return path.resolve(env.PLUGIN_DATA.trim());
  }
  const home = env.USERPROFILE || env.HOME || os.homedir();
  return path.join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-smart-compact');
}

function deepMerge(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return structuredClone(base);
  }
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue;
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      out[k] &&
      typeof out[k] === 'object' &&
      !Array.isArray(out[k])
    ) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function parseBool(v) {
  if (typeof v !== 'string') return undefined;
  const s = v.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return undefined;
}

function parseNum(v) {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const n = Number(v.trim());
  return Number.isFinite(n) ? n : undefined;
}

export function loadConfig(dataDir = resolveDataDir(), env = process.env) {
  let fileCfg = null;
  const cfgPath = path.join(dataDir, 'config.json');
  try {
    if (fs.existsSync(cfgPath)) {
      fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    }
  } catch {
    fileCfg = null;
  }

  const cfg = deepMerge(DEFAULT_CONFIG, fileCfg);

  // Environment overrides
  if (env.AGY_SMART_COMPACT_MODE) {
    const m = env.AGY_SMART_COMPACT_MODE.trim().toLowerCase();
    if (m === 'off' || m === 'observe' || m === 'auto') cfg.mode = m;
  }
  if (env.AGY_SMART_COMPACT_PRESET) {
    const p = env.AGY_SMART_COMPACT_PRESET.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(COMPACT_PRESETS, p)) cfg.preset = p;
  }
  if (env.AGY_SMART_COMPACT_LANG) {
    const l = env.AGY_SMART_COMPACT_LANG.trim().toLowerCase();
    if (l === 'zh' || l === 'en' || l === 'auto') cfg.lang = l;
  }
  const postTurnEnv = parseBool(env.AGY_SMART_COMPACT_POST_TURN);
  if (postTurnEnv !== undefined) cfg.triggers.postTurn = postTurnEnv;

  const preTurnEnv = parseBool(env.AGY_SMART_COMPACT_PRE_TURN);
  if (preTurnEnv !== undefined) cfg.triggers.preTurn = preTurnEnv;

  const midTaskEnv = parseBool(env.AGY_SMART_COMPACT_MID_TASK);
  if (midTaskEnv !== undefined) cfg.triggers.midTask = midTaskEnv;

  const idleEdgeEnv = parseBool(env.AGY_SMART_COMPACT_IDLE_EDGE);
  if (idleEdgeEnv !== undefined) cfg.triggers.idleEdge = idleEdgeEnv;

  const turnEndEnv = parseBool(env.AGY_SMART_COMPACT_TURN_END);
  if (turnEndEnv !== undefined) cfg.triggers.turnEnd = turnEndEnv;

  const postRatio = parseNum(env.AGY_SMART_COMPACT_RATIO_POST);
  if (postRatio !== undefined && postRatio > 0 && postRatio <= 1) cfg.postTurn.idleRatio = postRatio;

  const preRatio = parseNum(env.AGY_SMART_COMPACT_RATIO_PRE);
  if (preRatio !== undefined && preRatio > 0 && preRatio <= 1) cfg.ratios.pre = preRatio;

  const midRatio = parseNum(env.AGY_SMART_COMPACT_RATIO_MID);
  if (midRatio !== undefined && midRatio > 0 && midRatio <= 1) cfg.ratios.mid = midRatio;

  const cooldown = parseNum(env.AGY_SMART_COMPACT_COOLDOWN_MIN);
  if (cooldown !== undefined && cooldown >= 0) cfg.cooldownMinutes = cooldown;

  const minGrowth = parseNum(env.AGY_SMART_COMPACT_MIN_GROWTH);
  if (minGrowth !== undefined && minGrowth >= 0) cfg.minGrowthTokens = minGrowth;

  if (env.AGY_SMART_COMPACT_CDP_PORT) {
    const raw = env.AGY_SMART_COMPACT_CDP_PORT.trim();
    if (raw === 'auto') {
      cfg.cdp.port = 'auto';
    } else {
      const p = Number.parseInt(raw, 10);
      if (Number.isInteger(p) && p > 0 && p <= 65535) cfg.cdp.port = p;
    }
  }

  const anchorEnv = parseBool(env.AGY_SMART_COMPACT_ANCHOR);
  if (anchorEnv !== undefined) cfg.anchor.enabled = anchorEnv;

  return cfg;
}
