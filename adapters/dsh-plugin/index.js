import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const name = 'tellme-dsh-plugin';

const TRACKED_SESSION_EVENTS = new Set([
  'session/title',
  'turn/start',
  'turn/end',
  'approval/asked',
  'approval/resolved',
]);

function readTellMeSettings(config = {}) {
  const dataDir = process.env.TELLME_DATA_DIR
    ? path.resolve(process.env.TELLME_DATA_DIR)
    : path.join(os.homedir(), '.tellme');
  const configPath = process.env.TELLME_CONFIG_PATH
    ? path.resolve(process.env.TELLME_CONFIG_PATH)
    : path.join(dataDir, 'config.json');

  let fileCfg = {};
  try {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, 'utf8');
      if (raw.trim()) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          fileCfg = parsed;
        }
      }
    }
  } catch {
    // ignore malformed config file
  }

  const hubUrl = String(
    config.hubUrl ||
      process.env.TELLME_URL ||
      process.env.TELLME_HUB_URL ||
      fileCfg.hubUrl ||
      'http://127.0.0.1:3789',
  ).replace(/\/+$/, '');

  const token = String(
    config.token !== undefined
      ? config.token
      : process.env.TELLME_TOKEN !== undefined
        ? process.env.TELLME_TOKEN
        : fileCfg.token || '',
  );

  const host = String(
    config.hostAlias ||
      process.env.TELLME_HOST_ALIAS ||
      fileCfg.hostAlias ||
      os.hostname(),
  );

  const hostOs = String(process.env.TELLME_OS || fileCfg.os || process.platform);

  const timeoutCandidate = Number(config.timeoutMs ?? process.env.TELLME_TIMEOUT_MS ?? 1500);
  const timeoutMs =
    Number.isFinite(timeoutCandidate) && timeoutCandidate > 0 ? Math.round(timeoutCandidate) : 1500;

  return { hubUrl, token, host, hostOs, timeoutMs };
}

async function postToHub(payload, pluginConfig = {}) {
  try {
    const { hubUrl, token, host, hostOs, timeoutMs } = readTellMeSettings(pluginConfig);
    const headers = {
      'Content-Type': 'application/json',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    await fetch(`${hubUrl}/api/events`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        host,
        hostOs,
        ...payload,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (process.env.TELLME_DEBUG === '1') {
      console.error('[tellme:dsh-plugin] Failed posting event:', err?.message || err);
    }
  }
}

function formatProjectSessionTitle(cwd, sessionTitle) {
  const project = cwd ? path.basename(cwd) : '';
  const cleanTitle = String(sessionTitle || '')
    .replace(/\s+/g, ' ')
    .trim();
  const shortTitle = cleanTitle.length > 60 ? `${cleanTitle.slice(0, 59)}…` : cleanTitle;
  if (project && shortTitle && !shortTitle.startsWith('【') && shortTitle.toLowerCase() !== project.toLowerCase()) {
    return `【${project}】${shortTitle}`;
  }
  if (shortTitle) return shortTitle;
  return project ? `【${project}】` : '';
}

function buildPayload(session, eventType, eventData = {}) {
  const header = session?.header || {};
  const sessionId = String(header.id || session?.id || '').trim();
  const cwd = String(header.cwd || session?.cwd || '').trim();
  const headerTitle = String(header.title || session?.title || header.name || '').trim();

  let rawTitle = headerTitle;
  let summary = '';
  const meta = {
    origin: header.origin || '',
  };

  if (eventType === 'session/title') {
    rawTitle = String(eventData?.title || headerTitle).trim();
  } else if (eventType === 'turn/end') {
    const reason = eventData?.reason;
    meta.reason = reason;
    if (typeof reason === 'string' && reason) {
      summary = reason;
    } else if (reason && typeof reason === 'object' && reason.kind) {
      summary = reason.message || reason.kind;
    }
  } else if (eventType === 'approval/asked') {
    const toolName = String(eventData?.toolName || '').trim();
    const reason = String(eventData?.reason || '').trim();
    meta.approvalId = eventData?.id || '';
    meta.toolName = toolName;
    meta.reason = reason;
    summary = [toolName, reason].filter(Boolean).join(': ');
  } else if (eventType === 'approval/resolved') {
    meta.approvalId = eventData?.id || '';
  }

  const title = formatProjectSessionTitle(cwd, rawTitle);
  const model = String(eventData?.model || header.model || session?.model || '').trim();
  const reasoningEffort = String(
    eventData?.reasoningEffort || eventData?.reasoning_effort || header.reasoningEffort || '',
  ).trim();
  if (model) meta.model = model;
  if (reasoningEffort) meta.reasoningEffort = reasoningEffort;

  return {
    tool: 'deepseek_harness',
    event: eventType,
    sessionId,
    cwd,
    title,
    summary,
    model,
    reasoningEffort,
    timestamp: Date.now(),
    data: eventData,
    meta,
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== 'function') {
    return;
  }

  const includeSubagents = Boolean(config.includeSubagents);

  ctx.on('session/event', (session, event) => {
    try {
      if (!session || !event || !TRACKED_SESSION_EVENTS.has(event.type)) {
        return;
      }
      if (!includeSubagents && session.header?.origin === 'subagent') {
        return;
      }
      const payload = buildPayload(session, event.type, event.data || {});
      void postToHub(payload, config);
    } catch {
      // never throw into host session loop
    }
  });

  ctx.on('session/disposed', (session) => {
    try {
      if (!session) return;
      if (!includeSubagents && session.header?.origin === 'subagent') {
        return;
      }
      const payload = buildPayload(session, 'session/disposed', {});
      void postToHub(payload, config);
    } catch {
      // never throw into host session loop
    }
  });
}

export default { name, apply };
