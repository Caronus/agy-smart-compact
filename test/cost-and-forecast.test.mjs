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
import { clampThreshold, detectModelFamily, resolveModelProfile } from '../core/model-profiles.mjs';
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
    assert.equal(gem.hostThreshold, 258585);
    assert.equal(gem.thresholds.pre, Math.round(258585 * 0.5));

    const cla = resolveModelProfile('claude-sonnet-5-5-high', { config: DEFAULT_CONFIG });
    assert.equal(cla.ttlSec, 300);
    assert.equal(cla.hostThreshold, 272000);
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
