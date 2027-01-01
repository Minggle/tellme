import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ANTIGRAVITY_QUOTA_ERROR_RE =
  /RESOURCE_EXHAUSTED|baseline quota|individual quota|quota\b[^\n]{0,40}\b(?:reached|exceeded|limit|exhausted)|ai credit overages|\bcode\s*429\b/i;

export function cleanTitleText(raw, maxLen = 60) {
  if (!raw || typeof raw !== 'string') return '';
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

export function resolveCompactTranscriptPath(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  const compactPath = transcriptPath.endsWith('transcript_full.jsonl')
    ? transcriptPath.replace(/transcript_full\.jsonl$/, 'transcript.jsonl')
    : transcriptPath;
  return fs.existsSync(compactPath) ? compactPath : transcriptPath;
}

export function readTranscriptTailBuffer(filePath, maxBytes = 32768) {
  const stat = fs.statSync(filePath);
  const readSize = Math.min(stat.size, maxBytes);
  if (readSize <= 0) {
    return { stat, buffer: Buffer.alloc(0), truncated: false };
  }
  const fd = fs.openSync(filePath, 'r');
  let buffer;
  try {
    buffer = Buffer.allocUnsafe(readSize);
    const bytesRead = fs.readSync(fd, buffer, 0, readSize, stat.size - readSize);
    if (bytesRead < readSize) {
      buffer = buffer.subarray(0, Math.max(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return { stat, buffer, truncated: stat.size > readSize };
}

export function readTranscriptTail(filePath, maxBytes = 32768) {
  const { stat, buffer, truncated } = readTranscriptTailBuffer(filePath, maxBytes);
  return {
    stat,
    tail: buffer.length > 0 ? buffer.toString('utf8') : '',
    truncated,
  };
}

export function parseTranscriptEntries(tail, { skipFirstLine = false } = {}) {
  if (!tail) return [];
  const entries = [];
  const lines = tail.split(/\r?\n/);
  const startIdx = skipFirstLine ? 1 : 0;
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') {
        entries.push(parsed);
      }
    } catch {
      // ignore truncated/malformed line
    }
  }
  return entries;
}

export function parseLastTranscriptEntryFromBuffer(buffer) {
  if (!buffer || buffer.length === 0) return null;
  let end = buffer.length;
  while (end > 0) {
    // Trim trailing CR/LF/whitespace
    while (
      end > 0 &&
      (buffer[end - 1] === 0x0a ||
        buffer[end - 1] === 0x0d ||
        buffer[end - 1] === 0x20 ||
        buffer[end - 1] === 0x09)
    ) {
      end -= 1;
    }
    if (end <= 0) break;
    const nlIdx = buffer.lastIndexOf(0x0a, end - 1);
    const start = nlIdx >= 0 ? nlIdx + 1 : 0;
    const line = buffer.subarray(start, end).toString('utf8').trim();
    if (line.startsWith('{')) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {
        // continue scanning backwards
      }
    }
    if (nlIdx < 0) break;
    end = nlIdx;
  }
  return null;
}

export function parseLastTranscriptEntry(tail) {
  if (!tail) return null;
  const lines = tail.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // ignore malformed line
    }
  }
  return null;
}

export function isCanceledTranscriptEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (String(entry.status || '').trim().toUpperCase() === 'CANCELED') {
    return true;
  }
  if (
    entry.type === 'GENERIC' &&
    typeof entry.content === 'string' &&
    /\bStep was canceled\b/i.test(entry.content)
  ) {
    return true;
  }
  return false;
}

export function isCompletedPlannerResponse(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.type !== 'PLANNER_RESPONSE') return false;
  if (String(entry.status || '').trim().toUpperCase() !== 'DONE') return false;
  return !Array.isArray(entry.tool_calls) || entry.tool_calls.length === 0;
}

export function extractGenericSystemHeader(content) {
  if (!content || typeof content !== 'string') return '';
  if (/(?:^|\n)Showing lines \d+-\d+ of \d+/.test(content)) return '';
  const cutIdx = content.search(/\r?\n(?:Command output|Log output):/);
  return cutIdx >= 0 ? content.slice(0, cutIdx) : content;
}

export function unquoteTranscriptArg(val) {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === 'string') return parsed.trim();
      } catch {
        return trimmed.slice(1, -1).trim();
      }
    }
    return trimmed;
  }
  return String(val).trim();
}

export function parseTimerDurationMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw * 1000;
  }
  if (typeof raw !== 'string') return NaN;
  const text = raw.trim();
  if (!text) return NaN;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const secs = Number(text);
    return Number.isFinite(secs) && secs > 0 ? secs * 1000 : NaN;
  }
  let totalMs = 0;
  let matched = false;
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/gi)) {
    const val = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (!Number.isFinite(val)) continue;
    matched = true;
    if (unit === 'ms') totalMs += val;
    else if (unit === 's') totalMs += val * 1000;
    else if (unit === 'm') totalMs += val * 60 * 1000;
    else if (unit === 'h') totalMs += val * 60 * 60 * 1000;
    else if (unit === 'd') totalMs += val * 24 * 60 * 60 * 1000;
  }
  return matched && totalMs > 0 ? totalMs : NaN;
}

export function formatDetectedQuotaSummary(text) {
  const compact = String(text || '').replace(/\s+/g, ' ').trim();
  const resetMatch =
    compact.match(/Resets?\s+in\s+([^.,;\n]+)/i) ||
    compact.match(/refresh(?:es)?\s+on\s+([^.,;\n]+)/i);
  if (resetMatch && resetMatch[1]) {
    const hint = cleanTitleText(resetMatch[1], 32);
    if (hint) {
      return `已达模型额度上限（${hint}后刷新）`;
    }
  }
  return '已达模型额度上限，请刷新或切换模型';
}

export function resolveAnnotationCandidatePaths(sessionId, transcriptPath = '') {
  if (!sessionId || typeof sessionId !== 'string') return [];
  const candidates = [];
  if (transcriptPath && typeof transcriptPath === 'string') {
    const rootMatch = transcriptPath.match(/^(.*[/\\](?:antigravity|antigravity-cli|antigravity-ide))[/\\]/i);
    if (rootMatch) {
      candidates.push(path.join(rootMatch[1], 'annotations', `${sessionId}.pbtxt`));
    }
    const brainMatch = transcriptPath.match(/^(.*)[/\\]brain[/\\]/i);
    if (brainMatch) {
      candidates.push(path.join(brainMatch[1], 'annotations', `${sessionId}.pbtxt`));
    }
  }
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir() || '';
  if (home) {
    candidates.push(path.join(home, '.gemini', 'antigravity', 'annotations', `${sessionId}.pbtxt`));
    candidates.push(path.join(home, '.gemini', 'antigravity-cli', 'annotations', `${sessionId}.pbtxt`));
    candidates.push(path.join(home, '.gemini', 'antigravity-ide', 'annotations', `${sessionId}.pbtxt`));
  }
  const unique = [];
  const seen = new Set();
  for (const p of candidates) {
    if (p && !seen.has(p)) {
      seen.add(p);
      unique.push(p);
    }
  }
  return unique;
}

export function isChildTranscriptActive(childLog, now = Date.now(), maxQuietMs = 120_000) {
  try {
    let target = childLog;
    if (!fs.existsSync(target)) {
      const fullLog = childLog.replace(/transcript\.jsonl$/, 'transcript_full.jsonl');
      if (fullLog !== target && fs.existsSync(fullLog)) {
        target = fullLog;
      } else {
        return false;
      }
    }
    const { stat, buffer } = readTranscriptTailBuffer(target, 32768);
    if (now - stat.mtimeMs >= maxQuietMs) return false;
    const last = parseLastTranscriptEntryFromBuffer(buffer);
    if (isCanceledTranscriptEntry(last) || isCompletedPlannerResponse(last)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function collectKnownChildConversations(filePath, tailChildIds) {
  const brainMatch = filePath.match(/^(.*[/\\]brain)[/\\]([^/\\]+)[/\\]/i);
  if (!brainMatch) return { brainRoot: '', selfConvId: '', children: new Map() };
  const brainRoot = brainMatch[1];
  const selfConvId = String(brainMatch[2] || '').toLowerCase();
  const convDir = path.join(brainRoot, brainMatch[2]);
  const children = new Map();
  const addChild = (cid, maxQuietMs = 120_000) => {
    if (!cid || typeof cid !== 'string') return;
    const norm = cid.trim().toLowerCase();
    if (!norm || norm === selfConvId) return;
    const prev = children.get(norm) || 0;
    if (maxQuietMs > prev) children.set(norm, maxQuietMs);
  };

  for (const cid of tailChildIds) {
    addChild(cid, 120_000);
  }

  // 1) Swarm roster: authoritative list of all workers even after transcript > 128KB
  const membersPath = path.join(convDir, '.system_generated', 'swarm', 'members.json');
  try {
    if (fs.existsSync(membersPath)) {
      const parsed = JSON.parse(fs.readFileSync(membersPath, 'utf8'));
      const members = parsed?.members && typeof parsed.members === 'object' ? Object.values(parsed.members) : [];
      for (const m of members) {
        if (!m || typeof m !== 'object') continue;
        if (m.killed === true) continue;
        if (String(m.role || '').toLowerCase() === 'coordinator') continue;
        const cid = m.conversation_id || m.conversationId;
        const isWorking =
          String(m.wake_mode || '').toLowerCase() === 'working' &&
          String(m.phase || '').toUpperCase() === 'RUNNING';
        // Working swarm workers may run long build/test commands silently for several minutes
        addChild(cid, isWorking ? 10 * 60 * 1000 : 120_000);
      }
    }
  } catch {
    // ignore malformed swarm/members.json
  }

  // 2) Subagent descriptors: covers invoke_subagent children even after transcript > 128KB
  const subagentsDir = path.join(convDir, '.system_generated', 'subagents');
  try {
    if (fs.existsSync(subagentsDir)) {
      const files = fs.readdirSync(subagentsDir);
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(subagentsDir, f), 'utf8'));
          const state = String(parsed?.state || '').toUpperCase();
          if (
            state.includes('DONE') ||
            state.includes('KILLED') ||
            state.includes('FAILED') ||
            state.includes('CANCEL') ||
            state.includes('STOPPED')
          ) {
            continue;
          }
          const cid = parsed?.conversationId || parsed?.conversation_id || f.slice(0, -5);
          addChild(cid, 120_000);
        } catch {
          // ignore unreadable subagent descriptor
        }
      }
    }
  } catch {
    // ignore unreadable subagents dir
  }

  return { brainRoot, selfConvId, children };
}

export function inspectPendingBackgroundActivity(filePath, preloaded = {}) {
  try {
    let entries = Array.isArray(preloaded.entries) ? preloaded.entries : null;
    let lastEntry = preloaded.lastEntry !== undefined ? preloaded.lastEntry : undefined;

    if (!entries) {
      let tail = typeof preloaded.tail === 'string' ? preloaded.tail : '';
      let truncated = Boolean(preloaded.truncated);
      if (!tail) {
        const res = readTranscriptTail(filePath, 131072);
        tail = res.tail;
        truncated = res.truncated;
      }
      if (!tail) return { hasPendingTask: false, hasActiveChild: false };
      entries = parseTranscriptEntries(tail, { skipFirstLine: truncated });
    }

    if (lastEntry === undefined) {
      lastEntry = entries.length > 0 ? entries[entries.length - 1] : null;
    }
    if (isCanceledTranscriptEntry(lastEntry)) {
      return { hasPendingTask: false, hasActiveChild: false };
    }

    const now = Number.isFinite(preloaded.now) ? preloaded.now : Date.now();
    const BG_TASK_MAX_AGE_MS = 2 * 60 * 60 * 1000;
    const TIMER_EXPIRY_GRACE_MS = 30 * 1000;
    const activeTasks = new Set();
    const recurringCronTasks = new Set();
    const timerConditions = new Map();
    const pendingScheduleTimers = [];
    const childConvIds = new Set();

    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;

      if (entry.type === 'PLANNER_RESPONSE' && Array.isArray(entry.tool_calls)) {
        for (const tc of entry.tool_calls) {
          if (tc?.name !== 'schedule' || !tc.args || typeof tc.args !== 'object') continue;
          const cronExpr = unquoteTranscriptArg(tc.args.CronExpression ?? tc.args.cronExpression);
          if (cronExpr) continue;
          const durRaw = unquoteTranscriptArg(tc.args.DurationSeconds ?? tc.args.durationSeconds);
          const condRaw = unquoteTranscriptArg(tc.args.TimerCondition ?? tc.args.timerCondition);
          pendingScheduleTimers.push({
            durationMs: parseTimerDurationMs(durRaw),
            condition: condRaw ? condRaw.trim() : '',
          });
        }
      }

      if (typeof entry.content !== 'string') continue;

      if (entry.type === 'SYSTEM_MESSAGE' || entry.type === 'GENERIC') {
        if (/All your (?:subagents and )?background tasks have been stopped/i.test(entry.content)) {
          activeTasks.clear();
          recurringCronTasks.clear();
          timerConditions.clear();
          pendingScheduleTimers.length = 0;
          childConvIds.clear();
          continue;
        }
        for (const m of entry.content.matchAll(
          /Task (?:id )?"([^"]+)" (?:finished|was cancell?ed|cancell?ed|failed|stopped|killed)/gi,
        )) {
          if (m[1]) {
            activeTasks.delete(m[1]);
            recurringCronTasks.delete(m[1]);
            timerConditions.delete(m[1]);
          }
        }
      }

      if (entry.type === 'SYSTEM_MESSAGE' && (activeTasks.size > 0 || timerConditions.size > 0)) {
        const msgBlocks = entry.content.split(/(?=\[Message\]\s)/);
        for (const block of msgBlocks) {
          const isStillRunningNotice =
            /\bcontent=(?:Background (?:command|task) is still running\b|[^\n]*\bis still running after\b)/i.test(
              block,
            );
          for (const m of block.matchAll(/\bsender=([^\s"'\\]+)/g)) {
            const sender = m[1];
            if (!sender) continue;
            for (const [timerTaskId, cond] of timerConditions.entries()) {
              if (cond === 'any' || cond === sender) {
                activeTasks.delete(timerTaskId);
                timerConditions.delete(timerTaskId);
              }
            }
            if (!isStillRunningNotice && activeTasks.has(sender) && !recurringCronTasks.has(sender)) {
              activeTasks.delete(sender);
              timerConditions.delete(sender);
            }
          }
        }
      }

      if (entry.type === 'GENERIC') {
        const header = extractGenericSystemHeader(entry.content);
        if (!header) continue;
        const entryTs = entry.created_at ? Date.parse(entry.created_at) : NaN;
        const isStaleHistoricalTask = Number.isFinite(entryTs) && now - entryTs > BG_TASK_MAX_AGE_MS;
        if (!isStaleHistoricalTask) {
          for (const m of header.matchAll(
            /(?:^|\n)Tool is running as a background task with task id:\s*([^\s"'\\]+)(?:\r?\nTask Description:\s*(?:(Cron:)|Timer:\s*([^,\r\n]+)))?/g,
          )) {
            const taskId = m[1];
            if (!taskId) continue;
            const isCron = Boolean(m[2]);
            const timerDesc = m[3] ? m[3].trim() : '';
            if (timerDesc) {
              const callMeta = pendingScheduleTimers.length > 0 ? pendingScheduleTimers.shift() : null;
              const parsedDescMs = parseTimerDurationMs(timerDesc);
              const durationMs = Number.isFinite(parsedDescMs)
                ? parsedDescMs
                : callMeta?.durationMs ?? NaN;
              const isExpiredTimer =
                Number.isFinite(entryTs) &&
                Number.isFinite(durationMs) &&
                now > entryTs + durationMs + TIMER_EXPIRY_GRACE_MS;
              if (isExpiredTimer) continue;
              activeTasks.add(taskId);
              const cond = callMeta?.condition || '';
              if (cond && cond.toLowerCase() !== 'never') {
                timerConditions.set(taskId, cond);
              }
            } else {
              activeTasks.add(taskId);
              if (isCron) recurringCronTasks.add(taskId);
            }
          }
        }
        for (const m of header.matchAll(
          /"status"\s*:\s*"added"[^}]*"conversation_id"\s*:\s*"([0-9a-f-]{36})"/gi,
        )) {
          if (m[1]) childConvIds.add(m[1]);
        }
        for (const m of header.matchAll(
          /Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([0-9a-f-]{36})"/gi,
        )) {
          if (m[1]) childConvIds.add(m[1]);
        }
      }
    }

    let hasActiveChild = false;
    const { brainRoot, children } = collectKnownChildConversations(filePath, childConvIds);
    if (brainRoot && children.size > 0) {
      for (const [cid, maxQuietMs] of children.entries()) {
        const childLog = path.join(brainRoot, cid, '.system_generated', 'logs', 'transcript.jsonl');
        if (isChildTranscriptActive(childLog, now, maxQuietMs)) {
          hasActiveChild = true;
          break;
        }
      }
    }

    return { hasPendingTask: activeTasks.size > 0, hasActiveChild };
  } catch {
    return { hasPendingTask: false, hasActiveChild: false };
  }
}

export function hasPendingBackgroundTask(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return false;
  const filePath = resolveCompactTranscriptPath(transcriptPath);
  if (!filePath || !fs.existsSync(filePath)) return false;
  const { hasPendingTask, hasActiveChild } = inspectPendingBackgroundActivity(filePath);
  return Boolean(hasPendingTask || hasActiveChild);
}
