import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { normalizeTool } from '../protocol.mjs';

const defaultExecFileAsync = promisify(execFile);

const LOCAL_NATIVE_HOOK_TOOLS = new Set(['claude', 'antigravity', 'agy', 'codex']);

function resolveHerdrBinary(customBin) {
  if (customBin && typeof customBin === 'string') {
    return customBin;
  }
  const homeBin = path.join(os.homedir(), '.local', 'bin', 'herdr');
  if (fs.existsSync(homeBin)) {
    return homeBin;
  }
  return 'herdr';
}

export function mapHerdrAgentTool(agent) {
  const rawKind = String(
    agent?.agent ||
      agent?.kind ||
      agent?.agent_kind ||
      agent?.agentKind ||
      agent?.tool ||
      agent?.provider ||
      agent?.command ||
      agent?.agent_session?.agent ||
      '',
  )
    .trim()
    .toLowerCase();

  if (!rawKind) return null;
  if (rawKind.includes('kimi')) return 'kimi_code';
  if (rawKind.includes('opencode') || rawKind.includes('open-code') || rawKind.includes('open_code')) {
    return 'opencode';
  }
  if (rawKind.includes('claude')) return 'claude';
  if (rawKind.includes('codex')) return 'codex';
  if (rawKind.includes('antigravity_cli') || rawKind.includes('antigravity-cli') || rawKind === 'agy') {
    return 'agy';
  }
  if (rawKind.includes('antigravity') || rawKind.includes('gemini')) return 'antigravity';
  if (rawKind.includes('deepseek') || rawKind === 'dsh') return 'deepseek_harness';

  try {
    return normalizeTool(rawKind);
  } catch {
    return null;
  }
}

export function mapHerdrState(rawState) {
  const s = String(rawState || '').trim().toLowerCase();
  if (s === 'working' || s === 'running' || s === 'busy') {
    return { status: 'running', event: 'herdr_working' };
  }
  if (s === 'blocked' || s === 'waiting' || s === 'waiting_input' || s === 'approval') {
    return { status: 'waiting_input', event: 'herdr_blocked' };
  }
  if (s === 'done' || s === 'completed' || s === 'finished') {
    return { status: 'completed', event: 'herdr_done' };
  }
  if (s === 'idle') {
    return { status: 'idle', event: 'herdr_idle' };
  }
  return null;
}

export function extractHerdrAgents(parsed) {
  if (!parsed) return [];
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed.agents)) return parsed.agents;
  if (Array.isArray(parsed.result?.agents)) return parsed.result.agents;
  if (Array.isArray(parsed.result)) return parsed.result;
  return [];
}

export function extractHerdrMachines(parsed) {
  if (!parsed) return [];
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed.machines)) return parsed.machines;
  if (Array.isArray(parsed.result?.machines)) return parsed.result.machines;
  if (Array.isArray(parsed.result)) return parsed.result;
  return [];
}

function formatHerdrTitle(agent, fallbackTool) {
  const cwd = String(agent?.cwd || agent?.workdir || agent?.working_dir || '').trim();
  const project = cwd ? path.basename(cwd) : '';
  const rawName = String(
    agent?.title ||
      agent?.name ||
      agent?.agent_name ||
      agent?.pane_title ||
      agent?.pane_id ||
      agent?.paneId ||
      '',
  )
    .replace(/\s+/g, ' ')
    .trim();
  const shortName = rawName.length > 56 ? `${rawName.slice(0, 55)}…` : rawName;
  if (project && shortName && !shortName.startsWith('【') && shortName.toLowerCase() !== project.toLowerCase()) {
    return `【${project}】${shortName}`;
  }
  if (project) return `【${project}】${fallbackTool}`;
  return shortName || fallbackTool;
}

export function extractLastUserPromptFromPaneText(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';
  const cleanAnsi = rawText.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
  const lines = cleanAnsi.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].replace(/[│┃]+$/g, '').trimEnd();
    // Skip input box lines like "│ > ..."
    if (/^\s*[│┃╭╰─]/.test(line)) continue;
    const match = line.match(/^\s*[❯›]\s+(.+?)\s*$/);
    if (!match) continue;
    const text = match[1].replace(/\s+/g, ' ').trim();
    if (!text || text.length < 1) continue;
    return text.length > 80 ? `${text.slice(0, 79)}…` : text;
  }
  return '';
}

export function extractModelInfoFromPaneText(rawText, tool = '') {
  if (!rawText || typeof rawText !== 'string') {
    return { model: '', reasoningEffort: '' };
  }
  const cleanAnsi = rawText.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
  const lines = cleanAnsi
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  const tailLines = lines.slice(-18);

  if (tool === 'kimi_code' || !tool) {
    for (let i = tailLines.length - 1; i >= 0; i -= 1) {
      const line = tailLines[i];
      if (/^\s*[│┃╭╰─]/.test(line)) continue;
      if (/^\s*context:\s*\d+%/i.test(line)) continue;

      // Pattern 1: Kimi status bar with thinking indicator, e.g.
      // " Never Ask  K3.1 PRO thinking: high  /home/python/sec_dev_ops   /web: ..."
      // " Never Ask plan  K2.8 Preview thinking: high  /home/python/sec_dev_ops  master"
      // " YOLO  K2.5 thinking  ~/repo"
      const thinkingMatch = line.match(
        /(?:^|\s{2,})(?:(?:Never Ask|Ask|YOLO|Auto|Plan|Agent|Safe|Default)(?:\s+(?:plan|agent|auto|yolo|ask))?\s{2,})?([A-Za-z0-9][A-Za-z0-9._+\- ]{1,32}?)\s+thinking(?::\s*(minimal|min|low|medium|med|high|xhigh|extra[\s_-]?high|max|on|off|none))?(?=\s{2,}|\s+(?:\/|~\/|[A-Za-z]:\\)|$)/i,
      );
      if (thinkingMatch) {
        const model = thinkingMatch[1].replace(/\s+/g, ' ').trim();
        const rawEffort = String(thinkingMatch[2] || '').trim().toLowerCase();
        let reasoningEffort = '';
        if (!rawEffort || rawEffort === 'on') {
          reasoningEffort = 'thinking';
        } else if (rawEffort !== 'off' && rawEffort !== 'none') {
          reasoningEffort = rawEffort;
        }
        if (model) {
          return { model, reasoningEffort };
        }
      }

      // Pattern 2: Kimi status bar without thinking keyword, e.g.
      // " Never Ask  K3.1 PRO  /home/python/sec_dev_ops   /web: ..."
      // " Never Ask plan  K2.8 Preview  /home/python/sec_dev_ops  master"
      const plainMatch = line.match(
        /^\s*(?:Never Ask|Ask|YOLO|Auto|Plan|Agent|Safe|Default)(?:\s+(?:plan|agent|auto|yolo|ask))?\s{2,}([A-Za-z0-9][A-Za-z0-9._+\- ]{1,32}?)\s{2,}(?:\/|~\/|[A-Za-z]:\\)/i,
      );
      if (plainMatch) {
        const model = plainMatch[1].replace(/\s+/g, ' ').trim();
        if (model) {
          return { model, reasoningEffort: '' };
        }
      }
    }
  }

  if (tool === 'opencode') {
    for (let i = tailLines.length - 1; i >= 0; i -= 1) {
      const line = tailLines[i];
      // e.g. " ┃  Build · MiMo-V2.6-Flash Free OpenCode"
      const ocMatch = line.match(/[│┃]\s+(?:Build|Plan|Agent)\s*[·•]\s*(.+?)\s*$/i);
      if (ocMatch) {
        let model = ocMatch[1].replace(/\s+/g, ' ').trim();
        // Strip trailing provider/label suffixes like "Free OpenCode" or "OpenCode"
        model = model
          .replace(/\s+(?:OpenCode|OpenAI|Anthropic|Google|DeepSeek|Moonshot|Kimi)$/i, '')
          .replace(/\s+Free$/i, '')
          .trim();
        if (model) {
          return { model, reasoningEffort: '' };
        }
      }
    }
  }

  return { model: '', reasoningEffort: '' };
}

export function detectKimiPaneState(rawText, tool = '') {
  if (tool !== 'kimi_code' || !rawText || typeof rawText !== 'string') {
    return null;
  }
  const cleanAnsi = rawText.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
  const lines = cleanAnsi
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return null;

  // Locate the idle input box prompt near the bottom of the screen
  let promptIdx = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 10); i -= 1) {
    if (/^\s*[│┃]\s*>\s*/.test(lines[i])) {
      promptIdx = i;
      break;
    }
  }
  if (promptIdx < 0) return null;

  // Check if Kimi is actively working/thinking/compacting in the visible tail above the prompt
  const scanStart = Math.max(0, promptIdx - 15);
  let doneIdx = -1;
  for (let i = scanStart; i < promptIdx; i += 1) {
    const line = lines[i];
    if (/\b(?:Working|Thinking|Compacting)\s*(?:\u2026|\.{3})|Press Ctrl\+B to run in background/i.test(line)) {
      return null;
    }
    if (/^\s*Worked for\s+\S.*?\s*[·•]\s*done\b/i.test(line)) {
      doneIdx = i;
    }
  }
  if (doneIdx >= 0) {
    return { status: 'completed', event: 'herdr_done', summary: '' };
  }

  // Check for fatal turn error (e.g. quota exhausted / API error) after the last user prompt
  let lastUserIdx = -1;
  for (let i = promptIdx - 1; i >= Math.max(0, promptIdx - 25); i -= 1) {
    if (/^\s*[❯›]\s+/.test(lines[i])) {
      lastUserIdx = i;
      break;
    }
  }
  const errScanStart = lastUserIdx >= 0 ? lastUserIdx + 1 : Math.max(0, promptIdx - 12);
  let errorIdx = -1;
  let errorSummary = '';
  for (let i = errScanStart; i < promptIdx; i += 1) {
    const line = lines[i];
    if (/^\s*[╭╰│┃─]/.test(line)) continue;
    const errMatch = line.match(/^\s*Error:\s*(.+?)\s*$/i);
    if (errMatch) {
      errorIdx = i;
      const cleanErr = errMatch[1].replace(/\s+/g, ' ').trim();
      errorSummary = cleanErr.length > 100 ? `Error: ${cleanErr.slice(0, 99)}…` : `Error: ${cleanErr}`;
    } else if (errorIdx >= 0 && /^\s*[●•]\s+/.test(line)) {
      // Assistant produced normal output after an earlier error; do not treat as fatal turn error
      errorIdx = -1;
      errorSummary = '';
    }
  }
  if (errorIdx >= 0) {
    return { status: 'error', event: 'herdr_error', summary: errorSummary };
  }

  return null;
}

export function detectKimiPaneCompleted(rawText, tool = '') {
  return detectKimiPaneState(rawText, tool)?.status === 'completed';
}

function safeParseJson(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function createHerdrWatcher(options = {}) {
  const {
    store,
    config = {},
    herdrBin = resolveHerdrBinary(options.herdrBin || config?.watchers?.herdrBin),
    pollMs = Number(options.pollMs || config?.watchers?.herdrPollMs) || 4000,
    timeoutMs = Number(options.timeoutMs) || 6000,
    runningKeepaliveMs = Number(options.runningKeepaliveMs) || 5 * 60 * 1000,
    runningPaneCheckMs = Number(options.runningPaneCheckMs) || 15 * 1000,
    localHost = options.host || config?.hostAlias || os.hostname(),
    getHostAlias,
    localHostOs = options.hostOs || config?.os || process.platform,
    includeLocalHooked = Boolean(options.includeLocalHooked),
    execFileAsync = defaultExecFileAsync,
    onEvent,
  } = options;

  const resolveLocalHost = () => {
    if (typeof getHostAlias === 'function') {
      const val = String(getHostAlias() || '').trim();
      if (val) return val;
    }
    return localHost;
  };

  let timer = null;
  let running = false;
  let polling = false;
  const trackedByTarget = new Map(); // targetKey -> Map<sessionKey, { host, hostOs, tool, rawSessionId, title, cwd, status }>

  const status = {
    name: 'herdr',
    enabled: Boolean(config?.watchers?.herdr ?? true),
    status: 'idle',
    herdrBin,
    machines: [],
    lastPollAt: null,
    error: null,
  };

  async function runHerdr(args) {
    try {
      const { stdout } = await execFileAsync(herdrBin, args, {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      });
      const parsed = safeParseJson(stdout);
      if (parsed?.error) {
        return { ok: false, error: parsed.error.code || parsed.error.message || 'herdr_error' };
      }
      return { ok: true, data: parsed };
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { ok: false, missing: true, error: 'missing_herdr' };
      }
      const stdoutParsed = safeParseJson(err?.stdout);
      if (stdoutParsed?.error) {
        return { ok: false, error: stdoutParsed.error.code || stdoutParsed.error.message || 'herdr_error' };
      }
      return { ok: false, error: err?.message || 'exec_failed' };
    }
  }

  async function readHerdrPaneInfo(targetKey, isRemote, paneId, tool, { preferVisible = false } = {}) {
    if (!paneId) return { summary: '', model: '', reasoningEffort: '', paneState: null };
    const prefix = isRemote ? ['--machine', targetKey, 'agent', 'read', paneId] : ['agent', 'read', paneId];
    const attempts = preferVisible
      ? [[...prefix, '--source', 'visible']]
      : [
          [...prefix, '--lines', '250'],
          [...prefix, '--source', 'visible'],
        ];

    for (const args of attempts) {
      try {
        const { stdout } = await execFileAsync(herdrBin, args, {
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 2 * 1024 * 1024,
        });
        const summary = extractLastUserPromptFromPaneText(stdout);
        const { model, reasoningEffort } = extractModelInfoFromPaneText(stdout, tool);
        const paneState = detectKimiPaneState(stdout, tool);
        return { summary, model, reasoningEffort, paneState };
      } catch {
        // try next fallback source (e.g. --source visible when alternate screen cannot scroll)
      }
    }
    return { summary: '', model: '', reasoningEffort: '', paneState: null };
  }

  async function processTargetAgents({ targetKey, hostName, hostOsName, isRemote, agents }) {
    if (!store) return 0;
    const prevTracked = trackedByTarget.get(targetKey) || new Map();
    const nextTracked = new Map();
    const now = Date.now();
    let ingested = 0;

    for (const agent of agents) {
      const tool = mapHerdrAgentTool(agent);
      if (!tool) continue;
      if (!isRemote && !includeLocalHooked && LOCAL_NATIVE_HOOK_TOOLS.has(tool)) {
        continue;
      }

      const mappedState = mapHerdrState(
        agent?.agent_status ?? agent?.state ?? agent?.status ?? agent?.lifecycle_state,
      );
      if (!mappedState) continue;

      const paneId = String(agent?.pane_id || agent?.paneId || agent?.id || agent?.name || '').trim();
      if (!paneId) continue;

      const rawSessionId = `herdr:${targetKey}:${paneId}`;
      const cwd = String(agent?.cwd || agent?.foreground_cwd || agent?.workdir || agent?.working_dir || '').trim();
      const title = formatHerdrTitle(agent, tool);
      const stateSeq = Number(agent?.state_change_seq ?? agent?.completion_seq ?? 0) || 0;
      const fallbackSummary = String(
        agent?.summary ||
          agent?.message ||
          agent?.terminal_title_stripped ||
          agent?.terminal_title ||
          '',
      ).trim();

      const prev = prevTracked.get(rawSessionId);
      const rawHerdrStatus = mappedState.status;
      let effectiveState = mappedState;
      let reconciledState = prev?.reconciledState ?? null;

      // Preserve prior screen-reconciled terminal state (completed/error) while herdr's state_change_seq hasn't advanced
      if (
        rawHerdrStatus === 'running' &&
        reconciledState !== null &&
        reconciledState.seq === stateSeq
      ) {
        effectiveState = { status: reconciledState.status, event: reconciledState.event };
      } else if (rawHerdrStatus !== 'running' || reconciledState?.seq !== stateSeq) {
        reconciledState = null;
      }

      const baseUnchanged =
        prev &&
        prev.host === hostName &&
        prev.status === effectiveState.status &&
        prev.title === title &&
        prev.stateSeq === stateSeq;

      let summary = prev?.summary || fallbackSummary;
      const explicitModel = String(agent?.model || agent?.agent_session?.model || '').trim();
      const explicitEffort = String(
        agent?.reasoning_effort || agent?.reasoningEffort || agent?.effort || '',
      ).trim();
      let model = explicitModel || prev?.model || '';
      let reasoningEffort = explicitEffort || prev?.reasoningEffort || '';
      let lastPaneCheckAt = prev?.lastPaneCheckAt || 0;

      const needsKeepalive =
        baseUnchanged &&
        effectiveState.status === 'running' &&
        now - (Number(prev?.lastReportedAt) || 0) >= runningKeepaliveMs;

      const needsRunningPaneCheck =
        baseUnchanged &&
        effectiveState.status === 'running' &&
        tool === 'kimi_code' &&
        now - lastPaneCheckAt >= runningPaneCheckMs;

      if (!baseUnchanged || needsRunningPaneCheck || (needsKeepalive && !model)) {
        const paneInfo = await readHerdrPaneInfo(targetKey, isRemote, paneId, tool, {
          preferVisible: rawHerdrStatus === 'running',
        });
        lastPaneCheckAt = now;
        if (!baseUnchanged) {
          summary = paneInfo.summary || fallbackSummary;
        }
        if (!explicitModel && paneInfo.model) {
          model = paneInfo.model;
          reasoningEffort = explicitEffort || paneInfo.reasoningEffort || '';
        } else if (!explicitEffort && paneInfo.reasoningEffort) {
          reasoningEffort = paneInfo.reasoningEffort;
        }
        if (effectiveState.status === 'running' && paneInfo.paneState) {
          effectiveState = {
            status: paneInfo.paneState.status,
            event: paneInfo.paneState.event,
          };
          if (paneInfo.paneState.summary) {
            summary = paneInfo.paneState.summary;
          }
          reconciledState = {
            seq: stateSeq,
            status: effectiveState.status,
            event: effectiveState.event,
          };
        }
      }

      const modelChanged = Boolean(
        prev && (model !== (prev.model || '') || reasoningEffort !== (prev.reasoningEffort || '')),
      );
      const unchanged =
        baseUnchanged &&
        effectiveState.status === prev?.status &&
        !modelChanged;

      const emitKeepalive =
        unchanged &&
        effectiveState.status === 'running' &&
        needsKeepalive;

      nextTracked.set(rawSessionId, {
        host: hostName,
        hostOs: hostOsName,
        tool,
        rawSessionId,
        paneId,
        title,
        cwd,
        status: effectiveState.status,
        rawHerdrStatus,
        reconciledState,
        stateSeq,
        summary,
        model,
        reasoningEffort,
        lastPaneCheckAt,
        lastReportedAt: !unchanged || emitKeepalive ? now : prev?.lastReportedAt || now,
      });

      // Avoid emitting duplicate idle/running events if nothing changed (except periodic keepalive while running)
      if (unchanged && !emitKeepalive) {
        continue;
      }

      const res = store.ingestEvent(
        {
          tool,
          host: hostName,
          hostOs: hostOsName,
          sessionId: rawSessionId,
          event: emitKeepalive ? 'herdr_heartbeat' : effectiveState.event,
          status: effectiveState.status,
          title,
          summary,
          cwd,
          model,
          reasoningEffort,
          timestamp: now,
          meta: {
            source: 'herdr',
            machine: isRemote ? targetKey : 'local',
            paneId,
            ...(model ? { model } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
          },
        },
        { host: hostName, hostOs: hostOsName },
      );

      if (res) {
        ingested += 1;
        if (typeof onEvent === 'function') {
          onEvent(res);
        }
      }
    }

    // Reconcile vanished panes that were previously running or waiting_input
    for (const [rawSessionId, prev] of prevTracked.entries()) {
      if (nextTracked.has(rawSessionId)) continue;
      if (prev.status === 'running' || prev.status === 'waiting_input') {
        const res = store.ingestEvent(
          {
            tool: prev.tool,
            host: prev.host,
            hostOs: prev.hostOs,
            sessionId: rawSessionId,
            event: 'herdr_pane_closed',
            status: 'idle',
            title: prev.title,
            cwd: prev.cwd,
            timestamp: now,
            meta: {
              source: 'herdr',
              machine: isRemote ? targetKey : 'local',
              paneId: prev.paneId || '',
            },
          },
          { host: prev.host, hostOs: prev.hostOs },
        );
        if (res) {
          ingested += 1;
          if (typeof onEvent === 'function') {
            onEvent(res);
          }
        }
      }
    }

    trackedByTarget.set(targetKey, nextTracked);
    return ingested;
  }

  async function pollOnce() {
    if (!status.enabled || polling) {
      return { polled: false, reason: polling ? 'in_flight' : 'disabled', ingested: 0 };
    }
    polling = true;
    status.lastPollAt = Date.now();
    let totalIngested = 0;

    try {
      // 1. Poll local herdr agents
      const localRes = await runHerdr(['agent', 'list']);
      if (localRes.missing) {
        status.status = 'missing';
        status.error = 'herdr binary not found';
        return { polled: false, reason: 'missing', ingested: 0 };
      }
      if (localRes.ok) {
        totalIngested += await processTargetAgents({
          targetKey: 'local',
          hostName: resolveLocalHost(),
          hostOsName: localHostOs,
          isRemote: false,
          agents: extractHerdrAgents(localRes.data),
        });
      }

      // 2. Poll saved remote SSH machines
      const machinesRes = await runHerdr(['machine', 'list', '--json']);
      const machines = machinesRes.ok ? extractHerdrMachines(machinesRes.data) : [];
      const activeMachineNames = [];

      for (const machine of machines) {
        if (machine?.enabled === false) continue;
        const selector = String(machine?.id || machine?.label || machine?.name || '').trim();
        if (!selector) continue;
        const label = String(machine?.label || machine?.name || machine?.ssh_target || selector).trim();
        activeMachineNames.push(label);

        const remoteRes = await runHerdr(['--machine', selector, 'agent', 'list']);
        if (!remoteRes.ok) continue;

        totalIngested += await processTargetAgents({
          targetKey: selector,
          hostName: label,
          hostOsName: String(machine?.os || 'linux'),
          isRemote: true,
          agents: extractHerdrAgents(remoteRes.data),
        });
      }

      status.machines = activeMachineNames;
      status.status = localRes.ok || activeMachineNames.length > 0 ? 'watching' : 'idle';
      status.error = null;
      return { polled: true, ingested: totalIngested, machines: activeMachineNames };
    } catch (err) {
      status.status = 'error';
      status.error = err?.message || String(err);
      return { polled: false, reason: 'error', error: status.error, ingested: totalIngested };
    } finally {
      polling = false;
    }
  }

  function start() {
    if (running || !status.enabled) return;
    running = true;
    pollOnce().catch(() => {});
    timer = setInterval(() => {
      if (running) {
        pollOnce().catch(() => {});
      }
    }, Math.max(1000, pollMs));
    timer.unref?.();
  }

  function stop() {
    running = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (status.status === 'watching') {
      status.status = 'stopped';
    }
  }

  function getStatus() {
    return { ...status };
  }

  return {
    start,
    stop,
    pollOnce,
    getStatus,
  };
}
