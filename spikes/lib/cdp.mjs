import fs from 'node:fs';
import path from 'node:path';

/**
 * Discover the active Antigravity DevTools CDP port.
 * Prefers AGY_CDP_PORT env var, then %APPDATA%/Antigravity/DevToolsActivePort.
 */
export function discoverPort() {
  const envPort = process.env.AGY_CDP_PORT;
  if (envPort) {
    const parsed = Number.parseInt(envPort, 10);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
      return parsed;
    }
    throw new Error(`Invalid AGY_CDP_PORT: ${envPort}`);
  }

  const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
  const portFile = path.join(appData, 'Antigravity', 'DevToolsActivePort');
  if (!fs.existsSync(portFile)) {
    throw new Error(`DevToolsActivePort not found at ${portFile}`);
  }
  const firstLine = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0]?.trim();
  const port = Number.parseInt(firstLine || '', 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid port in DevToolsActivePort: ${firstLine}`);
  }
  return port;
}

/**
 * Fetch CDP version metadata from http://127.0.0.1:<port>/json/version.
 */
export async function getBrowserInfo(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`CDP /json/version failed with HTTP ${res.status}`);
  }
  return res.json();
}

/**
 * Fetch CDP targets from http://127.0.0.1:<port>/json/list.
 */
export async function listTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`CDP /json/list failed with HTTP ${res.status}`);
  }
  const targets = await res.json();
  if (!Array.isArray(targets)) {
    throw new Error('CDP /json/list did not return an array');
  }
  return targets;
}

/**
 * Select the main Antigravity application page target.
 * Filters type === 'page' and url matching ^https://127.0.0.1(:port)?/c/.
 */
export function pickAppPage(targets, preferredCid = null) {
  const pages = targets.filter(
    (t) =>
      t &&
      t.type === 'page' &&
      typeof t.url === 'string' &&
      /^https:\/\/127\.0\.0\.1(?::\d+)?\/c\//.test(t.url)
  );
  if (pages.length === 0) {
    throw new Error('No Antigravity app page target (^https://127.0.0.1(:port)?/c/) found in /json/list');
  }
  if (preferredCid) {
    const match = pages.find((t) => {
      try {
        const u = new URL(t.url);
        return u.pathname === `/c/${preferredCid}` || u.pathname.startsWith(`/c/${preferredCid}/`);
      } catch {
        return false;
      }
    });
    if (match) return match;
  }
  return pages[0];
}

/**
 * Connect to a CDP WebSocket endpoint using Node 24's built-in WebSocket.
 */
export async function connect(wsUrl, { requestTimeoutMs = 10000 } = {}) {
  if (!wsUrl) throw new Error('wsUrl is required');
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();
  let closed = false;

  const failAll = (err) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pending.delete(id);
    }
  };

  await new Promise((resolve, reject) => {
    const openTimer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      reject(new Error(`CDP WebSocket open timeout after ${requestTimeoutMs}ms`));
    }, requestTimeoutMs);

    ws.addEventListener('open', () => {
      clearTimeout(openTimer);
      resolve();
    });
    ws.addEventListener('error', (ev) => {
      clearTimeout(openTimer);
      const err = new Error(`CDP WebSocket error: ${ev?.message || 'connection failed'}`);
      failAll(err);
      reject(err);
    });
    ws.addEventListener('close', () => {
      closed = true;
      failAll(new Error('CDP WebSocket closed'));
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch {
        return;
      }
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method} error (${msg.error.code}): ${msg.error.message}`));
        } else {
          entry.resolve(msg.result);
        }
      }
    });
  });

  function send(method, params = {}) {
    if (closed || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP WebSocket not open for ${method}`));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${requestTimeoutMs}ms`));
      }, requestTimeoutMs);
      pending.set(id, { method, resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  function close() {
    closed = true;
    failAll(new Error('CDP session closed by caller'));
    try {
      ws.close();
    } catch {}
  }

  return { send, close };
}

/**
 * Evaluate JS expression in the CDP page with returnByValue and awaitPromise.
 */
export async function evaluate(sess, expression) {
  const res = await sess.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res?.exceptionDetails) {
    const desc =
      res.exceptionDetails.exception?.description ||
      res.exceptionDetails.text ||
      'Unknown Runtime.evaluate exception';
    throw new Error(`Runtime.evaluate failed: ${desc}`);
  }
  return res?.result?.value;
}

/**
 * Read the current conversation ID from location.pathname (/c/<cid>).
 */
export async function routeCid(sess) {
  const pathname = await evaluate(sess, 'location.pathname');
  if (typeof pathname !== 'string') return null;
  const m = /^\/c\/([^/]+)/.exec(pathname);
  return m ? m[1] : null;
}
