import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashCid, quantiles, readSteps, toRecord } from './lib/transcript.mjs';

const TTL_BUCKETS = [
  { label: '0-60', min: 0, max: 60 },
  { label: '60-240', min: 60, max: 240 },
  { label: '240-270', min: 240, max: 270 },
  { label: '270-300', min: 270, max: 300 },
  { label: '300-330', min: 300, max: 330 },
  { label: '330-400', min: 330, max: 400 },
  { label: '400-900', min: 400, max: 900 },
  { label: '900-3600', min: 900, max: 3600 },
  { label: '>3600', min: 3600, max: Infinity },
];

const KEYWORD_NAMES = ['CONTEXT_SUMMARY', 'checkpoint', 'summar', 'compact'];

function parseArgs(argv) {
  const defaultRoot = path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'antigravity', 'brain');
  const opts = {
    root: defaultRoot,
    out: 'spikes/output/s7',
    results: 'spikes/results',
    now: Date.now(),
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' && argv[i + 1]) opts.root = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (a === '--results' && argv[i + 1]) opts.results = argv[++i];
    else if (a === '--now' && argv[i + 1]) opts.now = Number(argv[++i]);
  }
  return opts;
}

function getModelFamily(model) {
  const m = String(model || '').toLowerCase();
  if (m.includes('claude')) return 'claude';
  if (m.includes('gemini') || m.includes('neon') || m.includes('carbon') || m.includes('argon') || m.includes('hydrogen')) return 'gemini';
  if (m.includes('gpt') || /\bo[134]\b/.test(m)) return 'gpt';
  return 'other';
}

function getBucketLabel(gapSec) {
  for (const b of TTL_BUCKETS) {
    if (gapSec >= b.min && gapSec < b.max) return b.label;
  }
  return '>3600';
}

function isPlannerStep(rec) {
  return rec.type === 'PLANNER_RESPONSE' && rec.status === 'DONE' && rec.inTok !== null && rec.crTok !== null;
}

function defaultWindowThreshold(family) {
  if (family === 'claude') return 160000;
  if (family === 'gemini') return 409600;
  return null;
}

async function main() {
  const opts = parseArgs(process.argv);
  const entries = fs.readdirSync(opts.root, { withFileTypes: true }).filter((d) => d.isDirectory());

  const stats = {
    totalDirs: entries.length,
    transcriptFiles: 0,
    parseErrors: 0,
    totalSteps: 0,
    firstUserInputSource: {},
    explicitSessions: 0,
    nonExplicitSessions: 0,
    sourceTypeCounts: {},
    toolCounts: {},
    plannerNsByModel: {},
  };

  const dropEvents = [];
  const ttlRetainedByFamily = {
    claude: Object.fromEntries(TTL_BUCKETS.map((b) => [b.label, []])),
    gemini: Object.fromEntries(TTL_BUCKETS.map((b) => [b.label, []])),
    gpt: Object.fromEntries(TTL_BUCKETS.map((b) => [b.label, []])),
    other: Object.fromEntries(TTL_BUCKETS.map((b) => [b.label, []])),
  };

  const turnEndCandidates = [];
  const sessionLastStepAt = new Map();

  for (const dir of entries) {
    const txPath = path.join(opts.root, dir.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(txPath)) continue;
    stats.transcriptFiles++;

    const cidHash = hashCid(dir.name);
    const recs = [];
    for await (const raw of readSteps(txPath, stats)) {
      const rec = toRecord(raw, { inspectSysKeywords: true });
      recs.push(rec);
      stats.totalSteps++;
      const stKey = `${rec.source}|${rec.type}`;
      stats.sourceTypeCounts[stKey] = (stats.sourceTypeCounts[stKey] || 0) + 1;
      for (const tn of rec.toolNames) {
        stats.toolCounts[tn] = (stats.toolCounts[tn] || 0) + 1;
      }
    }
    if (recs.length === 0) continue;

    const firstUi = recs.find((r) => r.type === 'USER_INPUT');
    const firstSrc = firstUi ? firstUi.source || '(empty)' : '(none)';
    stats.firstUserInputSource[firstSrc] = (stats.firstUserInputSource[firstSrc] || 0) + 1;

    const hasExplicitUi = recs.some((r) => r.source === 'USER_EXPLICIT' && r.type === 'USER_INPUT');
    if (hasExplicitUi) stats.explicitSessions++;
    else stats.nonExplicitSessions++;

    let maxTs = NaN;
    for (const r of recs) {
      if (Number.isFinite(r.t) && (!Number.isFinite(maxTs) || r.t > maxTs)) maxTs = r.t;
    }
    sessionLastStepAt.set(cidHash, maxTs);

    const plannerIdx = [];
    for (let idx = 0; idx < recs.length; idx++) {
      const r = recs[idx];
      if (isPlannerStep(r)) {
        plannerIdx.push(idx);
        if (r.model) {
          if (!stats.plannerNsByModel[r.model]) stats.plannerNsByModel[r.model] = [];
          stats.plannerNsByModel[r.model].push(r.n);
        }
      }
    }

    for (let p = 1; p < plannerIdx.length; p++) {
      const prevIdx = plannerIdx[p - 1];
      const curIdx = plannerIdx[p];
      const prev = recs[prevIdx];
      const cur = recs[curIdx];
      if (!prev.model || !cur.model || prev.model !== cur.model) continue;

      const gapSec = Number.isFinite(prev.t) && Number.isFinite(cur.t) ? (cur.t - prev.t) / 1000 : NaN;
      const isDrop = prev.n >= 20000 && cur.n < 0.6 * prev.n;

      if (isDrop) {
        const between = recs.slice(prevIdx + 1, curIdx);
        const manual = between.some((r) => r.type === 'USER_INPUT' && r.userInputIsCompact);
        const userInputBetween = between.some((r) => r.source === 'USER_EXPLICIT' && r.type === 'USER_INPUT');
        const typesBetween = between.map((r) => `${r.source}|${r.type}`);
        const sysKeywordHits = {};
        for (const kw of KEYWORD_NAMES) {
          sysKeywordHits[kw] = between.some((r) => r.sysKeywordHits && r.sysKeywordHits[kw]);
        }
        dropEvents.push({
          cidHash,
          model: cur.model,
          nPre: prev.n,
          nPost: cur.n,
          ratio: Number((cur.n / prev.n).toFixed(4)),
          gapSec: Number.isFinite(gapSec) ? Number(gapSec.toFixed(1)) : null,
          manual,
          userInputBetween,
          typesBetween,
          sysKeywordHits,
          crPostRatio: cur.n > 0 ? Number((cur.crTok / cur.n).toFixed(4)) : 0,
        });
      } else if (prev.n >= 10000 && Number.isFinite(gapSec) && gapSec >= 0) {
        const fam = getModelFamily(cur.model);
        const retained = Math.min(1, cur.crTok / prev.n);
        ttlRetainedByFamily[fam][getBucketLabel(gapSec)].push(retained);
      }
    }

    if (hasExplicitUi) {
      let lastPlannerBefore = null;
      const explicitTurnEnds = [];
      for (let idx = 0; idx < recs.length; idx++) {
        const r = recs[idx];
        if (r.source === 'USER_EXPLICIT' && r.type === 'USER_INPUT') {
          if (lastPlannerBefore) {
            explicitTurnEnds.push({ end: lastPlannerBefore, nextUiTs: r.t });
            lastPlannerBefore = null;
          }
        } else if (isPlannerStep(r)) {
          lastPlannerBefore = r;
        }
      }
      if (lastPlannerBefore) {
        explicitTurnEnds.push({ end: lastPlannerBefore, nextUiTs: Infinity });
      }
      for (const te of explicitTurnEnds) {
        turnEndCandidates.push({
          cidHash,
          model: te.end.model,
          n: te.end.n,
          endTs: te.end.t,
          nextUiTs: te.nextUiTs,
          sessionLastTs: maxTs,
        });
      }
    }
  }

  // Per-model auto-drop aggregation
  const autoEvents = dropEvents.filter((e) => !e.manual);
  const autoByModel = {};
  for (const e of autoEvents) {
    if (!autoByModel[e.model]) autoByModel[e.model] = [];
    autoByModel[e.model].push(e);
  }

  const allModels = new Set([...Object.keys(stats.plannerNsByModel), ...Object.keys(autoByModel)]);
  const modelSummary = {};
  for (const m of [...allModels].sort()) {
    const evs = autoByModel[m] || [];
    const nPres = evs.map((e) => e.nPre);
    const ratios = evs.map((e) => e.ratio);
    const allNs = stats.plannerNsByModel[m] || [];
    const [p25, med, p75] = quantiles(nPres, [0.25, 0.5, 0.75]);
    const [ratioMed] = quantiles(ratios, [0.5]);
    const [nP99] = quantiles(allNs, [0.99]);
    const nMax = allNs.length ? Math.max(...allNs) : null;
    const preMax = nPres.length ? Math.max(...nPres) : null;
    const uiBetweenRatio = evs.length ? Number((evs.filter((e) => e.userInputBetween).length / evs.length).toFixed(4)) : null;

    modelSummary[m] = {
      family: getModelFamily(m),
      plannerSteps: allNs.length,
      plannerNP99: nP99 !== null ? Math.round(nP99) : null,
      plannerNMax: nMax,
      autoDropCount: evs.length,
      nPreP25: p25 !== null ? Math.round(p25) : null,
      nPreMedian: med !== null ? Math.round(med) : null,
      nPreP75: p75 !== null ? Math.round(p75) : null,
      nPreMax: preMax,
      postRatioMedian: ratioMed !== null ? Number(ratioMed.toFixed(4)) : null,
      userInputBetweenRatio: uiBetweenRatio,
    };
  }

  // TTL analysis
  const ttlSummary = {};
  for (const fam of Object.keys(ttlRetainedByFamily)) {
    const buckets = {};
    let ttlEstimateSec = null;
    for (const b of TTL_BUCKETS) {
      const vals = ttlRetainedByFamily[fam][b.label];
      const [med] = quantiles(vals, [0.5]);
      buckets[b.label] = {
        samples: vals.length,
        retainedMedian: med !== null ? Number(med.toFixed(4)) : null,
      };
      if (ttlEstimateSec === null && b.min >= 240 && med !== null && med < 0.5) {
        ttlEstimateSec = b.min;
      }
    }
    ttlSummary[fam] = {
      ttlEstimateSec,
      buckets,
    };
  }

  // p_c calculation
  function evalPc(filterHighContext) {
    let continued = 0;
    let notContinued = 0;
    let earlyReturn = 0;
    let censored = 0;
    let skippedModel = 0;
    let belowThreshold = 0;
    const continuedGapsMin = [];

    for (const te of turnEndCandidates) {
      if (!Number.isFinite(te.endTs)) continue;
      const fam = getModelFamily(te.model);
      const ms = modelSummary[te.model];
      const h = ms && ms.autoDropCount >= 3 && ms.nPreMedian ? ms.nPreMedian : defaultWindowThreshold(fam);
      if (filterHighContext) {
        if (!h) {
          skippedModel++;
          continue;
        }
        if (te.n < 0.5 * h) {
          belowThreshold++;
          continue;
        }
      }
      const ttl = (ttlSummary[fam] && ttlSummary[fam].ttlEstimateSec) || 300;
      const gapSec = Number.isFinite(te.nextUiTs) ? (te.nextUiTs - te.endTs) / 1000 : Infinity;

      if (gapSec < ttl - 45) {
        earlyReturn++;
      } else if (Number.isFinite(gapSec)) {
        continued++;
        continuedGapsMin.push(gapSec / 60);
      } else if (Number.isFinite(te.sessionLastTs) && te.sessionLastTs < opts.now - 24 * 3600 * 1000) {
        notContinued++;
      } else {
        censored++;
      }
    }

    const denom = continued + notContinued;
    const [gapMedMin] = quantiles(continuedGapsMin, [0.5]);
    return {
      continued,
      notContinued,
      earlyReturn,
      censored,
      skippedModel,
      belowThreshold,
      samples: denom,
      continueAfterTtlProb: denom > 0 ? Number((continued / denom).toFixed(4)) : null,
      continuedGapMedianMin: gapMedMin !== null ? Number(gapMedMin.toFixed(2)) : null,
    };
  }

  const pcHighCtx = evalPc(true);
  const pcAllTurns = evalPc(false);

  // S4/S10 offline evidence
  const patternCounts = {};
  const keywordCounts = Object.fromEntries(KEYWORD_NAMES.map((k) => [k, 0]));
  const crPostRatios = [];
  for (const e of autoEvents) {
    const pat = e.typesBetween.length ? e.typesBetween.join(' -> ') : '(direct)';
    patternCounts[pat] = (patternCounts[pat] || 0) + 1;
    for (const kw of KEYWORD_NAMES) {
      if (e.sysKeywordHits[kw]) keywordCounts[kw]++;
    }
    crPostRatios.push(e.crPostRatio);
  }
  const [crPostRatioMed] = quantiles(crPostRatios, [0.5]);
  const uiBetweenAll = autoEvents.length
    ? Number((autoEvents.filter((e) => e.userInputBetween).length / autoEvents.length).toFixed(4))
    : null;

  // Drafts
  const learnedModelsDraft = {};
  for (const [m, ms] of Object.entries(modelSummary)) {
    if (ms.autoDropCount >= 1 && ms.nPreMedian) {
      const ttl = ttlSummary[ms.family]?.ttlEstimateSec ?? 300;
      learnedModelsDraft[m] = {
        hostThreshold: ms.nPreMedian,
        samples: ms.autoDropCount,
        ttlSec: ttl,
        postCompactRatio: ms.postRatioMedian,
        hs: null,
      };
    }
  }

  const behaviorDraft = {
    continueAfterTtlProb: pcHighCtx.continueAfterTtlProb,
    samples: pcHighCtx.samples,
    updatedAt: opts.now,
  };

  const summary = {
    scannedAt: opts.now,
    stats: {
      totalDirs: stats.totalDirs,
      transcriptFiles: stats.transcriptFiles,
      parseErrors: stats.parseErrors,
      totalSteps: stats.totalSteps,
      explicitSessions: stats.explicitSessions,
      nonExplicitSessions: stats.nonExplicitSessions,
      firstUserInputSource: stats.firstUserInputSource,
      sourceTypeCounts: stats.sourceTypeCounts,
      toolCounts: stats.toolCounts,
    },
    dropCounts: {
      total: dropEvents.length,
      manual: dropEvents.filter((e) => e.manual).length,
      auto: autoEvents.length,
    },
    modelSummary,
    ttlSummary,
    pcHighContext: pcHighCtx,
    pcAllTurns,
    s4s10OfflineEvidence: {
      autoDropCount: autoEvents.length,
      userInputBetweenRatio: uiBetweenAll,
      crPostRatioMedian: crPostRatioMed !== null ? Number(crPostRatioMed.toFixed(4)) : null,
      sysMessageKeywordHits: keywordCounts,
      typesBetweenPatterns: Object.entries(patternCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20),
    },
  };

  fs.mkdirSync(opts.out, { recursive: true });
  fs.mkdirSync(opts.results, { recursive: true });
  fs.writeFileSync(path.join(opts.out, 'events.json'), JSON.stringify(dropEvents, null, 2));
  fs.writeFileSync(path.join(opts.out, 'summary.json'), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(opts.results, 'learned-models.draft.json'), JSON.stringify(learnedModelsDraft, null, 2));
  fs.writeFileSync(path.join(opts.results, 'behavior.draft.json'), JSON.stringify(behaviorDraft, null, 2));

  // Build Markdown report (numbers & model names only)
  const md = [];
  md.push('# S7 历史 Transcript 离线扫描汇总');
  md.push('');
  md.push(`- 扫描目录数：${stats.totalDirs}（含 transcript 文件：${stats.transcriptFiles}，总步骤：${stats.totalSteps}，JSON 解析跳过行数：${stats.parseErrors}）`);
  md.push(`- 会话分类：顶层显式会话 ${stats.explicitSessions}，疑似子代理/非显式会话 ${stats.nonExplicitSessions}`);
  md.push(`- 骤降事件：总计 ${dropEvents.length}（手动 \`/compact\` ${dropEvents.filter((e) => e.manual).length}，自动/未标记 ${autoEvents.length}）`);
  md.push('');
  md.push('## 1. 按模型宿主阈值与体量统计（仅自动骤降）');
  md.push('');
  md.push('| 模型 | 族 | 规划步数 | N P99 | N Max | 自动骤降数 | nPre P25 | nPre 中位数 (H) | nPre P75 | nPre Max | 压缩比中位数 | 期间含用户输入比例 |');
  md.push('| :--- | :- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const [m, ms] of Object.entries(modelSummary)) {
    md.push(
      `| \`${m}\` | ${ms.family} | ${ms.plannerSteps} | ${ms.plannerNP99 ?? '-'} | ${ms.plannerNMax ?? '-'} | ${ms.autoDropCount} | ${ms.nPreP25 ?? '-'} | ${ms.nPreMedian ?? '-'} | ${ms.nPreP75 ?? '-'} | ${ms.nPreMax ?? '-'} | ${ms.postRatioMedian ?? '-'} | ${ms.userInputBetweenRatio ?? '-'} |`
    );
  }
  md.push('');
  md.push('## 2. 按模型族 TTL 缓存留存率分桶');
  md.push('');
  for (const [fam, ts] of Object.entries(ttlSummary)) {
    const totalSamples = Object.values(ts.buckets).reduce((acc, b) => acc + b.samples, 0);
    if (totalSamples === 0) continue;
    md.push(`### ${fam}（估计 TTL：${ts.ttlEstimateSec ?? '未观测到 <0.5 跌落'} 秒）`);
    md.push('');
    md.push('| 间隔桶 (秒) | 样本数 | retained 中位数 |');
    md.push('| :--- | ---: | ---: |');
    for (const [label, b] of Object.entries(ts.buckets)) {
      md.push(`| ${label} | ${b.samples} | ${b.retainedMedian ?? '-'} |`);
    }
    md.push('');
  }
  md.push('## 3. TTL 后继续概率 $p_c$ 统计');
  md.push('');
  md.push('| 统计口径 | continued | notContinued | earlyReturn (<TTL-45s) | censored | 有效样本 | $p_c$ | continued 间隔中位数 (分) |');
  md.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  md.push(
    `| 高上下文 ($N \\ge 0.5H$) | ${pcHighCtx.continued} | ${pcHighCtx.notContinued} | ${pcHighCtx.earlyReturn} | ${pcHighCtx.censored} | ${pcHighCtx.samples} | ${pcHighCtx.continueAfterTtlProb ?? '-'} | ${pcHighCtx.continuedGapMedianMin ?? '-'} |`
  );
  md.push(
    `| 全回合（无 $N$ 门槛） | ${pcAllTurns.continued} | ${pcAllTurns.notContinued} | ${pcAllTurns.earlyReturn} | ${pcAllTurns.censored} | ${pcAllTurns.samples} | ${pcAllTurns.continueAfterTtlProb ?? '-'} | ${pcAllTurns.continuedGapMedianMin ?? '-'} |`
  );
  md.push('');
  md.push('## 4. S4 / S10 离线证据（自动骤降事件）');
  md.push('');
  md.push(`- 期间存在 \`USER_EXPLICIT\` 输入比例：${uiBetweenAll ?? '-'}`);
  md.push(`- 骤降后首步 \`cr_cur / N_cur\` 中位数：${crPostRatioMed ?? '-'}`);
  md.push(`- \`SYSTEM_MESSAGE\` 关键词命中次数：${Object.entries(keywordCounts).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  md.push('');
  md.push('| 骤降间步骤模式 (`source\\|type`) | 次数 |');
  md.push('| :--- | ---: |');
  for (const [pat, cnt] of summary.s4s10OfflineEvidence.typesBetweenPatterns) {
    md.push(`| \`${pat}\` | ${cnt} |`);
  }
  md.push('');
  md.push('## 5. 全历史 `source|type` 组合分布');
  md.push('');
  md.push('| `source\\|type` | 计数 |');
  md.push('| :--- | ---: |');
  for (const [st, cnt] of Object.entries(stats.sourceTypeCounts).sort((a, b) => b[1] - a[1])) {
    md.push(`| \`${st}\` | ${cnt} |`);
  }
  md.push('');
  md.push('## 6. 全历史工具调用频次（S9 辅助）');
  md.push('');
  md.push('| 工具名 | 次数 |');
  md.push('| :--- | ---: |');
  for (const [tn, cnt] of Object.entries(stats.toolCounts).sort((a, b) => b[1] - a[1])) {
    md.push(`| \`${tn}\` | ${cnt} |`);
  }
  md.push('');
  md.push('## 7. 首条 `USER_INPUT` 来源分布');
  md.push('');
  for (const [src, cnt] of Object.entries(stats.firstUserInputSource).sort((a, b) => b[1] - a[1])) {
    md.push(`- \`${src}\`: ${cnt}`);
  }

  fs.writeFileSync(path.join(opts.results, 's7-summary.md'), md.join('\n') + '\n');
  console.log(
    JSON.stringify({
      dirs: stats.totalDirs,
      files: stats.transcriptFiles,
      parseErrors: stats.parseErrors,
      autoDrops: autoEvents.length,
      manualDrops: dropEvents.filter((e) => e.manual).length,
      pcHighCtx: pcHighCtx.continueAfterTtlProb,
      pcSamples: pcHighCtx.samples,
    })
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
