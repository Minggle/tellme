import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getConfigPath, getDbPath, loadConfig, saveConfig } from './config.mjs';
import { dispatchRemoteNotification } from './notifier-hook.mjs';
import { focusToolWindow, getNetworkInfo, sendNativeNotification } from './platform.mjs';
import {
  ProtocolError,
  TOOL_META,
  computeCounts,
  groupSessionsByTool,
  normalizeEvent,
  normalizeTool,
} from './protocol.mjs';
import { createReconciler } from './reconciler.mjs';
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
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isLoopbackHostHeader(hostHeader) {
  if (typeof hostHeader !== 'string') return false;
  const raw = hostHeader.trim();
  if (!raw || /[\s/\\@?#]/.test(raw)) return false;
  if (raw === '::1') return true;
  try {
    const parsed = new URL(`http://${raw}`);
    if (parsed.pathname !== '/' || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return false;
    }
    return LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isLoopbackOriginUrl(parsedUrl) {
  if (!parsedUrl) return false;
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return false;
  return LOOPBACK_HOSTNAMES.has(parsedUrl.hostname.toLowerCase());
}

function maskBarkUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const segments = parsed.pathname.split('/').filter(Boolean);
      if (segments.length === 0) return parsed.origin;
      const maskedSegments = segments.map((seg, idx) => {
        if (idx === 0 && seg !== 'push') {
          return seg.length <= 6 ? '***' : `${seg.slice(0, 3)}***${seg.slice(-3)}`;
        }
        return seg;
      });
      return `${parsed.origin}/${maskedSegments.join('/')}`;
    } catch {
      return '***';
    }
  }
  return trimmed.length <= 6 ? '***' : `${trimmed.slice(0, 3)}***${trimmed.slice(-3)}`;
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));
    return pkg.version || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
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
      counts: computeCounts(sessions),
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
    getHostAlias: getEffectiveHostAlias,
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

  function getSanitizedBarkConfig() {
    const bark = getEffectiveBarkConfig();
    return {
      enabled: bark.enabled,
      hasUrl: Boolean(bark.url),
      urlMasked: maskBarkUrl(bark.url),
      sound: bark.sound,
      dashboardUrl: bark.dashboardUrl,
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
    getHostAlias: getEffectiveHostAlias,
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
    getHostAlias: getEffectiveHostAlias,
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
    getHostAlias: getEffectiveHostAlias,
    hostOs: config.os,
    execFileAsync: options.herdrExecFileAsync,
    onEvent: (res) => handleIngestedResult(res, { fromLocalWatcher: true }),
  });

  function hasValidToken(req, urlObj) {
    if (!config.token) return false;
    const candidate = extractRequestToken(req, urlObj);
    return timingSafeMatch(candidate, config.token);
  }

  function isTrustedOrigin(req) {
    const rawOrigin = req.headers?.origin;
    const secFetchSite = String(req.headers?.['sec-fetch-site'] || '').trim().toLowerCase();

    if (rawOrigin === undefined || rawOrigin === null || String(rawOrigin).trim() === '') {
      return secFetchSite !== 'cross-site';
    }

    const originStr = String(rawOrigin).trim();
    if (originStr.toLowerCase() === 'null') {
      return false;
    }

    let parsed;
    try {
      parsed = new URL(originStr);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }

    if (isLoopbackOriginUrl(parsed)) {
      return true;
    }

    // Direct loopback connection without proxy headers: never allow non-loopback Origin (anti-DNS-rebinding)
    if (isLoopbackRequest(req)) {
      return false;
    }

    // Alma Relay tunneled request: allow configured relay origin
    if (req.headers?.['x-tellme-relay'] === '1') {
      const effectiveRelay = getEffectiveRelayConfig();
      if (effectiveRelay.url) {
        try {
          if (new URL(effectiveRelay.url).origin === parsed.origin) {
            return true;
          }
        } catch {
          // ignore malformed relay url
        }
      }
    }

    const originHost = parsed.host.toLowerCase();
    const reqHost = String(req.headers?.host || '').trim().toLowerCase();
    if (reqHost && originHost === reqHost) {
      return true;
    }

    const forwardedHost = String(req.headers?.['x-forwarded-host'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    if (forwardedHost && originHost === forwardedHost) {
      return true;
    }

    return false;
  }

  function buildCorsHeaders(req) {
    const rawOrigin = req.headers?.origin;
    if (!rawOrigin || !isTrustedOrigin(req)) {
      return {};
    }
    return {
      'Access-Control-Allow-Origin': String(rawOrigin).trim(),
      Vary: 'Origin',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-TellMe-Token',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    };
  }

  function isSensitiveOrWriteRoute(method, pathname) {
    if (method !== 'GET' && method !== 'HEAD') return true;
    return (
      pathname === '/api/info' ||
      pathname === '/api/relay' ||
      pathname === '/api/upstream' ||
      pathname === '/api/bark' ||
      pathname === '/api/shutdown'
    );
  }

  function isAuthorized(req, urlObj) {
    if (!config.token) return true;
    if (isPublicRoute(req.method, urlObj.pathname)) return true;
    if (
      config.allowLoopbackWithoutToken !== false &&
      isLoopbackRequest(req) &&
      isLoopbackHostHeader(req.headers?.host)
    ) {
      return true;
    }
    return hasValidToken(req, urlObj);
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
    const corsHeaders = buildCorsHeaders(req);
    const replyJson = (statusCode, data) => sendJson(res, statusCode, data, corsHeaders);

    try {
      const hostHeader = req.headers?.host || '127.0.0.1';
      const urlObj = new URL(req.url || '/', `http://${hostHeader}`);
      const pathname = urlObj.pathname;
      const method = req.method || 'GET';

      if (method === 'OPTIONS') {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }

      if (isSensitiveOrWriteRoute(method, pathname)) {
        // Anti-DNS-rebinding: reject direct loopback requests carrying a non-loopback Host header
        if (isLoopbackRequest(req) && !isLoopbackHostHeader(req.headers?.host)) {
          replyJson(403, { ok: false, error: 'forbidden_host' });
          return;
        }
        // Reject untrusted cross-origin browser requests unless authenticated with a valid token
        if (!hasValidToken(req, urlObj) && !isTrustedOrigin(req)) {
          replyJson(403, { ok: false, error: 'forbidden_cross_origin' });
          return;
        }
      }

      if (!isAuthorized(req, urlObj)) {
        replyJson(401, { ok: false, error: 'unauthorized' });
        return;
      }

      // GET /api/health
      if (method === 'GET' && pathname === '/api/health') {
        replyJson(200, {
          ok: true,
          version,
          uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
          host: getEffectiveHostAlias(),
          os: config.os,
        });
        return;
      }

      // GET /api/info
      if (method === 'GET' && pathname === '/api/info') {
        const forceRefresh = urlObj.searchParams.get('refresh') === '1';
        const netInfo = options.getNetworkInfo
          ? await options.getNetworkInfo(actualPort, { forceRefresh })
          : await getNetworkInfo(actualPort, { forceRefresh });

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

        replyJson(200, {
          ok: true,
          host: getEffectiveHostAlias(),
          os: config.os,
          port: actualPort,
          authRequired: Boolean(config.token),
          hasToken: Boolean(config.token),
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
        replyJson(200, {
          ok: true,
          view,
          sessions,
          groups,
          counts: computeCounts(sessions),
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
          replyJson(400, { ok: false, error: 'EMPTY_EVENTS', message: 'No events provided' });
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

        replyJson(200, {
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
          ...corsHeaders,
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
        replyJson(200, { ok: true, updated });
        return;
      }

      // POST /api/sessions/:id/read
      const readMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/read$/);
      if (method === 'POST' && readMatch) {
        let sessionId;
        try {
          sessionId = decodeURIComponent(readMatch[1]);
        } catch {
          replyJson(400, { ok: false, error: 'invalid_uri' });
          return;
        }
        const session = store.markRead(sessionId);
        if (!session) {
          replyJson(404, { ok: false, error: 'not_found' });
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
        replyJson(200, { ok: true, session });
        return;
      }

      // POST /api/sessions/:id/focus
      const focusMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/focus$/);
      if (method === 'POST' && focusMatch) {
        let sessionId;
        try {
          sessionId = decodeURIComponent(focusMatch[1]);
        } catch {
          replyJson(400, { ok: false, error: 'invalid_uri' });
          return;
        }
        const existing = store.getSession(sessionId);
        if (!existing) {
          replyJson(404, { ok: false, error: 'not_found' });
          return;
        }
        const session = store.markRead(sessionId);
        if (!isUpstreamForwardedRequest(req)) {
          upstreamForwarder.forwardMarkRead(sessionId);
        }
        const effectiveConfig = { ...config, hostAlias: getEffectiveHostAlias() };
        const focusResult = options.focusToolWindow
          ? await options.focusToolWindow(
              { tool: session.tool, cwd: session.cwd, host: session.host },
              { config: effectiveConfig },
            )
          : await focusToolWindow(
              { tool: session.tool, cwd: session.cwd, host: session.host },
              { config: effectiveConfig, execFileAsync: options.execFileAsync },
            );

        const snap = buildSnapshot();
        broadcast('state_change', {
          reason: 'focus',
          updated: existing.unread ? 1 : 0,
          sessionId,
          ...snap,
        });

        replyJson(200, {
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
          replyJson(400, { ok: false, error: 'invalid_uri' });
          return;
        }
        const deleted = store.deleteSession(sessionId);
        if (!deleted) {
          replyJson(404, { ok: false, error: 'not_found' });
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
        replyJson(200, { ok: true, deleted: true, sessionId });
        return;
      }

      // POST /api/tools/:tool/read-all
      const toolReadMatch = pathname.match(/^\/api\/tools\/([^/]+)\/read-all$/);
      if (method === 'POST' && toolReadMatch) {
        let rawTool;
        try {
          rawTool = decodeURIComponent(toolReadMatch[1]);
        } catch {
          replyJson(400, { ok: false, error: 'invalid_uri' });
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
        replyJson(200, { ok: true, tool, updated });
        return;
      }

      // GET /api/relay
      if (method === 'GET' && pathname === '/api/relay') {
        getEffectiveRelayConfig();
        replyJson(200, {
          ok: true,
          relay: relayClient.getStatus(),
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
          replyJson(400, {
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
          replyJson(400, {
            ok: false,
            error: 'invalid_relay_code',
            message: '连接码长度需在 16-128 位之间，仅支持字母、数字、- 和 _',
          });
          return;
        }
        if (enabled && !code) {
          code = generateRelayCode();
        }
        let key = prev.key;
        if (body?.clearKey === true) {
          key = '';
        } else if (typeof body?.key === 'string' && body.key.trim()) {
          key = body.key.trim();
        }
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
        replyJson(200, {
          ok: true,
          relay: relayClient.getStatus(),
        });
        return;
      }

      // GET /api/upstream
      if (method === 'GET' && pathname === '/api/upstream') {
        replyJson(200, {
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
          replyJson(400, {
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
        replyJson(200, {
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
        replyJson(result.ok ? 200 : 502, result);
        return;
      }

      // GET /api/bark
      if (method === 'GET' && pathname === '/api/bark') {
        replyJson(200, { ok: true, bark: getSanitizedBarkConfig() });
        return;
      }

      // POST /api/bark
      if (method === 'POST' && pathname === '/api/bark') {
        const body = await readJsonBody(req);
        const prev = getEffectiveBarkConfig();
        let url = prev.url;
        if (body?.clearUrl === true) {
          url = '';
        } else if (typeof body?.url === 'string' && body.url.trim()) {
          url = body.url.trim();
        }
        const nextBark = {
          enabled: typeof body?.enabled === 'boolean' ? body.enabled : prev.enabled,
          url,
          sound: body?.sound !== undefined ? String(body.sound || '').trim() : prev.sound,
          dashboardUrl:
            body?.dashboardUrl !== undefined ? String(body.dashboardUrl || '').trim() : prev.dashboardUrl,
        };
        store.setState('bark_config', nextBark);
        replyJson(200, { ok: true, bark: getSanitizedBarkConfig() });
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
          replyJson(400, { ok: false, error: 'missing_bark_url', message: '请先填写 Bark 推送地址或 Device Key' });
          return;
        }
        const results = await dispatchRemoteNotification(
          {
            title: 'TellMe · iPad Bark 测试通知',
            subtitle: '【tellme】Bark 推送通道连接成功',
            body: '锁屏或切后台时，AI 会话完成与待审批将通过苹果 APNs 秒达您的 iPad。',
            tool: 'antigravity',
            status: 'completed',
            host: getEffectiveHostAlias(),
          },
          {
            ...config,
            muted: false,
            remoteNotifiers: { bark: testBark },
          },
        );
        const barkResult = results.find((r) => r.name === 'bark');
        const delivered = Boolean(barkResult?.ok && barkResult?.result?.ok);
        replyJson(delivered ? 200 : 502, {
          ok: delivered,
          result: barkResult || null,
        });
        return;
      }

      // POST /api/shutdown (strictly local loopback + loopback Host + no untrusted cross-site Origin)
      if (method === 'POST' && pathname === '/api/shutdown') {
        const secFetchSite = String(req.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
        const hasUntrustedOrigin = !isTrustedOrigin(req) || secFetchSite === 'cross-site';
        if (!isLoopbackRequest(req) || !isLoopbackHostHeader(req.headers?.host) || hasUntrustedOrigin) {
          replyJson(403, {
            ok: false,
            error: 'forbidden_non_loopback',
            message: 'Shutdown endpoint is only allowed from local loopback',
          });
          return;
        }
        replyJson(200, { ok: true, shuttingDown: true });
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
        replyJson(200, { ok: true, muted: nextMuted });
        return;
      }

      // Static frontend fallback
      if (!pathname.startsWith('/api/') && (method === 'GET' || method === 'HEAD')) {
        serveStatic(req, res, pathname);
        return;
      }

      replyJson(404, { ok: false, error: 'not_found' });
    } catch (err) {
      if (err instanceof ProtocolError) {
        replyJson(err.statusCode || 400, {
          ok: false,
          error: err.code,
          message: err.message,
        });
        return;
      }
      replyJson(500, {
        ok: false,
        error: 'internal_error',
        message: err?.message || 'Unexpected error',
      });
    }
  });

  const reconciler = createReconciler({
    store,
    config,
    options,
    getEffectiveHostAlias,
    upstreamForwarder,
    handleIngestedResult,
    broadcast,
    buildSnapshot,
  });
  const reconcileStaleRunningSessions = reconciler.reconcileStaleRunningSessions;

  let reconcileTimer = null;
  let pruneTimer = null;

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

    if (!pruneTimer && !process.env.NODE_TEST_CONTEXT && options.enableAutoPrune !== false) {
      pruneTimer = setInterval(() => {
        try {
          // Only auto-prune standalone local hubs or central cloud hubs (skip downstream hubs pulling from cloud)
          if (!getEffectiveUpstreamConfig().enabled) {
            store.pruneOldSessions();
          }
        } catch {
          // ignore periodic prune errors
        }
      }, 6 * 60 * 60 * 1000);
      pruneTimer.unref?.();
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
    if (pruneTimer) {
      clearInterval(pruneTimer);
      pruneTimer = null;
    }
    reconciler.clearCaches();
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
