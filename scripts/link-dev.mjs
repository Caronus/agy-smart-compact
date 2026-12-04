import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir();
const TARGET = path.join(HOME, '.gemini', 'config', 'plugins', 'agy-smart-compact');

const args = new Set(process.argv.slice(2));

if (args.has('--remove') || args.has('--unlink')) {
  if (fs.existsSync(TARGET)) {
    fs.rmSync(TARGET, { recursive: true, force: true });
    console.log(JSON.stringify({ removed: true, target: TARGET }));
  } else {
    console.log(JSON.stringify({ removed: false, reason: 'not_found', target: TARGET }));
  }
  process.exit(0);
}

if (fs.existsSync(TARGET)) {
  const st = fs.lstatSync(TARGET);
  if (st.isSymbolicLink()) {
    const real = fs.realpathSync(TARGET);
    if (path.resolve(real).toLowerCase() === REPO_ROOT.toLowerCase()) {
      console.log(JSON.stringify({ linked: true, alreadyLinked: true, target: TARGET, source: REPO_ROOT }));
      process.exit(0);
    }
    fs.unlinkSync(TARGET);
  } else {
    console.error(`Target already exists and is not a link: ${TARGET}`);
    process.exit(1);
  }
}

fs.mkdirSync(path.dirname(TARGET), { recursive: true });
fs.symlinkSync(REPO_ROOT, TARGET, process.platform === 'win32' ? 'junction' : 'dir');
console.log(JSON.stringify({ linked: true, target: TARGET, source: REPO_ROOT }));
