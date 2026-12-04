import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const MAX_TAIL_BYTES = 256 * 1024;

function main() {
  const t0 = performance.now();
  let rawStdin = '';
  try {
    rawStdin = fs.readFileSync(0, 'utf8');
  } catch {
    process.stdout.write('{}');
    return;
  }

  let payload = {};
  try {
    payload = JSON.parse(rawStdin || '{}');
  } catch {
    process.stdout.write('{}');
    return;
  }

  const txPath = typeof payload.transcriptPath === 'string' ? payload.transcriptPath : '';
  const cid = typeof payload.conversationId === 'string' ? payload.conversationId : '';
  if (!txPath || !cid) {
    process.stdout.write('{}');
    return;
  }

  let latestN = 0;
  let latestIdx = -1;
  let fd = null;
  try {
    const stat = fs.statSync(txPath);
    const readSize = Math.min(stat.size, MAX_TAIL_BYTES);
    const offset = Math.max(0, stat.size - readSize);
    const buf = Buffer.allocUnsafe(readSize);
    fd = fs.openSync(txPath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, readSize, offset);
    const chunk = buf.subarray(0, bytesRead).toString('utf8');
    const lines = chunk.split(/\r?\n/);
    const startIdx = offset > 0 ? 1 : 0; // drop potentially truncated first line
    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (
          obj &&
          obj.type === 'PLANNER_RESPONSE' &&
          obj.status === 'DONE' &&
          typeof obj.input_tokens === 'number' &&
          typeof obj.cache_read_tokens === 'number'
        ) {
          latestN = obj.input_tokens + obj.cache_read_tokens;
          latestIdx = typeof obj.step_index === 'number' ? obj.step_index : latestIdx;
        }
      } catch {
        // ignore bad/partial lines
      }
    }
  } catch {
    process.stdout.write('{}');
    return;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }

  try {
    const stateDir = path.resolve('spikes/output/s8-state');
    fs.mkdirSync(stateDir, { recursive: true });
    const safeCid = cid.replace(/[^a-zA-Z0-9_-]/g, '_');
    const finalPath = path.join(stateDir, `${safeCid}.json`);
    const tmpPath = `${finalPath}.tmp.${process.pid}`;
    const workMs = Number((performance.now() - t0).toFixed(3));
    fs.writeFileSync(tmpPath, JSON.stringify({ cid: safeCid, latestIdx, latestN, workMs, ts: Date.now() }));
    fs.renameSync(tmpPath, finalPath);
  } catch {
    // non-fatal
  }

  process.stdout.write('{}');
}

try {
  main();
} catch {
  process.stdout.write('{}');
}
