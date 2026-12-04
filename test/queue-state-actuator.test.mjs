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
import { readSessionState, writeSessionState } from '../core/state-store.mjs';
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
});
