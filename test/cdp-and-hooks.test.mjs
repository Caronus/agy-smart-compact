import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { dispatchCompact, discoverCdpPort, listAppPages, loadSelectors, pickAppPage } from '../core/cdp-client.mjs';

/**
 * Minimal RFC 6455 WebSocket server (zero dependencies) for testing CDP client integration.
 */
function createFakeCdpServer(initialState) {
  const state = {
    pathname: `/c/${initialState.routeCid}`,
    sidebarCids: [...(initialState.sidebarCids || [])],
    inputValue: initialState.inputValue || '',
    decorators: initialState.decorators || 0,
    lastInputAt: initialState.lastInputAt || 0,
    submittedPayloads: [],
    events: [],
    mutateRouteBeforeSecondEnter: initialState.mutateRouteBeforeSecondEnter || null,
  };

  function encodeWsText(str) {
    const payload = Buffer.from(str, 'utf8');
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x81, payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      throw new Error('Frame too large for test helper');
    }
    return Buffer.concat([header, payload]);
  }

  function decodeWsFrames(buf) {
    const msgs = [];
    let offset = 0;
    while (offset + 2 <= buf.length) {
      const opcode = buf[offset] & 0x0f;
      const masked = Boolean(buf[offset + 1] & 0x80);
      let len = buf[offset + 1] & 0x7f;
      offset += 2;
      if (len === 126) {
        if (offset + 2 > buf.length) break;
        len = buf.readUInt16BE(offset);
        offset += 2;
      }
      let maskKey = null;
      if (masked) {
        if (offset + 4 > buf.length) break;
        maskKey = buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (offset + len > buf.length) break;
      const data = Buffer.from(buf.subarray(offset, offset + len));
      offset += len;
      if (masked && maskKey) {
        for (let i = 0; i < data.length; i++) data[i] ^= maskKey[i % 4];
      }
      if (opcode === 1) msgs.push(data.toString('utf8'));
    }
    return { msgs, rest: buf.subarray(offset) };
  }

  function handleCdpCall(method, params) {
    state.events.push({ method, params });
    if (method === 'Runtime.evaluate') {
      const expr = params.expression || '';
      if (expr === 'location.pathname') {
        return { result: { value: state.pathname } };
      }
      if (expr.includes('__agySmartCompactLastInputAt')) {
        return { result: { value: state.lastInputAt } };
      }
      if (expr.includes('selectNodeContents')) {
        return { result: { value: true } };
      }
      if (expr.includes('match.click()')) {
        const m = /pathname === '\/c\/([^']+)'/.exec(expr);
        const wanted = m ? m[1] : null;
        if (wanted && state.sidebarCids.includes(wanted)) {
          state.pathname = `/c/${wanted}`;
          return { result: { value: true } };
        }
        return { result: { value: false } };
      }
      if (expr.includes('el.focus()')) {
        return { result: { value: true } };
      }
      if (expr.includes('decorators')) {
        return {
          result: {
            value: {
              ok: true,
              visibleCount: 1,
              len: state.inputValue.length,
              decorators: state.decorators,
              norm: state.inputValue,
            },
          },
        };
      }
      // Ready check after sidebar click
      return { result: { value: 1 } };
    }

    if (method === 'Input.insertText') {
      state.inputValue += params.text || '';
      return {};
    }

    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown' && params.key === 'Backspace') {
      state.inputValue = '';
      state.decorators = 0;
      return {};
    }

    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown' && params.key === 'Enter') {
      if (state.inputValue.trim() === '/compact' && state.decorators === 0) {
        // Simulate Lexical slash menu converting '/compact' into decorator chip 'compact'
        state.inputValue = 'compact';
        state.decorators = 1;
        if (state.mutateRouteBeforeSecondEnter) {
          state.pathname = `/c/${state.mutateRouteBeforeSecondEnter}`;
        }
      } else {
        state.submittedPayloads.push({
          pathname: state.pathname,
          value: state.inputValue,
          decorators: state.decorators,
        });
        state.inputValue = '';
        state.decorators = 0;
      }
      return {};
    }

    return {};
  }

  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      const port = server.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'page-1',
            type: 'page',
            url: `https://127.0.0.1:53840${state.pathname}`,
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1`,
          },
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    let leftover = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      const { msgs, rest } = decodeWsFrames(Buffer.concat([leftover, chunk]));
      leftover = rest;
      for (const raw of msgs) {
        const msg = JSON.parse(raw);
        const result = handleCdpCall(msg.method, msg.params || {});
        socket.write(encodeWsText(JSON.stringify({ id: msg.id, result })));
      }
    });
  });

  function closeAll() {
    for (const s of sockets) {
      try {
        s.destroy();
      } catch {}
    }
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close();
  }

  return { server, state, closeAll };
}

describe('cdp-client fake WebSocket integration', () => {
  it('discovers port from DevToolsActivePort file', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-port-'));
    const portFile = path.join(tmp, 'DevToolsActivePort');
    try {
      fs.writeFileSync(portFile, '54321\n/devtools/browser/test\n', 'utf8');
      assert.equal(discoverCdpPort({ portConfig: 'auto', env: {}, portFilePath: portFile }), 54321);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('matches both http:// (Antigravity 2.40+) and https:// localhost app pages while rejecting non-app targets', () => {
    const targets = [
      { id: 'splash', type: 'page', url: 'data:text/html;charset=utf-8,<html></html>' },
      { id: 'ext', type: 'page', url: 'https://example.com/c/11111111-2222-3333-4444-555555555555' },
      { id: 'devtools', type: 'page', url: 'http://127.0.0.1:59946/devtools/inspector.html' },
      { id: 'plugin', type: 'iframe', url: 'http://127.0.0.1:59946/c/11111111-2222-3333-4444-555555555555' },
      { id: 'http-chat', type: 'page', url: 'http://127.0.0.1:59946/c/11111111-2222-3333-4444-555555555555?project=demo' },
      { id: 'http-home-q', type: 'page', url: 'http://127.0.0.1:59946/?project=demo' },
      { id: 'https-chat', type: 'page', url: 'https://127.0.0.1:53840/c/22222222-2222-3333-4444-555555555555' },
      { id: 'localhost-home', type: 'page', url: 'http://localhost:59946/' },
    ];
    const matched = listAppPages(targets);
    assert.deepEqual(
      matched.map((t) => t.id),
      ['http-chat', 'http-home-q', 'https-chat', 'localhost-home']
    );
    const picked = pickAppPage(targets, { targetCid: '11111111-2222-3333-4444-555555555555' });
    assert.equal(picked.id, 'http-chat');
  });

  it('uses locale-agnostic composer input and send selectors (supports zh-CN and other localized Antigravity UIs)', () => {
    const sel = loadSelectors();
    assert.equal(sel.inputSelector.includes('aria-label='), false);
    assert.ok(sel.inputSelector.includes('role="combobox"'));
    assert.ok(sel.inputSelector.includes('contenteditable="true"'));
    assert.ok(sel.inputSelector.includes('data-lexical-editor'));
    assert.ok(sel.sendButtonSelector.includes('data-tooltip-id="input-send-button-send-tooltip"'));
  });

  it('dispatches /compact <tail> via 2-step Lexical chip sequence, switches via sidebar and returns', async () => {
    const { server, state, closeAll } = createFakeCdpServer({
      routeCid: 'orig-cid',
      sidebarCids: ['orig-cid', 'target-cid'],
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    try {
      const res = await dispatchCompact({
        targetCid: 'target-cid',
        slashCmd: '/compact',
        tailText: 'Resume my task',
        portConfig: port,
        checkRunState: false,
        stepDelayMs: 10,
      });
      assert.equal(res.ok, true);
      assert.equal(res.method, 'chip_tail_enter_twice');
      assert.equal(res.switched, true);
      assert.equal(state.pathname, '/c/orig-cid');
      assert.equal(state.submittedPayloads.length, 1);
      assert.equal(state.submittedPayloads[0].pathname, '/c/target-cid');
      assert.equal(state.submittedPayloads[0].value, 'compact Resume my task');
      assert.equal(state.submittedPayloads[0].decorators, 1);
    } finally {
      closeAll();
    }
  });

  it('aborts safely when input box is non-empty or route changes mid-flight', async () => {
    const s1 = createFakeCdpServer({
      routeCid: 'target-cid',
      inputValue: 'user is typing',
    });
    await new Promise((r) => s1.server.listen(0, '127.0.0.1', r));
    try {
      const res = await dispatchCompact({
        targetCid: 'target-cid',
        portConfig: s1.server.address().port,
        checkRunState: false,
        stepDelayMs: 10,
      });
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'input_not_empty');
      assert.equal(s1.state.submittedPayloads.length, 0);
    } finally {
      s1.closeAll();
    }

    const s2 = createFakeCdpServer({
      routeCid: 'target-cid',
      mutateRouteBeforeSecondEnter: 'other-cid',
    });
    await new Promise((r) => s2.server.listen(0, '127.0.0.1', r));
    try {
      const res = await dispatchCompact({
        targetCid: 'target-cid',
        tailText: 'do not misdeliver',
        portConfig: s2.server.address().port,
        checkRunState: false,
        stepDelayMs: 10,
      });
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'route_mismatch_before_second_enter');
      assert.equal(s2.state.submittedPayloads.length, 0);
    } finally {
      s2.closeAll();
    }
  });

  it('yields without switching tabs when another tab has draft text or recent activity, and supports draft-aware compact', async () => {
    const sBusyText = createFakeCdpServer({
      routeCid: 'orig-cid',
      sidebarCids: ['orig-cid', 'target-cid'],
      inputValue: 'typing in another tab',
    });
    await new Promise((r) => sBusyText.server.listen(0, '127.0.0.1', r));
    try {
      const res = await dispatchCompact({
        targetCid: 'target-cid',
        portConfig: sBusyText.server.address().port,
        checkRunState: false,
        yieldIfOtherTabBusy: true,
        stepDelayMs: 10,
      });
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'other_tab_input_not_empty');
      assert.equal(sBusyText.state.pathname, '/c/orig-cid');
    } finally {
      sBusyText.closeAll();
    }

    const sBusyActive = createFakeCdpServer({
      routeCid: 'orig-cid',
      sidebarCids: ['orig-cid', 'target-cid'],
      inputValue: '',
      lastInputAt: Date.now() - 5000,
    });
    await new Promise((r) => sBusyActive.server.listen(0, '127.0.0.1', r));
    try {
      const res = await dispatchCompact({
        targetCid: 'target-cid',
        portConfig: sBusyActive.server.address().port,
        checkRunState: false,
        yieldIfOtherTabBusy: true,
        stepDelayMs: 10,
      });
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'user_active_in_other_tab');
      assert.equal(sBusyActive.state.pathname, '/c/orig-cid');
    } finally {
      sBusyActive.closeAll();
    }

    const sDraft = createFakeCdpServer({
      routeCid: 'target-cid',
      inputValue: '保留刚才的报错结论\n并继续修复',
    });
    await new Promise((r) => sDraft.server.listen(0, '127.0.0.1', r));
    try {
      const res = await dispatchCompact({
        targetCid: 'target-cid',
        portConfig: sDraft.server.address().port,
        checkRunState: false,
        useExistingInputAsTail: true,
        stepDelayMs: 10,
      });
      assert.equal(res.ok, true);
      assert.equal(res.usedDraft, true);
      assert.equal(res.method, 'chip_tail_enter_twice');
      assert.equal(sDraft.state.submittedPayloads.length, 1);
      assert.equal(sDraft.state.submittedPayloads[0].value, 'compact 保留刚才的报错结论 ⏎ 并继续修复');
    } finally {
      sDraft.closeAll();
    }
  });
});

describe('hooks E2E subprocess contract', () => {
  it('pre-invocation emits clean pure terminate (no errorMessage / no user_markdown) and enqueues request', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-hook-'));
    const trPath = path.join(tmp, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(Date.now() - 60000).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 15000,
        cache_read_tokens: 265000,
        output_tokens: 200,
      }),
      JSON.stringify({
        step_index: 11,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date().toISOString(),
        content: '重构整个队列模块并补全测试',
        media: [{ mime_type: 'image/png', uri: 'C:/tmp/uploaded-chart.jpg' }],
      }),
    ];
    fs.writeFileSync(trPath, lines.join('\n') + '\n', 'utf8');

    try {
      const payload = JSON.stringify({
        conversationId: 'e2e-cid-1',
        transcriptPath: trPath,
        invocationNum: 0,
        lastUserInput: '重构整个队列模块并补全测试',
        modelName: 'gemini-4-neon-high',
      });
      const r = spawnSync(process.execPath, ['hooks/pre-invocation.mjs'], {
        input: payload,
        encoding: 'utf8',
        env: {
          ...process.env,
          PLUGIN_DATA: tmp,
          AGY_SMART_COMPACT_PRE_TURN: 'true',
          AGY_SMART_COMPACT_RATIO_PRE: '0.50',
        },
      });
      assert.equal(r.status, 0);
      const out = JSON.parse(r.stdout.trim());
      assert.deepEqual(out, { terminationBehavior: 'terminate' });

      const pending = fs.readdirSync(path.join(tmp, 'queue', 'pending'));
      assert.equal(pending.length, 1);
      const queuedReq = JSON.parse(fs.readFileSync(path.join(tmp, 'queue', 'pending', pending[0]), 'utf8'));
      assert.ok(queuedReq.tailText.includes('read_file'));
      assert.ok(queuedReq.tailText.includes('C:/tmp/uploaded-chart.jpg'));
      assert.ok(queuedReq.fallbackMessage.includes('C:/tmp/uploaded-chart.jpg'));

      // Second call while PAUSED must pass through {} (S3/S5 self-loop guard)
      const r2 = spawnSync(process.execPath, ['hooks/pre-invocation.mjs'], {
        input: payload,
        encoding: 'utf8',
        env: {
          ...process.env,
          PLUGIN_DATA: tmp,
          AGY_SMART_COMPACT_PRE_TURN: 'true',
          AGY_SMART_COMPACT_RATIO_PRE: '0.50',
        },
      });
      assert.equal(r2.status, 0);
      assert.deepEqual(JSON.parse(r2.stdout.trim()), {});

      // Stop hook syncs state cleanly and returns {}
      const rStop = spawnSync(process.execPath, ['hooks/stop.mjs'], {
        input: JSON.stringify({
          conversationId: 'e2e-cid-1',
          transcriptPath: trPath,
          terminationReason: 'TERMINAL_CUSTOM_HOOK',
          fullyIdle: true,
        }),
        encoding: 'utf8',
        env: { ...process.env, PLUGIN_DATA: tmp },
      });
      assert.equal(rStop.status, 0);
      assert.deepEqual(JSON.parse(rStop.stdout.trim()), {});
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('executes hooks.json shell commands cleanly from an unrelated cwd via PLUGIN_ROOT', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-hook-sh-'));
    const trPath = path.join(tmp, 'tr.jsonl');
    fs.writeFileSync(
      trPath,
      JSON.stringify({
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date().toISOString(),
        content: 'hello',
      }) + '\n',
      'utf8'
    );

    try {
      const hooks = JSON.parse(fs.readFileSync(path.resolve('hooks.json'), 'utf8'));
      // v0.2 slim hooks.json: registers only Stop (zero per-step PreInvocation cold-start overhead)
      assert.equal(hooks['agy-smart-compact'].PreInvocation, undefined);
      const stopCmd = hooks['agy-smart-compact'].Stop[0].command;

      const rStop = spawnSync(stopCmd, {
        shell: true,
        cwd: tmp,
        input: JSON.stringify({
          conversationId: 'sh-cid-1',
          transcriptPath: trPath,
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
        }),
        encoding: 'utf8',
        env: { ...process.env, PLUGIN_ROOT: path.resolve('.'), PLUGIN_DATA: tmp },
      });
      assert.equal(rStop.status, 0, `stderr: ${rStop.stderr}`);
      assert.deepEqual(JSON.parse(rStop.stdout.trim()), {});
      assert.ok(fs.existsSync(path.join(tmp, 'state', 'sh-cid-1.json')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
