import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { enqueueRequest, listPendingRequests } from '../core/queue.mjs';
import { readSessionState, writeSessionState } from '../core/state-store.mjs';
import {
  buildComposerWidgetSource,
  COMPOSER_BRIDGE_BINDING,
  ComposerUiManager,
  handleComposerBridgeMessage,
} from '../sidecars/actuator/composer-ui.mjs';

const TEST_CID = '11111111-2222-3333-4444-555555555555';

describe('composer-ui widget & bridge', () => {
  it('builds syntactically valid browser widget source embedding binding name and version', () => {
    const src = buildComposerWidgetSource({ bindingName: COMPOSER_BRIDGE_BINDING, version: 'test-v1' });
    assert.ok(src.includes(COMPOSER_BRIDGE_BINDING));
    assert.ok(src.includes('test-v1'));
    assert.ok(src.includes('model-selector-trigger'));
    // Must parse as valid JavaScript
    assert.doesNotThrow(() => new Function(src));
  });

  it('handles get-state and toggle-auto while preserving unrelated config keys', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-ui-'));
    try {
      fs.writeFileSync(
        path.join(tmp, 'config.json'),
        JSON.stringify({ mode: 'auto', ratios: { pre: 0.45 } }, null, 2),
        'utf8'
      );
      writeSessionState(tmp, TEST_CID, {
        model: 'gemini-4-neon-high',
        contextTokens: 160000,
        phase: 'IDLE',
      });

      const s1 = await handleComposerBridgeMessage(
        { type: 'get-state', cid: TEST_CID },
        { dataDir: tmp, env: {} }
      );
      assert.equal(s1.ok, true);
      assert.equal(s1.mode, 'auto');
      assert.equal(s1.autoEnabled, true);
      assert.equal(s1.contextTokens, 160000);
      assert.equal(s1.hostThreshold, 512000);
      assert.equal(s1.preset, 'conservative');
      assert.equal(s1.level, 'normal');

      // Toggle OFF
      const s2 = await handleComposerBridgeMessage(
        { type: 'toggle-auto', enabled: false, cid: TEST_CID },
        { dataDir: tmp, env: {} }
      );
      assert.equal(s2.ok, true);
      assert.equal(s2.mode, 'off');
      assert.equal(s2.autoEnabled, false);

      const savedOff = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
      assert.equal(savedOff.mode, 'off');
      assert.equal(savedOff.ratios.pre, 0.45);

      // Toggle back ON
      const s3 = await handleComposerBridgeMessage(
        { type: 'toggle-auto', enabled: true, cid: TEST_CID },
        { dataDir: tmp, env: {} }
      );
      assert.equal(s3.ok, true);
      assert.equal(s3.mode, 'auto');
      assert.equal(s3.autoEnabled, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports set-preset, toggle-mute, cancel-timer, live transcript sync in mode=off, and watermark levels', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-ui-v02-'));
    const brainDir = path.join(tmp, 'brain');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const nowMs = Date.parse('2026-12-10T05:00:00Z');
    try {
      fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ mode: 'off' }), 'utf8');
      const trPath = path.join(brainDir, TEST_CID, '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(trPath), { recursive: true });
      fs.writeFileSync(
        trPath,
        JSON.stringify({
          step_index: 10,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(nowMs - 5000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 20000,
          cache_read_tokens: 340000,
        }) + '\n',
        'utf8'
      );

      // Even when mode=off, get-state reads live transcript.jsonl -> 360k / 512k = 70% (warn)
      const sWarn = await handleComposerBridgeMessage(
        { type: 'get-state', cid: TEST_CID },
        { dataDir, env: { ANTIGRAVITY_BRAIN_DIR: brainDir }, nowMs }
      );
      assert.equal(sWarn.mode, 'off');
      assert.equal(sWarn.contextTokens, 360000);
      assert.equal(sWarn.pct, 70);
      assert.equal(sWarn.level, 'warn');

      // Append high watermark (425k = 83% -> high)
      fs.appendFileSync(
        trPath,
        JSON.stringify({
          step_index: 11,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(nowMs - 1000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 20000,
          cache_read_tokens: 405000,
        }) + '\n',
        'utf8'
      );
      const sHigh = await handleComposerBridgeMessage(
        { type: 'get-state', cid: TEST_CID },
        { dataDir, env: { ANTIGRAVITY_BRAIN_DIR: brainDir }, nowMs }
      );
      assert.equal(sHigh.contextTokens, 425000);
      assert.equal(sHigh.level, 'high');

      // set-preset switches between balanced / guard and rejects invalid names
      const sBal = await handleComposerBridgeMessage(
        { type: 'set-preset', preset: 'balanced', cid: TEST_CID },
        { dataDir, env: { ANTIGRAVITY_BRAIN_DIR: brainDir }, nowMs }
      );
      assert.equal(sBal.ok, true);
      assert.equal(sBal.preset, 'balanced');
      assert.equal(sBal.postTurnIdleRatio, 0.7);
      assert.equal(sBal.postTurnImmediateRatio, 0.85);

      const sBad = await handleComposerBridgeMessage(
        { type: 'set-preset', preset: 'invalid-one', cid: TEST_CID },
        { dataDir, env: { ANTIGRAVITY_BRAIN_DIR: brainDir }, nowMs }
      );
      assert.equal(sBad.ok, false);

      // Arm a timer, verify remaining sec, then cancel-timer disarms it
      enqueueRequest(dataDir, {
        id: 'req_ui_timer',
        cid: TEST_CID,
        kind: 'post_turn_idle',
        fireAt: nowMs + 120000,
      });
      writeSessionState(dataDir, TEST_CID, {
        ...readSessionState(dataDir, TEST_CID),
        phase: 'TIMER',
        timerReqId: 'req_ui_timer',
        timerFireAt: nowMs + 120000,
        timerKind: 'post_turn_idle',
      });
      const sArmed = await handleComposerBridgeMessage(
        { type: 'get-state', cid: TEST_CID },
        { dataDir, env: { ANTIGRAVITY_BRAIN_DIR: brainDir }, nowMs }
      );
      assert.equal(sArmed.phase, 'TIMER');
      assert.equal(sArmed.timerRemainingSec, 120);

      const sCancelled = await handleComposerBridgeMessage(
        { type: 'cancel-timer', cid: TEST_CID },
        { dataDir, env: { ANTIGRAVITY_BRAIN_DIR: brainDir }, nowMs }
      );
      assert.equal(sCancelled.phase, 'IDLE');
      assert.equal(sCancelled.timerRemainingSec, 0);
      assert.equal(listPendingRequests(dataDir, TEST_CID).length, 0);

      // toggle-mute persists per-session mute and disarms armed timer
      enqueueRequest(dataDir, { id: 'req_ui_t2', cid: TEST_CID, kind: 'post_turn_idle', fireAt: nowMs + 90000 });
      writeSessionState(dataDir, TEST_CID, {
        ...readSessionState(dataDir, TEST_CID),
        phase: 'TIMER',
        timerReqId: 'req_ui_t2',
        timerFireAt: nowMs + 90000,
      });
      const sMuted = await handleComposerBridgeMessage(
        { type: 'toggle-mute', muted: true, cid: TEST_CID },
        { dataDir, env: { ANTIGRAVITY_BRAIN_DIR: brainDir }, nowMs }
      );
      assert.equal(sMuted.autoMuted, true);
      assert.equal(sMuted.phase, 'IDLE');
      assert.equal(listPendingRequests(dataDir, TEST_CID).length, 0);

      // Append CHECKPOINT -> live sync resets contextTokens to 0% and records lastCompactionPreTokens
      fs.appendFileSync(
        trPath,
        JSON.stringify({
          step_index: 12,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: new Date(nowMs + 5000).toISOString(),
          input_tokens: 15000,
          cache_read_tokens: 410000,
        }) + '\n',
        'utf8'
      );
      const sCp = await handleComposerBridgeMessage(
        { type: 'get-state', cid: TEST_CID },
        { dataDir, env: { ANTIGRAVITY_BRAIN_DIR: brainDir }, nowMs: nowMs + 6000 }
      );
      assert.equal(sCp.contextTokens, 0);
      assert.equal(sCp.pct, 0);
      assert.equal(sCp.level, 'normal');
      assert.equal(sCp.lastCompactionPreTokens, 425000);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('attaches ComposerUiManager concurrently to multiple Antigravity app windows', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-ui-multi-'));
    const sockets = new Set();
    const attachedUrls = [];
    const server = http.createServer((req, res) => {
      res.writeHead(404);
      res.end();
    });
    server.on('upgrade', (req, socket) => {
      sockets.add(socket);
      attachedUrls.push(req.url);
      socket.on('close', () => sockets.delete(socket));
      const key = req.headers['sec-websocket-key'];
      const accept = crypto
        .createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const masked = Boolean(buf[1] & 0x80);
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) break;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) break;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < off + maskLen + len) break;
          const mask = masked ? buf.subarray(off, off + 4) : null;
          const data = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
          buf = buf.subarray(off + maskLen + len);
          if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
          const msg = JSON.parse(data.toString('utf8'));
          const resp = Buffer.from(JSON.stringify({ id: msg.id, result: {} }), 'utf8');
          const hdr = resp.length < 126 ? Buffer.from([0x81, resp.length]) : Buffer.from([0x81, 126, resp.length >> 8, resp.length & 255]);
          socket.write(Buffer.concat([hdr, resp]));
        }
      });
    });

    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const mgr = new ComposerUiManager({
      dataDir: tmp,
      env: { AGY_SMART_COMPACT_CDP_PORT: String(port) },
      listTargetsImpl: async () => [
        { id: 'win-1', type: 'page', url: `http://127.0.0.1:59946/c/${TEST_CID}?project=demo`, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/p1` },
        { id: 'win-2', type: 'page', url: 'https://127.0.0.1:53840/?project=demo', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/p2` },
      ],
    });
    try {
      await mgr.ensureConnected();
      assert.equal(mgr.sessions.size, 2);
      assert.deepEqual(attachedUrls.sort(), ['/p1', '/p2']);
    } finally {
      mgr.stop();
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {}
      }
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('handles compact-now with cid validation, running guard, and clean CDP dispatch', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-ui-cmp-'));
    try {
      const noCid = await handleComposerBridgeMessage(
        { type: 'compact-now', cid: 'not-a-uuid' },
        { dataDir: tmp, env: {} }
      );
      assert.equal(noCid.ok, false);
      assert.equal(noCid.reason, 'no_active_conversation');

      const busyRes = await handleComposerBridgeMessage(
        { type: 'compact-now', cid: TEST_CID },
        {
          dataDir: tmp,
          env: {},
          getRunStateImpl: async () => 'RUN_STATE_RUNNING',
        }
      );
      assert.equal(busyRes.ok, false);
      assert.equal(busyRes.reason, 'conversation_not_idle:RUN_STATE_RUNNING');

      let dispatched = null;
      const okRes = await handleComposerBridgeMessage(
        { type: 'compact-now', cid: TEST_CID },
        {
          dataDir: tmp,
          env: {},
          getRunStateImpl: async () => 'RUN_STATE_IDLE',
          dispatchImpl: async (args) => {
            dispatched = args;
            return { ok: true, method: 'chip_enter_twice' };
          },
        }
      );
      assert.equal(okRes.ok, true);
      assert.equal(okRes.reason, 'dispatched');
      assert.equal(dispatched.targetCid, TEST_CID);
      assert.equal(dispatched.slashCmd, '/compact');
      assert.equal(dispatched.tailText, '');
      assert.equal(dispatched.useExistingInputAsTail, false);

      // Draft-aware compact-now forwards useExistingInputAsTail: true
      const draftRes = await handleComposerBridgeMessage(
        { type: 'compact-now', cid: TEST_CID, includeDraft: true },
        {
          dataDir: tmp,
          env: {},
          getRunStateImpl: async () => 'RUN_STATE_IDLE',
          dispatchImpl: async (args) => {
            dispatched = args;
            return { ok: true, usedDraft: true, method: 'chip_tail_enter_twice' };
          },
        }
      );
      assert.equal(draftRes.ok, true);
      assert.equal(draftRes.usedDraft, true);
      assert.equal(dispatched.useExistingInputAsTail, true);

      // Ensure raw UUID never appears in decision logs
      const logsDir = path.join(tmp, 'logs');
      const logFiles = fs.readdirSync(logsDir);
      assert.ok(logFiles.length >= 1);
      const logContent = fs.readFileSync(path.join(logsDir, logFiles[0]), 'utf8');
      assert.equal(logContent.includes(TEST_CID), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
