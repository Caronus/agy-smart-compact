import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { quantiles } from './lib/transcript.mjs';

function parseArgs(argv) {
  const opts = {
    transcript: '',
    runs: 100,
    label: 'sandbox',
    out: 'spikes/results/s8-latency-sandbox.md',
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--transcript' && argv[i + 1]) opts.transcript = argv[++i];
    else if (a === '--runs' && argv[i + 1]) opts.runs = Number(argv[++i]);
    else if (a === '--label' && argv[i + 1]) opts.label = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
  }
  return opts;
}

function summarize(arr) {
  const [p50, p95, p99] = quantiles(arr, [0.5, 0.95, 0.99]);
  return {
    min: Number(Math.min(...arr).toFixed(2)),
    p50: Number(p50.toFixed(2)),
    p95: Number(p95.toFixed(2)),
    p99: Number(p99.toFixed(2)),
    max: Number(Math.max(...arr).toFixed(2)),
  };
}

function bench(cmd, args, input, runs, stateCid = null) {
  const timesMs = [];
  const workMsList = [];
  const statePath = stateCid ? path.resolve('spikes/output/s8-state', `${stateCid}.json`) : null;

  for (let i = 0; i < runs; i++) {
    const t0 = process.hrtime.bigint();
    const res = spawnSync(cmd, args, { input, encoding: 'utf8' });
    const t1 = process.hrtime.bigint();
    if (res.status !== 0) {
      throw new Error(`Command failed (${res.status}): ${res.stderr}`);
    }
    timesMs.push(Number(t1 - t0) / 1e6);
    if (statePath && fs.existsSync(statePath)) {
      try {
        const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        if (typeof st.workMs === 'number' && Number.isFinite(st.workMs)) {
          workMsList.push(st.workMs);
        }
      } catch {}
    }
  }

  return {
    runs,
    e2e: summarize(timesMs),
    work: workMsList.length > 0 ? summarize(workMsList) : null,
  };
}

function main() {
  const opts = parseArgs(process.argv);
  if (!opts.transcript) {
    throw new Error('--transcript <path> is required');
  }
  const origStat = fs.statSync(opts.transcript);
  const origData = fs.readFileSync(opts.transcript, 'utf8');

  fs.mkdirSync('spikes/output', { recursive: true });
  const localReal = path.resolve('spikes/output/s8-real.jsonl');
  fs.writeFileSync(localReal, origData);

  const syntheticPath = path.resolve('spikes/output/s8-synthetic.jsonl');
  const minBytes = 2 * 1024 * 1024;
  let synthetic = origData;
  while (Buffer.byteLength(synthetic, 'utf8') < minBytes) {
    synthetic += (synthetic.endsWith('\n') ? '' : '\n') + origData;
  }
  fs.writeFileSync(syntheticPath, synthetic);
  const synStat = fs.statSync(syntheticPath);

  const realCid = `bench-real-${opts.label}`;
  const directCid = `bench-direct-${opts.label}`;
  const synCid = `bench-syn-${opts.label}`;

  const payloadReal = JSON.stringify({
    conversationId: realCid,
    transcriptPath: localReal,
    hookEventName: 'PreInvocation',
  });
  const payloadDirect = JSON.stringify({
    conversationId: directCid,
    transcriptPath: localReal,
    hookEventName: 'PreInvocation',
  });
  const payloadSyn = JSON.stringify({
    conversationId: synCid,
    transcriptPath: syntheticPath,
    hookEventName: 'PreInvocation',
  });

  // Warm up filesystem cache once
  spawnSync('node', ['spikes/s8-fake-hook.mjs'], { input: payloadReal, encoding: 'utf8' });

  const baseline = bench('cmd', ['/c', 'node', '-e', "process.stdout.write('{}')"], '', opts.runs);
  const directReal = bench(process.execPath, ['spikes/s8-fake-hook.mjs'], payloadDirect, opts.runs, directCid);
  const cmdReal = bench('cmd', ['/c', 'node', 'spikes/s8-fake-hook.mjs'], payloadReal, opts.runs, realCid);
  const cmdSyn = bench('cmd', ['/c', 'node', 'spikes/s8-fake-hook.mjs'], payloadSyn, opts.runs, synCid);

  const row = (name, r) =>
    `| ${name} | ${r.runs} | ${r.e2e.min} | ${r.e2e.p50} | ${r.e2e.p95} | ${r.e2e.p99} | ${r.e2e.max} | ${r.work ? r.work.p50 : '-'} | ${r.work ? r.work.p95 : '-'} |`;

  const lines = [
    `# S8 Windows Hook 延迟基准测试（${opts.label}）`,
    '',
    `> 运行环境：Windows + Node ${process.version}，标签 \`${opts.label}\`。每组连续冷启动 ${opts.runs} 次。`,
    '',
    `- 真实 transcript 样本大小：${(origStat.size / 1024).toFixed(1)} KB`,
    `- 合成 ≥2MB transcript 大小：${(synStat.size / (1024 * 1024)).toFixed(2)} MB（Hook 尾部有界读取上限 256 KB）`,
    '',
    '| 测试组 | 次数 | Min (ms) | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | 内部耗时 P50 (ms) | 内部耗时 P95 (ms) |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    row('空 Node 进程基线 (`cmd /c node -e`)', baseline),
    row(`直接 \`node\` 模拟 Hook（真实样本 ${(origStat.size / 1024).toFixed(0)}KB）`, directReal),
    row(`\`cmd /c node\` 模拟 Hook（真实样本 ${(origStat.size / 1024).toFixed(0)}KB）`, cmdReal),
    row(`\`cmd /c node\` 模拟 Hook（合成 ${(synStat.size / (1024 * 1024)).toFixed(2)}MB）`, cmdSyn),
    '',
  ];

  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  fs.writeFileSync(opts.out, lines.join('\n'));
  console.log(JSON.stringify({ label: opts.label, baseline, directReal, cmdReal, cmdSyn }));
}

main();
