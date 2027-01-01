import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  TOOL_META,
  computeCounts,
  normalizeEvent,
  sortSessionsFlat,
} from './protocol.mjs';

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 3000;

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  raw_session_id TEXT NOT NULL,
  host TEXT NOT NULL,
  host_os TEXT NOT NULL DEFAULT 'unknown',
  tool TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  cwd TEXT NOT NULL DEFAULT '',
  transcript_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  unread INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER,
  completed_at INTEGER,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_event_type TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE(host, tool, raw_session_id)
);

CREATE INDEX IF NOT EXISTS idx_sessions_host_tool ON sessions(host, tool);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  host TEXT NOT NULL,
  tool TEXT NOT NULL,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events(session_id, seq DESC);

CREATE TABLE IF NOT EXISTS app_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

const MAX_EVENTS_RETENTION = 2000;

function safeJsonParse(str, fallback = {}) {
  if (typeof str !== 'string' || !str) return fallback;
  try {
    const parsed = JSON.parse(str);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function rowToSession(row) {
  if (!row) return null;
  return {
    id: row.id,
    rawSessionId: row.raw_session_id,
    host: row.host,
    hostOs: row.host_os,
    tool: row.tool,
    title: row.title,
    summary: row.summary,
    cwd: row.cwd,
    transcriptPath: row.transcript_path,
    status: row.status,
    unread: Boolean(row.unread),
    startedAt: row.started_at ?? null,
    completedAt: row.completed_at ?? null,
    updatedAt: row.updated_at,
    createdAt: row.created_at,
    lastEventType: row.last_event_type,
    meta: safeJsonParse(row.meta_json, {}),
  };
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function isGenericTitle(title, fromCwd, fromTool) {
  const t = nonEmpty(title);
  if (!t) return true;
  const lower = t.toLowerCase();
  if (fromCwd && (lower === fromCwd.toLowerCase() || lower === `【${fromCwd.toLowerCase()}】`)) {
    return true;
  }
  if (fromTool && lower === fromTool.toLowerCase()) {
    return true;
  }
  return false;
}

function resolveTitle({ eventTitle, existingTitle, cwd, tool }) {
  const fromCwd = cwd ? path.basename(cwd) : '';
  const fromTool = TOOL_META[tool]?.label || tool;
  const incoming = nonEmpty(eventTitle);
  const existing = nonEmpty(existingTitle);
  // Never downgrade a specific session title back to a bare directory/tool name
  if (existing && !isGenericTitle(existing, fromCwd, fromTool) && isGenericTitle(incoming, fromCwd, fromTool)) {
    return existing;
  }
  return incoming || existing || nonEmpty(fromCwd) || fromTool;
}

export class TellMeStore {
  constructor(dbPath, options = {}) {
    if (!dbPath) {
      throw new Error('TellMeStore requires a dbPath');
    }
    this.dbPath = dbPath;
    const rawPruneEvery = Number(options?.pruneEvery);
    this._pruneEvery = Number.isInteger(rawPruneEvery) && rawPruneEvery >= 1 ? rawPruneEvery : 50;
    this._eventsSincePrune = 0;
    if (dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(SCHEMA_SQL);
    this._closed = false;

    this._stmtGetSessionById = this.db.prepare('SELECT * FROM sessions WHERE id = ?');
    this._stmtInsertSession = this.db.prepare(`
      INSERT INTO sessions (
        id, raw_session_id, host, host_os, tool, title, summary, cwd,
        transcript_path, status, unread, started_at, completed_at,
        updated_at, created_at, last_event_type, meta_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this._stmtUpdateSession = this.db.prepare(`
      UPDATE sessions SET
        host_os = ?,
        title = ?,
        summary = ?,
        cwd = ?,
        transcript_path = ?,
        status = ?,
        unread = ?,
        started_at = ?,
        completed_at = ?,
        updated_at = ?,
        last_event_type = ?,
        meta_json = ?
      WHERE id = ?
    `);
    this._stmtInsertEvent = this.db.prepare(`
      INSERT INTO events (
        session_id, host, tool, event_type, status, title, summary, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this._stmtPruneEvents = this.db.prepare(`
      DELETE FROM events
      WHERE seq <= (
        SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?
      )
    `);
    this._stmtMarkRead = this.db.prepare('UPDATE sessions SET unread = 0 WHERE id = ?');
    this._stmtDeleteSession = this.db.prepare('DELETE FROM sessions WHERE id = ?');
    this._stmtDeleteSessionEvents = this.db.prepare('DELETE FROM events WHERE session_id = ?');
    this._stmtGetState = this.db.prepare('SELECT value FROM app_state WHERE key = ?');
    this._stmtSetState = this.db.prepare(`
      INSERT INTO app_state (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
  }

  ingestEvent(input, defaults = {}) {
    const event = input && input._normalized ? input : normalizeEvent(input, defaults);
    const ts = Number(event.timestamp) || Date.now();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this._stmtGetSessionById.get(event.id);
      const previousStatus = existing ? existing.status : null;
      const existingUpdatedAt = existing ? Number(existing.updated_at) || 0 : 0;

      // Guard against out-of-order stale events (e.g. delayed PostInvocation arriving after Stop)
      if (existing && !event.metadataOnly && ts < existingUpdatedAt) {
        const staleTitle = resolveTitle({
          eventTitle: event.title,
          existingTitle: existing.title,
          cwd: nonEmpty(event.cwd) || existing.cwd || '',
          tool: event.tool,
        });
        const payloadJson = JSON.stringify(event.rawPayload ?? {});
        this._stmtInsertEvent.run(
          event.id,
          event.host,
          event.tool,
          nonEmpty(event.eventType) || existing.last_event_type || '',
          event.status,
          staleTitle,
          nonEmpty(event.summary) || existing.summary || '',
          payloadJson,
          ts,
        );
        this._maybePruneEvents();
        this.db.exec('COMMIT');

        return {
          session: rowToSession(existing),
          previousStatus,
          changed: false,
          shouldNotify: false,
          staleIgnored: true,
        };
      }

      const nextHostOs =
        nonEmpty(event.hostOs) && event.hostOs !== 'unknown'
          ? event.hostOs
          : existing?.host_os || event.hostOs || 'unknown';
      const nextCwd = nonEmpty(event.cwd) || existing?.cwd || '';
      const nextTranscript = nonEmpty(event.transcriptPath) || existing?.transcript_path || '';
      const nextTitle = resolveTitle({
        eventTitle: event.title,
        existingTitle: existing?.title,
        cwd: nextCwd,
        tool: event.tool,
      });
      const isNewTurnStarting =
        !event.metadataOnly &&
        event.status === 'running' &&
        previousStatus !== 'running';
      const nextSummary = nonEmpty(event.summary) || (isNewTurnStarting ? '' : existing?.summary || '');
      const existingMeta = safeJsonParse(existing?.meta_json, {});
      const incomingMeta = event.meta && typeof event.meta === 'object' ? { ...event.meta } : {};
      const modelChanged =
        nonEmpty(incomingMeta.model) &&
        nonEmpty(existingMeta.model) &&
        incomingMeta.model !== existingMeta.model;
      if (!nonEmpty(incomingMeta.model) && nonEmpty(existingMeta.model)) {
        incomingMeta.model = existingMeta.model;
      }
      if (!nonEmpty(incomingMeta.reasoningEffort) && nonEmpty(existingMeta.reasoningEffort)) {
        if (modelChanged) {
          delete existingMeta.reasoningEffort;
        } else {
          incomingMeta.reasoningEffort = existingMeta.reasoningEffort;
        }
      }
      const mergedMeta = {
        ...existingMeta,
        ...incomingMeta,
      };
      const nextMetaJson = JSON.stringify(mergedMeta);

      let nextStatus = event.status;
      let nextUnread = existing ? Number(existing.unread) : 0;
      let nextStartedAt = existing?.started_at ?? null;
      let nextCompletedAt = existing?.completed_at ?? null;
      let nextUpdatedAt = existing ? Math.max(Number(existing.updated_at) || 0, ts) : ts;
      let nextEventType = nonEmpty(event.eventType) || existing?.last_event_type || '';
      let shouldNotify = false;
      let changed = false;

      if (event.metadataOnly) {
        if (existing) {
          nextStatus = existing.status;
          nextUnread = Number(existing.unread);
          nextStartedAt = existing.started_at ?? null;
          nextCompletedAt = existing.completed_at ?? null;
          changed =
            nextTitle !== existing.title ||
            nextSummary !== existing.summary ||
            nextCwd !== existing.cwd ||
            nextTranscript !== existing.transcript_path ||
            nextMetaJson !== existing.meta_json;
        } else {
          nextStatus = 'idle';
          nextUnread = 0;
          nextStartedAt = null;
          nextCompletedAt = null;
          changed = true;
        }
        shouldNotify = false;
      } else {
        if (event.preserveRunning && existing && existing.status === 'running') {
          nextStatus = 'running';
          nextUnread = Number(existing.unread);
        } else if (event.onlyIfNotRunning && existing && existing.status === 'running') {
          nextStatus = 'running';
          nextUnread = Number(existing.unread);
        } else if (event.sessionEnd) {
          if (existing && existing.status === 'running') {
            nextStatus = 'completed';
          } else if (existing) {
            nextStatus = existing.status;
            nextUnread = Number(existing.unread);
          } else {
            nextStatus = 'idle';
          }
        }

        const effectiveStatusChanged =
          !existing ||
          previousStatus !== nextStatus ||
          nextStatus !== existing.status;

        if (event.preserveRunning && existing && existing.status === 'running') {
          // Keep running timestamps intact
        } else if (event.onlyIfNotRunning && existing && existing.status === 'running') {
          // Keep running timestamps intact
        } else if (event.sessionEnd && existing && existing.status !== 'running') {
          // Keep non-running status timestamps intact
        } else if (nextStatus === 'running') {
          nextUnread = 0;
          if (!existing || existing.status !== 'running') {
            nextStartedAt = ts;
            nextCompletedAt = null;
          } else {
            nextStartedAt = existing.started_at ?? ts;
            nextCompletedAt = null;
          }
        } else if (nextStatus === 'waiting_input') {
          nextUnread = 1;
        } else if (nextStatus === 'completed' || nextStatus === 'error') {
          nextUnread = 1;
          nextCompletedAt = ts;
        } else if (nextStatus === 'idle') {
          nextUnread = 0;
        }

        const isNotifiable =
          nextStatus === 'waiting_input' ||
          nextStatus === 'completed' ||
          nextStatus === 'error';
        shouldNotify = Boolean(isNotifiable && previousStatus !== nextStatus);
        changed =
          effectiveStatusChanged ||
          !existing ||
          nextUnread !== Number(existing.unread) ||
          nextTitle !== existing.title ||
          nextSummary !== existing.summary ||
          nextMetaJson !== existing.meta_json;
      }

      if (!existing) {
        this._stmtInsertSession.run(
          event.id,
          event.rawSessionId,
          event.host,
          nextHostOs,
          event.tool,
          nextTitle,
          nextSummary,
          nextCwd,
          nextTranscript,
          nextStatus,
          nextUnread,
          nextStartedAt,
          nextCompletedAt,
          nextUpdatedAt,
          ts,
          nextEventType,
          nextMetaJson,
        );
      } else {
        this._stmtUpdateSession.run(
          nextHostOs,
          nextTitle,
          nextSummary,
          nextCwd,
          nextTranscript,
          nextStatus,
          nextUnread,
          nextStartedAt,
          nextCompletedAt,
          nextUpdatedAt,
          nextEventType,
          nextMetaJson,
          event.id,
        );
      }

      const payloadJson = JSON.stringify(event.rawPayload ?? {});
      this._stmtInsertEvent.run(
        event.id,
        event.host,
        event.tool,
        nextEventType,
        nextStatus,
        nextTitle,
        nextSummary,
        payloadJson,
        ts,
      );
      this._maybePruneEvents();

      const updatedRow = this._stmtGetSessionById.get(event.id);
      this.db.exec('COMMIT');

      return {
        session: rowToSession(updatedRow),
        previousStatus,
        changed,
        shouldNotify,
      };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  markRead(sessionId) {
    if (!sessionId) return null;
    const existing = this._stmtGetSessionById.get(sessionId);
    if (!existing) return null;
    this._stmtMarkRead.run(sessionId);
    const updated = this._stmtGetSessionById.get(sessionId);
    return rowToSession(updated);
  }

  markAllRead(filters = {}) {
    const clauses = ['unread = 1'];
    const params = [];
    if (filters?.host) {
      clauses.push('host = ?');
      params.push(String(filters.host));
    }
    if (filters?.tool) {
      clauses.push('tool = ?');
      params.push(String(filters.tool));
    }
    const sql = `UPDATE sessions SET unread = 0 WHERE ${clauses.join(' AND ')}`;
    const info = this.db.prepare(sql).run(...params);
    return Number(info.changes) || 0;
  }

  listSessions(filters = {}) {
    const clauses = [];
    const params = [];
    if (filters?.host) {
      clauses.push('host = ?');
      params.push(String(filters.host));
    }
    if (filters?.tool) {
      clauses.push('tool = ?');
      params.push(String(filters.tool));
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM sessions ${where}`).all(...params);
    return sortSessionsFlat(rows.map(rowToSession));
  }

  getSession(sessionId) {
    if (!sessionId) return null;
    const row = this._stmtGetSessionById.get(sessionId);
    return rowToSession(row);
  }

  getCounts(filters = {}) {
    const sessions = this.listSessions(filters);
    return computeCounts(sessions);
  }

  getHosts() {
    const rows = this.db
      .prepare(
        `SELECT host, MAX(host_os) AS os, COUNT(*) AS count, COALESCE(SUM(unread), 0) AS unreadCount
         FROM sessions
         GROUP BY host
         ORDER BY count DESC, host ASC`,
      )
      .all();
    return rows.map((r) => ({
      host: r.host,
      os: r.os || 'unknown',
      count: Number(r.count) || 0,
      unreadCount: Number(r.unreadCount) || 0,
    }));
  }

  getState(key, defaultValue = null) {
    const row = this._stmtGetState.get(String(key));
    if (!row) return defaultValue;
    try {
      return JSON.parse(row.value);
    } catch {
      return row.value;
    }
  }

  setState(key, value) {
    const serialized = JSON.stringify(value);
    this._stmtSetState.run(String(key), serialized, Date.now());
    return value;
  }

  getRecentEvents(sessionId, limit = 50) {
    const rows = this.db
      .prepare('SELECT * FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT ?')
      .all(String(sessionId), Number(limit) || 50);
    return rows.map((r) => ({
      seq: r.seq,
      sessionId: r.session_id,
      host: r.host,
      tool: r.tool,
      eventType: r.event_type,
      status: r.status,
      title: r.title,
      summary: r.summary,
      payload: safeJsonParse(r.payload_json, {}),
      createdAt: r.created_at,
    }));
  }

  _maybePruneEvents() {
    this._eventsSincePrune += 1;
    if (this._eventsSincePrune >= this._pruneEvery) {
      this._stmtPruneEvents.run(MAX_EVENTS_RETENTION);
      this._eventsSincePrune = 0;
    }
  }

  pruneEvents() {
    if (this._closed) return 0;
    const info = this._stmtPruneEvents.run(MAX_EVENTS_RETENTION);
    this._eventsSincePrune = 0;
    return Number(info?.changes || 0);
  }

  pruneOldSessions({
    maxAgeMs = 14 * 24 * 60 * 60 * 1000,
    maxReadCount = 200,
    now = Date.now(),
    host,
  } = {}) {
    if (this._closed) return 0;
    const cutoff = Number.isFinite(Number(maxAgeMs)) && Number(maxAgeMs) > 0 ? now - Number(maxAgeMs) : 0;
    const keepLimit = Number.isInteger(Number(maxReadCount)) && Number(maxReadCount) >= 0 ? Number(maxReadCount) : 200;
    const hostClause = host ? ' AND host = ?' : '';
    const baseParams = host ? [String(host)] : [];

    const toDelete = new Set();
    if (cutoff > 0) {
      const oldRows = this.db
        .prepare(
          `SELECT id FROM sessions
           WHERE unread = 0 AND status IN ('idle', 'completed', 'error') AND updated_at < ?${hostClause}`,
        )
        .all(cutoff, ...baseParams);
      for (const r of oldRows) {
        if (r?.id) toDelete.add(String(r.id));
      }
    }

    const overflowRows = this.db
      .prepare(
        `SELECT id FROM sessions
         WHERE unread = 0 AND status IN ('idle', 'completed', 'error')${hostClause}
         ORDER BY updated_at DESC
         LIMIT -1 OFFSET ?`,
      )
      .all(...baseParams, keepLimit);
    for (const r of overflowRows) {
      if (r?.id) toDelete.add(String(r.id));
    }

    if (toDelete.size === 0) return 0;

    let deletedCount = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of toDelete) {
        const info = this._stmtDeleteSession.run(id);
        this._stmtDeleteSessionEvents.run(id);
        deletedCount += Number(info?.changes || 0);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
    return deletedCount;
  }

  deleteSession(sessionId) {
    const id = String(sessionId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const info = this._stmtDeleteSession.run(id);
      this._stmtDeleteSessionEvents.run(id);
      this.db.exec('COMMIT');
      return Number(info?.changes || 0) > 0;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  close() {
    if (this._closed) return;
    try {
      if (this._eventsSincePrune > 0) {
        this._stmtPruneEvents.run(MAX_EVENTS_RETENTION);
        this._eventsSincePrune = 0;
      }
    } catch {
      // Ignore prune error on close (e.g. readonly/full disk)
    }
    this._closed = true;
    this.db.close();
  }
}

export function createStore(dbPath, options = {}) {
  return new TellMeStore(dbPath, options);
}
