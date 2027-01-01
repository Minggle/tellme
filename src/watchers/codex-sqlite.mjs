import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeEvent } from '../protocol.mjs';

const RECENT_INITIAL_WINDOW_MS = 10 * 60 * 1000;
const ACTIVE_WRITE_WINDOW_MS = 5000;
const COMPLETED_ANTI_REGRESSION_GRACE_MS = 2000;
const DEFAULT_STALE_RUNNING_MS = 10 * 60 * 1000;
const DEFAULT_ACTIVE_TURN_STALE_MS = 30 * 60 * 1000;
const TERMINAL_EVENT_GRACE_MS = 5000;
const ROLLOUT_TAIL_BYTES = 64 * 1024;

function isBusyError(err) {
  const msg = String(err?.message || err || '');
  return (
    err?.code === 'ERR_SQLITE_ERROR' &&
    (/SQLITE_BUSY|database is locked/i.test(msg))
  ) || /SQLITE_BUSY|database is locked/i.test(msg);
}

function getRolloutMtimeMs(rolloutPath) {
  if (!rolloutPath || typeof rolloutPath !== 'string') return 0;
  try {
    const stat = fs.statSync(rolloutPath);
    return Number(stat.mtimeMs) || 0;
  } catch {
    return 0;
  }
}

export function readRolloutModelInfo(rolloutPath) {
  if (!rolloutPath || typeof rolloutPath !== 'string') {
    return { model: '', reasoningEffort: '' };
  }
  let fd;
  try {
    fd = fs.openSync(rolloutPath, 'r');
    const stat = fs.fstatSync(fd);
    const size = Number(stat.size) || 0;
    if (size <= 0) return { model: '', reasoningEffort: '' };

    const readLen = Math.min(size, ROLLOUT_TAIL_BYTES);
    const offset = size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, offset);
    if (bytesRead <= 0) return { model: '', reasoningEffort: '' };

    const text = buf.toString('utf8', 0, bytesRead);
    const lines = text.split(/\r?\n/);
    const startIdx = offset > 0 ? 1 : 0;

    for (let i = lines.length - 1; i >= startIdx; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== 'object') continue;
      if (String(entry.type || '').toLowerCase() === 'turn_context') {
        const p = entry.payload || {};
        const model = String(p.model ?? '').trim();
        const effort = String(
          p.effort ??
            p.reasoning_effort ??
            p.reasoningEffort ??
            p.collaboration_mode?.settings?.reasoning_effort ??
            '',
        ).trim();
        if (model || effort) {
          return { model, reasoningEffort: effort };
        }
      }
    }
  } catch {
    return { model: '', reasoningEffort: '' };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
  return { model: '', reasoningEffort: '' };
}

export function inspectRolloutTurnState(rolloutPath) {
  if (!rolloutPath || typeof rolloutPath !== 'string') return 'unknown';
  let fd;
  try {
    fd = fs.openSync(rolloutPath, 'r');
    const stat = fs.fstatSync(fd);
    const size = Number(stat.size) || 0;
    if (size <= 0) return 'unknown';

    const readLen = Math.min(size, ROLLOUT_TAIL_BYTES);
    const offset = size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, offset);
    if (bytesRead <= 0) return 'unknown';

    const text = buf.toString('utf8', 0, bytesRead);
    const lines = text.split(/\r?\n/);
    // If we started mid-file, the first line may be truncated
    const startIdx = offset > 0 ? 1 : 0;

    for (let i = lines.length - 1; i >= startIdx; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== 'object') continue;

      const entryType = String(entry.type || '').toLowerCase();
      const payloadType = String(entry.payload?.type || '').toLowerCase();

      if (entryType === 'event_msg') {
        if (
          payloadType === 'task_complete' ||
          payloadType === 'turn_complete' ||
          payloadType === 'agent-turn-complete' ||
          payloadType === 'turn_ended'
        ) {
          return 'completed';
        }
        if (
          payloadType === 'turn_aborted' ||
          payloadType === 'task_aborted' ||
          payloadType === 'turn_cancelled' ||
          payloadType === 'turn_canceled'
        ) {
          return 'aborted';
        }
        if (
          payloadType === 'task_started' ||
          payloadType === 'turn_started' ||
          payloadType === 'user_message' ||
          payloadType === 'agent_reasoning' ||
          payloadType === 'agent_message' ||
          payloadType === 'item_started' ||
          payloadType === 'item_completed' ||
          payloadType === 'exec_command_begin' ||
          payloadType === 'exec_command_end' ||
          payloadType === 'mcp_tool_call_begin' ||
          payloadType === 'mcp_tool_call_end' ||
          payloadType === 'patch_apply_begin' ||
          payloadType === 'patch_apply_end'
        ) {
          return 'active';
        }
      } else if (
        entryType === 'turn_context' ||
        entryType === 'response_item' ||
        entryType === 'token_usage_record'
      ) {
        return 'active';
      }
    }
  } catch {
    return 'unknown';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
  return 'unknown';
}

const SESSION_INDEX_TAIL_BYTES = 256 * 1024;

function readSessionIndexTitlesCached(dbPath, cacheSlot) {
  const indexPath = path.join(path.dirname(dbPath), 'session_index.jsonl');
  let stat;
  try {
    stat = fs.statSync(indexPath);
  } catch {
    cacheSlot.indexPath = '';
    cacheSlot.sig = '';
    cacheSlot.map = new Map();
    return cacheSlot.map;
  }

  const sig = `${stat.mtimeMs}:${stat.size}:${stat.ino || 0}`;
  if (cacheSlot.indexPath === indexPath && cacheSlot.sig === sig && cacheSlot.map) {
    return cacheSlot.map;
  }

  const map = new Map();
  let fd;
  try {
    fd = fs.openSync(indexPath, 'r');
    const size = Number(stat.size) || 0;
    if (size > 0) {
      const readLen = Math.min(size, SESSION_INDEX_TAIL_BYTES);
      const offset = size - readLen;
      const buf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, offset);
      if (bytesRead > 0) {
        const raw = buf.toString('utf8', 0, bytesRead);
        const lines = raw.split(/\r?\n/);
        const startIdx = offset > 0 ? 1 : 0;
        for (let i = startIdx; i < lines.length; i += 1) {
          const line = lines[i].trim();
          if (!line) continue;
          try {
            const entry = JSON.parse(line);
            if (entry?.id && entry?.thread_name) {
              map.set(String(entry.id), String(entry.thread_name));
            }
          } catch {
            // Ignore malformed JSONL line
          }
        }
      }
    }
  } catch {
    // Ignore unreadable index
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }

  cacheSlot.indexPath = indexPath;
  cacheSlot.sig = sig;
  cacheSlot.map = map;
  return map;
}

function pickThreadTitle(row, indexTitles) {
  const fromIndex = indexTitles.get(String(row.id)) || '';
  const candidates = [row.name, row.title, fromIndex, row.first_user_message];
  let sessionName = '';
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim()) {
      const cleaned = cand.trim().replace(/\s+/g, ' ');
      sessionName = cleaned.length > 60 ? `${cleaned.slice(0, 59)}…` : cleaned;
      break;
    }
  }
  const project = row.cwd ? path.basename(String(row.cwd)) : '';
  if (project && sessionName && !sessionName.startsWith('【') && sessionName.toLowerCase() !== project.toLowerCase()) {
    return `【${project}】${sessionName}`;
  }
  return sessionName || (project ? `【${project}】` : 'Codex');
}

function toTimestampMs(row) {
  if (row.updated_at_ms !== undefined && row.updated_at_ms !== null) {
    const ms = Number(row.updated_at_ms);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  if (row.updated_at !== undefined && row.updated_at !== null) {
    const sec = Number(row.updated_at);
    if (Number.isFinite(sec) && sec > 0) return sec < 1e12 ? sec * 1000 : sec;
  }
  if (row.created_at_ms !== undefined && row.created_at_ms !== null) {
    const ms = Number(row.created_at_ms);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return Date.now();
}

export function createCodexSqliteWatcher(options = {}) {
  const {
    store,
    config = {},
    dbPath = options.dbPath || config?.watchers?.codexSqlitePath || '',
    pollMs = Number(options.pollMs || config?.watchers?.codexPollMs) || 2500,
    staleRunningMs = Number(options.staleRunningMs || config?.watchers?.codexStaleRunningMs) || DEFAULT_STALE_RUNNING_MS,
    activeTurnStaleRunningMs =
      Number(options.activeTurnStaleRunningMs || config?.watchers?.codexActiveTurnStaleRunningMs) ||
      Math.max(
        (Number(options.staleRunningMs || config?.watchers?.codexStaleRunningMs) || DEFAULT_STALE_RUNNING_MS) * 3,
        DEFAULT_ACTIVE_TURN_STALE_MS,
      ),
    host = options.host || config?.hostAlias,
    getHostAlias,
    hostOs = options.hostOs || config?.os || process.platform,
    onEvent,
  } = options;

  const resolveHost = () => {
    if (typeof getHostAlias === 'function') {
      const val = String(getHostAlias() || '').trim();
      if (val) return val;
    }
    return host;
  };

  const sessionIndexCache = { indexPath: '', sig: '', map: new Map() };

  let timer = null;
  let running = false;
  let initialized = false;
  let watermarkMs = 0;

  const status = {
    name: 'codex-sqlite',
    enabled: Boolean(config?.watchers?.codexSqlite ?? true),
    status: 'idle',
    dbPath,
    lastPollAt: null,
    watermarkMs: 0,
    error: null,
  };

  function resolveColumns(db) {
    const cols = new Set();
    const info = db.prepare('PRAGMA table_info(threads)').all();
    for (const row of info) {
      if (row?.name) cols.add(String(row.name));
    }
    return cols;
  }

  function ingestRow(row, indexTitles, { isInitialRecent = false } = {}) {
    if (!store) return null;
    const currentHost = resolveHost();
    const rowTs = toTimestampMs(row);
    const title = pickThreadTitle(row, indexTitles);
    const cwd = row.cwd ? String(row.cwd) : '';
    const rolloutPath = row.rollout_path ? String(row.rollout_path) : '';
    const rolloutMtimeMs = getRolloutMtimeMs(rolloutPath);
    const rolloutModel = readRolloutModelInfo(rolloutPath);
    const model = String(rolloutModel.model || row.model || '').trim();
    const reasoningEffort = String(rolloutModel.reasoningEffort || '').trim();
    const now = Date.now();

    const probeNormalized = normalizeEvent(
      {
        tool: 'codex',
        host: currentHost,
        hostOs,
        sessionId: String(row.id),
        event: 'thread-active',
        title,
        cwd,
        transcriptPath: rolloutPath,
        timestamp: rowTs,
      },
      { host: currentHost, hostOs },
    );

    const existing = store.getSession(probeNormalized.id);

    // Anti-regression invariant: never overwrite a completed session back to running
    // unless the rollout file was genuinely modified significantly after completion.
    const isCompletedLocked =
      existing &&
      existing.status === 'completed' &&
      rolloutMtimeMs <= (Number(existing.completedAt) || 0) + COMPLETED_ANTI_REGRESSION_GRACE_MS;

    const isActivelyWriting =
      !isInitialRecent &&
      !isCompletedLocked &&
      ((rolloutMtimeMs > 0 && now - rolloutMtimeMs <= ACTIVE_WRITE_WINDOW_MS) ||
        (!rolloutPath && now - rowTs <= ACTIVE_WRITE_WINDOW_MS));

    let payload;
    if (isInitialRecent) {
      payload = existing
        ? {
            tool: 'codex',
            host: currentHost,
            hostOs,
            sessionId: String(row.id),
            metadataOnly: true,
            title,
            cwd,
            transcriptPath: rolloutPath,
            timestamp: rowTs,
          }
        : {
            tool: 'codex',
            host: currentHost,
            hostOs,
            sessionId: String(row.id),
            event: 'idle',
            status: 'idle',
            title,
            cwd,
            transcriptPath: rolloutPath,
            timestamp: rowTs,
          };
    } else if (isCompletedLocked || !isActivelyWriting) {
      payload = {
        tool: 'codex',
        host: currentHost,
        hostOs,
        sessionId: String(row.id),
        metadataOnly: true,
        title,
        cwd,
        transcriptPath: rolloutPath,
        timestamp: rowTs,
      };
    } else {
      payload = {
        tool: 'codex',
        host: currentHost,
        hostOs,
        sessionId: String(row.id),
        event: 'thread-active',
        status: 'running',
        title,
        cwd,
        transcriptPath: rolloutPath,
        timestamp: Math.max(rowTs, rolloutMtimeMs || 0),
      };
    }

    if (model) payload.model = model;
    if (reasoningEffort) payload.reasoningEffort = reasoningEffort;

    const result = store.ingestEvent(payload, { host: currentHost, hostOs });
    if (result && typeof onEvent === 'function' && result.changed) {
      onEvent(result);
    }
    return result;
  }

  function pollOnce() {
    status.lastPollAt = Date.now();
    if (!dbPath || !fs.existsSync(dbPath)) {
      status.status = 'missing';
      status.error = null;
      return { polled: false, reason: 'missing', ingested: 0 };
    }

    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const cols = resolveColumns(db);
      if (!cols.has('id')) {
        status.status = 'invalid_schema';
        return { polled: false, reason: 'missing_threads_table', ingested: 0 };
      }

      const selectCols = [
        'id',
        cols.has('rollout_path') ? 'rollout_path' : "'' AS rollout_path",
        cols.has('cwd') ? 'cwd' : "'' AS cwd",
        cols.has('title') ? 'title' : "'' AS title",
        cols.has('first_user_message') ? 'first_user_message' : "'' AS first_user_message",
        cols.has('name') ? 'name' : "'' AS name",
        cols.has('model') ? 'model' : "'' AS model",
        cols.has('updated_at') ? 'updated_at' : 'NULL AS updated_at',
        cols.has('updated_at_ms') ? 'updated_at_ms' : 'NULL AS updated_at_ms',
        cols.has('created_at_ms') ? 'created_at_ms' : 'NULL AS created_at_ms',
        cols.has('archived') ? 'archived' : '0 AS archived',
      ].join(', ');

      const tsExpr =
        cols.has('updated_at_ms') && cols.has('updated_at')
          ? 'COALESCE(updated_at_ms, updated_at * 1000)'
          : cols.has('updated_at_ms')
            ? 'updated_at_ms'
            : cols.has('updated_at')
              ? 'updated_at * 1000'
              : 'created_at_ms';
      const archivedWhere = cols.has('archived') ? 'archived = 0' : '1 = 1';

      const indexTitles = readSessionIndexTitlesCached(dbPath, sessionIndexCache);
      let ingested = 0;

      if (!initialized) {
        const persistedWatermark = store?.getState?.('watcher:codex_watermark_ms', null);
        const maxRow = db
          .prepare(`SELECT MAX(${tsExpr}) AS maxTs FROM threads WHERE ${archivedWhere}`)
          .get();
        const maxTs = Number(maxRow?.maxTs) || 0;

        if (typeof persistedWatermark === 'number' && persistedWatermark > 0) {
          watermarkMs = Math.max(persistedWatermark, maxTs);
        } else {
          watermarkMs = maxTs;
          const recentCutoff = Date.now() - RECENT_INITIAL_WINDOW_MS;
          const recentRows = db
            .prepare(
              `SELECT ${selectCols} FROM threads
               WHERE ${archivedWhere} AND ${tsExpr} >= ?
               ORDER BY ${tsExpr} ASC
               LIMIT 20`,
            )
            .all(recentCutoff);
          for (const row of recentRows) {
            const res = ingestRow(row, indexTitles, { isInitialRecent: true });
            if (res) ingested += 1;
          }
        }

        initialized = true;
        status.watermarkMs = watermarkMs;
        store?.setState?.('watcher:codex_watermark_ms', watermarkMs);
        status.status = 'watching';
        status.error = null;
        return { polled: true, initial: true, watermarkMs, ingested };
      }

      const rows = db
        .prepare(
          `SELECT ${selectCols} FROM threads
           WHERE ${archivedWhere} AND ${tsExpr} > ?
           ORDER BY ${tsExpr} ASC
           LIMIT 50`,
        )
        .all(watermarkMs);

      for (const row of rows) {
        const rowTs = toTimestampMs(row);
        if (rowTs > watermarkMs) {
          watermarkMs = rowTs;
        }
        const res = ingestRow(row, indexTitles, { isInitialRecent: false });
        if (res) ingested += 1;
      }

      if (rows.length > 0) {
        status.watermarkMs = watermarkMs;
        store?.setState?.('watcher:codex_watermark_ms', watermarkMs);
      }

      // Reconcile stale running Codex sessions (e.g. force-quit without turn-ended)
      reconcileStaleRunning();

      status.status = 'watching';
      status.error = null;
      return { polled: true, initial: false, watermarkMs, ingested };
    } catch (err) {
      if (isBusyError(err)) {
        status.status = 'busy_retry';
        status.error = err.message;
        return { polled: false, reason: 'busy', ingested: 0 };
      }
      status.status = 'error';
      status.error = err?.message || String(err);
      return { polled: false, reason: 'error', error: status.error, ingested: 0 };
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore close error
        }
      }
    }
  }

  function reconcileStaleRunning() {
    if (!store || typeof store.listSessions !== 'function') return;
    const now = Date.now();
    const codexSessions = store.listSessions({ tool: 'codex', host: resolveHost() });
    for (const sess of codexSessions) {
      const rolloutMtime = getRolloutMtimeMs(sess.transcriptPath);
      const lastActivity =
        sess.lastEventType === 'thread-active-recovered' && rolloutMtime > 0
          ? rolloutMtime
          : Math.max(Number(sess.updatedAt) || 0, rolloutMtime || 0);

      // If an idle session resumes writing to its rollout file (e.g. after reconnect)
      // before SQLite threads.updated_at flushes, or was prematurely marked idle by
      // stale_reconcile while its rollout turn is still active, bring it back to running.
      if (sess.status === 'idle') {
        const resumedWrite =
          rolloutMtime > (Number(sess.updatedAt) || 0) &&
          now - rolloutMtime <= ACTIVE_WRITE_WINDOW_MS;
        const recoveredFromStale =
          sess.lastEventType === 'stale_reconcile' &&
          rolloutMtime > 0 &&
          now - rolloutMtime < activeTurnStaleRunningMs;
        if (
          (resumedWrite || recoveredFromStale) &&
          inspectRolloutTurnState(sess.transcriptPath) === 'active'
        ) {
          const res = store.ingestEvent(
            {
              tool: 'codex',
              host: sess.host,
              hostOs: sess.hostOs,
              sessionId: sess.rawSessionId,
              event: resumedWrite ? 'thread-active' : 'thread-active-recovered',
              status: 'running',
              title: sess.title,
              cwd: sess.cwd,
              transcriptPath: sess.transcriptPath,
              timestamp: resumedWrite
                ? rolloutMtime
                : Math.max(rolloutMtime, (Number(sess.updatedAt) || 0) + 1),
            },
            { host: sess.host, hostOs: sess.hostOs },
          );
          if (res && res.changed && typeof onEvent === 'function') {
            onEvent(res);
          }
        }
        continue;
      }

      if (sess.status !== 'running') continue;

      const rolloutState = inspectRolloutTurnState(sess.transcriptPath);

      if (rolloutState === 'aborted' && lastActivity > 0 && now - lastActivity >= TERMINAL_EVENT_GRACE_MS) {
        const res = store.ingestEvent(
          {
            tool: 'codex',
            host: sess.host,
            hostOs: sess.hostOs,
            sessionId: sess.rawSessionId,
            event: 'session_idle',
            status: 'idle',
            title: sess.title,
            cwd: sess.cwd,
            transcriptPath: sess.transcriptPath,
            timestamp: now,
          },
          { host: sess.host, hostOs: sess.hostOs },
        );
        if (res && res.changed && typeof onEvent === 'function') {
          onEvent(res);
        }
        continue;
      }

      if (rolloutState === 'completed' && lastActivity > 0 && now - lastActivity >= TERMINAL_EVENT_GRACE_MS) {
        const res = store.ingestEvent(
          {
            tool: 'codex',
            host: sess.host,
            hostOs: sess.hostOs,
            sessionId: sess.rawSessionId,
            event: 'turn-ended',
            status: 'completed',
            title: sess.title,
            cwd: sess.cwd,
            transcriptPath: sess.transcriptPath,
            timestamp: now,
          },
          { host: sess.host, hostOs: sess.hostOs },
        );
        if (res && res.changed && typeof onEvent === 'function') {
          onEvent(res);
        }
        continue;
      }

      const effectiveStaleMs =
        rolloutState === 'active' ? activeTurnStaleRunningMs : staleRunningMs;

      if (lastActivity > 0 && now - lastActivity >= effectiveStaleMs) {
        const res = store.ingestEvent(
          {
            tool: 'codex',
            host: sess.host,
            hostOs: sess.hostOs,
            sessionId: sess.rawSessionId,
            event: 'session_idle',
            status: 'idle',
            title: sess.title,
            cwd: sess.cwd,
            transcriptPath: sess.transcriptPath,
            timestamp: now,
          },
          { host: sess.host, hostOs: sess.hostOs },
        );
        if (res && res.changed && typeof onEvent === 'function') {
          onEvent(res);
        }
      }
    }
  }

  function start() {
    if (running || !status.enabled) return;
    running = true;
    pollOnce();
    timer = setInterval(() => {
      if (running) pollOnce();
    }, Math.max(500, pollMs));
    timer.unref?.();
  }

  function stop() {
    running = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (status.status === 'watching') {
      status.status = 'stopped';
    }
  }

  function getStatus() {
    return { ...status };
  }

  return {
    start,
    stop,
    pollOnce,
    getStatus,
  };
}
