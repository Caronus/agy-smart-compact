import fs from 'node:fs';
import path from 'node:path';
import {
  discoverPort,
  getBrowserInfo,
  listTargets,
  pickAppPage,
  connect,
  evaluate,
  routeCid,
} from './lib/cdp.mjs';
import { createConversation, getConversation } from './lib/ls.mjs';
import { readSteps, toRecord, hashCid } from './lib/transcript.mjs';

const MAIN_HASH = 'b0211720';
const INPUT_SEL =
  'div[role="combobox"][contenteditable="true"][aria-label="Message input"][data-lexical-editor]';
const STATE_FILE = path.resolve('spikes/output/batchb-s1.json');
const RUNS_FILE = path.resolve('spikes/output/s1-runs.jsonl');
const BRAIN_ROOT = path.join(
  process.env.USERPROFILE || 'C:\\Users\\19839',
  '.gemini',
  'antigravity',
  'brain'
);

function parseArgs(argv) {
  const cmd = argv[2];
  const flags = {};
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { cmd, flags };
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) {
    return { testCids: [], sessions: [] };
  }
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

function isMainCid(cid) {
  if (!cid) return false;
  if (process.env.ANTIGRAVITY_CONVERSATION_ID && cid === process.env.ANTIGRAVITY_CONVERSATION_ID) {
    return true;
  }
  return hashCid(cid) === MAIN_HASH;
}

function resolveRef(ref, state) {
  if (!ref) throw new Error('Conversation reference is required');
  if (ref === 'MAIN') {
    const main = process.env.ANTIGRAVITY_CONVERSATION_ID;
    if (!main) throw new Error('ANTIGRAVITY_CONVERSATION_ID env var not set');
    return main;
  }
  const byTitle = state.sessions.find((s) => s.title === ref);
  if (byTitle) return byTitle.cid;
  const byHash = state.sessions.find((s) => s.hash === ref);
  if (byHash) return byHash.cid;
  if (state.testCids.includes(ref)) return ref;
  return ref;
}

const INPUT_QUERY = `(() => {
  const els = Array.from(document.querySelectorAll(${JSON.stringify(INPUT_SEL)}));
  const visible = els.filter((el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  });
  return { total: els.length, visibleCount: visible.length };
})()`;

const PROBE_EXPR = `(() => {
  const els = Array.from(document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]'));
  const inputCandidates = els.map((el, idx) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    const val = typeof el.value === 'string' ? el.value : (el.textContent || '');
    return {
      idx,
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || null,
      contentEditable: el.getAttribute('contenteditable') || null,
      ariaLabel: el.getAttribute('aria-label') || null,
      placeholder: el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || null,
      classes: Array.from(el.classList).slice(0, 3),
      dataKeys: Object.keys(el.dataset || {}),
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      visible: r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none',
      valueLen: val.length,
      trimmedLen: val.replace(/\u200B/g, '').trim().length,
      childTags: Array.from(el.querySelectorAll('*')).slice(0, 10).map((c) => ({
        tag: c.tagName.toLowerCase(),
        role: c.getAttribute('role') || null,
        dataKeys: Object.keys(c.dataset || {}),
        classes: Array.from(c.classList).slice(0, 3),
        textLen: (c.textContent || '').replace(/\u200B/g, '').length,
      })),
    };
  });

  const primary = els.find((el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  });

  const nearbyButtons = [];
  if (primary) {
    let container = primary;
    for (let i = 0; i < 8 && container.parentElement; i++) {
      container = container.parentElement;
    }
    const btns = Array.from(container.querySelectorAll('button, [role="button"]'));
    for (const b of btns.slice(0, 30)) {
      const r = b.getBoundingClientRect();
      nearbyButtons.push({
        ariaLabel: b.getAttribute('aria-label') || null,
        title: b.getAttribute('title') || null,
        tooltipId: b.getAttribute('data-tooltip-id') || null,
        disabled: Boolean(b.disabled || b.getAttribute('aria-disabled') === 'true'),
        type: b.getAttribute('type') || null,
        dataKeys: Object.keys(b.dataset || {}),
        rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      });
    }
  }

  const sidebarPaths = Array.from(document.querySelectorAll('a[href*="/c/"]'))
    .map((a) => {
      try {
        return new URL(a.getAttribute('href'), location.origin).pathname;
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  return {
    pathname: location.pathname,
    visibilityState: document.visibilityState,
    hasFocus: document.hasFocus(),
    inputCandidates,
    nearbyButtons,
    sidebarPaths,
  };
})()`;

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function openAppSession() {
  const port = discoverPort();
  const targets = await listTargets(port);
  const pageTargets = targets.filter((t) => t && t.type === 'page');
  const page = pickAppPage(targets);
  const sess = await connect(page.webSocketDebuggerUrl);
  return { port, pageTargetsCount: pageTargets.length, page, sess };
}

async function waitForRouteAndInput(sess, targetCid, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const cid = await routeCid(sess);
    if (cid === targetCid) {
      const inp = await evaluate(sess, INPUT_QUERY);
      if (inp && inp.visibleCount === 1) {
        return { ok: true, elapsedMs: Date.now() - start, visibleCount: inp.visibleCount };
      }
    }
    await sleep(100);
  }
  const finalCid = await routeCid(sess);
  const finalInp = await evaluate(sess, INPUT_QUERY);
  return {
    ok: finalCid === targetCid && finalInp?.visibleCount === 1,
    elapsedMs: Date.now() - start,
    routeMatched: finalCid === targetCid,
    visibleCount: finalInp?.visibleCount ?? 0,
  };
}

async function navigateTo(sess, targetCid) {
  const current = await routeCid(sess);
  if (current === targetCid) {
    return { ok: true, method: 'already_there', elapsedMs: 0, inputReady: true };
  }

  // Method 1: click sidebar link a[href$="/c/<cid>"]
  const clicked = await evaluate(
    sess,
    `(() => {
      const links = Array.from(document.querySelectorAll('a[href*="/c/"]'));
      const target = links.find((a) => {
        try {
          const p = new URL(a.getAttribute('href'), location.origin).pathname;
          return p === '/c/${targetCid}';
        } catch { return false; }
      });
      if (!target) return false;
      target.click();
      return true;
    })()`
  );

  if (clicked) {
    const res1 = await waitForRouteAndInput(sess, targetCid, 5000);
    if (res1.ok) {
      return { ok: true, method: 'sidebar_click', elapsedMs: res1.elapsedMs, inputReady: true };
    }
  }

  // Method 2: history.pushState + PopStateEvent
  await evaluate(
    sess,
    `(() => {
      history.pushState({}, '', '/c/${targetCid}');
      window.dispatchEvent(new PopStateEvent('popstate'));
      return true;
    })()`
  );
  const res2 = await waitForRouteAndInput(sess, targetCid, 5000);
  if (res2.ok) {
    return {
      ok: true,
      method: clicked ? 'pushstate_after_click' : 'pushstate_popstate',
      elapsedMs: res2.elapsedMs,
      inputReady: true,
    };
  }

  return {
    ok: false,
    method: clicked ? 'click_and_pushstate_failed' : 'pushstate_failed',
    elapsedMs: res2.elapsedMs,
    routeMatched: res2.routeMatched,
    visibleCount: res2.visibleCount,
  };
}

async function clearTargetInputIfMatching(sess, targetCid) {
  try {
    if (isMainCid(targetCid)) return;
    const cur = await routeCid(sess);
    if (cur !== targetCid) return;
    await evaluate(
      sess,
      `(() => {
        const els = Array.from(document.querySelectorAll(${JSON.stringify(INPUT_SEL)}));
        const visible = els.filter((el) => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
        });
        if (visible.length !== 1) return false;
        const el = visible[0];
        el.focus();
        if (typeof el.value === 'string') {
          el.value = '';
          el.dispatchEvent(new Event('input', { bubbles: true }));
        } else {
          el.textContent = '';
          el.dispatchEvent(new InputEvent('input', { bubbles: true }));
        }
        return true;
      })()`
    );
  } catch {
    // best-effort cleanup
  }
}

async function assertSafeTarget(sess, targetCid, state) {
  if (!targetCid || isMainCid(targetCid)) {
    throw new Error('SAFETY ABORT: targetCid is missing or blacklisted (MAIN)');
  }
  if (!state.testCids.includes(targetCid)) {
    throw new Error(`SAFETY ABORT: target hash ${hashCid(targetCid)} is not in batchb-s1.json testCids`);
  }
  const cur = await routeCid(sess);
  if (cur !== targetCid) {
    throw new Error(
      `SAFETY ABORT: route mismatch (current=${cur ? hashCid(cur) : 'null'}, target=${hashCid(targetCid)})`
    );
  }
}

async function cmdProbe(flags, state) {
  const { port, pageTargetsCount, sess } = await openAppSession();
  const targetCid = flags.cid ? resolveRef(flags.cid, state) : null;
  const origCid = await routeCid(sess);
  try {
    if (targetCid && targetCid !== origCid) {
      await navigateTo(sess, targetCid);
    }
    const info = await evaluate(sess, PROBE_EXPR);
    const m = /^\/c\/([^/]+)/.exec(info.pathname || '');
    const curCid = m ? m[1] : null;
    const sidebarCids = info.sidebarPaths
      .map((p) => (/^\/c\/([^/]+)/.exec(p) || [])[1])
      .filter(Boolean);
    const sidebarTestHashes = sidebarCids
      .filter((c) => state.testCids.includes(c))
      .map((c) => hashCid(c));

    console.log(
      JSON.stringify(
        {
          port,
          pageTargetsCount,
          routeHash: curCid ? hashCid(curCid) : null,
          isMain: curCid ? isMainCid(curCid) : false,
          visibilityState: info.visibilityState,
          hasFocus: info.hasFocus,
          inputCandidates: info.inputCandidates,
          nearbyButtons: info.nearbyButtons,
          sidebarLinkCount: sidebarCids.length,
          sidebarHasTestCids: sidebarTestHashes.length > 0,
          sidebarTestHashes,
        },
        null,
        2
      )
    );
  } finally {
    if (targetCid && origCid && origCid !== targetCid) {
      try {
        await navigateTo(sess, origCid);
      } catch {}
    }
    sess.close();
  }
}

async function cmdCreate(flags, state) {
  const title = flags.title;
  const prompt = flags.prompt;
  if (!title) throw new Error('--title is required');
  const conv = await createConversation({
    title,
    prompt,
    model: flags.model || 'flash',
    tags: ['agy-spike'],
  });
  const hash = hashCid(conv.id);
  if (!state.testCids.includes(conv.id)) {
    state.testCids.push(conv.id);
  }
  state.sessions.push({
    cid: conv.id,
    hash,
    title,
    model: flags.model || 'flash',
    createdAt: new Date().toISOString(),
  });
  saveState(state);
  console.log(JSON.stringify({ hash, title, runState: conv.state?.runState || null }));
}

async function cmdWaitIdle(flags, state) {
  const cid = resolveRef(flags.cid, state);
  const timeoutSec = Number(flags.timeout || 600);
  const start = Date.now();
  while (Date.now() - start < timeoutSec * 1000) {
    const conv = await getConversation(cid);
    const runState = conv?.state?.runState || 'UNKNOWN';
    if (runState === 'RUN_STATE_IDLE') {
      console.log(
        JSON.stringify({
          hash: hashCid(cid),
          runState,
          elapsedSec: Math.round((Date.now() - start) / 1000),
        })
      );
      return;
    }
    await sleep(5000);
  }
  const last = await getConversation(cid);
  throw new Error(
    `wait-idle timed out after ${timeoutSec}s for ${hashCid(cid)} (last runState=${last?.state?.runState})`
  );
}

async function cmdNavigate(flags, state) {
  const targetCid = resolveRef(flags.to, state);
  const { sess } = await openAppSession();
  try {
    const res = await navigateTo(sess, targetCid);
    const afterCid = await routeCid(sess);
    console.log(
      JSON.stringify({
        ...res,
        targetHash: hashCid(targetCid),
        afterHash: afterCid ? hashCid(afterCid) : null,
      })
    );
    if (!res.ok) process.exitCode = 1;
  } finally {
    sess.close();
  }
}

async function cmdSubmit(flags, state) {
  const targetCid = resolveRef(flags.target, state);
  const rawText = flags.text;
  if (typeof rawText !== 'string' || !rawText.length) throw new Error('--text is required');
  const text = flags['unescape-nl'] ? rawText.replace(/\\n/g, '\n') : rawText;
  const tailText = typeof flags['tail-text'] === 'string' ? flags['tail-text'] : null;
  const noSubmit = Boolean(flags['no-submit']);
  const doMinimize = Boolean(flags.minimize);
  const viaNavigate = Boolean(flags['via-navigate']);
  const returnCid = flags['return-to'] ? resolveRef(flags['return-to'], state) : null;

  if (isMainCid(targetCid)) {
    throw new Error('SAFETY ABORT: cannot submit to MAIN');
  }
  if (!state.testCids.includes(targetCid)) {
    throw new Error(`SAFETY ABORT: target ${hashCid(targetCid)} not in testCids`);
  }

  const { port, page, sess } = await openAppSession();
  const routeHashes = [];
  let browserSess = null;
  let windowId = null;
  let minimized = false;

  try {
    const initialCid = await routeCid(sess);
    routeHashes.push(initialCid ? hashCid(initialCid) : null);

    if (doMinimize) {
      console.warn('Warning: --minimize unsupported in Electron (Browser.getWindowForTarget -32601); skipping window minimization');
    }

    let navMethod = null;
    if (viaNavigate) {
      const nav = await navigateTo(sess, targetCid);
      navMethod = nav.method;
      if (!nav.ok) {
        throw new Error(`navigate to ${hashCid(targetCid)} failed: ${JSON.stringify(nav)}`);
      }
    }

    const vis = await evaluate(sess, '({ v: document.visibilityState, f: document.hasFocus() })');

    // Safety check (a)(b)(c) BEFORE insertText
    await assertSafeTarget(sess, targetCid, state);
    routeHashes.push(hashCid(targetCid));

    const focusInfo = await evaluate(
      sess,
      `(() => {
        const els = Array.from(document.querySelectorAll(${JSON.stringify(INPUT_SEL)}));
        const visible = els.filter((el) => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
        });
        if (visible.length !== 1) return { ok: false, visibleCount: visible.length };
        const el = visible[0];
        el.focus();
        return {
          ok: true,
          visibleCount: 1,
          tag: el.tagName.toLowerCase(),
          isActive: document.activeElement === el || el.contains(document.activeElement),
        };
      })()`
    );

    if (!focusInfo.ok) {
      throw new Error(`Expected 1 visible input box, got ${focusInfo.visibleCount}`);
    }

    // If test input still has leftover content (from prior failed attempt), clear via Ctrl+A + Backspace
    const preLen = await evaluate(
      sess,
      `(() => {
        const els = Array.from(document.querySelectorAll(${JSON.stringify(INPUT_SEL)}));
        const visible = els.filter((el) => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
        });
        if (visible.length !== 1) return -1;
        const el = visible[0];
        const raw = typeof el.value === 'string' ? el.value : (el.textContent || '');
        return raw.replace(/\\u200B/g, '').trim().length;
      })()`
    );
    if (preLen > 0) {
      await sess.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'a',
        code: 'KeyA',
        modifiers: 2,
        windowsVirtualKeyCode: 65,
      });
      await sess.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'a',
        code: 'KeyA',
        modifiers: 2,
        windowsVirtualKeyCode: 65,
      });
      await sess.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
      });
      await sess.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
      });
      await sleep(150);
    }

    await sess.send('Input.insertText', { text });
    await sleep(250);

    // Read back input box value to confirm text landed
    const readback = await evaluate(
      sess,
      `(() => {
        const els = Array.from(document.querySelectorAll(${JSON.stringify(INPUT_SEL)}));
        const visible = els.filter((el) => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
        });
        if (visible.length !== 1) return { ok: false, len: -1, contains: false };
        const el = visible[0];
        const raw = typeof el.value === 'string' ? el.value : (el.textContent || '');
        const norm = raw.replace(/\\u200B/g, '').trim();
        return { ok: true, len: norm.length, contains: norm.includes(${JSON.stringify(text)}) };
      })()`
    );

    if (!readback.ok || (!flags['unescape-nl'] && !readback.contains)) {
      await clearTargetInputIfMatching(sess, targetCid);
      throw new Error(`Input readback mismatch: ${JSON.stringify(readback)}`);
    }

    if (noSubmit) {
      const preSubmitState = await evaluate(
        sess,
        `(() => {
          const els = Array.from(document.querySelectorAll(${JSON.stringify(INPUT_SEL)}));
          const visible = els.filter((el) => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
          });
          if (visible.length !== 1) return { len: -1, pCount: -1, brCount: -1 };
          const el = visible[0];
          const raw = typeof el.value === 'string' ? el.value : (el.textContent || '');
          return {
            len: raw.replace(/\\u200B/g, '').trim().length,
            pCount: el.querySelectorAll('p').length,
            brCount: el.querySelectorAll('br').length,
          };
        })()`
      );
      await clearTargetInputIfMatching(sess, targetCid);
      if (returnCid) await navigateTo(sess, returnCid);
      console.log(JSON.stringify({ noSubmit: true, readback, preSubmitState }, null, 2));
      return;
    }

    // Safety check (a)(b)(c) AGAIN right before Enter
    await assertSafeTarget(sess, targetCid, state);

    const submitAtISO = new Date().toISOString();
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

    const readInputState = `(() => {
      const els = Array.from(document.querySelectorAll(${JSON.stringify(INPUT_SEL)}));
      const visible = els.filter((el) => {
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
      });
      if (visible.length !== 1) return { len: -1, decorators: -1, empty: false };
      const el = visible[0];
      const raw = typeof el.value === 'string' ? el.value : (el.textContent || '');
      const norm = raw.replace(/\\u200B/g, '').trim();
      const decorators = el.querySelectorAll('[data-lexical-decorator="true"]').length;
      return { len: norm.length, decorators, empty: norm.length === 0 && decorators === 0 };
    })()`;

    await sleep(600);
    const afterFirstEnter = await evaluate(sess, readInputState);
    const clearedAfterFirstEnter = Boolean(afterFirstEnter.empty);
    let method = 'enter';
    let buttonClicked = false;
    let finalState = afterFirstEnter;

    if (!clearedAfterFirstEnter) {
      await assertSafeTarget(sess, targetCid, state);
      if (tailText) {
        await sess.send('Input.insertText', { text: tailText });
        await sleep(250);
        await assertSafeTarget(sess, targetCid, state);
      }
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
      await sleep(1000);
      finalState = await evaluate(sess, readInputState);
      if (finalState.empty) {
        method = 'enter_twice';
      } else {
        const btnRes = await evaluate(
          sess,
          `(() => {
            const els = Array.from(document.querySelectorAll(${JSON.stringify(INPUT_SEL)}));
            const primary = els.find((el) => {
              const r = el.getBoundingClientRect();
              const st = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
            });
            if (!primary) return { clicked: false, reason: 'no_input' };
            let container = primary;
            for (let i = 0; i < 8 && container.parentElement; i++) {
              container = container.parentElement;
            }
            const btns = Array.from(container.querySelectorAll('button, [role="button"]'));
            const sendBtn = btns.find((b) => {
              const lbl = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).toLowerCase();
              return lbl.includes('send') || lbl.includes('submit') || lbl.includes('发送');
            });
            if (!sendBtn) return { clicked: false, reason: 'no_send_button' };
            if (sendBtn.disabled || sendBtn.getAttribute('aria-disabled') === 'true') {
              return { clicked: false, reason: 'send_button_disabled' };
            }
            sendBtn.click();
            return { clicked: true, label: sendBtn.getAttribute('aria-label') || sendBtn.getAttribute('title') || null };
          })()`
        );
        if (btnRes.clicked) {
          method = 'enter_then_send_button';
          buttonClicked = true;
          await sleep(600);
          finalState = await evaluate(sess, readInputState);
        } else {
          method = `unconfirmed_${btnRes.reason}`;
        }
      }
    }

    let returnNav = null;
    if (returnCid) {
      returnNav = await navigateTo(sess, returnCid);
      const afterReturn = await routeCid(sess);
      routeHashes.push(afterReturn ? hashCid(afterReturn) : null);
    }

    const record = {
      submitAtISO,
      targetHash: hashCid(targetCid),
      visibility: vis.v,
      hasFocus: vis.f,
      method,
      clearedAfterFirstEnter,
      afterFirstEnter,
      finalState,
      buttonClicked,
      navMethod,
      returnNavOk: returnNav ? returnNav.ok : null,
      routeHashes,
    };

    fs.mkdirSync(path.dirname(RUNS_FILE), { recursive: true });
    fs.appendFileSync(RUNS_FILE, JSON.stringify(record) + '\n', 'utf8');
    console.log(JSON.stringify(record, null, 2));
  } finally {
    if (minimized && browserSess && windowId !== null) {
      try {
        await browserSess.send('Browser.setWindowBounds', {
          windowId,
          bounds: { windowState: 'normal' },
        });
      } catch {}
    }
    if (browserSess) browserSess.close();
    sess.close();
  }
}

async function cmdVerify(flags, state) {
  const cid = resolveRef(flags.cid, state);
  const sinceMs = flags.since ? Date.parse(flags.since) : 0;
  const transcriptPath = path.join(BRAIN_ROOT, cid, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(transcriptPath)) {
    throw new Error(`Transcript not found for ${hashCid(cid)}`);
  }

  let totalSteps = 0;
  let lastNBefore = null;
  let firstNAfter = null;
  const stepsAfter = [];
  const stats = { parseErrors: 0 };

  for await (const raw of readSteps(transcriptPath, stats)) {
    totalSteps++;
    const rec = toRecord(raw);
    const tMs = Number.isFinite(rec.t) ? rec.t : 0;
    if (sinceMs && tMs < sinceMs) {
      if (rec.n !== null) lastNBefore = rec.n;
    } else {
      if (firstNAfter === null && rec.n !== null) firstNAfter = rec.n;
      stepsAfter.push({
        i: rec.i,
        source: rec.source,
        type: rec.type,
        status: rec.status,
        model: rec.model || null,
        tISO: Number.isFinite(rec.t) ? new Date(rec.t).toISOString() : null,
        n: rec.n,
        crTok: rec.crTok,
        inTok: rec.inTok,
        outTok: rec.outTok,
        userInputIsCompact: rec.userInputIsCompact,
        userInputLen: rec.userInputLen,
      });
    }
  }

  console.log(
    JSON.stringify(
      {
        hash: hashCid(cid),
        totalSteps,
        parseErrors: stats.parseErrors,
        sinceISO: sinceMs ? new Date(sinceMs).toISOString() : null,
        lastNBefore,
        firstNAfter,
        stepsAfterCount: stepsAfter.length,
        stepsAfter: flags.since ? stepsAfter : stepsAfter.slice(-10),
      },
      null,
      2
    )
  );
}

async function cmdCancel(flags, state) {
  const targetCid = resolveRef(flags.target, state);
  const returnCid = flags['return-to'] ? resolveRef(flags['return-to'], state) : null;
  if (isMainCid(targetCid)) {
    throw new Error('SAFETY ABORT: cannot cancel MAIN');
  }
  if (!state.testCids.includes(targetCid)) {
    throw new Error(`SAFETY ABORT: target ${hashCid(targetCid)} not in testCids`);
  }

  const { sess } = await openAppSession();
  try {
    const nav = await navigateTo(sess, targetCid);
    if (!nav.ok) {
      throw new Error(`navigate to ${hashCid(targetCid)} failed: ${JSON.stringify(nav)}`);
    }
    await assertSafeTarget(sess, targetCid, state);
    const clickRes = await evaluate(
      sess,
      `(() => {
        const primarySel = 'button[data-tooltip-id="input-send-button-cancel-tooltip"]';
        const fallbackSel = 'button[aria-label^="Cancel"]';
        let btn = document.querySelector(primarySel);
        let usedSel = primarySel;
        if (!btn) {
          btn = document.querySelector(fallbackSel);
          usedSel = fallbackSel;
        }
        if (!btn) return { clicked: false, reason: 'cancel_button_not_found' };
        if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') {
          return { clicked: false, reason: 'cancel_button_disabled', usedSel };
        }
        btn.click();
        return { clicked: true, usedSel, ariaLabel: btn.getAttribute('aria-label') || null };
      })()`
    );
    await sleep(500);
    let returnNav = null;
    if (returnCid) {
      returnNav = await navigateTo(sess, returnCid);
    }
    const afterCid = await routeCid(sess);
    console.log(
      JSON.stringify({
        targetHash: hashCid(targetCid),
        navMethod: nav.method,
        ...clickRes,
        returnNavOk: returnNav ? returnNav.ok : null,
        afterHash: afterCid ? hashCid(afterCid) : null,
      })
    );
  } finally {
    sess.close();
  }
}

async function cmdModelMenu(flags, state) {
  const targetCid = resolveRef(flags.target, state);
  const returnCid = flags['return-to'] ? resolveRef(flags['return-to'], state) : null;
  const doList = Boolean(flags.list);
  const pickSubstr = typeof flags.pick === 'string' ? flags.pick : null;
  const doRestore = Boolean(flags.restore);

  const targetIsMain = isMainCid(targetCid);
  if (targetIsMain) {
    const allowed = (doList && !pickSubstr) || (Boolean(pickSubstr) && doRestore);
    if (!allowed) {
      throw new Error('SAFETY ABORT: model-menu on MAIN only allows --list or (--pick with --restore)');
    }
  } else if (!state.testCids.includes(targetCid)) {
    throw new Error(`SAFETY ABORT: target ${hashCid(targetCid)} not in testCids`);
  }

  const { sess } = await openAppSession();
  try {
    const nav = await navigateTo(sess, targetCid);
    if (!nav.ok) {
      throw new Error(`navigate to ${hashCid(targetCid)} failed: ${JSON.stringify(nav)}`);
    }
    if (targetIsMain) {
      const cur = await routeCid(sess);
      if (cur !== targetCid) {
        throw new Error(`SAFETY ABORT: route mismatch on MAIN (current=${cur ? hashCid(cur) : 'null'})`);
      }
    } else {
      await assertSafeTarget(sess, targetCid, state);
    }

    const opened = await evaluate(
      sess,
      `(() => {
        const btn = document.querySelector('button[data-model-label]') || document.querySelector('button[aria-label^="Select model"]');
        if (!btn) return { ok: false, reason: 'model_button_not_found' };
        const beforeLabel = btn.getAttribute('aria-label') || null;
        const expanded = btn.getAttribute('aria-expanded');
        if (expanded !== 'true') {
          btn.focus();
          btn.click();
        }
        return { ok: true, beforeLabel, wasExpanded: expanded === 'true' };
      })()`
    );
    if (!opened.ok) {
      throw new Error(`model-menu failed: ${opened.reason}`);
    }

    const READ_ITEMS_EXPR = `(() => {
      const els = Array.from(document.querySelectorAll('[role="option"],[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"]'));
      return els
        .filter((el) => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
        })
        .map((el, idx) => ({
          idx,
          text: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
          ariaChecked: el.getAttribute('aria-checked'),
          ariaSelected: el.getAttribute('aria-selected'),
        }));
    })()`;

    let items = [];
    for (let attempt = 0; attempt < 2 && items.length === 0; attempt++) {
      if (attempt === 1) {
        await evaluate(
          sess,
          `(() => {
            const btn = document.querySelector('button[data-model-label]') || document.querySelector('button[aria-label^="Select model"]');
            if (btn) {
              btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
              btn.click();
            }
          })()`
        );
      }
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        await sleep(200);
        items = await evaluate(sess, READ_ITEMS_EXPR);
        if (items.length > 0) break;
      }
    }

    let pickedItem = null;
    if (pickSubstr) {
      const pickRes = await evaluate(
        sess,
        `(() => {
          const needle = ${JSON.stringify(pickSubstr.toLowerCase())};
          const els = Array.from(document.querySelectorAll('[role="option"],[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"]'));
          const visible = els.filter((el) => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
          });
          const match = visible.find((el) => (el.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase().includes(needle));
          if (!match) return { picked: false };
          const text = (match.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
          match.click();
          return { picked: true, text };
        })()`
      );
      if (pickRes.picked) {
        pickedItem = pickRes.text;
        await sleep(300);
      } else {
        await sess.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Escape',
          code: 'Escape',
          windowsVirtualKeyCode: 27,
        });
        await sess.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Escape',
          code: 'Escape',
          windowsVirtualKeyCode: 27,
        });
        await sleep(200);
      }
    } else {
      await sess.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });
      await sess.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });
      await sleep(200);
    }

    const afterLabel = await evaluate(
      sess,
      `(() => {
        const btn = document.querySelector('button[data-model-label]') || document.querySelector('button[aria-label^="Select model"]');
        return btn ? (btn.getAttribute('aria-label') || null) : null;
      })()`
    );

    let returnNav = null;
    if (returnCid) {
      returnNav = await navigateTo(sess, returnCid);
    }
    const afterCid = await routeCid(sess);

    console.log(
      JSON.stringify(
        {
          targetHash: hashCid(targetCid),
          isMain: targetIsMain,
          beforeLabel: opened.beforeLabel,
          afterLabel,
          picked: Boolean(pickedItem),
          pickedItem,
          itemCount: items.length,
          items,
          returnNavOk: returnNav ? returnNav.ok : null,
          afterHash: afterCid ? hashCid(afterCid) : null,
        },
        null,
        2
      )
    );
    if (pickSubstr && !pickedItem) {
      process.exitCode = 1;
    }
  } finally {
    sess.close();
  }
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv);
  const state = loadState();
  switch (cmd) {
    case 'probe':
      await cmdProbe(flags, state);
      break;
    case 'create':
      await cmdCreate(flags, state);
      break;
    case 'wait-idle':
      await cmdWaitIdle(flags, state);
      break;
    case 'navigate':
      await cmdNavigate(flags, state);
      break;
    case 'submit':
      await cmdSubmit(flags, state);
      break;
    case 'cancel':
      await cmdCancel(flags, state);
      break;
    case 'model-menu':
      await cmdModelMenu(flags, state);
      break;
    case 'verify':
      await cmdVerify(flags, state);
      break;
    default:
      throw new Error(`Unknown command: ${cmd}`);
  }
}

main().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  process.exit(1);
});
