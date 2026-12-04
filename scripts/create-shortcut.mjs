import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverCdpPort } from '../core/cdp-client.mjs';

const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir();
const DESKTOP_LNK = path.join(HOME, 'Desktop', 'Antigravity (Smart Compact).lnk');
const START_MENU_LNK = path.join(
  process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'),
  'Microsoft',
  'Windows',
  'Start Menu',
  'Programs',
  'Antigravity (Smart Compact).lnk'
);

const DEFAULT_EXE = path.join(
  process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'),
  'Programs',
  'antigravity',
  'Antigravity.exe'
);
const SHORTCUT_ARGS = '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1';

const args = new Set(process.argv.slice(2));

if (args.has('--remove')) {
  const removed = [];
  for (const p of [DESKTOP_LNK, START_MENU_LNK]) {
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
      removed.push(p);
    }
  }
  console.log(JSON.stringify({ removed }));
  process.exit(0);
}

// D3 revised: check DevToolsActivePort first; only create fallback shortcut if missing or --force
if (!args.has('--force')) {
  try {
    const port = discoverCdpPort();
    console.log(
      JSON.stringify({
        shortcutNeeded: false,
        reason: 'DevToolsActivePort already active (D3)',
        port,
      })
    );
    process.exit(0);
  } catch {
    // Port file absent -> proceed to fallback shortcut creation
  }
}

if (process.platform !== 'win32') {
  console.error('create-shortcut.mjs is only supported on Windows.');
  process.exit(1);
}

if (!fs.existsSync(DEFAULT_EXE)) {
  console.error(`Antigravity.exe not found at ${DEFAULT_EXE}`);
  process.exit(1);
}

const psScript = [
  '$ws = New-Object -ComObject WScript.Shell',
  ...[DESKTOP_LNK, START_MENU_LNK].map((lnk) =>
    [
      `$s = $ws.CreateShortcut('${lnk.replace(/'/g, "''")}')`,
      `$s.TargetPath = '${DEFAULT_EXE.replace(/'/g, "''")}'`,
      `$s.Arguments = '${SHORTCUT_ARGS}'`,
      '$s.Save()',
    ].join('; ')
  ),
].join('; ');

execFileSync('powershell.exe', ['-NoProfile', '-Command', psScript], { stdio: 'inherit' });
console.log(
  JSON.stringify({
    created: [DESKTOP_LNK, START_MENU_LNK],
    target: DEFAULT_EXE,
    arguments: SHORTCUT_ARGS,
  })
);
