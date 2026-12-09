import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getDataDir } from '../src/config.mjs';
import { readStdinText, reportEvent, tryParseJson } from './report.mjs';

const UPSTREAM_TIMEOUT_MS = 3000;

function debugLog(...args) {
  if (process.env.TELLME_DEBUG === '1') {
    console.error('[tellme:codex-wrapper]', ...args);
  }
}

export function getUpstreamConfigPath() {
  if (process.env.TELLME_CODEX_UPSTREAM_PATH) {
    return path.resolve(process.env.TELLME_CODEX_UPSTREAM_PATH);
  }
  return path.join(getDataDir(), 'codex-notify-upstream.json');
}

export function loadUpstreamCommand(upstreamPath = getUpstreamConfigPath()) {
  try {
    if (!fs.existsSync(upstreamPath)) return null;
    const raw = fs.readFileSync(upstreamPath, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === 'string' && parsed[0].trim()) {
      return parsed.map((item) => String(item));
    }
    return null;
  } catch (err) {
    debugLog('Failed loading upstream command:', err?.message || err);
    return null;
  }
}

export function extractCodexPayloadFromArgv(argv = []) {
  for (let i = argv.length - 1; i >= 0; i -= 1) {
    const candidate = argv[i];
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
    const parsed = tryParseJson(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  }
  return null;
}

export function mapCodexPayload(raw = {}, argv = []) {
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const sessionId = String(
    data['thread-id'] ??
      data.thread_id ??
      data.threadId ??
      data.session_id ??
      data.sessionId ??
      '',
  ).trim();
  const cwd = String(data.cwd ?? data.working_directory ?? '').trim();
  const rawType = String(data.type ?? data.event ?? '').trim();

  let event = rawType || 'turn-ended';
  let status;
  if (!rawType || rawType === 'agent-turn-complete' || rawType === 'turn-ended') {
    status = 'completed';
  }

  const summary = String(
    data['last-assistant-message'] ??
      data.last_assistant_message ??
      data.lastAssistantMessage ??
      data.summary ??
      data.message ??
      '',
  ).trim();

  const title = String(data.title || (cwd ? path.basename(cwd) : '')).trim();
  const model = String(data.model ?? data.model_name ?? '').trim();
  const reasoningEffort = String(
    data.reasoning_effort ?? data.reasoningEffort ?? data.effort ?? '',
  ).trim();

  const meta = {
    rawType,
    argvCount: argv.length,
  };
  if (model) meta.model = model;
  if (reasoningEffort) meta.reasoningEffort = reasoningEffort;

  const payload = {
    tool: 'codex',
    event,
    sessionId,
    cwd,
    title,
    summary,
    model,
    reasoningEffort,
    meta,
  };
  if (status) payload.status = status;
  return payload;
}

export function spawnUpstreamCommand(upstreamCmd, passthroughArgv = [], timeoutMs = UPSTREAM_TIMEOUT_MS) {
  return new Promise((resolve) => {
    if (!Array.isArray(upstreamCmd) || upstreamCmd.length === 0) {
      resolve({ executed: false });
      return;
    }

    const [bin, ...baseArgs] = upstreamCmd;
    const args = [...baseArgs, ...passthroughArgv];
    let settled = false;
    let timer = null;
    let child = null;

    const done = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    try {
      child = spawn(bin, args, {
        stdio: 'ignore',
        detached: false,
        windowsHide: true,
      });

      timer = setTimeout(() => {
        debugLog(`Upstream command timed out after ${timeoutMs}ms`);
        try {
          child?.kill('SIGTERM');
        } catch {
          // ignore
        }
        done({ executed: true, timedOut: true });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      child.on('error', (err) => {
        debugLog('Upstream spawn error:', err?.message || err);
        done({ executed: false, error: err?.message || String(err) });
      });

      child.on('close', (code) => {
        done({ executed: true, code });
      });
    } catch (err) {
      debugLog('Upstream spawn threw:', err?.message || err);
      done({ executed: false, error: err?.message || String(err) });
    }
  });
}

async function runCli() {
  try {
    const passthroughArgv = process.argv.slice(2);
    let rawPayload = extractCodexPayloadFromArgv(passthroughArgv);

    if (!rawPayload) {
      const stdinText = await readStdinText(250);
      const parsed = tryParseJson(stdinText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rawPayload = parsed;
      }
    }

    const upstreamCmd = loadUpstreamCommand();
    const eventPayload = mapCodexPayload(rawPayload || {}, passthroughArgv);

    await Promise.allSettled([
      spawnUpstreamCommand(upstreamCmd, passthroughArgv, UPSTREAM_TIMEOUT_MS),
      reportEvent(eventPayload),
    ]);
  } catch (err) {
    debugLog('Wrapper error:', err?.message || err);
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
