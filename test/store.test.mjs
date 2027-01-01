import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createStore } from '../src/store.mjs';

const tempDirs = [];

function makeTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tellme-store-test-'));
  tempDirs.push(dir);
  return path.join(dir, 'tellme.db');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('store: native node:sqlite persistence and lifecycle', () => {
  it('isolates identical raw_session_id across Mac and Windows hosts', () => {
    const dbPath = makeTempDbPath();
    const store = createStore(dbPath);
    try {
      const macRes = store.ingestEvent({
        tool: 'claude',
        host: 'Mac-Mini',
        hostOs: 'darwin',
        sessionId: 'same-session-id',
        event: 'PreToolUse',
        title: 'Mac Task',
        cwd: '/Users/dev/app',
        timestamp: 1765000001000,
      });
      const winRes = store.ingestEvent({
        tool: 'claude',
        host: 'Windows-PC',
        hostOs: 'win32',
        sessionId: 'same-session-id',
        event: 'Stop',
        title: 'Win Task',
        cwd: 'C:\\dev\\app',
        timestamp: 1765000002000,
      });

      assert.notEqual(macRes.session.id, winRes.session.id);
      assert.equal(macRes.session.status, 'running');
      assert.equal(macRes.session.unread, false);
      assert.equal(winRes.session.status, 'completed');
      assert.equal(winRes.session.unread, true);

      const all = store.listSessions();
      assert.equal(all.length, 2);
      assert.equal(store.listSessions({ host: 'Mac-Mini' }).length, 1);
      assert.equal(store.listSessions({ host: 'Windows-PC' }).length, 1);

      const hosts = store.getHosts();
      assert.equal(hosts.length, 2);
      const winHost = hosts.find((h) => h.host === 'Windows-PC');
      assert.equal(winHost.os, 'win32');
      assert.equal(winHost.count, 1);
      assert.equal(winHost.unreadCount, 1);
    } finally {
      store.close();
    }
  });

  it('preserves status, unread, and timestamps on metadataOnly events', () => {
    const dbPath = makeTempDbPath();
    const store = createStore(dbPath);
    try {
      const r1 = store.ingestEvent({
        tool: 'deepseek_harness',
        host: 'Mac-Mini',
        sessionId: 'dsh-meta-1',
        event: 'turn/start',
        title: 'Initial Title',
        timestamp: 1765000010000,
      });
      assert.equal(r1.session.status, 'running');
      assert.equal(r1.session.startedAt, 1765000010000);

      const r2 = store.ingestEvent({
        tool: 'deepseek_harness',
        host: 'Mac-Mini',
        sessionId: 'dsh-meta-1',
        event: 'turn/end',
        data: { reason: { kind: 'completed' } },
        timestamp: 1765000020000,
      });
      assert.equal(r2.session.status, 'completed');
      assert.equal(r2.session.unread, true);
      assert.equal(r2.session.startedAt, 1765000010000);
      assert.equal(r2.session.completedAt, 1765000020000);
      assert.equal(r2.shouldNotify, true);

      // metadataOnly should update title without clobbering completed/unread/timestamps
      const r3 = store.ingestEvent({
        tool: 'deepseek_harness',
        host: 'Mac-Mini',
        sessionId: 'dsh-meta-1',
        event: 'session/title',
        title: 'Renamed Title',
        timestamp: 1765000030000,
      });
      assert.equal(r3.session.title, 'Renamed Title');
      assert.equal(r3.session.status, 'completed');
      assert.equal(r3.session.unread, true);
      assert.equal(r3.session.startedAt, 1765000010000);
      assert.equal(r3.session.completedAt, 1765000020000);
      assert.equal(r3.shouldNotify, false);

      // metadataOnly for unknown session creates idle read session
      const r4 = store.ingestEvent({
        tool: 'deepseek_harness',
        host: 'Mac-Mini',
        sessionId: 'dsh-meta-new',
        metadataOnly: true,
        title: 'Brand New Metadata',
        timestamp: 1765000040000,
      });
      assert.equal(r4.session.status, 'idle');
      assert.equal(r4.session.unread, false);
      assert.equal(r4.shouldNotify, false);
    } finally {
      store.close();
    }
  });

  it('tracks shouldNotify without duplicate alerts and handles preserveRunning / sessionEnd', () => {
    const dbPath = makeTempDbPath();
    const store = createStore(dbPath);
    try {
      const start = store.ingestEvent({
        tool: 'claude',
        host: 'mac',
        sessionId: 'c1',
        event: 'PreToolUse',
        timestamp: 1000,
      });
      assert.equal(start.session.status, 'running');
      assert.equal(start.shouldNotify, false);

      // SessionStart while running must preserve running
      const dupStart = store.ingestEvent({
        tool: 'claude',
        host: 'mac',
        sessionId: 'c1',
        event: 'SessionStart',
        timestamp: 2000,
      });
      assert.equal(dupStart.session.status, 'running');

      const waiting1 = store.ingestEvent({
        tool: 'claude',
        host: 'mac',
        sessionId: 'c1',
        event: 'PermissionRequest',
        timestamp: 3000,
      });
      assert.equal(waiting1.session.status, 'waiting_input');
      assert.equal(waiting1.shouldNotify, true);

      // Duplicate waiting_input should NOT trigger shouldNotify again
      const waiting2 = store.ingestEvent({
        tool: 'claude',
        host: 'mac',
        sessionId: 'c1',
        event: 'PermissionRequest',
        timestamp: 4000,
      });
      assert.equal(waiting2.shouldNotify, false);

      const done = store.ingestEvent({
        tool: 'claude',
        host: 'mac',
        sessionId: 'c1',
        event: 'Stop',
        timestamp: 5000,
      });
      assert.equal(done.session.status, 'completed');
      assert.equal(done.shouldNotify, true);

      // SessionEnd after completed keeps completed status
      const endAfterDone = store.ingestEvent({
        tool: 'claude',
        host: 'mac',
        sessionId: 'c1',
        event: 'SessionEnd',
        timestamp: 6000,
      });
      assert.equal(endAfterDone.session.status, 'completed');
      assert.equal(endAfterDone.session.unread, true);
    } finally {
      store.close();
    }
  });

  it('preserves updatedAt on markRead and filters markAllRead by host and tool', () => {
    const dbPath = makeTempDbPath();
    const store = createStore(dbPath);
    try {
      const s1 = store.ingestEvent({
        tool: 'claude',
        host: 'mac',
        sessionId: 's1',
        event: 'Stop',
        timestamp: 1765001000000,
      }).session;
      const s2 = store.ingestEvent({
        tool: 'codex',
        host: 'mac',
        sessionId: 's2',
        event: 'turn-ended',
        timestamp: 1765002000000,
      }).session;
      const s3 = store.ingestEvent({
        tool: 'claude',
        host: 'win',
        sessionId: 's3',
        event: 'Stop',
        timestamp: 1765003000000,
      }).session;

      assert.equal(s1.unread, true);
      const read1 = store.markRead(s1.id);
      assert.equal(read1.unread, false);
      assert.equal(read1.status, 'completed');
      assert.equal(read1.updatedAt, 1765001000000);

      assert.equal(store.markRead('non-existent'), null);

      // Mark read filtered by host=mac & tool=codex
      const countMacCodex = store.markAllRead({ host: 'mac', tool: 'codex' });
      assert.equal(countMacCodex, 1);
      assert.equal(store.getSession(s2.id).unread, false);
      assert.equal(store.getSession(s3.id).unread, true);

      // Mark remaining read
      const countRest = store.markAllRead();
      assert.equal(countRest, 1);
      assert.equal(store.getSession(s3.id).unread, false);
    } finally {
      store.close();
    }
  });

  it('prunes events table to 2000 latest entries and recovers state across restarts', () => {
    const dbPath = makeTempDbPath();
    const store = createStore(dbPath);
    let lastSessionId;
    try {
      for (let i = 0; i < 2050; i += 1) {
        const res = store.ingestEvent({
          tool: 'claude',
          host: 'mac',
          sessionId: 'prune-sess',
          event: i % 2 === 0 ? 'PreToolUse' : 'PostToolUse',
          summary: `step-${i}`,
          timestamp: 1765000000000 + i,
        });
        lastSessionId = res.session.id;
      }

      const row = store.db.prepare('SELECT COUNT(*) AS cnt, MIN(summary) AS minSummary FROM events').get();
      assert.equal(row.cnt, 2000);
      const recent = store.getRecentEvents(lastSessionId, 5);
      assert.equal(recent[0].summary, 'step-2049');

      store.setState('muted', true);
      store.setState('watcher:codex_watermark_ms', 1765000002049);
    } finally {
      store.close();
    }

    // Reopen same database to verify persistence
    const reopened = createStore(dbPath);
    try {
      const recoveredSession = reopened.getSession(lastSessionId);
      assert.ok(recoveredSession);
      assert.equal(recoveredSession.summary, 'step-2049');
      assert.equal(reopened.getState('muted'), true);
      assert.equal(reopened.getState('watcher:codex_watermark_ms'), 1765000002049);
    } finally {
      reopened.close();
    }
  });

  it('ignores stale out-of-order events older than session updatedAt', () => {
    const dbPath = makeTempDbPath();
    const store = createStore(dbPath);
    try {
      const stopRes = store.ingestEvent({
        tool: 'antigravity',
        host: 'Mac-Mini',
        sessionId: 'conv-ooo-1',
        event: 'Stop',
        status: 'completed',
        title: 'Task Done',
        summary: 'finished',
        timestamp: 1796697027456,
      });
      assert.equal(stopRes.session.status, 'completed');
      assert.equal(stopRes.session.unread, true);
      assert.equal(stopRes.session.lastEventType, 'Stop');

      // Delayed PostInvocation from 52ms earlier arrives out of order
      const staleRes = store.ingestEvent({
        tool: 'antigravity',
        host: 'Mac-Mini',
        sessionId: 'conv-ooo-1',
        event: 'PostInvocation',
        status: 'running',
        title: 'Task Done',
        summary: 'still running',
        timestamp: 1796697027404,
      });
      assert.equal(staleRes.staleIgnored, true);
      assert.equal(staleRes.changed, false);
      assert.equal(staleRes.shouldNotify, false);
      assert.equal(staleRes.session.status, 'completed');
      assert.equal(staleRes.session.unread, true);
      assert.equal(staleRes.session.lastEventType, 'Stop');
      assert.equal(staleRes.session.updatedAt, 1796697027456);

      // A newer turn starting later must still transition back to running
      const nextTurn = store.ingestEvent({
        tool: 'antigravity',
        host: 'Mac-Mini',
        sessionId: 'conv-ooo-1',
        event: 'PreInvocation',
        status: 'running',
        summary: 'new turn',
        timestamp: 1796697030000,
      });
      assert.equal(nextTurn.session.status, 'running');
      assert.equal(nextTurn.session.unread, false);
      assert.equal(nextTurn.session.lastEventType, 'PreInvocation');
    } finally {
      store.close();
    }
  });

  it('deleteSession removes associated events and pruneOldSessions only prunes old read terminal sessions', () => {
    const dbPath = makeTempDbPath();
    const store = createStore(dbPath);
    try {
      const now = 1800000000000;
      const oldTs = now - 20 * 24 * 60 * 60 * 1000;
      const recentTs = now - 60 * 1000;

      // 1) Old read idle session -> should be pruned
      const oldRead = store.ingestEvent({
        tool: 'claude',
        host: 'mac',
        sessionId: 'old-read',
        event: 'Stop',
        status: 'completed',
        timestamp: oldTs,
      });
      store.markRead(oldRead.session.id);

      // 2) Old UNREAD completed session -> must NOT be pruned
      const oldUnread = store.ingestEvent({
        tool: 'claude',
        host: 'mac',
        sessionId: 'old-unread',
        event: 'Stop',
        status: 'completed',
        timestamp: oldTs,
      });

      // 3) Old running session -> must NOT be pruned
      const oldRunning = store.ingestEvent({
        tool: 'claude',
        host: 'mac',
        sessionId: 'old-running',
        event: 'PreToolUse',
        status: 'running',
        timestamp: oldTs,
      });

      // 4) Recent read session -> must NOT be pruned
      const recentRead = store.ingestEvent({
        tool: 'claude',
        host: 'mac',
        sessionId: 'recent-read',
        event: 'Stop',
        status: 'completed',
        timestamp: recentTs,
      });
      store.markRead(recentRead.session.id);

      const pruned = store.pruneOldSessions({ maxAgeMs: 14 * 24 * 60 * 60 * 1000, maxReadCount: 10, now });
      assert.equal(pruned, 1);
      assert.equal(store.getSession(oldRead.session.id), null);
      assert.equal(store.getRecentEvents(oldRead.session.id, 10).length, 0);
      assert.ok(store.getSession(oldUnread.session.id));
      assert.ok(store.getSession(oldRunning.session.id));
      assert.ok(store.getSession(recentRead.session.id));

      // Explicit deleteSession also removes events
      assert.equal(store.deleteSession(recentRead.session.id), true);
      assert.equal(store.getRecentEvents(recentRead.session.id, 10).length, 0);
    } finally {
      store.close();
    }
  });
});
