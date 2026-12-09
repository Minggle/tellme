import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CANONICAL_STATUSES,
  CANONICAL_TOOLS,
  ProtocolError,
  buildSessionKey,
  compareSessions,
  computeCounts,
  getSessionPriority,
  getVisualState,
  groupSessionsByTool,
  normalizeEvent,
  normalizeTool,
  sortSessionsFlat,
} from '../src/protocol.mjs';

describe('protocol: normalizeTool', () => {
  it('normalizes all 6 canonical tools and aliases', () => {
    assert.equal(normalizeTool('claude'), 'claude');
    assert.equal(normalizeTool('claude-code'), 'claude');
    assert.equal(normalizeTool('claude_code'), 'claude');

    assert.equal(normalizeTool('antigravity'), 'antigravity');
    assert.equal(normalizeTool('gemini'), 'antigravity');

    assert.equal(normalizeTool('agy'), 'agy');
    assert.equal(normalizeTool('antigravity-cli'), 'agy');
    assert.equal(normalizeTool('antigravity_cli'), 'agy');
    assert.equal(normalizeTool('agy-cli'), 'agy');

    assert.equal(normalizeTool('codex'), 'codex');
    assert.equal(normalizeTool('openai-codex'), 'codex');
    assert.equal(normalizeTool('codex-cli'), 'codex');

    assert.equal(normalizeTool('deepseek_harness'), 'deepseek_harness');
    assert.equal(normalizeTool('deepseek-harness'), 'deepseek_harness');
    assert.equal(normalizeTool('dsh'), 'deepseek_harness');
    assert.equal(normalizeTool('deepseek'), 'deepseek_harness');

    assert.equal(normalizeTool('chatgpt'), 'chatgpt');
    assert.equal(normalizeTool('chatgpt.app'), 'chatgpt');
    assert.equal(normalizeTool('com.openai.chat'), 'chatgpt');
  });

  it('distinguishes antigravity vs agy via transcriptPath or source', () => {
    assert.equal(
      normalizeTool('antigravity', {
        transcriptPath: '/Users/dev/.gemini/antigravity/conversations/c1.pb',
      }),
      'antigravity',
    );
    assert.equal(
      normalizeTool('antigravity', {
        transcriptPath: '/Users/dev/.gemini/antigravity-cli/sessions/s1.json',
      }),
      'agy',
    );
    assert.equal(
      normalizeTool('gemini', {
        agentSessionPath: 'C:\\Users\\dev\\.gemini\\antigravity-cli\\sess.json',
      }),
      'agy',
    );
    assert.equal(
      normalizeTool('antigravity', {
        source: 'herdr:antigravity_cli',
      }),
      'agy',
    );
  });

  it('throws ProtocolError UNKNOWN_TOOL on missing or unsupported tool', () => {
    assert.throws(
      () => normalizeTool(''),
      (err) => err instanceof ProtocolError && err.code === 'UNKNOWN_TOOL' && err.statusCode === 400,
    );
    assert.throws(
      () => normalizeTool('unknown-ide'),
      (err) => err instanceof ProtocolError && err.code === 'UNKNOWN_TOOL' && err.statusCode === 400,
    );
  });
});

describe('protocol: normalizeEvent across 6 tools', () => {
  it('normalizes Claude Code events', () => {
    const start = normalizeEvent({
      tool: 'claude',
      host: 'mac-mini',
      session_id: 'claude-s1',
      hook_event_name: 'SessionStart',
      cwd: '/work/proj',
      transcript_path: '/Users/u/.claude/projects/p/claude-s1.jsonl',
    });
    assert.equal(start.tool, 'claude');
    assert.equal(start.status, 'idle');
    assert.equal(start.preserveRunning, true);
    assert.equal(start.cwd, '/work/proj');

    const preTool = normalizeEvent({
      tool: 'claude',
      session_id: 'claude-s1',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
    });
    assert.equal(preTool.status, 'running');
    assert.match(preTool.summary, /Bash/);

    const perm = normalizeEvent({
      tool: 'claude',
      session_id: 'claude-s1',
      hook_event_name: 'PermissionRequest',
      tool_name: 'Write',
    });
    assert.equal(perm.status, 'waiting_input');
    assert.match(perm.summary, /Write/);

    const notifPermission = normalizeEvent({
      tool: 'claude',
      session_id: 'claude-s1',
      hook_event_name: 'Notification',
      notification_type: 'permission_prompt',
      message: 'Approve file edit',
    });
    assert.equal(notifPermission.status, 'waiting_input');
    assert.equal(notifPermission.metadataOnly, false);

    const notifKeyword = normalizeEvent({
      tool: 'claude',
      session_id: 'claude-s1',
      hook_event_name: 'Notification',
      message: '需要人工确认是否继续执行',
    });
    assert.equal(notifKeyword.status, 'waiting_input');

    const notifInfo = normalizeEvent({
      tool: 'claude',
      session_id: 'claude-s1',
      hook_event_name: 'Notification',
      notification_type: 'idle_notice',
      message: 'Background indexing finished',
    });
    assert.equal(notifInfo.metadataOnly, true);

    const fail = normalizeEvent({
      tool: 'claude',
      session_id: 'claude-s1',
      hook_event_name: 'PostToolUseFailure',
      message: 'Command exited with 1',
    });
    assert.equal(fail.status, 'error');

    const stop = normalizeEvent({
      tool: 'claude',
      session_id: 'claude-s1',
      hook_event_name: 'Stop',
    });
    assert.equal(stop.status, 'completed');

    const subStop = normalizeEvent({
      tool: 'claude',
      session_id: 'claude-s1',
      hook_event_name: 'SubagentStop',
    });
    assert.equal(subStop.status, 'completed');
    assert.equal(subStop.onlyIfNotRunning, true);

    const end = normalizeEvent({
      tool: 'claude',
      session_id: 'claude-s1',
      hook_event_name: 'SessionEnd',
    });
    assert.equal(end.sessionEnd, true);
  });

  it('normalizes Antigravity and agy events', () => {
    const agyStart = normalizeEvent({
      tool: 'antigravity',
      conversationId: 'conv-1',
      transcriptPath: '/home/u/.gemini/antigravity-cli/conv-1.json',
      hook_event_name: 'SessionStart',
    });
    assert.equal(agyStart.tool, 'agy');
    assert.equal(agyStart.status, 'idle');
    assert.equal(agyStart.preserveRunning, true);

    const pre = normalizeEvent({
      tool: 'antigravity',
      conversationId: 'conv-2',
      event: 'PreInvocation',
      toolName: 'run_command',
    });
    assert.equal(pre.tool, 'antigravity');
    assert.equal(pre.status, 'running');
    assert.match(pre.summary, /run_command/);

    const postRunning = normalizeEvent({
      tool: 'antigravity',
      conversationId: 'conv-2',
      event: 'PostInvocation',
      toolName: 'run_command',
    });
    assert.equal(postRunning.status, 'running');

    const postDone = normalizeEvent({
      tool: 'antigravity',
      conversationId: 'conv-2',
      event: 'PostInvocation',
      status: 'completed',
    });
    assert.equal(postDone.status, 'completed');

    const ask = normalizeEvent({
      tool: 'agy',
      conversationId: 'conv-1',
      event: 'AskUserQuestion',
    });
    assert.equal(ask.status, 'waiting_input');

    const turnEnd = normalizeEvent({
      tool: 'agy',
      conversationId: 'conv-1',
      event: 'TurnEnd',
    });
    assert.equal(turnEnd.status, 'completed');

    const err = normalizeEvent({
      tool: 'antigravity',
      conversationId: 'conv-2',
      event: 'Error',
    });
    assert.equal(err.status, 'error');
  });

  it('normalizes Codex events including turn-ended and agent-turn-complete', () => {
    const ended = normalizeEvent({
      tool: 'codex',
      'thread-id': 'thr-99',
      type: 'turn-ended',
      'last-assistant-message': 'Refactored store.mjs',
      cwd: '/repo/tellme',
    });
    assert.equal(ended.tool, 'codex');
    assert.equal(ended.rawSessionId, 'thr-99');
    assert.equal(ended.status, 'completed');
    assert.equal(ended.summary, 'Refactored store.mjs');

    const agentDone = normalizeEvent({
      tool: 'codex',
      sessionId: 'thr-99',
      type: 'agent-turn-complete',
    });
    assert.equal(agentDone.status, 'completed');

    const active = normalizeEvent({
      tool: 'codex-cli',
      sessionId: 'thr-99',
      event: 'thread-active',
    });
    assert.equal(active.tool, 'codex');
    assert.equal(active.status, 'running');
  });

  it('normalizes DeepSeek Harness events with object & string turn/end reasons', () => {
    const start = normalizeEvent({
      tool: 'dsh',
      sessionId: 'dsh-1',
      event: 'turn/start',
    });
    assert.equal(start.tool, 'deepseek_harness');
    assert.equal(start.status, 'running');

    const endObjCompleted = normalizeEvent({
      tool: 'deepseek_harness',
      sessionId: 'dsh-1',
      event: 'turn/end',
      data: { reason: { kind: 'completed' } },
    });
    assert.equal(endObjCompleted.status, 'completed');

    const endEmptyReason = normalizeEvent({
      tool: 'deepseek_harness',
      sessionId: 'dsh-1',
      event: 'turn/end',
    });
    assert.equal(endEmptyReason.status, 'completed');

    for (const reasonKind of ['error', 'aborted', 'blocked', 'max-tokens', 'interrupted']) {
      const endObjErr = normalizeEvent({
        tool: 'dsh',
        sessionId: 'dsh-1',
        event: 'turn/end',
        data: { reason: { kind: reasonKind } },
      });
      assert.equal(endObjErr.status, 'error', `object reason ${reasonKind} should map to error`);

      const endStrErr = normalizeEvent({
        tool: 'dsh',
        sessionId: 'dsh-1',
        event: 'turn/end',
        reason: reasonKind,
      });
      assert.equal(endStrErr.status, 'error', `string reason ${reasonKind} should map to error`);
    }

    const asked = normalizeEvent({
      tool: 'dsh',
      sessionId: 'dsh-1',
      event: 'approval/asked',
      data: { toolName: 'execute_sql', reason: 'Modify table' },
    });
    assert.equal(asked.status, 'waiting_input');
    assert.equal(asked.summary, 'execute_sql: Modify table');

    const resolved = normalizeEvent({
      tool: 'dsh',
      sessionId: 'dsh-1',
      event: 'approval/resolved',
    });
    assert.equal(resolved.status, 'running');

    const titleOnly = normalizeEvent({
      tool: 'dsh',
      sessionId: 'dsh-1',
      event: 'session/title',
      title: 'Fix migration script',
    });
    assert.equal(titleOnly.metadataOnly, true);
    assert.equal(titleOnly.title, 'Fix migration script');

    const disposed = normalizeEvent({
      tool: 'dsh',
      sessionId: 'dsh-1',
      event: 'session/disposed',
    });
    assert.equal(disposed.sessionEnd, true);
  });

  it('normalizes ChatGPT notification events and deterministic fallback keys', () => {
    const n1 = normalizeEvent({
      tool: 'chatgpt',
      host: 'mac-mini',
      event: 'notification',
      title: 'Deep Research',
      body: 'Report ready',
    });
    const n2 = normalizeEvent({
      tool: 'com.openai.chat',
      host: 'mac-mini',
      event: 'notification',
      title: 'Deep Research',
      body: 'Report ready again',
    });
    assert.equal(n1.tool, 'chatgpt');
    assert.equal(n1.status, 'completed');
    assert.equal(n1.summary, 'Report ready');
    assert.equal(n1.id, n2.id);

    const nOther = normalizeEvent({
      tool: 'chatgpt',
      host: 'mac-mini',
      event: 'notification',
      title: 'Another Thread',
      body: 'Done',
    });
    assert.notEqual(n1.id, nOther.id);
  });

  it('validates invalid payload and status inputs', () => {
    assert.throws(
      () => normalizeEvent(null),
      (err) => err instanceof ProtocolError && err.code === 'INVALID_EVENT',
    );
    assert.throws(
      () => normalizeEvent({ tool: 'claude', status: 'bogus_state' }),
      (err) => err instanceof ProtocolError && err.code === 'INVALID_STATUS',
    );
  });
});

describe('protocol: 5-state priorities, sorting, grouping, and cross-host composite IDs', () => {
  it('assigns exact 5-tier priorities: waiting_input > completed+unread > error+unread > running > read/idle', () => {
    const sWaiting = { id: '1', status: 'waiting_input', unread: true, updatedAt: 100 };
    const sCompletedUnread = { id: '2', status: 'completed', unread: true, updatedAt: 200 };
    const sErrorUnread = { id: '3', status: 'error', unread: true, updatedAt: 300 };
    const sRunning = { id: '4', status: 'running', unread: false, updatedAt: 400 };
    const sCompletedRead = { id: '5', status: 'completed', unread: false, updatedAt: 500 };
    const sErrorRead = { id: '6', status: 'error', unread: false, updatedAt: 600 };
    const sIdle = { id: '7', status: 'idle', unread: false, updatedAt: 700 };

    assert.equal(getSessionPriority(sWaiting), 1);
    assert.equal(getSessionPriority(sCompletedUnread), 2);
    assert.equal(getSessionPriority(sErrorUnread), 3);
    assert.equal(getSessionPriority(sRunning), 4);
    assert.equal(getSessionPriority(sCompletedRead), 5);
    assert.equal(getSessionPriority(sErrorRead), 5);
    assert.equal(getSessionPriority(sIdle), 5);

    assert.deepEqual(getVisualState(sWaiting).color, '#F59E0B');
    assert.deepEqual(getVisualState(sCompletedUnread).color, '#10B981');
    assert.deepEqual(getVisualState(sErrorUnread).color, '#EF4444');
    assert.deepEqual(getVisualState(sRunning).color, '#3B82F6');
    assert.deepEqual(getVisualState(sCompletedRead).color, '#64748B');

    const sorted = sortSessionsFlat([
      sIdle,
      sErrorRead,
      sRunning,
      sCompletedRead,
      sErrorUnread,
      sCompletedUnread,
      sWaiting,
    ]);
    assert.deepEqual(
      sorted.map((s) => s.id),
      ['1', '2', '3', '4', '7', '6', '5'],
    );
  });

  it('sorts within same priority by updatedAt desc then id asc', () => {
    const a = { id: 'b', status: 'running', unread: false, updatedAt: 100 };
    const b = { id: 'a', status: 'running', unread: false, updatedAt: 100 };
    const c = { id: 'c', status: 'running', unread: false, updatedAt: 200 };
    assert.ok(compareSessions(c, a) < 0);
    assert.ok(compareSessions(b, a) < 0);
    assert.deepEqual(sortSessionsFlat([a, b, c]).map((x) => x.id), ['c', 'a', 'b']);
  });

  it('groups sessions by tool, sorts intra-group and inter-group accurately', () => {
    const sessions = [
      { id: 'c1', tool: 'claude', status: 'idle', unread: false, updatedAt: 900 },
      { id: 'c2', tool: 'claude', status: 'error', unread: true, updatedAt: 500 },
      { id: 'x1', tool: 'codex', status: 'completed', unread: true, updatedAt: 100 },
      { id: 'g1', tool: 'chatgpt', status: 'waiting_input', unread: true, updatedAt: 50 },
      { id: 'd1', tool: 'deepseek_harness', status: 'running', unread: false, updatedAt: 800 },
      { id: 'a1', tool: 'antigravity', status: 'completed', unread: false, updatedAt: 1000 },
    ];

    const groups = groupSessionsByTool(sessions);
    assert.deepEqual(
      groups.map((g) => g.tool),
      ['chatgpt', 'codex', 'claude', 'deepseek_harness', 'antigravity'],
    );

    const claudeGroup = groups.find((g) => g.tool === 'claude');
    assert.deepEqual(claudeGroup.sessions.map((s) => s.id), ['c2', 'c1']);
    assert.equal(claudeGroup.minPriority, 3);
    assert.equal(claudeGroup.latestUpdatedAt, 900);
    assert.deepEqual(claudeGroup.counts, {
      waiting_input: 0,
      completed_unread: 0,
      error_unread: 1,
      running: 0,
      read_idle: 1,
      unreadTotal: 1,
      total: 2,
    });

    const totalCounts = computeCounts(sessions);
    assert.equal(totalCounts.total, 6);
    assert.equal(totalCounts.unreadTotal, 3);
  });

  it('builds deterministic, collision-free cross-host composite IDs', () => {
    const macId = buildSessionKey('Mac-Mini', 'claude', 'default');
    const winId = buildSessionKey('Windows-PC', 'claude', 'default');
    const codexId = buildSessionKey('Mac-Mini', 'codex', 'default');

    assert.match(macId, /^tm_[0-9a-f]{20}$/);
    assert.equal(macId, buildSessionKey('Mac-Mini', 'claude', 'default'));
    assert.notEqual(macId, winId);
    assert.notEqual(macId, codexId);
    assert.equal(CANONICAL_TOOLS.length, 8);
    assert.equal(CANONICAL_STATUSES.length, 5);
  });

  it('normalizes model and reasoningEffort into session meta', () => {
    const ev = normalizeEvent({
      tool: 'antigravity',
      event: 'PreInvocation',
      sessionId: 'conv-model-1',
      model: 'gemini-4-neon-medium',
      reasoning_effort: 'medium',
    });
    assert.equal(ev.meta.model, 'gemini-4-neon-medium');
    assert.equal(ev.meta.reasoningEffort, 'medium');
  });
});
