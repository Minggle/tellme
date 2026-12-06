import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.mjs';

const DEFAULT_TIMEOUT_MS = 1500;

function debugLog(...args) {
  if (process.env.TELLME_DEBUG === '1') {
    console.error('[tellme:report]', ...args);
  }
}

export function resolveTimeoutMs(explicitTimeoutMs) {
  const candidates = [explicitTimeoutMs, process.env.TELLME_TIMEOUT_MS];
  for (const val of candidates) {
    if (val === undefined || val === null || val === '') continue;
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) {
      return Math.round(num);
    }
  }
  return DEFAULT_TIMEOUT_MS;
}

export async function readStdinText(timeoutMs = 200) {
  if (process.stdin.isTTY) {
    return '';
  }

  return await new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    let timer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
      try {
        process.stdin.pause();
      } catch {
        // ignore
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const onData = (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    };
    const onEnd = () => finish();
    const onError = () => finish();

    if (timeoutMs > 0) {
      timer = setTimeout(finish, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
    process.stdin.resume();
  });
}

export function tryParseJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    debugLog('JSON parse failed:', err?.message || err);
    return null;
  }
}

export async function reportEvent(payload, options = {}) {
  try {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      debugLog('Skipping invalid payload');
      return false;
    }

    const configOverrides = {};
    if (options.dataDir) configOverrides.dataDir = options.dataDir;
    if (options.configPath) configOverrides.configPath = options.configPath;
    if (options.hubUrl) configOverrides.hubUrl = options.hubUrl;
    if (options.token !== undefined) configOverrides.token = options.token;
    if (options.hostAlias) configOverrides.hostAlias = options.hostAlias;

    const config = loadConfig(configOverrides);
    const baseUrl = String(options.hubUrl || config.hubUrl || 'http://127.0.0.1:3789').replace(/\/+$/, '');
    const endpoint = `${baseUrl}/api/events`;
    const timeoutMs = resolveTimeoutMs(options.timeoutMs);

    const enrichedPayload = {
      ...payload,
      host: payload.host || config.hostAlias || os.hostname(),
      hostOs: payload.hostOs || payload.host_os || config.os || process.platform,
    };

    const headers = {
      'Content-Type': 'application/json',
    };
    const token = options.token !== undefined ? String(options.token || '') : String(config.token || '');
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(enrichedPayload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      debugLog(`Hub returned HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    debugLog('Report failed:', err?.message || err);
    return false;
  }
}

function parseCliArgs(argv) {
  const args = {};
  const options = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;

    const eqIdx = token.indexOf('=');
    let key;
    let value;
    if (eqIdx !== -1) {
      key = token.slice(2, eqIdx);
      value = token.slice(eqIdx + 1);
    } else {
      key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        i += 1;
      } else {
        value = 'true';
      }
    }

    switch (key) {
      case 'tool':
        args.tool = value;
        break;
      case 'event':
        args.event = value;
        break;
      case 'status':
        args.status = value;
        break;
      case 'session-id':
      case 'sessionId':
        args.sessionId = value;
        break;
      case 'title':
        args.title = value;
        break;
      case 'summary':
        args.summary = value;
        break;
      case 'cwd':
        args.cwd = value;
        break;
      case 'host':
        args.host = value;
        break;
      case 'host-os':
      case 'hostOs':
        args.hostOs = value;
        break;
      case 'transcript-path':
      case 'transcriptPath':
        args.transcriptPath = value;
        break;
      case 'url':
      case 'hub-url':
        options.hubUrl = value;
        break;
      case 'token':
        options.token = value;
        break;
      case 'timeout-ms':
      case 'timeoutMs':
        options.timeoutMs = Number(value);
        break;
      case 'data-dir':
      case 'dataDir':
        options.dataDir = value;
        break;
      case 'config':
      case 'config-path':
        options.configPath = value;
        break;
      case 'stdin-file':
        try {
          const text = fs.readFileSync(value, 'utf8');
          const parsed = tryParseJson(text);
          if (parsed && typeof parsed === 'object') Object.assign(args, parsed);
        } catch (err) {
          debugLog('Failed reading --stdin-file:', err?.message || err);
        }
        break;
      default:
        break;
    }
  }

  return { args, options };
}

async function runCli() {
  try {
    const { args, options } = parseCliArgs(process.argv.slice(2));
    let stdinPayload = {};

    if (!process.stdin.isTTY) {
      const raw = await readStdinText(250);
      const parsed = tryParseJson(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        stdinPayload = parsed;
      }
    }

    const payload = { ...stdinPayload, ...args };
    if (Object.keys(payload).length > 0 && (payload.tool || payload.events)) {
      await reportEvent(payload, options);
    } else {
      debugLog('No valid tool payload provided to report CLI');
    }
  } catch (err) {
    debugLog('CLI error:', err?.message || err);
  } finally {
    process.exitCode = 0;
  }
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  await runCli();
}
