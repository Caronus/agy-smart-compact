import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toSingleLine } from './message-builder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SELECTORS_PATH = path.resolve(__dirname, '..', 'profiles', 'ui-selectors.json');

let cachedSelectors = null;

export function loadSelectors(versionKey = 'default') {
  if (!cachedSelectors) {
    cachedSelectors = JSON.parse(fs.readFileSync(SELECTORS_PATH, 'utf8'));
  }
  return cachedSelectors[versionKey] || cachedSelectors.default;
}

/**
 * Discover CDP port (D3 revised):
 * 1. Explicit numeric portOverride or AGY_SMART_COMPACT_CDP_PORT
 * 2. %APPDATA%/Antigravity/DevToolsActivePort first line
 */
export function discoverCdpPort({ portConfig = 'auto', env = process.env, portFilePath = null } = {}) {
  if (typeof portConfig === 'number' && Number.isInteger(portConfig) && portConfig > 0) {
    return portConfig;
  }
  if (env.AGY_SMART_COMPACT_CDP_PORT && env.AGY_SMART_COMPACT_CDP_PORT !== 'auto') {
    const parsed = Number.parseInt(env.AGY_SMART_COMPACT_CDP_PORT, 10);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) return parsed;
  }

  const appData = env.APPDATA || path.join(env.USERPROFILE || '', 'AppData', 'Roaming');
  const filePath = portFilePath || path.join(appData, 'Antigravity', 'DevToolsActivePort');
  if (!fs.existsSync(filePath)) {
    throw new Error(`DevToolsActivePort not found at ${filePath}`);
  }
  const firstLine = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)[0]?.trim();
  const port = Number.parseInt(firstLine || '', 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid port in DevToolsActivePort: ${firstLine}`);
  }
  return port;
}

export async function listTargets(port, { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const res = await fetchImpl(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`CDP /json/list HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data)) throw new Error('CDP /json/list did not return array');
  return data;
}

export function listAppPages(targets, { selectors = loadSelectors() } = {}) {
  const re = new RegExp(selectors.pageUrlPattern);
  return (Array.isArray(targets) ? targets : []).filter(
    (t) => t && t.type === 'page' && typeof t.url === 'string' && re.test(t.url)
  );
}

export function pickAppPage(targets, { targetCid = null, selectors = loadSelectors() } = {}) {
  const pages = listAppPages(targets, { selectors });
  if (pages.length === 0) {
    throw new Error('No Antigravity app page target found in /json/list');
  }
  if (targetCid) {
    const exact = pages.find((t) => {
      try {
        const u = new URL(t.url);
        return u.pathname === `/c/${targetCid}` || u.pathname.startsWith(`/c/${targetCid}/`);
      } catch {
        return false;
      }
    });
    if (exact) return exact;
  }
  return pages[0];
}

export async function connectCdp(wsUrl, { requestTimeoutMs = 10000, WebSocketImpl = globalThis.WebSocket } = {}) {
  if (!wsUrl) throw new Error('wsUrl is required');
  const ws = new WebSocketImpl(wsUrl);
  let nextId = 1;
  const pending = new Map();
  let closed = false;

  const failAll = (err) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pending.delete(id);
    }
  };

  await new Promise((resolve, reject) => {
    const openTimer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      reject(new Error(`CDP WebSocket open timeout after ${requestTimeoutMs}ms`));
    }, requestTimeoutMs);

    ws.addEventListener('open', () => {
      clearTimeout(openTimer);
      resolve();
    });
    ws.addEventListener('error', (ev) => {
      clearTimeout(openTimer);
      const err = new Error(`CDP WebSocket error: ${ev?.message || 'connection failed'}`);
      failAll(err);
      reject(err);
    });
    ws.addEventListener('close', () => {
      closed = true;
      failAll(new Error('CDP WebSocket closed'));
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch {
        return;
      }
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method} error (${msg.error.code}): ${msg.error.message}`));
        } else {
          entry.resolve(msg.result);
        }
      }
    });
  });

  function send(method, params = {}) {
    if (closed || ws.readyState !== 1) {
      return Promise.reject(new Error(`CDP WebSocket not open for ${method}`));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${requestTimeoutMs}ms`));
      }, requestTimeoutMs);
      pending.set(id, { method, resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  function close() {
    closed = true;
    failAll(new Error('CDP session closed'));
    try {
      ws.close();
    } catch {}
  }

  return { send, close };
}

export async function evaluate(sess, expression) {
  const res = await sess.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res?.exceptionDetails) {
    const desc =
      res.exceptionDetails.exception?.description ||
      res.exceptionDetails.text ||
      'Runtime.evaluate exception';
    throw new Error(desc);
  }
  return res?.result?.value;
}

export async function getRouteCid(sess, selectors = loadSelectors()) {
  const pathname = await evaluate(sess, 'location.pathname');
  if (typeof pathname !== 'string') return null;
  const m = new RegExp(selectors.routeCidPattern).exec(pathname);
  return m ? m[1] : null;
}

/**
 * Documented ConversationService/GetConversation idle check (S1/S5).
 */
export async function getConversationRunState(
  cid,
  { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}
) {
  const addr = env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) return null;

  const res = await fetchImpl(`http://${addr}/product.v1.ConversationService/GetConversation`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf,
    },
    body: JSON.stringify({ conversationId: cid }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`GetConversation HTTP ${res.status}`);
  const data = await res.json();
  const conv = data?.conversation ?? data;
  return conv?.state?.runState || null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function clickSidebarLink(sess, targetCid, selectors, timeoutMs = 4000) {
  const clicked = await evaluate(
    sess,
    `(() => {
      const links = Array.from(document.querySelectorAll(${JSON.stringify(selectors.sidebarLinkSelector)}));
      const match = links.find((a) => {
        try {
          return new URL(a.getAttribute('href'), location.origin).pathname === '/c/${targetCid}';
        } catch { return false; }
      });
      if (!match) return false;
      match.click();
      return true;
    })()`
  );
  if (!clicked) return { ok: false, reason: 'sidebar_link_not_found' };

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const cur = await getRouteCid(sess, selectors);
    if (cur === targetCid) {
      const ready = await evaluate(
        sess,
        `(() => {
          const els = Array.from(document.querySelectorAll(${JSON.stringify(selectors.inputSelector)}));
          return els.filter((el) => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
          }).length;
        })()`
      );
      if (ready === 1) return { ok: true, elapsedMs: Date.now() - start };
    }
    await sleep(100);
  }
  return { ok: false, reason: 'sidebar_nav_timeout' };
}

async function sendEnterKey(sess) {
  await sess.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    text: '\r',
  });
  await sess.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
}

async function sendBackspaceKey(sess) {
  await sess.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Backspace',
    code: 'Backspace',
    windowsVirtualKeyCode: 8,
    nativeVirtualKeyCode: 8,
  });
  await sess.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Backspace',
    code: 'Backspace',
    windowsVirtualKeyCode: 8,
    nativeVirtualKeyCode: 8,
  });
}

/**
 * Dispatch `/compact` (or `/compact <tailText>`) silently via CDP using all Phase 0 frozen guards:
 * - S6: exact INPUT_SEL, input must be empty (unless useExistingInputAsTail=true), double route check
 * - S5: sidebar click only; optional LS runState === RUN_STATE_IDLE check
 * - S3: 2-step Lexical chip sequence (/compact -> Enter -> optional ' ' + tailText -> Enter)
 * - v0.2: optional yieldIfOtherTabBusy prevents tab-switch flicker while user is active elsewhere;
 *         optional useExistingInputAsTail converts plain-text draft into `/compact <draft>`.
 */
export async function dispatchCompact({
  targetCid,
  slashCmd = '/compact',
  tailText = '',
  portConfig = 'auto',
  selectors = loadSelectors(),
  returnToOriginal = true,
  checkRunState = true,
  yieldIfOtherTabBusy = false,
  otherTabIdleGuardMs = 30000,
  useExistingInputAsTail = false,
  dispatchTimeoutMs = 20000,
  stepDelayMs = 250,
  env = process.env,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  portFilePath = null,
}) {
  if (!targetCid) throw new Error('targetCid is required');

  if (checkRunState) {
    const runState = await getConversationRunState(targetCid, { env, fetchImpl });
    if (runState && runState !== 'RUN_STATE_IDLE') {
      return { ok: false, reason: `conversation_not_idle:${runState}` };
    }
  }

  const port = discoverCdpPort({ portConfig, env, portFilePath });
  const targets = await listTargets(port, { fetchImpl });
  const page = pickAppPage(targets, { targetCid, selectors });
  const sess = await connectCdp(page.webSocketDebuggerUrl, {
    requestTimeoutMs: Math.min(10000, dispatchTimeoutMs),
    WebSocketImpl,
  });

  const inputStateExpr = `(() => {
    const els = Array.from(document.querySelectorAll(${JSON.stringify(selectors.inputSelector)}));
    const visible = els.filter((el) => {
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    });
    if (visible.length !== 1) return { ok: false, visibleCount: visible.length, len: -1, decorators: -1 };
    const el = visible[0];
    const raw = typeof el.value === 'string' ? el.value : (el.textContent || '');
    const norm = raw.replace(/\\u200B/g, '').trim();
    const decorators = el.querySelectorAll(${JSON.stringify(selectors.lexicalDecoratorSelector)}).length;
    return { ok: true, visibleCount: 1, len: norm.length, decorators, norm };
  })()`;

  let origCid = null;
  let switched = false;

  try {
    origCid = await getRouteCid(sess, selectors);
    if (origCid !== targetCid) {
      if (yieldIfOtherTabBusy) {
        const origInput = await evaluate(sess, inputStateExpr);
        if (origInput?.ok && (origInput.len > 0 || origInput.decorators > 0)) {
          return { ok: false, reason: 'other_tab_input_not_empty' };
        }
        const lastInputAt = await evaluate(
          sess,
          'Number(window.__agySmartCompactLastInputAt) || 0'
        );
        if (Number.isFinite(lastInputAt) && lastInputAt > 0 && Date.now() - lastInputAt < otherTabIdleGuardMs) {
          return { ok: false, reason: 'user_active_in_other_tab' };
        }
      }
      const nav = await clickSidebarLink(sess, targetCid, selectors);
      if (!nav.ok) {
        return { ok: false, reason: nav.reason };
      }
      switched = true;
    }

    // Double check #1: route + unique input box
    const cur1 = await getRouteCid(sess, selectors);
    if (cur1 !== targetCid) {
      return { ok: false, reason: 'route_mismatch_before_insert' };
    }

    let effectiveTailText = typeof tailText === 'string' ? tailText.trim() : '';
    const preState = await evaluate(sess, inputStateExpr);
    if (!preState.ok) {
      return { ok: false, reason: `input_not_unique:${preState.visibleCount}` };
    }
    if (preState.len > 0 || preState.decorators > 0) {
      if (!useExistingInputAsTail) {
        return { ok: false, reason: 'input_not_empty' };
      }
      if (preState.decorators > 0) {
        return { ok: false, reason: 'input_has_decorators' };
      }
      const draftSingle = toSingleLine(preState.norm);
      await evaluate(
        sess,
        `(() => {
          const el = document.querySelector(${JSON.stringify(selectors.inputSelector)});
          if (!el) return false;
          el.focus();
          try {
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          } catch {}
          return true;
        })()`
      );
      await sendBackspaceKey(sess);
      await sleep(Math.min(120, Math.max(40, stepDelayMs)));
      const afterClear = await evaluate(sess, inputStateExpr);
      if (!afterClear.ok || afterClear.len > 0 || afterClear.decorators > 0) {
        return { ok: false, reason: 'draft_clear_failed' };
      }
      effectiveTailText = effectiveTailText ? `${effectiveTailText} ${draftSingle}` : draftSingle;
    }

    // Focus input without Page.bringToFront
    await evaluate(
      sess,
      `(() => {
        const el = document.querySelector(${JSON.stringify(selectors.inputSelector)});
        if (el) el.focus();
        return Boolean(el);
      })()`
    );

    // Step 1 of S3 chip sequence: insert '/compact' and press Enter -> converts to decorator chip
    await sess.send('Input.insertText', { text: slashCmd });
    await sleep(stepDelayMs);

    const afterCmdInsert = await evaluate(sess, inputStateExpr);
    if (!afterCmdInsert.ok || !afterCmdInsert.norm.includes(slashCmd)) {
      return { ok: false, reason: 'slash_cmd_readback_mismatch' };
    }

    const cur2 = await getRouteCid(sess, selectors);
    if (cur2 !== targetCid) {
      return { ok: false, reason: 'route_mismatch_before_first_enter' };
    }

    await sendEnterKey(sess);
    await sleep(Math.max(stepDelayMs, 350));

    const afterFirstEnter = await evaluate(sess, inputStateExpr);
    let method = 'enter';

    // If editor is still non-empty (expected: 1 Lexical decorator chip), insert tailText and press Enter #2
    if (!afterFirstEnter.ok || afterFirstEnter.len > 0 || afterFirstEnter.decorators > 0) {
      const cur3 = await getRouteCid(sess, selectors);
      if (cur3 !== targetCid) {
        return { ok: false, reason: 'route_mismatch_before_second_enter' };
      }

      if (effectiveTailText) {
        await sess.send('Input.insertText', { text: ` ${effectiveTailText}` });
        await sleep(stepDelayMs);
        const cur4 = await getRouteCid(sess, selectors);
        if (cur4 !== targetCid) {
          return { ok: false, reason: 'route_mismatch_after_tail_insert' };
        }
      }

      await sendEnterKey(sess);
      await sleep(Math.max(stepDelayMs, 500));
      method = effectiveTailText ? 'chip_tail_enter_twice' : 'enter_twice';
    }

    const finalState = await evaluate(sess, inputStateExpr);
    const cleared = Boolean(finalState.ok && finalState.len === 0 && finalState.decorators === 0);

    return {
      ok: cleared,
      reason: cleared ? 'dispatched' : 'input_not_cleared_after_submit',
      method,
      switched,
      usedDraft: Boolean(useExistingInputAsTail && preState.len > 0),
      submitAtISO: new Date().toISOString(),
    };
  } finally {
    if (switched && returnToOriginal && origCid && origCid !== targetCid) {
      try {
        await clickSidebarLink(sess, origCid, selectors, 3000);
      } catch {
        // best-effort return
      }
    }
    sess.close();
  }
}
