import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, sanitizeCidFilename } from './state-store.mjs';

export function getQueueDirs(dataDir) {
  const root = path.join(dataDir, 'queue');
  return {
    pending: path.join(root, 'pending'),
    processing: path.join(root, 'processing'),
    done: path.join(root, 'done'),
    failed: path.join(root, 'failed'),
  };
}

export function ensureQueueDirs(dataDir) {
  const dirs = getQueueDirs(dataDir);
  for (const d of Object.values(dirs)) {
    fs.mkdirSync(d, { recursive: true });
  }
  return dirs;
}

export function enqueueRequest(dataDir, req) {
  const dirs = ensureQueueDirs(dataDir);
  const now = Date.now();
  const id = req.id || `req_${now}_${crypto.randomBytes(3).toString('hex')}`;
  const filename = `${sanitizeCidFilename(req.cid)}-${now}-${crypto.randomBytes(2).toString('hex')}.json`;
  const payload = {
    id,
    createdAt: now,
    attempt: 0,
    fireAt: null,
    ...req,
  };
  const filePath = path.join(dirs.pending, filename);
  atomicWriteJson(filePath, payload);
  return { id, filename, filePath, payload };
}

export function listPendingFiles(dataDir) {
  const { pending } = getQueueDirs(dataDir);
  if (!fs.existsSync(pending)) return [];
  return fs
    .readdirSync(pending)
    .filter((f) => f.endsWith('.json') && !f.includes('.tmp.'))
    .sort();
}

/**
 * Atomically claim a pending queue item by renaming it into processing/.
 * Returns null if another worker already claimed it.
 */
export function claimRequest(dataDir, filename) {
  const dirs = ensureQueueDirs(dataDir);
  const src = path.join(dirs.pending, filename);
  const dst = path.join(dirs.processing, filename);
  try {
    fs.renameSync(src, dst);
    const payload = JSON.parse(fs.readFileSync(dst, 'utf8'));
    return { filename, filePath: dst, payload };
  } catch {
    return null;
  }
}

export function completeRequest(dataDir, filename, resultMeta = {}) {
  const dirs = ensureQueueDirs(dataDir);
  const src = path.join(dirs.processing, filename);
  const dst = path.join(dirs.done, filename);
  let payload = {};
  try {
    payload = JSON.parse(fs.readFileSync(src, 'utf8'));
  } catch {
    // ignore
  }
  atomicWriteJson(dst, { ...payload, completedAt: Date.now(), result: resultMeta });
  try {
    if (fs.existsSync(src)) fs.unlinkSync(src);
  } catch {
    // ignore
  }
  return dst;
}

export function failRequest(dataDir, filename, errorInfo = {}) {
  const dirs = ensureQueueDirs(dataDir);
  const src = path.join(dirs.processing, filename);
  const dst = path.join(dirs.failed, filename);
  let payload = {};
  try {
    payload = JSON.parse(fs.readFileSync(src, 'utf8'));
  } catch {
    // ignore
  }
  atomicWriteJson(dst, { ...payload, failedAt: Date.now(), error: errorInfo });
  try {
    if (fs.existsSync(src)) fs.unlinkSync(src);
  } catch {
    // ignore
  }
  return dst;
}

export function requeueRequest(dataDir, filename, updatedPayload) {
  const dirs = ensureQueueDirs(dataDir);
  const src = path.join(dirs.processing, filename);
  const dst = path.join(dirs.pending, filename);
  atomicWriteJson(dst, updatedPayload);
  try {
    if (fs.existsSync(src)) fs.unlinkSync(src);
  } catch {
    // ignore
  }
  return dst;
}

/**
 * Recover orphaned processing/ files (e.g. after a sidecar crash).
 */
export function recoverProcessing(dataDir) {
  const dirs = ensureQueueDirs(dataDir);
  if (!fs.existsSync(dirs.processing)) return 0;
  let moved = 0;
  for (const f of fs.readdirSync(dirs.processing)) {
    if (!f.endsWith('.json') || f.includes('.tmp.')) continue;
    try {
      fs.renameSync(path.join(dirs.processing, f), path.join(dirs.pending, f));
      moved++;
    } catch {
      // ignore
    }
  }
  return moved;
}
