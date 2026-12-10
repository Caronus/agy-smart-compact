import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_CONFIG } from '../core/config.mjs';
import {
  claimRequest,
  enqueueRequest,
  getQueueDirs,
  listPendingFiles,
  recoverProcessing,
} from '../core/queue.mjs';
import { prunePluginData, readSessionState, writeSessionState } from '../core/state-store.mjs';
import { processClaimedRequest, verifyCompaction } from '../sidecars/actuator/actuator.mjs';

describe('queue, state-store, and actuator', () => {
  it('atomically enqueues, claims, completes, and recovers processing items', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-q-'));
    try {
      const q1 = enqueueRequest(tmp, {
        cid: 'conv-test-1',
        kind: 'pre_turn',
        transcriptPath: path.join(tmp, 'tr.jsonl'),
        stepIdx: 10,
        contextTokens: 160000,
        model: 'gemini-4-neon-high',
        slashCmd: '/compact',
        tailText: 'continue',
        fallbackMessage: 'fallback continue',
        deadlineAt: Date.now() + 60000,
      });

      const pending = listPendingFiles(tmp);
      assert.equal(pending.length, 1);

      const claimed = claimRequest(tmp, pending[0]);
      assert.equal(claimed.payload.id, q1.id);
      assert.equal(claimRequest(tmp, pending[0]), null); // double claim rejected

      // Simulate crash recovery
      assert.equal(recoverProcessing(tmp), 1);
      assert.equal(listPendingFiles(tmp).length, 1);

      const claimed2 = claimRequest(tmp, listPendingFiles(tmp)[0]);
      const res = await processClaimedRequest(claimed2, {
        dataDir: tmp,
        config: DEFAULT_CONFIG,
        getRunStateImpl: async () => 'RUN_STATE_IDLE',
        dispatchImpl: async () => ({ ok: true, method: 'chip_tail_enter_twice' }),
        verifyImpl: async () => ({ verified: true, method: 'checkpoint_step', postTokens: 21500, checkpointHs: 0.95 }),
      });

      assert.equal(res.status, 'completed');
      assert.equal(fs.readdirSync(getQueueDirs(tmp).done).length, 1);
      const st = readSessionState(tmp, 'conv-test-1');
      assert.equal(st.phase, 'IDLE');
      assert.equal(st.lastCompactionTokens, 21500);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('invokes fallback agentapi resume and releases lock when CDP fails after retries', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-fb-'));
    try {
      writeSessionState(tmp, 'conv-test-2', {
        phase: 'PAUSED',
        lockOwner: 'req_x',
        lockExpiresAt: Date.now() + 60000,
      });

      enqueueRequest(tmp, {
        id: 'req_x',
        cid: 'conv-test-2',
        kind: 'pre_turn',
        transcriptPath: path.join(tmp, 'tr.jsonl'),
        stepIdx: 5,
        contextTokens: 160000,
        attempt: 1, // already at maxRetries = 1
        fallbackMessage: 'resume directly',
        deadlineAt: Date.now() + 60000,
      });

      let fallbackCalledWith = null;
      const claimed = claimRequest(tmp, listPendingFiles(tmp)[0]);
      const res = await processClaimedRequest(claimed, {
        dataDir: tmp,
        config: { ...DEFAULT_CONFIG, maxRetries: 1, fallbackResume: true },
        getRunStateImpl: async () => 'RUN_STATE_IDLE',
        dispatchImpl: async () => ({ ok: false, reason: 'sidebar_link_not_found' }),
        fallbackImpl: async (cid, msg) => {
          fallbackCalledWith = { cid, msg };
          return { ok: true, exitCode: 0 };
        },
      });

      assert.equal(res.status, 'failed');
      assert.deepEqual(fallbackCalledWith, { cid: 'conv-test-2', msg: 'resume directly' });
      const st = readSessionState(tmp, 'conv-test-2');
      assert.equal(st.phase, 'IDLE');
      assert.equal(st.lockOwner, null);
      assert.equal(fs.readdirSync(getQueueDirs(tmp).failed).length, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('verifyCompaction returns postTokens=null before post-checkpoint PLANNER_RESPONSE and real N after', async () => {
    const req = { transcriptPath: 'unused.jsonl', stepIdx: 10, contextTokens: 328921, model: 'gemini-4-neon-high' };
    const cpOnly = await verifyCompaction(req, {
      verifyTimeoutMs: 1000,
      pollMs: 10,
      readTailImpl: () => ({
        exists: true,
        steps: [
          { i: 10, type: 'PLANNER_RESPONSE', n: 328921, crTok: 326000, isCheckpoint: false },
          { i: 12, type: 'CHECKPOINT', n: 328921, crTok: 326684, isCheckpoint: true },
        ],
      }),
    });
    assert.equal(cpOnly.verified, true);
    assert.equal(cpOnly.method, 'checkpoint_step');
    assert.equal(cpOnly.postTokens, null);
    assert.equal(cpOnly.checkpointHs, 0.9932);

    const withPost = await verifyCompaction(req, {
      verifyTimeoutMs: 1000,
      pollMs: 10,
      readTailImpl: () => ({
        exists: true,
        steps: [
          { i: 10, type: 'PLANNER_RESPONSE', n: 328921, crTok: 326000, isCheckpoint: false },
          { i: 12, type: 'CHECKPOINT', n: 328921, crTok: 326684, isCheckpoint: true },
          { i: 13, type: 'PLANNER_RESPONSE', n: 32000, crTok: 0, isCheckpoint: false },
        ],
      }),
    });
    assert.equal(withPost.verified, true);
    assert.equal(withPost.postTokens, 32000);
  });

  it('prunes aged done/failed/logs/idle state while preserving recent files and muted/active sessions', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-prune-'));
    const nowMs = Date.parse('2026-12-10T00:00:00Z');
    const oldMs = nowMs - 40 * 24 * 60 * 60 * 1000;
    const recentMs = nowMs - 2 * 24 * 60 * 60 * 1000;
    try {
      const dirs = getQueueDirs(tmp);
      fs.mkdirSync(dirs.done, { recursive: true });
      fs.mkdirSync(dirs.failed, { recursive: true });
      fs.mkdirSync(path.join(tmp, 'logs'), { recursive: true });

      const oldDone = path.join(dirs.done, 'old.json');
      const newDone = path.join(dirs.done, 'new.json');
      const oldFailed = path.join(dirs.failed, 'old.json');
      const oldLog = path.join(tmp, 'logs', 'decisions-20261001.jsonl');
      const newLog = path.join(tmp, 'logs', 'decisions-20261209.jsonl');
      for (const f of [oldDone, newDone, oldFailed, oldLog, newLog]) {
        fs.writeFileSync(f, '{}', 'utf8');
      }
      writeSessionState(tmp, 'old-idle', { phase: 'IDLE', autoMuted: false });
      writeSessionState(tmp, 'old-muted', { phase: 'IDLE', autoMuted: true });
      writeSessionState(tmp, 'old-timer', { phase: 'TIMER', autoMuted: false });

      const oldDate = new Date(oldMs);
      const newDate = new Date(recentMs);
      for (const f of [
        oldDone,
        oldFailed,
        oldLog,
        path.join(tmp, 'state', 'old-idle.json'),
        path.join(tmp, 'state', 'old-muted.json'),
        path.join(tmp, 'state', 'old-timer.json'),
      ]) {
        fs.utimesSync(f, oldDate, oldDate);
      }
      for (const f of [newDone, newLog]) {
        fs.utimesSync(f, newDate, newDate);
      }

      const res = prunePluginData(tmp, { nowMs });
      assert.equal(res.done, 1);
      assert.equal(res.failed, 1);
      assert.equal(res.logs, 1);
      assert.equal(res.state, 1);
      assert.equal(fs.existsSync(newDone), true);
      assert.equal(fs.existsSync(newLog), true);
      assert.equal(fs.existsSync(path.join(tmp, 'state', 'old-muted.json')), true);
      assert.equal(fs.existsSync(path.join(tmp, 'state', 'old-timer.json')), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
