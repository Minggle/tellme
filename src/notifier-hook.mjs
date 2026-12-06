const registry = new Map();

export function registerNotifier(name, handler) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new TypeError('Notifier name must be a non-empty string');
  }
  if (typeof handler !== 'function') {
    throw new TypeError('Notifier handler must be a function');
  }
  registry.set(name.trim(), handler);
}

export function unregisterNotifier(name) {
  return registry.delete(String(name || '').trim());
}

export function listNotifiers() {
  return Array.from(registry.keys());
}

export function clearCustomNotifiers() {
  for (const key of registry.keys()) {
    if (key !== 'ntfy' && key !== 'bark' && key !== 'webhook') {
      registry.delete(key);
    }
  }
}

async function sendNtfy(eventPayload, config) {
  const ntfy = config?.remoteNotifiers?.ntfy;
  if (!ntfy?.enabled || !ntfy?.url) return { skipped: true, channel: 'ntfy' };

  const baseUrl = String(ntfy.url).replace(/\/+$/, '');
  const topic = String(ntfy.topic || 'tellme').replace(/^\/+/, '');
  const targetUrl = `${baseUrl}/${encodeURIComponent(topic)}`;

  const headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    Title: String(eventPayload.title || 'TellMe Notification'),
  };
  if (ntfy.token) {
    headers.Authorization = `Bearer ${ntfy.token}`;
  }
  if (eventPayload.status === 'waiting_input' || eventPayload.status === 'error') {
    headers.Priority = 'high';
  }

  const res = await fetch(targetUrl, {
    method: 'POST',
    headers,
    body: String(eventPayload.body || eventPayload.summary || eventPayload.status || ''),
    signal: AbortSignal.timeout(1500),
  });
  return { ok: res.ok, status: res.status, channel: 'ntfy' };
}

async function sendBark(eventPayload, config) {
  const bark = config?.remoteNotifiers?.bark;
  if (!bark?.enabled || !bark?.url) return { skipped: true, channel: 'bark' };

  const res = await fetch(String(bark.url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: eventPayload.title || 'TellMe',
      body: eventPayload.body || eventPayload.summary || '',
      group: eventPayload.tool || 'tellme',
    }),
    signal: AbortSignal.timeout(1500),
  });
  return { ok: res.ok, status: res.status, channel: 'bark' };
}

async function sendWebhook(eventPayload, config) {
  const webhook = config?.remoteNotifiers?.webhook;
  if (!webhook?.enabled || !webhook?.url) return { skipped: true, channel: 'webhook' };

  const headers = {
    'Content-Type': 'application/json',
    ...(webhook.headers && typeof webhook.headers === 'object' ? webhook.headers : {}),
  };

  const res = await fetch(String(webhook.url), {
    method: 'POST',
    headers,
    body: JSON.stringify(eventPayload),
    signal: AbortSignal.timeout(1500),
  });
  return { ok: res.ok, status: res.status, channel: 'webhook' };
}

registerNotifier('ntfy', sendNtfy);
registerNotifier('bark', sendBark);
registerNotifier('webhook', sendWebhook);

export async function dispatchRemoteNotification(eventPayload, config = {}) {
  if (!eventPayload || config?.muted) {
    return [];
  }

  const entries = Array.from(registry.entries());
  const settled = await Promise.allSettled(
    entries.map(async ([name, handler]) => {
      try {
        const result = await handler(eventPayload, config);
        return { name, ok: true, result };
      } catch (err) {
        return { name, ok: false, error: err?.message || String(err) };
      }
    }),
  );

  return settled.map((item, idx) => {
    if (item.status === 'fulfilled') return item.value;
    return {
      name: entries[idx]?.[0] || 'unknown',
      ok: false,
      error: item.reason?.message || String(item.reason),
    };
  });
}
