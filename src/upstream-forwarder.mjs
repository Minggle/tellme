const DEFAULT_TIMEOUT_MS = 8000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 20000;
const MAX_SEND_QUEUE = 200;
const DEFAULT_RETRY_DELAY_MS = 400;
const DEFAULT_PULL_WATCHDOG_MS = 60_000;

export const UPSTREAM_HOP_HEADER = 'x-tellme-upstream-hop';
export const UPSTREAM_FROM_HEADER = 'x-tellme-forwarded-from';

export function normalizeUpstreamUrl(rawUrl) {
  let cleaned = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!cleaned) return '';
  if (!/^https?:\/\//i.test(cleaned)) {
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

export function normalizeTimeoutMs(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(num)));
}

export function isUpstreamForwardedRequest(req) {
  const hop = req?.headers?.[UPSTREAM_HOP_HEADER];
  if (hop === undefined || hop === null) return false;
  const text = Array.isArray(hop) ? hop.join(',') : String(hop);
  return text.trim().length > 0 && text.trim() !== '0';
}

export function createUpstreamForwarder(options = {}) {
  let hostAlias = String(options.hostAlias || 'tellme-hub');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const retryDelayMs =
    Number.isFinite(Number(options.retryDelayMs)) && Number(options.retryDelayMs) >= 0
      ? Number(options.retryDelayMs)
      : DEFAULT_RETRY_DELAY_MS;
  const pullWatchdogMs =
    Number.isFinite(Number(options.pullWatchdogMs)) && Number(options.pullWatchdogMs) >= 50
      ? Number(options.pullWatchdogMs)
      : DEFAULT_PULL_WATCHDOG_MS;
  const onRemoteSnapshot = typeof options.onRemoteSnapshot === 'function' ? options.onRemoteSnapshot : null;
  const onRemoteSession = typeof options.onRemoteSession === 'function' ? options.onRemoteSession : null;
  const onRemoteStateChange = typeof options.onRemoteStateChange === 'function' ? options.onRemoteStateChange : null;

  let currentConfig = {
    enabled: false,
    url: '',
    token: '',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    pullEnabled: true,
  };

  let lastAttemptAt = null;
  let lastSuccessAt = null;
  let lastErrorAt = null;
  let lastError = null;
  let sentCount = 0;
  let failedCount = 0;

  // Ordered FIFO send queue to prevent out-of-order HTTP delivery (e.g. PostInvocation overtaking Stop)
  const sendQueue = [];
  let sendDraining = false;

  // Downstream SSE pull state
  let pullRunning = false;
  let pullConnected = false;
  let pullState = 'stopped';
  let pullLastError = null;
  let pullReceivedCount = 0;
  let pullAbortController = null;
  let pullReconnectTimer = null;
  let pullBackoffMs = 2000;
  let pullSeq = 0;

  function configure(next = {}) {
    currentConfig = {
      enabled: Boolean(next?.enabled),
      url: normalizeUpstreamUrl(next?.url || ''),
      token: String(next?.token || '').trim(),
      timeoutMs: normalizeTimeoutMs(next?.timeoutMs),
      pullEnabled: next?.pullEnabled !== false,
    };
  }

  function setHostAlias(nextAlias) {
    const cleaned = String(nextAlias || '').trim();
    if (cleaned) {
      hostAlias = cleaned;
    }
  }

  function isActive() {
    return Boolean(currentConfig.enabled && currentConfig.url && typeof fetchImpl === 'function');
  }

  function getStatus() {
    return {
      enabled: currentConfig.enabled,
      url: currentConfig.url,
      hasToken: Boolean(currentConfig.token),
      timeoutMs: currentConfig.timeoutMs,
      pullEnabled: currentConfig.pullEnabled,
      pullConnected,
      pullState,
      pullLastError,
      pullReceivedCount,
      lastAttemptAt,
      lastSuccessAt,
      lastErrorAt,
      lastError,
      sentCount,
      failedCount,
    };
  }

  async function sendOnce(method, targetUrl, headers, serializedBody, timeoutMs) {
    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (serializedBody !== undefined) {
      init.body = serializedBody;
    }

    lastAttemptAt = Date.now();
    try {
      const res = await fetchImpl(targetUrl, init);
      if (!res || !res.ok) {
        const status = res?.status || 0;
        const retryable = status === 0 || status === 408 || status === 429 || status >= 500;
        return { ok: false, retryable, error: `HTTP ${status || 'error'}` };
      }
      return { ok: true, retryable: false, error: null };
    } catch (err) {
      return {
        ok: false,
        retryable: true,
        error: err?.name === 'TimeoutError' ? 'timeout' : err?.message || 'network_error',
      };
    }
  }

  async function sendRequest(method, endpointPath, body) {
    if (!isActive()) return false;
    const targetUrl = `${currentConfig.url}${endpointPath}`;
    const headers = {
      [UPSTREAM_HOP_HEADER]: '1',
      [UPSTREAM_FROM_HEADER]: hostAlias,
    };
    if (currentConfig.token) {
      headers.Authorization = `Bearer ${currentConfig.token}`;
    }
    let serializedBody;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      serializedBody = JSON.stringify(body);
    }

    const firstTimeoutMs = currentConfig.timeoutMs;
    let outcome = await sendOnce(method, targetUrl, headers, serializedBody, firstTimeoutMs);
    if (!outcome.ok && outcome.retryable && isActive()) {
      if (retryDelayMs > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, retryDelayMs);
          timer.unref?.();
        });
      }
      if (isActive()) {
        const retryTimeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(firstTimeoutMs, DEFAULT_TIMEOUT_MS));
        outcome = await sendOnce(method, targetUrl, headers, serializedBody, retryTimeoutMs);
      }
    }

    if (outcome.ok) {
      sentCount += 1;
      lastSuccessAt = Date.now();
      lastError = null;
      return true;
    }

    failedCount += 1;
    lastErrorAt = Date.now();
    lastError = outcome.error || 'network_error';
    return false;
  }

  async function drainSendQueue() {
    if (sendDraining) return;
    sendDraining = true;
    try {
      while (sendQueue.length > 0) {
        if (!isActive()) {
          sendQueue.length = 0;
          break;
        }
        const item = sendQueue.shift();
        await sendRequest(item.method, item.endpointPath, item.body);
      }
    } finally {
      sendDraining = false;
      if (sendQueue.length > 0 && isActive()) {
        void drainSendQueue();
      }
    }
  }

  function fireAndForget(method, endpointPath, body, coalesceKey = '') {
    if (!isActive()) return;
    if (coalesceKey && endpointPath === '/api/events') {
      // Coalesce pending events for the same session only if no non-event barrier follows it
      for (let i = sendQueue.length - 1; i >= 0; i -= 1) {
        const queued = sendQueue[i];
        if (queued.endpointPath !== '/api/events') {
          break;
        }
        if (queued.coalesceKey === coalesceKey) {
          queued.body = body;
          if (!sendDraining) {
            Promise.resolve()
              .then(() => drainSendQueue())
              .catch(() => {});
          }
          return;
        }
      }
    }
    if (sendQueue.length >= MAX_SEND_QUEUE) {
      sendQueue.shift();
    }
    sendQueue.push({ method, endpointPath, body, coalesceKey });
    if (!sendDraining) {
      Promise.resolve()
        .then(() => drainSendQueue())
        .catch(() => {});
    }
  }

  function forwardSessionResult(result) {
    if (!isActive() || !result?.session) return;
    const s = result.session;
    const host = s.host || hostAlias || 'local';
    const payload = {
      tool: s.tool,
      host,
      hostOs: s.hostOs || 'unknown',
      sessionId: s.rawSessionId,
      event: s.lastEventType || s.status,
      status: s.status,
      title: s.title || '',
      summary: s.summary || '',
      cwd: s.cwd || '',
      transcriptPath: s.transcriptPath || '',
      timestamp: s.updatedAt || Date.now(),
      meta: s.meta && typeof s.meta === 'object' ? s.meta : {},
    };
    const coalesceKey = `${host}\0${s.tool}\0${s.rawSessionId}`;
    fireAndForget('POST', '/api/events', payload, coalesceKey);
  }

  function forwardMarkRead(sessionId) {
    if (!isActive() || !sessionId) return;
    fireAndForget('POST', `/api/sessions/${encodeURIComponent(sessionId)}/read`, {});
  }

  function forwardMarkAllRead(host) {
    if (!isActive()) return;
    const targetHost = host && host !== 'all' ? String(host) : hostAlias;
    fireAndForget('POST', '/api/sessions/read-all', { host: targetHost });
  }

  function forwardToolReadAll(tool, host) {
    if (!isActive() || !tool) return;
    const targetHost = host && host !== 'all' ? String(host) : hostAlias;
    fireAndForget('POST', `/api/tools/${encodeURIComponent(tool)}/read-all`, { host: targetHost });
  }

  function forwardDeleteSession(sessionId) {
    if (!isActive() || !sessionId) return;
    fireAndForget('DELETE', `/api/sessions/${encodeURIComponent(sessionId)}`);
  }

  async function testConnection(override = {}) {
    const url = normalizeUpstreamUrl(override.url !== undefined ? override.url : currentConfig.url);
    const token = String(override.token !== undefined ? override.token : currentConfig.token).trim();
    const timeoutMs = normalizeTimeoutMs(
      override.timeoutMs !== undefined ? override.timeoutMs : currentConfig.timeoutMs,
    );

    if (!url) {
      return {
        ok: false,
        authOk: false,
        statusCode: 0,
        latencyMs: 0,
        error: '请填写有效的中心 Hub 地址（如 https://tellme.example.com 或 http://1.2.3.4:3789）',
      };
    }

    const started = Date.now();
    try {
      const healthRes = await fetchImpl(`${url}/api/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!healthRes.ok) {
        return {
          ok: false,
          authOk: false,
          statusCode: healthRes.status,
          latencyMs: Date.now() - started,
          error: `中心 Hub 健康检查失败（HTTP ${healthRes.status}）`,
        };
      }
      const health = await healthRes.json().catch(() => null);
      if (!health || health.ok !== true) {
        return {
          ok: false,
          authOk: false,
          statusCode: healthRes.status,
          latencyMs: Date.now() - started,
          error: '目标地址返回的不是有效的 TellMe Hub 服务',
        };
      }

      const authHeaders = {
        [UPSTREAM_HOP_HEADER]: '1',
        [UPSTREAM_FROM_HEADER]: hostAlias,
      };
      if (token) {
        authHeaders.Authorization = `Bearer ${token}`;
      }
      const probeRes = await fetchImpl(`${url}/api/sessions?host=__tellme_upstream_probe__`, {
        method: 'GET',
        headers: authHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Date.now() - started;

      if (probeRes.status === 401 || probeRes.status === 403) {
        return {
          ok: false,
          authOk: false,
          statusCode: probeRes.status,
          latencyMs,
          health,
          error: '中心 Hub 鉴权失败，请检查 Token 是否一致',
        };
      }
      if (!probeRes.ok) {
        return {
          ok: false,
          authOk: false,
          statusCode: probeRes.status,
          latencyMs,
          health,
          error: `中心 Hub 接口返回异常（HTTP ${probeRes.status}）`,
        };
      }

      return {
        ok: true,
        authOk: true,
        statusCode: probeRes.status,
        latencyMs,
        health,
      };
    } catch (err) {
      return {
        ok: false,
        authOk: false,
        statusCode: 0,
        latencyMs: Date.now() - started,
        error: err?.name === 'TimeoutError' ? '连接超时，请检查网络、防火墙或安全组端口' : err?.message || '连接失败',
      };
    }
  }

  function dispatchSseFrame(eventName, rawData) {
    if (!rawData) return;
    let payload;
    try {
      payload = JSON.parse(rawData);
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    pullReceivedCount += 1;
    if (eventName === 'snapshot') {
      onRemoteSnapshot?.(payload, hostAlias);
    } else if (eventName === 'session_upsert') {
      if (payload.session) {
        onRemoteSession?.(payload.session, hostAlias);
      }
    } else if (eventName === 'state_change') {
      onRemoteStateChange?.(payload, hostAlias);
    }
  }

  function schedulePullReconnect(seq) {
    if (!pullRunning || seq !== pullSeq) return;
    if (pullReconnectTimer) {
      clearTimeout(pullReconnectTimer);
      pullReconnectTimer = null;
    }
    pullState = 'reconnecting';
    const delay = pullBackoffMs;
    pullBackoffMs = Math.min(30000, Math.round(pullBackoffMs * 1.6));
    pullReconnectTimer = setTimeout(() => {
      pullReconnectTimer = null;
      if (pullRunning && seq === pullSeq) {
        void runPullLoop(seq);
      }
    }, delay);
    pullReconnectTimer.unref?.();
  }

  async function runPullLoop(seq) {
    if (!pullRunning || seq !== pullSeq) return;
    if (!isActive() || !currentConfig.pullEnabled) {
      pullConnected = false;
      pullState = 'disabled';
      return;
    }

    const controller = new AbortController();
    pullAbortController = controller;
    pullState = pullConnected ? 'connected' : 'connecting';

    const headers = {
      Accept: 'text/event-stream',
      [UPSTREAM_HOP_HEADER]: '1',
      [UPSTREAM_FROM_HEADER]: hostAlias,
    };
    if (currentConfig.token) {
      headers.Authorization = `Bearer ${currentConfig.token}`;
    }

    let watchdogTimer = null;
    let timedOut = false;
    let reader = null;

    const resetWatchdog = () => {
      if (watchdogTimer) clearTimeout(watchdogTimer);
      watchdogTimer = setTimeout(() => {
        watchdogTimer = null;
        if (!pullRunning || seq !== pullSeq) return;
        timedOut = true;
        try {
          controller.abort();
        } catch {
          // ignore
        }
      }, pullWatchdogMs);
      watchdogTimer.unref?.();
    };

    try {
      // Start watchdog before fetchImpl so stalled handshakes/half-open proxies are also caught
      resetWatchdog();
      const res = await fetchImpl(`${currentConfig.url}/api/stream?client=sync`, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      if (!pullRunning || seq !== pullSeq) return;
      if (!res || !res.ok || !res.body) {
        pullConnected = false;
        pullLastError = `HTTP ${res?.status || 'error'}`;
        schedulePullReconnect(seq);
        return;
      }

      pullConnected = true;
      pullState = 'connected';
      pullLastError = null;
      pullBackoffMs = 2000;
      resetWatchdog();

      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (pullRunning && seq === pullSeq) {
        const { value, done } = await reader.read();
        if (done) break;
        resetWatchdog();
        if (!value) continue;
        buffer += decoder.decode(value, { stream: true });

        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          let eventName = 'message';
          const dataLines = [];
          for (const rawLine of block.split(/\r?\n/)) {
            if (!rawLine || rawLine.startsWith(':')) continue;
            if (rawLine.startsWith('event:')) {
              eventName = rawLine.slice(6).trim();
            } else if (rawLine.startsWith('data:')) {
              dataLines.push(rawLine.slice(5).trimStart());
            }
          }
          if (dataLines.length > 0) {
            dispatchSseFrame(eventName, dataLines.join('\n'));
          }
        }
      }

      if (pullRunning && seq === pullSeq) {
        pullConnected = false;
        schedulePullReconnect(seq);
      }
    } catch (err) {
      if (!pullRunning || seq !== pullSeq) return;
      pullConnected = false;
      if (timedOut) {
        pullLastError = 'stream_timeout';
      } else {
        pullLastError = err?.name === 'AbortError' ? null : err?.message || 'stream_error';
      }
      schedulePullReconnect(seq);
    } finally {
      if (watchdogTimer) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
      }
      if (reader) {
        try {
          reader.cancel().catch(() => {});
        } catch {
          // ignore
        }
      }
      if (pullAbortController === controller) {
        pullAbortController = null;
      }
    }
  }

  function stopPull() {
    pullSeq += 1;
    pullRunning = false;
    pullConnected = false;
    pullState = 'stopped';
    if (pullReconnectTimer) {
      clearTimeout(pullReconnectTimer);
      pullReconnectTimer = null;
    }
    if (pullAbortController) {
      try {
        pullAbortController.abort();
      } catch {
        // ignore
      }
      pullAbortController = null;
    }
  }

  function startPull() {
    stopPull();
    if (!isActive() || !currentConfig.pullEnabled) {
      pullState = 'disabled';
      return;
    }
    pullRunning = true;
    pullBackoffMs = 2000;
    const seq = ++pullSeq;
    void runPullLoop(seq);
  }

  return {
    configure,
    setHostAlias,
    isActive,
    getStatus,
    startPull,
    stopPull,
    forwardSessionResult,
    forwardMarkRead,
    forwardMarkAllRead,
    forwardToolReadAll,
    forwardDeleteSession,
    testConnection,
  };
}
