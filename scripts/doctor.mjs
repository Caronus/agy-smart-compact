#!/usr/bin/env node
/**
 * Read-only environment and configuration diagnostics for agy-smart-compact.
 * Does NOT modify ~/.gemini/config/config.json or any plugin files.
 *
 * Usage:
 *   node scripts/doctor.mjs [--json] [--no-network] [--data-dir <dir>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverCdpPort, listAppPages, listTargets } from '../core/cdp-client.mjs';
import { loadConfig, resolveDataDir } from '../core/config.mjs';
import { loadLearnedBehavior, loadLearnedModels } from '../core/model-profiles.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

function parseMajorNodeVersion(v) {
  const m = /^v?(\d+)/.exec(String(v || ''));
  return m ? Number.parseInt(m[1], 10) : 0;
}

export async function runDoctor({
  repoRoot = DEFAULT_REPO_ROOT,
  dataDir = resolveDataDir(process.env),
  env = process.env,
  fetchImpl = globalThis.fetch,
  portFilePath = null,
  checkNetwork = true,
} = {}) {
  const checks = [];

  // 1. Node version
  const nodeMajor = parseMajorNodeVersion(process.version);
  checks.push({
    name: 'node_version',
    status: nodeMajor >= 20 ? 'ok' : 'fail',
    detail: `Node ${process.version} (requires >=20.0.0)`,
  });

  // 2. Plugin manifests & entrypoints
  const requiredJson = [
    'package.json',
    'plugin.json',
    'hooks.json',
    'sidecars/actuator/sidecar.json',
    'profiles/models.json',
    'profiles/ui-selectors.json',
  ];
  const requiredFiles = [
    'hooks/_run.mjs',
    'hooks/pre-invocation.mjs',
    'hooks/stop.mjs',
    'sidecars/actuator/actuator.mjs',
  ];

  const manifestIssues = [];
  for (const rel of requiredJson) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      manifestIssues.push(`missing ${rel}`);
      continue;
    }
    try {
      JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (err) {
      manifestIssues.push(`invalid JSON in ${rel}: ${err.message}`);
    }
  }
  for (const rel of requiredFiles) {
    if (!fs.existsSync(path.join(repoRoot, rel))) {
      manifestIssues.push(`missing ${rel}`);
    }
  }
  checks.push({
    name: 'plugin_manifests',
    status: manifestIssues.length === 0 ? 'ok' : 'fail',
    detail:
      manifestIssues.length === 0
        ? `All ${requiredJson.length} manifests and ${requiredFiles.length} entrypoints valid`
        : manifestIssues.join('; '),
  });

  // 3. Config & learned calibration
  const config = loadConfig(dataDir, env);
  const learnedModels = loadLearnedModels(dataDir);
  const learnedBehavior = loadLearnedBehavior(dataDir, config.idleEdge?.defaultContinueProb ?? 0.5);
  const learnedModelCount = Object.keys(learnedModels).length;
  checks.push({
    name: 'config_and_data',
    status: 'ok',
    detail: `mode=${config.mode}, preset=${config.preset || 'conservative'}, triggers={postTurn:${config.triggers.postTurn}, preTurn:${config.triggers.preTurn}, midTask:${config.triggers.midTask}, idleEdge:${config.triggers.idleEdge}, turnEnd:${config.triggers.turnEnd}}, learnedModels=${learnedModelCount}, behaviorSamples=${learnedBehavior.samples}`,
    dataDir,
  });

  // 4. CDP port discovery & optional live reachability probe
  let discoveredPort = null;
  try {
    discoveredPort = discoverCdpPort({ portConfig: config.cdp?.port ?? 'auto', env, portFilePath });
    checks.push({
      name: 'cdp_port_discovery',
      status: 'ok',
      detail: `Discovered local CDP port 127.0.0.1:${discoveredPort} (config=${config.cdp?.port ?? 'auto'})`,
      port: discoveredPort,
    });
  } catch (err) {
    checks.push({
      name: 'cdp_port_discovery',
      status: 'warn',
      detail: `${err.message}. Start Antigravity or use scripts/create-shortcut.mjs if DevToolsActivePort is missing.`,
    });
  }

  if (checkNetwork && discoveredPort !== null) {
    try {
      const targets = await listTargets(discoveredPort, { fetchImpl, timeoutMs: 3000 });
      const appPages = listAppPages(targets);
      if (appPages.length === 0) {
        throw new Error('No Antigravity app page target found in /json/list');
      }
      checks.push({
        name: 'cdp_target_probe',
        status: 'ok',
        detail: `Reachable (${targets.length} targets; ${appPages.length} Antigravity app window(s) matched)`,
        hasAppPage: true,
        appWindowCount: appPages.length,
      });
    } catch (err) {
      checks.push({
        name: 'cdp_target_probe',
        status: 'warn',
        detail: `CDP port ${discoveredPort} probe failed: ${err.message}`,
      });
    }
  }

  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = checks.some((c) => c.status === 'warn');

  return {
    ok: !hasFail,
    overall: hasFail ? 'fail' : hasWarn ? 'warn' : 'ok',
    checks,
  };
}

async function main() {
  const args = process.argv.slice(2);
  let asJson = false;
  let checkNetwork = true;
  let dataDir = resolveDataDir(process.env);

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') asJson = true;
    else if (args[i] === '--no-network') checkNetwork = false;
    else if (args[i] === '--data-dir' && args[i + 1]) dataDir = path.resolve(args[++i]);
  }

  const report = await runDoctor({ dataDir, checkNetwork });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`agy-smart-compact doctor — overall: ${report.overall.toUpperCase()}`);
    for (const c of report.checks) {
      const icon = c.status === 'ok' ? 'OK  ' : c.status === 'warn' ? 'WARN' : 'FAIL';
      console.log(`  [${icon}] ${c.name}: ${c.detail}`);
    }
  }
  if (!report.ok) process.exitCode = 1;
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  main();
}
