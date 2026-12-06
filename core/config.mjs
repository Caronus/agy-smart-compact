import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG = Object.freeze({
  mode: 'auto', // 'off' | 'observe' | 'auto'
  lang: 'auto', // 'zh' | 'en' | 'auto'
  triggers: {
    idleEdge: false,
    preTurn: true,
    midTask: true,
    turnEnd: false,
  },
  idleEdge: {
    marginSec: 45,
    minRatio: 0.50,
    minHs: 0.70,
    defaultContinueProb: 0.50,
  },
  ratios: {
    pre: 0.50,
    mid: 0.85,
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
  anchor: {
    enabled: false,
  },
  ui: {
    composerButton: true,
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
  if (env.AGY_SMART_COMPACT_LANG) {
    const l = env.AGY_SMART_COMPACT_LANG.trim().toLowerCase();
    if (l === 'zh' || l === 'en' || l === 'auto') cfg.lang = l;
  }
  const idleEdgeEnv = parseBool(env.AGY_SMART_COMPACT_IDLE_EDGE);
  if (idleEdgeEnv !== undefined) cfg.triggers.idleEdge = idleEdgeEnv;

  const turnEndEnv = parseBool(env.AGY_SMART_COMPACT_TURN_END);
  if (turnEndEnv !== undefined) cfg.triggers.turnEnd = turnEndEnv;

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
