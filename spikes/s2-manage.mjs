import fs from 'node:fs';
import path from 'node:path';
import { hashCid } from './lib/transcript.mjs';

const PLUGIN_DIR = path.join(
  process.env.USERPROFILE || 'C:\\Users\\19839',
  '.gemini',
  'config',
  'plugins',
  'agy-spike-probe'
);
const STATE_FILE = path.resolve('spikes/output/batchb-s1.json');
const CONFIG_FILE = path.resolve('spikes/output/s2-probe-config.json');
const HOOK_SCRIPT = path.resolve('spikes/s2-probe-hook.mjs');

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

const { cmd, flags } = parseArgs(process.argv);
if (cmd === 'install') install();
else if (cmd === 'config') configure(flags);
else if (cmd === 'uninstall') uninstall();
else throw new Error(`Unknown command: ${cmd}`);
