import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { computeTelemetry, detectActiveAsyncWork } from '../core/telemetry.mjs';
import { normalizeStep, readTranscriptTail } from '../core/transcript-reader.mjs';

describe('transcript-reader', () => {
  it('reads bounded tail, deduplicates step_index, and tolerates trailing partial JSON', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-tr-'));
    const file = path.join(tmp, 'transcript.jsonl');
    try {
      const lines = [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-04T01:00:00Z',
          content: 'hello',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-04T01:00:05Z',
          model: 'gemini-4-neon-high',
          input_tokens: 10000,
          cache_read_tokens: 40000,
          output_tokens: 200,
        }),
        // Duplicate step_index 1 with updated values
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-04T01:00:06Z',
          model: 'gemini-4-neon-high',
          input_tokens: 10000,
          cache_read_tokens: 45000,
          output_tokens: 250,
        }),
      ];
      fs.writeFileSync(file, lines.join('\n') + '\n{"step_index":2,"truncated":true', 'utf8');

      const res = readTranscriptTail(file);
      assert.equal(res.exists, true);
      assert.equal(res.steps.length, 2);
      assert.equal(res.steps[1].n, 55000);
      assert.equal(res.parseErrors, 0);
      assert.ok(res.nextOffset < res.size);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('telemetry & S9 async task rules', () => {
  it('tracks background task lifecycle, subagent lifecycle, and server restart reset', () => {
    const stepsRunning = [
      normalizeStep({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'run' }),
      normalizeStep({
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task with task id: cid-1/task-9\n',
      }),
    ];
    assert.equal(detectActiveAsyncWork(stepsRunning).hasActiveAsyncWork, true);

    const stepsFinished = [
      ...stepsRunning,
      normalizeStep({
        step_index: 2,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '[Message] timestamp=2026-12-04T01:01:00Z sender=cid-1/task-9 content=finished',
      }),
    ];
    assert.equal(detectActiveAsyncWork(stepsFinished).hasActiveAsyncWork, false);

    const subSteps = [
      normalizeStep({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: 'Created the following subagent:\nconversationId: 11111111-2222-3333-4444-555555555555',
      }),
    ];
    assert.equal(detectActiveAsyncWork(subSteps).hasActiveAsyncWork, true);

    const subDone = [
      ...subSteps,
      normalizeStep({
        step_index: 4,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '[Message] sender=11111111-2222-3333-4444-555555555555 content=done',
      }),
    ];
    assert.equal(detectActiveAsyncWork(subDone).hasActiveAsyncWork, false);

    const restartReset = [
      ...stepsRunning,
      normalizeStep({
        step_index: 5,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '[Notice] All your subagents and background tasks have been stopped due to server restart',
      }),
    ];
    assert.equal(detectActiveAsyncWork(restartReset).hasActiveAsyncWork, false);
  });

  it('avoids false positives from quoted send_message recipients, completed run_workflow, read_file contents, and pre-checkpoint cancelled timers', () => {
    // 1. JSON-quoted Recipient from Antigravity transcript.jsonl must match unquoted sender in SYSTEM_MESSAGE
    const quotedSend = [
      normalizeStep({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'send_message', args: { Recipient: '"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"', Message: '"hi"' } }],
      }),
      normalizeStep({
        step_index: 11,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '[Message] sender=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee content=done',
      }),
    ];
    assert.equal(quotedSend[0].toolArgs[0].recipient, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    assert.equal(detectActiveAsyncWork(quotedSend).hasActiveAsyncWork, false);

    // 2. Completed run_workflow tracked via background task id clears cleanly once finished
    const workflowDone = [
      normalizeStep({ step_index: 20, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'run workflow' }),
      normalizeStep({
        step_index: 21,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_workflow', args: {} }],
      }),
      normalizeStep({
        step_index: 22,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Created At: 2026-12-25T12:36:21+08:00\nTool is running as a background task with task id: cid-1/task-22\n',
      }),
      normalizeStep({
        step_index: 23,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '[Message] sender=cid-1/task-22 content=workflow finished',
      }),
    ];
    assert.equal(detectActiveAsyncWork(workflowDone).hasActiveAsyncWork, false);

    // 3. read_file output containing the literal string 'Created the following subagent:' must NOT trigger unparseableRunning
    const readFileSteps = [
      normalizeStep({
        step_index: 30,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content:
          'Created At: 2026-12-25T13:57:01+08:00\nCompleted At: 2026-12-25T13:57:13+08:00\nShowing lines 1-20 of 20\nconst RE = /Created the following subagent:/i;\n',
      }),
    ];
    assert.equal(detectActiveAsyncWork(readFileSteps).hasActiveAsyncWork, false);
    assert.equal(detectActiveAsyncWork(readFileSteps).unparseableRunning, false);

    // 4. CHECKPOINT resets stale pre-compaction tasks (e.g. early-cancelled schedule timers)
    const cpReset = [
      normalizeStep({
        step_index: 40,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Created At: 2026-12-24T13:55:47+08:00\nTool is running as a background task with task id: cid-1/task-40\nTask Description: Timer: 3m',
      }),
      normalizeStep({
        step_index: 41,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        input_tokens: 10000,
        cache_read_tokens: 400000,
      }),
    ];
    assert.equal(detectActiveAsyncWork(cpReset).hasActiveAsyncWork, false);
  });

  it('computes N, h, gAvg, compaction detection, and lastStepIsUserInput', () => {
    const steps = [
      normalizeStep({
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T01:00:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 10000,
        cache_read_tokens: 90000,
      }),
      normalizeStep({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T01:00:10Z',
        model: 'gemini-4-neon-high',
        input_tokens: 12000,
        cache_read_tokens: 100000,
      }),
      normalizeStep({
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-04T01:05:00Z',
        content: 'next task',
      }),
    ];
    const tel = computeTelemetry(steps);
    assert.equal(tel.n, 112000);
    assert.equal(tel.gAvg, 12000);
    assert.equal(tel.lastStepIsUserInput, true);
    assert.equal(tel.compactionDetected, false);

    // Regression: re-reading a bounded tail that begins with smaller earlier steps
    // when prevState already holds a larger N must NOT falsely flag compactionDetected.
    const telReRead = computeTelemetry(steps, {
      lastStepIdx: 1,
      contextTokens: 250000,
      model: 'gemini-4-neon-high',
    });
    assert.equal(telReRead.compactionDetected, false);
  });

  it('extracts uploaded media paths from USER_INPUT media & metadata and resets on later text-only turns', () => {
    const withMedia = [
      normalizeStep({
        step_index: 10,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content:
          '<USER_REQUEST>\n分析这两张图的遮挡问题\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 2 image(s):\n- C:/tmp/img1.jpg\n- C:/tmp/img2.png\nYou can embed this image.\n</ADDITIONAL_METADATA>',
        media: [{ mime_type: 'image/jpeg', uri: 'C:/tmp/img1.jpg' }],
      }),
    ];
    const tel1 = computeTelemetry(withMedia);
    assert.deepEqual(tel1.lastUserInputMedia, ['C:/tmp/img1.jpg', 'C:/tmp/img2.png']);

    const afterTextOnly = [
      ...withMedia,
      normalizeStep({
        step_index: 11,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '纯文本后续指令',
      }),
    ];
    const tel2 = computeTelemetry(afterTextOnly);
    assert.deepEqual(tel2.lastUserInputMedia, []);
  });

  it('detects /goal stop-hook termination block (S13) and resets n=0 after CHECKPOINT until next planner', () => {
    const blockedSteps = [
      normalizeStep({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '/goal run' }),
      normalizeStep({
        step_index: 2,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '<SYSTEM_MESSAGE>\nStop hook blocked termination: You are still working toward the user goal.\n</SYSTEM_MESSAGE>',
      }),
    ];
    assert.equal(detectActiveAsyncWork(blockedSteps).stopHookBlockingTermination, true);

    const cpSteps = [
      normalizeStep({
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T01:00:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 10000,
        cache_read_tokens: 410000,
      }),
      normalizeStep({
        step_index: 11,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-10T01:01:00Z',
        input_tokens: 12000,
        cache_read_tokens: 408000,
      }),
    ];
    const telCp = computeTelemetry(cpSteps);
    assert.equal(telCp.compactionDetected, true);
    assert.equal(telCp.compactedSinceLastPlanner, true);
    assert.equal(telCp.n, 0);
    assert.equal(telCp.lastCheckpointPreTokens, 420000);

    const afterPlanner = [
      ...cpSteps,
      normalizeStep({
        step_index: 12,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T01:02:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 4000,
        cache_read_tokens: 34000,
      }),
    ];
    const telAfter = computeTelemetry(afterPlanner);
    assert.equal(telAfter.compactedSinceLastPlanner, false);
    assert.equal(telAfter.n, 38000);
  });
});
