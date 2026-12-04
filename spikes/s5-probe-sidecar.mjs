import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { hashCid } from './lib/transcript.mjs';

const MAIN_HASH = 'b0211720';
const OUT_DIR = path.resolve('c:\\Antigravity\\agy-smart-compact\\spikes\\output');
const ENV_OUT = path.join(OUT_DIR, 's5-sidecar-env.json');
const CMD_FILE = path.join(OUT_DIR, 's5-cmd.json');
const RES_FILE = path.join(OUT_DIR, 's5-sidecar-results.jsonl');
const STOP_FLAG = path.join(OUT_DIR, 's5-stop.flag');
const STATE_FILE = path.join(OUT_DIR, 'batchb-s1.json');

const SHARED_FALLBACK_DIR = path.join(
  process.env.USERPROFILE || 'C:\\Users\\19839',
  '.gemini',
  'antigravity',
  'plugin_data',
  'agy-spike-probe'
);

function findAgentApiInPath() {
  const pathVal = process.env.PATH || process.env.Path || '';
  for (const dir of pathVal.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of ['agentapi.bat', 'agentapi.exe', 'agentapi.cmd', 'agentapi']) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function testDirRw(dir) {
  if (!dir) return { ok: false, reason: 'empty_path' };
  try {
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'sidecar-rw-probe.txt');
    const content = `sidecar_pid=${process.pid}\n`;
    fs.writeFileSync(f, content, 'utf8');
    const readBack = fs.readFileSync(f, 'utf8');
    return { ok: readBack === content, dir };
  } catch (err) {
    return { ok: false, dir, error: err?.message || String(err) };
  }
}

function runAgentApi(args) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn('cmd.exe', ['/d', '/s', '/c', 'agentapi', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (err) => {
      resolve({ exitCode: -1, stdout, stderr: err.message, elapsedMs: Date.now() - t0 });
    });
    child.on('close', (code) => {
      resolve({
        exitCode: code,
        stdout: stdout.trim().slice(0, 400),
        stderr: stderr.trim().slice(0, 400),
        elapsedMs: Date.now() - t0,
      });
    });
  });
}

function isAllowedTestCid(cid) {
  if (!cid || hashCid(cid) === MAIN_HASH) return false;
  if (!fs.existsSync(STATE_FILE)) return false;
  const st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  return Array.isArray(st.testCids) && st.testCids.includes(cid);
}

function writeStartupInfo() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const envKeys = Object.keys(process.env)
    .filter((k) => /^(PLUGIN|ANTIGRAVITY|GEMINI|AGY|SIDECAR)/i.test(k))
    .sort();
  const info = {
    startedAtISO: new Date().toISOString(),
    pid: process.pid,
    cwd: process.cwd(),
    envKeys,
    paths: {
      PLUGIN_DATA: process.env.PLUGIN_DATA || null,
      PLUGIN_ROOT: process.env.PLUGIN_ROOT || null,
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || null,
      hasLsAddress: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
      hasCsrfToken: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN),
      agentapiInPath: findAgentApiInPath(),
    },
    rwChecks: {
      execDataDir: testDirRw(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR),
      pluginDataFallbackDir: testDirRw(SHARED_FALLBACK_DIR),
    },
  };
  fs.writeFileSync(ENV_OUT, JSON.stringify(info, null, 2) + '\n', 'utf8');
}

writeStartupInfo();

let busy = false;
const timer = setInterval(async () => {
  if (fs.existsSync(STOP_FLAG)) {
    clearInterval(timer);
    process.exit(0);
  }
  if (busy || !fs.existsSync(CMD_FILE)) return;
  busy = true;
  try {
    const raw = fs.readFileSync(CMD_FILE, 'utf8');
    fs.unlinkSync(CMD_FILE);
    const cmd = JSON.parse(raw);
    if (!isAllowedTestCid(cmd.cid)) {
      fs.appendFileSync(
        RES_FILE,
        JSON.stringify({
          id: cmd.id,
          tsISO: new Date().toISOString(),
          aborted: true,
          reason: 'SAFETY_ABORT_CID_NOT_WHITELISTED',
        }) + '\n'
      );
      return;
    }
    const args = [];
    if (cmd.subcommand === 'send-message') {
      args.push('send-message');
      if (cmd.asUser) args.push('--as-user');
      if (cmd.model) args.push(`--model=${cmd.model}`);
      if (cmd.title) args.push(`--title=${cmd.title}`);
      args.push(cmd.cid, cmd.content);
    } else if (cmd.subcommand === 'get-conversation-metadata') {
      args.push('get-conversation-metadata', cmd.cid);
    } else {
      throw new Error(`Unsupported subcommand: ${cmd.subcommand}`);
    }
    const res = await runAgentApi(args);
    fs.appendFileSync(
      RES_FILE,
      JSON.stringify({
        id: cmd.id,
        tsISO: new Date().toISOString(),
        targetHash: hashCid(cmd.cid),
        subcommand: cmd.subcommand,
        asUser: Boolean(cmd.asUser),
        ...res,
      }) + '\n'
    );
  } catch (err) {
    fs.appendFileSync(
      RES_FILE,
      JSON.stringify({
        tsISO: new Date().toISOString(),
        error: err?.message || String(err),
      }) + '\n'
    );
  } finally {
    busy = false;
  }
}, 500);
