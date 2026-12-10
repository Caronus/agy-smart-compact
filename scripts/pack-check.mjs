#!/usr/bin/env node
/**
 * Plugin manifest, zero-dependency, privacy, and distribution packager for agy-smart-compact.
 *
 * Usage:
 *   node scripts/pack-check.mjs [--out dist/agy-smart-compact] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

export const PACKAGE_FILES = [
  'package.json',
  'plugin.json',
  'hooks.json',
  'LICENSE',
  'README.md',
  'README.zh-CN.md',
];

export const PACKAGE_DIRS = ['core', 'hooks', 'profiles', 'sidecars', 'scripts'];

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
// RFC 6455 WebSocket handshake magic GUID (non-PII standard constant)
const ALLOWED_GUIDS = new Set(['258eafa5-e914-47da-95ca-c5ab0dc85b11']);

function collectFilesRecursive(baseDir, relDir) {
  const full = path.join(baseDir, relDir);
  if (!fs.existsSync(full)) return [];
  const out = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const childRel = path.posix.join(relDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(baseDir, childRel));
    } else if (entry.isFile()) {
      out.push(childRel);
    }
  }
  return out;
}

export function listPackagedFiles(repoRoot = DEFAULT_REPO_ROOT) {
  const files = [];
  for (const f of PACKAGE_FILES) {
    if (fs.existsSync(path.join(repoRoot, f))) files.push(f);
  }
  for (const d of PACKAGE_DIRS) {
    files.push(...collectFilesRecursive(repoRoot, d));
  }
  return files.sort();
}

export function validatePackage(repoRoot = DEFAULT_REPO_ROOT) {
  const errors = [];
  const warnings = [];

  // 1. Required root files
  for (const f of PACKAGE_FILES) {
    if (!fs.existsSync(path.join(repoRoot, f))) {
      errors.push(`Missing required root file: ${f}`);
    }
  }

  // 2. package.json & plugin.json alignment + zero runtime deps
  let pkg = null;
  let plugin = null;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    if (pkg.type !== 'module') errors.push('package.json must set "type": "module"');
    const depCount = Object.keys(pkg.dependencies || {}).length;
    if (depCount > 0) errors.push(`Zero runtime dependencies violated (${depCount} dependencies)`);
  } catch (err) {
    errors.push(`Invalid package.json: ${err.message}`);
  }

  try {
    plugin = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8'));
    for (const field of ['name', 'version', 'description', 'license']) {
      if (!plugin[field]) errors.push(`plugin.json missing field: ${field}`);
    }
    if (pkg && plugin.name !== pkg.name) {
      errors.push(`Name mismatch: plugin.json(${plugin.name}) vs package.json(${pkg.name})`);
    }
    if (pkg && plugin.version !== pkg.version) {
      errors.push(`Version mismatch: plugin.json(${plugin.version}) vs package.json(${pkg.version})`);
    }
  } catch (err) {
    errors.push(`Invalid plugin.json: ${err.message}`);
  }

  // 3. hooks.json contract (v0.2: Stop required; PreInvocation optional; SessionStart forbidden)
  try {
    const hooks = JSON.parse(fs.readFileSync(path.join(repoRoot, 'hooks.json'), 'utf8'));
    const pluginHooks = hooks[plugin?.name || 'agy-smart-compact'];
    if (!pluginHooks || typeof pluginHooks !== 'object') {
      errors.push('hooks.json missing top-level plugin namespace');
    } else {
      const eventNames = Object.keys(pluginHooks);
      if (eventNames.includes('SessionStart')) {
        errors.push('hooks.json must not register SessionStart (D12 latency budget)');
      }
      if (!Array.isArray(pluginHooks.Stop) || pluginHooks.Stop.length === 0) {
        errors.push('hooks.json missing Stop registration');
      }
      for (const ev of ['Stop', 'PreInvocation']) {
        if (!Array.isArray(pluginHooks[ev])) continue;
        for (const h of pluginHooks[ev]) {
          const cmd = String(h.command || '').trim();
          const expectedScript = ev === 'PreInvocation' ? 'hooks/pre-invocation.mjs' : 'hooks/stop.mjs';
          const expectedBase = path.posix.basename(expectedScript);
          if (!cmd.includes(expectedBase) || !fs.existsSync(path.join(repoRoot, expectedScript))) {
            errors.push(`Hook ${ev} script not found or mismatched: ${cmd}`);
          }
        }
      }
    }
  } catch (err) {
    errors.push(`Invalid hooks.json: ${err.message}`);
  }

  // 4. Sidecar manifest
  try {
    const scPath = path.join(repoRoot, 'sidecars', 'actuator', 'sidecar.json');
    const sc = JSON.parse(fs.readFileSync(scPath, 'utf8'));
    const entry = Array.isArray(sc.args) ? sc.args[0] : null;
    if (!entry || !fs.existsSync(path.join(repoRoot, 'sidecars', 'actuator', entry))) {
      errors.push(`Sidecar entry script missing: ${entry}`);
    }
  } catch (err) {
    errors.push(`Invalid sidecars/actuator/sidecar.json: ${err.message}`);
  }

  // 5. Profiles integrity
  try {
    const models = JSON.parse(fs.readFileSync(path.join(repoRoot, 'profiles', 'models.json'), 'utf8'));
    if (!models?.families?.gemini?.ttlSec || !models?.families?.claude?.ttlSec) {
      errors.push('profiles/models.json missing family TTL defaults');
    }
  } catch (err) {
    errors.push(`Invalid profiles/models.json: ${err.message}`);
  }

  try {
    const sel = JSON.parse(fs.readFileSync(path.join(repoRoot, 'profiles', 'ui-selectors.json'), 'utf8'));
    if (!sel?.default?.inputSelector || !sel?.default?.routeCidPattern) {
      errors.push('profiles/ui-selectors.json missing required selectors');
    }
  } catch (err) {
    errors.push(`Invalid profiles/ui-selectors.json: ${err.message}`);
  }

  // 6. Privacy static scan across all packaged files
  const files = listPackagedFiles(repoRoot);
  let totalBytes = 0;
  for (const rel of files) {
    const abs = path.join(repoRoot, rel);
    const content = fs.readFileSync(abs, 'utf8');
    totalBytes += Buffer.byteLength(content, 'utf8');
    const matches = content.match(UUID_RE) || [];
    for (const m of matches) {
      if (!ALLOWED_GUIDS.has(m.toLowerCase())) {
        errors.push(`Unexpected UUID literal in packaged file ${rel}: ${m}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    fileCount: files.length,
    totalBytes,
    files,
    errors,
    warnings,
  };
}

export function buildDistPackage(repoRoot = DEFAULT_REPO_ROOT, outDir, { clean = true } = {}) {
  if (!outDir) throw new Error('outDir is required');
  const check = validatePackage(repoRoot);
  if (!check.ok) {
    return { ok: false, check, outDir };
  }

  if (clean) {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  fs.mkdirSync(outDir, { recursive: true });

  for (const rel of check.files) {
    const src = path.join(repoRoot, rel);
    const dst = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }

  return { ok: true, check, outDir };
}

function main() {
  const args = process.argv.slice(2);
  let outDir = null;
  let asJson = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out' && args[i + 1]) outDir = path.resolve(args[++i]);
    else if (args[i] === '--json') asJson = true;
  }

  const res = outDir ? buildDistPackage(DEFAULT_REPO_ROOT, outDir) : { ok: true, check: validatePackage(DEFAULT_REPO_ROOT), outDir: null };
  res.ok = res.check.ok;

  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(
      `pack-check: ${res.ok ? 'PASS' : 'FAIL'} (${res.check.fileCount} files, ${(res.check.totalBytes / 1024).toFixed(1)} KiB)`
    );
    if (res.outDir && res.ok) {
      console.log(`Built clean distribution directory: ${res.outDir}`);
    }
    for (const e of res.check.errors) console.error(`  [ERROR] ${e}`);
    for (const w of res.check.warnings) console.warn(`  [WARN]  ${w}`);
  }

  if (!res.ok) process.exitCode = 1;
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  main();
}
