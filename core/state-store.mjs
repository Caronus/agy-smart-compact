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
    invocationsEma: 8,
    lastCompactionAt: 0,
    lastCompactionTokens: 0,
    fullyIdle: true,
    phase: 'IDLE', // IDLE | TIMER | PAUSED | DISPATCHING
    lockOwner: null,
    lockExpiresAt: 0,
    timerReqId: null,
    timerFireAt: 0,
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
