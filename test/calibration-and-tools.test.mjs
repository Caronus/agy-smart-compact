import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  recordBehaviorSample,
  recordCompactionSample,
  recordObservedHostThreshold,
  saveCalibrationBaseline,
} from '../core/calibration.mjs';
import { DEFAULT_CONFIG } from '../core/config.mjs';
import { loadLearnedBehavior, loadLearnedModels, resolveModelProfile } from '../core/model-profiles.mjs';
import { enqueueRequest } from '../core/queue.mjs';
import { appendDecisionLog, hashCid, writeSessionState } from '../core/state-store.mjs';
import { runDoctor } from '../scripts/doctor.mjs';
import { buildDistPackage, validatePackage } from '../scripts/pack-check.mjs';
import { formatReviewReport, reviewObserveLogs } from '../scripts/review-observe.mjs';
import { scanHistoryDirectory } from '../scripts/scan-history.mjs';
import { collectStatus, formatStatusReport } from '../scripts/status.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

describe('Phase 3: online calibration & scan-history', () => {
  it('updates hs & postCompactRatio on compaction and never mutates hostThreshold H (D6 revised)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-cal-'));
    try {
      const e1 = recordCompactionSample(tmp, {
        model: 'gemini-4-neon-high',
        preTokens: 150000,
        postTokens: 22500,
        checkpointHs: 0.94,
      });
      assert.equal(e1.hs, 0.94);
      assert.equal(e1.postCompactRatio, 0.15);
      assert.equal(e1.hostThreshold, undefined);
      assert.equal(e1.samples, undefined);
      assert.equal(e1.compactionSamples, 1);

      // Even repeated compactions never write hostThreshold; resolveModelProfile stays at 512k spec
      recordCompactionSample(tmp, { model: 'gemini-4-neon-high', preTokens: 200000, postTokens: 20000, checkpointHs: 0.98 });
      const e3 = recordCompactionSample(tmp, { model: 'gemini-4-neon-high', preTokens: 200000, postTokens: 20000, checkpointHs: 0.98 });
      assert.equal(e3.hostThreshold, undefined);
      assert.equal(e3.compactionSamples, 3);

      const learned = loadLearnedModels(tmp);
      const prof = resolveModelProfile('gemini-4-neon-high', { config: DEFAULT_CONFIG, learnedModels: learned });
      assert.equal(prof.hostThreshold, 512000);
      assert.ok(prof.hs > 0.95);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('persists observed host thresholds cleanly and preserves them across compaction & baseline writes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-obs-'));
    const t0 = Date.parse('2026-12-17T01:00:00Z');
    try {
      const r1 = recordObservedHostThreshold(tmp, {
        model: 'claude-opus-5-5-high',
        maxTokens: 840000,
        source: 'composer_dom',
        nowMs: t0,
      });
      assert.equal(r1.updated, true);
      assert.equal(r1.entry.hostObservedThreshold, 840000);

      // Identical repeat within minRefreshMs avoids redundant disk write
      const r2 = recordObservedHostThreshold(tmp, {
        model: 'claude-opus-5-5-high',
        maxTokens: 840000,
        source: 'composer_dom',
        nowMs: t0 + 5000,
      });
      assert.equal(r2.updated, false);

      // Value change updates immediately
      const r3 = recordObservedHostThreshold(tmp, {
        model: 'claude-opus-5-5-high',
        maxTokens: 920000,
        source: 'composer_dom',
        nowMs: t0 + 10000,
      });
      assert.equal(r3.updated, true);
      assert.equal(r3.entry.hostObservedThreshold, 920000);

      // Compaction sample updates hs/ratio without erasing hostObservedThreshold
      const afterComp = recordCompactionSample(tmp, {
        model: 'claude-opus-5-5-high',
        preTokens: 350000,
        postTokens: 49000,
        checkpointHs: 0.96,
        nowMs: t0 + 20000,
      });
      assert.equal(afterComp.hostObservedThreshold, 920000);
      assert.equal(afterComp.hostThreshold, undefined);

      // saveCalibrationBaseline preserves hostObservedThreshold
      saveCalibrationBaseline(tmp, {
        models: { 'claude-opus-5-5-high': { hs: 0.91, postCompactRatio: 0.13, updatedAt: t0 + 30000 } },
      });
      const learned = loadLearnedModels(tmp);
      assert.equal(learned['claude-opus-5-5-high'].hostObservedThreshold, 920000);
      assert.equal(learned['claude-opus-5-5-high'].hs, 0.91);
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
      assert.equal(res.models['gemini-4-neon-high'].hostThreshold, undefined);
      assert.equal(res.models['gemini-4-neon-high'].compactionSamples, 2);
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

  it('review-observe computes ground-truth worth_in_turn vs not_worth verdicts from local transcripts', () => {
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-rev-d-'));
    const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-rev-b-'));
    const t0 = Date.parse('2026-12-04T08:00:00Z');
    try {
      const cidWorth = 'conv-review-worth';
      const cidShort = 'conv-review-short';

      // Session 1: 12 planner steps actually ran in that turn -> worth_in_turn
      const worthSteps = [
        {
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: new Date(t0).toISOString(),
          content: '重构整个模块并跑完所有测试',
        },
      ];
      for (let i = 0; i < 12; i++) {
        worthSteps.push({
          step_index: 2 + i,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(t0 + (i + 1) * 5000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 15000,
          cache_read_tokens: 285000,
        });
      }
      writeJsonl(path.join(tmpBrain, cidWorth, '.system_generated', 'logs', 'transcript.jsonl'), worthSteps);

      // Session 2: only 1 planner step ran -> not_worth
      writeJsonl(path.join(tmpBrain, cidShort, '.system_generated', 'logs', 'transcript.jsonl'), [
        {
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: new Date(t0).toISOString(),
          content: 'hostThreshold指的是什么？',
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(t0 + 5000).toISOString(),
          model: 'gemini-4-neon-high',
          input_tokens: 5000,
          cache_read_tokens: 285000,
        },
      ]);

      const logFile = path.join(tmpData, 'logs', 'decisions-20261204.jsonl');
      writeJsonl(logFile, [
        {
          ts: t0 + 500,
          cidHash: hashCid(cidWorth),
          hook: 'PreInvocation',
          invNum: 0,
          model: 'gemini-4-neon-high',
          n: 300000,
          h: 0.95,
          idleSec: 60,
          kHat: 12,
          benefit: 100000,
          trigger: 'pre_turn',
          action: 'observe_only',
          reason: 'pre_turn_cost_positive',
        },
        {
          ts: t0 + 500,
          cidHash: hashCid(cidShort),
          hook: 'PreInvocation',
          invNum: 0,
          model: 'gemini-4-neon-high',
          n: 290000,
          h: 0.99,
          idleSec: 60,
          kHat: 8,
          benefit: 60000,
          trigger: 'pre_turn',
          action: 'observe_only',
          reason: 'pre_turn_cost_positive',
        },
      ]);

      const report = reviewObserveLogs({
        dataDir: tmpData,
        brainRoot: tmpBrain,
        logFile,
        nowMs: t0 + 600000,
      });
      assert.equal(report.counts.uniqueDecisions, 2);
      assert.equal(report.counts.worth_in_turn, 1);
      assert.equal(report.counts.not_worth, 1);
      assert.equal(report.worthRatePct, 50);

      const text = formatReviewReport(report);
      assert.match(text, /本轮即回本/);
      assert.match(text, /真压反亏/);
      assert.match(text, /重构整个模块/);
    } finally {
      fs.rmSync(tmpData, { recursive: true, force: true });
      fs.rmSync(tmpBrain, { recursive: true, force: true });
    }
  });
});
