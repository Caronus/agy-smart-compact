#!/usr/bin/env node
/**
 * Local read-only counterfactual reviewer for `observe` mode logs.
 * Matches `observe_only` decisions against what ACTUALLY happened afterward in local
 * transcript.jsonl files so the user can see in plain language whether each suggested
 * compaction would have saved or lost tokens.
 *
 * Strictly local terminal display — never writes raw prompts or CIDs to logs or network.
 *
 * Usage:
 *   node scripts/review-observe.mjs [--all] [--file <decisions.jsonl>] [--json] [--data-dir <dir>] [--brain-root <dir>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, resolveDataDir } from '../core/config.mjs';
import { computeCompactionBenefit, estimatePostCompactTokens } from '../core/cost-model.mjs';
import { loadLearnedModels, resolveModelProfile } from '../core/model-profiles.mjs';
import { hashCid } from '../core/state-store.mjs';
import { normalizeStep } from '../core/transcript-reader.mjs';

function toSinglePreview(text, maxLen = 28) {
  const raw = String(text || '');
  const m = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(raw);
  const inner = (m ? m[1] : raw).replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '');
  const s = inner.replace(/\s+/g, ' ').trim();
  if (!s) return '(无文本/仅图片)';
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}

function formatLocalTime(ts) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function loadTranscriptSteps(txPath) {
  if (!txPath || !fs.existsSync(txPath)) return [];
  const raw = fs.readFileSync(txPath, 'utf8');
  const byIdx = new Map();
  const unindexed = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const st = normalizeStep(JSON.parse(line));
      if (st.i !== null) byIdx.set(st.i, st);
      else unindexed.push(st);
    } catch {
      // skip malformed line
    }
  }
  return [...[...byIdx.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v), ...unindexed];
}

function buildCidHashMap(brainRoot) {
  const map = new Map();
  if (!brainRoot || !fs.existsSync(brainRoot)) return map;
  for (const entry of fs.readdirSync(brainRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const txPath = path.join(brainRoot, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(txPath)) {
      map.set(hashCid(entry.name), txPath);
    }
  }
  return map;
}

function listDecisionLogFiles(dataDir, { logFile = null, allLogs = false } = {}) {
  if (logFile) return fs.existsSync(logFile) ? [logFile] : [];
  const dir = path.join(dataDir, 'logs');
  if (!fs.existsSync(dir)) return [];
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^decisions-\d{8}\.jsonl$/.test(f))
    .sort()
    .map((f) => path.join(dir, f));
  if (files.length === 0) return [];
  return allLogs ? files : [files[files.length - 1]];
}

/**
 * Locate the turn context and count actual post-decision planner calls:
 * - actualTurnK: planner calls in THIS turn after decision ts
 * - actualSessionK: planner calls from decision ts until next checkpoint/drop or end of transcript
 */
function analyzeAftermath(steps, ev) {
  if (!steps || steps.length === 0) {
    return {
      found: false,
      promptPreview: '(未找到日志)',
      actualTurnK: 0,
      actualSessionK: 0,
      laterTurns: 0,
      hitCheckpointLater: false,
      maxNSeenAfter: ev.n || 0,
    };
  }

  // Anchor step: last step with timestamp <= ev.ts (no future overshoot into the next planner step)
  let anchorIdx = -1;
  for (let i = 0; i < steps.length; i++) {
    const t = steps[i].t;
    if (Number.isFinite(t) && t <= ev.ts) {
      anchorIdx = i;
    }
  }

  // Find the owning USER_INPUT for this turn (at or before anchorIdx)
  let turnUserIdx = -1;
  for (let i = Math.max(0, anchorIdx); i >= 0; i--) {
    if (steps[i].isUserInput) {
      turnUserIdx = i;
      break;
    }
  }
  const promptPreview =
    turnUserIdx >= 0 ? toSinglePreview(steps[turnUserIdx].contentText) : '(无用户输入)';

  // For pre_turn, count all planner calls in this turn starting right after the turn's USER_INPUT;
  // for mid_task, count planner calls strictly after anchorIdx.
  const startWalkIdx = ev.trigger === 'pre_turn' && turnUserIdx >= 0 ? turnUserIdx + 1 : anchorIdx + 1;

  // Walk forward from startWalkIdx to measure real aftermath
  let actualTurnK = 0;
  let actualSessionK = 0;
  let laterTurns = 0;
  let inSameTurn = true;
  let hitCheckpointLater = false;
  let maxNSeenAfter = ev.n || 0;
  const baselineN = ev.n || 0;

  for (let i = startWalkIdx; i < steps.length; i++) {
    const st = steps[i];
    if (st.isCheckpoint) {
      hitCheckpointLater = true;
      break;
    }
    if (st.isUserInput) {
      inSameTurn = false;
      laterTurns++;
      continue;
    }
    if (st.source === 'MODEL' && st.type === 'PLANNER_RESPONSE' && st.status === 'DONE') {
      if (baselineN >= 50000 && st.n > 0 && st.n < baselineN * 0.6) {
        hitCheckpointLater = true;
        break;
      }
      if (st.n > maxNSeenAfter) maxNSeenAfter = st.n;
      actualSessionK++;
      if (inSameTurn) actualTurnK++;
    }
  }

  return {
    found: true,
    turnUserIdx,
    promptPreview,
    actualTurnK,
    actualSessionK,
    laterTurns,
    hitCheckpointLater,
    maxNSeenAfter,
  };
}

export function reviewObserveLogs({
  dataDir = resolveDataDir(process.env),
  brainRoot = path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'antigravity', 'brain'),
  logFile = null,
  allLogs = false,
  nowMs = Date.now(),
} = {}) {
  const config = loadConfig(dataDir, process.env);
  const learnedModels = loadLearnedModels(dataDir);
  const files = listDecisionLogFiles(dataDir, { logFile, allLogs });

  const rawObserveEvents = [];
  for (const f of files) {
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row.action === 'observe_only') {
          rawObserveEvents.push(row);
        }
      } catch {
        // skip
      }
    }
  }

  const cidHashMap = buildCidHashMap(brainRoot);
  const stepsCache = new Map();
  const getSteps = (cidHash) => {
    if (!stepsCache.has(cidHash)) {
      const txPath = cidHashMap.get(cidHash);
      stepsCache.set(cidHash, txPath ? loadTranscriptSteps(txPath) : []);
    }
    return stepsCache.get(cidHash);
  };

  // Deduplicate repeated mid_task bursts within the same turn (keep first trigger point per turn)
  const items = [];
  const seenTurnKeys = new Map();

  for (const ev of rawObserveEvents) {
    const steps = getSteps(ev.cidHash);
    const aftermath = analyzeAftermath(steps, ev);
    const turnKey = `${ev.cidHash}:${ev.trigger}:${aftermath.turnUserIdx ?? ev.ts}`;

    if (ev.trigger === 'mid_task' && seenTurnKeys.has(turnKey)) {
      seenTurnKeys.get(turnKey).repeatedInTurn++;
      continue;
    }

    const profile = resolveModelProfile(ev.model, { config, learnedModels });
    const n = Number(ev.n) || 0;
    const h = Number(ev.h) || 0;
    const isCold = (Number(ev.idleSec) || 0) > profile.ttlSec;
    const s = estimatePostCompactTokens(n, profile);

    const turnEval = computeCompactionBenefit({
      n,
      s,
      h,
      hs: profile.hs,
      d: profile.cacheDiscount,
      o: profile.summaryOutputTokens,
      r: profile.outputPriceRatio,
      kHat: aftermath.actualTurnK,
      isCold,
    });

    const sessionEval = computeCompactionBenefit({
      n,
      s,
      h,
      hs: profile.hs,
      d: profile.cacheDiscount,
      o: profile.summaryOutputTokens,
      r: profile.outputPriceRatio,
      kHat: aftermath.actualSessionK,
      isCold,
    });

    const actualSessionCostNoCompact = aftermath.actualSessionK * sessionEval.cKeep;
    const sessionSavePct =
      actualSessionCostNoCompact > 0
        ? Math.round((sessionEval.benefit / actualSessionCostNoCompact) * 100)
        : 0;

    let verdict;
    if (aftermath.actualTurnK === 0 && nowMs - ev.ts < 120000) {
      verdict = 'in_progress';
    } else if (turnEval.benefit > 0) {
      verdict = 'worth_in_turn';
    } else if (sessionEval.benefit > 0) {
      verdict = 'worth_cross_turn';
    } else {
      verdict = 'not_worth';
    }

    const item = {
      ts: ev.ts,
      time: formatLocalTime(ev.ts),
      cidHash: ev.cidHash,
      model: ev.model || 'unknown',
      trigger: ev.trigger,
      reason: ev.reason,
      n,
      hostThreshold: profile.hostThreshold,
      ratioPct: profile.hostThreshold > 0 ? Math.round((n / profile.hostThreshold) * 100) : 0,
      h,
      idleSec: ev.idleSec ?? 0,
      predictedK: ev.kHat ?? 0,
      actualTurnK: aftermath.actualTurnK,
      actualSessionK: aftermath.actualSessionK,
      laterTurns: aftermath.laterTurns,
      turnBenefit: turnEval.benefit,
      sessionBenefit: sessionEval.benefit,
      sessionSavePct,
      compactionCost: turnEval.cCmp,
      promptPreview: aftermath.promptPreview,
      verdict,
      repeatedInTurn: 1,
    };

    items.push(item);
    if (ev.trigger === 'mid_task') {
      seenTurnKeys.set(turnKey, item);
    }
  }

  const counts = {
    totalRaw: rawObserveEvents.length,
    uniqueDecisions: items.length,
    worth_in_turn: 0,
    worth_cross_turn: 0,
    not_worth: 0,
    in_progress: 0,
  };
  for (const it of items) {
    counts[it.verdict] = (counts[it.verdict] || 0) + 1;
  }

  const finished = counts.worth_in_turn + counts.worth_cross_turn + counts.not_worth;
  const worthCount = counts.worth_in_turn + counts.worth_cross_turn;
  const worthRatePct = finished > 0 ? Math.round((worthCount / finished) * 100) : 0;

  return {
    logFiles: files,
    counts,
    worthRatePct,
    items,
  };
}

const VERDICT_LABEL = {
  worth_in_turn: '✅ 本轮即回本',
  worth_cross_turn: '🟡 跨轮才回本',
  not_worth: '❌ 真压反亏  ',
  in_progress: '⏳ 进行中    ',
};

function fmtK(v) {
  const sign = v > 0 ? '+' : '';
  return `${sign}${Math.round(v / 1000)}k`;
}

export function formatReviewReport(report) {
  const lines = [];
  lines.push('=== agy-smart-compact Observe 事后真实盈亏复盘 ===');
  if (report.items.length === 0) {
    lines.push('暂无 observe_only 触发记录。继续正常使用几轮高上下文对话后再运行本工具。');
    return lines.join('\n');
  }

  lines.push(
    `共复盘 ${report.counts.uniqueDecisions} 次独立建议触发（原始 ${report.counts.totalRaw} 条，已合并同轮连续 mid_task）：`
  );
  lines.push('');

  for (const it of report.items) {
    const label = VERDICT_LABEL[it.verdict] || it.verdict;
    const repeatTag = it.repeatedInTurn > 1 ? ` (同轮连续${it.repeatedInTurn}次)` : '';
    lines.push(
      `${it.time} | ${label} | ${it.trigger.padEnd(8)} | ${Math.round(it.n / 1000)}k/${Math.round(it.hostThreshold / 1000)}k (${it.ratioPct}%) | 预测k=${it.predictedK} → 实际本轮${it.actualTurnK}步/后续共${it.actualSessionK}步 | 本轮盈亏 ${fmtK(it.turnBenefit)} / 跨轮盈亏 ${fmtK(it.sessionBenefit)} (${it.sessionSavePct >= 0 ? '+' : ''}${it.sessionSavePct}%)${repeatTag}`
    );
    lines.push(`         ↳ [${it.cidHash}] 指令: "${it.promptPreview}"`);
  }

  lines.push('');
  lines.push('--- 汇总评估 ---');
  lines.push(
    `✅ 本轮即回本: ${report.counts.worth_in_turn}   🟡 跨轮才回本: ${report.counts.worth_cross_turn}   ❌ 真压反亏: ${report.counts.not_worth}   ⏳ 进行中: ${report.counts.in_progress}`
  );
  const finished = report.counts.worth_in_turn + report.counts.worth_cross_turn + report.counts.not_worth;
  if (finished > 0) {
    lines.push(`有效命中率（本轮或跨轮回本）: ${report.worthRatePct}% (${report.counts.worth_in_turn + report.counts.worth_cross_turn}/${finished})`);
    if (report.counts.not_worth / finished >= 0.3) {
      lines.push(
        '调参建议: 「真压反亏」偏多，通常发生在短追问或上下文刚过 50% 时；可考虑在 config.json 中将 ratios.pre 从 0.50 提高到 0.60（约 307k）。'
      );
    } else if (report.worthRatePct >= 70) {
      lines.push('调参建议: 触发时机整体准确且净省 token，可考虑在方便时切为 "mode": "auto" 进行实机验证。');
    } else {
      lines.push('调参建议: 样本还较少或跨轮回本占比偏高，建议再观察 1–2 个长任务周期后评估。');
    }
  }
  lines.push('(注: 盈亏单位为等效未缓存输入 token；正值=省钱，负值=反亏)');
  return lines.join('\n');
}

function main() {
  const args = process.argv.slice(2);
  let allLogs = false;
  let asJson = false;
  let logFile = null;
  let dataDir = resolveDataDir(process.env);
  let brainRoot = path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'antigravity', 'brain');

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--all') allLogs = true;
    else if (args[i] === '--json') asJson = true;
    else if (args[i] === '--file' && args[i + 1]) logFile = path.resolve(args[++i]);
    else if (args[i] === '--data-dir' && args[i + 1]) dataDir = path.resolve(args[++i]);
    else if (args[i] === '--brain-root' && args[i + 1]) brainRoot = path.resolve(args[++i]);
  }

  const report = reviewObserveLogs({ dataDir, brainRoot, logFile, allLogs });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReviewReport(report));
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  main();
}
