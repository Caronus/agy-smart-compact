import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hashCid } from './lib/transcript.mjs';

const USER_HOME = process.env.USERPROFILE || 'C:\\Users\\19839';
const PLUGIN_DIR = path.join(USER_HOME, '.gemini', 'config', 'plugins', 'agy-spike-probe');
const GLOBAL_CONFIG = path.join(USER_HOME, '.gemini', 'config', 'config.json');
const CONFIG_BACKUP = path.resolve('spikes/output/config.json.bak');
const STATE_FILE = path.resolve('spikes/output/batchb-s1.json');
const CONFIG_FILE = path.resolve('spikes/output/s2-probe-config.json');
const HOOK_SCRIPT = path.resolve('spikes/s2-probe-hook.mjs');
const SIDECAR_SCRIPT = path.resolve('spikes/s5-probe-sidecar.mjs');
const SIDECAR_DATA_DIR = path.join(
  USER_HOME,
  '.gemini',
  'antigravity',
  'sidecar_data',
  'agy-spike-probe'
);
const PLUGIN_DATA_DIR = path.join(
  USER_HOME,
  '.gemini',
  'antigravity',
  'plugin_data',
  'agy-spike-probe'
);
const STOP_FLAG = path.resolve('spikes/output/s5-stop.flag');

function parseArgs(argv) {
  const cmd = argv[2];
  const flags = {};
  for (let i = 3; i < argv.length; i++) {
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
  return { cmd, flags };
}

function loadSessions() {
  if (!fs.existsSync(STATE_FILE)) return { testCids: [], sessions: [] };
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

function install() {
  fs.mkdirSync(PLUGIN_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(PLUGIN_DIR, 'plugin.json'),
    JSON.stringify({ name: 'agy-spike-probe' }, null, 2) + '\n',
    'utf8'
  );
  const hooksJson = {
    'agy-spike-probe': {
      PreInvocation: [
        {
          type: 'command',
          command: `node "${HOOK_SCRIPT}" PreInvocation`,
          timeout: 8,
        },
      ],
      Stop: [
        {
          type: 'command',
          command: `node "${HOOK_SCRIPT}" Stop`,
          timeout: 8,
        },
      ],
    },
  };
  fs.writeFileSync(
    path.join(PLUGIN_DIR, 'hooks.json'),
    JSON.stringify(hooksJson, null, 2) + '\n',
    'utf8'
  );
  if (!fs.existsSync(CONFIG_FILE)) {
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    fs.writeFileSync(
      CONFIG_FILE,
      JSON.stringify({ whitelistCids: [], mode: 'observe' }, null, 2) + '\n',
      'utf8'
    );
  }
  console.log(JSON.stringify({ installed: true, pluginDir: PLUGIN_DIR }));
}

function configure(flags) {
  const state = loadSessions();
  const titles = String(flags.titles || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const mainCid = process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  const cids = [];
  for (const t of titles) {
    const s = state.sessions.find((x) => x.title === t || x.hash === t);
    if (!s) throw new Error(`Session not found: ${t}`);
    if (s.cid === mainCid) throw new Error('SAFETY ABORT: refusing to whitelist MAIN');
    cids.push(s.cid);
  }
  const mode = String(flags.mode || 'observe');
  const cfg = { whitelistCids: cids, mode };
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  console.log(
    JSON.stringify({
      configured: true,
      mode,
      whitelistHashes: cids.map((c) => hashCid(c)),
    })
  );
}

function uninstall() {
  if (fs.existsSync(PLUGIN_DIR)) {
    fs.rmSync(PLUGIN_DIR, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ uninstalled: true, exists: fs.existsSync(PLUGIN_DIR) }));
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function installS5() {
  if (fs.existsSync(STOP_FLAG)) fs.unlinkSync(STOP_FLAG);
  install();
  const sidecarDir = path.join(PLUGIN_DIR, 'sidecars', 'probe');
  fs.mkdirSync(sidecarDir, { recursive: true });
  const sidecarJson = {
    command: 'node',
    args: [SIDECAR_SCRIPT],
    restart_policy: 'on-failure',
    display_name: 'agy-spike-probe S5',
    description: 'Temporary Phase 0 S5 probe sidecar',
  };
  fs.writeFileSync(
    path.join(sidecarDir, 'sidecar.json'),
    JSON.stringify(sidecarJson, null, 2) + '\n',
    'utf8'
  );

  // Backup config.json once (never overwrite existing backup if present)
  fs.mkdirSync(path.dirname(CONFIG_BACKUP), { recursive: true });
  if (!fs.existsSync(CONFIG_BACKUP)) {
    fs.copyFileSync(GLOBAL_CONFIG, CONFIG_BACKUP);
  }
  const origHash = sha256File(CONFIG_BACKUP);
  const cfg = JSON.parse(fs.readFileSync(GLOBAL_CONFIG, 'utf8'));
  cfg.plugins = cfg.plugins || {};
  cfg.plugins['agy-spike-probe'] = { enabled: true };
  cfg.sidecars = cfg.sidecars || {};
  cfg.sidecars['agy-spike-probe/probe'] = { enabled: true };
  fs.writeFileSync(GLOBAL_CONFIG, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  console.log(
    JSON.stringify({
      installedS5: true,
      backupHash: origHash.slice(0, 12),
      sidecarKey: 'agy-spike-probe/probe',
    })
  );
}

function restoreS5() {
  fs.mkdirSync(path.dirname(STOP_FLAG), { recursive: true });
  fs.writeFileSync(STOP_FLAG, 'stop\n', 'utf8');
  let restoredExact = false;
  if (fs.existsSync(CONFIG_BACKUP)) {
    fs.copyFileSync(CONFIG_BACKUP, GLOBAL_CONFIG);
    restoredExact = sha256File(GLOBAL_CONFIG) === sha256File(CONFIG_BACKUP);
  }
  uninstall();
  if (fs.existsSync(SIDECAR_DATA_DIR)) {
    fs.rmSync(SIDECAR_DATA_DIR, { recursive: true, force: true });
  }
  if (fs.existsSync(PLUGIN_DATA_DIR)) {
    fs.rmSync(PLUGIN_DATA_DIR, { recursive: true, force: true });
  }
  console.log(
    JSON.stringify({
      restoredS5: true,
      restoredExact,
      pluginExists: fs.existsSync(PLUGIN_DIR),
    })
  );
}

function sendS5Cmd(flags) {
  const state = loadSessions();
  const entry = state.sessions.find((x) => x.title === flags.target || x.hash === flags.target);
  if (!entry) throw new Error(`Target not found: ${flags.target}`);
  if (entry.cid === process.env.ANTIGRAVITY_CONVERSATION_ID) {
    throw new Error('SAFETY ABORT: cannot target MAIN');
  }
  const cmdFile = path.resolve('spikes/output/s5-cmd.json');
  const payload = {
    id: flags.id || `cmd-${Date.now()}`,
    cid: entry.cid,
    subcommand: flags.subcommand || 'send-message',
    asUser: Boolean(flags['as-user']),
    model: typeof flags.model === 'string' ? flags.model : undefined,
    content: flags.content || 'Reply only: S5_OK',
  };
  fs.writeFileSync(cmdFile, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ queuedCmd: payload.id, targetHash: entry.hash, asUser: payload.asUser }));
}

const { cmd, flags } = parseArgs(process.argv);
if (cmd === 'install') install();
else if (cmd === 'config') configure(flags);
else if (cmd === 'uninstall') uninstall();
else if (cmd === 'install-s5') installS5();
else if (cmd === 'restore-s5') restoreS5();
else if (cmd === 's5-cmd') sendS5Cmd(flags);
else throw new Error(`Unknown command: ${cmd}`);
