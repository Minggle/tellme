import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  buildRelayClientBaseUrl,
  decodeBinaryFrame,
  encodeBinaryFrame,
  generateRelayCode,
  normalizeRelayUrl,
  sha256Hex,
} from '../src/relay-client.mjs';
import { createTellMeServer } from '../src/server.mjs';

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tellme-relay-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Minimal in-memory mock WebSocket implementing the browser/Node EventTarget WebSocket API
 * so we can test the full Alma Relay wire protocol deterministically.
 */
function createMockRelayEnvironment({ requiredKey = '' } = {}) {
  const instances = [];

  class MockRelayWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0; // CONNECTING
      this.binaryType = 'arraybuffer';
      this.listeners = new Map();
      this.sentFrames = [];
      this.sentBinary = [];
      instances.push(this);

      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1; // OPEN
        this._emit('open', {});
      });
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }

    _emit(type, event) {
      for (const fn of this.listeners.get(type) || []) {
        fn(event);
      }
    }

    send(data) {
      if (typeof data === 'string') {
        const frame = JSON.parse(data);
        this.sentFrames.push(frame);
        this._handleAgentFrame(frame);
      } else {
        this.sentBinary.push(decodeBinaryFrame(data));
      }
    }

    _handleAgentFrame(frame) {
      if (frame.t === 'register') {
        if (requiredKey && frame.key !== requiredKey) {
          this.deliverJson({ t: 'error', message: 'Invalid registration key' });
          this.readyState = 3;
          this._emit('close', { code: 4003, reason: 'Invalid registration key' });
          return;
        }
        this.deliverJson({
          t: 'registered',
          proto: frame.proto >= 2 ? 2 : 1,
          resumed: Array.isArray(frame.resume) ? frame.resume : [],
        });
      }
    }

    deliverJson(frame) {
      this._emit('message', { data: JSON.stringify(frame) });
    }

    deliverBinary(kind, id, payload) {
      this._emit('message', { data: encodeBinaryFrame(kind, id, payload) });
    }

    close(code = 1000, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this._emit('close', { code, reason });
    }
  }

  return { MockRelayWebSocket, instances };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

describe('relay: helpers and binary framing', () => {
  it('normalizes relay URLs and builds client base URLs', () => {
    assert.equal(normalizeRelayUrl('alma-relay.767321.xyz/'), 'https://alma-relay.767321.xyz');
    assert.equal(normalizeRelayUrl('https://relay.example.com///'), 'https://relay.example.com');
    assert.equal(normalizeRelayUrl(''), '');

    const code = generateRelayCode();
    assert.ok(code.length >= 32);
    assert.equal(
      buildRelayClientBaseUrl('alma-relay.767321.xyz', code),
      `https://alma-relay.767321.xyz/c/${code}`,
    );
    assert.equal(sha256Hex('abc').length, 64);
  });

  it('encodes and decodes protocol-2 binary frames accurately', () => {
    const encoded = encodeBinaryFrame(4, 'ws-42', 'hello relay');
    const decoded = decodeBinaryFrame(encoded);
    assert.equal(decoded.kind, 4);
    assert.equal(decoded.id, 'ws-42');
    assert.equal(Buffer.from(decoded.data).toString('utf8'), 'hello relay');
  });
});

describe('relay: Alma Relay integration with TellMe Hub', () => {
  it('registers with RELAY_REGISTRATION_KEY, tunnels HTTP with auth enforcement, and bridges /api/ws broadcasts', async () => {
    const dir = makeTempDir();
    const { MockRelayWebSocket, instances } = createMockRelayEnvironment({
      requiredKey: 'secret-reg-key',
    });

    const hub = createTellMeServer({
      dataDir: dir,
      port: 0,
      host: '127.0.0.1',
      token: 'hub-secret-token',
      allowLoopbackWithoutToken: true,
      startWatchers: false,
      nativeNotifications: false,
      WebSocketImpl: MockRelayWebSocket,
    });

    const { url } = await hub.start();
    try {
      // 1) Configure relay via POST /api/relay
      const cfgRes = await fetch(`${url}/api/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          url: 'https://alma-relay.767321.xyz',
          key: 'secret-reg-key',
        }),
      });
      assert.equal(cfgRes.status, 200);
      const cfgData = await cfgRes.json();
      assert.equal(cfgData.ok, true);
      assert.ok(cfgData.relay.code.length >= 32);

      // Wait for mock WS registration to complete
      await waitFor(() => hub.getRelayStatus().connected === true);
      const sock = instances[0];
      assert.ok(sock.url.startsWith('wss://alma-relay.767321.xyz/agent?th='));
      assert.equal(hub.getRelayStatus().protocol, 2);

      // 2) Verify /api/info includes relay qrUrls and status (without leaking registration key)
      const infoRes = await fetch(`${url}/api/info`);
      const info = await infoRes.json();
      assert.equal(info.relay.connected, true);
      assert.equal(info.relay.hasKey, true);
      assert.equal('key' in info.relay, false);
      assert.ok(info.qrUrls.relay.includes(`/c/${cfgData.relay.code}/?token=hub-secret-token`));

      // 3) Tunneled HTTP without token MUST be rejected with 401 (X-Forwarded-For prevents loopback bypass)
      sock.deliverJson({
        t: 'hreq',
        id: 'req-unauth',
        method: 'GET',
        path: '/api/sessions',
        headers: {},
      });
      const unauthHead = await waitFor(() =>
        sock.sentFrames.find((f) => f.t === 'hres' && f.id === 'req-unauth'),
      );
      assert.equal(unauthHead.status, 401);

      // 4) Tunneled HTTP with valid token succeeds
      sock.deliverJson({
        t: 'hreq',
        id: 'req-auth',
        method: 'GET',
        path: '/api/health',
        headers: { authorization: 'Bearer hub-secret-token' },
      });
      const authHead = await waitFor(() =>
        sock.sentFrames.find((f) => f.t === 'hres' && f.id === 'req-auth'),
      );
      assert.equal(authHead.status, 200);
      await waitFor(() => sock.sentFrames.find((f) => f.t === 'hend' && f.id === 'req-auth'));

      // 5) Unauthorized WS /api/ws is rejected with werr
      sock.deliverJson({
        t: 'wopen',
        id: 'ws-bad',
        path: '/api/ws?client=android&token=wrong-token',
      });
      const wsErr = await waitFor(() =>
        sock.sentFrames.find((f) => f.t === 'werr' && f.id === 'ws-bad'),
      );
      assert.equal(wsErr.message, 'Unauthorized');

      // 6) Authorized WS /api/ws opens, receives initial snapshot, and receives live session_upsert broadcast
      sock.deliverJson({
        t: 'wopen',
        id: 'ws-android-1',
        path: '/api/ws?client=android&token=hub-secret-token',
      });
      await waitFor(() => sock.sentFrames.find((f) => f.t === 'wopened' && f.id === 'ws-android-1'));
      const snapFrame = await waitFor(() =>
        sock.sentBinary.find((b) => b.kind === 4 && b.id === 'ws-android-1'),
      );
      const snapMsg = JSON.parse(Buffer.from(snapFrame.data).toString('utf8'));
      assert.equal(snapMsg.event, 'snapshot');
      assert.ok(Array.isArray(snapMsg.data.sessions));

      // Trigger an event ingest -> verify live push over relay WS
      const evRes = await fetch(`${url}/api/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tool: 'claude',
          sessionId: 'relay-demo-1',
          status: 'completed',
          title: 'Relay Push Test',
          summary: '任务已完成',
        }),
      });
      assert.equal(evRes.status, 200);

      const pushFrame = await waitFor(() =>
        sock.sentBinary.find((b) => {
          if (b.kind !== 4 || b.id !== 'ws-android-1') return false;
          const parsed = JSON.parse(Buffer.from(b.data).toString('utf8'));
          return parsed.event === 'session_upsert';
        }),
      );
      const pushMsg = JSON.parse(Buffer.from(pushFrame.data).toString('utf8'));
      assert.equal(pushMsg.data.shouldNotify, true);
      assert.equal(pushMsg.data.session.title, 'Relay Push Test');
    } finally {
      await hub.stop();
    }
  });

  it('reports auth_failed when RELAY_REGISTRATION_KEY is rejected by relay', async () => {
    const dir = makeTempDir();
    const { MockRelayWebSocket } = createMockRelayEnvironment({
      requiredKey: 'expected-key',
    });

    const hub = createTellMeServer({
      dataDir: dir,
      port: 0,
      host: '127.0.0.1',
      startWatchers: false,
      nativeNotifications: false,
      WebSocketImpl: MockRelayWebSocket,
      config: {
        relay: {
          enabled: true,
          url: 'https://alma-relay.767321.xyz',
          code: generateRelayCode(),
          key: 'wrong-key',
        },
      },
    });

    await hub.start();
    try {
      await waitFor(() => hub.getRelayStatus().state === 'auth_failed');
      assert.equal(hub.getRelayStatus().connected, false);
      assert.match(hub.getRelayStatus().lastError, /Invalid registration key/);
    } finally {
      await hub.stop();
    }
  });
});
