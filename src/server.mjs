import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getConfigPath, getDbPath, loadConfig, saveConfig } from './config.mjs';
import { dispatchRemoteNotification } from './notifier-hook.mjs';
import { focusToolWindow, getNetworkInfo, sendNativeNotification } from './platform.mjs';
import {
  ProtocolError,
  TOOL_META,
  groupSessionsByTool,
  normalizeEvent,
  normalizeTool,
} from './protocol.mjs';
import {
  createRelayClient,
  generateRelayCode,
  normalizeRelayUrl,
} from './relay-client.mjs';
import { createStore } from './store.mjs';
import {
  createUpstreamForwarder,
  isUpstreamForwardedRequest,
  normalizeTimeoutMs,
  normalizeUpstreamUrl,
} from './upstream-forwarder.mjs';
import { createCodexSqliteWatcher } from './watchers/codex-sqlite.mjs';
import { createHerdrWatcher } from './watchers/herdr.mjs';
import { createMacosNotifyWatcher } from './watchers/macos-notify.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PUBLIC_DIR = path.resolve(__dirname, '../public');
const PACKAGE_JSON_PATH = path.resolve(__dirname, '../package.json');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));
    return pkg.version || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function sendJson(res, statusCode, data) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-TellMe-Token',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new ProtocolError('PAYLOAD_TOO_LARGE', 'Request body too large', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new ProtocolError('INVALID_JSON', 'Invalid JSON request body', 400));
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function timingSafeMatch(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string' || !expected) {
    return false;
  }
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function hasProxyForwardingHeaders(req) {
  const headers = req.headers || {};
  return Boolean(
    headers['x-forwarded-for'] ||
      headers.forwarded ||
      headers['x-real-ip'] ||
      headers['x-forwarded-host'],
  );
}

function isLoopbackRequest(req) {
  const addr = req.socket?.remoteAddress || '';
  return LOOPBACK_ADDRS.has(addr) && !hasProxyForwardingHeaders(req);
}

function extractRequestToken(req, urlObj) {
  const authHeader = req.headers?.authorization;
  if (typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, '').trim();
  }
  const customHeader = req.headers?.['x-tellme-token'];
  if (typeof customHeader === 'string' && customHeader.trim()) {
    return customHeader.trim();
  }
  const queryToken = urlObj.searchParams.get('token');
  if (typeof queryToken === 'string' && queryToken.trim()) {
    return queryToken.trim();
  }
  return '';
}

function isPublicRoute(method, pathname) {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (pathname === '/api/health') return true;
  if (!pathname.startsWith('/api/')) return true;
  return false;
}

function formatStatusLabel(status) {
  switch (status) {
    case 'waiting_input':
      return '等待审批/确认';
    case 'completed':
      return '任务已完成';
    case 'error':
      return '执行异常';
    default:
      return status;
  }
}

export function createTellMeServer(options = {}) {
  const configOverrides = { ...(options.config || {}) };
  if (options.dataDir !== undefined) configOverrides.dataDir = options.dataDir;
  if (options.configPath !== undefined) configOverrides.configPath = options.configPath;
  if (options.host !== undefined) configOverrides.listenHost = options.host;
  if (options.listenHost !== undefined) configOverrides.listenHost = options.listenHost;
  if (options.port !== undefined) configOverrides.listenPort = options.port;
  if (options.listenPort !== undefined) configOverrides.listenPort = options.listenPort;
  if (options.token !== undefined) configOverrides.token = options.token;
  if (options.hostAlias !== undefined) configOverrides.hostAlias = options.hostAlias;
  if (options.os !== undefined) configOverrides.os = options.os;
  if (options.allowLoopbackWithoutToken !== undefined) {
    configOverrides.allowLoopbackWithoutToken = options.allowLoopbackWithoutToken;
  }
  if (options.nativeNotifications !== undefined) {
    configOverrides.nativeNotifications = options.nativeNotifications;
  }

  const config = loadConfig(configOverrides);
  const resolvedConfigPath = getConfigPath(configOverrides.configPath, configOverrides.dataDir);
  if (options.port === 0 || options.listenPort === 0) {
    config.listenPort = 0;
  }

  const dbPath = options.dbPath || getDbPath(undefined, options.dataDir);
  const store = options.store || createStore(dbPath);
  const ownsStore = !options.store;
  const publicDir = path.resolve(options.publicDir || DEFAULT_PUBLIC_DIR);
  const version = readPackageVersion();
  const startedAtMs = Date.now();

  if (store.getState('muted', null) === null) {
    store.setState('muted', Boolean(config.muted));
  }

  function getMuted() {
    return Boolean(store.getState('muted', config.muted));
  }

  // SSE clients registry
  const sseClients = new Map();
  let nextClientId = 1;
  let heartbeatTimer = null;
  let actualPort = config.listenPort;

  function getActiveClientTypes() {
    const types = new Set();
    for (const client of sseClients.values()) {
      if (client.clientType) types.add(client.clientType);
    }
    if (relayClient) {
      for (const clientType of relayClient.getActiveClientTypes()) {
        types.add(clientType);
      }
    }
    return types;
  }

  function buildSnapshot() {
    const sessions = store.listSessions();
    return {
      sessions,
      groups: groupSessionsByTool(sessions),
      counts: store.getCounts(),
      hosts: store.getHosts(),
      muted: getMuted(),
      updatedAt: Date.now(),
    };
  }

  function broadcast(eventName, payload) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const [clientId, client] of sseClients.entries()) {
      if (client.res.writableEnded || client.res.destroyed) {
        sseClients.delete(clientId);
        continue;
      }
      try {
        client.res.write(frame);
      } catch {
        sseClients.delete(clientId);
      }
    }
    relayClient?.broadcast(eventName, payload);
  }

  function getEffectiveRelayConfig() {
    const fileRelay = config?.relay || {};
    const savedRelay = store.getState('relay_config', null);
    const source = savedRelay && typeof savedRelay === 'object' ? savedRelay : fileRelay;
    const enabled = Boolean(source.enabled);
    const url = normalizeRelayUrl(source.url || '');
    let code = String(source.code || '').trim();
    const key = String(source.key || '').trim();

    if (enabled && url && !code) {
      code = generateRelayCode();
      store.setState('relay_config', { enabled, url, code, key });
    }

    return { enabled, url, code, key };
  }

  function authorizeRelayWs(urlObj) {
    if (!config.token) return true;
    const candidate = urlObj?.searchParams?.get('token') || '';
    return timingSafeMatch(candidate, config.token);
  }

  const relayClient = createRelayClient({
    getLocalPort: () => actualPort,
    getSnapshot: buildSnapshot,
    authorizeWs: authorizeRelayWs,
    hostAlias: config.hostAlias,
    version,
    WebSocketImpl: options.WebSocketImpl,
  });

  function getEffectiveHostAlias() {
    const saved = store.getState('host_alias', null);
    if (typeof saved === 'string' && saved.trim()) {
      return saved.trim();
    }
    return config.hostAlias;
  }

  function getEffectiveUpstreamConfig() {
    const fileUpstream = config?.upstream || {};
    const savedUpstream = store.getState('upstream_config', null);
    const source = savedUpstream && typeof savedUpstream === 'object' ? savedUpstream : fileUpstream;
    return {
      enabled: Boolean(source.enabled),
      url: normalizeUpstreamUrl(source.url || ''),
      token: String(source.token || '').trim(),
      timeoutMs: normalizeTimeoutMs(source.timeoutMs),
      pullEnabled: source.pullEnabled !== false,
    };
  }

  function applyRemoteSession(remoteSession, { silent = false } = {}) {
    if (!remoteSession || typeof remoteSession !== 'object') return false;
    const localHost = getEffectiveHostAlias();
    const remoteHost = String(remoteSession.host || '').trim();
    if (!remoteHost || remoteHost === localHost) return false;
    if (!remoteSession.tool || !remoteSession.rawSessionId) return false;

    try {
      const res = store.ingestEvent(
        {
          tool: remoteSession.tool,
          host: remoteHost,
          hostOs: remoteSession.hostOs || 'unknown',
          sessionId: remoteSession.rawSessionId,
          event: remoteSession.lastEventType || remoteSession.status || 'sync',
          status: remoteSession.status || 'idle',
          title: remoteSession.title || '',
          summary: remoteSession.summary || '',
          cwd: remoteSession.cwd || '',
          transcriptPath: remoteSession.transcriptPath || '',
          timestamp: Number(remoteSession.updatedAt) || Date.now(),
          meta: remoteSession.meta && typeof remoteSession.meta === 'object' ? remoteSession.meta : {},
        },
        { host: remoteHost, hostOs: remoteSession.hostOs || 'unknown' },
      );
      if (!res?.session) return false;

      if (remoteSession.unread === false && res.session.unread) {
        const updated = store.markRead(res.session.id);
        if (updated) {
          res.session = updated;
          res.shouldNotify = false;
        }
      }

      if (!silent) {
        handleIngestedResult(res, { fromUpstream: true });
      }
      return true;
    } catch {
      return false;
    }
  }

  const upstreamForwarder = createUpstreamForwarder({
    hostAlias: getEffectiveHostAlias(),
    fetchImpl: options.upstreamFetchImpl,
    onRemoteSnapshot: (snapshot) => {
      const sessions = Array.isArray(snapshot?.sessions) ? snapshot.sessions : [];
      const localHost = getEffectiveHostAlias();
      let changed = false;
      for (const s of sessions) {
        if (!s || typeof s !== 'object') continue;
        if (s.host && s.host !== localHost) {
          if (applyRemoteSession(s, { silent: true })) {
            changed = true;
          }
        } else if (s.id && s.unread === false) {
          const existing = store.getSession(s.id);
          if (existing && existing.unread) {
            store.markRead(s.id);
            changed = true;
          }
        }
      }
      if (changed) {
        broadcast('state_change', { reason: 'upstream_sync', ...buildSnapshot() });
      }
    },
    onRemoteSession: (remoteSession) => {
      applyRemoteSession(remoteSession, { silent: false });
    },
    onRemoteStateChange: (payload) => {
      const reason = String(payload?.reason || '');
      if ((reason === 'mark_read' || reason === 'focus') && payload?.sessionId) {
        const existing = store.getSession(payload.sessionId);
        if (existing && existing.unread) {
          store.markRead(payload.sessionId);
          broadcast('state_change', {
            reason: 'upstream_mark_read',
            sessionId: payload.sessionId,
            ...buildSnapshot(),
          });
        }
      } else if (reason === 'read_all') {
        const updated = store.markAllRead({ host: payload?.host || undefined });
        if (updated > 0) {
          broadcast('state_change', {
            reason: 'upstream_read_all',
            updated,
            ...(payload?.host ? { host: payload.host } : {}),
            ...buildSnapshot(),
          });
        }
      } else if (reason === 'tool_read_all' && payload?.tool) {
        const updated = store.markAllRead({
          tool: payload.tool,
          host: payload?.host || undefined,
        });
        if (updated > 0) {
          broadcast('state_change', {
            reason: 'upstream_tool_read_all',
            updated,
            tool: payload.tool,
            ...(payload?.host ? { host: payload.host } : {}),
            ...buildSnapshot(),
          });
        }
      } else if (reason === 'delete' && payload?.sessionId) {
        const deleted = store.deleteSession(payload.sessionId);
        if (deleted) {
          broadcast('state_change', {
            reason: 'upstream_delete',
            sessionId: payload.sessionId,
            ...buildSnapshot(),
          });
        }
      } else if (reason === 'stale_reconcile' && Array.isArray(payload?.sessions)) {
        const localHost = getEffectiveHostAlias();
        let changed = false;
        for (const s of payload.sessions) {
          if (!s || typeof s !== 'object') continue;
          if (s.host && s.host !== localHost) {
            if (applyRemoteSession(s, { silent: true })) {
              changed = true;
            }
          }
        }
        if (changed) {
          broadcast('state_change', {
            reason: 'upstream_stale_reconcile',
            ...buildSnapshot(),
          });
        }
      }
    },
  });
  upstreamForwarder.configure(getEffectiveUpstreamConfig());

  function getEffectiveBarkConfig() {
    const fileBark = config?.remoteNotifiers?.bark || {};
    const savedBark = store.getState('bark_config', null);
    if (savedBark && typeof savedBark === 'object') {
      return {
        enabled: Boolean(savedBark.enabled),
        url: String(savedBark.url || '').trim(),
        sound: String(savedBark.sound || '').trim(),
        dashboardUrl: String(savedBark.dashboardUrl || '').trim(),
      };
    }
    return {
      enabled: Boolean(fileBark.enabled),
      url: String(fileBark.url || '').trim(),
      sound: String(fileBark.sound || '').trim(),
      dashboardUrl: String(fileBark.dashboardUrl || '').trim(),
    };
  }

  function notifyForResult(result) {
    if (!result?.shouldNotify || getMuted()) return;
    const session = result.session;
    const toolLabel = TOOL_META[session.tool]?.label || session.tool;
    const statusLabel = formatStatusLabel(session.status);
    const title = `${toolLabel} · ${statusLabel}`;
    const subtitle = session.title || '';
    const body = session.summary || `${session.host} · ${statusLabel}`;

    Promise.resolve()
      .then(() =>
        sendNativeNotification(
          { title, subtitle, body, level: session.status },
          {
            config,
            muted: getMuted(),
            activeClients: getActiveClientTypes(),
            platform: process.platform,
            execFileAsync: options.execFileAsync,
            forceInTest: options.forceNativeNotifyInTest,
          },
        ),
      )
      .catch(() => {});

    const effectiveConfig = {
      ...config,
      muted: getMuted(),
      remoteNotifiers: {
        ...(config.remoteNotifiers || {}),
        bark: getEffectiveBarkConfig(),
      },
    };

    Promise.resolve()
      .then(() =>
        dispatchRemoteNotification(
          {
            title,
            subtitle,
            body,
            tool: session.tool,
            status: session.status,
            host: session.host,
            sessionId: session.id,
          },
          effectiveConfig,
        ),
      )
      .catch(() => {});
  }

  function handleIngestedResult(result, meta = {}) {
    if (!result) return;
    const payload = {
      session: result.session,
      previousStatus: result.previousStatus,
      changed: result.changed,
      shouldNotify: result.shouldNotify,
      counts: store.getCounts(),
      hosts: store.getHosts(),
      muted: getMuted(),
    };
    broadcast('session_upsert', payload);
    notifyForResult(result);
    if (
      !meta.fromUpstream &&
      (meta.fromLocalWatcher || result.session?.host === getEffectiveHostAlias())
    ) {
      upstreamForwarder.forwardSessionResult(result);
    }
  }

  // Watchers
  const startWatchersFlag = options.startWatchers !== false;
  const codexWatcher = createCodexSqliteWatcher({
    store,
    config: {
      ...config,
      watchers: {
        ...config.watchers,
        codexSqlite:
          options.watchCodex !== undefined
            ? Boolean(options.watchCodex)
            : startWatchersFlag && Boolean(config.watchers?.codexSqlite),
      },
    },
    dbPath: options.codexDbPath || config.watchers?.codexSqlitePath,
    host: config.hostAlias,
    hostOs: config.os,
    onEvent: (res) => handleIngestedResult(res, { fromLocalWatcher: true }),
  });

  const macosWatcher = createMacosNotifyWatcher({
    store,
    config: {
      ...config,
      watchers: {
        ...config.watchers,
        macosNotify:
          options.watchMacosNotify !== undefined
            ? Boolean(options.watchMacosNotify)
            : startWatchersFlag && Boolean(config.watchers?.macosNotify),
      },
    },
    dbPath: options.macosNotifyDbPath || config.watchers?.macosNotifyDbPath,
    host: config.hostAlias,
    hostOs: config.os,
    onEvent: (res) => handleIngestedResult(res, { fromLocalWatcher: true }),
  });

  const herdrWatcher = createHerdrWatcher({
    store,
    config: {
      ...config,
      watchers: {
        ...config.watchers,
        herdr:
          options.watchHerdr !== undefined
            ? Boolean(options.watchHerdr)
            : startWatchersFlag && (config.watchers?.herdr ?? true),
      },
    },
    host: config.hostAlias,
    hostOs: config.os,
    execFileAsync: options.herdrExecFileAsync,
    onEvent: (res) => handleIngestedResult(res, { fromLocalWatcher: true }),
  });

  function isAuthorized(req, urlObj) {
    if (!config.token) return true;
    if (isPublicRoute(req.method, urlObj.pathname)) return true;
    if (config.allowLoopbackWithoutToken !== false && isLoopbackRequest(req)) {
      return true;
    }
    const candidate = extractRequestToken(req, urlObj);
    return timingSafeMatch(candidate, config.token);
  }

  function serveStatic(req, res, pathname) {
    let relPath = pathname === '/' ? '/index.html' : pathname;
    try {
      relPath = decodeURIComponent(relPath);
    } catch {
      sendJson(res, 400, { ok: false, error: 'bad_path' });
      return;
    }

    if (relPath.includes('\0') || relPath.includes('\\')) {
      sendJson(res, 403, { ok: false, error: 'forbidden' });
      return;
    }

    const stripped = relPath.replace(/^\/+/, '');
    const resolved = path.resolve(publicDir, stripped);
    if (resolved !== publicDir && !resolved.startsWith(publicDir + path.sep)) {
      sendJson(res, 403, { ok: false, error: 'forbidden' });
      return;
    }

    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      sendJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const data = fs.readFileSync(resolved);
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': data.length,
      'Cache-Control': ext === '.html' || resolved.endsWith('sw.js') ? 'no-cache' : 'public, max-age=300',
    });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(data);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const hostHeader = req.headers?.host || '127.0.0.1';
      const urlObj = new URL(req.url || '/', `http://${hostHeader}`);
      const pathname = urlObj.pathname;
      const method = req.method || 'GET';

      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-TellMe-Token',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        });
        res.end();
        return;
      }

      if (!isAuthorized(req, urlObj)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }

      // GET /api/health
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          version,
          uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
          host: config.hostAlias,
          os: config.os,
        });
        return;
      }

      // GET /api/info
      if (method === 'GET' && pathname === '/api/info') {
        const netInfo = options.getNetworkInfo
          ? await options.getNetworkInfo(actualPort)
          : await getNetworkInfo(actualPort);

        const withToken = (baseUrl) => {
          if (!baseUrl) return null;
          if (!config.token) return baseUrl;
          return `${baseUrl}/?token=${encodeURIComponent(config.token)}`;
        };

        const relayStatus = relayClient.getStatus();
        const relayClientUrl = relayStatus.clientUrl || null;
        const effectiveUpstream = getEffectiveUpstreamConfig();
        const upstreamBaseUrl = effectiveUpstream.enabled && effectiveUpstream.url ? effectiveUpstream.url : null;
        const upstreamQrUrl = upstreamBaseUrl
          ? effectiveUpstream.token
            ? `${upstreamBaseUrl}/?token=${encodeURIComponent(effectiveUpstream.token)}`
            : upstreamBaseUrl
          : null;

        sendJson(res, 200, {
          ok: true,
          host: getEffectiveHostAlias(),
          os: config.os,
          port: actualPort,
          authRequired: Boolean(config.token),
          token: config.token,
          urls: {
            ...netInfo.urls,
            relay: relayClientUrl,
            upstream: upstreamBaseUrl,
          },
          qrUrls: {
            lan: withToken(netInfo.urls.lan),
            tailscale: withToken(netInfo.urls.tailscale),
            magicDns: withToken(netInfo.urls.magicDns),
            relay: withToken(relayClientUrl),
            upstream: upstreamQrUrl,
          },
          relay: relayStatus,
          upstream: upstreamForwarder.getStatus(),
          ips: {
            lan: netInfo.lanIps,
            tailscale: netInfo.tailscaleIps,
          },
          hosts: store.getHosts(),
          counts: store.getCounts(),
          muted: getMuted(),
          watchers: {
            codexSqlite: codexWatcher.getStatus(),
            macosNotify: macosWatcher.getStatus(),
            herdr: herdrWatcher.getStatus(),
          },
        });
        return;
      }

      // GET /api/sessions
      if (method === 'GET' && pathname === '/api/sessions') {
        const hostParam = urlObj.searchParams.get('host');
        const toolParam = urlObj.searchParams.get('tool');
        const view = urlObj.searchParams.get('view') || 'grouped';

        const filters = {};
        if (hostParam && hostParam !== 'all') filters.host = hostParam;
        if (toolParam && toolParam !== 'all') filters.tool = toolParam;

        const sessions = store.listSessions(filters);
        const groups = groupSessionsByTool(sessions);
        sendJson(res, 200, {
          ok: true,
          view,
          sessions,
          groups,
          counts: store.getCounts(filters),
          muted: getMuted(),
          hosts: store.getHosts(),
          updatedAt: Date.now(),
        });
        return;
      }

      // POST /api/events
      if (method === 'POST' && pathname === '/api/events') {
        const body = await readJsonBody(req);
        const rawEvents = Array.isArray(body?.events) ? body.events : [body];
        if (rawEvents.length === 0) {
          sendJson(res, 400, { ok: false, error: 'EMPTY_EVENTS', message: 'No events provided' });
          return;
        }

        const effectiveHost = getEffectiveHostAlias();
        const defaultOsHostname = os.hostname();
        const isLocalOrigin = isLoopbackRequest(req) && !isUpstreamForwardedRequest(req);
        const defaults = { host: effectiveHost, hostOs: config.os };
        const normalizedList = rawEvents.map((item) => {
          const patched =
            isLocalOrigin &&
            item &&
            typeof item === 'object' &&
            effectiveHost &&
            (!item.host || item.host === defaultOsHostname || item.host === config.hostAlias)
              ? { ...item, host: effectiveHost }
              : item;
          return normalizeEvent(patched, defaults);
        });
        const results = normalizedList.map((ev) => store.ingestEvent(ev, defaults));

        const fromUpstream = isUpstreamForwardedRequest(req);
        for (const result of results) {
          handleIngestedResult(result, { fromUpstream });
        }

        sendJson(res, 200, {
          ok: true,
          accepted: results.length,
          sessions: results.map((r) => r.session),
        });
        return;
      }

      // GET /api/stream
      if (method === 'GET' && pathname === '/api/stream') {
        const rawClient = (urlObj.searchParams.get('client') || 'web').trim().toLowerCase();
        const clientType =
          rawClient === 'menubar' || rawClient === 'tray' || rawClient === 'web'
            ? rawClient
            : 'web';

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'Access-Control-Allow-Origin': '*',
        });
        res.flushHeaders?.();

        const clientId = nextClientId++;
        sseClients.set(clientId, { id: clientId, res, clientType, connectedAt: Date.now() });

        const snapshot = buildSnapshot();
        res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);

        const cleanup = () => {
          sseClients.delete(clientId);
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
        return;
      }

      // POST /api/sessions/read-all
      if (method === 'POST' && pathname === '/api/sessions/read-all') {
        const body = await readJsonBody(req);
        const host = body?.host && body.host !== 'all' ? String(body.host) : undefined;
        const updated = store.markAllRead({ host });
        if (!isUpstreamForwardedRequest(req)) {
          upstreamForwarder.forwardMarkAllRead(host);
        }
        const snap = buildSnapshot();
        broadcast('state_change', {
          reason: 'read_all',
          updated,
          ...(host ? { host } : {}),
          ...snap,
        });
        sendJson(res, 200, { ok: true, updated });
        return;
      }

      // POST /api/sessions/:id/read
      const readMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/read$/);
      if (method === 'POST' && readMatch) {
        let sessionId;
        try {
          sessionId = decodeURIComponent(readMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid_uri' });
          return;
        }
        const session = store.markRead(sessionId);
        if (!session) {
          sendJson(res, 404, { ok: false, error: 'not_found' });
          return;
        }
        if (!isUpstreamForwardedRequest(req)) {
          upstreamForwarder.forwardMarkRead(sessionId);
        }
        const snap = buildSnapshot();
        broadcast('state_change', {
          reason: 'mark_read',
          updated: 1,
          sessionId,
          ...snap,
        });
        sendJson(res, 200, { ok: true, session });
        return;
      }

      // POST /api/sessions/:id/focus
      const focusMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/focus$/);
      if (method === 'POST' && focusMatch) {
        let sessionId;
        try {
          sessionId = decodeURIComponent(focusMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid_uri' });
          return;
        }
        const existing = store.getSession(sessionId);
        if (!existing) {
          sendJson(res, 404, { ok: false, error: 'not_found' });
          return;
        }
        const session = store.markRead(sessionId);
        if (!isUpstreamForwardedRequest(req)) {
          upstreamForwarder.forwardMarkRead(sessionId);
        }
        const focusResult = options.focusToolWindow
          ? await options.focusToolWindow(
              { tool: session.tool, cwd: session.cwd, host: session.host },
              { config },
            )
          : await focusToolWindow(
              { tool: session.tool, cwd: session.cwd, host: session.host },
              { config, execFileAsync: options.execFileAsync },
            );

        const snap = buildSnapshot();
        broadcast('state_change', {
          reason: 'focus',
          updated: existing.unread ? 1 : 0,
          sessionId,
          ...snap,
        });

        sendJson(res, 200, {
          ok: true,
          focused: Boolean(focusResult.focused),
          method: focusResult.method || 'none',
          ...(focusResult.reason ? { reason: focusResult.reason } : {}),
          session,
        });
        return;
      }

      // DELETE /api/sessions/:id
      const deleteSessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (method === 'DELETE' && deleteSessionMatch) {
        let sessionId;
        try {
          sessionId = decodeURIComponent(deleteSessionMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid_uri' });
          return;
        }
        const deleted = store.deleteSession(sessionId);
        if (!deleted) {
          sendJson(res, 404, { ok: false, error: 'not_found' });
          return;
        }
        if (!isUpstreamForwardedRequest(req)) {
          upstreamForwarder.forwardDeleteSession(sessionId);
        }
        const snap = buildSnapshot();
        broadcast('state_change', {
          reason: 'delete',
          sessionId,
          ...snap,
        });
        sendJson(res, 200, { ok: true, deleted: true, sessionId });
        return;
      }

      // POST /api/tools/:tool/read-all
      const toolReadMatch = pathname.match(/^\/api\/tools\/([^/]+)\/read-all$/);
      if (method === 'POST' && toolReadMatch) {
        let rawTool;
        try {
          rawTool = decodeURIComponent(toolReadMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid_uri' });
          return;
        }
        const tool = normalizeTool(rawTool);
        const body = await readJsonBody(req);
        const host = body?.host && body.host !== 'all' ? String(body.host) : undefined;
        const updated = store.markAllRead({ tool, host });
        if (!isUpstreamForwardedRequest(req)) {
          upstreamForwarder.forwardToolReadAll(tool, host);
        }
        const snap = buildSnapshot();
        broadcast('state_change', {
          reason: 'tool_read_all',
          updated,
          tool,
          ...(host ? { host } : {}),
          ...snap,
        });
        sendJson(res, 200, { ok: true, tool, updated });
        return;
      }

      // GET /api/relay
      if (method === 'GET' && pathname === '/api/relay') {
        const effective = getEffectiveRelayConfig();
        sendJson(res, 200, {
          ok: true,
          relay: {
            ...relayClient.getStatus(),
            key: effective.key,
          },
        });
        return;
      }

      // POST /api/relay
      if (method === 'POST' && pathname === '/api/relay') {
        const body = await readJsonBody(req);
        const prev = getEffectiveRelayConfig();
        const enabled = typeof body?.enabled === 'boolean' ? body.enabled : prev.enabled;
        const url =
          body?.url !== undefined ? normalizeRelayUrl(body.url) : prev.url;
        if (enabled && !url) {
          sendJson(res, 400, {
            ok: false,
            error: 'missing_relay_url',
            message: '请填写有效的 Alma Relay 地址（如 https://alma-relay.example.com）',
          });
          return;
        }
        let code =
          body?.regenerateCode === true
            ? generateRelayCode()
            : body?.code !== undefined
              ? String(body.code || '').trim()
              : prev.code;
        if (code && !/^[A-Za-z0-9_-]{16,128}$/.test(code)) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_relay_code',
            message: '连接码长度需在 16-128 位之间，仅支持字母、数字、- 和 _',
          });
          return;
        }
        if (enabled && !code) {
          code = generateRelayCode();
        }
        const key = body?.key !== undefined ? String(body.key || '').trim() : prev.key;
        const nextRelay = { enabled, url, code, key };
        store.setState('relay_config', nextRelay);
        relayClient.configure(nextRelay);
        if (server.listening && options.startRelay !== false) {
          if (nextRelay.enabled) {
            relayClient.start(nextRelay);
          } else {
            relayClient.stop();
          }
        }
        sendJson(res, 200, {
          ok: true,
          relay: {
            ...relayClient.getStatus(),
            key: nextRelay.key,
          },
        });
        return;
      }

      // GET /api/upstream
      if (method === 'GET' && pathname === '/api/upstream') {
        sendJson(res, 200, {
          ok: true,
          hostAlias: getEffectiveHostAlias(),
          upstream: upstreamForwarder.getStatus(),
        });
        return;
      }

      // POST /api/upstream
      if (method === 'POST' && pathname === '/api/upstream') {
        const body = await readJsonBody(req);
        const prev = getEffectiveUpstreamConfig();
        const enabled = typeof body?.enabled === 'boolean' ? body.enabled : prev.enabled;
        const url =
          body?.url !== undefined ? normalizeUpstreamUrl(body.url) : prev.url;
        if (enabled && !url) {
          sendJson(res, 400, {
            ok: false,
            error: 'missing_upstream_url',
            message: '请填写有效的中心 Hub 地址（如 https://tellme.example.com 或 http://1.2.3.4:3789）',
          });
          return;
        }
        let token = prev.token;
        if (body?.clearToken === true) {
          token = '';
        } else if (typeof body?.token === 'string' && body.token.trim()) {
          token = body.token.trim();
        }
        const timeoutMs =
          body?.timeoutMs !== undefined ? normalizeTimeoutMs(body.timeoutMs) : prev.timeoutMs;
        const pullEnabled =
          typeof body?.pullEnabled === 'boolean' ? body.pullEnabled : prev.pullEnabled;
        if (typeof body?.hostAlias === 'string' && body.hostAlias.trim()) {
          const cleanAlias = body.hostAlias.trim().slice(0, 64);
          store.setState('host_alias', cleanAlias);
          upstreamForwarder.setHostAlias(cleanAlias);
          try {
            saveConfig({ hostAlias: cleanAlias }, resolvedConfigPath);
          } catch {
            // Non-fatal if config file is read-only
          }
        }
        const nextUpstream = { enabled, url, token, timeoutMs, pullEnabled };
        store.setState('upstream_config', nextUpstream);
        upstreamForwarder.configure(nextUpstream);
        if (server.listening && options.startUpstreamPull !== false) {
          if (nextUpstream.enabled && nextUpstream.pullEnabled) {
            upstreamForwarder.startPull();
          } else {
            upstreamForwarder.stopPull();
          }
        }
        sendJson(res, 200, {
          ok: true,
          hostAlias: getEffectiveHostAlias(),
          upstream: upstreamForwarder.getStatus(),
        });
        return;
      }

      // POST /api/upstream/test
      if (method === 'POST' && pathname === '/api/upstream/test') {
        const body = await readJsonBody(req);
        const prev = getEffectiveUpstreamConfig();
        const result = await upstreamForwarder.testConnection({
          url: body?.url !== undefined ? body.url : prev.url,
          token:
            body?.clearToken === true
              ? ''
              : typeof body?.token === 'string' && body.token.trim()
                ? body.token.trim()
                : prev.token,
          timeoutMs: body?.timeoutMs !== undefined ? body.timeoutMs : prev.timeoutMs,
        });
        sendJson(res, result.ok ? 200 : 502, result);
        return;
      }

      // GET /api/bark
      if (method === 'GET' && pathname === '/api/bark') {
        sendJson(res, 200, { ok: true, bark: getEffectiveBarkConfig() });
        return;
      }

      // POST /api/bark
      if (method === 'POST' && pathname === '/api/bark') {
        const body = await readJsonBody(req);
        const nextBark = {
          enabled: Boolean(body?.enabled),
          url: String(body?.url || '').trim(),
          sound: String(body?.sound || '').trim(),
          dashboardUrl: String(body?.dashboardUrl || '').trim(),
        };
        store.setState('bark_config', nextBark);
        sendJson(res, 200, { ok: true, bark: nextBark });
        return;
      }

      // POST /api/bark/test
      if (method === 'POST' && pathname === '/api/bark/test') {
        const body = await readJsonBody(req);
        const current = getEffectiveBarkConfig();
        const testBark = {
          enabled: true,
          url: String(body?.url || current.url || '').trim(),
          sound: String(body?.sound || current.sound || '').trim(),
          dashboardUrl: String(body?.dashboardUrl || current.dashboardUrl || '').trim(),
        };
        if (!testBark.url) {
          sendJson(res, 400, { ok: false, error: 'missing_bark_url', message: '请先填写 Bark 推送地址或 Device Key' });
          return;
        }
        const results = await dispatchRemoteNotification(
          {
            title: 'TellMe · iPad Bark 测试通知',
            subtitle: '【tellme】Bark 推送通道连接成功',
            body: '锁屏或切后台时，AI 会话完成与待审批将通过苹果 APNs 秒达您的 iPad。',
            tool: 'antigravity',
            status: 'completed',
            host: config.hostAlias,
          },
          {
            ...config,
            muted: false,
            remoteNotifiers: { bark: testBark },
          },
        );
        const barkResult = results.find((r) => r.name === 'bark');
        const delivered = Boolean(barkResult?.ok && barkResult?.result?.ok);
        sendJson(res, delivered ? 200 : 502, {
          ok: delivered,
          result: barkResult || null,
        });
        return;
      }

      // POST /api/shutdown (loopback-only graceful shutdown for desktop client upgrades/uninstall)
      if (method === 'POST' && pathname === '/api/shutdown') {
        if (!isLoopbackRequest(req)) {
          sendJson(res, 403, {
            ok: false,
            error: 'forbidden_non_loopback',
            message: 'Shutdown endpoint is only allowed from local loopback',
          });
          return;
        }
        sendJson(res, 200, { ok: true, shuttingDown: true });
        setTimeout(() => {
          if (typeof options.onShutdown === 'function') {
            options.onShutdown('API_SHUTDOWN');
          } else {
            stop().catch(() => {});
          }
        }, 50).unref?.();
        return;
      }

      // POST /api/mute
      if (method === 'POST' && pathname === '/api/mute') {
        const body = await readJsonBody(req);
        const nextMuted = typeof body?.muted === 'boolean' ? body.muted : !getMuted();
        store.setState('muted', nextMuted);
        broadcast('mute_change', { muted: nextMuted });
        sendJson(res, 200, { ok: true, muted: nextMuted });
        return;
      }

      // Static frontend fallback
      if (!pathname.startsWith('/api/') && (method === 'GET' || method === 'HEAD')) {
        serveStatic(req, res, pathname);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'not_found' });
    } catch (err) {
      if (err instanceof ProtocolError) {
        sendJson(res, err.statusCode || 400, {
          ok: false,
          error: err.code,
          message: err.message,
        });
        return;
      }
      sendJson(res, 500, {
        ok: false,
        error: 'internal_error',
        message: err?.message || 'Unexpected error',
      });
    }
  });

  function readTranscriptTail(filePath, maxBytes = 32768) {
    const stat = fs.statSync(filePath);
    const readSize = Math.min(stat.size, maxBytes);
    if (readSize <= 0) return { stat, tail: '' };
    const fd = fs.openSync(filePath, 'r');
    let tail = '';
    try {
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      tail = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    return { stat, tail };
  }

  function parseTranscriptEntries(tail) {
    if (!tail) return [];
    const entries = [];
    const lines = tail.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine?.trim();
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

  function parseLastTranscriptEntry(tail) {
    const entries = parseTranscriptEntries(tail);
    return entries.length > 0 ? entries[entries.length - 1] : null;
  }

  function isCanceledTranscriptEntry(entry) {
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

  const ANTIGRAVITY_QUOTA_ERROR_RE =
    /RESOURCE_EXHAUSTED|baseline quota|individual quota|quota\b[^\n]{0,40}\b(?:reached|exceeded|limit|exhausted)|ai credit overages|\bcode\s*429\b/i;

  function formatDetectedQuotaSummary(text) {
    const compact = String(text || '').replace(/\s+/g, ' ').trim();
    const resetMatch =
      compact.match(/Resets?\s+in\s+([^.,;\n]+)/i) ||
      compact.match(/refresh(?:es)?\s+on\s+([^.,;\n]+)/i);
    if (resetMatch && resetMatch[1]) {
      const hint = resetMatch[1].trim().slice(0, 32);
      return `已达模型额度上限（${hint}后刷新）`;
    }
    return '已达模型额度上限，请刷新或切换模型';
  }

  function readAntigravityConversationSummary(sessionId, transcriptPath = '') {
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
        if (!fs.existsSync(dbPath)) continue;
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const row = db
            .prepare(
              'SELECT status, not_fully_idle, killed, step_count, last_modified_time FROM conversation_summaries WHERE conversation_id = ?',
            )
            .get(sessionId);
          if (row) return row;
        } finally {
          db.close();
        }
      } catch {
        // ignore unreadable or locked summary db
      }
    }
    return null;
  }

  function detectAntigravitySessionError(filePath, session, now) {
    try {
      const { stat, tail } = readTranscriptTail(filePath, 65536);
      const quietMs = now - stat.mtimeMs;
      const idleSinceUpdate = now - (Number(session?.updatedAt) || 0);
      if (quietMs < 5_000 || idleSinceUpdate < 5_000) return null;

      const startedAt = Number(session?.startedAt) || 0;
      if (startedAt > 0 && stat.mtimeMs + 2000 < startedAt) return null;

      const entries = parseTranscriptEntries(tail);
      if (entries.length === 0) return null;

      const last = entries[entries.length - 1];
      if (!last || isCanceledTranscriptEntry(last) || isCompletedPlannerResponse(last)) {
        return null;
      }

      // Check recent entries in the current turn (after the latest USER_INPUT / PLANNER_RESPONSE)
      // for explicit quota exhaustion errors (e.g. RESOURCE_EXHAUSTED / code 429).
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
        // Skip advisory low-quota warnings like "[quota] model ... is low on quota (2% remaining)"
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

      const dbRow = readAntigravityConversationSummary(session?.rawSessionId, session?.transcriptPath || filePath);
      const dbStatus = String(dbRow?.status || '').trim().toUpperCase();

      if (explicitQuotaError) {
        if (dbStatus === 'CASCADE_RUN_STATUS_RUNNING' && quietMs < 15_000) {
          return null;
        }
        if (dbStatus === 'CASCADE_RUN_STATUS_IDLE' || quietMs >= 15_000) {
          return explicitQuotaError;
        }
      }

      // Antigravity writes model error / quota limit banners as a step that increments
      // conversation_summaries.step_count and transitions status to CASCADE_RUN_STATUS_IDLE
      // without appending the error step to transcript.jsonl.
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

  function detectTranscriptCanceled(filePath, session, now) {
    try {
      const { stat, tail } = readTranscriptTail(filePath, 32768);
      const last = parseLastTranscriptEntry(tail);
      if (!isCanceledTranscriptEntry(last)) return false;
      // Avoid racing against a brand-new turn whose USER_INPUT hasn't been flushed yet
      const idleSinceUpdate = now - (Number(session?.updatedAt) || 0);
      if (idleSinceUpdate < 2000) return false;
      const startedAt = Number(session?.startedAt) || 0;
      if (startedAt > 0 && stat.mtimeMs + 2000 < startedAt) return false;
      return true;
    } catch {
      return false;
    }
  }

  function isCompletedPlannerResponse(entry) {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.type !== 'PLANNER_RESPONSE') return false;
    if (String(entry.status || '').trim().toUpperCase() !== 'DONE') return false;
    return !Array.isArray(entry.tool_calls) || entry.tool_calls.length === 0;
  }

  function extractGenericSystemHeader(content) {
    if (!content || typeof content !== 'string') return '';
    if (/(?:^|\n)Showing lines \d+-\d+ of \d+/.test(content)) return '';
    const cutIdx = content.search(/\r?\n(?:Command output|Log output):/);
    return cutIdx >= 0 ? content.slice(0, cutIdx) : content;
  }

  function isChildTranscriptActive(childLog, now, maxQuietMs = 120_000) {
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
      const { stat, tail } = readTranscriptTail(target, 32768);
      if (now - stat.mtimeMs >= maxQuietMs) return false;
      const last = parseLastTranscriptEntry(tail);
      if (isCanceledTranscriptEntry(last) || isCompletedPlannerResponse(last)) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function collectKnownChildConversations(filePath, tailChildIds) {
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

  function parseTimerDurationMs(raw) {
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

  function inspectPendingBackgroundActivity(filePath) {
    try {
      const { tail } = readTranscriptTail(filePath, 131072);
      if (!tail) return { hasPendingTask: false, hasActiveChild: false };
      if (isCanceledTranscriptEntry(parseLastTranscriptEntry(tail))) {
        return { hasPendingTask: false, hasActiveChild: false };
      }
      const now = Date.now();
      const BG_TASK_MAX_AGE_MS = 2 * 60 * 60 * 1000;
      const TIMER_EXPIRY_GRACE_MS = 30 * 1000;
      const activeTasks = new Set();
      const recurringCronTasks = new Set();
      const timerConditions = new Map();
      const pendingScheduleTimers = [];
      const childConvIds = new Set();
      for (const line of tail.split(/\r?\n/)) {
        const trimmed = line?.trim();
        if (!trimmed || !trimmed.startsWith('{')) continue;
        let entry;
        try {
          entry = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (!entry) continue;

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

  const INSTANT_APPROVAL_TOOLS = new Set(['ask_question', 'ask_custom_permission']);

  function unquoteTranscriptArg(val) {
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

  function detectPendingToolApproval(filePath, now) {
    try {
      const { stat, tail } = readTranscriptTail(filePath, 262144);
      const quietMs = now - stat.mtimeMs;
      if (quietMs < 3_000 || quietMs > 30 * 60 * 1000) return null;
      const entries = parseTranscriptEntries(tail);
      if (entries.length === 0) return null;

      const last = entries[entries.length - 1];
      if (!last || isCanceledTranscriptEntry(last)) return null;
      if (last.type === 'USER_INPUT' || isCompletedPlannerResponse(last)) return null;

      // Scan backwards to the latest PLANNER_RESPONSE in the current turn.
      // Only detect explicit interactive prompt tools (ask_question / ask_custom_permission);
      // never guess permission approval for ordinary tools (run_command, call_mcp_tool, file ops)
      // because normal slow execution leaves transcript.jsonl quiet and causes false alerts.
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
    if (!sessionId || typeof sessionId !== 'string') return 0;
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
    const home = os.homedir();
    if (home) {
      candidates.push(path.join(home, '.gemini', 'antigravity', 'annotations', `${sessionId}.pbtxt`));
      candidates.push(path.join(home, '.gemini', 'antigravity-cli', 'annotations', `${sessionId}.pbtxt`));
      candidates.push(path.join(home, '.gemini', 'antigravity-ide', 'annotations', `${sessionId}.pbtxt`));
    }

    const seen = new Set();
    for (const filePath of candidates) {
      if (seen.has(filePath)) continue;
      seen.add(filePath);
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

  function reconcileStaleRunningSessions() {
    try {
      const sessions = store.listSessions({ view: 'flat' });
      const now = Date.now();
      let changed = 0;
      const localHost = getEffectiveHostAlias();
      for (const s of sessions) {
        if (s.host !== localHost) {
          // Reconcile orphaned remote running sessions (e.g. source host powered off or remote herdr host unreachable).
          // Use updatedAt + 1 so an older upstream snapshot cannot resurrect it, while any genuine fresher update from
          // an online host still wins; never forward remote-host stale_reconcile back upstream.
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
        // Local Codex sessions have dedicated rollout-aware lifecycle reconciliation in codex-sqlite.mjs
        // (10m/30m thresholds + terminal event detection); do not prematurely kill them with the 90s generic rule.
        if (s.tool === 'codex') continue;
        const idleSinceUpdate = now - (Number(s.updatedAt) || 0);

        if (s.transcriptPath && typeof s.transcriptPath === 'string') {
          const compactPath = s.transcriptPath.endsWith('transcript_full.jsonl')
            ? s.transcriptPath.replace(/transcript_full\.jsonl$/, 'transcript.jsonl')
            : s.transcriptPath;
          const targetPath = fs.existsSync(compactPath) ? compactPath : s.transcriptPath;
          if (fs.existsSync(targetPath)) {
            // 0) Immediately reconcile manually canceled Antigravity/agy sessions (no Stop hook fires on cancel)
            if (
              (s.status === 'running' || s.status === 'waiting_input') &&
              (s.tool === 'antigravity' || s.tool === 'agy') &&
              detectTranscriptCanceled(targetPath, s, now)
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

            // 0.5) Detect Antigravity/agy quota limit or model error termination (may not fire Stop hook)
            if (
              s.status === 'running' &&
              (s.tool === 'antigravity' || s.tool === 'agy')
            ) {
              const detectedError = detectAntigravitySessionError(targetPath, s, now);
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
              const pendingApproval = detectPendingToolApproval(targetPath, now);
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
                const { tail } = readTranscriptTail(targetPath, 32768);
                const last = parseLastTranscriptEntry(tail);
                if (
                  !isCanceledTranscriptEntry(last) &&
                  !isCompletedPlannerResponse(last) &&
                  inspectPendingBackgroundActivity(targetPath).hasActiveChild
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
              const { stat, tail } = readTranscriptTail(targetPath, 32768);
              const quietMs = now - stat.mtimeMs;
              const { hasPendingTask, hasActiveChild } = inspectPendingBackgroundActivity(targetPath);
              if (hasActiveChild) {
                // Active Swarm worker or subagent verified live on disk — never mark coordinator stale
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
                const notFromPreviousTurn = !(startedAt > 0 && stat.mtimeMs + 2000 < startedAt);
                if (notFromPreviousTurn && isCompletedPlannerResponse(parseLastTranscriptEntry(tail))) {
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
              // Refresh updatedAt and forward a lightweight keepalive so the cloud hub knows this long-running task is still alive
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
    }
  }

  let reconcileTimer = null;

  async function start() {
    if (startWatchersFlag) {
      reconcileStaleRunningSessions();
      codexWatcher.start();
      macosWatcher.start();
      herdrWatcher.start();
      if (!reconcileTimer) {
        const reconcileIntervalMs =
          Number.isFinite(Number(options.reconcileIntervalMs)) && Number(options.reconcileIntervalMs) >= 100
            ? Number(options.reconcileIntervalMs)
            : 3000;
        reconcileTimer = setInterval(() => {
          reconcileStaleRunningSessions();
        }, reconcileIntervalMs);
        reconcileTimer.unref?.();
      }
    }

    if (!heartbeatTimer) {
      heartbeatTimer = setInterval(() => {
        for (const [clientId, client] of sseClients.entries()) {
          if (client.res.writableEnded || client.res.destroyed) {
            sseClients.delete(clientId);
            continue;
          }
          try {
            client.res.write(': ping\n\n');
          } catch {
            sseClients.delete(clientId);
          }
        }
      }, 20000);
      heartbeatTimer.unref?.();
    }

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('error', onError);
        reject(err);
      };
      server.once('error', onError);
      server.listen(config.listenPort, config.listenHost, () => {
        server.off('error', onError);
        const addr = server.address();
        actualPort = typeof addr === 'object' && addr ? addr.port : config.listenPort;
        resolve();
      });
    });

    if (options.startRelay !== false) {
      const effectiveRelay = getEffectiveRelayConfig();
      if (effectiveRelay.enabled && effectiveRelay.url && effectiveRelay.code) {
        relayClient.start(effectiveRelay);
      }
    }

    if (options.startUpstreamPull !== false) {
      const effectiveUpstream = getEffectiveUpstreamConfig();
      if (effectiveUpstream.enabled && effectiveUpstream.url && effectiveUpstream.pullEnabled) {
        upstreamForwarder.startPull();
      }
    }

    return {
      port: actualPort,
      host: config.listenHost,
      url: `http://127.0.0.1:${actualPort}`,
    };
  }

  async function stop() {
    upstreamForwarder.stopPull();
    relayClient.stop();
    if (reconcileTimer) {
      clearInterval(reconcileTimer);
      reconcileTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    codexWatcher.stop();
    macosWatcher.stop();
    herdrWatcher.stop();

    for (const client of sseClients.values()) {
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();

    if (server.listening) {
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
    }

    if (ownsStore) {
      store.close();
    }
  }

  return {
    server,
    store,
    config,
    getPort: () => actualPort,
    getActiveClients: () => Array.from(getActiveClientTypes()),
    getWatcherStatus: () => ({
      codexSqlite: codexWatcher.getStatus(),
      macosNotify: macosWatcher.getStatus(),
    }),
    getRelayStatus: () => relayClient.getStatus(),
    getUpstreamStatus: () => upstreamForwarder.getStatus(),
    broadcast,
    reconcileStaleRunningSessions,
    start,
    stop,
    close: stop,
  };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    const resolvedArg = fs.realpathSync(process.argv[1]);
    const resolvedSelf = fs.realpathSync(__filename);
    return pathToFileURL(resolvedArg).href === pathToFileURL(resolvedSelf).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isDirectRun()) {
  const hub = createTellMeServer({
    onShutdown: (signal) => shutdown(signal),
  });
  let stopping = false;

  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`[tellme] Received ${signal}, shutting down...`);
    await hub.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  const parentPid = Number.parseInt(String(process.env.TELLME_PARENT_PID || ''), 10);
  const watchedBundlePath = String(process.env.TELLME_BUNDLE_PATH || '').trim();
  if ((Number.isFinite(parentPid) && parentPid > 1) || watchedBundlePath) {
    const parentWatchTimer = setInterval(() => {
      if (Number.isFinite(parentPid) && parentPid > 1) {
        try {
          process.kill(parentPid, 0);
        } catch (err) {
          if (err && err.code === 'ESRCH') {
            shutdown('PARENT_EXIT');
            return;
          }
        }
      }
      if (watchedBundlePath && !fs.existsSync(watchedBundlePath)) {
        shutdown('BUNDLE_REMOVED');
      }
    }, 4000);
    parentWatchTimer.unref?.();
  }

  hub
    .start()
    .then(async ({ port, host }) => {
      const net = await getNetworkInfo(port);
      console.log(`[tellme] Hub listening on http://${host}:${port}`);
      console.log(`[tellme] Local:     ${net.urls.local}`);
      if (net.urls.lan) console.log(`[tellme] LAN:       ${net.urls.lan}`);
      if (net.urls.tailscale) console.log(`[tellme] Tailscale: ${net.urls.tailscale}`);
      if (net.urls.magicDns) console.log(`[tellme] MagicDNS:  ${net.urls.magicDns}`);
    })
    .catch((err) => {
      console.error('[tellme] Failed to start Hub:', err);
      process.exit(1);
    });
}
