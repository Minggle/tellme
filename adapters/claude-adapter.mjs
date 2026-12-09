import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readStdinText, reportEvent, tryParseJson } from './report.mjs';

function debugLog(...args) {
  if (process.env.TELLME_DEBUG === '1') {
    console.error('[tellme:claude-adapter]', ...args);
  }
}

function readClaudeTranscriptModel(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  try {
    if (!fs.existsSync(transcriptPath)) return '';
    const stat = fs.statSync(transcriptPath);
    const readSize = Math.min(stat.size, 65536);
    if (readSize <= 0) return '';
    const fd = fs.openSync(transcriptPath, 'r');
    let tail = '';
    try {
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      tail = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = tail.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim();
      if (!line || !line.startsWith('{')) continue;
      try {
        const entry = JSON.parse(line);
        const m = entry?.message?.model || entry?.model || '';
        if (typeof m === 'string' && m.trim()) {
          return m.trim();
        }
      } catch {
        // ignore truncated line
      }
    }
    return '';
  } catch {
    return '';
  }
}

export function mapClaudeHook(input = {}, fallbackEvent = '') {
  const data = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const event = String(data.hook_event_name || data.hookEventName || data.event || fallbackEvent || '').trim();
  const sessionId = String(data.session_id || data.sessionId || '').trim();
  const transcriptPath = String(data.transcript_path || data.transcriptPath || '').trim();
  const cwd = String(data.cwd || '').trim();

  const model = String(data.model || data.model_name || readClaudeTranscriptModel(transcriptPath) || '').trim();
  const reasoningEffort = String(
    data.reasoning_effort || data.reasoningEffort || data.effort || data.thinking_level || '',
  ).trim();

  const meta = {};
  if (data.source !== undefined) meta.source = data.source;
  if (data.permission_mode !== undefined) meta.permissionMode = data.permission_mode;
  if (data.stop_hook_active !== undefined) meta.stopHookActive = data.stop_hook_active;
  if (model) meta.model = model;
  if (reasoningEffort) meta.reasoningEffort = reasoningEffort;

  return {
    tool: 'claude',
    event: event || 'Notification',
    sessionId,
    transcriptPath,
    cwd,
    tool_name: data.tool_name ?? data.toolName ?? '',
    notification_type: data.notification_type ?? data.notificationType ?? '',
    message: data.message ?? '',
    summary: data.summary ?? data.message ?? '',
    title: data.title ?? (cwd ? path.basename(cwd) : ''),
    model,
    reasoningEffort,
    source: data.source ?? '',
    meta,
  };
}

async function runCli() {
  try {
    const raw = await readStdinText(400);
    const parsed = tryParseJson(raw);
    const fallbackEvent = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '';

    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const payload = mapClaudeHook(parsed, fallbackEvent);
      await reportEvent(payload);
    } else if (fallbackEvent) {
      await reportEvent(mapClaudeHook({}, fallbackEvent));
    } else {
      debugLog('Empty or invalid stdin JSON; skipping report');
    }
  } catch (err) {
    debugLog('Adapter error:', err?.message || err);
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
