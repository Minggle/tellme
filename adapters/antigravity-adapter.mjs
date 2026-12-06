import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readStdinText, reportEvent, tryParseJson } from './report.mjs';

function debugLog(...args) {
  if (process.env.TELLME_DEBUG === '1') {
    console.error('[tellme:antigravity-adapter]', ...args);
  }
}

export function resolveAntigravityEvent(argv = [], stdinData = {}) {
  let flagEvent = '';
  let positionalEvent = '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--event' && i + 1 < argv.length) {
      flagEvent = String(argv[i + 1] || '').trim();
      i += 1;
    } else if (arg.startsWith('--event=')) {
      flagEvent = String(arg.slice('--event='.length) || '').trim();
    } else if (!arg.startsWith('--') && !positionalEvent) {
      positionalEvent = String(arg || '').trim();
    }
  }

  const stdinEvent = String(
    stdinData?.hook_event_name || stdinData?.hookEventName || stdinData?.event || '',
  ).trim();

  return flagEvent || positionalEvent || stdinEvent || 'PreInvocation';
}

export function detectAntigravityTool(stdinData = {}) {
  const transcriptPath = String(
    stdinData?.transcriptPath ||
      stdinData?.transcript_path ||
      stdinData?.agentSessionPath ||
      stdinData?.agent_session_path ||
      '',
  );
  const source = String(stdinData?.source || '');
  if (/antigravity-cli([/\\]|$)/i.test(transcriptPath) || source === 'herdr:antigravity_cli') {
    return 'agy';
  }
  return 'antigravity';
}

export function cleanTitleText(raw, maxLen = 60) {
  if (!raw || typeof raw !== 'string') return '';
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

export function isSubagentTranscript(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return false;
  const candidates = [transcriptPath];
  if (transcriptPath.endsWith('transcript_full.jsonl')) {
    candidates.unshift(transcriptPath.replace(/transcript_full\.jsonl$/, 'transcript.jsonl'));
  }

  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(4096);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        if (bytesRead <= 0) return false;
        const firstLine = buf.toString('utf8', 0, bytesRead).split(/\r?\n/, 1)[0]?.trim();
        if (!firstLine) return false;
        const parsed = JSON.parse(firstLine);
        return parsed?.type === 'SYSTEM_MESSAGE';
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Ignore unreadable or non-JSONL transcript files
    }
  }
  return false;
}

export function mapAntigravityHook(stdinData = {}, argv = []) {
  const data = stdinData && typeof stdinData === 'object' && !Array.isArray(stdinData) ? stdinData : {};
  const transcriptPath = String(
    data.transcriptPath ||
      data.transcript_path ||
      data.agentSessionPath ||
      data.agent_session_path ||
      '',
  ).trim();
  const cwd = String(data.cwd || '').trim();
  const sessionId = String(
    data.conversationId || data.conversation_id || data.sessionId || data.session_id || '',
  ).trim();
  const event = resolveAntigravityEvent(argv, data);
  const tool = detectAntigravityTool(data);
  const title =
    cleanTitleText(data.title) ||
    cleanTitleText(data.lastUserInput || data.last_user_input) ||
    (cwd ? path.basename(cwd) : '');

  return {
    tool,
    event,
    status: data.status,
    sessionId,
    transcriptPath,
    cwd,
    toolName: data.toolName ?? data.tool_name ?? '',
    title,
    summary: data.summary ?? data.message ?? '',
    source: data.source ?? '',
    meta: data.meta && typeof data.meta === 'object' ? data.meta : {},
  };
}

async function runCli() {
  try {
    const raw = await readStdinText(400);
    const parsed = tryParseJson(raw) || {};
    const payload = mapAntigravityHook(parsed, process.argv.slice(2));
    const includeSubagents = process.env.TELLME_INCLUDE_SUBAGENTS === '1';
    if (!includeSubagents && isSubagentTranscript(payload.transcriptPath)) {
      debugLog('Skipping internal subagent session:', payload.sessionId);
      return;
    }
    await reportEvent(payload);
  } catch (err) {
    debugLog('Adapter error:', err?.message || err);
  } finally {
    process.stdout.write('{}\n');
    process.exitCode = 0;
  }
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  await runCli();
}
