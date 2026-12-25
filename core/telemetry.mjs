/**
 * Telemetry extraction & S9 active async task detection from transcript steps.
 */

const BG_TASK_START_RE = /Tool is running as a background task with task id:\s*([^\s"'`]+)/i;
const SUBAGENT_CREATED_RE =
  /^\s*(?:(?:Created|Completed)\s+At:[^\n]*\n)*\s*Created the following subagent:/i;
const SUBAGENT_CID_RE = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;
const MSG_SENDER_RE = /\[Message\][^\n]*?\bsender=([^\s\]]+)/i;
const RESTART_NOTICE_RE = /\[Notice\]\s+All your subagents and background tasks have been stopped/i;
const STOP_HOOK_BLOCKED_RE = /Stop hook blocked termination:/i;
const KILLED_SUBAGENTS_RE = /Successfully killed\s+(\d+)\s+subagent/i;
const UNKNOWN_ASYNC_TOOLS = new Set(['swarm']);

function stripQuotes(val) {
  if (typeof val !== 'string') return '';
  const t = val.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      return t.slice(1, -1).trim();
    }
  }
  return t;
}

/**
 * S9 rule set: maintain open background task-id set & open subagent cid set.
 * Conservative: unknown async tools or unparseable RUNNING steps return active = true.
 * S13 rule: detect external Stop hooks (e.g. /goal) blocking termination in the current turn.
 */
export function detectActiveAsyncWork(steps) {
  const openTasks = new Set();
  const openSubagents = new Set();
  let unparseableRunning = false;
  let unknownAsyncInCurrentTurn = false;
  let stopHookBlockingTermination = false;

  // Find start index of current turn (last USER_EXPLICIT|USER_INPUT)
  let currentTurnStart = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].isUserInput) {
      currentTurnStart = i;
      break;
    }
  }

  for (let idx = 0; idx < steps.length; idx++) {
    const st = steps[idx];
    const txt = st.contentText || '';

    if (st.isCheckpoint) {
      openTasks.clear();
      openSubagents.clear();
      unparseableRunning = false;
      unknownAsyncInCurrentTurn = false;
      continue;
    }

    if (st.source === 'SYSTEM' && st.type === 'SYSTEM_MESSAGE') {
      if (RESTART_NOTICE_RE.test(txt)) {
        openTasks.clear();
        openSubagents.clear();
        unparseableRunning = false;
        unknownAsyncInCurrentTurn = false;
        continue;
      }
      if (idx >= currentTurnStart && STOP_HOOK_BLOCKED_RE.test(txt)) {
        stopHookBlockingTermination = true;
      }
      const m = MSG_SENDER_RE.exec(txt);
      if (m) {
        const sender = stripQuotes(m[1]);
        openTasks.delete(sender);
        openSubagents.delete(sender);
      }
      continue;
    }

    if (st.source === 'MODEL' && st.type === 'PLANNER_RESPONSE') {
      for (const tc of st.toolArgs || []) {
        if (idx >= currentTurnStart && UNKNOWN_ASYNC_TOOLS.has(tc.name)) {
          unknownAsyncInCurrentTurn = true;
        }
        if (tc.name === 'send_message' && tc.recipient) {
          const recipient = stripQuotes(tc.recipient);
          if (recipient) openSubagents.add(recipient);
        }
      }
      continue;
    }

    if (st.source === 'MODEL' && st.type === 'GENERIC') {
      if (st.status === 'RUNNING') {
        const tm = BG_TASK_START_RE.exec(txt);
        if (tm) {
          openTasks.add(tm[1]);
        } else {
          unparseableRunning = true;
        }
      } else if (st.status === 'DONE' && SUBAGENT_CREATED_RE.test(txt)) {
        const cm = SUBAGENT_CID_RE.exec(txt);
        if (cm) {
          openSubagents.add(cm[1]);
        } else {
          unparseableRunning = true;
        }
      } else if (st.status === 'DONE') {
        const km = KILLED_SUBAGENTS_RE.exec(txt);
        if (km && Number(km[1]) >= openSubagents.size) {
          openSubagents.clear();
        }
      }
    }
  }

  const hasActiveAsyncWork =
    openTasks.size > 0 || openSubagents.size > 0 || unparseableRunning || unknownAsyncInCurrentTurn;

  return {
    hasActiveAsyncWork,
    stopHookBlockingTermination,
    openTaskCount: openTasks.size,
    openSubagentCount: openSubagents.size,
    unparseableRunning,
    unknownAsyncInCurrentTurn,
  };
}

/**
 * Compute conversation telemetry snapshot from bounded transcript steps + previous state.
 */
export function computeTelemetry(steps, prevState = null) {
  const prevIdx = Number.isFinite(prevState?.lastStepIdx) ? prevState.lastStepIdx : -1;
  let model = prevState?.model || '';
  let n = Number.isFinite(prevState?.contextTokens) ? prevState.contextTokens : 0;
  let h = Number.isFinite(prevState?.hitRate) ? prevState.hitRate : 0;
  let lastStepIdx = prevIdx;
  let lastPlannerStepAt = Number.isFinite(prevState?.lastStepAt) ? prevState.lastStepAt : 0;
  let lastStepAt = lastPlannerStepAt;
  let reportedMaxTokens =
    Number.isFinite(prevState?.reportedMaxTokens) && prevState.reportedMaxTokens >= 16000
      ? prevState.reportedMaxTokens
      : null;
  let reportedMaxTokensModel =
    reportedMaxTokens !== null && typeof prevState?.reportedMaxTokensModel === 'string'
      ? prevState.reportedMaxTokensModel
      : '';

  let lastStep = null;
  let lastCheckpoint = null;
  let lastCheckpointPreTokens = 0;
  let lastCheckpointAt = 0;
  let compactedSinceLastPlanner = false;
  let lastUserInputText = '';
  let lastUserInputMedia = [];
  let compactionDetected = false;
  // Walk steps strictly chronologically; never compare an older step in a re-read tail
  // against prevState.contextTokens from a later step.
  let prevPlannerN = null;
  let prevPlannerModel = '';

  const growthSamples = [];
  let turnInvocations = 0;

  for (const st of steps) {
    lastStep = st;
    const isNewStep = st.i === null || st.i > prevIdx;
    if (st.i !== null && st.i > lastStepIdx) lastStepIdx = st.i;
    if (st.t !== null && st.t > lastStepAt) lastStepAt = st.t;
    if (Number.isFinite(st.maxTokenLimit) && st.maxTokenLimit >= 16000) {
      reportedMaxTokens = st.maxTokenLimit;
      reportedMaxTokensModel = st.model || model || reportedMaxTokensModel;
    }

    if (st.isUserInput) {
      turnInvocations = 0;
      lastUserInputMedia = Array.isArray(st.mediaPaths) ? st.mediaPaths : [];
      if (typeof st.contentText === 'string' && st.contentText.trim()) {
        lastUserInputText = st.contentText;
      }
    }

    if (st.isCheckpoint) {
      lastCheckpoint = st;
      lastCheckpointPreTokens = prevPlannerN || st.n || (n > 0 ? n : lastCheckpointPreTokens);
      if (st.t !== null) lastCheckpointAt = st.t;
      if (isNewStep) {
        compactionDetected = true;
      }
      compactedSinceLastPlanner = true;
      n = 0;
      h = 0;
      prevPlannerN = null;
      growthSamples.length = 0;
      continue;
    }

    if (st.source === 'MODEL' && st.type === 'PLANNER_RESPONSE' && st.status === 'DONE') {
      turnInvocations++;
      if (st.model) {
        if (reportedMaxTokens !== null && reportedMaxTokensModel && st.model !== reportedMaxTokensModel && !st.maxTokenLimit) {
          reportedMaxTokens = null;
          reportedMaxTokensModel = '';
        }
        model = st.model;
      }
      if (st.t !== null) lastPlannerStepAt = st.t;

      if (st.n !== null && st.n > 0) {
        const sameModel = !prevPlannerModel || !st.model || prevPlannerModel === st.model;
        if (prevPlannerN !== null && prevPlannerN > 0 && sameModel) {
          if (st.n < prevPlannerN * 0.6) {
            if (isNewStep) {
              compactionDetected = true;
            }
            lastCheckpointPreTokens = prevPlannerN;
            if (st.t !== null) lastCheckpointAt = st.t;
            growthSamples.length = 0;
          } else if (st.n > prevPlannerN) {
            growthSamples.push(st.n - prevPlannerN);
          }
        }
        prevPlannerN = st.n;
        prevPlannerModel = st.model || prevPlannerModel;
        compactedSinceLastPlanner = false;
        n = st.n;
        h = st.crTok !== null ? Math.max(0, Math.min(1, st.crTok / st.n)) : 0;
      }
    }
  }

  // Average token growth per planner call over up to last 6 positive growth samples
  const recentGrowth = growthSamples.slice(-6);
  const gAvg =
    recentGrowth.length > 0
      ? Math.round(recentGrowth.reduce((a, b) => a + b, 0) / recentGrowth.length)
      : Number.isFinite(prevState?.gAvg)
        ? prevState.gAvg
        : 0;

  const asyncInfo = detectActiveAsyncWork(steps);

  return {
    model,
    n,
    h: Math.round(h * 10000) / 10000,
    gAvg,
    lastStepIdx,
    lastStepAt: lastPlannerStepAt || lastStepAt,
    lastEventAt: lastStepAt,
    reportedMaxTokens,
    reportedMaxTokensModel,
    lastStepType: lastStep?.type || null,
    lastStepSource: lastStep?.source || null,
    lastStepIsUserInput: Boolean(lastStep?.isUserInput),
    lastUserInputIsCompact: Boolean(lastStep?.userInputIsCompact),
    lastUserInputText,
    lastUserInputMedia,
    compactionDetected,
    compactedSinceLastPlanner,
    lastCheckpointStepIdx: lastCheckpoint?.i ?? null,
    lastCheckpointPreTokens,
    lastCheckpointAt,
    lastCheckpointHs:
      lastCheckpoint && lastCheckpoint.n > 0 && lastCheckpoint.crTok !== null
        ? Math.round((lastCheckpoint.crTok / lastCheckpoint.n) * 10000) / 10000
        : null,
    turnInvocations,
    ...asyncInfo,
  };
}
