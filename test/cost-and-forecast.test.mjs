import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_CONFIG, loadConfig } from '../core/config.mjs';
import {
  computeCompactionBenefit,
  computeIdleEdgeExpectedValue,
  estimatePostCompactTokens,
} from '../core/cost-model.mjs';
import {
  clampThreshold,
  detectModelFamily,
  getSessionReportedMaxTokens,
  resolveModelProfile,
} from '../core/model-profiles.mjs';
import { forecastRemainingCalls, updateInvocationsEma } from '../core/task-forecast.mjs';

describe('cost-model', () => {
  it('matches DESIGN.md §4.3 hot vs cold calculations', () => {
    const hot = computeCompactionBenefit({
      n: 200000,
      s: 25000,
      h: 0.95,
      hs: 0.95,
      d: 0.90,
      o: 4000,
      r: 5,
      kHat: 40,
      isCold: false,
    });
    assert.equal(hot.cKeep, 29000);
    assert.equal(hot.delta, 25375);
    assert.equal(hot.cCmp, 45000);
    assert.equal(hot.benefit, 970000);

    const coldPenalty = computeCompactionBenefit({
      n: 200000,
      s: 25000,
      h: 0.95,
      hs: 0,
      d: 0.90,
      o: 4000,
      r: 5,
      kHat: 40,
      isCold: false,
    });
    assert.equal(coldPenalty.cCmp, 216000);
    assert.ok(coldPenalty.benefit > 790000);

    const alreadyCold = computeCompactionBenefit({
      n: 200000,
      s: 25000,
      h: 0.95,
      hs: 0,
      d: 0.90,
      o: 4000,
      r: 5,
      kHat: 5,
      isCold: true,
    });
    assert.equal(alreadyCold.cCmp, 45000);
    assert.ok(alreadyCold.benefit > 0);
  });

  it('computes idle_edge expected value breakeven around 28%', () => {
    const lowPc = computeIdleEdgeExpectedValue({
      n: 200000,
      s: 25000,
      hs: 0.9444,
      d: 0.90,
      o: 4000,
      r: 5,
      pc: 0.20,
    });
    assert.ok(lowPc.expected < 0);

    const highPc = computeIdleEdgeExpectedValue({
      n: 200000,
      s: 25000,
      hs: 0.9444,
      d: 0.90,
      o: 4000,
      r: 5,
      pc: 0.80,
    });
    assert.ok(highPc.expected > 0);
  });

  it('caps estimatePostCompactTokens below N', () => {
    assert.equal(estimatePostCompactTokens(200000, { postCompactRatio: 0.12, postCompactFloor: 21000 }), 24000);
    assert.equal(estimatePostCompactTokens(50000, { postCompactRatio: 0.12, postCompactFloor: 21000 }), 21000);
    assert.equal(estimatePostCompactTokens(10000, { postCompactRatio: 0.12, postCompactFloor: 21000 }), 9000);
  });
});

describe('task-forecast', () => {
  it('updates EMA with alpha=0.3 and applies length/keyword factors capped at 60', () => {
    assert.equal(updateInvocationsEma(8, 18), 11);
    assert.equal(forecastRemainingCalls({ invocationsEma: 8, userInput: 'fix typo' }), 8);
    assert.equal(forecastRemainingCalls({ invocationsEma: 8, userInput: '重构整个模块' }), 12);
    assert.equal(
      forecastRemainingCalls({ invocationsEma: 8, userInput: 'a'.repeat(450) + ' refactor all' }),
      18
    );
    assert.equal(
      forecastRemainingCalls({ invocationsEma: 50, userInput: 'a'.repeat(500) + ' implement' }),
      60
    );
    // Short pure questions & tiny conversational replies are downscaled to avoid premature compaction
    assert.ok(forecastRemainingCalls({ invocationsEma: 12, userInput: 'ok' }) <= 2);
    assert.ok(forecastRemainingCalls({ invocationsEma: 12, userInput: '' }) <= 2);
    assert.ok(forecastRemainingCalls({ invocationsEma: 12, userInput: 'hostThreshold指的是什么？' }) <= 2);
    assert.ok(forecastRemainingCalls({ invocationsEma: 12, userInput: '详细教我如何查看observe的记录？' }) <= 2);
    // Short questions quoting nouns that contain action verbs (e.g. "执行口径", "运行逻辑", "安装路径")
    assert.equal(forecastRemainingCalls({ invocationsEma: 20, userInput: '你说的执行口径呢？' }), 1);
    assert.equal(forecastRemainingCalls({ invocationsEma: 20, userInput: '这个运行逻辑和安装路径有什么区别？' }), 1);
    assert.ok(
      forecastRemainingCalls({
        invocationsEma: 20,
        userInput: '这个配置文件里刚才修改后的测试阈值和默认策略到底有什么区别呢？',
      }) <= 2
    );
    // Polite action requests & imperative action commands keep full forecast
    assert.equal(forecastRemainingCalls({ invocationsEma: 20, userInput: '请帮我执行并提交这个改动吗？' }), 20);
    assert.equal(forecastRemainingCalls({ invocationsEma: 10, userInput: '直接把Phase2写完，开始' }), 10);
  });
});

describe('model-profiles & config', () => {
  it('clamps thresholds to 16k..2M and resolves family TTL defaults (gemini 900s, claude 300s)', () => {
    assert.equal(clampThreshold(5000), 16000);
    assert.equal(clampThreshold(9000000), 2000000);
    assert.equal(detectModelFamily('gemini-4-neon-high'), 'gemini');
    assert.equal(detectModelFamily('claude-opus-5-5-high'), 'claude');
    assert.equal(detectModelFamily('other-model'), 'default');

    const gem = resolveModelProfile('gemini-4-neon-high', { config: DEFAULT_CONFIG });
    assert.equal(gem.ttlSec, 900);
    assert.equal(gem.hostThreshold, 512000);
    assert.equal(gem.thresholds.pre, 384000);
    assert.equal(gem.thresholds.postTurnIdle, 409600);
    assert.equal(gem.thresholds.postTurnImmediate, 450560);
    assert.equal(gem.postTurn.idleDelaySec, 780);

    // Host-reported system limit overrides builtin spec, while user absoluteThresholds takes top precedence;
    // legacy drop-inferred learned.hostThreshold is ignored (D6 revised).
    const withReported = resolveModelProfile('gemini-4-neon-high', {
      config: DEFAULT_CONFIG,
      learnedModels: { 'gemini-4-neon-high': { hostThreshold: 200000, samples: 50, hs: 0.98 } },
      reportedMaxTokens: 400000,
    });
    assert.equal(withReported.hostThreshold, 400000);
    assert.equal(withReported.hs, 0.98);

    const withLearnedOnly = resolveModelProfile('gemini-4-neon-high', {
      config: DEFAULT_CONFIG,
      learnedModels: { 'gemini-4-neon-high': { hostThreshold: 200000, samples: 50 } },
    });
    assert.equal(withLearnedOnly.hostThreshold, 512000);

    const withUserOverride = resolveModelProfile('gemini-4-neon-high', {
      config: { ...DEFAULT_CONFIG, absoluteThresholds: { 'gemini-4-neon-high': 350000 } },
      reportedMaxTokens: 400000,
    });
    assert.equal(withUserOverride.hostThreshold, 350000);
    assert.equal(withUserOverride.hostThresholdSource, 'user_absolute');

    // Observed host threshold in learnedModels (never drop-inferred) overrides builtin spec,
    // while live session reportedMaxTokens overrides hostObservedThreshold.
    const withObserved = resolveModelProfile('claude-opus-5-5-high', {
      config: DEFAULT_CONFIG,
      learnedModels: {
        'claude-opus-5-5-high': { hostThreshold: 200000, hostObservedThreshold: 900000, hostObservedSource: 'composer_dom' },
      },
    });
    assert.equal(withObserved.hostThreshold, 900000);
    assert.equal(withObserved.hostThresholdSource, 'host_observed');

    const withLiveOverObserved = resolveModelProfile('claude-opus-5-5-high', {
      config: DEFAULT_CONFIG,
      learnedModels: { 'claude-opus-5-5-high': { hostObservedThreshold: 900000 } },
      reportedMaxTokens: 840000,
    });
    assert.equal(withLiveOverObserved.hostThreshold, 840000);
    assert.equal(withLiveOverObserved.hostThresholdSource, 'host_session');

    // Builtin Claude 5.5 and 1M-generation patterns default to 840k; legacy Claude 4.5 stays 200k
    const claOpus = resolveModelProfile('claude-opus-5-5-high', { config: DEFAULT_CONFIG });
    assert.equal(claOpus.ttlSec, 300);
    assert.equal(claOpus.hostThreshold, 840000);
    assert.equal(claOpus.hostThresholdSource, 'builtin_model');

    const claOpusLow = resolveModelProfile('claude-opus-5-5-low', { config: DEFAULT_CONFIG });
    assert.equal(claOpusLow.hostThreshold, 840000);

    const claSonnet = resolveModelProfile('claude-sonnet-5-5-high', { config: DEFAULT_CONFIG });
    assert.equal(claSonnet.ttlSec, 300);
    assert.equal(claSonnet.hostThreshold, 840000);

    const claPattern = resolveModelProfile('claude-opus-4-6-thinking', { config: DEFAULT_CONFIG });
    assert.equal(claPattern.hostThreshold, 840000);
    assert.equal(claPattern.hostThresholdSource, 'model_pattern');

    const claExplicit1m = resolveModelProfile('claude-opus-5-5-1m', { config: DEFAULT_CONFIG });
    assert.equal(claExplicit1m.hostThreshold, 1000000);
    assert.equal(claExplicit1m.hostThresholdSource, 'model_pattern');

    const claLegacy = resolveModelProfile('claude-sonnet-4-5-high', { config: DEFAULT_CONFIG });
    assert.equal(claLegacy.hostThreshold, 200000);
    assert.equal(claLegacy.hostThresholdSource, 'family_default');

    // Model-bound session reportedMaxTokens prevents leakage when switching models in one conversation
    assert.equal(
      getSessionReportedMaxTokens(
        { reportedMaxTokens: 512000, reportedMaxTokensModel: 'gemini-4-neon-high' },
        'gemini-4-neon-high'
      ),
      512000
    );
    assert.equal(
      getSessionReportedMaxTokens(
        { reportedMaxTokens: 512000, reportedMaxTokensModel: 'gemini-4-neon-high' },
        'claude-opus-5-5-high'
      ),
      null
    );
  });

  it('merges config.json and env overrides with Plan A defaults (idleEdge=false)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-cfg-'));
    try {
      fs.writeFileSync(
        path.join(tmp, 'config.json'),
        JSON.stringify({ mode: 'observe', cooldownMinutes: 20 })
      );
      const cfg = loadConfig(tmp, {
        AGY_SMART_COMPACT_MODE: 'auto',
        AGY_SMART_COMPACT_CDP_PORT: '9444',
      });
      assert.equal(cfg.mode, 'auto');
      assert.equal(cfg.cooldownMinutes, 20);
      assert.equal(cfg.triggers.idleEdge, false);
      assert.equal(cfg.triggers.turnEnd, false);
      assert.equal(cfg.ttlDefaults.gemini, 900);
      assert.equal(cfg.cdp.port, 9444);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
