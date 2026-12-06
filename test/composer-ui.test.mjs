import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { writeSessionState } from '../core/state-store.mjs';
import {
  buildComposerWidgetSource,
  COMPOSER_BRIDGE_BINDING,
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
