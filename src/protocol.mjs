import crypto from 'node:crypto';
import os from 'node:os';

export const CANONICAL_TOOLS = [
  'claude',
  'antigravity',
  'agy',
  'codex',
  'deepseek_harness',
  'chatgpt',
  'kimi_code',
  'opencode',
];

export const CANONICAL_STATUSES = [
  'waiting_input',
  'completed',
  'error',
  'running',
  'idle',
];

export const TOOL_META = {
  claude: {
    tool: 'claude',
    label: 'Claude Code',
    shortLabel: 'Claude',
    macosApp: 'Terminal',
    macosApps: ['Ghostty', 'iTerm2', 'iTerm', 'Terminal', 'Warp', 'Cursor', 'Visual Studio Code'],
    winProcessNames: ['WindowsTerminal', 'pwsh', 'cmd', 'claude'],
  },
  antigravity: {
    tool: 'antigravity',
    label: 'Antigravity',
    shortLabel: 'Antigravity',
    macosApp: 'Antigravity',
    macosApps: ['Antigravity'],
    winProcessNames: ['Antigravity'],
  },
  agy: {
    tool: 'agy',
    label: 'agy CLI',
    shortLabel: 'agy',
    macosApp: 'Terminal',
    macosApps: ['Ghostty', 'iTerm2', 'iTerm', 'Terminal', 'Warp', 'Cursor', 'Visual Studio Code'],
    winProcessNames: ['WindowsTerminal', 'pwsh', 'agy'],
  },
  codex: {
    tool: 'codex',
    label: 'Codex',
    shortLabel: 'Codex',
    macosApp: 'ChatGPT',
    macosApps: ['ChatGPT', 'Codex', 'Ghostty', 'iTerm2', 'Terminal'],
    winProcessNames: ['Codex', 'WindowsTerminal', 'codex'],
  },
  deepseek_harness: {
    tool: 'deepseek_harness',
    label: 'DeepSeek Harness',
    shortLabel: 'DSH',
    macosApp: 'DeepSeek Harness',
    macosApps: ['DeepSeek Harness'],
    winProcessNames: ['DeepSeek Harness', 'dsh'],
  },
  chatgpt: {
    tool: 'chatgpt',
    label: 'ChatGPT',
    shortLabel: 'ChatGPT',
    macosApp: 'ChatGPT',
    macosApps: ['ChatGPT'],
    winProcessNames: ['ChatGPT'],
  },
  kimi_code: {
    tool: 'kimi_code',
    label: 'Kimi Code',
    shortLabel: 'Kimi',
    macosApp: 'Terminal',
    macosApps: ['Ghostty', 'iTerm2', 'iTerm', 'Terminal', 'Warp'],
    winProcessNames: ['herdr', 'WindowsTerminal', 'pwsh', 'kimi'],
  },
  opencode: {
    tool: 'opencode',
    label: 'OpenCode',
    shortLabel: 'OpenCode',
    macosApp: 'Terminal',
    macosApps: ['Ghostty', 'iTerm2', 'iTerm', 'Terminal', 'Warp'],
    winProcessNames: ['herdr', 'WindowsTerminal', 'pwsh', 'opencode'],
  },
};

export class ProtocolError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function normalizeTool(rawTool, context = {}) {
  if (typeof rawTool !== 'string' || !rawTool.trim()) {
    throw new ProtocolError('UNKNOWN_TOOL', `Missing or invalid tool: ${String(rawTool)}`, 400);
  }

  const key = rawTool.trim().toLowerCase();
  const transcript = String(
    context.transcriptPath ||
      context.transcript_path ||
      context.agentSessionPath ||
      context.agent_session_path ||
      '',
  );
  const source = String(context.source || '');

  if (key === 'claude' || key === 'claude-code' || key === 'claude_code') {
    return 'claude';
  }

  if (key === 'antigravity' || key === 'gemini') {
    if (/antigravity-cli([/\\]|$)/i.test(transcript) || source === 'herdr:antigravity_cli') {
      return 'agy';
    }
    return 'antigravity';
  }

  if (key === 'agy' || key === 'antigravity-cli' || key === 'antigravity_cli' || key === 'agy-cli') {
    return 'agy';
  }

  if (key === 'codex' || key === 'openai-codex' || key === 'codex-cli') {
    return 'codex';
  }

  if (
    key === 'deepseek_harness' ||
    key === 'deepseek-harness' ||
    key === 'dsh' ||
    key === 'deepseek'
  ) {
    return 'deepseek_harness';
  }

  if (key === 'chatgpt' || key === 'chatgpt.app' || key === 'com.openai.chat') {
    return 'chatgpt';
  }

  if (
    key === 'kimi_code' ||
    key === 'kimi-code' ||
    key === 'kimi code' ||
    key === 'kimi-cli' ||
    key === 'kimi'
  ) {
    return 'kimi_code';
  }

  if (key === 'opencode' || key === 'open-code' || key === 'open_code' || key === 'opencode-cli') {
    return 'opencode';
  }

  throw new ProtocolError('UNKNOWN_TOOL', `Unsupported tool: ${rawTool}`, 400);
}

export function getSessionPriority(session) {
  if (!session) return 5;
  if (session.status === 'waiting_input') return 1;
  if (session.status === 'completed' && Boolean(session.unread)) return 2;
  if (session.status === 'error' && Boolean(session.unread)) return 3;
  if (session.status === 'running') return 4;
  return 5;
}

export function getVisualState(session) {
  const priority = getSessionPriority(session);
  switch (priority) {
    case 1:
      return { priority: 1, key: 'waiting_input', color: '#F59E0B', label: '等待确认' };
    case 2:
      return { priority: 2, key: 'completed_unread', color: '#10B981', label: '已完成·未读' };
    case 3:
      return { priority: 3, key: 'error_unread', color: '#EF4444', label: '异常·未读' };
    case 4:
      return { priority: 4, key: 'running', color: '#3B82F6', label: '进行中' };
    default:
      return { priority: 5, key: 'read_idle', color: '#64748B', label: '已读/空闲' };
  }
}

export function compareSessions(a, b) {
  const pa = getSessionPriority(a);
  const pb = getSessionPriority(b);
  if (pa !== pb) return pa - pb;
  const ua = Number(a?.updatedAt) || 0;
  const ub = Number(b?.updatedAt) || 0;
  if (ub !== ua) return ub - ua;
  return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
}

export function sortSessionsFlat(sessions = []) {
  return [...sessions].sort(compareSessions);
}

export function computeCounts(sessions = []) {
  const counts = {
    waiting_input: 0,
    completed_unread: 0,
    error_unread: 0,
    running: 0,
    read_idle: 0,
    unreadTotal: 0,
    total: 0,
  };

  for (const session of sessions) {
    counts.total += 1;
    if (session?.unread) {
      counts.unreadTotal += 1;
    }
    const visual = getVisualState(session);
    counts[visual.key] += 1;
  }

  return counts;
}

export function groupSessionsByTool(sessions = []) {
  const buckets = new Map();

  for (const session of sessions) {
    const tool = session?.tool || 'claude';
    if (!buckets.has(tool)) {
      buckets.set(tool, []);
    }
    buckets.get(tool).push(session);
  }

  const groups = [];
  for (const [tool, items] of buckets.entries()) {
    const sortedItems = sortSessionsFlat(items);
    const counts = computeCounts(sortedItems);
    let minPriority = 5;
    let latestUpdatedAt = 0;
    for (const item of sortedItems) {
      const p = getSessionPriority(item);
      if (p < minPriority) minPriority = p;
      const u = Number(item.updatedAt) || 0;
      if (u > latestUpdatedAt) latestUpdatedAt = u;
    }

    groups.push({
      tool,
      meta: TOOL_META[tool] || { tool, label: tool, shortLabel: tool },
      sessions: sortedItems,
      counts,
      minPriority,
      latestUpdatedAt,
    });
  }

  groups.sort((a, b) => {
    if (a.minPriority !== b.minPriority) return a.minPriority - b.minPriority;
    if (b.latestUpdatedAt !== a.latestUpdatedAt) return b.latestUpdatedAt - a.latestUpdatedAt;
    const ia = CANONICAL_TOOLS.indexOf(a.tool);
    const ib = CANONICAL_TOOLS.indexOf(b.tool);
    const rankA = ia === -1 ? Number.MAX_SAFE_INTEGER : ia;
    const rankB = ib === -1 ? Number.MAX_SAFE_INTEGER : ib;
    return rankA - rankB;
  });

  return groups;
}

export function buildSessionKey(host, tool, rawSessionId) {
  const input = `${String(host)}\0${String(tool)}\0${String(rawSessionId)}`;
  const hash = crypto.createHash('sha256').update(input).digest('hex').slice(0, 20);
  return `tm_${hash}`;
}

function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Handle Unix seconds (< 1e12) vs milliseconds
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const asNum = Number(value);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return Date.now();
}

function sha256Short(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 12);
}

export function normalizeEvent(raw, defaults = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProtocolError('INVALID_EVENT', 'Event payload must be a JSON object', 400);
  }

  const transcriptPath = String(
    raw.transcriptPath ??
      raw.transcript_path ??
      raw.agentSessionPath ??
      raw.agent_session_path ??
      '',
  ).trim();

  const meta =
    raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? { ...raw.meta } : {};
  const source = raw.source ?? meta.source ?? '';

  const model = String(raw.model ?? raw.modelName ?? raw.model_name ?? meta.model ?? '').trim();
  const reasoningEffort = String(
    raw.reasoningEffort ??
      raw.reasoning_effort ??
      raw.thinkingLevel ??
      raw.thinking_level ??
      raw.effort ??
      meta.reasoningEffort ??
      meta.reasoning_effort ??
      meta.thinkingLevel ??
      meta.effort ??
      '',
  ).trim();
  if (model) {
    meta.model = model;
  }
  if (reasoningEffort) {
    meta.reasoningEffort = reasoningEffort;
  }

  const tool = normalizeTool(raw.tool ?? raw.agent ?? raw.provider ?? defaults.tool, {
    transcriptPath,
    source,
  });

  const host = String(raw.host || defaults.host || os.hostname()).trim() || 'localhost';
  const hostOs =
    String(raw.hostOs || raw.host_os || raw.os || defaults.hostOs || process.platform).trim() ||
    'unknown';

  const rawEvent = String(
    raw.event ??
      raw.hook_event_name ??
      raw.hookEventName ??
      raw.eventType ??
      raw.event_type ??
      raw.type ??
      '',
  ).trim();
  const evLower = rawEvent.toLowerCase();

  const rawStatusRaw = raw.status !== undefined && raw.status !== null ? String(raw.status).trim() : '';
  const rawStatus = rawStatusRaw.toLowerCase();
  if (rawStatus && !CANONICAL_STATUSES.includes(rawStatus)) {
    throw new ProtocolError('INVALID_STATUS', `Unsupported status: ${rawStatusRaw}`, 400);
  }

  const title = String(raw.title ?? raw.sessionTitle ?? raw.session_title ?? '').trim();
  let summary = String(
    raw.summary ??
      raw.message ??
      raw.body ??
      raw.lastAssistantMessage ??
      raw.last_assistant_message ??
      raw['last-assistant-message'] ??
      '',
  ).trim();

  const cwd = String(raw.cwd ?? raw.workingDirectory ?? raw.working_directory ?? '').trim();
  const timestamp = parseTimestamp(
    raw.timestamp ?? raw.ts ?? raw.updatedAt ?? raw.updated_at ?? raw.createdAt ?? raw.created_at,
  );

  let rawSessionId = String(
    raw.sessionId ??
      raw.session_id ??
      raw.conversationId ??
      raw.conversation_id ??
      raw.threadId ??
      raw.thread_id ??
      raw['thread-id'] ??
      '',
  ).trim();

  if (!rawSessionId) {
    if (cwd) {
      rawSessionId = `cwd:${cwd}`;
    } else if (tool === 'chatgpt' && title) {
      rawSessionId = `chatgpt:${sha256Short(title)}`;
    } else if (tool === 'chatgpt') {
      rawSessionId = 'chatgpt-desktop';
    } else {
      rawSessionId = `${tool}-default`;
    }
  }

  const id = buildSessionKey(host, tool, rawSessionId);

  let status = null;
  let metadataOnly = Boolean(raw.metadataOnly ?? raw.metadata_only);
  let preserveRunning = false;
  let onlyIfNotRunning = false;
  let sessionEnd = false;

  const toolName = String(
    raw.tool_name ?? raw.toolName ?? raw.data?.toolName ?? meta.toolName ?? '',
  ).trim();

  if (
    metadataOnly ||
    evLower === 'session/title' ||
    evLower === 'model/selection' ||
    evLower === 'request/header' ||
    evLower === 'request/context' ||
    evLower === 'metadata_only'
  ) {
    metadataOnly = true;
  } else if (tool === 'claude') {
    if (evLower === 'sessionstart') {
      status = 'idle';
      preserveRunning = true;
    } else if (
      evLower === 'userpromptsubmit' ||
      evLower === 'pretooluse' ||
      evLower === 'posttooluse'
    ) {
      status = 'running';
      if (!summary && toolName) {
        summary = `使用工具: ${toolName}`;
      }
    } else if (evLower === 'permissionrequest') {
      status = 'waiting_input';
      if (!summary && toolName) {
        summary = `等待权限确认: ${toolName}`;
      }
    } else if (evLower === 'notification') {
      const notificationType = String(
        raw.notification_type ?? raw.notificationType ?? '',
      ).toLowerCase();
      const msgText = String(raw.message ?? summary ?? '');
      if (
        /permission|elicitation|question/i.test(notificationType) ||
        /审批|确认|permission|approve|confirm/i.test(msgText)
      ) {
        status = 'waiting_input';
      } else {
        metadataOnly = true;
      }
    } else if (evLower === 'posttoolusefailure' || evLower === 'error') {
      status = 'error';
    } else if (evLower === 'stop') {
      status = 'completed';
    } else if (evLower === 'subagentstop') {
      status = 'completed';
      if (!rawStatus) {
        onlyIfNotRunning = true;
      }
    } else if (evLower === 'sessionend') {
      status = 'idle';
      sessionEnd = true;
    }
  } else if (tool === 'antigravity' || tool === 'agy') {
    if (evLower === 'sessionstart') {
      status = 'idle';
      preserveRunning = true;
    } else if (evLower === 'preinvocation') {
      status = 'running';
      if (!summary && toolName) {
        summary = `执行步骤: ${toolName}`;
      }
    } else if (evLower === 'postinvocation') {
      status = rawStatus || 'running';
      if (!summary && toolName) {
        summary = `完成步骤: ${toolName}`;
      }
    } else if (
      evLower === 'permissionrequest' ||
      evLower === 'askuserquestion' ||
      evLower === 'ask_user_question'
    ) {
      status = 'waiting_input';
    } else if (evLower === 'stop' || evLower === 'turnend' || evLower === 'turn_end') {
      const termReason = String(
        raw.terminationReason ?? raw.termination_reason ?? meta.terminationReason ?? '',
      )
        .trim()
        .toUpperCase()
        .replace(/^EXECUTOR_TERMINATION_REASON_/, '');
      const errText = String(raw.error ?? raw.errorMessage ?? raw.error_message ?? meta.error ?? '').trim();
      if (
        termReason === 'ERROR' ||
        termReason === 'MAX_TOKEN_BUDGET_EXCEEDED' ||
        termReason === 'MAX_INVOCATIONS' ||
        termReason === 'MAX_FORCED_INVOCATIONS' ||
        Boolean(errText)
      ) {
        status = 'error';
      } else if (termReason === 'USER_CANCELED') {
        status = 'idle';
      } else {
        status = rawStatus || 'completed';
      }
    } else if (evLower === 'error') {
      status = 'error';
    }
  } else if (tool === 'codex') {
    if (
      evLower === 'turn-ended' ||
      evLower === 'turn_ended' ||
      evLower === 'agent-turn-complete' ||
      evLower === 'completed' ||
      evLower === 'stop'
    ) {
      status = 'completed';
    } else if (
      evLower === 'thread-active' ||
      evLower === 'running' ||
      evLower === 'turn-start' ||
      evLower === 'turn_start'
    ) {
      status = 'running';
    } else if (evLower === 'idle') {
      status = 'idle';
    } else if (evLower === 'error') {
      status = 'error';
    } else if (evLower === 'waiting_input') {
      status = 'waiting_input';
    }
  } else if (tool === 'deepseek_harness') {
    if (evLower === 'turn/start' || evLower === 'approval/resolved') {
      status = 'running';
    } else if (evLower === 'turn/end') {
      const reason = raw.reason ?? raw.data?.reason ?? meta.reason;
      const reasonKind =
        typeof reason === 'string'
          ? reason.trim().toLowerCase()
          : String(reason?.kind ?? '').trim().toLowerCase();
      if (
        reasonKind === 'error' ||
        reasonKind === 'aborted' ||
        reasonKind === 'blocked' ||
        reasonKind === 'max-tokens' ||
        reasonKind === 'interrupted'
      ) {
        status = 'error';
      } else {
        status = 'completed';
      }
    } else if (
      evLower === 'approval/asked' ||
      evLower === 'ask_user_question' ||
      evLower === 'permissionrequest'
    ) {
      status = 'waiting_input';
      const askReason = String(raw.reason ?? raw.data?.reason ?? meta.reason ?? '').trim();
      if (!summary && (toolName || askReason)) {
        summary = [toolName, askReason].filter(Boolean).join(': ');
      }
    } else if (evLower === 'session/disposed') {
      status = 'idle';
      sessionEnd = true;
    }
  } else if (tool === 'chatgpt') {
    if (evLower === 'notification' || evLower === 'completed' || evLower === 'stop') {
      status = 'completed';
    } else if (evLower === 'error') {
      status = 'error';
    } else if (evLower === 'running') {
      status = 'running';
    }
  }

  // Generic explicit status & fallback mapping
  if (!metadataOnly) {
    if (rawStatus && !status) {
      status = rawStatus;
    } else if (rawStatus && status && rawStatus !== status) {
      // Explicit status overrides ambiguous generic event unless tool rule explicitly handles it
      if (!evLower) {
        status = rawStatus;
      } else if (
        evLower === 'postinvocation' ||
        evLower === 'subagentstop' ||
        evLower === 'notification'
      ) {
        status = rawStatus;
      }
    }
  }

  if (!metadataOnly && !status) {
    if (evLower === 'completed' || evLower === 'stop' || evLower === 'done') {
      status = 'completed';
    } else if (evLower === 'running' || evLower === 'start') {
      status = 'running';
    } else if (evLower === 'waiting_input' || evLower === 'permission') {
      status = 'waiting_input';
    } else if (evLower === 'error' || evLower === 'failed') {
      status = 'error';
    } else if (evLower === 'idle') {
      status = 'idle';
    } else {
      status = 'idle';
    }
  }

  if (metadataOnly) {
    status = status || 'idle';
  }

  return {
    _normalized: true,
    id,
    rawSessionId,
    host,
    hostOs,
    tool,
    title,
    summary,
    cwd,
    transcriptPath,
    eventType: rawEvent || status,
    status,
    timestamp,
    metadataOnly,
    preserveRunning,
    onlyIfNotRunning,
    sessionEnd,
    meta,
    rawPayload: raw,
  };
}
