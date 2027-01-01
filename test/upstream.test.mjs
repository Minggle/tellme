import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTellMeServer } from '../src/server.mjs';
import { createUpstreamForwarder, normalizeUpstreamUrl } from '../src/upstream-forwarder.mjs';

function makeTempDir(prefix = 'tellme-upstream-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 3000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

test('normalizeUpstreamUrl trims trailing slashes and adds https by default', () => {
  assert.equal(normalizeUpstreamUrl('https://tellme.example.com///'), 'https://tellme.example.com');
  assert.equal(normalizeUpstreamUrl('http://1.2.3.4:3789/'), 'http://1.2.3.4:3789');
  assert.equal(normalizeUpstreamUrl('tellme.example.com/sub/'), 'https://tellme.example.com/sub');
  assert.equal(normalizeUpstreamUrl(''), '');
});

test('two local hubs forward events, read-state, scoped read-all, and deletes to central cloud hub', async () => {
  const cloudDir = makeTempDir('tellme-cloud-');
  const officeDir = makeTempDir('tellme-office-');
  const homeDir = makeTempDir('tellme-home-');
  const sharedToken = 'central-secret-token-123456';

  const cloudHub = createTellMeServer({
    dataDir: cloudDir,
    port: 0,
    host: '127.0.0.1',
    token: sharedToken,
    allowLoopbackWithoutToken: false,
    hostAlias: 'TellMe-Cloud',
    startWatchers: false,
    startRelay: false,
    nativeNotifications: false,
  });

  const { url: cloudUrl } = await cloudHub.start();

  const officeHub = createTellMeServer({
    dataDir: officeDir,
    port: 0,
    host: '127.0.0.1',
    hostAlias: 'Office-Mac',
    os: 'darwin',
    startWatchers: false,
    startRelay: false,
    nativeNotifications: false,
    config: {
      upstream: {
        enabled: true,
        url: cloudUrl,
        token: sharedToken,
        timeoutMs: 2000,
      },
    },
  });

  const homeHub = createTellMeServer({
    dataDir: homeDir,
    port: 0,
    host: '127.0.0.1',
    hostAlias: 'Home-PC',
    os: 'win32',
    startWatchers: false,
    startRelay: false,
    nativeNotifications: false,
    config: {
      upstream: {
        enabled: true,
        url: cloudUrl,
        token: sharedToken,
        timeoutMs: 2000,
      },
    },
  });

  const { url: officeUrl } = await officeHub.start();
  const { url: homeUrl } = await homeHub.start();

  try {
    // 1. Both computers ingest a completed session with the SAME raw sessionId ("default")
    const officePost = await fetch(`${officeUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tool: 'claude',
        sessionId: 'default',
        event: 'Stop',
        status: 'completed',
        title: 'Office refactor',
        summary: 'Office task done',
      }),
    });
    assert.equal(officePost.status, 200);
    const officeBody = await officePost.json();
    const officeSessionId = officeBody.sessions[0].id;

    const homePost = await fetch(`${homeUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tool: 'claude',
        sessionId: 'default',
        event: 'Stop',
        status: 'completed',
        title: 'Home feature',
        summary: 'Home task done',
      }),
    });
    assert.equal(homePost.status, 200);
    const homeBody = await homePost.json();
    const homeSessionId = homeBody.sessions[0].id;
    assert.notEqual(officeSessionId, homeSessionId);

    // 2. Verify central cloud hub receives both sessions independently
    const synced = await waitFor(async () => {
      const res = await fetch(`${cloudUrl}/api/sessions`, {
        headers: { Authorization: `Bearer ${sharedToken}` },
      });
      const data = await res.json();
      return data.sessions.length === 2 ? data : null;
    });
    assert.ok(synced, 'Cloud hub should receive sessions from both computers');
    assert.equal(synced.hosts.length, 2);
    const hostNames = synced.hosts.map((h) => h.host).sort();
    assert.deepEqual(hostNames, ['Home-PC', 'Office-Mac']);
    assert.equal(synced.counts.unreadTotal, 2);

    // 3. Mark read on Office-Mac -> should sync read to Cloud Hub without affecting Home-PC
    const readRes = await fetch(`${officeUrl}/api/sessions/${encodeURIComponent(officeSessionId)}/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(readRes.status, 200);

    const afterRead = await waitFor(async () => {
      const res = await fetch(`${cloudUrl}/api/sessions`, {
        headers: { Authorization: `Bearer ${sharedToken}` },
      });
      const data = await res.json();
      const officeS = data.sessions.find((s) => s.id === officeSessionId);
      const homeS = data.sessions.find((s) => s.id === homeSessionId);
      return officeS && !officeS.unread && homeS && homeS.unread ? data : null;
    });
    assert.ok(afterRead, 'Mark read should sync only Office-Mac session on Cloud Hub');

    // 4. Trigger another unread on Office-Mac and run read-all on Office-Mac (no host param)
    //    -> should scope read-all to Office-Mac on Cloud Hub and keep Home-PC unread
    await fetch(`${officeUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tool: 'codex',
        sessionId: 'codex-1',
        event: 'turn_completed',
        status: 'completed',
        title: 'Office codex task',
      }),
    });
    await waitFor(async () => {
      const res = await fetch(`${cloudUrl}/api/sessions`, {
        headers: { Authorization: `Bearer ${sharedToken}` },
      });
      const data = await res.json();
      return data.sessions.length === 3;
    });

    await fetch(`${officeUrl}/api/sessions/read-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });

    const afterReadAll = await waitFor(async () => {
      const res = await fetch(`${cloudUrl}/api/sessions`, {
        headers: { Authorization: `Bearer ${sharedToken}` },
      });
      const data = await res.json();
      const officeUnread = data.sessions.filter((s) => s.host === 'Office-Mac' && s.unread).length;
      const homeUnread = data.sessions.filter((s) => s.host === 'Home-PC' && s.unread).length;
      return officeUnread === 0 && homeUnread === 1 ? data : null;
    });
    assert.ok(afterReadAll, 'read-all from Office-Mac must not clear Home-PC unread on Cloud Hub');

    // 5. Delete session on Office-Mac -> synced to Cloud Hub
    const delRes = await fetch(`${officeUrl}/api/sessions/${encodeURIComponent(officeSessionId)}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);

    const afterDelete = await waitFor(async () => {
      const res = await fetch(`${cloudUrl}/api/sessions`, {
        headers: { Authorization: `Bearer ${sharedToken}` },
      });
      const data = await res.json();
      return !data.sessions.some((s) => s.id === officeSessionId) && data.sessions.length === 2;
    });
    assert.ok(afterDelete, 'Delete on Office-Mac should sync to Cloud Hub');
  } finally {
    await officeHub.stop();
    await homeHub.stop();
    await cloudHub.stop();
    fs.rmSync(cloudDir, { recursive: true, force: true });
    fs.rmSync(officeDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('upstream loop prevention blocks re-forwarding events with X-TellMe-Upstream-Hop header', async () => {
  const dir = makeTempDir('tellme-loop-');
  let forwardedCalls = 0;

  const hub = createTellMeServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    hostAlias: 'Cloud-Hub',
    startWatchers: false,
    startRelay: false,
    startUpstreamPull: false,
    nativeNotifications: false,
    config: {
      upstream: {
        enabled: true,
        url: 'http://127.0.0.1:65530',
        token: 'tok',
      },
    },
    upstreamFetchImpl: async () => {
      forwardedCalls += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  const { url } = await hub.start();
  try {
    // Request carrying hop header must NOT be re-forwarded
    const res = await fetch(`${url}/api/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-TellMe-Upstream-Hop': '1',
      },
      body: JSON.stringify({
        tool: 'claude',
        host: 'Office-Mac',
        sessionId: 'loop-check',
        event: 'Stop',
        status: 'completed',
      }),
    });
    assert.equal(res.status, 200);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(forwardedCalls, 0);
  } finally {
    await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upstream API hot-reloads config, masks token, and tests connection', async () => {
  const cloudDir = makeTempDir('tellme-cloud-api-');
  const localDir = makeTempDir('tellme-local-api-');
  const token = 'api-test-token-789';

  const cloudHub = createTellMeServer({
    dataDir: cloudDir,
    port: 0,
    host: '127.0.0.1',
    token,
    allowLoopbackWithoutToken: false,
    hostAlias: 'Cloud-API',
    startWatchers: false,
    startRelay: false,
    nativeNotifications: false,
  });
  const localHub = createTellMeServer({
    dataDir: localDir,
    port: 0,
    host: '127.0.0.1',
    hostAlias: 'Local-Laptop',
    startWatchers: false,
    startRelay: false,
    nativeNotifications: false,
  });

  const { url: cloudUrl } = await cloudHub.start();
  const { url: localUrl } = await localHub.start();

  try {
    // Save upstream config + hostAlias via POST /api/upstream
    const saveRes = await fetch(`${localUrl}/api/upstream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        hostAlias: 'Office-MacBook',
        url: cloudUrl,
        token,
        timeoutMs: 2500,
      }),
    });
    assert.equal(saveRes.status, 200);
    const saveData = await saveRes.json();
    assert.equal(saveData.ok, true);
    assert.equal(saveData.hostAlias, 'Office-MacBook');
    assert.equal(saveData.upstream.enabled, true);
    assert.equal(saveData.upstream.hasToken, true);
    assert.equal('token' in saveData.upstream, false, 'Must not leak plaintext token');

    // /api/info should expose qrUrls.upstream & updated hostAlias for mobile pairing QR
    const infoRes = await fetch(`${localUrl}/api/info`);
    assert.equal(infoRes.status, 200);
    const infoData = await infoRes.json();
    assert.equal(infoData.host, 'Office-MacBook');
    assert.equal(infoData.qrUrls.upstream, `${cloudUrl}/?token=${encodeURIComponent(token)}`);

    // Test with correct token
    const testOk = await fetch(`${localUrl}/api/upstream/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(testOk.status, 200);
    const okData = await testOk.json();
    assert.equal(okData.ok, true);
    assert.equal(okData.authOk, true);
    assert.equal(okData.health.host, 'Cloud-API');

    // Test with wrong token
    const testBad = await fetch(`${localUrl}/api/upstream/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'wrong-token' }),
    });
    assert.equal(testBad.status, 502);
    const badData = await testBad.json();
    assert.equal(badData.ok, false);
    assert.equal(badData.authOk, false);
  } finally {
    await localHub.stop();
    await cloudHub.stop();
    fs.rmSync(cloudDir, { recursive: true, force: true });
    fs.rmSync(localDir, { recursive: true, force: true });
  }
});

test('bidirectional upstream SSE pull syncs peer computer progress and mobile read/delete back to desktop hubs', async () => {
  const cloudDir = makeTempDir('tellme-bidir-cloud-');
  const macDir = makeTempDir('tellme-bidir-mac-');
  const winDir = makeTempDir('tellme-bidir-win-');
  const token = 'bidir-secret-token-456';

  const cloudHub = createTellMeServer({
    dataDir: cloudDir,
    port: 0,
    host: '127.0.0.1',
    token,
    allowLoopbackWithoutToken: false,
    hostAlias: 'TellMe-Cloud',
    startWatchers: false,
    startRelay: false,
    nativeNotifications: false,
  });
  const { url: cloudUrl } = await cloudHub.start();

  const macHub = createTellMeServer({
    dataDir: macDir,
    port: 0,
    host: '127.0.0.1',
    hostAlias: 'Mac-Mini',
    os: 'darwin',
    startWatchers: false,
    startRelay: false,
    nativeNotifications: false,
    config: {
      upstream: { enabled: true, pullEnabled: true, url: cloudUrl, token, timeoutMs: 2000 },
    },
  });
  const winHub = createTellMeServer({
    dataDir: winDir,
    port: 0,
    host: '127.0.0.1',
    hostAlias: 'Win-PC',
    os: 'win32',
    startWatchers: false,
    startRelay: false,
    nativeNotifications: false,
    config: {
      upstream: { enabled: true, pullEnabled: true, url: cloudUrl, token, timeoutMs: 2000 },
    },
  });

  const { url: macUrl } = await macHub.start();
  const { url: winUrl } = await winHub.start();

  try {
    // Wait for both desktop hubs' downstream SSE pull to connect
    const bothConnected = await waitFor(() => {
      return macHub.getUpstreamStatus().pullConnected && winHub.getUpstreamStatus().pullConnected;
    }, 3000);
    assert.ok(bothConnected, 'Both Mac and Win hubs should connect downstream SSE to Cloud Hub');

    // 1. Windows finishes a task -> Mac local hub should automatically receive it via Cloud SSE
    const winPost = await fetch(`${winUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tool: 'codex',
        sessionId: 'win-task-1',
        event: 'turn_completed',
        status: 'completed',
        title: 'Windows Build',
        summary: 'EXE ready',
      }),
    });
    assert.equal(winPost.status, 200);
    const winSid = (await winPost.json()).sessions[0].id;

    const macSawWin = await waitFor(async () => {
      const res = await fetch(`${macUrl}/api/sessions`);
      const data = await res.json();
      return data.sessions.find((s) => s.id === winSid && s.host === 'Win-PC');
    }, 3000);
    assert.ok(macSawWin, 'Mac local hub should automatically see Windows task progress');
    assert.equal(macSawWin.unread, true);

    // 2. Mac creates a task -> Windows local hub should automatically receive it
    const macPost = await fetch(`${macUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tool: 'claude',
        sessionId: 'mac-task-1',
        event: 'Stop',
        status: 'completed',
        title: 'Mac Refactor',
      }),
    });
    assert.equal(macPost.status, 200);
    const macSid = (await macPost.json()).sessions[0].id;

    const winSawMac = await waitFor(async () => {
      const res = await fetch(`${winUrl}/api/sessions`);
      const data = await res.json();
      return data.sessions.find((s) => s.id === macSid && s.host === 'Mac-Mini');
    }, 3000);
    assert.ok(winSawMac, 'Windows local hub should automatically see Mac task progress');

    // 3. Mobile marks Mac task as read on Cloud Hub -> Mac local hub should clear unread badge
    const mobileRead = await fetch(`${cloudUrl}/api/sessions/${encodeURIComponent(macSid)}/read`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(mobileRead.status, 200);

    const macCleared = await waitFor(async () => {
      const res = await fetch(`${macUrl}/api/sessions`);
      const data = await res.json();
      const s = data.sessions.find((item) => item.id === macSid);
      return s && s.unread === false;
    }, 3000);
    assert.ok(macCleared, 'Mobile mark-read on Cloud Hub should flow back to Mac local hub');
  } finally {
    await macHub.stop();
    await winHub.stop();
    await cloudHub.stop();
    fs.rmSync(cloudDir, { recursive: true, force: true });
    fs.rmSync(macDir, { recursive: true, force: true });
    fs.rmSync(winDir, { recursive: true, force: true });
  }
});

test('upstream forwarder serializes requests FIFO and coalesces pending session events', async () => {
  const delivered = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  const forwarder = createUpstreamForwarder({
    hostAlias: 'Mac-Mini',
    fetchImpl: async (url, init) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      const body = init?.body ? JSON.parse(init.body) : null;
      // Simulate first request being slower than subsequent ones
      const delayMs = delivered.length === 0 ? 60 : 5;
      await new Promise((r) => setTimeout(r, delayMs));
      delivered.push({ url, method: init.method, body });
      inFlight -= 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  forwarder.configure({
    enabled: true,
    url: 'https://cloud.example.com',
    token: 'tok',
    timeoutMs: 2000,
    pullEnabled: false,
  });

  const baseSession = {
    tool: 'antigravity',
    host: 'Mac-Mini',
    hostOs: 'darwin',
    rawSessionId: 'sess-serial-1',
    title: 'Serial Test',
    summary: 'step',
    cwd: '/tmp',
    transcriptPath: '',
    meta: {},
  };

  // Fire PreInvocation first so it is in-flight, then fire PostInvocation and Stop rapidly
  forwarder.forwardSessionResult({
    session: { ...baseSession, status: 'running', lastEventType: 'PreInvocation', updatedAt: 1000 },
  });
  await new Promise((r) => setTimeout(r, 10));
  forwarder.forwardSessionResult({
    session: { ...baseSession, status: 'running', lastEventType: 'PostInvocation', updatedAt: 1020 },
  });
  forwarder.forwardSessionResult({
    session: { ...baseSession, status: 'completed', lastEventType: 'Stop', updatedAt: 1052 },
  });

  const done = await waitFor(() => delivered.length >= 2 && delivered[delivered.length - 1]?.body?.status === 'completed', 2000);
  assert.ok(done, 'Final Stop event should be delivered');
  assert.equal(maxConcurrent, 1, 'Requests must be strictly serialized');
  assert.equal(delivered[delivered.length - 1].body.event, 'Stop');
  assert.equal(delivered[delivered.length - 1].body.status, 'completed');
  // PreInvocation was in-flight; PostInvocation was coalesced into Stop
  assert.equal(delivered.length, 2);
});

test('local herdr watcher forwards remote SSH machine sessions to cloud hub with original remote host', async () => {
  const cloudDir = makeTempDir('tellme-herdr-cloud-');
  const localDir = makeTempDir('tellme-herdr-local-');
  const sharedToken = 'herdr-upstream-token';

  const cloudHub = createTellMeServer({
    dataDir: cloudDir,
    port: 0,
    host: '127.0.0.1',
    token: sharedToken,
    allowLoopbackWithoutToken: false,
    hostAlias: 'TellMe-Cloud',
    startWatchers: false,
    startRelay: false,
    startUpstreamPull: false,
    nativeNotifications: false,
  });

  const { port: cloudPort } = await cloudHub.start();
  const cloudUrl = `http://127.0.0.1:${cloudPort}`;

  const mockHerdrExec = async (_bin, args) => {
    const cmd = args.join(' ');
    if (cmd === 'agent list') {
      return { stdout: JSON.stringify({ result: { agents: [] } }) };
    }
    if (cmd === 'machine list --json') {
      return {
        stdout: JSON.stringify([
          { id: 'm-test', label: 'test-server', os: 'linux', enabled: true },
        ]),
      };
    }
    if (cmd === '--machine m-test agent list') {
      return {
        stdout: JSON.stringify({
          result: {
            agents: [
              {
                agent: 'kimi',
                agent_status: 'working',
                cwd: '/home/python/sec_dev_ops',
                name: 'complex-kimi',
                pane_id: 'wJ:p1',
                state_change_seq: 67,
                terminal_title_stripped: 'SecDevOps部署',
              },
            ],
          },
        }),
      };
    }
    return { stdout: '' };
  };

  const localHub = createTellMeServer({
    dataDir: localDir,
    port: 0,
    host: '127.0.0.1',
    hostAlias: 'Minggle-Work',
    os: 'win32',
    startWatchers: true,
    watchCodex: false,
    watchMacosNotify: false,
    watchHerdr: true,
    herdrExecFileAsync: mockHerdrExec,
    startRelay: false,
    startUpstreamPull: true,
    nativeNotifications: false,
    config: {
      upstream: {
        enabled: true,
        url: cloudUrl,
        token: sharedToken,
        timeoutMs: 2000,
        pullEnabled: true,
      },
    },
  });

  await localHub.start();

  try {
    const cloudSession = await waitFor(async () => {
      const res = await fetch(`${cloudUrl}/api/sessions`, {
        headers: { Authorization: `Bearer ${sharedToken}` },
      });
      const data = await res.json();
      return data.sessions.find(
        (s) => s.host === 'test-server' && s.tool === 'kimi_code' && s.status === 'running',
      );
    }, 4000);

    assert.ok(cloudSession, 'Cloud hub should receive remote herdr session from local watcher');
    assert.equal(cloudSession.host, 'test-server');
    assert.equal(cloudSession.hostOs, 'linux');
    assert.equal(cloudSession.title, '【sec_dev_ops】complex-kimi');
    assert.equal(cloudSession.rawSessionId, 'herdr:m-test:wJ:p1');

    // Verify no echo loop: sentCount stays bounded (should only forward once)
    await new Promise((r) => setTimeout(r, 250));
    const status = localHub.getUpstreamStatus();
    assert.equal(status.sentCount, 1);
  } finally {
    await localHub.stop();
    await cloudHub.stop();
    fs.rmSync(cloudDir, { recursive: true, force: true });
    fs.rmSync(localDir, { recursive: true, force: true });
  }
});

test('cloud hub stale_reconcile propagates to downstream hubs pulling via SSE', async () => {
  const cloudDir = makeTempDir('tellme-cloud-stale-');
  const macDir = makeTempDir('tellme-mac-stale-');
  const sharedToken = 'stale-sync-token';

  const cloudHub = createTellMeServer({
    dataDir: cloudDir,
    host: '127.0.0.1',
    port: 0,
    hostAlias: 'Cloud-Hub',
    token: sharedToken,
    allowLoopbackWithoutToken: false,
    startWatchers: false,
    nativeNotifications: false,
    remoteStaleRunningMs: 30 * 60 * 1000,
  });

  const { url: cloudUrl } = await cloudHub.start();

  // Seed an orphaned running session from a powered-off Windows machine on Cloud Hub
  const staleTs = Date.now() - 2 * 60 * 60 * 1000;
  const seeded = cloudHub.store.ingestEvent({
    tool: 'antigravity',
    host: 'Minggle-Work',
    hostOs: 'win32',
    sessionId: 'orphaned-win-1',
    event: 'PreInvocation',
    status: 'running',
    title: '【SecDevOps】Table Sorting',
    timestamp: staleTs,
  });

  const macHub = createTellMeServer({
    dataDir: macDir,
    host: '127.0.0.1',
    port: 0,
    hostAlias: 'Mac-Mini',
    startWatchers: false,
    nativeNotifications: false,
    remoteStaleRunningMs: 24 * 60 * 60 * 1000, // Keep Mac's own timeout huge so only Cloud SSE drives it
    config: {
      upstream: {
        enabled: true,
        url: cloudUrl,
        token: sharedToken,
        pullEnabled: true,
      },
    },
  });

  await macHub.start();

  try {
    // Wait until Mac Hub pulls the initial running session from Cloud Hub
    const initialOnMac = await waitFor(() => {
      const s = macHub.store.getSession(seeded.session.id);
      return s && s.status === 'running' ? s : null;
    }, 4000);
    assert.equal(initialOnMac.status, 'running');

    // Trigger stale reconciliation on Cloud Hub
    cloudHub.reconcileStaleRunningSessions();
    assert.equal(cloudHub.store.getSession(seeded.session.id).status, 'idle');

    // Mac Hub should receive the stale_reconcile SSE broadcast and flip to idle in real time
    const updatedOnMac = await waitFor(() => {
      const s = macHub.store.getSession(seeded.session.id);
      return s && s.status === 'idle' ? s : null;
    }, 4000);
    assert.equal(updatedOnMac.status, 'idle');
    assert.equal(updatedOnMac.lastEventType, 'stale_reconcile');
  } finally {
    await macHub.stop();
    await cloudHub.stop();
    fs.rmSync(cloudDir, { recursive: true, force: true });
    fs.rmSync(macDir, { recursive: true, force: true });
  }
});

test('upstream forwarder retries once after a transient timeout and succeeds', async () => {
  let attempts = 0;
  const forwarder = createUpstreamForwarder({
    hostAlias: 'Mac-Mini',
    retryDelayMs: 10,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  forwarder.configure({
    enabled: true,
    url: 'https://cloud.example.com',
    token: 'tok-retry',
    timeoutMs: 3000,
    pullEnabled: false,
  });

  forwarder.forwardSessionResult({
    session: {
      id: 'tm_retry_1',
      rawSessionId: 'retry-conv-1',
      tool: 'antigravity',
      host: 'Mac-Mini',
      hostOs: 'darwin',
      status: 'running',
      title: 'Retry Test',
      summary: 'testing',
      updatedAt: Date.now(),
      lastEventType: 'PreInvocation',
    },
  });

  const status = await waitFor(() => {
    const s = forwarder.getStatus();
    return s.sentCount >= 1 ? s : null;
  }, 2000);

  assert.equal(attempts, 2);
  assert.equal(status.sentCount, 1);
  assert.equal(status.failedCount, 0);
  assert.equal(status.lastError, null);
});

test('upstream SSE pull watchdog aborts stalled stream with stream_timeout and reconnects', async () => {
  let connectCount = 0;
  let receivedSnapshot = false;

  const forwarder = createUpstreamForwarder({
    hostAlias: 'Mac-Mini',
    pullWatchdogMs: 120,
    onRemoteSnapshot: () => {
      receivedSnapshot = true;
    },
    fetchImpl: async (_url, init) => {
      connectCount += 1;
      if (connectCount === 1) {
        // First connection hangs forever without sending any bytes until aborted by watchdog
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      // Second connection delivers a valid SSE snapshot
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(`event: snapshot\ndata: ${JSON.stringify({ sessions: [] })}\n\n`),
          );
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });

  forwarder.configure({
    enabled: true,
    url: 'https://cloud.example.com',
    token: 'tok-wd',
    pullEnabled: true,
  });

  try {
    forwarder.startPull();
    const timedOut = await waitFor(() => forwarder.getStatus().pullLastError === 'stream_timeout', 1500);
    assert.ok(timedOut, 'Stalled SSE pull handshake should trigger stream_timeout');
    assert.equal(connectCount, 1);
  } finally {
    forwarder.stopPull();
  }
  assert.equal(receivedSnapshot, false);
});
