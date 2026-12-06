import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { discoverCdpPort, dispatchCompact, listTargets, pickAppPage } from '../../core/cdp-client.mjs';
import { loadConfig } from '../../core/config.mjs';
import { loadLearnedModels, resolveModelProfile } from '../../core/model-profiles.mjs';
import {
  appendDecisionLog,
  atomicWriteJson,
  hashCid,
  readSessionState,
} from '../../core/state-store.mjs';

export const COMPOSER_BRIDGE_BINDING = '__agySmartCompactBridgeV1';
const CID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function getEffectiveUiState({ dataDir, env = process.env, cid = '' }) {
  const config = loadConfig(dataDir, env);
  const mode = config.mode || 'auto';
  const autoEnabled = mode === 'auto';
  let contextTokens = 0;
  let hostThreshold = 512000;
  let phase = 'IDLE';

  if (cid && CID_RE.test(cid)) {
    const st = readSessionState(dataDir, cid);
    contextTokens = Number.isFinite(st.contextTokens) ? st.contextTokens : 0;
    phase = st.phase || 'IDLE';
    const learnedModels = loadLearnedModels(dataDir);
    const profile = resolveModelProfile(st.model || '', {
      config,
      learnedModels,
      reportedMaxTokens: st.reportedMaxTokens ?? null,
    });
    hostThreshold = profile.hostThreshold;
  }

  return {
    ok: true,
    mode,
    autoEnabled,
    contextTokens,
    hostThreshold,
    phase,
    uiEnabled: config.ui?.composerButton !== false,
  };
}

/**
 * Pure request handler for the renderer <-> sidecar CDP binding bridge.
 * Strictly localhost-only, validates all inputs, and persists mode toggles atomically.
 */
export async function handleComposerBridgeMessage(
  msg,
  {
    dataDir,
    env = process.env,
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
    return getEffectiveUiState({ dataDir, env, cid });
  }

  if (type === 'toggle-auto') {
    const enabled = Boolean(msg.enabled);
    const configPath = path.join(dataDir, 'config.json');
    const raw = readRawConfigFile(configPath);
    raw.mode = enabled ? 'auto' : 'off';
    atomicWriteJson(configPath, raw);

    appendDecisionLog(dataDir, {
      cidHash: cid ? hashCid(cid) : null,
      hook: 'ComposerUI',
      trigger: 'toggle_auto',
      action: enabled ? 'mode_auto' : 'mode_off',
      reason: 'user_toggled_composer_switch',
    });

    return getEffectiveUiState({ dataDir, env, cid });
  }

  if (type === 'compact-now') {
    if (!cid) {
      return { ok: false, reason: 'no_active_conversation' };
    }
    const config = loadConfig(dataDir, env);
    try {
      const rs = await getRunStateImpl(cid);
      if (rs && rs !== 'RUN_STATE_IDLE') {
        return { ok: false, reason: `conversation_not_idle:${rs}` };
      }
    } catch {
      // If Language Server check is unavailable, proceed with CDP input-empty safety guards
    }

    let dispatchRes;
    try {
      dispatchRes = await dispatchImpl({
        targetCid: cid,
        slashCmd: '/compact',
        tailText: '',
        portConfig: config.cdp?.port ?? 'auto',
        dispatchTimeoutMs: (config.cdp?.dispatchTimeoutSec ?? 20) * 1000,
        checkRunState: false,
      });
    } catch (err) {
      dispatchRes = { ok: false, reason: err?.message || 'dispatch_exception' };
    }

    appendDecisionLog(dataDir, {
      cidHash: hashCid(cid),
      hook: 'ComposerUI',
      trigger: 'manual_button',
      action: dispatchRes.ok ? 'dispatched' : 'blocked',
      reason: dispatchRes.ok ? dispatchRes.method || 'manual_compact' : dispatchRes.reason || 'dispatch_failed',
    });

    return {
      ok: Boolean(dispatchRes.ok),
      reason: dispatchRes.ok ? 'dispatched' : dispatchRes.reason || 'dispatch_failed',
    };
  }

  return { ok: false, reason: 'unknown_action' };
}

/**
 * Browser-side self-contained Shadow DOM widget injected via CDP.
 * Mounts a compact one-click compress button right next to `button[data-testid="model-selector-trigger"]`
 * with an upward hover popover containing the auto-compaction ON/OFF toggle switch.
 */
function browserWidgetBootstrap(bindingName, version) {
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

  function formatK(n) {
    if (!Number.isFinite(n) || n <= 0) return '0k';
    return `${Math.round(n / 1000)}k`;
  }

  function mapReasonText(reason) {
    const r = String(reason || '');
    if (r === 'dispatched') return '已触发 /compact';
    if (r === 'input_not_empty') return '输入框非空，请先清空';
    if (r.startsWith('conversation_not_idle')) return '当前回复进行中，请稍候';
    if (r === 'no_active_conversation') return '请先进入一个对话';
    if (r === 'bridge_unavailable' || r === 'bridge_timeout') return '后台服务未连接';
    return '触发失败，请重试';
  }

  const state = {
    mode: 'auto',
    autoEnabled: true,
    contextTokens: 0,
    hostThreshold: 512000,
    uiEnabled: true,
    busy: false,
    popoverOpen: false,
    feedbackText: '',
    feedbackKind: 'idle', // 'idle' | 'ok' | 'warn'
    lastCid: '',
  };

  let hostEl = null;
  let popHostEl = null;
  let shadow = null;
  let popShadow = null;
  let refs = null;
  let closeTimer = null;
  let feedbackTimer = null;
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
      transition: background-color 140ms ease, color 140ms ease, transform 120ms ease;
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
    .sc-dot {
      position: absolute;
      right: 4px;
      bottom: 4px;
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
    .sc-dot[data-mode="observe"] {
      background: #f59e0b;
    }
    .sc-wrap[data-theme="dark"] {
      --sc-icon: #a1a1aa;
      --sc-icon-hover: #f4f4f5;
      --sc-hover: rgba(255, 255, 255, 0.1);
      --sc-dot-ring: #1e1f22;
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
      min-width: 224px;
      padding: 10px 12px;
      border-radius: 12px;
      background: var(--sc-bg, #ffffff);
      border: 1px solid var(--sc-border, rgba(15, 23, 42, 0.1));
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
      gap: 10px;
      margin-bottom: 8px;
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
      font-variant-numeric: tabular-nums;
      color: var(--sc-muted, #6b7280);
      background: var(--sc-badge-bg, rgba(128, 128, 128, 0.1));
      padding: 1px 6px;
      border-radius: 999px;
      white-space: nowrap;
    }
    .sc-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding: 7px 0;
      border-top: 1px solid var(--sc-divider, rgba(128, 128, 128, 0.14));
      border-bottom: 1px solid var(--sc-divider, rgba(128, 128, 128, 0.14));
    }
    .sc-label-col {
      display: flex;
      flex-direction: column;
      gap: 2px;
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
    .sc-switch[aria-checked="true"] .sc-thumb {
      transform: translateX(15px);
    }
    .sc-foot {
      margin-top: 7px;
      font-size: 11px;
      color: var(--sc-muted, #6b7280);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      white-space: nowrap;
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
      --sc-divider: rgba(255, 255, 255, 0.1);
      --sc-switch-off: #4b5563;
    }
  `;

  function positionPopover() {
    if (!refs || !refs.btn || !refs.pop) return;
    const r = refs.btn.getBoundingClientRect();
    if (!r || (r.width === 0 && r.height === 0)) return;
    const cx = Math.max(120, Math.min(window.innerWidth - 120, r.left + r.width / 2));
    const topY = Math.max(150, r.top - 10);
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
        <button class="sc-btn" type="button" aria-label="一键压缩上下文" title="点击立即压缩上下文">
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
      <div class="sc-pop" role="dialog" aria-label="一键压缩设置" data-open="false" data-theme="light">
        <div class="sc-head">
          <span class="sc-title">智能压缩</span>
          <span class="sc-badge">就绪</span>
        </div>
        <div class="sc-row">
          <div class="sc-label-col">
            <span class="sc-label">自动压缩</span>
            <span class="sc-sub">已开启 · 按收益自动优化</span>
          </div>
          <button class="sc-switch" type="button" role="switch" aria-checked="true" aria-label="切换自动压缩">
            <span class="sc-thumb"></span>
          </button>
        </div>
        <div class="sc-foot" data-kind="idle">点击图标立即压缩当前对话</div>
      </div>
    `;

    const wrap = sh.querySelector('.sc-wrap');
    const btn = sh.querySelector('.sc-btn');
    const dot = sh.querySelector('.sc-dot');
    const pop = pSh.querySelector('.sc-pop');
    const badge = pSh.querySelector('.sc-badge');
    const toggleBtn = pSh.querySelector('.sc-switch');
    const sub = pSh.querySelector('.sc-sub');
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

    // Prevent composer input focus steal on mousedown
    wrap.addEventListener('mousedown', (e) => {
      e.stopPropagation();
    });
    pop.addEventListener('mousedown', (e) => {
      e.stopPropagation();
    });

    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (state.busy) return;
      const cid = getCurrentCid();
      if (!cid) {
        showFeedback('请先进入一个对话', 'warn');
        return;
      }
      state.busy = true;
      showFeedback('正在触发 /compact…', 'idle', 10000);
      render();
      const res = await callSidecar({ type: 'compact-now', cid });
      state.busy = false;
      if (res && res.ok) {
        showFeedback('✓ 已发送压缩指令', 'ok', 2800);
      } else {
        showFeedback(mapReasonText(res?.reason), 'warn', 3200);
      }
      render();
    });

    toggleBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const nextEnabled = !state.autoEnabled;
      state.autoEnabled = nextEnabled;
      state.mode = nextEnabled ? 'auto' : 'off';
      render();
      const res = await callSidecar({
        type: 'toggle-auto',
        enabled: nextEnabled,
        cid: getCurrentCid(),
      });
      if (res && res.ok) {
        applyStateResponse(res);
        showFeedback(nextEnabled ? '✓ 已开启自动压缩' : '已关闭自动压缩', nextEnabled ? 'ok' : 'idle', 2200);
      } else {
        showFeedback(mapReasonText(res?.reason), 'warn', 2600);
      }
      render();
    });

    hostEl = el;
    popHostEl = pEl;
    shadow = sh;
    popShadow = pSh;
    refs = { wrap, btn, dot, pop, badge, toggleBtn, sub, foot };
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
    if (Number.isFinite(res.contextTokens)) state.contextTokens = res.contextTokens;
    if (Number.isFinite(res.hostThreshold) && res.hostThreshold > 0) state.hostThreshold = res.hostThreshold;
    if (typeof res.uiEnabled === 'boolean') state.uiEnabled = res.uiEnabled;
  }

  function render() {
    if (!refs || !hostEl) return;
    const theme = detectDarkTheme() ? 'dark' : 'light';
    hostEl.style.display = state.uiEnabled ? 'inline-flex' : 'none';
    refs.wrap.setAttribute('data-theme', theme);
    refs.pop.setAttribute('data-theme', theme);
    refs.btn.setAttribute('data-busy', state.busy ? 'true' : 'false');
    refs.dot.setAttribute('data-mode', state.mode === 'auto' ? 'auto' : state.mode === 'observe' ? 'observe' : 'off');
    refs.pop.setAttribute('data-open', state.popoverOpen ? 'true' : 'false');
    if (state.popoverOpen) positionPopover();
    refs.toggleBtn.setAttribute('aria-checked', state.autoEnabled ? 'true' : 'false');
    refs.sub.textContent = state.autoEnabled
      ? '已开启 · 按收益自动优化'
      : state.mode === 'observe'
        ? '仅观测模式 · 不自动压缩'
        : '已关闭 · 仅手动点击生效';

    if (state.contextTokens > 0 && state.hostThreshold > 0) {
      const pct = Math.min(100, Math.round((state.contextTokens / state.hostThreshold) * 100));
      refs.badge.textContent = `${formatK(state.contextTokens)}/${formatK(state.hostThreshold)} · ${pct}%`;
    } else {
      refs.badge.textContent = state.autoEnabled ? '自动中' : '已暂停';
    }

    if (state.feedbackText) {
      refs.foot.textContent = state.feedbackText;
      refs.foot.setAttribute('data-kind', state.feedbackKind);
    } else {
      refs.foot.textContent = '点击图标立即压缩当前对话';
      refs.foot.setAttribute('data-kind', 'idle');
    }
  }

  async function refreshState() {
    if (disposed) return;
    const cid = getCurrentCid();
    state.lastCid = cid;
    const res = await callSidecar({ type: 'get-state', cid });
    if (res && res.ok) {
      applyStateResponse(res);
      render();
    }
  }

  function findAnchorSlot() {
    const modelBtn = document.querySelector('button[data-testid="model-selector-trigger"]');
    if (!modelBtn) return null;
    // Walk up from model-selector-trigger until its direct wrapper inside the left flex row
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
    // Clean up any duplicate stale hosts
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

  window.__agySmartCompactUiInstance = {
    ensureMounted,
    dispose() {
      disposed = true;
      observer.disconnect();
      clearInterval(pollTimer);
      if (closeTimer) clearTimeout(closeTimer);
      if (feedbackTimer) clearTimeout(feedbackTimer);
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
} = {}) {
  const fnSrc = browserWidgetBootstrap.toString();
  const ver = version || crypto.createHash('sha256').update(`${bindingName}:${fnSrc}`).digest('hex').slice(0, 16);
  return `(${fnSrc})(${JSON.stringify(bindingName)}, ${JSON.stringify(ver)});`;
}

/**
 * Lightweight persistent CDP session manager that attaches to Antigravity's app renderer,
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
  }) {
    this.dataDir = dataDir;
    this.env = env;
    this.dispatchImpl = dispatchImpl;
    this.getRunStateImpl = getRunStateImpl;
    this.intervalMs = intervalMs;
    this.bindingName = bindingName;
    this.source = buildComposerWidgetSource({ bindingName });
    this.ws = null;
    this.targetId = null;
    this.seq = 1;
    this.pending = new Map();
    this.timer = null;
    this.connecting = false;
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
    this.disconnect();
  }

  disconnect() {
    const ws = this.ws;
    this.ws = null;
    this.targetId = null;
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error('cdp_disconnected'));
    }
    this.pending.clear();
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  }

  sendCommand(method, params = {}, timeoutMs = 8000) {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error('cdp_not_open'));
    }
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp_timeout:${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async ensureConnected() {
    if (this.stopped || this.connecting) return;
    const config = loadConfig(this.dataDir, this.env);
    if (config.ui?.composerButton === false) {
      if (this.ws) this.disconnect();
      return;
    }
    if (this.ws && this.ws.readyState === 1) return;

    this.connecting = true;
    try {
      const port = discoverCdpPort({ portConfig: config.cdp?.port ?? 'auto', env: this.env });
      const targets = await listTargets(port, { timeoutMs: 3000 });
      const appTarget = pickAppPage(targets);
      if (!appTarget || !appTarget.webSocketDebuggerUrl) return;

      const ws = new WebSocket(appTarget.webSocketDebuggerUrl);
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

      this.ws = ws;
      this.targetId = appTarget.id || appTarget.webSocketDebuggerUrl;

      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const item = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(item.timer);
          if (msg.error) item.reject(new Error(msg.error.message || 'cdp_error'));
          else item.resolve(msg.result || {});
          return;
        }
        if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === this.bindingName) {
          void this.onBindingCalled(msg.params.payload);
        }
      });

      ws.addEventListener('close', () => {
        if (this.ws === ws) this.disconnect();
      });

      await this.sendCommand('Page.enable');
      await this.sendCommand('Runtime.enable');
      await this.sendCommand('Runtime.addBinding', { name: this.bindingName });
      await this.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: this.source });
      await this.sendCommand('Runtime.evaluate', { expression: this.source, returnByValue: false });
    } catch {
      this.disconnect();
    } finally {
      this.connecting = false;
    }
  }

  async onBindingCalled(rawPayload) {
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
    if (callId !== undefined && this.ws && this.ws.readyState === 1) {
      const expr = `window.__agySmartCompactBridgeResolve && window.__agySmartCompactBridgeResolve(${JSON.stringify(callId)}, ${JSON.stringify(response)});`;
      try {
        await this.sendCommand('Runtime.evaluate', { expression: expr, returnByValue: false });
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
