import fs from 'node:fs';
import path from 'node:path';
import { readSteps } from './lib/transcript.mjs';

const ASYNC_TOOLS = new Set([
  'run_command',
  'schedule',
  'invoke_subagent',
  'manage_task',
  'manage_subagents',
  'send_message',
]);

function parseArgs(argv) {
  const opts = {
    transcript: '',
    out: 'spikes/output/s9/samples.txt',
    fromStep: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--transcript' && argv[i + 1]) opts.transcript = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (a === '--from' && argv[i + 1]) opts.fromStep = Number(argv[++i]);
  }
  return opts;
}

function sanitizeText(raw) {
  let s = typeof raw === 'string' ? raw : JSON.stringify(raw ?? '');
  s = s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>');
  s = s.replace(/task-\d+/gi, 'task-<N>');
  s = s.replace(/[A-Za-z]:\\Users\\[^\\\s"']+/g, '<USER_DIR>');
  s = s.replace(/\r?\n/g, '\\n');
  return s.slice(0, 200);
}

async function main() {
  const opts = parseArgs(process.argv);
  if (!opts.transcript) throw new Error('--transcript <path> is required');

  const lines = [];
  const toolCounts = {};
  let captureNextGenerics = 0;

  for await (const step of readSteps(opts.transcript)) {
    const idx = step?.step_index;
    const src = step?.source || '';
    const typ = step?.type || '';
    const sta = step?.status || '';

    if (opts.fromStep !== null && idx >= opts.fromStep && idx <= opts.fromStep + 25) {
      const preview = sanitizeText(step?.content ?? step?.error ?? '');
      const tools = Array.isArray(step?.tool_calls) ? step.tool_calls.map((t) => t?.name).join(',') : '';
      lines.push(`[dump ${idx}] ${src}|${typ}|${sta} keys=${Object.keys(step).join(',')} tools=[${tools}] content="${preview}"`);
    }

    if (typ === 'PLANNER_RESPONSE' && Array.isArray(step?.tool_calls)) {
      const matched = step.tool_calls.map((tc) => tc?.name).filter((n) => ASYNC_TOOLS.has(n));
      for (const tc of step.tool_calls) {
        if (tc?.name) toolCounts[tc.name] = (toolCounts[tc.name] || 0) + 1;
      }
      if (matched.length > 0) {
        lines.push(`[step ${idx}] ${src}|${typ}|${sta} tools=${matched.join(',')}`);
        captureNextGenerics = step.tool_calls.length;
      }
      continue;
    }

    if (typ === 'GENERIC' && captureNextGenerics > 0) {
      captureNextGenerics--;
      const preview = sanitizeText(step?.content ?? step?.error ?? '');
      const lower = preview.toLowerCase();
      if (
        lower.includes('background') ||
        lower.includes('task') ||
        lower.includes('subagent') ||
        lower.includes('schedule') ||
        lower.includes('s9') ||
        lower.includes('<uuid>')
      ) {
        lines.push(`[step ${idx}] ${src}|${typ}|${sta} content="${preview}"`);
      }
      continue;
    }

    if (typ === 'SYSTEM_MESSAGE' || typ === 'EPHEMERAL_MESSAGE') {
      const preview = sanitizeText(step?.content ?? '');
      if (
        preview.includes('[Message]') ||
        preview.includes('sender=') ||
        preview.includes('finished with result') ||
        preview.includes('S9') ||
        preview.includes('[Notice]')
      ) {
        lines.push(`[step ${idx}] ${src}|${typ}|${sta} content="${preview}"`);
      }
    }
  }

  lines.push('');
  lines.push('--- Session Tool Counts ---');
  for (const [k, v] of Object.entries(toolCounts).sort((a, b) => b[1] - a[1])) {
    lines.push(`${k}: ${v}`);
  }

  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  fs.writeFileSync(opts.out, lines.join('\n') + '\n');
  console.log(lines.join('\n'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
