import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { recordBehaviorSample, recordCompactionSample } from '../core/calibration.mjs';
import { DEFAULT_CONFIG } from '../core/config.mjs';
import { loadLearnedBehavior, loadLearnedModels, resolveModelProfile } from '../core/model-profiles.mjs';
import { enqueueRequest } from '../core/queue.mjs';
import { appendDecisionLog, writeSessionState } from '../core/state-store.mjs';
import { runDoctor } from '../scripts/doctor.mjs';
import { buildDistPackage, validatePackage } from '../scripts/pack-check.mjs';
import { scanHistoryDirectory } from '../scripts/scan-history.mjs';
import { collectStatus, formatStatusReport } from '../scripts/status.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

describe('Phase 3: online calibration & scan-history', () => {
  it('updates hs & postCompactRatio on plugin compaction without mutating hostThreshold H', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-cal-'));
    try {
      const e1 = recordCompactionSample(tmp, {
        model: 'gemini-4-neon-high',
        preTokens: 150000,
        postTokens: 22500,
        checkpointHs: 0.94,
        isHostAuto: false,
      });
      assert.equal(e1.hs, 0.94);
      assert.equal(e1.postCompactRatio, 0.15);
      assert.equal(e1.hostThreshold, undefined);
      assert.equal(e1.samples, undefined);
      assert.equal(e1.compactionSamples, 1);

      // Three host auto-compactions calibrate hostThreshold and take effect in resolveModelProfile
      recordCompactionSample(tmp, { model: 'gemini-4-neon-high', preTokens: 300000, postTokens: 30000, isHostAuto: true });
      recordCompactionSample(tmp, { model: 'gemini-4-neon-high', preTokens: 300000, postTokens: 30000, isHostAuto: true });
      const e4 = recordCompactionSample(tmp, { model: 'gemini-4-neon-high', preTokens: 300000, postTokens: 30000, isHostAuto: true });
      assert.equal(e4.samples, 3);
      assert.equal(e4.hostThreshold, 300000);

      const learned = loadLearnedModels(tmp);
      const prof = resolveModelProfile('gemini-4-neon-high', { config: DEFAULT_CONFIG, learnedModels: learned });
      assert.equal(prof.hostThreshold, 300000);
      assert.equal(prof.hs, 0.94);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('clamps and smooths behavior continueAfterTtlProb samples', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-beh-'));
    try {
      const b1 = recordBehaviorSample(tmp, { continuedAfterTtl: true, defaultPc: 0.5 });
      assert.equal(b1.samples, 1);
      assert.equal(b1.continueAfterTtlProb, 0.75);

      const b2 = recordBehaviorSample(tmp, { continuedAfterTtl: false, defaultPc: 0.5 });
      assert.equal(b2.samples, 2);
      assert.ok(b2.continueAfterTtlProb < b1.continueAfterTtlProb);
      assert.equal(loadLearnedBehavior(tmp).samples, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('scanHistoryDirectory excludes manual /compact from hostThreshold and computes ratios & behavior', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-scan-'));
    const t0 = Date.parse('2026-12-01T00:00:00Z');
    try {
      // Session 1: host auto-compaction at 280k -> 28k with checkpoint hs=0.95, then user returns after TTL
      writeJsonl(path.join(tmp, 'session-alpha', '.system_generated', 'logs', 'transcript.jsonl'), [
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(t0).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 10000,
          cache_read_tokens: 270000,
        },
        {
          step_index: 2,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: new Date(t0 + 5000).toISOString(),
          input_tokens: 14000,
          cache_read_tokens: 266000,
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(t0 + 15000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 4000,
          cache_read_tokens: 24000,
        },
        // High context again, then user returns 1200s later (> 900s gemini TTL)
        {
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(t0 + 30000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 10000,
          cache_read_tokens: 150000,
        },
        {
          step_index: 5,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: new Date(t0 + 30000 + 1200 * 1000).toISOString(),
          content: 'continue',
        },
      ]);

      // Session 2: manual /compact at 120k -> 20k (must NOT lower learned hostThreshold!)
      writeJsonl(path.join(tmp, 'session-beta', '.system_generated', 'logs', 'transcript.jsonl'), [
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(t0).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 10000,
          cache_read_tokens: 110000,
        },
        {
          step_index: 2,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: new Date(t0 + 2000).toISOString(),
          content: '/compact',
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(t0 + 10000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 4000,
          cache_read_tokens: 16000,
        },
      ]);

      const res = scanHistoryDirectory(tmp, { nowMs: t0 + 10_000_000 });
      assert.equal(res.transcriptFiles, 2);
      assert.equal(res.models['gemini-4-neon-high'].hostThreshold, 280000);
      assert.equal(res.models['gemini-4-neon-high'].samples, 1);
      assert.equal(res.models['gemini-4-neon-high'].hs, 0.95);
      assert.equal(res.behavior.samples, 1);
      assert.equal(res.behavior.continueAfterTtlProb, 0.95); // clamped max
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Phase 3 & 4: doctor, status, and pack-check tools', () => {
  it('doctor validates manifests & probes CDP cleanly, warning when DevToolsActivePort is missing', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-doc-'));
    try {
      const missingRes = await runDoctor({
        repoRoot: REPO_ROOT,
        dataDir: tmp,
        env: {},
        portFilePath: path.join(tmp, 'nonexistent'),
        checkNetwork: false,
      });
      assert.equal(missingRes.ok, true);
      assert.equal(missingRes.overall, 'warn');

      const portFile = path.join(tmp, 'DevToolsActivePort');
      fs.writeFileSync(portFile, '55555\n/devtools/browser/test\n', 'utf8');
      const okRes = await runDoctor({
        repoRoot: REPO_ROOT,
        dataDir: tmp,
        env: {},
        portFilePath: portFile,
        checkNetwork: true,
        fetchImpl: async () => ({
          ok: true,
          json: async () => [
            {
              id: 'p1',
              type: 'page',
              url: 'https://127.0.0.1:53840/c/demo',
              webSocketDebuggerUrl: 'ws://127.0.0.1:55555/devtools/page/1',
            },
          ],
        }),
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.overall, 'ok');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('status tool summarizes sessions and decisions while strictly hashing raw CIDs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-stat-'));
    try {
      const rawCid = 'secret-raw-session-id-999';
      writeSessionState(tmp, rawCid, {
        model: 'gemini-4-neon-high',
        contextTokens: 180000,
        hitRate: 0.94,
        phase: 'TIMER',
        timerFireAt: Date.now() + 120000,
        lastStepAt: Date.now() - 1000,
      });
      enqueueRequest(tmp, { cid: rawCid, kind: 'idle_edge', fireAt: Date.now() + 120000 });
      appendDecisionLog(tmp, { hook: 'PreInvocation', action: 'observe_only', reason: 'pre_turn_cost_positive' });

      const st = collectStatus({ dataDir: tmp });
      assert.equal(st.queue.pending, 1);
      assert.equal(st.todayDecisions.total, 1);
      assert.equal(st.sessions.length, 1);

      const text = formatStatusReport(st);
      assert.ok(!text.includes(rawCid), 'raw CID must never leak into status report');
      assert.match(text, /TIMER\(/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('pack-check validates real repository and builds clean dist bundle excluding dev dirs', () => {
    const check = validatePackage(REPO_ROOT);
    assert.equal(check.ok, true, `pack-check errors: ${check.errors.join('; ')}`);
    assert.ok(check.fileCount >= 20);

    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-dist-'));
    try {
      const distDir = path.join(tmpOut, 'agy-smart-compact');
      const built = buildDistPackage(REPO_ROOT, distDir);
      assert.equal(built.ok, true);
      assert.ok(fs.existsSync(path.join(distDir, 'plugin.json')));
      assert.ok(fs.existsSync(path.join(distDir, 'hooks.json')));
      assert.ok(fs.existsSync(path.join(distDir, 'LICENSE')));
      assert.ok(fs.existsSync(path.join(distDir, 'README.zh-CN.md')));
      assert.ok(fs.existsSync(path.join(distDir, 'core', 'calibration.mjs')));
      assert.ok(!fs.existsSync(path.join(distDir, 'spikes')));
      assert.ok(!fs.existsSync(path.join(distDir, 'test')));
      assert.ok(!fs.existsSync(path.join(distDir, 'docs')));
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });
});
