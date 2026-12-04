import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDistPackage } from './pack-check.mjs';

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

// Antigravity on Windows skips ReparsePoint junctions when discovering plugins/sidecars.
// Default to syncing a clean real directory via buildDistPackage; pass --symlink to opt into symlinks.
const useSymlink = args.has('--symlink');

if (useSymlink) {
  if (fs.existsSync(TARGET)) {
    const st = fs.lstatSync(TARGET);
    if (st.isSymbolicLink()) {
      const real = fs.realpathSync(TARGET);
      if (path.resolve(real).toLowerCase() === REPO_ROOT.toLowerCase()) {
        console.log(JSON.stringify({ linked: true, mode: 'symlink', alreadyLinked: true, target: TARGET, source: REPO_ROOT }));
        process.exit(0);
      }
      fs.unlinkSync(TARGET);
    } else {
      fs.rmSync(TARGET, { recursive: true, force: true });
    }
  }
  fs.mkdirSync(path.dirname(TARGET), { recursive: true });
  fs.symlinkSync(REPO_ROOT, TARGET, process.platform === 'win32' ? 'junction' : 'dir');
  console.log(JSON.stringify({ linked: true, mode: 'symlink', target: TARGET, source: REPO_ROOT }));
  process.exit(0);
}

// Cleanly remove any previous junction or stale copy before syncing real directory
if (fs.existsSync(TARGET)) {
  const st = fs.lstatSync(TARGET);
  if (st.isSymbolicLink()) {
    fs.unlinkSync(TARGET);
  }
}

// Overwrite files in-place (clean: false) so live running sidecars on Windows do not hit EPERM on cwd
const built = buildDistPackage(REPO_ROOT, TARGET, { clean: false });
if (!built.ok) {
  console.error(JSON.stringify({ installed: false, errors: built.check.errors }));
  process.exit(1);
}
console.log(
  JSON.stringify({
    installed: true,
    mode: 'copy',
    fileCount: built.check.fileCount,
    target: TARGET,
    source: REPO_ROOT,
  })
);
