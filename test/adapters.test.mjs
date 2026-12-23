import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  detectAntigravityTool,
  hasPendingBackgroundTask,
  isSubagentTranscript,
  mapAntigravityHook,
  readFirstUserInput,
  resolveAntigravityEvent,
} from '../adapters/antigravity-adapter.mjs';
import { mapClaudeHook } from '../adapters/claude-adapter.mjs';
import {
  extractCodexPayloadFromArgv,
  mapCodexPayload,
} from '../adapters/codex-notify-wrapper.mjs';
import dshPlugin from '../adapters/dsh-plugin/index.js';
import {
  findTopLevelCodexNotify,
  installAdapters,
  parseTomlStringArray,
  uninstallAdapters,
} from '../adapters/install-adapters.mjs';
import { reportEvent } from '../adapters/report.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const cleanups = [];

function makeTempDir(prefix = 'tellme-adapters-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runNodeScript(scriptPath, args = [], { stdinText = '', env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [scriptPath, ...args],
      {
        env: { ...process.env, ...env },
        timeout: 8000,
      },
      (error, stdout, stderr) => {
        resolve({
          code: error ? error.code ?? 1 : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error,
        });
      },
    );
    if (stdinText !== undefined && child.stdin) {
      child.stdin.end(stdinText);
    }
  });
}

async function startMockHub(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        // keep null
      }
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: json,
      });
      if (handler) {
        handler(req, res, json);
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
  };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn();
  }
});

describe('adapters: report.mjs', () => {
  it('posts payload with Bearer token and succeeds against Hub', async () => {
    const dataDir = makeTempDir();
    const hub = await startMockHub();

    const ok = await reportEvent(
      {
        tool: 'claude',
        event: 'Stop',
        sessionId: 'rep-1',
        summary: 'All good',
      },
      {
        dataDir,
        hubUrl: hub.url,
        token: 'report-token-xyz',
        hostAlias: 'Test-Host',
      },
    );

    assert.equal(ok, true);
    assert.equal(hub.requests.length, 1);
    assert.equal(hub.requests[0].url, '/api/events');
    assert.equal(hub.requests[0].headers.authorization, 'Bearer report-token-xyz');
    assert.equal(hub.requests[0].body.host, 'Test-Host');
    assert.equal(hub.requests[0].body.tool, 'claude');
  });

  it('silently degrades on 1.5s timeout or unreachable hub and exits with code 0 via CLI', async () => {
    const dataDir = makeTempDir();

    // Hanging server to trigger timeout
    const hangingServer = http.createServer(() => {
      // intentionally never respond
    });
    await new Promise((resolve) => hangingServer.listen(0, '127.0.0.1', resolve));
    const hangingPort = hangingServer.address().port;
    cleanups.push(
      () =>
        new Promise((resolve) => {
          hangingServer.closeAllConnections?.();
          hangingServer.close(resolve);
        }),
    );

    // Default 1.5s timeout silent degradation
    const started = Date.now();
    const okTimeout = await reportEvent(
      { tool: 'claude', event: 'Stop', sessionId: 'timeout-1' },
      { dataDir, hubUrl: `http://127.0.0.1:${hangingPort}` },
    );
    const elapsed = Date.now() - started;
    assert.equal(okTimeout, false);
    assert.ok(elapsed >= 1300 && elapsed < 3500, `expected ~1500ms timeout, got ${elapsed}ms`);

    // CLI mode against closed/unreachable port exits 0
    const closedHub = await startMockHub();
    const unreachableUrl = closedHub.url;
    await cleanups.pop()(); // close immediately to simulate connection refused

    const cliRes = await runNodeScript(
      path.join(REPO_ROOT, 'adapters', 'report.mjs'),
      ['--tool', 'codex', '--event', 'turn-ended', '--session-id', 'cli-1', '--url', unreachableUrl],
      {
        env: { TELLME_DATA_DIR: dataDir },
      },
    );
    assert.equal(cliRes.code, 0);
  });
});

describe('adapters: claude-adapter.mjs & antigravity-adapter.mjs', () => {
  it('maps Claude hook JSON and delivers via CLI', async () => {
    const dataDir = makeTempDir();
    const hub = await startMockHub();

    const mapped = mapClaudeHook({
      session_id: 'claude-h1',
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      cwd: '/tmp/workspace',
      transcript_path: '/tmp/t.jsonl',
    });
    assert.equal(mapped.tool, 'claude');
    assert.equal(mapped.event, 'PermissionRequest');
    assert.equal(mapped.tool_name, 'Bash');

    const res = await runNodeScript(path.join(REPO_ROOT, 'adapters', 'claude-adapter.mjs'), [], {
      stdinText: JSON.stringify({
        session_id: 'claude-cli-1',
        hook_event_name: 'Stop',
        cwd: '/tmp/proj-a',
      }),
      env: {
        TELLME_DATA_DIR: dataDir,
        TELLME_URL: hub.url,
        TELLME_TOKEN: 'tok-claude',
      },
    });
    assert.equal(res.code, 0);
    assert.equal(hub.requests.length, 1);
    assert.equal(hub.requests[0].body.tool, 'claude');
    assert.equal(hub.requests[0].body.event, 'Stop');
    assert.equal(hub.requests[0].body.sessionId, 'claude-cli-1');
  });

  it('distinguishes antigravity vs agy and ALWAYS writes {} to stdout on all exit paths', async () => {
    assert.equal(
      detectAntigravityTool({ transcriptPath: '/u/.gemini/antigravity/conversations/1.pb' }),
      'antigravity',
    );
    assert.equal(
      detectAntigravityTool({ transcriptPath: '/u/.gemini/antigravity-cli/sess.json' }),
      'agy',
    );
    assert.equal(
      resolveAntigravityEvent(['--event', 'Stop', 'PreInvocation'], { event: 'SessionStart' }),
      'Stop',
    );
    const mapped = mapAntigravityHook(
      {
        conversationId: 'agy-c1',
        transcriptPath: '/u/.gemini/antigravity-cli/s1.json',
      },
      ['PostInvocation'],
    );
    assert.equal(mapped.tool, 'agy');
    assert.equal(mapped.event, 'PostInvocation');

    const dataDir = makeTempDir();
    const hub = await startMockHub();

    // Path 1: Normal agy event
    const res1 = await runNodeScript(
      path.join(REPO_ROOT, 'adapters', 'antigravity-adapter.mjs'),
      ['PreInvocation'],
      {
        stdinText: JSON.stringify({
          conversationId: 'agy-cli-1',
          transcriptPath: '/Users/dev/.gemini/antigravity-cli/conv.json',
          cwd: '/tmp/demo',
        }),
        env: {
          TELLME_DATA_DIR: dataDir,
          TELLME_URL: hub.url,
        },
      },
    );
    assert.equal(res1.code, 0);
    assert.equal(res1.stdout, '{}\n');
    assert.equal(hub.requests.length, 1);
    assert.equal(hub.requests[0].body.tool, 'agy');
    assert.equal(hub.requests[0].body.event, 'PreInvocation');

    // Path 2: Unreachable hub + malformed stdin JSON -> still outputs {}\n and exits 0
    const res2 = await runNodeScript(
      path.join(REPO_ROOT, 'adapters', 'antigravity-adapter.mjs'),
      ['--event', 'Stop'],
      {
        stdinText: '{broken-json',
        env: {
          TELLME_DATA_DIR: dataDir,
          TELLME_URL: 'http://127.0.0.1:1',
          TELLME_TIMEOUT_MS: '100',
        },
      },
    );
    assert.equal(res2.code, 0);
    assert.equal(res2.stdout, '{}\n');
  });

  it('formats title as project - sessionName (ignoring transient lastUserInput) and skips subagents', async () => {
    const mapped = mapAntigravityHook(
      {
        conversationId: 'conv-user-1',
        cwd: '/Volumes/Data-SSD/coding-space/tellme',
        lastUserInput: '这一句上一轮对话不应该当标题',
      },
      [],
      'AI Tool Session Monitor Solution',
    );
    assert.equal(mapped.title, '【tellme】AI Tool Session Monitor Solution');

    const dataDir = makeTempDir();
    const hub = await startMockHub();
    const subTranscript = path.join(dataDir, 'transcript.jsonl');
    fs.writeFileSync(
      subTranscript,
      `${JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', content: 'internal subagent' })}\n`,
    );

    // Default: subagent transcript is skipped, still prints {}\n and exits 0
    const resSkip = await runNodeScript(
      path.join(REPO_ROOT, 'adapters', 'antigravity-adapter.mjs'),
      ['Stop'],
      {
        stdinText: JSON.stringify({
          conversationId: 'sub-1',
          transcriptPath: subTranscript,
          cwd: '/tmp/proj',
        }),
        env: { TELLME_DATA_DIR: dataDir, TELLME_URL: hub.url },
      },
    );
    assert.equal(resSkip.code, 0);
    assert.equal(resSkip.stdout, '{}\n');
    assert.equal(hub.requests.length, 0);

    // Opt-in via TELLME_INCLUDE_SUBAGENTS=1 reports normally
    const resOptIn = await runNodeScript(
      path.join(REPO_ROOT, 'adapters', 'antigravity-adapter.mjs'),
      ['Stop'],
      {
        stdinText: JSON.stringify({
          conversationId: 'sub-1',
          transcriptPath: subTranscript,
          cwd: '/tmp/proj',
        }),
        env: {
          TELLME_DATA_DIR: dataDir,
          TELLME_URL: hub.url,
          TELLME_INCLUDE_SUBAGENTS: '1',
        },
      },
    );
    assert.equal(resOptIn.code, 0);
    assert.equal(resOptIn.stdout, '{}\n');
    assert.equal(hub.requests.length, 1);
  });

  it('skips Swarm worker / subagent transcripts whose first SYSTEM_MESSAGE line exceeds 4096 bytes or 1MB', async () => {
    const dataDir = makeTempDir('tellme-sub-large-');
    const hub = await startMockHub();
    const brainLogsDir = path.join(dataDir, '.gemini', 'antigravity', 'brain', 'worker-1', '.system_generated', 'logs');
    fs.mkdirSync(brainLogsDir, { recursive: true });

    // 1. Real-world Swarm worker size (> 4096 bytes with multibyte UTF-8 text)
    const largeSubTranscript = path.join(brainLogsDir, 'transcript.jsonl');
    fs.writeFileSync(
      largeSubTranscript,
      `${JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-23T03:42:23Z',
        content: `Swarm worker prompt: ${'中文内容校验'.repeat(900)}`,
        truncated_fields: ['content'],
      })}\n`,
      'utf8',
    );
    assert.ok(fs.statSync(largeSubTranscript).size > 4096);
    assert.equal(isSubagentTranscript(largeSubTranscript, 'worker-1'), true);

    const resLargeSkip = await runNodeScript(
      path.join(REPO_ROOT, 'adapters', 'antigravity-adapter.mjs'),
      ['Stop'],
      {
        stdinText: JSON.stringify({
          conversationId: 'worker-1',
          transcriptPath: largeSubTranscript,
          cwd: '/tmp/SecDevOps',
          terminationReason: 'TERMINAL_CUSTOM_HOOK',
        }),
        env: { TELLME_DATA_DIR: dataDir, TELLME_URL: hub.url },
      },
    );
    assert.equal(resLargeSkip.code, 0);
    assert.equal(resLargeSkip.stdout, '{}\n');
    assert.equal(hub.requests.length, 0);

    // 2. Oversized (> 1MB) single-line SYSTEM_MESSAGE is still detected via top-level field scan
    const hugeSubTranscript = path.join(dataDir, 'huge-sub.jsonl');
    fs.writeFileSync(
      hugeSubTranscript,
      `${JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: 'x'.repeat(1100 * 1024),
      })}\n`,
      'utf8',
    );
    assert.equal(isSubagentTranscript(hugeSubTranscript, 'worker-huge'), true);

    // 3. Oversized (> 1MB) USER_INPUT containing fake "type":"SYSTEM_MESSAGE" inside content is NOT misclassified
    const hugeUserTranscript = path.join(dataDir, 'huge-user.jsonl');
    fs.writeFileSync(
      hugeUserTranscript,
      `${JSON.stringify({
        step_index: 0,
        source: 'USER',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>debug {"type":"SYSTEM_MESSAGE"} ' + 'a'.repeat(1100 * 1024) + '</USER_REQUEST>',
      })}\n`,
      'utf8',
    );
    assert.equal(isSubagentTranscript(hugeUserTranscript, 'user-huge'), false);

    // 4. First USER_INPUT > 8192 bytes still yields title fallback cleanly
    const longUserTranscript = path.join(dataDir, 'long-user.jsonl');
    fs.writeFileSync(
      longUserTranscript,
      `${JSON.stringify({
        step_index: 0,
        source: 'USER',
        type: 'USER_INPUT',
        status: 'DONE',
        content: `<USER_REQUEST>排查异常请求 ${'详情'.repeat(3000)}</USER_REQUEST>`,
      })}\n`,
      'utf8',
    );
    assert.ok(fs.statSync(longUserTranscript).size > 8192);
    assert.match(readFirstUserInput(longUserTranscript), /^排查异常请求/);

    // 5. Empty transcript file under real brain/ without annotation triggers race guard
    const emptyBrainDir = path.join(dataDir, '.gemini', 'antigravity', 'brain', 'empty-worker', '.system_generated', 'logs');
    fs.mkdirSync(emptyBrainDir, { recursive: true });
    const emptyTranscript = path.join(emptyBrainDir, 'transcript.jsonl');
    fs.writeFileSync(emptyTranscript, '', 'utf8');
    assert.equal(isSubagentTranscript(emptyTranscript, 'empty-worker'), true);
  });

  it('hasPendingBackgroundTask returns false when transcript ends with CANCELED or only references self conversationId', () => {
    const dir = makeTempDir('tellme-bg-test-');
    const selfId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const logsDir = path.join(dir, 'brain', selfId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');

    // Case 1: Transcript mentions its own conversationId -> must NOT treat itself as an active child subagent
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 1, type: 'GENERIC', status: 'DONE', content: `{"conversationId":"${selfId}"}` })}\n`,
      'utf8',
    );
    assert.equal(hasPendingBackgroundTask(transcriptPath), false);

    // Case 2: Transcript had a background task, then user manually canceled the session
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ step_index: 1, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: self/task-1' }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'CANCELED', content: 'Step was canceled' }),
      ].join('\n') + '\n',
      'utf8',
    );
    assert.equal(hasPendingBackgroundTask(transcriptPath), false);

    // Case 3: Background task text inside PLANNER_RESPONSE, read_file, or run_command output must NOT trigger false positive
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: "Tool is running as a background task with task id: fake/task-1'",
          tool_calls: [{ name: 'edit_file', args: { Replacement: 'Tool is running as a background task with task id: fake/task-2' } }],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          content: 'Created At: 2026-12-08T11:00:00+08:00\nShowing lines 1-20 of 20\n1: Tool is running as a background task with task id: fake/task-3',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'GENERIC',
          status: 'DONE',
          content: 'Created At: 2026-12-08T11:00:01+08:00\nCommand exited with code 0.\n\nCommand output:\nTool is running as a background task with task id: fake/task-4',
        }),
        JSON.stringify({
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'All done!',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    assert.equal(hasPendingBackgroundTask(transcriptPath), false);

    // Case 4: Real background task started in GENERIC header -> true until finished in SYSTEM_MESSAGE
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 1,
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Created At: 2026-12-08T11:00:00+08:00\nTool is running as a background task with task id: ${selfId}/task-9\nTask Description: build`,
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    assert.equal(hasPendingBackgroundTask(transcriptPath), true);

    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({
        step_index: 2,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `Task id "${selfId}/task-9" finished with result: ok`,
      })}\n`,
      'utf8',
    );
    assert.equal(hasPendingBackgroundTask(transcriptPath), false);

    // Case 5: Spawned subagent that just finished (mtime < 120s, ends with DONE PLANNER_RESPONSE) -> false;
    //         Spawned subagent still executing tools -> true
    const childId = '11111111-2222-3333-4444-555555555555';
    const childLogsDir = path.join(dir, 'brain', childId, '.system_generated', 'logs');
    fs.mkdirSync(childLogsDir, { recursive: true });
    const childTranscript = path.join(childLogsDir, 'transcript.jsonl');

    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 1,
          type: 'GENERIC',
          status: 'DONE',
          content: `Created At: 2026-12-08T11:00:00+08:00\nCreated the following subagent:\n{\n  "conversationId": "${childId}"\n}`,
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Child still running (has tool_calls) -> true
    fs.writeFileSync(
      childTranscript,
      `${JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: {} }],
      })}\n`,
      'utf8',
    );
    assert.equal(hasPendingBackgroundTask(transcriptPath), true);

    // Child finished final response (no tool_calls) -> false even though mtime is fresh
    fs.appendFileSync(
      childTranscript,
      `${JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Subagent finished report.',
      })}\n`,
      'utf8',
    );
    assert.equal(hasPendingBackgroundTask(transcriptPath), false);
  });

  it('maps Antigravity Stop hook errors (including quota 429) to error without downgrading to running on pending bg tasks', async () => {
    const hub = await startMockHub();
    const tmpDir = makeTempDir();
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: nowIso,
        content:
          'Tool is running as a background task with task id: conv-quota/task-1\nTask Description: long build',
      }) + '\n',
      'utf8',
    );

    // 1. Unit check: quota error on Stop
    const mappedErr = mapAntigravityHook(
      {
        conversationId: 'conv-quota',
        cwd: '/tmp/proj',
        transcriptPath,
        terminationReason: 'ERROR',
        error: 'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h23m34s.',
      },
      ['Stop'],
      'Quota Task',
    );
    assert.equal(mappedErr.event, 'Error');
    assert.equal(mappedErr.status, 'error');
    assert.match(mappedErr.summary, /已达模型额度上限.*2h23m34s/);

    // 2. Unit check: USER_CANCELED on Stop
    const mappedCancel = mapAntigravityHook(
      {
        conversationId: 'conv-cancel',
        cwd: '/tmp/proj',
        transcriptPath,
        terminationReason: 'USER_CANCELED',
      },
      ['Stop'],
      'Cancel Task',
    );
    assert.equal(mappedCancel.event, 'session_canceled');
    assert.equal(mappedCancel.status, 'idle');

    // 3. CLI check: Stop with ERROR must NOT be rewritten to PreInvocation/running despite pending bg task
    const res = await runNodeScript(
      path.join(REPO_ROOT, 'adapters', 'antigravity-adapter.mjs'),
      ['Stop'],
      {
        stdinText: JSON.stringify({
          conversationId: 'conv-quota',
          cwd: '/tmp/proj',
          transcriptPath,
          terminationReason: 'ERROR',
          error: 'Your plan baseline quota will refresh on 2026/12/17 13:33:23. Enable AI Credit overages.',
        }),
        env: { TELLME_URL: hub.url, TELLME_TOKEN: 'tok-q' },
      },
    );
    assert.equal(res.code, 0);
    assert.equal(res.stdout.trim(), '{}');
    assert.equal(hub.requests.length, 1);
    assert.equal(hub.requests[0].body.event, 'Error');
    assert.equal(hub.requests[0].body.status, 'error');
    assert.match(hub.requests[0].body.summary, /已达模型额度上限/);

    // 4. CLI check: Stop with fullyIdle=true should stay Stop (not rewritten to running)
    const resIdle = await runNodeScript(
      path.join(REPO_ROOT, 'adapters', 'antigravity-adapter.mjs'),
      ['Stop'],
      {
        stdinText: JSON.stringify({
          conversationId: 'conv-quota',
          cwd: '/tmp/proj',
          transcriptPath,
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
        }),
        env: { TELLME_URL: hub.url, TELLME_TOKEN: 'tok-q' },
      },
    );
    assert.equal(resIdle.code, 0);
    assert.equal(hub.requests.length, 2);
    assert.equal(hub.requests[1].body.event, 'Stop');
  });
});

describe('adapters: codex-notify-wrapper.mjs & dsh-plugin', () => {
  it('parses Codex JSON argv, forwards upstream command, and reports to Hub', async () => {
    const dataDir = makeTempDir();
    const hub = await startMockHub();

    const parsed = extractCodexPayloadFromArgv([
      '--flag',
      JSON.stringify({
        type: 'agent-turn-complete',
        'thread-id': 'thr-1',
        cwd: '/repo/a',
        'last-assistant-message': 'Done!',
      }),
    ]);
    assert.equal(parsed['thread-id'], 'thr-1');
    const mapped = mapCodexPayload(parsed, ['arg1']);
    assert.equal(mapped.tool, 'codex');
    assert.equal(mapped.status, 'completed');
    assert.equal(mapped.summary, 'Done!');

    // Mock upstream command script that writes received args to a marker file
    const markerPath = path.join(dataDir, 'upstream-called.json');
    const mockUpstreamScript = path.join(dataDir, 'mock-upstream.mjs');
    fs.writeFileSync(
      mockUpstreamScript,
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify(process.argv.slice(2)));\n`,
      'utf8',
    );
    const upstreamConfigPath = path.join(dataDir, 'codex-notify-upstream.json');
    fs.writeFileSync(
      upstreamConfigPath,
      JSON.stringify([process.execPath, mockUpstreamScript, 'turn-ended']),
      'utf8',
    );

    const codexArgJson = JSON.stringify({
      type: 'agent-turn-complete',
      'thread-id': 'codex-thr-42',
      cwd: '/tmp/codex-proj',
      'last-assistant-message': 'Implemented feature X',
    });

    const res = await runNodeScript(
      path.join(REPO_ROOT, 'adapters', 'codex-notify-wrapper.mjs'),
      [codexArgJson],
      {
        env: {
          TELLME_DATA_DIR: dataDir,
          TELLME_URL: hub.url,
          TELLME_TOKEN: 'tok-codex',
        },
      },
    );
    assert.equal(res.code, 0);

    // Upstream command must have been invoked with base arg + passthrough argv
    assert.equal(fs.existsSync(markerPath), true);
    const upstreamArgs = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    assert.deepEqual(upstreamArgs, ['turn-ended', codexArgJson]);

    // Hub also received normalized codex report
    assert.equal(hub.requests.length, 1);
    assert.equal(hub.requests[0].body.tool, 'codex');
    assert.equal(hub.requests[0].body.sessionId, 'codex-thr-42');
    assert.equal(hub.requests[0].body.status, 'completed');
    assert.equal(hub.requests[0].body.summary, 'Implemented feature X');
  });

  it('dispatches DSH Cordis session/event and session/disposed and ignores subagent by default', async () => {
    const hub = await startMockHub();
    const handlers = new Map();
    const fakeCtx = {
      on(ev, fn) {
        handlers.set(ev, fn);
      },
    };

    assert.equal(dshPlugin.name, 'tellme-dsh-plugin');
    dshPlugin.apply(fakeCtx, {
      hubUrl: hub.url,
      token: 'dsh-tok',
      hostAlias: 'Mac-DSH',
      timeoutMs: 1000,
    });

    const onSessionEvent = handlers.get('session/event');
    const onDisposed = handlers.get('session/disposed');
    assert.equal(typeof onSessionEvent, 'function');
    assert.equal(typeof onDisposed, 'function');

    // Subagent should be skipped by default
    onSessionEvent(
      { header: { id: 'sub-1', origin: 'subagent', cwd: '/tmp' } },
      { type: 'turn/start', data: {} },
    );

    // Main session events
    onSessionEvent(
      { header: { id: 'main-1', origin: 'user', cwd: '/tmp/dsh', title: 'DSH Task' } },
      { type: 'approval/asked', data: { id: 'app-1', toolName: 'bash', reason: 'Run tests' } },
    );
    onSessionEvent(
      { header: { id: 'main-1', origin: 'user', cwd: '/tmp/dsh', title: 'DSH Task' } },
      { type: 'turn/end', data: { reason: { kind: 'error', message: 'Failed' } } },
    );
    onDisposed({ header: { id: 'main-1', origin: 'user', cwd: '/tmp/dsh' } });

    // Wait briefly for async fire-and-forget fetch calls
    for (let i = 0; i < 30 && hub.requests.length < 3; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
    }

    assert.equal(hub.requests.length, 3);
    assert.equal(hub.requests[0].headers.authorization, 'Bearer dsh-tok');
    assert.equal(hub.requests[0].body.tool, 'deepseek_harness');
    assert.equal(hub.requests[0].body.event, 'approval/asked');
    assert.equal(hub.requests[0].body.summary, 'bash: Run tests');
    assert.equal(hub.requests[1].body.event, 'turn/end');
    assert.equal(hub.requests[2].body.event, 'session/disposed');
  });

  it('tracks DSH model/selection and request/header model + reasoningEffort and propagates them to turn events', async () => {
    const hub = await startMockHub();
    const handlers = new Map();
    const fakeCtx = {
      on(ev, fn) {
        handlers.set(ev, fn);
      },
    };

    dshPlugin.apply(fakeCtx, {
      hubUrl: hub.url,
      token: 'dsh-tok',
      hostAlias: 'Win-DSH',
      timeoutMs: 1000,
    });

    const onSessionEvent = handlers.get('session/event');
    const session = { header: { id: 'dsh-m1', origin: 'user', cwd: 'E:\\My_Code_Space\\dsh', title: 'Fix Bug' } };

    // 1. turn/start fires before request/header
    onSessionEvent(session, { type: 'turn/start', data: { turn: 1 } });
    // 2. request/header carries actual provider/model/reasoningEffort in header.config
    onSessionEvent(session, {
      type: 'request/header',
      data: {
        header: {
          config: {
            provider: 'magpie',
            model: 'stepfun-cn/step-5-preview',
            reasoningEffort: 'high',
            maxTokens: 65536,
          },
        },
      },
    });
    // Duplicate request/header with identical model/effort should be deduplicated
    onSessionEvent(session, {
      type: 'request/header',
      data: {
        header: {
          config: {
            provider: 'magpie',
            model: 'stepfun-cn/step-5-preview',
            reasoningEffort: 'high',
          },
        },
      },
    });
    // 3. turn/end inherits cached model + reasoningEffort
    onSessionEvent(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    // 4. model/selection switches to a different model with reasoningEffort "off" -> cleared to ""
    onSessionEvent(session, {
      type: 'model/selection',
      data: {
        provider: 'magpie',
        model: 'opencode-zen-free/mimo-v2.6-flash-free',
        reasoningEffort: 'off',
      },
    });

    for (let i = 0; i < 30 && hub.requests.length < 4; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
    }

    assert.equal(hub.requests.length, 4);
    assert.equal(hub.requests[0].body.event, 'turn/start');
    assert.equal(hub.requests[1].body.event, 'request/header');
    assert.equal(hub.requests[1].body.metadataOnly, true);
    assert.equal(hub.requests[1].body.model, 'stepfun-cn/step-5-preview');
    assert.equal(hub.requests[1].body.reasoningEffort, 'high');
    assert.equal(hub.requests[2].body.event, 'turn/end');
    assert.equal(hub.requests[2].body.model, 'stepfun-cn/step-5-preview');
    assert.equal(hub.requests[2].body.reasoningEffort, 'high');
    assert.equal(hub.requests[3].body.event, 'model/selection');
    assert.equal(hub.requests[3].body.metadataOnly, true);
    assert.equal(hub.requests[3].body.model, 'opencode-zen-free/mimo-v2.6-flash-free');
    assert.equal(hub.requests[3].body.reasoningEffort, '');
  });
});

describe('adapters: install-adapters.mjs lossless merge, backup, quoting, and uninstall', () => {
  it('merges Claude, Antigravity, and single-line Codex configs in --home tmpdir without touching herdr or SkyComputerUseClient', async () => {
    const fakeHome = makeTempDir('tellme-fake-home-');
    const claudeDir = path.join(fakeHome, '.claude');
    const geminiDir = path.join(fakeHome, '.gemini', 'config');
    const codexDir = path.join(fakeHome, '.codex');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    const claudeInitial = {
      env: { ANTHROPIC_MODEL: 'claude-sonnet-4-5' },
      modelPicker: { recent: ['sonnet'] },
      hooks: {
        SessionStart: [
          {
            matcher: '^(startup|resume|clear|compact|fork)$',
            hooks: [
              {
                type: 'command',
                command: "bash '/Users/minggle/.claude/hooks/herdr-agent-state.sh' session",
                timeout: 10,
              },
            ],
          },
        ],
      },
    };
    const claudePath = path.join(claudeDir, 'settings.json');
    fs.writeFileSync(claudePath, `${JSON.stringify(claudeInitial, null, 2)}\n`, 'utf8');

    const geminiInitial = {
      herdr: {
        PreInvocation: [
          {
            command: "bash '/Users/minggle/.gemini/config/hooks/herdr-agent-state.sh' session",
            timeout: 10,
            type: 'command',
          },
        ],
      },
    };
    const geminiPath = path.join(geminiDir, 'hooks.json');
    fs.writeFileSync(geminiPath, `${JSON.stringify(geminiInitial, null, 2)}\n`, 'utf8');

    const skyBin =
      '/Users/minggle/.codex/computer-use/Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient';
    const codexInitialToml = [
      `notify = ["${skyBin}", "turn-ended"]`,
      'model_provider = "magpie"',
      '',
      '[mcp_servers.demo]',
      'command = "node"',
      'notify = ["keep-section-notify"]',
      '',
    ].join('\n');
    const codexPath = path.join(codexDir, 'config.toml');
    fs.writeFileSync(codexPath, codexInitialToml, 'utf8');

    // Use a path with spaces to verify Windows/macOS quoting compatibility
    const spacedNodePath = 'C:\\Program Files\\nodejs\\node.exe';

    const installSummary = installAdapters({
      homeDir: fakeHome,
      nodePath: spacedNodePath,
    });
    assert.equal(installSummary.claude.action, 'updated');
    assert.equal(installSummary.antigravity.action, 'updated');
    assert.equal(installSummary.codex.action, 'updated');

    // Verify backups created strictly inside fakeHome/.tellme/backups
    const backupDir = path.join(fakeHome, '.tellme', 'backups');
    assert.ok(fs.existsSync(path.join(backupDir, 'initial', 'claude-settings.json')));
    assert.ok(fs.existsSync(path.join(backupDir, 'initial', 'gemini-hooks.json')));
    assert.ok(fs.existsSync(path.join(backupDir, 'initial', 'codex-config.toml')));

    // Verify Claude preserves herdr-agent-state.sh and env/modelPicker, and quotes spaced nodePath
    const claudeAfter = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
    assert.deepEqual(claudeAfter.env, claudeInitial.env);
    assert.deepEqual(claudeAfter.modelPicker, claudeInitial.modelPicker);
    assert.equal(claudeAfter.hooks.SessionStart.length, 2);
    assert.ok(claudeAfter.hooks.SessionStart[0].hooks[0].command.includes('herdr-agent-state.sh'));
    const tellmeCmd = claudeAfter.hooks.SessionStart[1].hooks[0].command;
    assert.ok(tellmeCmd.startsWith(`"${spacedNodePath}" "`));
    assert.ok(tellmeCmd.includes('claude-adapter.mjs"'));
    assert.equal(claudeAfter.hooks.Stop.length, 1);

    // Verify Antigravity preserves herdr intact and adds tellme
    const geminiAfter = JSON.parse(fs.readFileSync(geminiPath, 'utf8'));
    assert.deepEqual(geminiAfter.herdr, geminiInitial.herdr);
    assert.ok(geminiAfter.tellme.PreInvocation[0].command.startsWith(`"${spacedNodePath}" "`));
    assert.ok(geminiAfter.tellme.Stop[0].command.endsWith('Stop'));

    // Verify Codex saved upstream and preserved sections & section-level notify
    const upstreamJson = JSON.parse(
      fs.readFileSync(path.join(fakeHome, '.tellme', 'codex-notify-upstream.json'), 'utf8'),
    );
    assert.deepEqual(upstreamJson, [skyBin, 'turn-ended']);
    const codexAfter = fs.readFileSync(codexPath, 'utf8');
    assert.ok(codexAfter.includes('codex-notify-wrapper.mjs'));
    assert.ok(codexAfter.includes('[mcp_servers.demo]'));
    assert.ok(codexAfter.includes('notify = ["keep-section-notify"]'));

    // Idempotent second install does not duplicate hooks
    const secondInstall = installAdapters({ homeDir: fakeHome, nodePath: spacedNodePath });
    assert.equal(secondInstall.claude.action, 'unchanged');
    assert.equal(secondInstall.antigravity.action, 'unchanged');
    assert.equal(secondInstall.codex.action, 'unchanged');

    // Uninstall via CLI --home <tmpdir> --uninstall
    const uninstallCli = await runNodeScript(
      path.join(REPO_ROOT, 'adapters', 'install-adapters.mjs'),
      ['--home', fakeHome, '--uninstall'],
    );
    assert.equal(uninstallCli.code, 0);
    const uninstallSummary = JSON.parse(uninstallCli.stdout);
    assert.equal(uninstallSummary.claude.action, 'uninstalled');
    assert.equal(uninstallSummary.antigravity.action, 'uninstalled');
    assert.equal(uninstallSummary.codex.action, 'uninstalled');

    // Verify exact restoration
    const claudeRestored = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
    assert.deepEqual(claudeRestored, claudeInitial);

    const geminiRestored = JSON.parse(fs.readFileSync(geminiPath, 'utf8'));
    assert.deepEqual(geminiRestored, geminiInitial);

    const codexRestored = fs.readFileSync(codexPath, 'utf8');
    assert.equal(codexRestored, codexInitialToml);
  });

  it('parses and restores multiline TOML notify arrays with comments cleanly', () => {
    const fakeHome = makeTempDir('tellme-multiline-toml-');
    const codexDir = path.join(fakeHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });

    const multilineToml = [
      '# Top-level Codex config',
      'notify = [',
      '  "/Applications/SkyComputerUseClient", # upstream binary',
      '  "turn-ended",',
      ']',
      'model_reasoning_effort = "high"',
      '',
      '[hooks.state]',
      'enabled = true',
      '',
    ].join('\n');
    const codexPath = path.join(codexDir, 'config.toml');
    fs.writeFileSync(codexPath, multilineToml, 'utf8');

    const block = findTopLevelCodexNotify(multilineToml);
    assert.ok(block);
    assert.deepEqual(parseTomlStringArray(multilineToml.slice(block.arrayStart, block.arrayEnd)), [
      '/Applications/SkyComputerUseClient',
      'turn-ended',
    ]);

    const res = installAdapters({ homeDir: fakeHome });
    assert.equal(res.codex.action, 'updated');
    assert.deepEqual(res.codex.upstream, ['/Applications/SkyComputerUseClient', 'turn-ended']);

    const afterInstall = fs.readFileSync(codexPath, 'utf8');
    assert.ok(afterInstall.includes('codex-notify-wrapper.mjs'));
    assert.ok(afterInstall.includes('model_reasoning_effort = "high"'));
    assert.ok(afterInstall.includes('[hooks.state]'));

    const unRes = uninstallAdapters({ homeDir: fakeHome });
    assert.equal(unRes.codex.action, 'uninstalled');
    const afterUninstall = fs.readFileSync(codexPath, 'utf8');
    assert.ok(afterUninstall.includes('notify = ["/Applications/SkyComputerUseClient", "turn-ended"]'));
    assert.ok(afterUninstall.includes('model_reasoning_effort = "high"'));
    assert.ok(afterUninstall.includes('[hooks.state]'));
  });

  it('hasPendingBackgroundTask clears one-shot Timer tasks once their SYSTEM_MESSAGE fires', () => {
    const tmpDir = makeTempDir('tellme-timer-bg-');
    const transcriptPath = path.join(tmpDir, 'transcript.jsonl');

    const lines = [
      JSON.stringify({
        step_index: 124,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content:
          'Created At: 2026-12-09T10:03:59+08:00\nTool is running as a background task with task id: conv-timer/task-124\nTask Description: Timer: 1m 30s, Prompt: 检查打包状态',
      }),
      JSON.stringify({
        step_index: 125,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '已设置定时跟踪',
      }),
    ];
    fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');
    assert.equal(hasPendingBackgroundTask(transcriptPath), true);

    // Once the one-shot timer delivers its SYSTEM_MESSAGE, it is no longer pending
    lines.push(
      JSON.stringify({
        step_index: 126,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content:
          '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-09T02:05:30Z sender=conv-timer/task-124 priority=MESSAGE_PRIORITY_HIGH content=检查打包状态\n</SYSTEM_MESSAGE>',
      }),
      JSON.stringify({
        step_index: 127,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '三端打包已全部完成。',
      }),
    );
    fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');
    assert.equal(hasPendingBackgroundTask(transcriptPath), false);
  });

  it('hasPendingBackgroundTask handles "Task <id> cancelled.", non-cron sender callbacks, and ignores stale >2h tasks', () => {
    const tmpDir = makeTempDir('tellme-bg-variants-');
    const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    const threeHoursAgoIso = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();

    const lines = [
      // Stale historical task from 3 hours ago without any completion record -> ignored
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: threeHoursAgoIso,
        content:
          'Tool is running as a background task with task id: conv-old/task-10\nTask Description: old background cmd',
      }),
      // Recent background command cleared by SYSTEM_MESSAGE sender callback
      JSON.stringify({
        step_index: 20,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content:
          'Tool is running as a background task with task id: conv-old/task-20\nTask Description: gh run rerun',
      }),
      JSON.stringify({
        step_index: 21,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '[Message] timestamp=2026-12-09T03:00:00Z sender=conv-old/task-20 content=done',
      }),
      // Recent task cancelled with British double-l spelling and no "id" keyword
      JSON.stringify({
        step_index: 22,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content:
          'Tool is running as a background task with task id: conv-old/task-22\nTask Description: Timer: 8m, Prompt: check',
      }),
      JSON.stringify({
        step_index: 23,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: 'Task "conv-old/task-22" cancelled.',
      }),
    ];

    fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');
    assert.equal(hasPendingBackgroundTask(transcriptPath), false);
  });

  it('hasPendingBackgroundTask keeps background command pending after NotificationTimeoutSeconds "still running" SYSTEM_MESSAGE', () => {
    const tmpDir = makeTempDir('tellme-bg-still-running-');
    const transcriptPath = path.join(tmpDir, 'transcript.jsonl');

    const lines = [
      JSON.stringify({
        step_index: 98,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content:
          'Created At: 2026-12-14T09:07:09+08:00\nTool is running as a background task with task id: conv-bg/task-98\nTask Description: herdr --machine test-server agent wait complex-kimi --timeout 600000',
      }),
      JSON.stringify({
        step_index: 100,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content:
          '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-14T01:09:20Z sender=conv-bg/task-98 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 120s: herdr --machine test-server agent wait complex-kimi --timeout 600000\n</SYSTEM_MESSAGE>',
      }),
      JSON.stringify({
        step_index: 103,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '继续等待其完成。',
      }),
    ];
    fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');
    assert.equal(hasPendingBackgroundTask(transcriptPath), true);

    // A mixed batch with one still-running notice and one completed one-shot timer clears only the timer
    lines.push(
      JSON.stringify({
        step_index: 104,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content:
          'Tool is running as a background task with task id: conv-bg/task-99\nTask Description: Timer: 1m, Prompt: ping',
      }),
      JSON.stringify({
        step_index: 105,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content:
          '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-14T01:10:20Z sender=conv-bg/task-99 priority=MESSAGE_PRIORITY_HIGH content=ping\n[Message] timestamp=2026-12-14T01:10:21Z sender=conv-bg/task-98 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 240s: herdr\n</SYSTEM_MESSAGE>',
      }),
    );
    fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');
    assert.equal(hasPendingBackgroundTask(transcriptPath), true);

    // Once task-98 actually finishes, it is cleared
    lines.push(
      JSON.stringify({
        step_index: 106,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content:
          '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-14T01:17:12Z sender=conv-bg/task-98 priority=MESSAGE_PRIORITY_HIGH content=Task id "conv-bg/task-98" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>',
      }),
    );
    fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');
    assert.equal(hasPendingBackgroundTask(transcriptPath), false);
  });

  it('hasPendingBackgroundTask clears TimerCondition timers on matching sender and ignores expired one-shot timers', () => {
    const tmpDir = makeTempDir('tellme-timer-cond-');
    const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    const now = Date.now();
    const tenSecAgoIso = new Date(now - 10_000).toISOString();

    const condLines = [
      JSON.stringify({
        step_index: 261,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: tenSecAgoIso,
        content:
          'Tool is running as a background task with task id: conv-cond/task-261\nTask Description: git pull --ff-only',
      }),
      JSON.stringify({
        step_index: 262,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: tenSecAgoIso,
        tool_calls: [
          {
            name: 'schedule',
            args: {
              DurationSeconds: '120',
              Prompt: '"check git pull"',
              TimerCondition: '"conv-cond/task-261"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 263,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: tenSecAgoIso,
        content:
          'Tool is running as a background task with task id: conv-cond/task-263\nTask Description: Timer: 2m, Prompt: check git pull',
      }),
    ];
    fs.writeFileSync(transcriptPath, `${condLines.join('\n')}\n`, 'utf8');
    assert.equal(hasPendingBackgroundTask(transcriptPath), true);

    condLines.push(
      JSON.stringify({
        step_index: 265,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content:
          '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T11:25:44Z sender=conv-cond/task-261 priority=MESSAGE_PRIORITY_HIGH content=Task id "conv-cond/task-261" finished\n</SYSTEM_MESSAGE>',
      }),
      JSON.stringify({
        step_index: 266,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '升级完成。',
      }),
    );
    fs.writeFileSync(transcriptPath, `${condLines.join('\n')}\n`, 'utf8');
    assert.equal(hasPendingBackgroundTask(transcriptPath), false);

    const expiredIso = new Date(now - 5 * 60 * 1000).toISOString();
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 300,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: expiredIso,
        content:
          'Tool is running as a background task with task id: conv-exp/task-300\nTask Description: Timer: 2m, Prompt: check',
      }) + '\n',
      'utf8',
    );
    assert.equal(hasPendingBackgroundTask(transcriptPath), false);

    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          created_at: tenSecAgoIso,
          content:
            'Tool is running as a background task with task id: conv-rst/task-1\nTask Description: long build',
        }),
        JSON.stringify({
          step_index: 2,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content:
            '[Notice] All your subagents and background tasks have been stopped due to server restart.',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    assert.equal(hasPendingBackgroundTask(transcriptPath), false);
  });
});
