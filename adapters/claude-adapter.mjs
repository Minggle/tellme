import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readStdinText, reportEvent, tryParseJson } from './report.mjs';

function debugLog(...args) {
  if (process.env.TELLME_DEBUG === '1') {
    console.error('[tellme:claude-adapter]', ...args);
  }
}

export function mapClaudeHook(input = {}, fallbackEvent = '') {
  const data = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const event = String(data.hook_event_name || data.hookEventName || data.event || fallbackEvent || '').trim();
  const sessionId = String(data.session_id || data.sessionId || '').trim();
  const transcriptPath = String(data.transcript_path || data.transcriptPath || '').trim();
  const cwd = String(data.cwd || '').trim();

  const meta = {};
  if (data.source !== undefined) meta.source = data.source;
  if (data.permission_mode !== undefined) meta.permissionMode = data.permission_mode;
  if (data.stop_hook_active !== undefined) meta.stopHookActive = data.stop_hook_active;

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
