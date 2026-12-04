import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readSteps, toRecord, hashCid } from './lib/transcript.mjs';

const STATE_FILE = path.resolve('spikes/output/batchb-s1.json');
const RESULTS_FILE = path.resolve('spikes/output/s11-results.jsonl');
const BRAIN_ROOT = path.join(
  process.env.USERPROFILE || 'C:\\Users\\19839',
  '.gemini',
  'antigravity',
  'brain'
);

const FILL_PROMPT =
  'Use read_file to read these files completely, then reply with only DONE: ' +
  'c:\\Antigravity\\agy-smart-compact\\docs\\DESIGN.md, ' +
  'c:\\Antigravity\\agy-smart-compact\\docs\\SPIKES.md, ' +
  'c:\\Antigravity\\agy-smart-compact\\docs\\ROADMAP.md, ' +
  'c:\\Antigravity\\agy-smart-compact\\docs\\DECISIONS.md';

function parseArgs(argv) {
  const flags = {
    pick: 'Gemini 4 Neon',
    modelPrefix: 'gemini-4-neon-',
    offsets: '180,255,330,420',
    'label-prefix': 'S11-T',
    nonce: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

let aborted = false;
function abortAll(reason) {
  aborted = true;
  console.error(`[ABORT] ${reason}`);
  process.exit(1);
}

// Priority mutex for all CDP UI operations (0 = fire /compact, 1 = setup)
const uiQueue = [];
let uiBusy = false;

function pumpUiQueue() {
  if (uiBusy || uiQueue.length === 0 || aborted) return;
  uiQueue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
  const next = uiQueue.shift();
  uiBusy = true;
  Promise.resolve()
    .then(next.fn)
    .then(
      (res) => {
        uiBusy = false;
        next.resolve(res);
        pumpUiQueue();
      },
      (err) => {
        uiBusy = false;
        next.reject(err);
        pumpUiQueue();
      }
    );
}

let uiSeq = 1;
function runUiExclusive(priority, fn) {
  return new Promise((resolve, reject) => {
    uiQueue.push({ priority, seq: uiSeq++, fn, resolve, reject });
    pumpUiQueue();
  });
}

function runSubprocess(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['spikes/s1-cdp.mjs', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      if (out.includes('SAFETY ABORT') || err.includes('SAFETY ABORT')) {
        abortAll(`SAFETY ABORT in ${args.join(' ')}: ${err || out}`);
        return;
      }
      if (code !== 0) {
        reject(new Error(`s1-cdp.mjs ${args[0]} exited ${code}: ${err.trim() || out.trim()}`));
        return;
      }
      resolve(out.trim());
    });
  });
}

function parseJsonStdout(raw) {
  const idx = raw.indexOf('{');
  if (idx === -1) throw new Error(`No JSON object in stdout: ${raw.slice(0, 200)}`);
  return JSON.parse(raw.slice(idx));
}

function getCidForTitle(title) {
  const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  const entry = state.sessions.find((s) => s.title === title);
  if (!entry) throw new Error(`Session ${title} not found in batchb-s1.json`);
  return entry.cid;
}

async function inspectTranscript(cid, sinceMs = 0) {
  const p = path.join(BRAIN_ROOT, cid, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(p)) throw new Error(`Transcript missing for ${hashCid(cid)}`);
  let firstPlanner = null;
  let lastPlanner = null;
  let lastCheckpointSince = null;
  for await (const raw of readSteps(p)) {
    const rec = toRecord(raw);
    if (rec.type === 'PLANNER_RESPONSE' && rec.status === 'DONE') {
      if (!firstPlanner) firstPlanner = rec;
      lastPlanner = rec;
    }
    if (rec.type === 'CHECKPOINT' && Number.isFinite(rec.t) && rec.t >= sinceMs) {
      lastCheckpointSince = rec;
    }
  }
  return { firstPlanner, lastPlanner, lastCheckpointSince };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runTimerAndVerify({
  label,
  cid,
  hash,
  offsetSec,
  lastStepAt,
  lastN,
  model,
  sharedPrefixTok,
  round,
}) {
  const fireAt = lastStepAt + offsetSec * 1000;
  const waitMs = Math.max(0, fireAt - Date.now());
  console.log(
    `[${label}] scheduled hash=${hash} lastN=${lastN} sharedPrefixTok=${sharedPrefixTok} model=${model} fireIn=${Math.round(waitMs / 1000)}s`
  );
  await sleep(waitMs);
  if (aborted) return null;

  const submitRes = await runUiExclusive(0, async () => {
    const raw = await runSubprocess([
      'submit',
      '--target',
      label,
      '--text',
      '/compact',
      '--via-navigate',
      '--return-to',
      'MAIN',
    ]);
    return parseJsonStdout(raw);
  });

  const submitMs = Date.parse(submitRes.submitAtISO);
  const actualIdleSec = Math.round(((submitMs - lastStepAt) / 1000) * 10) / 10;
  if (Math.abs(actualIdleSec - offsetSec) > 20) {
    console.warn(`[${label}] queue drift: planned=${offsetSec}s actual=${actualIdleSec}s`);
  }

  await runSubprocess(['wait-idle', '--cid', label, '--timeout', '180']);
  const { lastCheckpointSince } = await inspectTranscript(cid, submitMs - 5000);
  if (!lastCheckpointSince) {
    throw new Error(`[${label}] no SYSTEM|CHECKPOINT found after ${submitRes.submitAtISO}`);
  }

  const cpN = lastCheckpointSince.n;
  const crTok = lastCheckpointSince.crTok;
  const inTok = lastCheckpointSince.inTok;
  const outTok = lastCheckpointSince.outTok;
  const h_s = cpN > 0 && crTok !== null ? Math.round((crTok / cpN) * 10000) / 10000 : null;
  const ratio = lastN > 0 && cpN !== null ? Math.round((cpN / lastN) * 10000) / 10000 : null;
  const convHit =
    cpN > sharedPrefixTok && crTok !== null
      ? Math.round(((crTok - sharedPrefixTok) / (cpN - sharedPrefixTok)) * 10000) / 10000
      : null;

  const record = {
    round,
    label,
    hash,
    plannedOffsetSec: offsetSec,
    actualIdleSec,
    model,
    lastN,
    checkpointN: cpN,
    crTok,
    inTok,
    outTok,
    sharedPrefixTok,
    convHit,
    h_s,
    ratio,
    lastStepAtISO: new Date(lastStepAt).toISOString(),
    submitAtISO: submitRes.submitAtISO,
    method: submitRes.method,
  };
  fs.mkdirSync(path.dirname(RESULTS_FILE), { recursive: true });
  fs.appendFileSync(RESULTS_FILE, JSON.stringify(record) + '\n', 'utf8');
  console.log(`[${label}] DONE ${JSON.stringify(record)}`);
  return record;
}

async function setupSession(spec, flags) {
  const { label } = spec;
  console.log(`[${label}] creating...`);
  try {
    await runSubprocess(['create', '--title', label, '--model', 'gemini-4-neon-high']);
  } catch {
    await runSubprocess(['create', '--title', label]);
  }
  const cid = getCidForTitle(label);
  const hash = hashCid(cid);

  const pickRes = await runUiExclusive(1, async () => {
    const raw = await runSubprocess([
      'model-menu',
      '--target',
      label,
      '--pick',
      flags.pick,
      '--return-to',
      'MAIN',
    ]);
    return parseJsonStdout(raw);
  });
  if (!pickRes.picked) {
    throw new Error(`[${label}] failed to pick model matching "${flags.pick}"`);
  }

  const promptText = flags.nonce
    ? `[run-nonce: ${crypto.randomBytes(8).toString('hex')}] ${FILL_PROMPT}`
    : FILL_PROMPT;

  await runUiExclusive(1, async () => {
    const raw = await runSubprocess([
      'submit',
      '--target',
      label,
      '--text',
      promptText,
      '--via-navigate',
      '--return-to',
      'MAIN',
    ]);
    return parseJsonStdout(raw);
  });

  await runSubprocess(['wait-idle', '--cid', label, '--timeout', '600']);
  const { firstPlanner, lastPlanner } = await inspectTranscript(cid, 0);
  if (!firstPlanner || !lastPlanner) {
    throw new Error(`[${label}] missing PLANNER_RESPONSE after fill`);
  }
  if (!lastPlanner.model || !lastPlanner.model.startsWith(flags.modelPrefix)) {
    abortAll(
      `[${label}] model mismatch: expected prefix "${flags.modelPrefix}", got "${lastPlanner.model}"`
    );
  }
  if (!Number.isFinite(lastPlanner.n) || lastPlanner.n <= 40000) {
    throw new Error(`[${label}] fill N too small: ${lastPlanner.n}`);
  }

  const sharedPrefixTok = Number.isFinite(firstPlanner.crTok) ? firstPlanner.crTok : 0;
  if (flags.nonce && sharedPrefixTok > 30000) {
    abortAll(
      `[${label}] first PLANNER_RESPONSE crTok=${sharedPrefixTok} (>30000); nonce did not break prefix sharing`
    );
  }

  return {
    ...spec,
    cid,
    hash,
    lastStepAt: lastPlanner.t,
    lastN: lastPlanner.n,
    model: lastPlanner.model,
    sharedPrefixTok,
    round: flags.nonce ? 'round2-nonce' : 'round1',
  };
}

async function main() {
  const flags = parseArgs(process.argv);
  const offsets = String(flags.offsets)
    .split(',')
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (offsets.length === 0) throw new Error('No valid --offsets provided');

  const prefix = String(flags['label-prefix'] || 'S11-T');
  const specs = offsets.map((offsetSec) => ({
    label: `${prefix}${offsetSec}`,
    offsetSec,
  }));

  const timerPromises = [];
  for (const spec of specs) {
    if (aborted) break;
    const prepared = await setupSession(spec, flags);
    const p = runTimerAndVerify(prepared).catch((err) => {
      abortAll(err?.stack || err?.message || String(err));
    });
    timerPromises.push(p);
  }

  const results = await Promise.all(timerPromises);
  console.log('=== S11 SUMMARY ===');
  console.log(JSON.stringify(results.filter(Boolean), null, 2));
}

main().catch((err) => {
  abortAll(err?.stack || err?.message || String(err));
});
