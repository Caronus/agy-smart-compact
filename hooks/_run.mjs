import { loadConfig, resolveDataDir } from '../core/config.mjs';
import { statTranscript } from '../core/transcript-reader.mjs';

const SOFT_TIMEOUT_MS = 1500;

function readStdinSyncOrAsync(timeoutMs = SOFT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish({}), timeoutMs);
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        finish(raw ? JSON.parse(raw) : {});
      } catch {
        finish({});
      }
    });
    process.stdin.on('error', () => finish({}));
  });
}

export function isTranscriptUnchanged(state, transcriptPath) {
  if (!state || !transcriptPath) return false;
  const st = statTranscript(transcriptPath);
  if (!st) return false;
  return (
    st.size > 0 &&
    st.size === state.lastTranscriptSize &&
    st.mtimeMs === state.lastTranscriptMtimeMs
  );
}

/**
 * Shared hook runner: parses stdin, enforces 1.5s soft timeout, catches all errors,
 * and always emits valid JSON + newline so Antigravity is never blocked.
 */
export async function runHook(handler) {
  let responded = false;
  const emit = (obj) => {
    if (responded) return;
    responded = true;
    try {
      process.stdout.write(JSON.stringify(obj || {}) + '\n');
    } catch {
      process.stdout.write('{}\n');
    }
  };

  const guardTimer = setTimeout(() => {
    emit({});
    process.exit(0);
  }, SOFT_TIMEOUT_MS);
  guardTimer.unref();

  try {
    const input = await readStdinSyncOrAsync(SOFT_TIMEOUT_MS - 100);
    const dataDir = resolveDataDir(process.env);
    const config = loadConfig(dataDir, process.env);
    const result = await handler(input, { dataDir, config });
    clearTimeout(guardTimer);
    emit(result && typeof result === 'object' ? result : {});
  } catch {
    clearTimeout(guardTimer);
    emit({});
  }
}
