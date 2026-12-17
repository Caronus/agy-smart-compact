import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

export function sanitizeCidFilename(cid) {
  return String(cid || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function getStatePath(dataDir, cid) {
  return path.join(dataDir, 'state', `${sanitizeCidFilename(cid)}.json`);
}

export function createInitialState(cid) {
  return {
    cid,
    model: '',
    lastStepIdx: -1,
    lastOffset: 0,
    lastTranscriptSize: 0,
    lastTranscriptMtimeMs: 0,
    contextTokens: 0,
    hitRate: 0,
    gAvg: 0,
    lastStepAt: 0,
    reportedMaxTokens: null,
    reportedMaxTokensModel: '',
    invocationsEma: 8,
    lastCompactionAt: 0,
    lastCompactionPreTokens: 0,
    lastCompactionTokens: 0,
    fullyIdle: true,
    autoMuted: false,
    midTaskBackoffUntil: 0,
    phase: 'IDLE', // IDLE | TIMER | PAUSED | DISPATCHING
    lockOwner: null,
    lockExpiresAt: 0,
    timerReqId: null,
    timerFireAt: 0,
    timerKind: null,
  };
}

export function listSessionStateFiles(dataDir) {
  const stateDir = path.join(dataDir, 'state');
  if (!fs.existsSync(stateDir)) return [];
  return fs
    .readdirSync(stateDir)
    .filter((f) => f.endsWith('.json') && !f.includes('.tmp.'))
    .map((f) => path.join(stateDir, f));
}

export function readSessionState(dataDir, cid) {
  const p = getStatePath(dataDir, cid);
  try {
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      return { ...createInitialState(cid), ...parsed };
    }
  } catch {
    // Corrupted state falls back cleanly to initial state
  }
  return createInitialState(cid);
}

export function writeSessionState(dataDir, cid, state) {
  const p = getStatePath(dataDir, cid);
  atomicWriteJson(p, { ...state, cid });
}

export function hashText(text) {
  return 'sha256:' + crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
}

export function hashCid(cid) {
  return crypto.createHash('sha256').update(String(cid || '')).digest('hex').slice(0, 8);
}

/**
 * Append a privacy-safe decision log line (numbers, enums, hashes only; never raw text).
 */
export function appendDecisionLog(dataDir, entry) {
  const now = new Date();
  const ymd =
    String(now.getUTCFullYear()) +
    String(now.getUTCMonth() + 1).padStart(2, '0') +
    String(now.getUTCDate()).padStart(2, '0');
  const logFile = path.join(dataDir, 'logs', `decisions-${ymd}.jsonl`);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const line = JSON.stringify({ ts: Date.now(), ...entry }) + '\n';
  fs.appendFileSync(logFile, line, 'utf8');
}

function pruneDirByAge(dirPath, maxAgeMs, { nowMs, matchFn, shouldDeleteFn = null }) {
  if (!dirPath || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0 || !fs.existsSync(dirPath)) return 0;
  let removed = 0;
  const cutoff = nowMs - maxAgeMs;
  for (const name of fs.readdirSync(dirPath)) {
    if (!matchFn(name)) continue;
    const full = path.join(dirPath, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile() || st.mtimeMs >= cutoff) continue;
      if (shouldDeleteFn && !shouldDeleteFn(full)) continue;
      fs.unlinkSync(full);
      removed++;
    } catch {
      // ignore transient errors
    }
  }
  return removed;
}

/**
 * Periodic maintenance cleanup for PLUGIN_DATA to prevent unbounded file growth.
 * Preserves active/muted sessions and recent artifacts.
 */
export function prunePluginData(dataDir, { retention = {}, nowMs = Date.now() } = {}) {
  if (!dataDir) return { done: 0, failed: 0, logs: 0, state: 0, total: 0 };
  const DAY_MS = 24 * 60 * 60 * 1000;
  const doneDays = Number.isFinite(retention.doneDays) ? retention.doneDays : 7;
  const failedDays = Number.isFinite(retention.failedDays) ? retention.failedDays : 7;
  const logDays = Number.isFinite(retention.logDays) ? retention.logDays : 30;
  const stateDays = Number.isFinite(retention.stateDays) ? retention.stateDays : 30;

  const done = pruneDirByAge(path.join(dataDir, 'queue', 'done'), doneDays * DAY_MS, {
    nowMs,
    matchFn: (n) => n.endsWith('.json') && !n.includes('.tmp.'),
  });
  const failed = pruneDirByAge(path.join(dataDir, 'queue', 'failed'), failedDays * DAY_MS, {
    nowMs,
    matchFn: (n) => n.endsWith('.json') && !n.includes('.tmp.'),
  });
  const logs = pruneDirByAge(path.join(dataDir, 'logs'), logDays * DAY_MS, {
    nowMs,
    matchFn: (n) => n.startsWith('decisions-') && n.endsWith('.jsonl'),
  });
  const state = pruneDirByAge(path.join(dataDir, 'state'), stateDays * DAY_MS, {
    nowMs,
    matchFn: (n) => n.endsWith('.json') && !n.includes('.tmp.'),
    shouldDeleteFn: (full) => {
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
        return (!parsed.phase || parsed.phase === 'IDLE') && !parsed.autoMuted;
      } catch {
        return true;
      }
    },
  });

  return { done, failed, logs, state, total: done + failed + logs + state };
}
