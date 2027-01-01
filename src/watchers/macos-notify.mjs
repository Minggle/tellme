import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

function isPermissionError(err) {
  const msg = String(err?.message || err || '');
  return (
    /unable to open database file|EPERM|EACCES|authorization denied|not authorized/i.test(msg) ||
    err?.code === 'EPERM' ||
    err?.code === 'EACCES'
  );
}

function isBusyError(err) {
  const msg = String(err?.message || err || '');
  return /SQLITE_BUSY|database is locked/i.test(msg);
}

function extractReadableStrings(buf) {
  const text = buf.toString('utf8');
  const matches = text.match(/[\p{L}\p{N}\p{P}\p{Zs}]{4,}/gu) || [];
  return matches.map((s) => s.trim()).filter(Boolean);
}

export function decodeNotificationData(data, options = {}) {
  if (!data) return {};
  if (typeof data === 'object' && !(data instanceof Uint8Array) && !Buffer.isBuffer(data)) {
    return data;
  }

  const buf = Buffer.isBuffer(data)
    ? data
    : data instanceof Uint8Array
      ? Buffer.from(data)
      : Buffer.from(String(data), 'utf8');

  if (buf.length === 0) return {};

  const isBinaryPlist = buf.subarray(0, 8).toString('ascii').startsWith('bplist00');
  if (isBinaryPlist && (options.platform || process.platform) === 'darwin') {
    try {
      const out = execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
        input: buf,
        timeout: 800,
        maxBuffer: 512 * 1024,
      });
      const parsed = JSON.parse(out.toString('utf8'));
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    } catch {
      // Fallback below
    }
  }

  // Fallback 1: direct JSON (e.g. unit test fixtures)
  try {
    const text = buf.toString('utf8').trim();
    if (text.startsWith('{') || text.startsWith('[')) {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // Fallback 2: readable UTF-8 tokens
  }

  const fragments = extractReadableStrings(buf);
  return {
    title: fragments[0] || '',
    body: fragments.slice(1).join(' '),
    _rawStrings: fragments,
  };
}

function extractNotificationFields(row, decoded) {
  const req = decoded?.req && typeof decoded.req === 'object' ? decoded.req : {};
  const title = String(
    req.titl ?? decoded?.title ?? row.title ?? req.title ?? 'ChatGPT',
  ).trim();
  const subtitle = String(req.subt ?? decoded?.subtitle ?? row.subtitle ?? '').trim();
  const body = String(
    req.body ?? decoded?.body ?? row.body ?? decoded?.message ?? '',
  ).trim();
  const appId = String(
    row.app_identifier ??
      decoded?.app ??
      decoded?.bundleId ??
      decoded?.identifier ??
      '',
  ).trim();

  const summary = [subtitle, body].filter(Boolean).join(' — ');
  return { title, subtitle, body, summary, appId };
}

function isChatGptNotification(appId, title, decoded) {
  if (/com\.openai\.chat|chatgpt/i.test(appId || '')) return true;
  if (/^chatgpt$/i.test(title || '')) return true;
  if (/com\.openai\.chat/i.test(JSON.stringify(decoded || {}))) return true;
  return false;
}

export function createMacosNotifyWatcher(options = {}) {
  const {
    store,
    config = {},
    dbPath = options.dbPath || config?.watchers?.macosNotifyDbPath || '',
    pollMs = Number(options.pollMs || config?.watchers?.macosNotifyPollMs) || 2000,
    host = options.host || config?.hostAlias,
    getHostAlias,
    hostOs = options.hostOs || config?.os || process.platform,
    platform = options.platform || process.platform,
    replayExisting = Boolean(options.replayExisting),
    onEvent,
  } = options;

  const resolveHost = () => {
    if (typeof getHostAlias === 'function') {
      const val = String(getHostAlias() || '').trim();
      if (val) return val;
    }
    return host;
  };

  let timer = null;
  let running = false;
  let initialized = false;
  let lastRecId = null;

  const status = {
    name: 'macos-notify',
    enabled: platform === 'darwin' && Boolean(config?.watchers?.macosNotify ?? true),
    status: platform === 'darwin' ? 'idle' : 'disabled',
    dbPath,
    lastPollAt: null,
    lastRecId: null,
    error: null,
  };

  function getTableColumns(db, tableName) {
    const cols = new Set();
    try {
      const info = db.prepare(`PRAGMA table_info(${tableName})`).all();
      for (const row of info) {
        if (row?.name) cols.add(String(row.name));
      }
    } catch {
      // ignore
    }
    return cols;
  }

  function pollOnce() {
    status.lastPollAt = Date.now();
    if (platform !== 'darwin') {
      status.status = 'disabled';
      return { polled: false, reason: 'not_darwin', ingested: 0 };
    }
    if (status.status === 'permission_denied') {
      return { polled: false, reason: 'permission_denied', ingested: 0 };
    }
    if (!dbPath || !fs.existsSync(dbPath)) {
      status.status = 'missing';
      status.error = null;
      return { polled: false, reason: 'missing', ingested: 0 };
    }

    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const recordCols = getTableColumns(db, 'record');
      if (!recordCols.has('rec_id')) {
        status.status = 'invalid_schema';
        return { polled: false, reason: 'missing_record_table', ingested: 0 };
      }

      const appCols = getTableColumns(db, 'app');
      const hasAppJoin =
        appCols.has('app_id') &&
        recordCols.has('app_id') &&
        (appCols.has('identifier') || appCols.has('bundle_id'));
      const appIdentCol = appCols.has('identifier')
        ? 'a.identifier'
        : appCols.has('bundle_id')
          ? 'a.bundle_id'
          : "''";

      if (!initialized && !replayExisting) {
        const persistedRecId = store?.getState?.('watcher:macos_notify_rec_id', null);
        const maxRow = db.prepare('SELECT MAX(rec_id) AS maxId FROM record').get();
        const maxId = Number(maxRow?.maxId) || 0;
        lastRecId =
          typeof persistedRecId === 'number' && persistedRecId >= 0
            ? Math.max(persistedRecId, maxId)
            : maxId;
        initialized = true;
        status.lastRecId = lastRecId;
        store?.setState?.('watcher:macos_notify_rec_id', lastRecId);
        status.status = 'watching';
        status.error = null;
        return { polled: true, initial: true, lastRecId, ingested: 0 };
      }

      if (lastRecId === null) {
        lastRecId = 0;
        initialized = true;
      }

      const selectParts = [
        'r.rec_id',
        recordCols.has('app_id') ? 'r.app_id' : 'NULL AS app_id',
        recordCols.has('data') ? 'r.data' : 'NULL AS data',
        recordCols.has('title') ? 'r.title' : "'' AS title",
        recordCols.has('body') ? 'r.body' : "'' AS body",
        recordCols.has('delivered_date') ? 'r.delivered_date' : 'NULL AS delivered_date',
        hasAppJoin ? `${appIdentCol} AS app_identifier` : "'' AS app_identifier",
      ];

      const joinSql = hasAppJoin ? 'LEFT JOIN app a ON r.app_id = a.app_id' : '';
      const rows = db
        .prepare(
          `SELECT ${selectParts.join(', ')}
           FROM record r
           ${joinSql}
           WHERE r.rec_id > ?
           ORDER BY r.rec_id ASC
           LIMIT 50`,
        )
        .all(lastRecId);

      let ingested = 0;
      for (const row of rows) {
        const recId = Number(row.rec_id);
        if (Number.isFinite(recId) && recId > lastRecId) {
          lastRecId = recId;
        }

        const decoded = decodeNotificationData(row.data, { platform });
        const { title, body, summary, appId } = extractNotificationFields(row, decoded);

        if (!isChatGptNotification(appId, title, decoded)) {
          continue;
        }

        const numDate = Number(row.delivered_date);
        const timestamp =
          typeof row.delivered_date === 'number' && Number.isFinite(numDate) && numDate > 0
            ? numDate < 1_000_000_000
              ? Math.round((numDate + 978307200) * 1000)
              : numDate < 1e12
                ? Math.round(numDate * 1000)
                : Math.round(numDate)
            : Date.now();

        if (store) {
          const currentHost = resolveHost();
          const result = store.ingestEvent(
            {
              tool: 'chatgpt',
              host: currentHost,
              hostOs,
              event: 'notification',
              status: 'completed',
              title: title || 'ChatGPT',
              summary: summary || body || '任务完成通知',
              timestamp,
              meta: {
                recId,
                appId: appId || 'com.openai.chat',
                source: 'macos_usernoted',
              },
            },
            { host: currentHost, hostOs },
          );
          if (result) {
            ingested += 1;
            if (typeof onEvent === 'function') {
              onEvent(result);
            }
          }
        }
      }

      if (rows.length > 0) {
        status.lastRecId = lastRecId;
        store?.setState?.('watcher:macos_notify_rec_id', lastRecId);
      }

      status.status = 'watching';
      status.error = null;
      return { polled: true, initial: false, lastRecId, ingested };
    } catch (err) {
      if (isPermissionError(err)) {
        status.status = 'permission_denied';
        status.error = 'Full Disk Access required for macOS usernoted db';
        stop();
        return { polled: false, reason: 'permission_denied', error: status.error, ingested: 0 };
      }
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
          // ignore
        }
      }
    }
  }

  function start() {
    if (running || !status.enabled) return;
    running = true;
    const first = pollOnce();
    if (first?.reason === 'permission_denied') {
      return;
    }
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
