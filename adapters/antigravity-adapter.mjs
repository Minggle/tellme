import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ANTIGRAVITY_QUOTA_ERROR_RE,
  cleanTitleText,
  formatDetectedQuotaSummary,
  hasPendingBackgroundTask,
  resolveAnnotationCandidatePaths,
} from '../src/antigravity-transcript.mjs';
import { readStdinText, reportEvent, tryParseJson } from './report.mjs';

export { cleanTitleText, hasPendingBackgroundTask };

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

const FIRST_LINE_CHUNK_BYTES = 16 * 1024;
const FIRST_LINE_MAX_BYTES = 1024 * 1024;

function readFirstLine(filePath, maxBytes = FIRST_LINE_MAX_BYTES) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const chunks = [];
    let totalBytes = 0;
    let offset = 0;
    let foundNewline = false;
    let truncated = false;

    while (totalBytes < maxBytes) {
      const remaining = maxBytes - totalBytes;
      const toRead = Math.min(FIRST_LINE_CHUNK_BYTES, remaining);
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
      if (bytesRead <= 0) break;

      const slice = buf.subarray(0, bytesRead);
      const nlIdx = slice.indexOf(0x0a);
      if (nlIdx >= 0) {
        chunks.push(slice.subarray(0, nlIdx));
        foundNewline = true;
        break;
      }

      chunks.push(slice);
      totalBytes += bytesRead;
      offset += bytesRead;
      if (totalBytes >= maxBytes) {
        truncated = true;
      }
    }

    if (chunks.length === 0) {
      return { text: '', truncated: false };
    }
    let text = Buffer.concat(chunks).toString('utf8');
    if (foundNewline && text.endsWith('\r')) {
      text = text.slice(0, -1);
    }
    return { text, truncated };
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function skipJsonWhitespace(text, pos) {
  let i = pos;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
      i += 1;
    } else {
      break;
    }
  }
  return i;
}

function readJsonStringToken(text, start) {
  if (text[start] !== '"') return null;
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"') {
      const raw = text.slice(start, i + 1);
      try {
        return { value: JSON.parse(raw), nextIndex: i + 1 };
      } catch {
        return null;
      }
    }
    i += 1;
  }
  return null;
}

function skipJsonValue(text, start) {
  const i = skipJsonWhitespace(text, start);
  if (i >= text.length) return -1;
  const ch = text[i];
  if (ch === '"') {
    const str = readJsonStringToken(text, i);
    return str ? str.nextIndex : -1;
  }
  if (ch === '{' || ch === '[') {
    let depth = 1;
    let j = i + 1;
    while (j < text.length && depth > 0) {
      const c = text[j];
      if (c === '"') {
        const str = readJsonStringToken(text, j);
        if (!str) return -1;
        j = str.nextIndex;
        continue;
      }
      if (c === '{' || c === '[') depth += 1;
      else if (c === '}' || c === ']') depth -= 1;
      j += 1;
    }
    return depth === 0 ? j : -1;
  }
  let j = i;
  while (j < text.length && !',}] \t\r\n'.includes(text[j])) {
    j += 1;
  }
  return j > i ? j : -1;
}

function extractTopLevelJsonStringField(text, fieldName) {
  if (!text || typeof text !== 'string') return '';
  let i = skipJsonWhitespace(text, 0);
  if (text[i] !== '{') return '';
  i += 1;

  while (i < text.length) {
    i = skipJsonWhitespace(text, i);
    if (i >= text.length || text[i] === '}') return '';

    const key = readJsonStringToken(text, i);
    if (!key) return '';
    i = skipJsonWhitespace(text, key.nextIndex);
    if (text[i] !== ':') return '';
    i = skipJsonWhitespace(text, i + 1);

    if (key.value === fieldName) {
      if (text[i] !== '"') return '';
      const val = readJsonStringToken(text, i);
      return val ? val.value : '';
    }

    const afterVal = skipJsonValue(text, i);
    if (afterVal < 0) return '';
    i = skipJsonWhitespace(text, afterVal);
    if (text[i] === ',') {
      i += 1;
      continue;
    }
    return '';
  }
  return '';
}

export function isSubagentTranscript(transcriptPath, sessionId = '') {
  if (!transcriptPath || typeof transcriptPath !== 'string') return false;
  const candidates = [transcriptPath];
  if (transcriptPath.endsWith('transcript_full.jsonl')) {
    candidates.unshift(transcriptPath.replace(/transcript_full\.jsonl$/, 'transcript.jsonl'));
  }

  let foundNonEmptyTranscript = false;
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const lineInfo = readFirstLine(filePath);
      const firstLine = lineInfo.text.trim();
      if (!firstLine) continue;
      foundNonEmptyTranscript = true;

      let entryType = '';
      if (!lineInfo.truncated) {
        try {
          const parsed = JSON.parse(firstLine);
          if (typeof parsed?.type === 'string') {
            entryType = parsed.type;
          }
        } catch {
          // Fall back to top-level field scan for malformed/partial lines
        }
      }
      if (!entryType) {
        entryType = extractTopLevelJsonStringField(firstLine, 'type');
      }
      if (entryType) {
        return entryType === 'SYSTEM_MESSAGE';
      }
    } catch {
      // Ignore unreadable or non-JSONL transcript files
    }
  }

  // Race guard: newly spawned subagents (e.g. image-generator) under .gemini/antigravity/brain/
  // may fire hooks before transcript.jsonl is flushed and have no annotations/<id>.pbtxt.
  const isRealBrainTranscript = /[/\\]\.gemini[/\\]antigravity(?:|-cli|-ide)[/\\]brain[/\\]/i.test(transcriptPath);
  if (!foundNonEmptyTranscript && isRealBrainTranscript) {
    if (!readAnnotationTitle(sessionId, transcriptPath)) {
      return true;
    }
  }
  return false;
}

export function readAnnotationTitle(sessionId, transcriptPath = '') {
  const candidates = resolveAnnotationCandidatePaths(sessionId, transcriptPath);
  for (const filePath of candidates) {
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
      const lineInfo = readFirstLine(filePath);
      const firstLine = lineInfo.text.trim();
      if (!firstLine || lineInfo.truncated) return '';
      const parsed = JSON.parse(firstLine);
      if (parsed?.type === 'USER_INPUT' && typeof parsed?.content === 'string') {
        const stripped = parsed.content
          .replace(/<\/?USER_REQUEST>/gi, '')
          .replace(/^\s*\/[a-z0-9_-]+\s+/i, '');
        return cleanTitleText(stripped, 48);
      }
      return '';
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

function stripMarkdownForSummary(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*`_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractUserRequestText(content) {
  if (!content || typeof content !== 'string') return '';
  let text = content;
  const reqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (reqMatch) {
    text = reqMatch[1];
  } else {
    text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '');
  }
  text = text
    .replace(/<\/?USER_REQUEST>/gi, '')
    .replace(/@\[[^\]]+\]/g, '')
    .replace(/^\s*\/[a-z0-9_-]+\s+/i, '');
  return cleanTitleText(text, 80);
}

export function readLastModelInfo(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return { model: '', reasoningEffort: '' };
  }
  const target = transcriptPath.endsWith('transcript_full.jsonl')
    ? transcriptPath.replace(/transcript_full\.jsonl$/, 'transcript.jsonl')
    : transcriptPath;
  const filePath = fs.existsSync(target) ? target : transcriptPath;
  try {
    if (!fs.existsSync(filePath)) return { model: '', reasoningEffort: '' };
    const stat = fs.statSync(filePath);
    const readSize = Math.min(stat.size, 131072);
    if (readSize <= 0) return { model: '', reasoningEffort: '' };
    const fd = fs.openSync(filePath, 'r');
    let tail = '';
    try {
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      tail = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }

    const lines = tail.split(/\r?\n/);
    let fallbackSettingsModel = '';
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim();
      if (!line || !line.startsWith('{')) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed?.type === 'PLANNER_RESPONSE' && typeof parsed?.model === 'string' && parsed.model.trim()) {
        const effort = String(
          parsed.reasoning_effort ?? parsed.reasoningEffort ?? parsed.thinking_level ?? parsed.effort ?? '',
        ).trim();
        return { model: parsed.model.trim(), reasoningEffort: effort };
      }
      if (!fallbackSettingsModel && parsed?.type === 'USER_INPUT' && typeof parsed?.content === 'string') {
        const m = parsed.content.match(/Model Selection`\s+from\s+[^\n]+?\s+to\s+([^.\n<]+)\./i);
        if (m && m[1]) {
          fallbackSettingsModel = m[1].trim();
        }
      }
    }
    if (fallbackSettingsModel) {
      return { model: fallbackSettingsModel, reasoningEffort: '' };
    }
    return { model: '', reasoningEffort: '' };
  } catch {
    return { model: '', reasoningEffort: '' };
  }
}

export function readLastTurnSummary(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return '';
  const target = transcriptPath.endsWith('transcript_full.jsonl')
    ? transcriptPath.replace(/transcript_full\.jsonl$/, 'transcript.jsonl')
    : transcriptPath;
  const filePath = fs.existsSync(target) ? target : transcriptPath;
  try {
    if (!fs.existsSync(filePath)) return '';
    const stat = fs.statSync(filePath);
    const readSize = Math.min(stat.size, 131072);
    if (readSize <= 0) return '';
    const fd = fs.openSync(filePath, 'r');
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
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed?.type === 'USER_INPUT' && typeof parsed?.content === 'string') {
        const u = extractUserRequestText(parsed.content);
        if (u) return u;
      }
    }
    return '';
  } catch {
    return '';
  }
}

export function normalizeAntigravityTerminationReason(raw) {
  const text = String(raw || '').trim().toUpperCase();
  if (!text) return '';
  return text.replace(/^EXECUTOR_TERMINATION_REASON_/, '');
}

export function formatAntigravityErrorSummary(errorText = '', terminationReason = '') {
  const err = String(errorText || '').replace(/\s+/g, ' ').trim();
  const reason = normalizeAntigravityTerminationReason(terminationReason);

  if (ANTIGRAVITY_QUOTA_ERROR_RE.test(err)) {
    return formatDetectedQuotaSummary(err);
  }
  if (reason === 'MAX_TOKEN_BUDGET_EXCEEDED') {
    return '已达 Token 预算上限';
  }
  if (reason === 'MAX_INVOCATIONS' || reason === 'MAX_FORCED_INVOCATIONS') {
    return '已达最大调用次数上限';
  }
  if (err) {
    return `执行异常：${cleanTitleText(err, 72)}`;
  }
  return '执行异常，请检查 Antigravity';
}

const ERROR_TERMINATION_REASONS = new Set([
  'ERROR',
  'MAX_TOKEN_BUDGET_EXCEEDED',
  'MAX_INVOCATIONS',
  'MAX_FORCED_INVOCATIONS',
]);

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
  let event = resolveAntigravityEvent(argv, data);
  let status = data.status;
  const tool = detectAntigravityTool(data);
  const sessionName =
    cleanTitleText(resolvedSessionName) ||
    cleanTitleText(data.title) ||
    readAnnotationTitle(sessionId, transcriptPath) ||
    readFirstUserInput(transcriptPath);
  const title = formatProjectSessionTitle(cwd, sessionName);

  const terminationReason = normalizeAntigravityTerminationReason(
    data.terminationReason ?? data.termination_reason ?? '',
  );
  const hookError = String(data.error ?? data.errorMessage ?? data.error_message ?? '').trim();

  const rawSummary = cleanTitleText(data.summary ?? data.message ?? '', 80);
  let summary = rawSummary || readLastTurnSummary(transcriptPath);
  const transcriptModel = readLastModelInfo(transcriptPath);
  const model = String(data.model ?? data.modelName ?? data.model_name ?? data.meta?.model ?? transcriptModel.model ?? '').trim();
  const reasoningEffort = String(
    data.reasoningEffort ??
      data.reasoning_effort ??
      data.thinkingLevel ??
      data.thinking_level ??
      data.effort ??
      data.meta?.reasoningEffort ??
      transcriptModel.reasoningEffort ??
      '',
  ).trim();
  const meta = data.meta && typeof data.meta === 'object' ? { ...data.meta } : {};
  if (model) meta.model = model;
  if (reasoningEffort) meta.reasoningEffort = reasoningEffort;
  if (terminationReason) meta.terminationReason = terminationReason;
  if (hookError) meta.error = cleanTitleText(hookError, 200);

  if (String(event || '').toLowerCase() === 'stop') {
    if (ERROR_TERMINATION_REASONS.has(terminationReason) || hookError) {
      event = 'Error';
      status = 'error';
      summary = formatAntigravityErrorSummary(hookError, terminationReason);
    } else if (terminationReason === 'USER_CANCELED') {
      event = 'session_canceled';
      status = 'idle';
    }
  }

  return {
    tool,
    event,
    status,
    sessionId,
    transcriptPath,
    cwd,
    toolName: data.toolName ?? data.tool_name ?? '',
    title,
    summary,
    model,
    reasoningEffort,
    source: data.source ?? '',
    meta,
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
    if (
      String(payload.event || '').toLowerCase() === 'stop' &&
      (parsed.fullyIdle === false ||
        (parsed.fullyIdle !== true && hasPendingBackgroundTask(payload.transcriptPath)))
    ) {
      payload.event = 'PreInvocation';
      payload.status = 'running';
      if (!payload.summary) {
        payload.summary = readLastTurnSummary(payload.transcriptPath) || '进行中…';
      }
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
