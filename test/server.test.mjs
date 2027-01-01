import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { encodeQrMatrix, generateQrSvg } from '../public/qrcode.js';
import { loadConfig } from '../src/config.mjs';
import { sendNativeNotification } from '../src/platform.mjs';
import { createTellMeServer } from '../src/server.mjs';

const cleanups = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tellme-server-test-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function connectSse(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE failed with HTTP ${res.statusCode}`));
        res.resume();
        return;
      }

      let buffer = '';
      const events = [];
      const waiters = [];

      const dispatch = () => {
        while (waiters.length > 0) {
          const w = waiters[0];
          const idx = events.findIndex(w.predicate);
          if (idx === -1) break;
          waiters.shift();
          const [matched] = events.splice(idx, 1);
          w.resolve(matched);
        }
      };

      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let sepIndex;
        while ((sepIndex = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, sepIndex);
          buffer = buffer.slice(sepIndex + 2);
          if (!frame.trim() || frame.startsWith(':')) continue;
          let eventName = 'message';
          const dataLines = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
          const rawData = dataLines.join('\n');
          let data = rawData;
          try {
            data = JSON.parse(rawData);
          } catch {
            // keep string
          }
          events.push({ event: eventName, data });
          dispatch();
        }
      });

      resolve({
        res,
        req,
        waitForEvent(eventName, timeoutMs = 3000) {
          const existingIdx = events.findIndex((e) => e.event === eventName);
          if (existingIdx !== -1) {
            const [matched] = events.splice(existingIdx, 1);
            return Promise.resolve(matched);
          }
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => {
              const i = waiters.findIndex((w) => w.resolve === wrappedResolve);
              if (i !== -1) waiters.splice(i, 1);
              rejWait(new Error(`Timed out waiting for SSE event "${eventName}"`));
            }, timeoutMs);
            const wrappedResolve = (val) => {
              clearTimeout(timer);
              resWait(val);
            };
            waiters.push({
              predicate: (e) => e.event === eventName,
              resolve: wrappedResolve,
            });
          });
        },
        close() {
          req.destroy();
          res.destroy();
        },
      });
    });

    req.on('error', reject);
  });
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn();
  }
});

describe('server: HTTP API, Auth, SSE, and offline QR integration', () => {
  it('serves /api/health, /api/info, sessions CRUD, focus (local & remote), mute, and SSE stream', async () => {
    const dataDir = makeTempDir();
    const focusCalls = [];

    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      hostAlias: 'Mac-Mini',
      os: 'darwin',
      token: 'secret-token-123',
      startWatchers: false,
      nativeNotifications: false,
      getNetworkInfo: async (port) => ({
        lanIps: ['192.168.1.50'],
        tailscaleIps: ['100.114.173.27'],
        primaryLanIp: '192.168.1.50',
        primaryTailscaleIp: '100.114.173.27',
        magicDns: 'mac-mini.tail.ts.net',
        urls: {
          local: `http://127.0.0.1:${port}`,
          lan: `http://192.168.1.50:${port}`,
          tailscale: `http://100.114.173.27:${port}`,
          magicDns: `http://mac-mini.tail.ts.net:${port}`,
        },
      }),
      focusToolWindow: async (target, ctx) => {
        focusCalls.push(target);
        if (target.host !== ctx.config.hostAlias) {
          return { focused: false, reason: 'remote_host', method: 'none' };
        }
        return { focused: true, method: 'open:Terminal' };
      },
    });

    const { port, url } = await hub.start();
    cleanups.push(() => hub.stop());

    // 1. /api/health
    const healthRes = await fetch(`${url}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.host, 'Mac-Mini');
    assert.equal(health.os, 'darwin');

    // 2. /api/info (LAN + Tailscale + token + qrUrls)
    const infoRes = await fetch(`${url}/api/info`);
    assert.equal(infoRes.status, 200);
    const info = await infoRes.json();
    assert.equal(info.port, port);
    assert.equal(info.authRequired, true);
    assert.equal(info.hasToken, true);
    assert.equal(info.token, undefined);
    assert.equal(info.qrUrls.lan, `http://192.168.1.50:${port}/?token=secret-token-123`);
    assert.equal(info.qrUrls.tailscale, `http://100.114.173.27:${port}/?token=secret-token-123`);
    assert.equal(info.qrUrls.magicDns, `http://mac-mini.tail.ts.net:${port}/?token=secret-token-123`);

    // Verify offline QR generation for LAN & Tailscale URLs
    const lanSvg = generateQrSvg(info.qrUrls.lan);
    const tsSvg = generateQrSvg(info.qrUrls.tailscale);
    assert.ok(lanSvg.startsWith('<svg ') && lanSvg.includes('</svg>'));
    assert.ok(tsSvg.includes('<path d="M'));
    const matrix = encodeQrMatrix(info.qrUrls.tailscale);
    assert.ok(matrix.size >= 21 && matrix.modules.length === matrix.size);

    // 3. Connect SSE clients (web + menubar)
    const webSse = await connectSse(`${url}/api/stream?client=web`);
    cleanups.push(() => webSse.close());
    const snapFrame = await webSse.waitForEvent('snapshot');
    assert.equal(snapFrame.data.sessions.length, 0);
    assert.equal(snapFrame.data.muted, false);

    const menubarSse = await connectSse(`${url}/api/stream?client=menubar`);
    cleanups.push(() => menubarSse.close());
    await menubarSse.waitForEvent('snapshot');
    assert.ok(hub.getActiveClients().includes('menubar'));
    assert.ok(hub.getActiveClients().includes('web'));

    // Verify anti-double-notification suppression when menubar is connected on darwin
    const supResult = await sendNativeNotification(
      { title: 'Test', body: 'Done' },
      {
        platform: 'darwin',
        activeClients: hub.getActiveClients(),
        config: { nativeNotifications: true },
        forceInTest: true,
        execFileAsync: async () => {
          throw new Error('Should not invoke osascript when menubar is active');
        },
      },
    );
    assert.equal(supResult.sent, false);
    assert.equal(supResult.reason, 'suppressed_by_menubar');

    // 4. POST /api/events single & batch
    const singleRes = await fetch(`${url}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tool: 'claude',
        sessionId: 'mac-c1',
        event: 'PermissionRequest',
        tool_name: 'Bash',
        cwd: '/repo/tellme',
      }),
    });
    assert.equal(singleRes.status, 200);
    const singleBody = await singleRes.json();
    assert.equal(singleBody.accepted, 1);
    const macSessionId = singleBody.sessions[0].id;

    const upsert1 = await webSse.waitForEvent('session_upsert');
    assert.equal(upsert1.data.session.id, macSessionId);
    assert.equal(upsert1.data.session.status, 'waiting_input');

    const batchRes = await fetch(`${url}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [
          {
            tool: 'codex',
            host: 'Windows-PC',
            hostOs: 'win32',
            sessionId: 'win-x1',
            event: 'turn-ended',
            title: 'Win Codex',
          },
          {
            tool: 'dsh',
            host: 'Mac-Mini',
            hostOs: 'darwin',
            sessionId: 'mac-d1',
            event: 'turn/end',
            data: { reason: { kind: 'error' } },
          },
        ],
      }),
    });
    assert.equal(batchRes.status, 200);
    const batchBody = await batchRes.json();
    assert.equal(batchBody.accepted, 2);
    const winSessionId = batchBody.sessions[0].id;
    const dshSessionId = batchBody.sessions[1].id;

    await webSse.waitForEvent('session_upsert');
    await webSse.waitForEvent('session_upsert');

    // 5. GET /api/sessions with filters & views
    const sessAllRes = await fetch(`${url}/api/sessions?view=flat`);
    const sessAll = await sessAllRes.json();
    assert.equal(sessAll.sessions.length, 3);
    assert.equal(sessAll.sessions[0].id, macSessionId); // P1 waiting_input first
    assert.equal(sessAll.groups.length, 3);

    const sessWinRes = await fetch(`${url}/api/sessions?host=Windows-PC`);
    const sessWin = await sessWinRes.json();
    assert.equal(sessWin.sessions.length, 1);
    assert.equal(sessWin.sessions[0].id, winSessionId);

    // 6. POST /api/sessions/:id/focus (local vs remote_host)
    const focusLocalRes = await fetch(`${url}/api/sessions/${macSessionId}/focus`, {
      method: 'POST',
    });
    const focusLocal = await focusLocalRes.json();
    assert.equal(focusLocal.focused, true);
    assert.equal(focusLocal.method, 'open:Terminal');
    assert.equal(focusLocal.session.unread, false);
    assert.equal(focusCalls.length, 1);

    const stateFocus1 = await webSse.waitForEvent('state_change');
    assert.equal(stateFocus1.data.reason, 'focus');

    const focusRemoteRes = await fetch(`${url}/api/sessions/${winSessionId}/focus`, {
      method: 'POST',
    });
    const focusRemote = await focusRemoteRes.json();
    assert.equal(focusRemote.focused, false);
    assert.equal(focusRemote.reason, 'remote_host');
    assert.equal(focusRemote.session.unread, false);
    await webSse.waitForEvent('state_change');

    // 7. POST /api/sessions/:id/read, /api/tools/:tool/read-all, /api/sessions/read-all
    const readRes = await fetch(`${url}/api/sessions/${dshSessionId}/read`, { method: 'POST' });
    assert.equal(readRes.status, 200);
    assert.equal((await readRes.json()).session.unread, false);
    await webSse.waitForEvent('state_change');

    const readMissing = await fetch(`${url}/api/sessions/non-existent/read`, { method: 'POST' });
    assert.equal(readMissing.status, 404);

    // Re-trigger unread on claude and codex to test tool read-all and global read-all
    await fetch(`${url}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [
          { tool: 'claude', sessionId: 'mac-c1', event: 'Stop' },
          { tool: 'codex', host: 'Windows-PC', sessionId: 'win-x1', event: 'turn-ended' },
        ],
      }),
    });
    await webSse.waitForEvent('session_upsert');
    await webSse.waitForEvent('session_upsert');

    const toolReadRes = await fetch(`${url}/api/tools/claude/read-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const toolRead = await toolReadRes.json();
    assert.equal(toolRead.tool, 'claude');
    assert.equal(toolRead.updated, 1);
    await webSse.waitForEvent('state_change');

    const readAllRes = await fetch(`${url}/api/sessions/read-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: 'Windows-PC' }),
    });
    const readAll = await readAllRes.json();
    assert.equal(readAll.updated, 1);
    await webSse.waitForEvent('state_change');

    // 8. POST /api/mute
    const muteRes = await fetch(`${url}/api/mute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal((await muteRes.json()).muted, true);
    const muteEvent = await webSse.waitForEvent('mute_change');
    assert.equal(muteEvent.data.muted, true);

    const unmuteRes = await fetch(`${url}/api/mute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ muted: false }),
    });
    assert.equal((await unmuteRes.json()).muted, false);
    const unmuteEvent = await webSse.waitForEvent('mute_change');
    assert.equal(unmuteEvent.data.muted, false);
  });

  it('enforces TELLME_TOKEN auth, rejects spoofed X-Forwarded-For, and exempts health & static assets', async () => {
    const dataDir = makeTempDir();
    const token = 'super-secret-tellme-token';

    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      token,
      allowLoopbackWithoutToken: true,
      startWatchers: false,
      nativeNotifications: false,
    });

    const { url } = await hub.start();
    cleanups.push(() => hub.stop());

    // Spoofed X-Forwarded-For bypasses loopback exemption -> 401 without token
    const spoofedNoToken = await fetch(`${url}/api/sessions`, {
      headers: { 'X-Forwarded-For': '203.0.113.99' },
    });
    assert.equal(spoofedNoToken.status, 401);
    assert.deepEqual(await spoofedNoToken.json(), { ok: false, error: 'unauthorized' });

    // Spoofed X-Forwarded-For with wrong token -> 401
    const spoofedBadToken = await fetch(`${url}/api/sessions`, {
      headers: {
        'X-Forwarded-For': '203.0.113.99',
        Authorization: 'Bearer wrong-token',
      },
    });
    assert.equal(spoofedBadToken.status, 401);

    // Bearer header succeeds
    const withBearer = await fetch(`${url}/api/sessions`, {
      headers: {
        'X-Forwarded-For': '100.64.0.5',
        Authorization: `Bearer ${token}`,
      },
    });
    assert.equal(withBearer.status, 200);

    // X-TellMe-Token header succeeds
    const withCustomHeader = await fetch(`${url}/api/sessions`, {
      headers: {
        'X-Forwarded-For': '100.64.0.5',
        'X-TellMe-Token': token,
      },
    });
    assert.equal(withCustomHeader.status, 200);

    // ?token= query param succeeds (HTTP & SSE)
    const withQuery = await fetch(`${url}/api/info?token=${encodeURIComponent(token)}`, {
      headers: { 'X-Forwarded-For': '100.64.0.5' },
    });
    assert.equal(withQuery.status, 200);

    const sseWithQuery = await connectSse(`${url}/api/stream?token=${encodeURIComponent(token)}`, {
      'X-Forwarded-For': '100.64.0.5',
    });
    cleanups.push(() => sseWithQuery.close());
    await sseWithQuery.waitForEvent('snapshot');

    // Public endpoints exempt from auth even with X-Forwarded-For
    const healthPublic = await fetch(`${url}/api/health`, {
      headers: { 'X-Forwarded-For': '203.0.113.99' },
    });
    assert.equal(healthPublic.status, 200);

    for (const assetPath of ['/', '/index.html', '/qrcode.js', '/styles.css', '/app.js', '/manifest.json']) {
      const assetRes = await fetch(`${url}${assetPath}`, {
        headers: { 'X-Forwarded-For': '203.0.113.99' },
      });
      assert.equal(assetRes.status, 200, `${assetPath} should be publicly accessible`);
    }

    // Direct loopback without proxy headers is exempted when allowLoopbackWithoutToken is true
    const directLoopback = await fetch(`${url}/api/sessions`);
    assert.equal(directLoopback.status, 200);
  });

  it('requires token even on loopback when allowLoopbackWithoutToken is false', async () => {
    const dataDir = makeTempDir();
    const token = 'strict-loopback-token';
    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      token,
      allowLoopbackWithoutToken: false,
      startWatchers: false,
      nativeNotifications: false,
    });
    const { url } = await hub.start();
    cleanups.push(() => hub.stop());

    const noToken = await fetch(`${url}/api/sessions`);
    assert.equal(noToken.status, 401);

    const withToken = await fetch(`${url}/api/sessions`, {
      headers: { 'X-TellMe-Token': token },
    });
    assert.equal(withToken.status, 200);
  });

  it('returns 400 invalid_uri instead of 500 on malformed percent-encoded route params', async () => {
    const dataDir = makeTempDir();
    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      startWatchers: false,
      nativeNotifications: false,
    });
    const { url } = await hub.start();
    cleanups.push(() => hub.stop());

    for (const badPath of [
      '/api/sessions/%ZZ/read',
      '/api/sessions/%ZZ/focus',
      '/api/tools/%ZZ/read-all',
    ]) {
      const res = await fetch(`${url}${badPath}`, { method: 'POST' });
      assert.equal(res.status, 400, `${badPath} should return HTTP 400`);
      assert.deepEqual(await res.json(), { ok: false, error: 'invalid_uri' });
    }
  });

  it('immediately reconciles manually canceled Antigravity sessions to idle and forwards to upstream', async () => {
    const dataDir = makeTempDir();
    const transcriptDir = path.join(dataDir, 'brain', '11111111-2222-3333-4444-555555555555', '.system_generated', 'logs');
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');

    const forwarded = [];
    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      hostAlias: 'Mac-Mini',
      dataDir,
      startWatchers: false,
      startUpstreamPull: false,
      nativeNotifications: false,
      config: {
        upstream: {
          enabled: true,
          url: 'https://cloud.example.com',
          token: 'cloud-tok',
          pullEnabled: false,
        },
      },
      upstreamFetchImpl: async (url, init) => {
        forwarded.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const { url } = await hub.start();
    cleanups.push(() => hub.stop());

    const now = Date.now();
    // Write a transcript with a previous background task AND a final CANCELED step
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ step_index: 1, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: conv/task-1' }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'CANCELED', content: 'Step was canceled' }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Ingest a running PreInvocation event from 5 seconds ago
    const resIngest = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: '11111111-2222-3333-4444-555555555555',
      event: 'PreInvocation',
      status: 'running',
      title: '【tellme】Manual Stop Test',
      summary: 'running command',
      transcriptPath,
      timestamp: now - 5000,
    });
    assert.equal(resIngest.session.status, 'running');

    // Run reconciler immediately (well before the 90s stale timeout)
    hub.reconcileStaleRunningSessions();

    const updated = hub.store.getSession(resIngest.session.id);
    assert.equal(updated.status, 'idle');
    assert.equal(updated.lastEventType, 'session_canceled');
    assert.equal(updated.unread, false);

    // Wait briefly for FIFO upstream forwarder to deliver
    for (let i = 0; i < 20 && forwarded.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(forwarded.length >= 1, 'Canceled reconcile must be forwarded to upstream cloud hub');
    assert.equal(forwarded[forwarded.length - 1].body.status, 'idle');
    assert.equal(forwarded[forwarded.length - 1].body.event, 'session_canceled');
  });

  it('does not misclassify a canceled PLANNER_RESPONSE tool call as waiting_input', async () => {
    const dataDir = makeTempDir();
    const transcriptPath = path.join(dataDir, 'transcript.jsonl');
    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      hostAlias: 'Mac-Mini',
      dataDir,
      startWatchers: false,
      nativeNotifications: false,
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const now = Date.now();
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'CANCELED',
        tool_calls: [{ name: 'run_command', args: { toolSummary: 'Deploy server' } }],
      })}\n`,
      'utf8',
    );
    // Backdate mtime by 20s to ensure canceled tool calls are always reconciled as canceled
    const pastSec = (now - 20_000) / 1000;
    fs.utimesSync(transcriptPath, pastSec, pastSec);

    const resIngest = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: 'conv-cancel-toolcall',
      event: 'PreInvocation',
      status: 'running',
      title: '【tellme】Canceled Tool Call',
      transcriptPath,
      timestamp: now - 25_000,
    });

    hub.reconcileStaleRunningSessions();
    const updated = hub.store.getSession(resIngest.session.id);
    assert.equal(updated.status, 'idle');
    assert.equal(updated.lastEventType, 'session_canceled');
  });

  it('reconciles completed PLANNER_RESPONSE sessions even if earlier PLANNER_RESPONSE mentioned background task text', async () => {
    const dataDir = makeTempDir();
    const transcriptPath = path.join(dataDir, 'transcript.jsonl');
    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      hostAlias: 'Mac-Mini',
      dataDir,
      startWatchers: false,
      nativeNotifications: false,
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const now = Date.now();
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: "Test snippet: 'Tool is running as a background task with task id: conv/task-1'",
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'GitHub 打包已经全部完成。',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    // Backdate mtime by 20s (well below 90s generic stale threshold, above 15s completed-response reconcile threshold)
    const pastSec = (now - 20_000) / 1000;
    fs.utimesSync(transcriptPath, pastSec, pastSec);

    const resIngest = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: 'conv-completed-missed-stop',
      event: 'PreInvocation',
      status: 'running',
      title: '【tellme】Completed But Missed Stop',
      transcriptPath,
      timestamp: now - 25_000,
    });
    assert.equal(resIngest.session.status, 'running');

    hub.reconcileStaleRunningSessions();
    const updated = hub.store.getSession(resIngest.session.id);
    assert.equal(updated.status, 'idle');
    assert.equal(updated.lastEventType, 'stale_reconcile');
  });

  it('auto-marks unread completed Antigravity sessions as read when annotation last_user_view_time is newer than completedAt', async () => {
    const dataDir = makeTempDir();
    const convId = '22222222-3333-4444-5555-666666666666';
    const transcriptDir = path.join(dataDir, 'brain', convId, '.system_generated', 'logs');
    const annotationsDir = path.join(dataDir, 'annotations');
    fs.mkdirSync(transcriptDir, { recursive: true });
    fs.mkdirSync(annotationsDir, { recursive: true });
    const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');
    const annotationPath = path.join(annotationsDir, `${convId}.pbtxt`);
    fs.writeFileSync(transcriptPath, '{}\n', 'utf8');

    const forwarded = [];
    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      hostAlias: 'Mac-Mini',
      dataDir,
      startWatchers: false,
      startUpstreamPull: false,
      nativeNotifications: false,
      config: {
        upstream: {
          enabled: true,
          url: 'https://cloud.example.com',
          token: 'cloud-tok',
          pullEnabled: false,
        },
      },
      upstreamFetchImpl: async (url, init) => {
        forwarded.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const completedAt = 1796699000000;
    const resIngest = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: convId,
      event: 'Stop',
      status: 'completed',
      title: '【tellme】Auto Read Test',
      transcriptPath,
      timestamp: completedAt,
    });
    assert.equal(resIngest.session.status, 'completed');
    assert.equal(resIngest.session.unread, true);

    // 1) Viewed BEFORE completion -> must stay unread
    fs.writeFileSync(
      annotationPath,
      `title:"Auto Read Test"  last_user_view_time:{seconds:${Math.floor((completedAt - 5000) / 1000)}  nanos:0}\n`,
      'utf8',
    );
    hub.reconcileStaleRunningSessions();
    assert.equal(hub.store.getSession(resIngest.session.id).unread, true);

    // 2) Viewed AFTER completion -> must auto-mark read and forward to upstream
    fs.writeFileSync(
      annotationPath,
      `title:"Auto Read Test"  last_user_view_time:{seconds:${Math.floor((completedAt + 3000) / 1000)}  nanos:500000000}\n`,
      'utf8',
    );
    hub.reconcileStaleRunningSessions();
    const after = hub.store.getSession(resIngest.session.id);
    assert.equal(after.status, 'completed');
    assert.equal(after.unread, false);

    for (let i = 0; i < 20 && !forwarded.some((f) => f.url.endsWith('/read')); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(
      forwarded.some((f) => f.url.endsWith('/read')),
      'Auto-read update must be forwarded to upstream cloud hub',
    );
  });

  it('does not misclassify slow ordinary tool calls (run_command, read_file, call_mcp_tool) as waiting_input', async () => {
    const dataDir = makeTempDir();
    const transcriptPath = path.join(dataDir, 'transcript.jsonl');
    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      hostAlias: 'Mac-Mini',
      dataDir,
      startWatchers: false,
      nativeNotifications: false,
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const now = Date.now();
    // 1) Single slow run_command (e.g. git push / pytest taking 25s) stays running, never waiting_input
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { toolSummary: '"Commit and push Celery queue fix"' } }],
      })}\n`,
      'utf8',
    );
    const past25s = (now - 25_000) / 1000;
    fs.utimesSync(transcriptPath, past25s, past25s);

    const runRes = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: 'conv-slow-run-command',
      event: 'PreInvocation',
      status: 'running',
      title: '【tellme】Slow Command',
      transcriptPath,
      timestamp: now - 26_000,
    });
    hub.reconcileStaleRunningSessions();
    assert.equal(hub.store.getSession(runRes.session.id).status, 'running');

    // 2) Parallel update_focus + call_mcp_tool after sibling update_focus finishes stays running
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'update_focus', args: { focus: '"Calling MCP"' } },
            {
              name: 'call_mcp_tool',
              args: { ServerName: '"memory"', ToolName: '"create_entities"' },
            },
          ],
        }),
        JSON.stringify({
          step_index: 3,
          type: 'GENERIC',
          status: 'DONE',
          content: 'OK',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    fs.utimesSync(transcriptPath, past25s, past25s);
    const mcpRes = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: 'conv-slow-mcp',
      event: 'PreInvocation',
      status: 'running',
      title: '【tellme】Slow MCP',
      transcriptPath,
      timestamp: now - 26_000,
    });
    hub.reconcileStaleRunningSessions();
    assert.equal(hub.store.getSession(mcpRes.session.id).status, 'running');

    // 3) Parallel read_file calls quiet past 90s reconcile to idle, never waiting_input
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 14,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'read_file', args: { Path: '"/path/to/hooks.md"' } },
            { name: 'read_file', args: { Path: '"/Users/minggle/.gemini/config/hooks.json"' } },
          ],
        }),
        JSON.stringify({
          step_index: 15,
          type: 'GENERIC',
          status: 'DONE',
          content: 'Showing lines 1-442 of 442\n# Lifecycle Hooks',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const past120s = (now - 120_000) / 1000;
    fs.utimesSync(transcriptPath, past120s, past120s);
    const readRes = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: 'conv-parallel-read-idle',
      event: 'PreInvocation',
      status: 'running',
      title: '【tellme】Parallel Read',
      transcriptPath,
      timestamp: now - 125_000,
    });
    hub.reconcileStaleRunningSessions();
    const readUpdated = hub.store.getSession(readRes.session.id);
    assert.equal(readUpdated.status, 'idle');
    assert.equal(readUpdated.lastEventType, 'stale_reconcile');
  });

  it('detects ask_custom_permission after sibling update_focus finishes and ignores when all tools finish', async () => {
    const dataDir = makeTempDir();
    const transcriptPath = path.join(dataDir, 'transcript.jsonl');
    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      hostAlias: 'Mac-Mini',
      dataDir,
      startWatchers: false,
      nativeNotifications: false,
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const now = Date.now();
    const plannerLine = JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [
        { name: 'update_focus', args: { focus: '"Requesting permission"' } },
        {
          name: 'ask_custom_permission',
          args: { Grant: '"write:/tmp/example.txt"' },
        },
      ],
    });
    const focusResultLine = JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      content: 'OK',
    });

    // 1) Only update_focus finished, ask_custom_permission is still pending -> waiting_input
    fs.writeFileSync(transcriptPath, `${plannerLine}\n${focusResultLine}\n`, 'utf8');
    const pastSec = (now - 5_000) / 1000;
    fs.utimesSync(transcriptPath, pastSec, pastSec);

    const resIngest = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: 'conv-parallel-custom-permission',
      event: 'PreInvocation',
      status: 'running',
      title: '【tellme】Custom Permission',
      transcriptPath,
      timestamp: now - 6_000,
    });

    hub.reconcileStaleRunningSessions();
    const waiting = hub.store.getSession(resIngest.session.id);
    assert.equal(waiting.status, 'waiting_input');
    assert.equal(waiting.lastEventType, 'antigravity_approval_detected');
    assert.equal(waiting.summary, '等待确认：write:/tmp/example.txt');

    // 2) Once all tool calls have matching GENERIC results, do not misclassify as waiting_input
    const permResultLine = JSON.stringify({
      step_index: 3,
      type: 'GENERIC',
      status: 'DONE',
      content: 'GRANTED',
    });
    fs.writeFileSync(
      transcriptPath,
      `${plannerLine}\n${focusResultLine}\n${permResultLine}\n`,
      'utf8',
    );
    fs.utimesSync(transcriptPath, pastSec, pastSec);

    hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: 'conv-parallel-custom-permission',
      event: 'PreInvocation',
      status: 'running',
      title: '【tellme】Custom Permission',
      transcriptPath,
      timestamp: Date.now() + 1000,
    });

    hub.reconcileStaleRunningSessions();
    const stillRunning = hub.store.getSession(resIngest.session.id);
    assert.equal(stillRunning.status, 'running');
  });

  it('detects ask_question promptly after 3s quiet time without waiting 15s', async () => {
    const dataDir = makeTempDir();
    const transcriptPath = path.join(dataDir, 'transcript.jsonl');
    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      hostAlias: 'Mac-Mini',
      dataDir,
      startWatchers: false,
      nativeNotifications: false,
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const now = Date.now();
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          {
            name: 'ask_question',
            args: {
              questions: JSON.stringify([{ question: '选择部署环境？', options: ['Staging', 'Prod'] }]),
            },
          },
        ],
      })}\n`,
      'utf8',
    );
    const pastSec = (now - 5_000) / 1000;
    fs.utimesSync(transcriptPath, pastSec, pastSec);

    const resIngest = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: 'conv-ask-question-fast',
      event: 'PreInvocation',
      status: 'running',
      title: '【tellme】Ask Question',
      transcriptPath,
      timestamp: now - 6_000,
    });

    hub.reconcileStaleRunningSessions();
    const updated = hub.store.getSession(resIngest.session.id);
    assert.equal(updated.status, 'waiting_input');
    assert.equal(updated.summary, '等待确认：选择部署环境？');
  });

  it('reconciles orphaned remote host running sessions after remoteStaleRunningMs without forwarding upstream', async () => {
    const dataDir = makeTempDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const forwarded = [];
    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      hostAlias: 'Mac-Mini',
      dataDir,
      startWatchers: false,
      startUpstreamPull: false,
      nativeNotifications: false,
      remoteStaleRunningMs: 30 * 60 * 1000,
      config: {
        upstream: {
          enabled: true,
          url: 'https://cloud.example.com',
          token: 'cloud-tok',
          pullEnabled: false,
        },
      },
      upstreamFetchImpl: async (url, init) => {
        forwarded.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const now = Date.now();
    const staleTs = now - 2 * 60 * 60 * 1000; // 2 hours ago (powered-off PC)
    const freshTs = now - 5 * 60 * 1000; // 5 minutes ago (still alive)

    const winRes = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Minggle-Work',
      hostOs: 'win32',
      sessionId: 'win-dead-conv',
      event: 'PreInvocation',
      status: 'running',
      title: '【SecDevOps】Table Sorting',
      timestamp: staleTs,
    });
    const linuxRes = hub.store.ingestEvent({
      tool: 'kimi_code',
      host: 'test-server',
      hostOs: 'linux',
      sessionId: 'herdr:m-test:wJ:p1',
      event: 'herdr_working',
      status: 'running',
      title: '【sec_dev_ops】complex-kimi',
      timestamp: staleTs,
    });
    const aliveRes = hub.store.ingestEvent({
      tool: 'claude',
      host: 'Build-Box',
      hostOs: 'linux',
      sessionId: 'alive-remote-session',
      event: 'PreToolUse',
      status: 'running',
      title: 'Active Build',
      timestamp: freshTs,
    });

    hub.reconcileStaleRunningSessions();

    const winAfter = hub.store.getSession(winRes.session.id);
    const linuxAfter = hub.store.getSession(linuxRes.session.id);
    const aliveAfter = hub.store.getSession(aliveRes.session.id);

    assert.equal(winAfter.status, 'idle');
    assert.equal(winAfter.lastEventType, 'stale_reconcile');
    assert.equal(winAfter.updatedAt, staleTs + 1);

    assert.equal(linuxAfter.status, 'idle');
    assert.equal(linuxAfter.lastEventType, 'stale_reconcile');
    assert.equal(linuxAfter.updatedAt, staleTs + 1);

    // Recent remote session must remain running
    assert.equal(aliveAfter.status, 'running');

    // Remote-host stale_reconcile must NOT be forwarded upstream
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(forwarded.length, 0);

    // An older snapshot (staleTs) must NOT resurrect the reconciled session
    const oldReplay = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Minggle-Work',
      hostOs: 'win32',
      sessionId: 'win-dead-conv',
      event: 'PreInvocation',
      status: 'running',
      timestamp: staleTs,
    });
    assert.equal(oldReplay.staleIgnored, true);
    assert.equal(hub.store.getSession(winRes.session.id).status, 'idle');

    // A genuinely fresher event (> staleTs + 1) must still restore running
    const freshUpdate = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Minggle-Work',
      hostOs: 'win32',
      sessionId: 'win-dead-conv',
      event: 'PreInvocation',
      status: 'running',
      timestamp: freshTs,
    });
    assert.equal(freshUpdate.staleIgnored, undefined);
    assert.equal(hub.store.getSession(winRes.session.id).status, 'running');
  });

  it('reconciles fired one-shot Timer sessions and prevents running_heartbeat from blocking 30m stale fallback', async () => {
    const dataDir = makeTempDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      hostAlias: 'Mac-Mini',
      dataDir,
      startWatchers: false,
      startUpstreamPull: false,
      nativeNotifications: false,
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const now = Date.now();

    // Case 1: One-shot Timer already fired and planner finished -> reconciled within 15s (not held for 30m)
    const timerTranscript = path.join(dataDir, 'timer-done-transcript.jsonl');
    fs.writeFileSync(
      timerTranscript,
      [
        JSON.stringify({
          type: 'GENERIC',
          status: 'RUNNING',
          content:
            'Tool is running as a background task with task id: conv-timer-1/task-124\nTask Description: Timer: 1m 30s, Prompt: check',
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: '[Message] timestamp=2026-12-09T02:05:30Z sender=conv-timer-1/task-124 content=check',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '全部完成',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const twentySecAgo = new Date(now - 20_000);
    fs.utimesSync(timerTranscript, twentySecAgo, twentySecAgo);

    const timerRes = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: 'conv-timer-1',
      event: 'PreInvocation',
      status: 'running',
      title: 'Timer Session',
      transcriptPath: timerTranscript,
      timestamp: now - 20_000,
    });

    // Case 2: Unfinished background task whose transcript has been quiet > 30m, even after a recent running_heartbeat
    const bgTranscript = path.join(dataDir, 'stuck-bg-transcript.jsonl');
    fs.writeFileSync(
      bgTranscript,
      JSON.stringify({
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Tool is running as a background task with task id: conv-bg-1/task-9\nTask Description: Long cmd',
      }) + '\n',
      'utf8',
    );
    const fortyMinAgo = new Date(now - 40 * 60 * 1000);
    fs.utimesSync(bgTranscript, fortyMinAgo, fortyMinAgo);

    const bgStart = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: 'conv-bg-1',
      event: 'PreInvocation',
      status: 'running',
      title: 'Stuck BG Session',
      transcriptPath: bgTranscript,
      timestamp: now - 40 * 60 * 1000,
    });
    // Simulate a running_heartbeat emitted 2 minutes ago (which refreshes updatedAt)
    hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: 'conv-bg-1',
      event: 'running_heartbeat',
      status: 'running',
      title: 'Stuck BG Session',
      transcriptPath: bgTranscript,
      timestamp: now - 2 * 60 * 1000,
    });

    hub.reconcileStaleRunningSessions();

    assert.equal(hub.store.getSession(timerRes.session.id).status, 'idle');
    assert.equal(hub.store.getSession(bgStart.session.id).status, 'idle');
  });

  it('keeps long-running Swarm coordinator running via swarm/members.json even after >128KB transcript and >30m quiet, and recovers from stale_reconcile', async () => {
    const dataDir = makeTempDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      hostAlias: 'Mac-Mini',
      dataDir,
      startWatchers: false,
      startUpstreamPull: false,
      nativeNotifications: false,
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const brainRoot = path.join(dataDir, 'brain');
    const coordId = '82b07deb-9934-4c28-abdd-395c3d2142a1';
    const workerId = 'b45e4dd9-9fc0-4229-986a-4f5dd74b0e37';
    const coordLogDir = path.join(brainRoot, coordId, '.system_generated', 'logs');
    const swarmDir = path.join(brainRoot, coordId, '.system_generated', 'swarm');
    const workerLogDir = path.join(brainRoot, workerId, '.system_generated', 'logs');
    fs.mkdirSync(coordLogDir, { recursive: true });
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.mkdirSync(workerLogDir, { recursive: true });

    const coordLog = path.join(coordLogDir, 'transcript.jsonl');
    const workerLog = path.join(workerLogDir, 'transcript.jsonl');
    const membersPath = path.join(swarmDir, 'members.json');

    // Coordinator transcript > 128KB with no "status":"added" in the tail 128KB
    const filler = JSON.stringify({
      type: 'GENERIC',
      status: 'DONE',
      content: 'board message payload '.repeat(200),
    });
    const coordLines = [];
    for (let i = 0; i < 40; i += 1) coordLines.push(filler);
    coordLines.push(
      JSON.stringify({
        type: 'GENERIC',
        status: 'DONE',
        content: 'Waiting for a message that calls on you by name, or on @all posted after #57.',
      }),
    );
    fs.writeFileSync(coordLog, coordLines.join('\n') + '\n', 'utf8');

    const now = Date.now();
    // Coordinator has been quiet for 35 minutes (> 30m)
    const thirtyFiveMinAgo = new Date(now - 35 * 60 * 1000);
    fs.utimesSync(coordLog, thirtyFiveMinAgo, thirtyFiveMinAgo);

    // Swarm members.json lists the working verifier worker
    fs.writeFileSync(
      membersPath,
      JSON.stringify({
        title: 'Swarm Task',
        members: {
          coordinator: {
            conversation_id: coordId,
            role: 'coordinator',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
          },
          verifier: {
            conversation_id: workerId,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'working',
            killed: false,
          },
        },
      }),
      'utf8',
    );

    // Worker is running a slow build command (quiet for 4 minutes, within 10m working grace)
    fs.writeFileSync(
      workerLog,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '正在执行完整 pnpm build',
        tool_calls: [{ name: 'run_command' }],
      }) + '\n',
      'utf8',
    );
    const fourMinAgo = new Date(now - 4 * 60 * 1000);
    fs.utimesSync(workerLog, fourMinAgo, fourMinAgo);

    const startRes = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: coordId,
      event: 'PreInvocation',
      status: 'running',
      title: '【cuoTi】Swarm Task',
      transcriptPath: coordLog,
      timestamp: now - 35 * 60 * 1000,
    });

    // 1) Active working swarm worker protects coordinator from stale_reconcile even after >30m quiet
    hub.reconcileStaleRunningSessions();
    let cur = hub.store.getSession(startRes.session.id);
    assert.equal(cur.status, 'running');
    assert.equal(cur.lastEventType, 'running_heartbeat');

    // 2) If coordinator was previously marked idle by stale_reconcile, active worker recovers it to running
    hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: coordId,
      event: 'stale_reconcile',
      status: 'idle',
      title: '【cuoTi】Swarm Task',
      transcriptPath: coordLog,
      timestamp: Date.now() + 1,
    });
    assert.equal(hub.store.getSession(startRes.session.id).status, 'idle');

    // Wait 2ms so Date.now() in reconcileStaleRunningSessions is strictly newer than stale_reconcile timestamp
    await new Promise((r) => setTimeout(r, 5));
    hub.reconcileStaleRunningSessions();
    cur = hub.store.getSession(startRes.session.id);
    assert.equal(cur.status, 'running');
    assert.equal(cur.lastEventType, 'running_heartbeat');

    // 3) Once worker finishes (completed planner response without tool_calls), coordinator reconciles to idle
    fs.writeFileSync(
      workerLog,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '全部验证完成',
      }) + '\n',
      'utf8',
    );
    // Backdate updatedAt > 90s so stale check triggers
    hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: coordId,
      event: 'PreInvocation',
      status: 'running',
      title: '【cuoTi】Swarm Task',
      transcriptPath: coordLog,
      timestamp: now - 120_000,
    });
    // Force updatedAt back in store by writing a fresh session? Wait: monotonic timestamp keeps max updatedAt,
    // so verify with a second coordinator session whose worker has already completed.
    const doneCoordId = '11111111-2222-3333-4444-555555555555';
    const doneCoordDir = path.join(brainRoot, doneCoordId, '.system_generated', 'logs');
    const doneSwarmDir = path.join(brainRoot, doneCoordId, '.system_generated', 'swarm');
    fs.mkdirSync(doneCoordDir, { recursive: true });
    fs.mkdirSync(doneSwarmDir, { recursive: true });
    const doneCoordLog = path.join(doneCoordDir, 'transcript.jsonl');
    fs.writeFileSync(
      doneCoordLog,
      JSON.stringify({ type: 'GENERIC', status: 'DONE', content: 'Waiting for workers' }) + '\n',
      'utf8',
    );
    fs.utimesSync(doneCoordLog, fourMinAgo, fourMinAgo);
    fs.writeFileSync(
      path.join(doneSwarmDir, 'members.json'),
      JSON.stringify({
        members: {
          verifier: {
            conversation_id: workerId,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'working',
            killed: false,
          },
        },
      }),
      'utf8',
    );
    const doneStart = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: doneCoordId,
      event: 'PreInvocation',
      status: 'running',
      title: '【cuoTi】Finished Swarm',
      transcriptPath: doneCoordLog,
      timestamp: now - 120_000,
    });
    hub.reconcileStaleRunningSessions();
    assert.equal(hub.store.getSession(doneStart.session.id).status, 'idle');
    assert.equal(hub.store.getSession(doneStart.session.id).lastEventType, 'stale_reconcile');
  });

  it('reconcileStaleRunningSessions keeps session running after NotificationTimeoutSeconds "still running" SYSTEM_MESSAGE', async () => {
    const dataDir = makeTempDir('tellme-still-running-');
    const hub = createTellMeServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      hostAlias: 'Minggle-Work',
      disableWatchers: true,
      startRelay: false,
      startUpstreamPull: false,
      nativeNotifications: false,
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const now = Date.now();
    const transcriptPath = path.join(dataDir, 'still-running-transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: 'GENERIC',
          status: 'RUNNING',
          content:
            'Created At: 2026-12-14T09:07:09+08:00\nTool is running as a background task with task id: conv-sr/task-98\nTask Description: herdr --machine test-server agent wait complex-kimi --timeout 600000',
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content:
            '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-14T01:09:20Z sender=conv-sr/task-98 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 120s: herdr --machine test-server agent wait complex-kimi --timeout 600000\n</SYSTEM_MESSAGE>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '继续等待其完成。',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const twoMinAgo = new Date(now - 120_000);
    fs.utimesSync(transcriptPath, twoMinAgo, twoMinAgo);

    const started = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Minggle-Work',
      sessionId: 'conv-sr',
      event: 'PreInvocation',
      status: 'running',
      title: '【SecDevOps】AI接口模型名称配置选项',
      transcriptPath,
      timestamp: now - 120_000,
    });

    hub.reconcileStaleRunningSessions();
    assert.equal(hub.store.getSession(started.session.id).status, 'running');
  });

  it('reconciles Antigravity session after TimerCondition timer is silently cancelled by target task', async () => {
    const dataDir = makeTempDir('tellme-reconcile-timercond-');
    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      hostAlias: 'Mac-Mini',
      dataDir,
      configPath: path.join(dataDir, 'config.json'),
      dbPath: path.join(dataDir, 'tellme.db'),
      token: 'timercond-token',
      allowLoopbackWithoutToken: true,
      startWatchers: false,
      startReconciler: false,
      startUpstreamPull: false,
      nativeNotifications: false,
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const now = Date.now();
    const createdIso = new Date(now - 30_000).toISOString();
    const transcriptPath = path.join(dataDir, 'timer-cond-transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: 'GENERIC',
          status: 'RUNNING',
          created_at: createdIso,
          content:
            'Tool is running as a background task with task id: conv-tc/task-261\nTask Description: git pull',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: createdIso,
          tool_calls: [
            {
              name: 'schedule',
              args: {
                DurationSeconds: '120',
                Prompt: '"check git pull"',
                TimerCondition: '"conv-tc/task-261"',
              },
            },
          ],
        }),
        JSON.stringify({
          type: 'GENERIC',
          status: 'RUNNING',
          created_at: createdIso,
          content:
            'Tool is running as a background task with task id: conv-tc/task-263\nTask Description: Timer: 2m, Prompt: check git pull',
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content:
            '[Message] timestamp=2026-12-15T11:25:44Z sender=conv-tc/task-261 content=Task id "conv-tc/task-261" finished',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '升级完成。',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const twentySecAgo = new Date(now - 20_000);
    fs.utimesSync(transcriptPath, twentySecAgo, twentySecAgo);

    const res = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Mac-Mini',
      sessionId: 'conv-tc',
      event: 'PreInvocation',
      status: 'running',
      title: '【agy】agy-powertools',
      transcriptPath,
      timestamp: now - 20_000,
    });
    hub.reconcileStaleRunningSessions();
    assert.equal(hub.store.getSession(res.session.id).status, 'idle');
    assert.equal(hub.store.getSession(res.session.id).lastEventType, 'stale_reconcile');
  });

  it('detects Antigravity quota/model error when Stop hook does not fire (via conversation_summaries.db gap or SYSTEM_MESSAGE 429) and ignores low-quota warnings', async () => {
    const dataDir = makeTempDir();
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const agyRoot = path.join(dataDir, 'antigravity');
    const summariesDbPath = path.join(agyRoot, 'conversation_summaries.db');
    fs.mkdirSync(agyRoot, { recursive: true });
    const sdb = new DatabaseSync(summariesDbPath);
    sdb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT '',
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        killed INTEGER NOT NULL DEFAULT 0,
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT ''
      );
    `);

    const notifications = [];
    const hub = createTellMeServer({
      port: 0,
      host: '127.0.0.1',
      hostAlias: 'Minggle-Work',
      dataDir,
      antigravitySummariesDbPath: summariesDbPath,
      startWatchers: false,
      startUpstreamPull: false,
      nativeNotifications: true,
      forceNativeNotifyInTest: true,
      execFileAsync: async (cmd, args) => {
        notifications.push({ cmd, args });
        return { stdout: '', stderr: '' };
      },
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const now = Date.now();
    const tenSecAgo = new Date(now - 10_000);
    const twentySecAgo = new Date(now - 20_000);

    // Case 1: Model quota banner creates an unlogged error step -> DB status IDLE & step_count > last.step_index + 1
    const gapConvId = 'conv-quota-gap';
    const gapTranscript = path.join(agyRoot, 'brain', gapConvId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(gapTranscript), { recursive: true });
    fs.writeFileSync(
      gapTranscript,
      JSON.stringify({
        step_index: 38,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: tenSecAgo.toISOString(),
        content: 'Created file.',
      }) + '\n',
      'utf8',
    );
    fs.utimesSync(gapTranscript, tenSecAgo, tenSecAgo);
    sdb
      .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)')
      .run(gapConvId, 'CASCADE_RUN_STATUS_IDLE', 0, 0, 40, tenSecAgo.toISOString());

    const gapRes = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Minggle-Work',
      sessionId: gapConvId,
      event: 'PreInvocation',
      status: 'running',
      title: '【SecDevOps】Quota Gap Session',
      transcriptPath: gapTranscript,
      timestamp: now - 10_000,
    });

    // Case 2: SYSTEM_MESSAGE explicitly reports RESOURCE_EXHAUSTED (code 429) and session stays quiet >= 15s
    const msgConvId = 'conv-quota-429';
    const msgTranscript = path.join(agyRoot, 'brain', msgConvId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(msgTranscript), { recursive: true });
    fs.writeFileSync(
      msgTranscript,
      JSON.stringify({
        step_index: 40,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: twentySecAgo.toISOString(),
        content:
          '<SYSTEM_MESSAGE>\n[Message] sender=system content=The subagent encountered an error: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h23m34s.\n</SYSTEM_MESSAGE>',
      }) + '\n',
      'utf8',
    );
    fs.utimesSync(msgTranscript, twentySecAgo, twentySecAgo);

    const msgRes = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Minggle-Work',
      sessionId: msgConvId,
      event: 'PreInvocation',
      status: 'running',
      title: '【SecDevOps】Quota 429 Session',
      transcriptPath: msgTranscript,
      timestamp: now - 20_000,
    });

    // Case 3: Advisory low-quota warning (2% remaining) while DB status is still RUNNING must NOT trigger error
    const warnConvId = 'conv-low-quota-warn';
    const warnTranscript = path.join(agyRoot, 'brain', warnConvId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(warnTranscript), { recursive: true });
    fs.writeFileSync(
      warnTranscript,
      JSON.stringify({
        step_index: 18,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: tenSecAgo.toISOString(),
        content:
          '<SYSTEM_MESSAGE>\n[quota] model gemini-4-neon-medium is low on quota (2% remaining, resets at 2026-12-17T05:33:23Z)\n</SYSTEM_MESSAGE>',
      }) + '\n',
      'utf8',
    );
    fs.utimesSync(warnTranscript, tenSecAgo, tenSecAgo);
    sdb
      .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)')
      .run(warnConvId, 'CASCADE_RUN_STATUS_RUNNING', 1, 0, 20, tenSecAgo.toISOString());

    const warnRes = hub.store.ingestEvent({
      tool: 'antigravity',
      host: 'Minggle-Work',
      sessionId: warnConvId,
      event: 'PreInvocation',
      status: 'running',
      title: '【SecDevOps】Low Quota Warn Session',
      transcriptPath: warnTranscript,
      timestamp: now - 10_000,
    });

    sdb.close();

    hub.reconcileStaleRunningSessions();
    await new Promise((r) => setTimeout(r, 50));

    const gapAfter = hub.store.getSession(gapRes.session.id);
    assert.equal(gapAfter.status, 'error');
    assert.equal(gapAfter.unread, true);
    assert.equal(gapAfter.lastEventType, 'antigravity_error_detected');
    assert.match(gapAfter.summary, /额度上限|模型调用异常/);

    const msgAfter = hub.store.getSession(msgRes.session.id);
    assert.equal(msgAfter.status, 'error');
    assert.equal(msgAfter.unread, true);
    assert.match(msgAfter.summary, /已达模型额度上限.*2h23m34s/);

    const warnAfter = hub.store.getSession(warnRes.session.id);
    assert.equal(warnAfter.status, 'running');
    assert.equal(warnAfter.unread, false);

    assert.ok(notifications.length >= 2, 'Expected native notifications for detected quota/model errors');
  });

  it('loads config.json with UTF-8 BOM cleanly without falling back to defaults', () => {
    const tmpDir = makeTempDir();
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const cfgPath = path.join(tmpDir, 'config.json');
    fs.writeFileSync(cfgPath, '\uFEFF{"hostAlias":"BOM-Host","listenPort":4123}\n', 'utf8');
    const loaded = loadConfig({ configPath: cfgPath });
    assert.equal(loaded.hostAlias, 'BOM-Host');
    assert.equal(loaded.listenPort, 4123);
  });

  it('POST /api/shutdown allows local loopback and rejects proxied/forwarded requests', async () => {
    const tmpDir = makeTempDir();
    let shutdownSignal = '';
    const hub = createTellMeServer({
      dataDir: tmpDir,
      port: 0,
      host: '127.0.0.1',
      token: 'secret-tok',
      allowLoopbackWithoutToken: true,
      startWatchers: false,
      startRelay: false,
      nativeNotifications: false,
      onShutdown: (sig) => {
        shutdownSignal = sig;
      },
    });
    const { port } = await hub.start();
    cleanups.push(() => hub.stop());

    // Proxied request (even with valid token) must be rejected with 403
    const proxiedRes = await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-tok',
        'X-Forwarded-For': '203.0.113.10',
      },
    });
    assert.equal(proxiedRes.status, 403);
    assert.equal(shutdownSignal, '');

    // Direct loopback request succeeds and triggers onShutdown callback
    const localRes = await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
      method: 'POST',
    });
    assert.equal(localRes.status, 200);
    const body = await localRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.shuttingDown, true);
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(shutdownSignal, 'API_SHUTDOWN');
  });

  it('does not prematurely mark local running Codex sessions idle after 90s quiet in reconcileStaleRunningSessions', () => {
    const dataDir = makeTempDir('tellme-codex-reconcile-');
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const rolloutPath = path.join(dataDir, 'rollout-codex.jsonl');
    fs.writeFileSync(
      rolloutPath,
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'ok' } }) + '\n',
      'utf8',
    );
    const now = Date.now();
    const threeMinAgo = new Date(now - 3 * 60 * 1000);
    fs.utimesSync(rolloutPath, threeMinAgo, threeMinAgo);

    const hub = createTellMeServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      hostAlias: 'Mac-Mini',
      startWatchers: false,
      nativeNotifications: false,
    });
    cleanups.push(() => hub.stop());

    const res = hub.store.ingestEvent({
      tool: 'codex',
      host: 'Mac-Mini',
      hostOs: 'darwin',
      sessionId: 'codex-long-think',
      event: 'thread-active',
      status: 'running',
      title: 'Long Thinking Codex Task',
      transcriptPath: rolloutPath,
      timestamp: now - 3 * 60 * 1000,
    });
    assert.equal(res.session.status, 'running');

    hub.reconcileStaleRunningSessions();
    const after = hub.store.getSession(res.session.id);
    assert.equal(after.status, 'running');
    assert.equal(after.lastEventType, 'thread-active');
  });

  it('enforces CORS origin whitelist, blocks cross-origin & DNS rebinding on sensitive routes, and masks relay/bark secrets', async () => {
    const dataDir = makeTempDir('tellme-sec-hardening-');
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    const hub = createTellMeServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      hostAlias: 'Mac-Original',
      token: 'tok-sec-123',
      startWatchers: false,
      startRelay: false,
      startUpstreamPull: false,
      nativeNotifications: false,
      getNetworkInfo: async (port) => ({
        lanIps: ['192.168.1.10'],
        tailscaleIps: [],
        urls: { local: `http://127.0.0.1:${port}`, lan: `http://192.168.1.10:${port}`, tailscale: null, magicDns: null },
      }),
    });
    cleanups.push(() => hub.stop());
    const { url, port } = await hub.start();

    // 1. Cross-origin browser request without token is rejected with 403 and no wildcard CORS
    const evilInfoRes = await fetch(`${url}/api/info`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(evilInfoRes.status, 403);
    assert.equal(evilInfoRes.headers.get('access-control-allow-origin'), null);

    // 2. DNS Rebinding (direct loopback socket with non-loopback Host) is rejected with 403
    const rebindStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/shutdown',
          headers: {
            Host: `rebind.evil.com:${port}`,
            Origin: `http://rebind.evil.com:${port}`,
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(rebindStatus, 403);

    // 3. Trusted loopback OPTIONS preflight echoes origin and includes DELETE
    const preflightRes = await fetch(`${url}/api/sessions/tm_abc`, {
      method: 'OPTIONS',
      headers: { Origin: `http://127.0.0.1:${port}` },
    });
    assert.equal(preflightRes.status, 204);
    assert.equal(preflightRes.headers.get('access-control-allow-origin'), `http://127.0.0.1:${port}`);
    assert.ok(preflightRes.headers.get('access-control-allow-methods')?.includes('DELETE'));

    // 4. Relay & Bark endpoints mask secrets and preserve existing values on blank updates
    const relaySaveRes = await fetch(`${url}/api/relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        url: 'https://relay.example.com',
        key: 'super-secret-relay-key',
      }),
    });
    assert.equal(relaySaveRes.status, 200);
    const relaySaved = await relaySaveRes.json();
    assert.equal(relaySaved.relay.hasKey, true);
    assert.equal(relaySaved.relay.key, undefined);

    // Blank key update preserves stored key; clearKey clears it
    const relayKeepRes = await fetch(`${url}/api/relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false, url: 'https://relay.example.com', key: '' }),
    });
    const relayKept = await relayKeepRes.json();
    assert.equal(relayKept.relay.hasKey, true);

    const relayClearRes = await fetch(`${url}/api/relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false, clearKey: true }),
    });
    const relayCleared = await relayClearRes.json();
    assert.equal(relayCleared.relay.hasKey, false);

    // Bark masking & preserve/clear
    const barkSaveRes = await fetch(`${url}/api/bark`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, url: 'https://api.day.app/MySecretDeviceKey999' }),
    });
    assert.equal(barkSaveRes.status, 200);
    const barkSaved = await barkSaveRes.json();
    assert.equal(barkSaved.bark.hasUrl, true);
    assert.equal(barkSaved.bark.url, undefined);
    assert.ok(barkSaved.bark.urlMasked.includes('***'));
    assert.ok(!barkSaved.bark.urlMasked.includes('MySecretDeviceKey999'));

    const barkToggleRes = await fetch(`${url}/api/bark`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    const barkToggled = await barkToggleRes.json();
    assert.equal(barkToggled.bark.hasUrl, true);

    const barkClearRes = await fetch(`${url}/api/bark`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false, clearUrl: true }),
    });
    const barkCleared = await barkClearRes.json();
    assert.equal(barkCleared.bark.hasUrl, false);

    // 5. Hot-updating hostAlias propagates to /api/health
    const aliasRes = await fetch(`${url}/api/upstream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false, hostAlias: 'Mac-Renamed' }),
    });
    assert.equal(aliasRes.status, 200);
    const healthAfter = await (await fetch(`${url}/api/health`)).json();
    assert.equal(healthAfter.host, 'Mac-Renamed');
  });
});
