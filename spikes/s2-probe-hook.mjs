import fs from 'node:fs';
import path from 'node:path';
import { readSteps, toRecord, hashCid } from './lib/transcript.mjs';

const CONFIG_PATH = path.resolve('c:\\Antigravity\\agy-smart-compact\\spikes\\output\\s2-probe-config.json');
const LOG_PATH = path.resolve('c:\\Antigravity\\agy-smart-compact\\spikes\\output\\s2-events.jsonl');

function safeOut(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

async function summarizeTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { exists: false };
  }
  let totalSteps = 0;
  let lastStep = null;
  let lastPlanner = null;
  let checkpointCount = 0;
  for await (const raw of readSteps(transcriptPath)) {
    totalSteps++;
    const rec = toRecord(raw);
    lastStep = rec;
    if (rec.type === 'PLANNER_RESPONSE' && rec.status === 'DONE') {
      lastPlanner = rec;
    }
    if (rec.type === 'CHECKPOINT') {
      checkpointCount++;
    }
  }
  return {
    exists: true,
    totalSteps,
    checkpointCount,
    lastStepI: lastStep?.i ?? null,
    lastStepType: lastStep?.type ?? null,
    lastStepSource: lastStep?.source ?? null,
    lastStepStatus: lastStep?.status ?? null,
    lastN: lastPlanner?.n ?? null,
    lastCrTok: lastPlanner?.crTok ?? null,
    lastInTok: lastPlanner?.inTok ?? null,
    lastModel: lastPlanner?.model ?? null,
  };
}

async function main() {
  const eventArg = process.argv[2] || 'Unknown';
  const input = await readStdin();

  if (!fs.existsSync(CONFIG_PATH)) {
    safeOut({});
    return;
  }

  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    safeOut({});
    return;
  }

  const cid = input?.conversationId || '';
  const whitelist = Array.isArray(cfg?.whitelistCids) ? cfg.whitelistCids : [];
  // HARD SAFETY GUARD: non-whitelisted conversations immediately get {} with zero side effects.
  if (!cid || !whitelist.includes(cid)) {
    safeOut({});
    return;
  }

  const mode = String(cfg.mode || 'observe');
  const tSummary = await summarizeTranscript(input.transcriptPath);
  const interestingEnvKeys = Object.keys(process.env)
    .filter((k) => /^(PLUGIN|ANTIGRAVITY|GEMINI|AGY)/i.test(k))
    .sort();

  let output = {};
  let action = 'allow';

  if (eventArg === 'PreInvocation') {
    const inv = typeof input.invocationNum === 'number' ? input.invocationNum : null;
    if (mode === 's2a' && inv === 0) {
      output = {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: {
                user_markdown: '⏸ [S2-A] Hook 测试提示（仅 user_markdown + terminate，无 errorMessage）',
              },
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
      action = 'terminate_s2a';
    } else if (mode === 's2b' && inv === 0) {
      output = {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: {
                user_markdown: '⏸ [S2-B] Hook 测试提示（user_markdown + errorMessage + terminate）',
              },
            },
          },
          {
            errorMessage: {
              userMessage: '[S2-B] Hook 主动中止测试（errorMessage）',
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
      action = 'terminate_s2b';
    } else if (mode === 's2c' && inv !== null && inv > 0) {
      output = {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: {
                user_markdown: '⏸ [S2-C] 轮内工具返回后中止测试（invocationNum > 0）',
              },
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
      action = 'terminate_s2c';
    } else if (mode === 's2d' && inv === 0) {
      output = {
        terminationBehavior: 'terminate',
      };
      action = 'terminate_s2d_bare';
    } else if (mode === 's2e' && inv === 0) {
      output = {
        injectSteps: [
          {
            errorMessage: {
              userMessage: '[S2-E] Hook 主动中止测试（仅 errorMessage，无 metadata）',
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
      action = 'terminate_s2e_erronly';
    } else if (mode === 's2c_err' && inv !== null && inv > 0) {
      output = {
        injectSteps: [
          {
            errorMessage: {
              userMessage: '⏸ [S2-C2] 上下文达到安全网阈值，正在自动压缩并续跑…',
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
      action = 'terminate_s2c_err';
    } else if (mode === 's2f' && inv === 0) {
      output = {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: {
                user_markdown: '⏸ [S2-F] 仅 user_markdown，无 terminate',
              },
            },
          },
        ],
      };
      action = 'inject_s2f_md_only';
    }
  }

  const logEntry = {
    tsISO: new Date().toISOString(),
    event: eventArg,
    hookEventName: input.hookEventName || null,
    hash: hashCid(cid),
    mode,
    action,
    inputKeys: Object.keys(input || {}).sort(),
    invocationNum: input.invocationNum ?? null,
    initialNumSteps: input.initialNumSteps ?? null,
    executionNum: input.executionNum ?? null,
    terminationReason: input.terminationReason ?? null,
    fullyIdle: input.fullyIdle ?? null,
    continuationActive: input.continuationActive ?? null,
    hasError: Boolean(input.error),
    errorLen: typeof input.error === 'string' ? input.error.length : 0,
    transcript: tSummary,
    envKeys: interestingEnvKeys,
    hasPluginDataEnv: Boolean(process.env.PLUGIN_DATA),
    hasPluginRootEnv: Boolean(process.env.PLUGIN_ROOT),
    pluginDataPath: process.env.PLUGIN_DATA || null,
    pluginRootPath: process.env.PLUGIN_ROOT || null,
    canReadSidecarProbe: Boolean(
      process.env.PLUGIN_DATA &&
        fs.existsSync(path.join(process.env.PLUGIN_DATA, 'sidecar-rw-probe.txt'))
    ),
  };

  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
  fs.appendFileSync(LOG_PATH, JSON.stringify(logEntry) + '\n', 'utf8');
  safeOut(output);
}

main().catch(() => {
  safeOut({});
});
