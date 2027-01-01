import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ANTIGRAVITY_QUOTA_ERROR_RE,
  formatDetectedQuotaSummary,
  inspectPendingBackgroundActivity,
  isCanceledTranscriptEntry,
  isCompletedPlannerResponse,
  parseLastTranscriptEntryFromBuffer,
  parseTranscriptEntries,
  readTranscriptTailBuffer,
  resolveAnnotationCandidatePaths,
  resolveCompactTranscriptPath,
  unquoteTranscriptArg,
} from './antigravity-transcript.mjs';

const INSTANT_APPROVAL_TOOLS = new Set(['ask_question', 'ask_custom_permission']);
const TAIL_MAX_BYTES = 262144; // 256KB
const BG_WINDOW_BYTES = 131072; // 128KB (preserve exact background scan window)

function statSafe(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function buildFileSig(stat) {
  if (!stat) return '';
  return `${stat.mtimeMs}:${stat.size}:${stat.ino || 0}`;
}

function formatToolApprovalDetail(tc) {
  const toolName = String(tc?.name || 'tool').trim() || 'tool';
  const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
  let detail = '';

  if (toolName === 'call_mcp_tool' || (args.ServerName && args.ToolName)) {
    const serverName = unquoteTranscriptArg(args.ServerName);
    const mcpToolName = unquoteTranscriptArg(args.ToolName);
    detail = [serverName, mcpToolName].filter(Boolean).join('/');
  } else if (toolName === 'ask_custom_permission') {
    detail = unquoteTranscriptArg(args.Grant);
  } else if (toolName === 'ask_question') {
    const rawQuestions = args.questions;
    if (Array.isArray(rawQuestions) && rawQuestions[0]?.question) {
      detail = unquoteTranscriptArg(rawQuestions[0].question);
    } else if (typeof rawQuestions === 'string') {
      try {
        const parsed = JSON.parse(rawQuestions);
        if (Array.isArray(parsed) && parsed[0]?.question) {
          detail = String(parsed[0].question).trim();
        }
      } catch {
        // ignore
      }
    }
  } else {
    const rawSummary = args.toolSummary || args.CommandLine || args.Path || '';
    detail = unquoteTranscriptArg(rawSummary);
  }

  detail = detail.replace(/\s+/g, ' ').trim();
  if (detail.length > 64) detail = `${detail.slice(0, 63)}…`;
  return {
    toolName,
    summary: detail ? `等待确认：${detail}` : `等待确认：${toolName}`,
  };
}

function pickPendingToolCall(toolCalls, completedCount) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return null;
  if (toolCalls.length === 1) {
    return INSTANT_APPROVAL_TOOLS.has(String(toolCalls[0]?.name || '')) ? toolCalls[0] : null;
  }

  const remaining = toolCalls.slice(Math.min(completedCount, toolCalls.length - 1));
  for (const pool of [remaining, toolCalls]) {
    const instant = pool.find((tc) => INSTANT_APPROVAL_TOOLS.has(String(tc?.name || '')));
    if (instant) return instant;
  }
  return null;
}

export function createReconciler({
  store,
  config,
  options = {},
  getEffectiveHostAlias,
  upstreamForwarder,
  handleIngestedResult,
  broadcast,
  buildSnapshot,
}) {
  const remoteStaleRunningMs =
    Number.isFinite(Number(options.remoteStaleRunningMs)) && Number(options.remoteStaleRunningMs) > 0
      ? Number(options.remoteStaleRunningMs)
      : Number.isFinite(Number(config.remoteStaleRunningMs)) && Number(config.remoteStaleRunningMs) > 0
        ? Number(config.remoteStaleRunningMs)
        : 30 * 60 * 1000;
  const runningKeepaliveMs =
    Number.isFinite(Number(options.runningKeepaliveMs)) && Number(options.runningKeepaliveMs) > 0
      ? Number(options.runningKeepaliveMs)
      : 5 * 60 * 1000;

  // Per-path transcript tail cache keyed by targetPath -> { sig, stat, buffer, truncated, lastEntry, entries256k, entries128k }
  const transcriptCache = new Map();
  // WAL-aware cache for conversation_summaries.db keyed by `${dbPath}\0${sessionId}` -> { sig, row }
  const summaryDbCache = new Map();

  function getTranscriptSnapshot(filePath) {
    const stat = statSafe(filePath);
    if (!stat) {
      transcriptCache.delete(filePath);
      return null;
    }
    const sig = buildFileSig(stat);
    let entry = transcriptCache.get(filePath);
    if (!entry || entry.sig !== sig) {
      entry = {
        sig,
        stat,
        buffer: null,
        truncated: false,
        lastEntryLoaded: false,
        lastEntry: null,
        entries256k: null,
        entries128k: null,
      };
      transcriptCache.set(filePath, entry);
    }

    const ensureBuffer = () => {
      if (entry.buffer === null) {
        const res = readTranscriptTailBuffer(filePath, TAIL_MAX_BYTES);
        entry.stat = res.stat;
        entry.sig = buildFileSig(res.stat);
        entry.buffer = res.buffer;
        entry.truncated = res.truncated;
      }
      return entry.buffer;
    };

    const getLastEntry = () => {
      if (!entry.lastEntryLoaded) {
        const buf = ensureBuffer();
        entry.lastEntry = parseLastTranscriptEntryFromBuffer(buf);
        entry.lastEntryLoaded = true;
      }
      return entry.lastEntry;
    };

    const getEntries256k = () => {
      if (entry.entries256k === null) {
        const buf = ensureBuffer();
        const text = buf.length > 0 ? buf.toString('utf8') : '';
        entry.entries256k = parseTranscriptEntries(text, { skipFirstLine: entry.truncated });
      }
      return entry.entries256k;
    };

    const getEntries128k = () => {
      if (entry.entries128k === null) {
        const buf = ensureBuffer();
        const sliceStart = Math.max(0, buf.length - BG_WINDOW_BYTES);
        const sliceBuf = sliceStart > 0 ? buf.subarray(sliceStart) : buf;
        const isSliceTruncated = entry.truncated || sliceStart > 0;
        const text = sliceBuf.length > 0 ? sliceBuf.toString('utf8') : '';
        entry.entries128k = parseTranscriptEntries(text, { skipFirstLine: isSliceTruncated });
      }
      return entry.entries128k;
    };

    return {
      stat: entry.stat,
      getLastEntry,
      getEntries256k,
      getEntries128k,
    };
  }

  function readAntigravityConversationSummary(sessionId, transcriptPath = '', roundDbConnections = null) {
    if (!sessionId || typeof sessionId !== 'string') return null;
    const candidates = [];
    if (options.antigravitySummariesDbPath) {
      candidates.push(options.antigravitySummariesDbPath);
    }
    if (transcriptPath && typeof transcriptPath === 'string') {
      const rootMatch = transcriptPath.match(/^(.*[/\\](?:antigravity|antigravity-cli|antigravity-ide))[/\\]/i);
      if (rootMatch) {
        candidates.push(path.join(rootMatch[1], 'conversation_summaries.db'));
      }
      const brainMatch = transcriptPath.match(/^(.*)[/\\]brain[/\\]/i);
      if (brainMatch) {
        candidates.push(path.join(brainMatch[1], 'conversation_summaries.db'));
      }
    }
    const home = os.homedir();
    if (home && !options.antigravitySummariesDbPath) {
      candidates.push(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'));
      candidates.push(path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db'));
      candidates.push(path.join(home, '.gemini', 'antigravity-ide', 'conversation_summaries.db'));
    }

    const seen = new Set();
    for (const dbPath of candidates) {
      if (!dbPath || seen.has(dbPath)) continue;
      seen.add(dbPath);
      try {
        const mainStat = statSafe(dbPath);
        if (!mainStat) continue;
        // WAL-aware composite signature: include -wal stat so uncheckpointed writes invalidate cache
        const walStat = statSafe(`${dbPath}-wal`);
        const sig = `${buildFileSig(mainStat)}|${buildFileSig(walStat)}`;
        const cacheKey = `${dbPath}\0${sessionId}`;
        const cached = summaryDbCache.get(cacheKey);
        if (cached && cached.sig === sig) {
          if (cached.row) return cached.row;
          continue;
        }

        let db;
        let ownsDb = false;
        if (roundDbConnections) {
          db = roundDbConnections.get(dbPath);
          if (!db) {
            db = new DatabaseSync(dbPath, { readOnly: true });
            roundDbConnections.set(dbPath, db);
          }
        } else {
          db = new DatabaseSync(dbPath, { readOnly: true });
          ownsDb = true;
        }

        try {
          const row = db
            .prepare(
              'SELECT status, not_fully_idle, killed, step_count, last_modified_time FROM conversation_summaries WHERE conversation_id = ?',
            )
            .get(sessionId);
          summaryDbCache.set(cacheKey, { sig, row: row || null });
          if (row) return row;
        } finally {
          if (ownsDb) {
            db.close();
          }
        }
      } catch {
        // ignore unreadable or locked summary db
      }
    }
    return null;
  }

  function detectAntigravitySessionError(snap, filePath, session, now, roundDbConnections) {
    try {
      const quietMs = now - snap.stat.mtimeMs;
      const idleSinceUpdate = now - (Number(session?.updatedAt) || 0);
      if (quietMs < 5_000 || idleSinceUpdate < 5_000) return null;

      const startedAt = Number(session?.startedAt) || 0;
      if (startedAt > 0 && snap.stat.mtimeMs + 2000 < startedAt) return null;

      const last = snap.getLastEntry();
      if (!last || isCanceledTranscriptEntry(last) || isCompletedPlannerResponse(last)) {
        return null;
      }

      const entries = snap.getEntries256k();
      if (entries.length === 0) return null;

      let explicitQuotaError = null;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i];
        if (!entry) continue;
        if (entry.type === 'USER_INPUT' || entry.type === 'PLANNER_RESPONSE') {
          break;
        }
        const entryTs = entry.created_at ? Date.parse(entry.created_at) : NaN;
        if (startedAt > 0 && Number.isFinite(entryTs) && entryTs + 2000 < startedAt) {
          break;
        }
        const rawText = [entry.error, entry.content].filter((v) => typeof v === 'string' && v).join('\n');
        if (!rawText) continue;
        if (/\bis low on quota\b/i.test(rawText) && !ANTIGRAVITY_QUOTA_ERROR_RE.test(rawText)) {
          continue;
        }
        const isHardQuotaError =
          (entry.type === 'SYSTEM_MESSAGE' && ANTIGRAVITY_QUOTA_ERROR_RE.test(rawText)) ||
          (String(entry.status || '').trim().toUpperCase() === 'ERROR' &&
            ANTIGRAVITY_QUOTA_ERROR_RE.test(rawText));
        if (isHardQuotaError) {
          explicitQuotaError = {
            kind: 'quota',
            summary: formatDetectedQuotaSummary(rawText),
          };
          break;
        }
      }

      const dbRow = readAntigravityConversationSummary(
        session?.rawSessionId,
        session?.transcriptPath || filePath,
        roundDbConnections,
      );
      const dbStatus = String(dbRow?.status || '').trim().toUpperCase();

      if (explicitQuotaError) {
        if (dbStatus === 'CASCADE_RUN_STATUS_RUNNING' && quietMs < 15_000) {
          return null;
        }
        if (dbStatus === 'CASCADE_RUN_STATUS_IDLE' || quietMs >= 15_000) {
          return explicitQuotaError;
        }
      }

      if (dbRow && dbStatus === 'CASCADE_RUN_STATUS_IDLE') {
        const stepCount = Number(dbRow.step_count);
        if (
          typeof last.step_index === 'number' &&
          Number.isFinite(stepCount) &&
          stepCount > last.step_index + 1
        ) {
          return {
            kind: 'model_error',
            summary: '模型调用异常或已达额度上限，请检查 Antigravity',
          };
        }
      }

      return null;
    } catch {
      return null;
    }
  }

  function detectTranscriptCanceled(snap, session, now) {
    try {
      const idleSinceUpdate = now - (Number(session?.updatedAt) || 0);
      if (idleSinceUpdate < 2000) return false;
      const startedAt = Number(session?.startedAt) || 0;
      if (startedAt > 0 && snap.stat.mtimeMs + 2000 < startedAt) return false;
      const last = snap.getLastEntry();
      return isCanceledTranscriptEntry(last);
    } catch {
      return false;
    }
  }

  function detectPendingToolApproval(snap, now) {
    try {
      const quietMs = now - snap.stat.mtimeMs;
      if (quietMs < 3_000 || quietMs > 30 * 60 * 1000) return null;

      const last = snap.getLastEntry();
      if (!last || isCanceledTranscriptEntry(last)) return null;
      if (last.type === 'USER_INPUT' || isCompletedPlannerResponse(last)) return null;

      const entries = snap.getEntries256k();
      if (entries.length === 0) return null;

      let plannerIdx = -1;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i];
        if (isCanceledTranscriptEntry(entry) || entry.type === 'USER_INPUT') {
          return null;
        }
        if (entry.type === 'PLANNER_RESPONSE') {
          plannerIdx = i;
          break;
        }
      }
      if (plannerIdx < 0) return null;

      const planner = entries[plannerIdx];
      if (!Array.isArray(planner.tool_calls) || planner.tool_calls.length === 0) {
        return null;
      }

      let completedToolResults = 0;
      for (let i = plannerIdx + 1; i < entries.length; i += 1) {
        const entry = entries[i];
        if (entry.type === 'SYSTEM_MESSAGE') continue;
        completedToolResults += 1;
      }

      if (completedToolResults >= planner.tool_calls.length) {
        return null;
      }

      const tc = pickPendingToolCall(planner.tool_calls, completedToolResults);
      if (!tc) return null;

      return formatToolApprovalDetail(tc);
    } catch {
      return null;
    }
  }

  function readAntigravityLastUserViewMs(sessionId, transcriptPath = '') {
    const candidates = resolveAnnotationCandidatePaths(sessionId, transcriptPath);
    for (const filePath of candidates) {
      try {
        if (!fs.existsSync(filePath)) continue;
        const text = fs.readFileSync(filePath, 'utf8');
        const block = text.match(/\blast_user_view_time\s*:\s*\{([^}]*)\}/);
        if (!block) continue;
        const secMatch = block[1].match(/\bseconds\s*:\s*(\d+)/);
        if (!secMatch) continue;
        const seconds = Number(secMatch[1]);
        const nanosMatch = block[1].match(/\bnanos\s*:\s*(\d+)/);
        const nanos = nanosMatch ? Number(nanosMatch[1]) : 0;
        if (Number.isFinite(seconds) && seconds > 0) {
          return seconds * 1000 + Math.floor((Number.isFinite(nanos) ? nanos : 0) / 1e6);
        }
      } catch {
        // ignore unreadable annotation file
      }
    }
    return 0;
  }

  function reconcileStaleRunningSessions() {
    const roundDbConnections = new Map();
    const activeTranscriptPaths = new Set();
    const activeSessionIds = new Set();
    try {
      const sessions = store.listSessions({ view: 'flat' });
      const now = Date.now();
      let changed = 0;
      const localHost = getEffectiveHostAlias();

      for (const s of sessions) {
        if (s.host !== localHost) {
          if (s.status === 'running') {
            const updatedAt = Number(s.updatedAt) || 0;
            const idleSinceUpdate = now - updatedAt;
            if (idleSinceUpdate > remoteStaleRunningMs) {
              const res = store.ingestEvent(
                {
                  tool: s.tool,
                  host: s.host,
                  hostOs: s.hostOs,
                  sessionId: s.rawSessionId,
                  event: 'stale_reconcile',
                  status: 'idle',
                  title: s.title,
                  summary: s.summary,
                  cwd: s.cwd,
                  transcriptPath: s.transcriptPath,
                  timestamp: updatedAt > 0 ? updatedAt + 1 : now,
                },
                { host: s.host, hostOs: s.hostOs },
              );
              if (res?.changed) {
                changed += 1;
              }
            }
          }
          continue;
        }

        // Auto-mark unread completed/error Antigravity sessions as read once viewed in the tool
        if (
          s.unread &&
          (s.status === 'completed' || s.status === 'error') &&
          (s.tool === 'antigravity' || s.tool === 'agy')
        ) {
          const lastViewMs = readAntigravityLastUserViewMs(s.rawSessionId, s.transcriptPath);
          const refMs = Number(s.completedAt) || Number(s.updatedAt) || 0;
          if (refMs > 0 && lastViewMs > refMs) {
            const updated = store.markRead(s.id);
            if (updated) {
              upstreamForwarder.forwardMarkRead(updated.id);
              changed += 1;
            }
          }
          continue;
        }

        if (s.status !== 'running' && s.status !== 'idle' && s.status !== 'waiting_input') continue;
        if (s.tool === 'codex') continue;
        const idleSinceUpdate = now - (Number(s.updatedAt) || 0);

        if (s.transcriptPath && typeof s.transcriptPath === 'string') {
          const targetPath = resolveCompactTranscriptPath(s.transcriptPath);
          const snap = targetPath ? getTranscriptSnapshot(targetPath) : null;
          if (snap) {
            activeTranscriptPaths.add(targetPath);
            if (s.rawSessionId) activeSessionIds.add(s.rawSessionId);

            // 0) Immediately reconcile manually canceled Antigravity/agy sessions
            if (
              (s.status === 'running' || s.status === 'waiting_input') &&
              (s.tool === 'antigravity' || s.tool === 'agy') &&
              detectTranscriptCanceled(snap, s, now)
            ) {
              const res = store.ingestEvent(
                {
                  tool: s.tool,
                  host: s.host,
                  hostOs: s.hostOs,
                  sessionId: s.rawSessionId,
                  event: 'session_canceled',
                  status: 'idle',
                  title: s.title,
                  summary: s.summary,
                  cwd: s.cwd,
                  transcriptPath: s.transcriptPath,
                  timestamp: now,
                },
                { host: s.host, hostOs: s.hostOs },
              );
              if (res) upstreamForwarder.forwardSessionResult(res);
              changed += 1;
              continue;
            }

            // 0.5) Detect Antigravity/agy quota limit or model error termination
            if (
              s.status === 'running' &&
              (s.tool === 'antigravity' || s.tool === 'agy')
            ) {
              const detectedError = detectAntigravitySessionError(snap, targetPath, s, now, roundDbConnections);
              if (detectedError) {
                const res = store.ingestEvent(
                  {
                    tool: s.tool,
                    host: s.host,
                    hostOs: s.hostOs,
                    sessionId: s.rawSessionId,
                    event: 'antigravity_error_detected',
                    status: 'error',
                    title: s.title,
                    summary: detectedError.summary,
                    cwd: s.cwd,
                    transcriptPath: s.transcriptPath,
                    timestamp: now,
                    meta: { errorKind: detectedError.kind },
                  },
                  { host: s.host, hostOs: s.hostOs },
                );
                if (res) {
                  handleIngestedResult(res);
                }
                continue;
              }
            }

            // 1) Detect pending Antigravity interactive prompt (ask_question / ask_custom_permission)
            if (
              (s.status === 'running' || s.status === 'idle') &&
              (s.tool === 'antigravity' || s.tool === 'agy')
            ) {
              const pendingApproval = detectPendingToolApproval(snap, now);
              if (pendingApproval) {
                const res = store.ingestEvent(
                  {
                    tool: s.tool,
                    host: s.host,
                    hostOs: s.hostOs,
                    sessionId: s.rawSessionId,
                    event: 'antigravity_approval_detected',
                    status: 'waiting_input',
                    title: s.title,
                    summary: pendingApproval.summary,
                    cwd: s.cwd,
                    transcriptPath: s.transcriptPath,
                    timestamp: now,
                  },
                  { host: s.host, hostOs: s.hostOs },
                );
                if (res) {
                  handleIngestedResult(res);
                }
                continue;
              }
            }

            // 1.5) Recover Antigravity/agy sessions previously marked idle by stale_reconcile if a Swarm worker or subagent is still active
            if (
              s.status === 'idle' &&
              s.lastEventType === 'stale_reconcile' &&
              (s.tool === 'antigravity' || s.tool === 'agy')
            ) {
              try {
                const last = snap.getLastEntry();
                if (
                  !isCanceledTranscriptEntry(last) &&
                  !isCompletedPlannerResponse(last) &&
                  inspectPendingBackgroundActivity(targetPath, {
                    entries: snap.getEntries128k(),
                    lastEntry: last,
                    now,
                  }).hasActiveChild
                ) {
                  const res = store.ingestEvent(
                    {
                      tool: s.tool,
                      host: s.host,
                      hostOs: s.hostOs,
                      sessionId: s.rawSessionId,
                      event: 'running_heartbeat',
                      status: 'running',
                      title: s.title,
                      summary: s.summary,
                      cwd: s.cwd,
                      transcriptPath: s.transcriptPath,
                      timestamp: now,
                    },
                    { host: s.host, hostOs: s.hostOs },
                  );
                  if (res) {
                    upstreamForwarder.forwardSessionResult(res);
                    changed += 1;
                  }
                }
              } catch {
                // ignore recovery errors
              }
              continue;
            }

            if (s.status !== 'running') continue;

            // 2) Reconcile stale running sessions (while protecting active background tasks & Swarm workers)
            let isStale = false;
            try {
              const quietMs = now - snap.stat.mtimeMs;
              const last = snap.getLastEntry();
              const { hasPendingTask, hasActiveChild } = inspectPendingBackgroundActivity(targetPath, {
                entries: snap.getEntries128k(),
                lastEntry: last,
                now,
              });
              if (hasActiveChild) {
                isStale = false;
              } else if (hasPendingTask) {
                const startedAt = Number(s.startedAt) || 0;
                const elapsedSinceStart = startedAt > 0 ? now - startedAt : idleSinceUpdate;
                const staleByQuietAndRuntime =
                  quietMs > 30 * 60 * 1000 &&
                  (s.lastEventType === 'running_heartbeat'
                    ? elapsedSinceStart > 30 * 60 * 1000
                    : idleSinceUpdate > 30 * 60 * 1000);
                if (staleByQuietAndRuntime) {
                  isStale = true;
                }
              } else if (quietMs > 90_000 && idleSinceUpdate > 90_000) {
                isStale = true;
              } else if (
                (s.tool === 'antigravity' || s.tool === 'agy') &&
                quietMs >= 15_000 &&
                idleSinceUpdate >= 15_000
              ) {
                const startedAt = Number(s.startedAt) || 0;
                const notFromPreviousTurn = !(startedAt > 0 && snap.stat.mtimeMs + 2000 < startedAt);
                if (notFromPreviousTurn && isCompletedPlannerResponse(last)) {
                  isStale = true;
                }
              }
            } catch {
              // ignore stat failure
            }
            if (isStale) {
              const res = store.ingestEvent(
                {
                  tool: s.tool,
                  host: s.host,
                  hostOs: s.hostOs,
                  sessionId: s.rawSessionId,
                  event: 'stale_reconcile',
                  status: 'idle',
                  title: s.title,
                  summary: s.summary,
                  cwd: s.cwd,
                  transcriptPath: s.transcriptPath,
                  timestamp: now,
                },
                { host: s.host, hostOs: s.hostOs },
              );
              if (res) upstreamForwarder.forwardSessionResult(res);
              changed += 1;
            } else if (idleSinceUpdate >= runningKeepaliveMs) {
              const res = store.ingestEvent(
                {
                  tool: s.tool,
                  host: s.host,
                  hostOs: s.hostOs,
                  sessionId: s.rawSessionId,
                  event: 'running_heartbeat',
                  status: 'running',
                  title: s.title,
                  summary: s.summary,
                  cwd: s.cwd,
                  transcriptPath: s.transcriptPath,
                  timestamp: now,
                },
                { host: s.host, hostOs: s.hostOs },
              );
              if (res) upstreamForwarder.forwardSessionResult(res);
            }
            continue;
          }
        }

        if (s.status === 'running' && idleSinceUpdate > 30 * 60 * 1000) {
          const res = store.ingestEvent(
            {
              tool: s.tool,
              host: s.host,
              hostOs: s.hostOs,
              sessionId: s.rawSessionId,
              event: 'stale_reconcile',
              status: 'idle',
              title: s.title,
              summary: s.summary,
              cwd: s.cwd,
              transcriptPath: s.transcriptPath,
              timestamp: now,
            },
            { host: s.host, hostOs: s.hostOs },
          );
          if (res) upstreamForwarder.forwardSessionResult(res);
          changed += 1;
        }
      }

      if (changed > 0) {
        broadcast('state_change', { reason: 'stale_reconcile', ...buildSnapshot() });
      }
    } catch {
      // ignore reconciler errors
    } finally {
      for (const db of roundDbConnections.values()) {
        try {
          db.close();
        } catch {
          // ignore close error
        }
      }
      // Evict cache entries for sessions no longer active in this round
      for (const key of transcriptCache.keys()) {
        if (!activeTranscriptPaths.has(key)) {
          transcriptCache.delete(key);
        }
      }
      for (const key of summaryDbCache.keys()) {
        const sepIdx = key.lastIndexOf('\0');
        const sid = sepIdx >= 0 ? key.slice(sepIdx + 1) : '';
        if (!activeSessionIds.has(sid)) {
          summaryDbCache.delete(key);
        }
      }
    }
  }

  return {
    reconcileStaleRunningSessions,
    clearCaches() {
      transcriptCache.clear();
      summaryDbCache.clear();
    },
  };
}
