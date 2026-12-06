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

export function isSubagentTranscript(transcriptPath, sessionId = '') {
  if (!transcriptPath || typeof transcriptPath !== 'string') return false;
  const candidates = [transcriptPath];
  if (transcriptPath.endsWith('transcript_full.jsonl')) {
    candidates.unshift(transcriptPath.replace(/transcript_full\.jsonl$/, 'transcript.jsonl'));
  }

  let foundReadableTranscript = false;
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      foundReadableTranscript = true;
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(4096);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        if (bytesRead <= 0) continue;
        const firstLine = buf.toString('utf8', 0, bytesRead).split(/\r?\n/, 1)[0]?.trim();
        if (!firstLine) continue;
        const parsed = JSON.parse(firstLine);
        return parsed?.type === 'SYSTEM_MESSAGE';
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Ignore unreadable or non-JSONL transcript files
    }
  }

  // Race guard: newly spawned subagents (e.g. image-generator) under .gemini/antigravity/brain/
  // may fire hooks before transcript.jsonl is flushed and have no annotations/<id>.pbtxt.
  const isRealBrainTranscript = /[/\\]\.gemini[/\\]antigravity(?:|-cli|-ide)[/\\]brain[/\\]/i.test(transcriptPath);
  if (!foundReadableTranscript && isRealBrainTranscript) {
    if (!readAnnotationTitle(sessionId, transcriptPath)) {
      return true;
    }
  }
  return false;
}

export function readAnnotationTitle(sessionId, transcriptPath = '') {
  if (!sessionId || typeof sessionId !== 'string') return '';
  const candidates = [];
  if (transcriptPath && typeof transcriptPath === 'string') {
    const m = transcriptPath.match(/^(.*[/\\](?:antigravity|antigravity-cli|antigravity-ide))[/\\]/i);
    if (m) {
      candidates.push(path.join(m[1], 'annotations', `${sessionId}.pbtxt`));
    }
  }
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (home) {
    candidates.push(path.join(home, '.gemini', 'antigravity', 'annotations', `${sessionId}.pbtxt`));
    candidates.push(path.join(home, '.gemini', 'antigravity-cli', 'annotations', `${sessionId}.pbtxt`));
    candidates.push(path.join(home, '.gemini', 'antigravity-ide', 'annotations', `${sessionId}.pbtxt`));
  }

  const seen = new Set();
  for (const filePath of candidates) {
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    try {
      if (!fs.existsSync(filePath)) continue;
      const text = fs.readFileSync(filePath, 'utf8');
      const match = text.match(/\btitle\s*:\s*"((?:\\.|[^"\\])*)"/);
      if (match && match[1]) {
        const unescaped = match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        const cleaned = cleanTitleText(unescaped, 60);
        if (cleaned) return cleaned;
      }
    } catch {
      // Ignore unreadable annotation file
    }
  }
  return '';
}

export function readFirstUserInput(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  const candidates = [transcriptPath];
  if (transcriptPath.endsWith('transcript_full.jsonl')) {
    candidates.unshift(transcriptPath.replace(/transcript_full\.jsonl$/, 'transcript.jsonl'));
  }

  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(8192);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        if (bytesRead <= 0) return '';
        const firstLine = buf.toString('utf8', 0, bytesRead).split(/\r?\n/, 1)[0]?.trim();
        if (!firstLine) return '';
        const parsed = JSON.parse(firstLine);
        if (parsed?.type === 'USER_INPUT' && typeof parsed?.content === 'string') {
          const stripped = parsed.content
            .replace(/<\/?USER_REQUEST>/gi, '')
            .replace(/^\s*\/[a-z0-9_-]+\s+/i, '');
          return cleanTitleText(stripped, 48);
        }
        return '';
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Ignore unreadable transcript
    }
  }
  return '';
}

export async function fetchConversationTitle(sessionId, env = process.env) {
  const addr = String(env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr || !csrf || !sessionId) return '';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1000);
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({ conversationId: sessionId }),
      signal: controller.signal,
    });
    if (!res.ok) return '';
    const json = await res.json();
    const conv = json?.conversation || json || {};
    const title = cleanTitleText(conv?.annotations?.title || conv?.metadata?.title || '', 60);
    if (title) return title;
    return cleanTitleText(conv?.state?.summary || '', 48);
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

export function formatProjectSessionTitle(cwd, sessionName) {
  const project = cwd ? path.basename(cwd) : '';
  const name = cleanTitleText(sessionName, 60);
  if (project && name && name.toLowerCase() !== project.toLowerCase()) {
    return `【${project}】${name}`;
  }
  return project ? `【${project}】` : name;
}

export function mapAntigravityHook(stdinData = {}, argv = [], resolvedSessionName = '') {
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
  const sessionName =
    cleanTitleText(resolvedSessionName) ||
    cleanTitleText(data.title) ||
    readAnnotationTitle(sessionId, transcriptPath) ||
    readFirstUserInput(transcriptPath);
  const title = formatProjectSessionTitle(cwd, sessionName);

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
    const initial = mapAntigravityHook(parsed, process.argv.slice(2));
    const includeSubagents = process.env.TELLME_INCLUDE_SUBAGENTS === '1';
    if (!includeSubagents && isSubagentTranscript(initial.transcriptPath, initial.sessionId)) {
      debugLog('Skipping internal subagent session:', initial.sessionId);
      return;
    }
    const fetchedTitle = await fetchConversationTitle(initial.sessionId);
    const payload = fetchedTitle
      ? mapAntigravityHook(parsed, process.argv.slice(2), fetchedTitle)
      : initial;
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
