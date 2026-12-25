import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { recordObservedHostThreshold } from '../../core/calibration.mjs';
import {
  discoverCdpPort,
  dispatchCompact,
  listAppPages,
  listTargets,
  loadSelectors,
} from '../../core/cdp-client.mjs';
import { COMPACT_PRESETS, loadConfig } from '../../core/config.mjs';
import {
  clampThreshold,
  getSessionReportedMaxTokens,
  loadLearnedModels,
  MAX_THRESHOLD_TOKENS,
  MIN_THRESHOLD_TOKENS,
  resolveModelProfile,
} from '../../core/model-profiles.mjs';
import { cancelPendingRequests, listPendingRequests } from '../../core/queue.mjs';
import {
  appendDecisionLog,
  atomicWriteJson,
  hashCid,
  listSessionStateFiles,
  readSessionState,
  writeSessionState,
} from '../../core/state-store.mjs';
import { computeTelemetry } from '../../core/telemetry.mjs';
import { readTranscriptTail } from '../../core/transcript-reader.mjs';

export const COMPOSER_BRIDGE_BINDING = '__agySmartCompactBridgeV1';
const CID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NON_PAUSING_KINDS = ['post_turn_idle', 'post_turn_immediate', 'idle_edge', 'turn_end'];

export function parseCompactTokenCount(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/,/g, '');
  const m = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(cleaned);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num < 0) return null;
  const unit = (m[2] || '').toLowerCase();
  const mult = unit === 'm' ? 1000000 : unit === 'k' ? 1000 : 1;
  return Math.round(num * mult);
}

/**
 * Extract `{ usedTokens, maxTokens }` from a host/composer context capacity label
 * such as `Ctx 45% (380.6K / 840K)` or `Context: 120,000 / 512,000`.
 */
export function parseContextCapacityText(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const re = /(\d[\d,]*(?:\.\d+)?\s*[kKmM]?)\s*\/\s*(\d[\d,]*(?:\.\d+)?\s*[kKmM]?)/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const usedTokens = parseCompactTokenCount(match[1]);
    const maxTokens = parseCompactTokenCount(match[2]);
    if (
      usedTokens === null ||
      maxTokens === null ||
      maxTokens < MIN_THRESHOLD_TOKENS ||
      maxTokens > MAX_THRESHOLD_TOKENS
    ) {
      continue;
    }
    if (usedTokens > maxTokens * 2.5) continue;
    return { usedTokens, maxTokens };
  }
  return null;
}

/**
 * Verify a DOM-observed `(usedTokens / maxTokens)` pair matches the active conversation's
 * transcript contextTokens before trusting or persisting it (prevents tab-switch races).
 */
export function isConsistentObservedHostContext(observed, sessionState) {
  if (!observed || typeof observed !== 'object') return false;
  const maxTokens = Number(observed.maxTokens);
  const usedTokens = Number(observed.usedTokens);
  if (
    !Number.isFinite(maxTokens) ||
    maxTokens < MIN_THRESHOLD_TOKENS ||
    maxTokens > MAX_THRESHOLD_TOKENS
  ) {
    return false;
  }
  const model = typeof sessionState?.model === 'string' ? sessionState.model.trim() : '';
  const ctx = Number(sessionState?.contextTokens);
  if (!model || !Number.isFinite(ctx) || ctx <= 0) return false;
  if (!Number.isFinite(usedTokens) || usedTokens <= 0) return false;
  const diff = Math.abs(usedTokens - ctx);
  const maxAllowedDiff = Math.max(40000, Math.round(Math.max(usedTokens, ctx) * 0.35));
  return diff <= maxAllowedDiff;
}

function readRawConfigFile(configPath) {
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch {
    // Fallback to empty object
  }
  return {};
}

function resolveTranscriptPathForCid({ dataDir, env = process.env, cid }) {
  if (!cid || !CID_RE.test(cid)) return null;
  const brainDir =
    env.ANTIGRAVITY_BRAIN_DIR && env.ANTIGRAVITY_BRAIN_DIR.trim()
      ? path.resolve(env.ANTIGRAVITY_BRAIN_DIR.trim())
      : path.resolve(dataDir, '..', '..', 'brain');
  return path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
}

/**
 * Keep UI context watermark fresh even when mode === 'off' or right after a manual /compact,
 * reading transcript.jsonl only when file size/mtime changed.
 */
function syncLiveSessionState({ dataDir, env = process.env, cid, nowMs = Date.now() }) {
  let state = readSessionState(dataDir, cid);
  const trPath = resolveTranscriptPathForCid({ dataDir, env, cid });
  if (!trPath) return state;

  try {
    if (!fs.existsSync(trPath)) return state;
    const stat = fs.statSync(trPath);
    const unchanged =
      stat.size === state.lastTranscriptSize &&
      Math.round(stat.mtimeMs) === Math.round(state.lastTranscriptMtimeMs);
    if (unchanged) return state;

    const tail = readTranscriptTail(trPath);
    if (!tail.exists) return state;

    const tel = computeTelemetry(tail.steps, state);
    const nextModel = tel.model || state.model;
    const sessionReportedMax = tel.reportedMaxTokens ?? getSessionReportedMaxTokens(state, nextModel);
    const sessionReportedModel =
      tel.reportedMaxTokens !== null
        ? tel.reportedMaxTokensModel || nextModel
        : sessionReportedMax !== null
          ? state.reportedMaxTokensModel || nextModel
          : '';
    if (tel.reportedMaxTokens !== null && nextModel) {
      try {
        recordObservedHostThreshold(dataDir, {
          model: nextModel,
          maxTokens: tel.reportedMaxTokens,
          source: 'transcript',
          nowMs,
        });
      } catch {
        // Best-effort host limit persistence
      }
    }
    const next = {
      ...state,
      model: nextModel,
      lastStepIdx: tel.lastStepIdx,
      lastOffset: tail.nextOffset,
      lastTranscriptSize: tail.size,
      lastTranscriptMtimeMs: tail.mtimeMs,
      contextTokens: tel.n,
      hitRate: tel.h,
      gAvg: tel.gAvg,
      lastStepAt: tel.lastStepAt,
      reportedMaxTokens: sessionReportedMax,
      reportedMaxTokensModel: sessionReportedModel,
    };

    if (tel.compactionDetected) {
      next.lastCompactionAt = tel.lastCheckpointAt || tel.lastEventAt || nowMs;
      next.lastCompactionPreTokens = tel.lastCheckpointPreTokens || state.contextTokens || 0;
      next.lastCompactionTokens = tel.n;
      next.midTaskBackoffUntil = 0;
      if (next.phase === 'TIMER') {
        next.phase = 'IDLE';
        next.timerReqId = null;
        next.timerFireAt = 0;
        next.timerKind = null;
      }
    } else if (
      next.lastCompactionAt === 0 &&
      tel.lastCheckpointAt > 0
    ) {
      next.lastCompactionAt = tel.lastCheckpointAt;
      next.lastCompactionPreTokens = tel.lastCheckpointPreTokens || 0;
      next.lastCompactionTokens = tel.compactedSinceLastPlanner ? 0 : tel.n;
    } else if (
      next.lastCompactionAt > 0 &&
      next.lastCompactionTokens === 0 &&
      tel.n > 0 &&
      !tel.compactedSinceLastPlanner
    ) {
      next.lastCompactionTokens = tel.n;
    }

    writeSessionState(dataDir, cid, next);
    state = next;
  } catch {
    // Best-effort live sync; fall back to cached session state
  }
  return state;
}

function getEffectiveUiState({
  dataDir,
  env = process.env,
  cid = '',
  nowMs = Date.now(),
  observedHostContext = null,
}) {
  const config = loadConfig(dataDir, env);
  const mode = config.mode || 'auto';
  const autoEnabled = mode === 'auto';
  const warnRatio = Number.isFinite(config.ui?.warnRatio) ? config.ui.warnRatio : 0.65;
  const highRatio = Number.isFinite(config.ui?.highRatio) ? config.ui.highRatio : 0.80;

  let st = null;
  let contextTokens = 0;
  let phase = 'IDLE';
  let timerKind = null;
  let timerFireAt = 0;
  let timerRemainingSec = 0;
  let autoMuted = false;
  let lastCompactionAt = 0;
  let lastCompactionPreTokens = 0;
  let lastCompactionTokens = 0;

  let learnedModels = loadLearnedModels(dataDir);
  let profile = resolveModelProfile('', { config, learnedModels });

  if (cid && CID_RE.test(cid)) {
    st = syncLiveSessionState({ dataDir, env, cid, nowMs });

    // Inherit live host capacity observed from the composer DOM after verifying consistency
    if (observedHostContext && isConsistentObservedHostContext(observedHostContext, st)) {
      const observedMax = clampThreshold(observedHostContext.maxTokens);
      const observedSource =
        typeof observedHostContext.source === 'string' && observedHostContext.source.trim()
          ? observedHostContext.source.trim()
          : 'composer_dom';
      if (st.reportedMaxTokens !== observedMax || st.reportedMaxTokensModel !== st.model) {
        st = {
          ...st,
          reportedMaxTokens: observedMax,
          reportedMaxTokensModel: st.model,
        };
        try {
          writeSessionState(dataDir, cid, st);
        } catch {
          // Best-effort session state sync
        }
      }
      try {
        const res = recordObservedHostThreshold(dataDir, {
          model: st.model,
          maxTokens: observedMax,
          source: observedSource,
          nowMs,
        });
        if (res?.updated) {
          learnedModels = loadLearnedModels(dataDir);
        }
      } catch {
        // Best-effort per-model host threshold cache
      }
    }

    contextTokens = Number.isFinite(st.contextTokens) ? st.contextTokens : 0;
    phase = st.phase || 'IDLE';
    autoMuted = Boolean(st.autoMuted);
    lastCompactionAt = Number.isFinite(st.lastCompactionAt) ? st.lastCompactionAt : 0;
    lastCompactionPreTokens = Number.isFinite(st.lastCompactionPreTokens) ? st.lastCompactionPreTokens : 0;
    lastCompactionTokens = Number.isFinite(st.lastCompactionTokens) ? st.lastCompactionTokens : 0;

    if (phase === 'TIMER' && Number.isFinite(st.timerFireAt) && st.timerFireAt > nowMs) {
      const pending = listPendingRequests(dataDir, cid);
      const hasLiveTimer = pending.some(
        (p) => (!st.timerReqId || p.payload.id === st.timerReqId) && NON_PAUSING_KINDS.includes(p.payload.kind)
      );
      if (hasLiveTimer) {
        timerFireAt = st.timerFireAt;
        timerKind = st.timerKind || null;
        timerRemainingSec = Math.max(0, Math.ceil((st.timerFireAt - nowMs) / 1000));
      } else {
        phase = 'IDLE';
      }
    } else if (phase === 'TIMER') {
      phase = 'IDLE';
    }

    profile = resolveModelProfile(st.model || '', {
      config,
      learnedModels,
      reportedMaxTokens: getSessionReportedMaxTokens(st, st.model || ''),
    });
  }

  const hostThreshold = profile.hostThreshold;
  const pct = hostThreshold > 0 && contextTokens > 0 ? Math.min(100, Math.round((contextTokens / hostThreshold) * 100)) : 0;
  const level =
    pct >= Math.round(highRatio * 100)
      ? 'high'
      : pct >= Math.round(warnRatio * 100)
        ? 'warn'
        : 'normal';

  return {
    ok: true,
    mode,
    autoEnabled,
    preset: profile.postTurn?.preset || 'conservative',
    postTurnIdleRatio: profile.postTurn?.idleRatio ?? null,
    postTurnImmediateRatio: profile.postTurn?.immediateRatio ?? 0.88,
    postTurnIdleDelaySec: profile.postTurn?.idleDelaySec ?? 780,
    warnRatio,
    highRatio,
    contextTokens,
    hostThreshold,
    hostThresholdSource: profile.hostThresholdSource || 'family_default',
    pct,
    level,
    phase,
    timerKind,
    timerFireAt,
    timerRemainingSec,
    autoMuted,
    lastCompactionAt,
    lastCompactionPreTokens,
    lastCompactionTokens,
    uiEnabled: config.ui?.composerButton !== false,
  };
}

function disarmAllTimers(dataDir) {
  for (const filePath of listSessionStateFiles(dataDir)) {
    const cidKey = path.basename(filePath, '.json');
    const st = readSessionState(dataDir, cidKey);
    if (st.phase === 'TIMER') {
      cancelPendingRequests(dataDir, st.cid || cidKey, { kinds: NON_PAUSING_KINDS });
      writeSessionState(dataDir, st.cid || cidKey, {
        ...st,
        phase: 'IDLE',
        timerReqId: null,
        timerFireAt: 0,
        timerKind: null,
      });
    }
  }
}

/**
 * Pure request handler for the renderer <-> sidecar CDP binding bridge.
 * Strictly localhost-only, validates all inputs, and persists toggles/presets atomically.
 */
export async function handleComposerBridgeMessage(
  msg,
  {
    dataDir,
    env = process.env,
    nowMs = Date.now(),
    dispatchImpl = dispatchCompact,
    getRunStateImpl = async () => 'RUN_STATE_IDLE',
  }
) {
  if (!msg || typeof msg !== 'object') {
    return { ok: false, reason: 'invalid_message' };
  }
  const type = String(msg.type || '');
  const cid = typeof msg.cid === 'string' && CID_RE.test(msg.cid.trim()) ? msg.cid.trim() : '';

  if (type === 'get-state') {
    const observedHostContext =
      msg.observedHostContext && typeof msg.observedHostContext === 'object' ? msg.observedHostContext : null;
    return getEffectiveUiState({ dataDir, env, cid, nowMs, observedHostContext });
  }

  if (type === 'toggle-auto') {
    const enabled = Boolean(msg.enabled);
    const configPath = path.join(dataDir, 'config.json');
    const raw = readRawConfigFile(configPath);
    raw.mode = enabled ? 'auto' : 'off';
    atomicWriteJson(configPath, raw);

    if (!enabled) {
      if (cid) cancelPendingRequests(dataDir, cid, { kinds: NON_PAUSING_KINDS });
      disarmAllTimers(dataDir);
    }

    appendDecisionLog(dataDir, {
      cidHash: cid ? hashCid(cid) : null,
      hook: 'ComposerUI',
      trigger: 'toggle_auto',
      action: enabled ? 'mode_auto' : 'mode_off',
      reason: 'user_toggled_composer_switch',
    });

    return getEffectiveUiState({ dataDir, env, cid, nowMs });
  }

  if (type === 'set-preset') {
    const presetKey = typeof msg.preset === 'string' ? msg.preset.trim().toLowerCase() : '';
    if (!Object.prototype.hasOwnProperty.call(COMPACT_PRESETS, presetKey)) {
      return { ok: false, reason: 'invalid_preset' };
    }
    const configPath = path.join(dataDir, 'config.json');
    const raw = readRawConfigFile(configPath);
    raw.preset = presetKey;
    // Clear explicit postTurn ratio overrides so preset selection takes immediate effect
    if (raw.postTurn && typeof raw.postTurn === 'object') {
      delete raw.postTurn.idleRatio;
      delete raw.postTurn.immediateRatio;
      if (Object.keys(raw.postTurn).length === 0) delete raw.postTurn;
    }
    atomicWriteJson(configPath, raw);

    appendDecisionLog(dataDir, {
      cidHash: cid ? hashCid(cid) : null,
      hook: 'ComposerUI',
      trigger: 'set_preset',
      action: `preset_${presetKey}`,
      reason: 'user_selected_composer_preset',
    });

    return getEffectiveUiState({ dataDir, env, cid, nowMs });
  }

  if (type === 'toggle-mute') {
    if (!cid) {
      return { ok: false, reason: 'no_active_conversation' };
    }
    const muted = Boolean(msg.muted);
    const st = readSessionState(dataDir, cid);
    st.autoMuted = muted;
    if (muted) {
      cancelPendingRequests(dataDir, cid, { kinds: NON_PAUSING_KINDS });
      if (st.phase === 'TIMER') {
        st.phase = 'IDLE';
        st.timerReqId = null;
        st.timerFireAt = 0;
        st.timerKind = null;
      }
    }
    writeSessionState(dataDir, cid, st);

    appendDecisionLog(dataDir, {
      cidHash: hashCid(cid),
      hook: 'ComposerUI',
      trigger: 'toggle_mute',
      action: muted ? 'session_muted' : 'session_unmuted',
      reason: 'user_toggled_session_mute',
    });

    return getEffectiveUiState({ dataDir, env, cid, nowMs });
  }

  if (type === 'cancel-timer') {
    if (!cid) {
      return { ok: false, reason: 'no_active_conversation' };
    }
    const cancelled = cancelPendingRequests(dataDir, cid, { kinds: NON_PAUSING_KINDS });
    const st = readSessionState(dataDir, cid);
    if (st.phase === 'TIMER' || cancelled.cancelledCount > 0) {
      st.phase = 'IDLE';
      st.timerReqId = null;
      st.timerFireAt = 0;
      st.timerKind = null;
      writeSessionState(dataDir, cid, st);
    }

    appendDecisionLog(dataDir, {
      cidHash: hashCid(cid),
      hook: 'ComposerUI',
      trigger: 'cancel_timer',
      action: 'cancelled_timer',
      reason: 'user_cancelled_from_popover',
      cancelledCount: cancelled.cancelledCount,
    });

    return getEffectiveUiState({ dataDir, env, cid, nowMs });
  }

  if (type === 'compact-now') {
    if (!cid) {
      return { ok: false, reason: 'no_active_conversation' };
    }
    const includeDraft = Boolean(msg.includeDraft);
    const config = loadConfig(dataDir, env);
    try {
      const rs = await getRunStateImpl(cid);
      if (rs && rs !== 'RUN_STATE_IDLE') {
        return { ok: false, reason: `conversation_not_idle:${rs}` };
      }
    } catch {
      // If Language Server check is unavailable, proceed with CDP input safety guards
    }

    let dispatchRes;
    try {
      dispatchRes = await dispatchImpl({
        targetCid: cid,
        slashCmd: '/compact',
        tailText: '',
        useExistingInputAsTail: includeDraft,
        portConfig: config.cdp?.port ?? 'auto',
        dispatchTimeoutMs: (config.cdp?.dispatchTimeoutSec ?? 20) * 1000,
        checkRunState: false,
      });
    } catch (err) {
      dispatchRes = { ok: false, reason: err?.message || 'dispatch_exception' };
    }

    // Only disarm pending auto timers after manual dispatch succeeds;
    // failed manual attempts (e.g. input_not_empty / selector mismatch) must preserve armed timers.
    if (dispatchRes.ok) {
      cancelPendingRequests(dataDir, cid, { kinds: NON_PAUSING_KINDS });
      const st = readSessionState(dataDir, cid);
      if (st.phase === 'TIMER') {
        st.phase = 'IDLE';
        st.timerReqId = null;
        st.timerFireAt = 0;
        st.timerKind = null;
        writeSessionState(dataDir, cid, st);
      }
    }

    appendDecisionLog(dataDir, {
      cidHash: hashCid(cid),
      hook: 'ComposerUI',
      trigger: 'manual_button',
      action: dispatchRes.ok ? 'dispatched' : 'blocked',
      reason: dispatchRes.ok ? dispatchRes.method || 'manual_compact' : dispatchRes.reason || 'dispatch_failed',
      includeDraft,
    });

    return {
      ok: Boolean(dispatchRes.ok),
      usedDraft: Boolean(dispatchRes.usedDraft),
      reason: dispatchRes.ok ? 'dispatched' : dispatchRes.reason || 'dispatch_failed',
    };
  }

  return { ok: false, reason: 'unknown_action' };
}

/**
 * Browser-side self-contained Shadow DOM widget injected via CDP across all Antigravity windows.
 * - Direct watermark level tint on button (normal / warn >=65% / high >=80%)
 * - Upward body-portal popover with auto switch, 3-tier preset selector, countdown+cancel,
 *   per-conversation mute, draft-aware compact action, and last compaction summary.
 * - Passive user-activity timestamp for non-disruptive cross-tab background compaction.
 */
function browserWidgetBootstrap(bindingName, version, inputSelector, decoratorSelector) {
  if (window !== window.top) return;
  if (window.__agySmartCompactUiVersion === version && window.__agySmartCompactUiInstance) {
    window.__agySmartCompactUiInstance.ensureMounted();
    return;
  }
  if (window.__agySmartCompactUiInstance) {
    try {
      window.__agySmartCompactUiInstance.dispose();
    } catch {
      // ignore
    }
  }
  window.__agySmartCompactUiVersion = version;

  const HOST_ID = 'agy-smart-compact-host';
  const POP_HOST_ID = 'agy-smart-compact-pop-host';
  const CID_RE = /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
  const pending = new Map();
  let reqSeq = 0;

  const markUserActivity = () => {
    window.__agySmartCompactLastInputAt = Date.now();
  };
  window.addEventListener('keydown', markUserActivity, true);
  window.addEventListener('pointerdown', markUserActivity, true);

  function callSidecar(payload) {
    return new Promise((resolve) => {
      if (typeof window[bindingName] !== 'function') {
        resolve({ ok: false, reason: 'bridge_unavailable' });
        return;
      }
      if (pending.size >= 8) {
        resolve({ ok: false, reason: 'bridge_busy' });
        return;
      }
      const id = ++reqSeq;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, reason: 'bridge_timeout' });
      }, 15000);
      pending.set(id, { resolve, timer });
      try {
        window[bindingName](JSON.stringify({ id, ...payload }));
      } catch {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ ok: false, reason: 'bridge_error' });
      }
    });
  }

  window.__agySmartCompactBridgeResolve = function (id, result) {
    const item = pending.get(id);
    if (!item) return;
    clearTimeout(item.timer);
    pending.delete(id);
    item.resolve(result);
  };

  function getCurrentCid() {
    const m = CID_RE.exec(window.location.pathname || '');
    return m ? m[1] : '';
  }

  function parseCompactTokenCount(raw) {
    if (typeof raw !== 'string') return null;
    const cleaned = raw.trim().replace(/,/g, '');
    const m = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(cleaned);
    if (!m) return null;
    const num = Number(m[1]);
    if (!Number.isFinite(num) || num < 0) return null;
    const unit = (m[2] || '').toLowerCase();
    const mult = unit === 'm' ? 1000000 : unit === 'k' ? 1000 : 1;
    return Math.round(num * mult);
  }

  function parseContextCapacityText(text) {
    if (typeof text !== 'string' || !text.trim()) return null;
    const re = /(\d[\d,]*(?:\.\d+)?\s*[kKmM]?)\s*\/\s*(\d[\d,]*(?:\.\d+)?\s*[kKmM]?)/g;
    let match;
    while ((match = re.exec(text)) !== null) {
      const usedTokens = parseCompactTokenCount(match[1]);
      const maxTokens = parseCompactTokenCount(match[2]);
      if (usedTokens === null || maxTokens === null || maxTokens < 16000 || maxTokens > 2000000) continue;
      if (usedTokens > maxTokens * 2.5) continue;
      return { usedTokens, maxTokens };
    }
    return null;
  }

  function observeHostContextFromDom() {
    try {
      const pulseHost = document.querySelector('#ag-pulse-status-bar');
      if (pulseHost && pulseHost.shadowRoot) {
        const nodes = pulseHost.shadowRoot.querySelectorAll(
          '[aria-label*="上下文" i], [aria-label*="context" i], [title*="Ctx " i], [title*="Context " i], #context-tokens'
        );
        for (const el of nodes) {
          const candidates = [el.getAttribute('title'), el.getAttribute('aria-label'), el.textContent];
          for (const text of candidates) {
            const parsed = parseContextCapacityText(text || '');
            if (parsed) return { ...parsed, source: 'composer_dom' };
          }
        }
      }

      const nativeNodes = document.querySelectorAll(
        '[data-testid*="context" i], [aria-label*="context window" i], [aria-label*="上下文窗口" i], [title*="context window" i], [title*="Ctx " i]'
      );
      for (const el of nativeNodes) {
        if (el.closest && (el.closest(`#${HOST_ID}`) || el.closest(`#${POP_HOST_ID}`))) continue;
        const candidates = [el.getAttribute('title'), el.getAttribute('aria-label'), el.textContent];
        for (const text of candidates) {
          const parsed = parseContextCapacityText(text || '');
          if (parsed) return { ...parsed, source: 'composer_dom' };
        }
      }
    } catch {
      // Best-effort passive DOM observation
    }
    return null;
  }

  function detectDarkTheme() {
    try {
      const root = document.documentElement;
      if (root.classList.contains('dark') || root.getAttribute('data-theme') === 'dark') return true;
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const nums = bg.match(/\d+/g);
      if (nums && nums.length >= 3) {
        const lum = 0.299 * Number(nums[0]) + 0.587 * Number(nums[1]) + 0.114 * Number(nums[2]);
        return lum < 128;
      }
    } catch {
      // ignore
    }
    return false;
  }

  function inspectComposerDraft() {
    try {
      const els = Array.from(document.querySelectorAll(inputSelector));
      const visible = els.filter((el) => {
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
      });
      if (visible.length !== 1) return { hasText: false, hasDecorators: false };
      const el = visible[0];
      const raw = typeof el.value === 'string' ? el.value : el.textContent || '';
      const norm = raw.replace(/\u200B/g, '').trim();
      const decorators = el.querySelectorAll(decoratorSelector).length;
      return { hasText: norm.length > 0, hasDecorators: decorators > 0 };
    } catch {
      return { hasText: false, hasDecorators: false };
    }
  }

  function formatK(n) {
    if (!Number.isFinite(n) || n <= 0) return '0k';
    return `${Math.round(n / 1000)}k`;
  }

  function formatCountdown(sec) {
    const s = Math.max(0, Math.ceil(sec));
    if (s < 60) return `${s}秒`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return rem > 0 ? `${m}分${rem}秒` : `${m}分钟`;
  }

  function formatClock(ts) {
    if (!Number.isFinite(ts) || ts <= 0) return '';
    try {
      const d = new Date(ts);
      const now = new Date();
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      const sameDay =
        d.getFullYear() === now.getFullYear() &&
        d.getMonth() === now.getMonth() &&
        d.getDate() === now.getDate();
      return sameDay ? `${hh}:${mm}` : `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
    } catch {
      return '';
    }
  }

  function mapReasonText(reason) {
    const r = String(reason || '');
    if (r === 'dispatched') return '已触发 /compact';
    if (r === 'input_not_empty') return '输入框非空（Shift+点击可附带草稿）';
    if (r === 'input_has_decorators') return '输入框含标签卡片，请手动使用 /compact';
    if (r === 'draft_clear_failed') return '草稿读取失败，请重试';
    if (r.startsWith('input_not_unique')) return '未定位到输入框（宿主界面可能已更新）';
    if (r === 'sidebar_link_not_found' || r === 'sidebar_nav_timeout') return '未能在侧栏定位当前对话';
    if (r === 'input_not_cleared_after_submit') return '指令未提交成功，请重试';
    if (r.startsWith('conversation_not_idle')) return '当前回复进行中，请稍候';
    if (r === 'no_active_conversation') return '请先进入一个对话';
    if (r === 'bridge_unavailable' || r === 'bridge_timeout') return '后台服务未连接';
    return '触发失败，请重试';
  }

  const state = {
    mode: 'auto',
    autoEnabled: true,
    preset: 'conservative',
    postTurnIdleRatio: 0.80,
    postTurnImmediateRatio: 0.88,
    postTurnIdleDelaySec: 780,
    warnRatio: 0.65,
    highRatio: 0.80,
    contextTokens: 0,
    hostThreshold: 512000,
    pct: 0,
    level: 'normal',
    phase: 'IDLE',
    timerKind: null,
    timerFireAt: 0,
    timerRemainingSec: 0,
    autoMuted: false,
    lastCompactionAt: 0,
    lastCompactionPreTokens: 0,
    lastCompactionTokens: 0,
    uiEnabled: true,
    busy: false,
    popoverOpen: false,
    feedbackText: '',
    feedbackKind: 'idle',
    lastCid: '',
  };

  let hostEl = null;
  let popHostEl = null;
  let shadow = null;
  let popShadow = null;
  let refs = null;
  let closeTimer = null;
  let feedbackTimer = null;
  let settleTimer = null;
  let cidChangedAt = 0;
  let rafScheduled = false;
  let disposed = false;

  const BTN_CSS = `
    :host {
      display: inline-flex;
      align-items: center;
      position: relative;
      margin-left: 2px;
      flex-shrink: 0;
      vertical-align: middle;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .sc-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
    }
    .sc-btn {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      padding: 0;
      border: none;
      border-radius: 9999px;
      background: transparent;
      color: var(--sc-icon, #5c5f66);
      cursor: pointer;
      transition: background-color 140ms ease, color 140ms ease, box-shadow 160ms ease, transform 120ms ease;
      outline: none;
      user-select: none;
    }
    .sc-btn:hover {
      background: var(--sc-hover, rgba(128, 128, 128, 0.13));
      color: var(--sc-icon-hover, #1f2328);
    }
    .sc-btn:active {
      transform: scale(0.93);
    }
    .sc-btn[data-level="warn"] {
      color: var(--sc-warn-fg, #d97706);
      background: var(--sc-warn-bg, rgba(245, 158, 11, 0.13));
      box-shadow: inset 0 0 0 1px var(--sc-warn-ring, rgba(245, 158, 11, 0.36));
    }
    .sc-btn[data-level="warn"]:hover {
      background: var(--sc-warn-bg-hover, rgba(245, 158, 11, 0.22));
      color: var(--sc-warn-fg, #b45309);
    }
    .sc-btn[data-level="high"] {
      color: var(--sc-high-fg, #dc2626);
      background: var(--sc-high-bg, rgba(239, 68, 68, 0.14));
      box-shadow: inset 0 0 0 1px var(--sc-high-ring, rgba(239, 68, 68, 0.45));
    }
    .sc-btn[data-level="high"]:hover {
      background: var(--sc-high-bg-hover, rgba(239, 68, 68, 0.22));
      color: var(--sc-high-fg, #b91c1c);
    }
    .sc-btn[data-timer="true"] {
      animation: sc-breathe 2.2s ease-in-out infinite;
    }
    .sc-btn[data-busy="true"] {
      cursor: progress;
      opacity: 0.72;
    }
    .sc-btn[data-busy="true"] svg {
      animation: sc-pulse 1s ease-in-out infinite;
    }
    @keyframes sc-pulse {
      0%, 100% { transform: scale(1); opacity: 1; }
      50% { transform: scale(0.84); opacity: 0.55; }
    }
    @keyframes sc-breathe {
      0%, 100% { box-shadow: inset 0 0 0 1px rgba(239, 68, 68, 0.42); }
      50% { box-shadow: inset 0 0 0 1.5px rgba(239, 68, 68, 0.78); }
    }
    .sc-dot {
      position: absolute;
      right: 3px;
      bottom: 3px;
      width: 6px;
      height: 6px;
      border-radius: 9999px;
      background: #22c55e;
      box-shadow: 0 0 0 1.5px var(--sc-dot-ring, #f8f5ec);
      transition: background-color 160ms ease;
      pointer-events: none;
    }
    .sc-dot[data-mode="off"] {
      background: #9ca3af;
    }
    .sc-dot[data-mode="muted"] {
      background: #64748b;
    }
    .sc-dot[data-mode="observe"] {
      background: #f59e0b;
    }
    .sc-wrap[data-theme="dark"] {
      --sc-icon: #a1a1aa;
      --sc-icon-hover: #f4f4f5;
      --sc-hover: rgba(255, 255, 255, 0.1);
      --sc-dot-ring: #1e1f22;
      --sc-warn-fg: #fbbf24;
      --sc-warn-bg: rgba(245, 158, 11, 0.16);
      --sc-warn-bg-hover: rgba(245, 158, 11, 0.25);
      --sc-warn-ring: rgba(251, 191, 36, 0.4);
      --sc-high-fg: #f87171;
      --sc-high-bg: rgba(239, 68, 68, 0.18);
      --sc-high-bg-hover: rgba(239, 68, 68, 0.28);
      --sc-high-ring: rgba(248, 113, 113, 0.48);
    }
  `;

  const POP_CSS = `
    :host {
      position: fixed;
      top: 0;
      left: 0;
      width: 0;
      height: 0;
      z-index: 2147483647;
      pointer-events: none;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .sc-pop {
      position: fixed;
      transform: translate(-50%, -100%) translateY(4px);
      width: 272px;
      padding: 11px 12px;
      border-radius: 12px;
      background: var(--sc-bg, #ffffff);
      border: 1px solid var(--sc-border, rgba(15, 23, 42, 0.11));
      box-shadow: var(--sc-shadow, 0 10px 28px rgba(15, 23, 42, 0.14), 0 2px 6px rgba(15, 23, 42, 0.06));
      color: var(--sc-text, #1f2328);
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
      transition: opacity 150ms ease, transform 150ms ease, visibility 150ms ease;
      box-sizing: border-box;
    }
    .sc-pop::after {
      content: "";
      position: absolute;
      left: 0;
      right: 0;
      top: 100%;
      height: 16px;
    }
    .sc-pop[data-open="true"] {
      opacity: 1;
      visibility: visible;
      pointer-events: auto;
      transform: translate(-50%, -100%) translateY(0);
    }
    .sc-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
    }
    .sc-title {
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.01em;
      color: var(--sc-text, #1f2328);
      white-space: nowrap;
    }
    .sc-badge {
      font-size: 11px;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      color: var(--sc-muted, #6b7280);
      background: var(--sc-badge-bg, rgba(128, 128, 128, 0.1));
      padding: 1px 7px;
      border-radius: 999px;
      white-space: nowrap;
    }
    .sc-badge[data-level="warn"] {
      color: #b45309;
      background: rgba(245, 158, 11, 0.16);
    }
    .sc-badge[data-level="high"] {
      color: #b91c1c;
      background: rgba(239, 68, 68, 0.16);
    }
    .sc-bar-wrap {
      position: relative;
      height: 4px;
      border-radius: 999px;
      background: var(--sc-bar-track, rgba(128, 128, 128, 0.15));
      margin-bottom: 9px;
      overflow: visible;
    }
    .sc-bar-fill {
      height: 100%;
      width: 0%;
      border-radius: 999px;
      background: #64748b;
      transition: width 220ms ease, background-color 180ms ease;
    }
    .sc-bar-fill[data-level="warn"] {
      background: #f59e0b;
    }
    .sc-bar-fill[data-level="high"] {
      background: #ef4444;
    }
    .sc-bar-mark {
      position: absolute;
      top: -2px;
      width: 2px;
      height: 8px;
      border-radius: 1px;
      background: var(--sc-mark, rgba(31, 35, 40, 0.45));
      transform: translateX(-1px);
      pointer-events: none;
    }
    .sc-timer {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 8px;
      margin-bottom: 8px;
      border-radius: 8px;
      background: var(--sc-timer-bg, rgba(245, 158, 11, 0.12));
      color: var(--sc-timer-fg, #b45309);
      font-size: 11px;
      font-variant-numeric: tabular-nums;
    }
    .sc-timer[data-show="true"] {
      display: flex;
    }
    .sc-timer-cancel {
      border: 1px solid currentColor;
      background: transparent;
      color: inherit;
      font-size: 10.5px;
      font-weight: 500;
      padding: 1px 7px;
      border-radius: 999px;
      cursor: pointer;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .sc-timer-cancel:hover {
      background: rgba(128, 128, 128, 0.12);
    }
    .sc-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 7px 0;
      border-top: 1px solid var(--sc-divider, rgba(128, 128, 128, 0.14));
    }
    .sc-row-compact {
      padding: 6px 0;
    }
    .sc-row[data-hidden="true"] {
      display: none;
    }
    .sc-label-col {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }
    .sc-label {
      font-size: 12px;
      font-weight: 500;
      color: var(--sc-text, #1f2328);
      white-space: nowrap;
    }
    .sc-sub {
      font-size: 11px;
      color: var(--sc-muted, #6b7280);
      white-space: nowrap;
    }
    .sc-switch {
      position: relative;
      width: 34px;
      height: 19px;
      border: none;
      border-radius: 999px;
      padding: 0;
      background: var(--sc-switch-off, #cbd5e1);
      cursor: pointer;
      transition: background-color 160ms ease;
      flex-shrink: 0;
      outline: none;
    }
    .sc-switch[aria-checked="true"] {
      background: #22c55e;
    }
    .sc-switch.sc-switch-mute[aria-checked="true"] {
      background: #f59e0b;
    }
    .sc-switch-sm {
      width: 30px;
      height: 17px;
    }
    .sc-thumb {
      position: absolute;
      top: 2px;
      left: 2px;
      width: 15px;
      height: 15px;
      border-radius: 999px;
      background: #ffffff;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.22);
      transition: transform 160ms ease;
    }
    .sc-switch-sm .sc-thumb {
      width: 13px;
      height: 13px;
    }
    .sc-switch[aria-checked="true"] .sc-thumb {
      transform: translateX(15px);
    }
    .sc-switch-sm[aria-checked="true"] .sc-thumb {
      transform: translateX(13px);
    }
    .sc-presets-block {
      padding: 7px 0;
      border-top: 1px solid var(--sc-divider, rgba(128, 128, 128, 0.14));
    }
    .sc-presets-block[data-dim="true"] {
      opacity: 0.62;
    }
    .sc-presets {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 4px;
      padding: 2px;
      border-radius: 8px;
      background: var(--sc-seg-bg, rgba(128, 128, 128, 0.1));
    }
    .sc-preset-btn {
      border: none;
      border-radius: 6px;
      background: transparent;
      color: var(--sc-muted, #6b7280);
      font-size: 11px;
      font-weight: 500;
      padding: 4px 2px;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
    }
    .sc-preset-btn:hover {
      color: var(--sc-text, #1f2328);
    }
    .sc-preset-btn[aria-pressed="true"] {
      background: var(--sc-seg-active, #ffffff);
      color: var(--sc-text, #1f2328);
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.12);
    }
    .sc-preset-desc {
      margin-top: 5px;
      font-size: 10.5px;
      color: var(--sc-muted, #6b7280);
      white-space: nowrap;
    }
    .sc-draft-btn {
      display: none;
      width: 100%;
      margin-top: 7px;
      padding: 5px 8px;
      border-radius: 8px;
      border: 1px solid var(--sc-draft-border, rgba(37, 99, 235, 0.28));
      background: var(--sc-draft-bg, rgba(37, 99, 235, 0.08));
      color: var(--sc-draft-fg, #1d4ed8);
      font-size: 11px;
      font-weight: 500;
      cursor: pointer;
      text-align: center;
      white-space: nowrap;
      transition: background-color 140ms ease;
    }
    .sc-draft-btn[data-show="true"] {
      display: block;
    }
    .sc-draft-btn:hover {
      background: var(--sc-draft-bg-hover, rgba(37, 99, 235, 0.15));
    }
    .sc-foot {
      margin-top: 7px;
      padding-top: 7px;
      border-top: 1px solid var(--sc-divider, rgba(128, 128, 128, 0.14));
      font-size: 11px;
      color: var(--sc-muted, #6b7280);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .sc-foot[data-kind="ok"] {
      color: #16a34a;
    }
    .sc-foot[data-kind="warn"] {
      color: #d97706;
    }
    .sc-pop[data-theme="dark"] {
      --sc-bg: #23252a;
      --sc-border: rgba(255, 255, 255, 0.12);
      --sc-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
      --sc-text: #f4f4f5;
      --sc-muted: #a1a1aa;
      --sc-badge-bg: rgba(255, 255, 255, 0.08);
      --sc-bar-track: rgba(255, 255, 255, 0.1);
      --sc-mark: rgba(255, 255, 255, 0.5);
      --sc-divider: rgba(255, 255, 255, 0.1);
      --sc-switch-off: #4b5563;
      --sc-seg-bg: rgba(255, 255, 255, 0.07);
      --sc-seg-active: #343740;
      --sc-timer-bg: rgba(245, 158, 11, 0.16);
      --sc-timer-fg: #fbbf24;
      --sc-draft-border: rgba(96, 165, 250, 0.35);
      --sc-draft-bg: rgba(96, 165, 250, 0.14);
      --sc-draft-bg-hover: rgba(96, 165, 250, 0.22);
      --sc-draft-fg: #93c5fd;
    }
    .sc-pop[data-theme="dark"] .sc-badge[data-level="warn"] {
      color: #fbbf24;
    }
    .sc-pop[data-theme="dark"] .sc-badge[data-level="high"] {
      color: #f87171;
    }
  `;

  function positionPopover() {
    if (!refs || !refs.btn || !refs.pop) return;
    const r = refs.btn.getBoundingClientRect();
    if (!r || (r.width === 0 && r.height === 0)) return;
    const cx = Math.max(144, Math.min(window.innerWidth - 144, r.left + r.width / 2));
    const topY = Math.max(220, r.top - 10);
    refs.pop.style.left = `${Math.round(cx)}px`;
    refs.pop.style.top = `${Math.round(topY)}px`;
  }

  function buildHost() {
    const el = document.createElement('span');
    el.id = HOST_ID;
    el.className = 'no-focus-agent-input';
    el.setAttribute('data-no-drag', '');
    const sh = el.attachShadow({ mode: 'open' });
    sh.innerHTML = `
      <style>${BTN_CSS}</style>
      <div class="sc-wrap" data-theme="light">
        <button class="sc-btn" type="button" data-level="normal" data-timer="false" aria-label="一键压缩上下文" title="点击立即压缩上下文">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M5 2.5L8 5.5L11 2.5" />
            <path d="M5 13.5L8 10.5L11 13.5" />
            <path d="M2.5 8H13.5" />
          </svg>
          <span class="sc-dot" data-mode="auto"></span>
        </button>
      </div>
    `;

    const pEl = document.createElement('div');
    pEl.id = POP_HOST_ID;
    pEl.className = 'no-focus-agent-input';
    pEl.setAttribute('data-no-drag', '');
    const pSh = pEl.attachShadow({ mode: 'open' });
    pSh.innerHTML = `
      <style>${POP_CSS}</style>
      <div class="sc-pop" role="dialog" aria-label="智能压缩控制面板" data-open="false" data-theme="light">
        <div class="sc-head">
          <span class="sc-title">智能压缩</span>
          <span class="sc-badge" data-level="normal">就绪</span>
        </div>
        <div class="sc-bar-wrap">
          <div class="sc-bar-fill" data-level="normal"></div>
          <div class="sc-bar-mark" style="left:80%"></div>
        </div>
        <div class="sc-timer" data-show="false">
          <span class="sc-timer-text"></span>
          <button class="sc-timer-cancel" type="button">取消</button>
        </div>
        <div class="sc-row">
          <div class="sc-label-col">
            <span class="sc-label">自动压缩</span>
            <span class="sc-sub">回合后静默整理 · 不拦截输入</span>
          </div>
          <button class="sc-switch" type="button" role="switch" aria-checked="true" aria-label="切换自动压缩">
            <span class="sc-thumb"></span>
          </button>
        </div>
        <div class="sc-presets-block" data-dim="false">
          <div class="sc-presets" role="group" aria-label="压缩档位">
            <button class="sc-preset-btn" type="button" data-preset="balanced" aria-pressed="false">均衡 70%</button>
            <button class="sc-preset-btn" type="button" data-preset="conservative" aria-pressed="true">保守 80%</button>
            <button class="sc-preset-btn" type="button" data-preset="guard" aria-pressed="false">仅兜底 88%</button>
          </div>
          <div class="sc-preset-desc">≥80% 空闲13m静默压 · ≥88% 收尾直压</div>
        </div>
        <div class="sc-row sc-row-compact" data-role="mute-row" data-hidden="false">
          <span class="sc-label">仅本对话暂停自动</span>
          <button class="sc-switch sc-switch-sm sc-switch-mute" type="button" role="switch" aria-checked="false" aria-label="本对话暂停自动压缩">
            <span class="sc-thumb"></span>
          </button>
        </div>
        <button class="sc-draft-btn" type="button" data-show="false">附带当前输入压缩（/compact 草稿）</button>
        <div class="sc-foot" data-kind="idle">点击立即压缩 · Shift+点击附带输入</div>
      </div>
    `;

    const wrap = sh.querySelector('.sc-wrap');
    const btn = sh.querySelector('.sc-btn');
    const dot = sh.querySelector('.sc-dot');
    const pop = pSh.querySelector('.sc-pop');
    const badge = pSh.querySelector('.sc-badge');
    const barFill = pSh.querySelector('.sc-bar-fill');
    const barMark = pSh.querySelector('.sc-bar-mark');
    const timerBox = pSh.querySelector('.sc-timer');
    const timerText = pSh.querySelector('.sc-timer-text');
    const timerCancelBtn = pSh.querySelector('.sc-timer-cancel');
    const toggleBtn = pSh.querySelector('.sc-switch');
    const sub = pSh.querySelector('.sc-sub');
    const presetsBlock = pSh.querySelector('.sc-presets-block');
    const presetBtns = Array.from(pSh.querySelectorAll('.sc-preset-btn'));
    const presetDesc = pSh.querySelector('.sc-preset-desc');
    const muteRow = pSh.querySelector('[data-role="mute-row"]');
    const muteBtn = pSh.querySelector('.sc-switch-mute');
    const draftBtn = pSh.querySelector('.sc-draft-btn');
    const foot = pSh.querySelector('.sc-foot');

    const openPop = () => {
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      state.popoverOpen = true;
      positionPopover();
      render();
      void refreshState();
    };
    const scheduleClosePop = () => {
      if (closeTimer) clearTimeout(closeTimer);
      closeTimer = setTimeout(() => {
        state.popoverOpen = false;
        render();
      }, 180);
    };

    wrap.addEventListener('mouseenter', openPop);
    wrap.addEventListener('mouseleave', scheduleClosePop);
    pop.addEventListener('mouseenter', openPop);
    pop.addEventListener('mouseleave', scheduleClosePop);

    wrap.addEventListener('mousedown', (e) => e.stopPropagation());
    pop.addEventListener('mousedown', (e) => e.stopPropagation());

    async function triggerManualCompact(includeDraft) {
      if (state.busy) return;
      const cid = getCurrentCid();
      if (!cid) {
        showFeedback('请先进入一个对话', 'warn');
        return;
      }
      state.busy = true;
      showFeedback(includeDraft ? '正在附带草稿触发 /compact…' : '正在触发 /compact…', 'idle', 10000);
      render();
      const res = await callSidecar({ type: 'compact-now', cid, includeDraft });
      state.busy = false;
      if (res && res.ok) {
        showFeedback(res.usedDraft ? '✓ 已附带草稿发送压缩' : '✓ 已发送压缩指令', 'ok', 2800);
        void refreshState();
      } else {
        showFeedback(mapReasonText(res?.reason), 'warn', 3400);
      }
      render();
    }

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void triggerManualCompact(Boolean(e.shiftKey));
    });

    draftBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void triggerManualCompact(true);
    });

    toggleBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const nextEnabled = !state.autoEnabled;
      state.autoEnabled = nextEnabled;
      state.mode = nextEnabled ? 'auto' : 'off';
      if (!nextEnabled) {
        state.phase = 'IDLE';
        state.timerFireAt = 0;
        state.timerRemainingSec = 0;
      }
      render();
      const res = await callSidecar({
        type: 'toggle-auto',
        enabled: nextEnabled,
        cid: getCurrentCid(),
      });
      if (res && res.ok) {
        applyStateResponse(res);
        showFeedback(nextEnabled ? '✓ 已开启回合后自动压缩' : '已关闭自动压缩', nextEnabled ? 'ok' : 'idle', 2200);
      } else {
        showFeedback(mapReasonText(res?.reason), 'warn', 2600);
      }
      render();
    });

    for (const pBtn of presetBtns) {
      pBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const presetKey = pBtn.getAttribute('data-preset') || 'conservative';
        state.preset = presetKey;
        render();
        const res = await callSidecar({
          type: 'set-preset',
          preset: presetKey,
          cid: getCurrentCid(),
        });
        if (res && res.ok) {
          applyStateResponse(res);
          const names = { balanced: '均衡 70%', conservative: '保守 80%', guard: '仅兜底 88%' };
          showFeedback(`✓ 已切换至 ${names[presetKey] || presetKey}`, 'ok', 2200);
        } else {
          showFeedback(mapReasonText(res?.reason), 'warn', 2600);
        }
        render();
      });
    }

    muteBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const cid = getCurrentCid();
      if (!cid) return;
      const nextMuted = !state.autoMuted;
      state.autoMuted = nextMuted;
      if (nextMuted) {
        state.phase = 'IDLE';
        state.timerFireAt = 0;
        state.timerRemainingSec = 0;
      }
      render();
      const res = await callSidecar({ type: 'toggle-mute', muted: nextMuted, cid });
      if (res && res.ok) {
        applyStateResponse(res);
        showFeedback(nextMuted ? '本对话已暂停自动压缩' : '✓ 本对话已恢复自动压缩', nextMuted ? 'idle' : 'ok', 2200);
      } else {
        showFeedback(mapReasonText(res?.reason), 'warn', 2600);
      }
      render();
    });

    timerCancelBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const cid = getCurrentCid();
      if (!cid) return;
      const res = await callSidecar({ type: 'cancel-timer', cid });
      if (res && res.ok) {
        applyStateResponse(res);
        showFeedback('已取消本次静默压缩', 'idle', 2400);
      } else {
        showFeedback(mapReasonText(res?.reason), 'warn', 2600);
      }
      render();
    });

    hostEl = el;
    popHostEl = pEl;
    shadow = sh;
    popShadow = pSh;
    refs = {
      wrap,
      btn,
      dot,
      pop,
      badge,
      barFill,
      barMark,
      timerBox,
      timerText,
      timerCancelBtn,
      toggleBtn,
      sub,
      presetsBlock,
      presetBtns,
      presetDesc,
      muteRow,
      muteBtn,
      draftBtn,
      foot,
    };
  }

  function showFeedback(text, kind = 'idle', ttlMs = 2600) {
    state.feedbackText = text;
    state.feedbackKind = kind;
    if (feedbackTimer) clearTimeout(feedbackTimer);
    if (ttlMs > 0) {
      feedbackTimer = setTimeout(() => {
        state.feedbackText = '';
        state.feedbackKind = 'idle';
        render();
      }, ttlMs);
    }
    render();
  }

  function applyStateResponse(res) {
    if (!res || !res.ok) return;
    if (typeof res.mode === 'string') state.mode = res.mode;
    if (typeof res.autoEnabled === 'boolean') state.autoEnabled = res.autoEnabled;
    if (typeof res.preset === 'string') state.preset = res.preset;
    if (res.postTurnIdleRatio === null || Number.isFinite(res.postTurnIdleRatio)) {
      state.postTurnIdleRatio = res.postTurnIdleRatio;
    }
    if (Number.isFinite(res.postTurnImmediateRatio)) state.postTurnImmediateRatio = res.postTurnImmediateRatio;
    if (Number.isFinite(res.postTurnIdleDelaySec)) state.postTurnIdleDelaySec = res.postTurnIdleDelaySec;
    if (Number.isFinite(res.warnRatio)) state.warnRatio = res.warnRatio;
    if (Number.isFinite(res.highRatio)) state.highRatio = res.highRatio;
    if (Number.isFinite(res.contextTokens)) state.contextTokens = res.contextTokens;
    if (Number.isFinite(res.hostThreshold) && res.hostThreshold > 0) state.hostThreshold = res.hostThreshold;
    if (Number.isFinite(res.pct)) state.pct = res.pct;
    if (typeof res.level === 'string') state.level = res.level;
    if (typeof res.phase === 'string') state.phase = res.phase;
    state.timerKind = res.timerKind || null;
    state.timerFireAt = Number.isFinite(res.timerFireAt) ? res.timerFireAt : 0;
    state.timerRemainingSec = Number.isFinite(res.timerRemainingSec) ? res.timerRemainingSec : 0;
    if (typeof res.autoMuted === 'boolean') state.autoMuted = res.autoMuted;
    if (Number.isFinite(res.lastCompactionAt)) state.lastCompactionAt = res.lastCompactionAt;
    if (Number.isFinite(res.lastCompactionPreTokens)) state.lastCompactionPreTokens = res.lastCompactionPreTokens;
    if (Number.isFinite(res.lastCompactionTokens)) state.lastCompactionTokens = res.lastCompactionTokens;
    if (typeof res.uiEnabled === 'boolean') state.uiEnabled = res.uiEnabled;
  }

  function render() {
    if (!refs || !hostEl) return;
    const theme = detectDarkTheme() ? 'dark' : 'light';
    const cid = getCurrentCid();
    const liveRemSec =
      state.phase === 'TIMER' && state.timerFireAt > Date.now()
        ? Math.max(0, Math.ceil((state.timerFireAt - Date.now()) / 1000))
        : 0;
    const hasTimer = liveRemSec > 0;

    hostEl.style.display = state.uiEnabled ? 'inline-flex' : 'none';
    refs.wrap.setAttribute('data-theme', theme);
    refs.pop.setAttribute('data-theme', theme);
    refs.btn.setAttribute('data-busy', state.busy ? 'true' : 'false');
    refs.btn.setAttribute('data-level', state.level || 'normal');
    refs.btn.setAttribute('data-timer', hasTimer ? 'true' : 'false');

    const dotMode = !state.autoEnabled
      ? state.mode === 'observe'
        ? 'observe'
        : 'off'
      : state.autoMuted
        ? 'muted'
        : 'auto';
    refs.dot.setAttribute('data-mode', dotMode);

    if (state.contextTokens > 0 && state.hostThreshold > 0) {
      refs.btn.title = `一键压缩上下文 · ${formatK(state.contextTokens)}/${formatK(state.hostThreshold)} (${state.pct}%)`;
    } else {
      refs.btn.title = '点击立即压缩上下文（Shift+点击附带输入框草稿）';
    }

    refs.pop.setAttribute('data-open', state.popoverOpen ? 'true' : 'false');
    if (state.popoverOpen) positionPopover();

    refs.toggleBtn.setAttribute('aria-checked', state.autoEnabled ? 'true' : 'false');
    refs.sub.textContent = state.autoEnabled
      ? state.autoMuted
        ? '全局开启 · 本对话已暂停'
        : '回合后静默整理 · 不拦截输入'
      : state.mode === 'observe'
        ? '仅观测模式 · 不自动压缩'
        : '已关闭 · 仅手动点击生效';

    refs.badge.setAttribute('data-level', state.level || 'normal');
    if (state.contextTokens > 0 && state.hostThreshold > 0) {
      refs.badge.textContent = `${formatK(state.contextTokens)}/${formatK(state.hostThreshold)} · ${state.pct}%`;
    } else if (state.lastCompactionAt > 0 && cid) {
      refs.badge.textContent = '已压缩 · 0%';
    } else {
      refs.badge.textContent = state.autoEnabled ? '自动中' : '已暂停';
    }

    refs.barFill.setAttribute('data-level', state.level || 'normal');
    refs.barFill.style.width = `${Math.max(0, Math.min(100, state.pct || 0))}%`;
    const markRatio =
      state.postTurnIdleRatio !== null && Number.isFinite(state.postTurnIdleRatio)
        ? state.postTurnIdleRatio
        : state.postTurnImmediateRatio || 0.88;
    refs.barMark.style.left = `${Math.max(5, Math.min(98, Math.round(markRatio * 100)))}%`;

    refs.timerBox.setAttribute('data-show', hasTimer ? 'true' : 'false');
    if (hasTimer) {
      const kindLabel = state.timerKind === 'post_turn_immediate' ? '收尾直压' : '静默压缩';
      refs.timerText.textContent = `⏳ ${formatCountdown(liveRemSec)}后${kindLabel}`;
    }

    refs.presetsBlock.setAttribute('data-dim', state.autoEnabled ? 'false' : 'true');
    for (const pBtn of refs.presetBtns) {
      const k = pBtn.getAttribute('data-preset');
      pBtn.setAttribute('aria-pressed', k === state.preset ? 'true' : 'false');
    }
    const idleMin = Math.max(1, Math.round((state.postTurnIdleDelaySec || 780) / 60));
    const immPct = Math.round((state.postTurnImmediateRatio || 0.88) * 100);
    if (state.postTurnIdleRatio !== null && Number.isFinite(state.postTurnIdleRatio)) {
      const idlePct = Math.round(state.postTurnIdleRatio * 100);
      refs.presetDesc.textContent = `≥${idlePct}% 空闲${idleMin}m热压 · ≥${immPct}% 收尾15s直压`;
    } else {
      refs.presetDesc.textContent = `仅 ≥${immPct}% 收尾15s直压 · 日常纯手动`;
    }

    refs.muteRow.setAttribute('data-hidden', cid ? 'false' : 'true');
    refs.muteBtn.setAttribute('aria-checked', state.autoMuted ? 'true' : 'false');

    const draftInfo = state.popoverOpen ? inspectComposerDraft() : { hasText: false, hasDecorators: false };
    refs.draftBtn.setAttribute('data-show', draftInfo.hasText && !draftInfo.hasDecorators ? 'true' : 'false');

    if (state.feedbackText) {
      refs.foot.textContent = state.feedbackText;
      refs.foot.setAttribute('data-kind', state.feedbackKind);
    } else if (state.lastCompactionAt > 0 && cid) {
      const clk = formatClock(state.lastCompactionAt);
      if (state.lastCompactionPreTokens > 0 && state.lastCompactionTokens > 0) {
        const drop = Math.max(
          0,
          Math.round((1 - state.lastCompactionTokens / state.lastCompactionPreTokens) * 100)
        );
        refs.foot.textContent = `上次压缩 ${clk} · ${formatK(state.lastCompactionPreTokens)}→${formatK(state.lastCompactionTokens)} (-${drop}%)`;
      } else if (state.lastCompactionPreTokens > 0) {
        refs.foot.textContent = `上次压缩 ${clk} · 原 ${formatK(state.lastCompactionPreTokens)}`;
      } else {
        refs.foot.textContent = `上次压缩 ${clk}`;
      }
      refs.foot.setAttribute('data-kind', 'idle');
    } else {
      refs.foot.textContent = '点击立即压缩 · Shift+点击附带输入';
      refs.foot.setAttribute('data-kind', 'idle');
    }
  }

  async function refreshState() {
    if (disposed) return;
    const cid = getCurrentCid();
    const now = Date.now();
    if (cid !== state.lastCid) {
      state.lastCid = cid;
      cidChangedAt = now;
      if (settleTimer) clearTimeout(settleTimer);
      if (cid) {
        settleTimer = setTimeout(() => {
          settleTimer = null;
          void refreshState();
        }, 1600);
      }
    }
    const settled = Boolean(cid) && (cidChangedAt === 0 || now - cidChangedAt >= 1500);
    const observedHostContext = settled ? observeHostContextFromDom() : null;
    const payload = observedHostContext
      ? { type: 'get-state', cid, observedHostContext }
      : { type: 'get-state', cid };
    const res = await callSidecar(payload);
    if (res && res.ok) {
      applyStateResponse(res);
      render();
    }
  }

  function findAnchorSlot() {
    const modelBtn = document.querySelector('button[data-testid="model-selector-trigger"]');
    if (!modelBtn) return null;
    let node = modelBtn;
    for (let i = 0; i < 6 && node.parentElement; i++) {
      const parent = node.parentElement;
      const cls = String(parent.className || '');
      if (cls.includes('flex-1') && cls.includes('items-center')) {
        return { container: parent, afterNode: node };
      }
      node = parent;
    }
    return { container: modelBtn.parentElement, afterNode: modelBtn };
  }

  function ensureMounted() {
    if (disposed) return;
    if (!hostEl) buildHost();
    for (const stale of document.querySelectorAll(`#${HOST_ID}`)) {
      if (stale !== hostEl) stale.remove();
    }
    for (const stale of document.querySelectorAll(`#${POP_HOST_ID}`)) {
      if (stale !== popHostEl) stale.remove();
    }
    if (document.body && popHostEl && popHostEl.parentElement !== document.body) {
      document.body.appendChild(popHostEl);
    }
    const anchor = findAnchorSlot();
    if (!anchor || !anchor.container) return;
    if (hostEl.parentElement !== anchor.container || hostEl.previousElementSibling !== anchor.afterNode) {
      anchor.afterNode.insertAdjacentElement('afterend', hostEl);
    }
    render();
    const cid = getCurrentCid();
    if (cid !== state.lastCid) {
      void refreshState();
    }
  }

  function scheduleEnsure() {
    if (disposed || rafScheduled) return;
    rafScheduled = true;
    requestAnimationFrame(() => {
      rafScheduled = false;
      ensureMounted();
    });
  }

  const observer = new MutationObserver(scheduleEnsure);
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }
  const pollTimer = setInterval(() => {
    if (disposed) return;
    ensureMounted();
    void refreshState();
  }, 5000);
  const countdownTimer = setInterval(() => {
    if (disposed) return;
    if (state.popoverOpen && state.phase === 'TIMER' && state.timerFireAt > 0) {
      render();
    }
  }, 1000);

  window.__agySmartCompactUiInstance = {
    ensureMounted,
    dispose() {
      disposed = true;
      window.removeEventListener('keydown', markUserActivity, true);
      window.removeEventListener('pointerdown', markUserActivity, true);
      observer.disconnect();
      clearInterval(pollTimer);
      clearInterval(countdownTimer);
      if (closeTimer) clearTimeout(closeTimer);
      if (feedbackTimer) clearTimeout(feedbackTimer);
      if (settleTimer) clearTimeout(settleTimer);
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.resolve({ ok: false, reason: 'disposed' });
      }
      pending.clear();
      if (hostEl && hostEl.parentElement) hostEl.remove();
      if (popHostEl && popHostEl.parentElement) popHostEl.remove();
      hostEl = null;
      popHostEl = null;
      shadow = null;
      popShadow = null;
      refs = null;
      delete window.__agySmartCompactUiInstance;
    },
  };

  ensureMounted();
  void refreshState();
}

export function buildComposerWidgetSource({
  bindingName = COMPOSER_BRIDGE_BINDING,
  version = null,
  selectors = loadSelectors(),
} = {}) {
  const fnSrc = browserWidgetBootstrap.toString();
  const inputSel = selectors?.inputSelector || '[contenteditable="true"][role="textbox"]';
  const decSel = selectors?.lexicalDecoratorSelector || '[data-lexical-decorator="true"]';
  const ver =
    version ||
    crypto.createHash('sha256').update(`${bindingName}:${inputSel}:${decSel}:${fnSrc}`).digest('hex').slice(0, 16);
  return `(${fnSrc})(${JSON.stringify(bindingName)}, ${JSON.stringify(ver)}, ${JSON.stringify(inputSel)}, ${JSON.stringify(decSel)});`;
}

/**
 * Multi-window persistent CDP session manager that attaches to ALL open Antigravity app renderers,
 * injects the composer button widget, and serves bridge calls locally.
 */
export class ComposerUiManager {
  constructor({
    dataDir,
    env = process.env,
    dispatchImpl = dispatchCompact,
    getRunStateImpl = async () => 'RUN_STATE_IDLE',
    intervalMs = 4000,
    bindingName = COMPOSER_BRIDGE_BINDING,
    listTargetsImpl = listTargets,
    WebSocketImpl = globalThis.WebSocket,
  }) {
    this.dataDir = dataDir;
    this.env = env;
    this.dispatchImpl = dispatchImpl;
    this.getRunStateImpl = getRunStateImpl;
    this.intervalMs = intervalMs;
    this.bindingName = bindingName;
    this.listTargetsImpl = listTargetsImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.source = buildComposerWidgetSource({ bindingName });
    this.sessions = new Map(); // targetId -> { targetId, ws, seq, pending, closed }
    this.timer = null;
    this.syncing = false;
    this.stopped = false;
  }

  start() {
    if (this.timer) return;
    this.stopped = false;
    void this.ensureConnected();
    this.timer = setInterval(() => {
      void this.ensureConnected();
    }, this.intervalMs);
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.disconnectAll();
  }

  disconnectSession(targetId) {
    const sess = this.sessions.get(targetId);
    if (!sess) return;
    sess.closed = true;
    this.sessions.delete(targetId);
    for (const item of sess.pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error('cdp_disconnected'));
    }
    sess.pending.clear();
    if (sess.ws) {
      try {
        sess.ws.close();
      } catch {
        // ignore
      }
    }
  }

  disconnectAll() {
    for (const id of [...this.sessions.keys()]) {
      this.disconnectSession(id);
    }
  }

  sendCommand(sess, method, params = {}, timeoutMs = 8000) {
    if (!sess || sess.closed || !sess.ws || sess.ws.readyState !== 1) {
      return Promise.reject(new Error('cdp_not_open'));
    }
    const id = sess.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        sess.pending.delete(id);
        reject(new Error(`cdp_timeout:${method}`));
      }, timeoutMs);
      sess.pending.set(id, { resolve, reject, timer });
      try {
        sess.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        sess.pending.delete(id);
        reject(err);
      }
    });
  }

  async attachPage(appTarget) {
    const targetId = appTarget.id || appTarget.webSocketDebuggerUrl;
    if (!targetId || !appTarget.webSocketDebuggerUrl) return;
    if (this.sessions.has(targetId)) {
      const existing = this.sessions.get(targetId);
      if (existing && !existing.closed && existing.ws && existing.ws.readyState === 1) return;
      this.disconnectSession(targetId);
    }

    const ws = new this.WebSocketImpl(appTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('ws_open_timeout')), 5000);
      ws.addEventListener(
        'open',
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true }
      );
      ws.addEventListener(
        'error',
        () => {
          clearTimeout(t);
          reject(new Error('ws_open_error'));
        },
        { once: true }
      );
    });

    const sess = { targetId, ws, seq: 1, pending: new Map(), closed: false };
    this.sessions.set(targetId, sess);

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.id && sess.pending.has(msg.id)) {
        const item = sess.pending.get(msg.id);
        sess.pending.delete(msg.id);
        clearTimeout(item.timer);
        if (msg.error) item.reject(new Error(msg.error.message || 'cdp_error'));
        else item.resolve(msg.result || {});
        return;
      }
      if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === this.bindingName) {
        void this.onBindingCalled(sess, msg.params.payload);
      }
    });

    ws.addEventListener('close', () => {
      if (this.sessions.get(targetId) === sess) {
        this.disconnectSession(targetId);
      }
    });

    try {
      await this.sendCommand(sess, 'Page.enable');
      await this.sendCommand(sess, 'Runtime.enable');
      await this.sendCommand(sess, 'Runtime.addBinding', { name: this.bindingName });
      await this.sendCommand(sess, 'Page.addScriptToEvaluateOnNewDocument', { source: this.source });
      await this.sendCommand(sess, 'Runtime.evaluate', { expression: this.source, returnByValue: false });
    } catch {
      this.disconnectSession(targetId);
    }
  }

  async ensureConnected() {
    if (this.stopped || this.syncing) return;
    const config = loadConfig(this.dataDir, this.env);
    if (config.ui?.composerButton === false) {
      this.disconnectAll();
      return;
    }

    this.syncing = true;
    try {
      const port = discoverCdpPort({ portConfig: config.cdp?.port ?? 'auto', env: this.env });
      const targets = await this.listTargetsImpl(port, { timeoutMs: 3000 });
      const appPages = listAppPages(targets);
      const activeIds = new Set(appPages.map((t) => t.id || t.webSocketDebuggerUrl));

      for (const id of [...this.sessions.keys()]) {
        const s = this.sessions.get(id);
        if (!activeIds.has(id) || !s || s.closed || !s.ws || s.ws.readyState !== 1) {
          this.disconnectSession(id);
        }
      }

      for (const page of appPages) {
        if (this.stopped) break;
        try {
          await this.attachPage(page);
        } catch {
          // Keep trying other windows cleanly
        }
      }
    } catch {
      // Transient CDP unavailability; retain nothing broken
    } finally {
      this.syncing = false;
    }
  }

  async onBindingCalled(sess, rawPayload) {
    let parsed;
    try {
      parsed = JSON.parse(String(rawPayload || '{}'));
    } catch {
      return;
    }
    const callId = parsed?.id;
    let response;
    try {
      response = await handleComposerBridgeMessage(parsed, {
        dataDir: this.dataDir,
        env: this.env,
        dispatchImpl: this.dispatchImpl,
        getRunStateImpl: this.getRunStateImpl,
      });
    } catch (err) {
      response = { ok: false, reason: err?.message || 'handler_error' };
    }
    if (callId !== undefined && sess && !sess.closed && sess.ws && sess.ws.readyState === 1) {
      const expr = `window.__agySmartCompactBridgeResolve && window.__agySmartCompactBridgeResolve(${JSON.stringify(callId)}, ${JSON.stringify(response)});`;
      try {
        await this.sendCommand(sess, 'Runtime.evaluate', { expression: expr, returnByValue: false });
      } catch {
        // Ignore if renderer navigated mid-call
      }
    }
  }
}

export function startComposerUi(options) {
  const mgr = new ComposerUiManager(options);
  mgr.start();
  return mgr;
}
