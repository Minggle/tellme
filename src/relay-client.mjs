import crypto from 'node:crypto';
import http from 'node:http';

const BIN = Object.freeze({
  HCHUNK: 1, // agent -> relay: response body bytes
  HBODY: 2, // relay -> agent: request body bytes
  WBIN: 3, // both: binary WebSocket message
  WTEXT: 4, // both: UTF-8 text WebSocket message
});

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function generateRelayCode() {
  return crypto.randomBytes(32).toString('base64url');
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

export function normalizeRelayUrl(rawUrl) {
  let cleaned = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!cleaned) return '';
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleaned)) {
    cleaned = `https://${cleaned}`;
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

export function buildRelayClientBaseUrl(relayUrl, code) {
  const base = normalizeRelayUrl(relayUrl);
  const cleanCode = String(code || '').trim();
  if (!base || !cleanCode) return '';
  return `${base}/c/${encodeURIComponent(cleanCode)}`;
}

export function encodeBinaryFrame(kind, id, payload) {
  const idBytes = textEncoder.encode(String(id));
  if (idBytes.length > 255) {
    throw new Error('Relay binary frame id too long');
  }
  const bytes =
    typeof payload === 'string'
      ? textEncoder.encode(payload)
      : payload instanceof Uint8Array
        ? payload
        : new Uint8Array(payload);
  const out = new Uint8Array(2 + idBytes.length + bytes.length);
  out[0] = kind;
  out[1] = idBytes.length;
  out.set(idBytes, 2);
  out.set(bytes, 2 + idBytes.length);
  return out;
}

export function decodeBinaryFrame(raw) {
  const view =
    raw instanceof Uint8Array
      ? raw
      : raw instanceof ArrayBuffer
        ? new Uint8Array(raw)
        : ArrayBuffer.isView(raw)
          ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          : null;
  if (!view || view.length < 2 || view.length < 2 + view[1]) return null;
  const id = textDecoder.decode(view.subarray(2, 2 + view[1]));
  return {
    kind: view[0],
    id,
    data: view.subarray(2 + view[1]),
  };
}

function sanitizeHeadersForLocalProxy(rawHeaders = {}, hasStreamBody = false) {
  const headers = {};
  if (rawHeaders && typeof rawHeaders === 'object') {
    for (const [key, val] of Object.entries(rawHeaders)) {
      if (val === undefined || val === null) continue;
      const lower = key.toLowerCase();
      if (
        lower === 'host' ||
        lower === 'connection' ||
        lower === 'keep-alive' ||
        lower === 'transfer-encoding' ||
        lower === 'upgrade' ||
        lower === 'accept-encoding'
      ) {
        continue;
      }
      if (hasStreamBody && lower === 'content-length') {
        continue;
      }
      headers[lower] = Array.isArray(val) ? val.join(', ') : String(val);
    }
  }
  // Always mark forwarded requests so Hub never treats them as loopback bypass.
  headers['x-forwarded-for'] = headers['x-forwarded-for']
    ? `${headers['x-forwarded-for']}, alma-relay`
    : 'alma-relay';
  headers['x-tellme-relay'] = '1';
  headers['accept-encoding'] = 'identity';
  return headers;
}

function normalizeResponseHeaders(resHeaders = {}) {
  const out = {};
  for (const [key, val] of Object.entries(resHeaders)) {
    if (val === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === 'connection' || lower === 'keep-alive' || lower === 'transfer-encoding') {
      continue;
    }
    out[key] = Array.isArray(val) ? val.join(', ') : String(val);
  }
  return out;
}

/**
 * Alma Relay agent client for TellMe Hub.
 * Connects outbound to `wss://<relay>/agent?th=<sha256(code)>` and tunnels:
 *  1) Short HTTP requests (`hreq`) -> local TellMe Hub HTTP server (127.0.0.1:port)
 *  2) Long-lived WebSockets (`wopen` on `/api/ws`) -> in-process TellMe event broadcast
 */
export function createRelayClient(options = {}) {
  const {
    getLocalPort,
    getSnapshot,
    authorizeWs,
    hostAlias = 'tellme-hub',
    getHostAlias,
    version = '0.0.8',
    WebSocketImpl = globalThis.WebSocket,
    onStatusChange,
  } = options;

  const resolveHostAlias = () => {
    if (typeof getHostAlias === 'function') {
      const val = String(getHostAlias() || '').trim();
      if (val) return val;
    }
    return hostAlias;
  };

  let currentConfig = {
    enabled: false,
    url: '',
    code: '',
    key: '',
  };

  let ws = null;
  let stopped = true;
  let proto = 1;
  let backoffMs = 1000;
  let reconnectTimer = null;
  let resumeExpireTimer = null;
  let connectionSeq = 0;

  // In-flight proxied HTTP requests: id -> { req, res, done }
  const inflightHttp = new Map();
  // Active bridged client WebSockets: id -> { id, clientType, connectedAt }
  const virtualSockets = new Map();

  let statusState = {
    state: 'disabled', // disabled | connecting | connected | reconnecting | auth_failed | error
    connected: false,
    protocol: 0,
    lastError: '',
    lastConnectedAt: null,
    clientCount: 0,
  };

  function emitStatus(patch = {}) {
    statusState = {
      ...statusState,
      ...patch,
      clientCount: virtualSockets.size,
    };
    try {
      onStatusChange?.(getStatus());
    } catch {
      // ignore listener errors
    }
  }

  function sendJson(frame) {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  function sendBinary(kind, id, payload) {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(encodeBinaryFrame(kind, id, payload));
      return true;
    } catch {
      return false;
    }
  }

  function sendHttpChunk(id, chunk) {
    const bytes = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk);
    if (proto >= 2) {
      return sendBinary(BIN.HCHUNK, id, bytes);
    }
    return sendJson({ t: 'hchunk', id, b: Buffer.from(bytes).toString('base64') });
  }

  function sendWsText(id, text) {
    if (proto >= 2) {
      return sendBinary(BIN.WTEXT, id, text);
    }
    return sendJson({ t: 'wmsg', id, s: String(text) });
  }

  function cleanupInflightHttp() {
    for (const [id, entry] of inflightHttp.entries()) {
      try {
        entry.req?.destroy();
      } catch {
        // ignore
      }
      try {
        entry.res?.destroy();
      } catch {
        // ignore
      }
      inflightHttp.delete(id);
    }
  }

  function clearTimers() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (resumeExpireTimer) {
      clearTimeout(resumeExpireTimer);
      resumeExpireTimer = null;
    }
  }

  function handleHttpRequest(frame) {
    const id = String(frame.id || '');
    if (!id) return;

    const port = typeof getLocalPort === 'function' ? getLocalPort() : 0;
    if (!port) {
      sendJson({ t: 'herr', id, message: 'TellMe Hub is not listening' });
      return;
    }

    const method = String(frame.method || 'GET').toUpperCase();
    const reqPath = typeof frame.path === 'string' && frame.path.startsWith('/') ? frame.path : '/';
    const isStreamed = Boolean(frame.stream);
    const headers = sanitizeHeadersForLocalProxy(frame.headers, isStreamed);

    const entry = { req: null, res: null, done: false };
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        entry.res = res;
        sendJson({
          t: 'hres',
          id,
          status: res.statusCode || 200,
          headers: normalizeResponseHeaders(res.headers),
        });

        res.on('data', (chunk) => {
          if (entry.done) return;
          sendHttpChunk(id, chunk);
        });

        res.on('end', () => {
          if (entry.done) return;
          entry.done = true;
          inflightHttp.delete(id);
          sendJson({ t: 'hend', id });
        });

        res.on('error', (err) => {
          if (entry.done) return;
          entry.done = true;
          inflightHttp.delete(id);
          sendJson({ t: 'herr', id, message: err?.message || 'Local response error' });
        });
      },
    );

    entry.req = req;
    inflightHttp.set(id, entry);

    req.on('error', (err) => {
      if (entry.done) return;
      entry.done = true;
      inflightHttp.delete(id);
      sendJson({ t: 'herr', id, message: err?.message || 'Local proxy error' });
    });

    if (!isStreamed) {
      if (typeof frame.b === 'string' && frame.b.length > 0) {
        req.write(Buffer.from(frame.b, 'base64'));
      }
      req.end();
    }
  }

  function handleWsOpen(frame) {
    const id = String(frame.id || '');
    if (!id) return;

    let urlObj;
    try {
      urlObj = new URL(frame.path || '/', 'http://relay.local');
    } catch {
      sendJson({ t: 'werr', id, message: 'Invalid WebSocket path' });
      return;
    }

    if (urlObj.pathname !== '/api/ws') {
      sendJson({ t: 'werr', id, message: `Unsupported WebSocket path: ${urlObj.pathname}` });
      return;
    }

    if (typeof authorizeWs === 'function' && !authorizeWs(urlObj)) {
      sendJson({ t: 'werr', id, message: 'Unauthorized' });
      return;
    }

    const rawClient = (urlObj.searchParams.get('client') || 'web').trim().toLowerCase();
    const clientType =
      rawClient === 'android' || rawClient === 'menubar' || rawClient === 'tray' || rawClient === 'web'
        ? rawClient
        : 'web';

    virtualSockets.set(id, {
      id,
      clientType,
      connectedAt: Date.now(),
    });
    sendJson({ t: 'wopened', id });
    emitStatus();

    // Immediately deliver current snapshot so the client renders/syncs without an extra roundtrip.
    if (typeof getSnapshot === 'function') {
      const snapshot = getSnapshot();
      sendWsText(id, JSON.stringify({ event: 'snapshot', data: snapshot }));
    }
  }

  function handleClientWsMessage(id, rawText) {
    if (!virtualSockets.has(id)) return;
    try {
      const msg = JSON.parse(rawText);
      if (msg?.type === 'ping') {
        sendWsText(id, JSON.stringify({ event: 'pong', data: { ts: Date.now() } }));
      } else if (msg?.type === 'snapshot' && typeof getSnapshot === 'function') {
        sendWsText(id, JSON.stringify({ event: 'snapshot', data: getSnapshot() }));
      }
    } catch {
      // Ignore malformed client control frames
    }
  }

  function handleBinaryMessage(rawBytes) {
    const frame = decodeBinaryFrame(rawBytes);
    if (!frame) return;

    if (frame.kind === BIN.HBODY) {
      const entry = inflightHttp.get(frame.id);
      if (!entry || entry.done) return;
      const bytes = Buffer.from(frame.data);
      entry.req.write(bytes, () => {
        sendJson({ t: 'hack', id: frame.id, n: bytes.length });
      });
      return;
    }

    if (frame.kind === BIN.WTEXT) {
      handleClientWsMessage(frame.id, textDecoder.decode(frame.data));
    }
  }

  function handleJsonFrame(frame) {
    switch (frame.t) {
      case 'registered': {
        proto = frame.proto >= 2 ? 2 : 1;
        backoffMs = 1000;
        if (resumeExpireTimer) {
          clearTimeout(resumeExpireTimer);
          resumeExpireTimer = null;
        }
        if (Array.isArray(frame.resumed)) {
          const kept = new Set(frame.resumed);
          for (const id of virtualSockets.keys()) {
            if (!kept.has(id)) virtualSockets.delete(id);
          }
        }
        emitStatus({
          state: 'connected',
          connected: true,
          protocol: proto,
          lastError: '',
          lastConnectedAt: Date.now(),
        });
        break;
      }

      case 'error': {
        const msg = String(frame.message || 'Relay registration error');
        emitStatus({
          state: 'auth_failed',
          connected: false,
          lastError: msg,
        });
        break;
      }

      case 'hreq':
        handleHttpRequest(frame);
        break;

      case 'hreqend': {
        const entry = inflightHttp.get(String(frame.id || ''));
        if (entry && !entry.done) {
          entry.req.end();
        }
        break;
      }

      case 'hcancel': {
        const id = String(frame.id || '');
        const entry = inflightHttp.get(id);
        if (entry) {
          entry.done = true;
          inflightHttp.delete(id);
          try {
            entry.req?.destroy();
          } catch {
            // ignore
          }
          try {
            entry.res?.destroy();
          } catch {
            // ignore
          }
        }
        break;
      }

      case 'wopen':
        handleWsOpen(frame);
        break;

      case 'wmsg': {
        const id = String(frame.id || '');
        if (typeof frame.s === 'string') {
          handleClientWsMessage(id, frame.s);
        }
        break;
      }

      case 'wclose': {
        const id = String(frame.id || '');
        if (virtualSockets.delete(id)) {
          emitStatus();
        }
        break;
      }

      default:
        break;
    }
  }

  function scheduleReconnect(delayMs) {
    if (stopped) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!stopped) connect();
    }, delayMs);
    reconnectTimer.unref?.();
  }

  function connect() {
    if (stopped) return;
    const baseUrl = normalizeRelayUrl(currentConfig.url);
    const code = String(currentConfig.code || '').trim();
    if (!currentConfig.enabled || !baseUrl || !code) {
      emitStatus({ state: 'disabled', connected: false, lastError: '' });
      return;
    }
    if (typeof WebSocketImpl !== 'function') {
      emitStatus({
        state: 'error',
        connected: false,
        lastError: 'WebSocket runtime unavailable (requires Node >= 22)',
      });
      return;
    }

    const tokenHash = sha256Hex(code);
    const wsBase = baseUrl.replace(/^http/i, 'ws');
    const agentUrl = `${wsBase}/agent?th=${tokenHash}`;
    const seq = ++connectionSeq;

    emitStatus({
      state: statusState.lastConnectedAt ? 'reconnecting' : 'connecting',
      connected: false,
    });

    let socket;
    try {
      socket = new WebSocketImpl(agentUrl);
      socket.binaryType = 'arraybuffer';
    } catch (err) {
      emitStatus({
        state: 'error',
        connected: false,
        lastError: err?.message || 'Failed to construct WebSocket',
      });
      scheduleReconnect(backoffMs);
      backoffMs = Math.min(backoffMs * 2, 30000);
      return;
    }

    ws = socket;

    socket.addEventListener('open', () => {
      if (seq !== connectionSeq || stopped) {
        try {
          socket.close(1000, 'stale');
        } catch {
          // ignore
        }
        return;
      }
      const registerFrame = {
        t: 'register',
        tokenHash,
        name: resolveHostAlias(),
        ver: version,
        proto: 2,
        resume: Array.from(virtualSockets.keys()),
      };
      if (currentConfig.key) {
        registerFrame.key = currentConfig.key;
      }
      sendJson(registerFrame);
    });

    socket.addEventListener('message', async (event) => {
      if (seq !== connectionSeq || stopped) return;
      const data = event.data;
      if (typeof data === 'string') {
        try {
          handleJsonFrame(JSON.parse(data));
        } catch {
          // ignore malformed JSON
        }
        return;
      }
      if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        handleBinaryMessage(data);
      } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
        handleBinaryMessage(await data.arrayBuffer());
      }
    });

    socket.addEventListener('error', () => {
      if (seq !== connectionSeq || stopped) return;
      if (statusState.state !== 'auth_failed') {
        emitStatus({
          state: 'reconnecting',
          connected: false,
          lastError: statusState.lastError || 'Relay socket error',
        });
      }
    });

    socket.addEventListener('close', (event) => {
      if (seq !== connectionSeq) return;
      ws = null;
      cleanupInflightHttp();

      if (stopped) {
        virtualSockets.clear();
        emitStatus({ state: 'disabled', connected: false, protocol: 0 });
        return;
      }

      const closeCode = Number(event?.code || 0);
      const closeReason = String(event?.reason || '');

      // Keep virtualSockets during alma-relay's 30s resume grace window.
      if (virtualSockets.size > 0 && !resumeExpireTimer) {
        resumeExpireTimer = setTimeout(() => {
          resumeExpireTimer = null;
          if (!statusState.connected) {
            virtualSockets.clear();
            emitStatus();
          }
        }, 30000);
        resumeExpireTimer.unref?.();
      }

      if (closeCode === 4003 || closeCode === 4401 || closeCode === 4002) {
        emitStatus({
          state: 'auth_failed',
          connected: false,
          lastError: closeReason || statusState.lastError || `Relay rejected (${closeCode})`,
        });
        scheduleReconnect(15000);
        return;
      }

      if (closeCode === 4000) {
        // Another agent registered the same tokenHash. Back off longer to avoid reconnect storm.
        emitStatus({
          state: 'error',
          connected: false,
          lastError: 'Duplicate relay code connected elsewhere (close 4000)',
        });
        scheduleReconnect(30000);
        return;
      }

      emitStatus({
        state: 'reconnecting',
        connected: false,
        lastError: closeReason || statusState.lastError || `Disconnected (${closeCode || 'network'})`,
      });
      const wait = backoffMs;
      backoffMs = Math.min(backoffMs * 2, 30000);
      scheduleReconnect(wait);
    });
  }

  function configure(nextCfg = {}) {
    const normalized = {
      enabled: Boolean(nextCfg?.enabled),
      url: normalizeRelayUrl(nextCfg?.url || ''),
      code: String(nextCfg?.code || '').trim(),
      key: String(nextCfg?.key || '').trim(),
    };
    const changed =
      normalized.enabled !== currentConfig.enabled ||
      normalized.url !== currentConfig.url ||
      normalized.code !== currentConfig.code ||
      normalized.key !== currentConfig.key;

    currentConfig = normalized;

    if (!stopped && changed) {
      restart();
    }
    return getStatus();
  }

  function start(initialCfg) {
    if (initialCfg) {
      currentConfig = {
        enabled: Boolean(initialCfg.enabled),
        url: normalizeRelayUrl(initialCfg.url || ''),
        code: String(initialCfg.code || '').trim(),
        key: String(initialCfg.key || '').trim(),
      };
    }
    stopped = false;
    backoffMs = 1000;
    clearTimers();
    if (!currentConfig.enabled || !currentConfig.url || !currentConfig.code) {
      emitStatus({ state: 'disabled', connected: false, lastError: '' });
      return;
    }
    connect();
  }

  function stop() {
    stopped = true;
    connectionSeq += 1;
    clearTimers();
    cleanupInflightHttp();
    for (const id of virtualSockets.keys()) {
      sendJson({ t: 'wclose', id, code: 1001, reason: 'Hub shutting down' });
    }
    virtualSockets.clear();
    if (ws) {
      const s = ws;
      ws = null;
      try {
        s.close(1000, 'Hub stopped');
      } catch {
        // ignore
      }
    }
    emitStatus({ state: 'disabled', connected: false, protocol: 0, lastError: '' });
  }

  function restart() {
    const cfg = { ...currentConfig };
    stop();
    start(cfg);
  }

  function broadcast(eventName, payload) {
    if (!ws || ws.readyState !== 1 || virtualSockets.size === 0) return;
    const text = JSON.stringify({ event: eventName, data: payload });
    for (const id of virtualSockets.keys()) {
      sendWsText(id, text);
    }
  }

  function getStatus() {
    const clientUrl =
      currentConfig.enabled && currentConfig.url && currentConfig.code
        ? buildRelayClientBaseUrl(currentConfig.url, currentConfig.code)
        : '';
    return {
      enabled: currentConfig.enabled,
      url: currentConfig.url,
      code: currentConfig.code,
      hasKey: Boolean(currentConfig.key),
      clientUrl,
      state: statusState.state,
      connected: statusState.connected,
      protocol: statusState.protocol,
      lastError: statusState.lastError,
      lastConnectedAt: statusState.lastConnectedAt,
      clientCount: virtualSockets.size,
    };
  }

  function getActiveClientTypes() {
    const types = new Set();
    for (const client of virtualSockets.values()) {
      if (client.clientType) types.add(client.clientType);
    }
    return types;
  }

  return {
    start,
    stop,
    restart,
    configure,
    broadcast,
    getStatus,
    getActiveClientTypes,
  };
}
