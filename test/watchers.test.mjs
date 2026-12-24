import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  clearCustomNotifiers,
  dispatchRemoteNotification,
  listNotifiers,
  registerNotifier,
  unregisterNotifier,
} from '../src/notifier-hook.mjs';
import { createStore } from '../src/store.mjs';
import { createCodexSqliteWatcher, inspectRolloutTurnState } from '../src/watchers/codex-sqlite.mjs';
import {
  createHerdrWatcher,
  detectKimiPaneCompleted,
  detectKimiPaneState,
  extractModelInfoFromPaneText,
} from '../src/watchers/herdr.mjs';
import { createMacosNotifyWatcher, decodeNotificationData } from '../src/watchers/macos-notify.mjs';

const cleanups = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tellme-watchers-test-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createMockCodexDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      created_at_ms INTEGER,
      updated_at_ms INTEGER,
      source TEXT,
      cwd TEXT,
      title TEXT,
      first_user_message TEXT,
      archived INTEGER DEFAULT 0,
      archived_at INTEGER,
      name TEXT,
      preview TEXT,
      recency_at_ms INTEGER
    );
  `);
  return db;
}

function createMockUsernotedDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE app (
      app_id INTEGER PRIMARY KEY,
      identifier TEXT NOT NULL
    );
    CREATE TABLE record (
      rec_id INTEGER PRIMARY KEY,
      app_id INTEGER,
      data BLOB,
      title TEXT,
      body TEXT,
      delivered_date REAL
    );
  `);
  return db;
}

afterEach(async () => {
  clearCustomNotifiers();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn();
  }
});

describe('watchers: codex-sqlite', () => {
  it('handles missing and invalid schema databases gracefully', () => {
    const dir = makeTempDir();
    const store = createStore(path.join(dir, 'tellme.db'));
    cleanups.push(() => store.close());

    const missingWatcher = createCodexSqliteWatcher({
      store,
      dbPath: path.join(dir, 'does-not-exist.sqlite'),
      host: 'mac',
    });
    const resMissing = missingWatcher.pollOnce();
    assert.equal(resMissing.polled, false);
    assert.equal(resMissing.reason, 'missing');
    assert.equal(missingWatcher.getStatus().status, 'missing');

    const badDbPath = path.join(dir, 'bad.sqlite');
    const badDb = new DatabaseSync(badDbPath);
    badDb.exec('CREATE TABLE other (x INTEGER);');
    badDb.close();

    const invalidWatcher = createCodexSqliteWatcher({ store, dbPath: badDbPath, host: 'mac' });
    const resInvalid = invalidWatcher.pollOnce();
    assert.equal(resInvalid.polled, false);
    assert.equal(resInvalid.reason, 'missing_threads_table');
    assert.equal(invalidWatcher.getStatus().status, 'invalid_schema');
  });

  it('sets initial watermark to prevent historical flood and detects newly active threads', () => {
    const dir = makeTempDir();
    const store = createStore(path.join(dir, 'tellme.db'));
    cleanups.push(() => store.close());

    const codexDbPath = path.join(dir, 'state_5.sqlite');
    const codexDb = createMockCodexDb(codexDbPath);

    const now = Date.now();
    const oldMs = now - 7 * 24 * 60 * 60 * 1000; // 7 days ago
    const recentMs = now - 60 * 1000; // 1 minute ago

    const rolloutRecent = path.join(dir, 'rollout-recent.jsonl');
    fs.writeFileSync(rolloutRecent, '{"type":"event"}\n', 'utf8');
    const pastTime = new Date(now - 60 * 1000);
    fs.utimesSync(rolloutRecent, pastTime, pastTime);

    codexDb
      .prepare(
        `INSERT INTO threads (id, rollout_path, updated_at_ms, created_at_ms, cwd, title, archived)
         VALUES (?, ?, ?, ?, ?, ?, 0)`,
      )
      .run('old-thread', '', oldMs, oldMs, '/old', 'Ancient Task');

    codexDb
      .prepare(
        `INSERT INTO threads (id, rollout_path, updated_at_ms, created_at_ms, cwd, title, archived)
         VALUES (?, ?, ?, ?, ?, ?, 0)`,
      )
      .run('recent-thread', rolloutRecent, recentMs, recentMs, '/recent', 'Recent Task');

    fs.writeFileSync(
      path.join(dir, 'session_index.jsonl'),
      `${JSON.stringify({ id: 'new-thread', thread_name: 'Indexed Title' })}\n`,
      'utf8',
    );

    const watcher = createCodexSqliteWatcher({
      store,
      dbPath: codexDbPath,
      host: 'mac',
      hostOs: 'darwin',
    });

    // Initial poll: skips ancient thread, syncs recent thread as idle (unread: false)
    const initRes = watcher.pollOnce();
    assert.equal(initRes.polled, true);
    assert.equal(initRes.initial, true);
    assert.equal(initRes.watermarkMs, recentMs);

    const sessionsAfterInit = store.listSessions();
    assert.equal(sessionsAfterInit.length, 1);
    assert.equal(sessionsAfterInit[0].rawSessionId, 'recent-thread');
    assert.equal(sessionsAfterInit[0].status, 'idle');
    assert.equal(sessionsAfterInit[0].unread, false);

    // Next poll: insert a brand new actively writing thread
    const rolloutNew = path.join(dir, 'rollout-new.jsonl');
    fs.writeFileSync(rolloutNew, '{"type":"turn"}\n', 'utf8');
    const activeMs = Date.now();
    codexDb
      .prepare(
        `INSERT INTO threads (id, rollout_path, updated_at_ms, created_at_ms, cwd, title, archived)
         VALUES (?, ?, ?, ?, ?, ?, 0)`,
      )
      .run('new-thread', rolloutNew, activeMs, activeMs, '/proj/new', '');

    const nextRes = watcher.pollOnce();
    assert.equal(nextRes.polled, true);
    assert.equal(nextRes.initial, false);
    assert.equal(nextRes.ingested, 1);

    const newSession = store.listSessions().find((s) => s.rawSessionId === 'new-thread');
    assert.ok(newSession);
    assert.equal(newSession.status, 'running');
    assert.equal(newSession.title, '【new】Indexed Title');

    codexDb.close();
  });

  it('enforces completed anti-regression invariant against stale running updates', () => {
    const dir = makeTempDir();
    const store = createStore(path.join(dir, 'tellme.db'));
    cleanups.push(() => store.close());

    const codexDbPath = path.join(dir, 'state_5.sqlite');
    const codexDb = createMockCodexDb(codexDbPath);
    const rolloutPath = path.join(dir, 'rollout-race.jsonl');
    fs.writeFileSync(rolloutPath, '{"done":true}\n', 'utf8');

    const now = Date.now();
    codexDb
      .prepare(
        `INSERT INTO threads (id, rollout_path, updated_at_ms, created_at_ms, cwd, title, archived)
         VALUES (?, ?, ?, ?, ?, ?, 0)`,
      )
      .run('race-thread', rolloutPath, now - 5000, now - 10000, '/repo/race', 'Initial');

    const emitted = [];
    const watcher = createCodexSqliteWatcher({
      store,
      dbPath: codexDbPath,
      host: 'mac',
      hostOs: 'darwin',
      onEvent: (ev) => emitted.push(ev),
    });

    // Establish initial watermark
    watcher.pollOnce();

    // Simulate codex-notify-wrapper marking the session completed at `now`
    const completedRes = store.ingestEvent({
      tool: 'codex',
      host: 'mac',
      hostOs: 'darwin',
      sessionId: 'race-thread',
      event: 'turn-ended',
      title: 'Race Task',
      timestamp: now,
    });
    assert.equal(completedRes.session.status, 'completed');
    assert.equal(completedRes.session.unread, true);

    // Ensure rollout mtime is within grace window (completedAt + 2000ms)
    const withinGrace = new Date(now + 500);
    fs.utimesSync(rolloutPath, withinGrace, withinGrace);

    // Codex SQLite flushes updated_at_ms slightly after turn-ended
    codexDb
      .prepare('UPDATE threads SET updated_at_ms = ?, title = ? WHERE id = ?')
      .run(now + 500, 'Race Task Updated Title', 'race-thread');

    watcher.pollOnce();

    const afterPoll = store.getSession(completedRes.session.id);
    assert.equal(afterPoll.status, 'completed');
    assert.equal(afterPoll.unread, true);
    assert.equal(afterPoll.title, '【race】Race Task Updated Title');

    // If a genuinely new turn starts significantly later (> completedAt + 2000ms), allow running
    const futureNow = Date.now() + 5000;
    const futureDate = new Date(futureNow);
    fs.utimesSync(rolloutPath, futureDate, futureDate);
    codexDb
      .prepare('UPDATE threads SET updated_at_ms = ? WHERE id = ?')
      .run(futureNow, 'race-thread');

    watcher.pollOnce();
    const afterNewTurn = store.getSession(completedRes.session.id);
    assert.equal(afterNewTurn.status, 'running');
    assert.equal(afterNewTurn.unread, false);

    codexDb.close();
  });

  it('keeps active Codex turns running across long thinking/reconnect pauses and reconciles terminal rollout events', () => {
    const dir = makeTempDir();
    const store = createStore(path.join(dir, 'tellme.db'));
    cleanups.push(() => store.close());

    const codexDbPath = path.join(dir, 'state_5.sqlite');
    const codexDb = createMockCodexDb(codexDbPath);

    const now = Date.now();
    const rolloutActive = path.join(dir, 'rollout-active.jsonl');
    const rolloutAborted = path.join(dir, 'rollout-aborted.jsonl');
    const rolloutDone = path.join(dir, 'rollout-done.jsonl');
    const rolloutResume = path.join(dir, 'rollout-resume.jsonl');

    fs.writeFileSync(
      rolloutActive,
      [
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
        JSON.stringify({ type: 'turn_context', payload: {} }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'token_count' } }),
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      rolloutAborted,
      [
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted' } }),
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      rolloutDone,
      [
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }),
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      rolloutResume,
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }) + '\n',
      'utf8',
    );

    assert.equal(inspectRolloutTurnState(rolloutActive), 'active');
    assert.equal(inspectRolloutTurnState(rolloutAborted), 'aborted');
    assert.equal(inspectRolloutTurnState(rolloutDone), 'completed');

    // Simulate 150s of silent waiting/reconnecting (longer than 120s HTTP 524 proxy timeout)
    const past150s = new Date(now - 150_000);
    fs.utimesSync(rolloutActive, past150s, past150s);
    const past10s = new Date(now - 10_000);
    fs.utimesSync(rolloutAborted, past10s, past10s);
    fs.utimesSync(rolloutDone, past10s, past10s);

    const activeSess = store.ingestEvent({
      tool: 'codex',
      host: 'win',
      hostOs: 'win32',
      sessionId: 'reconnect-thread',
      event: 'thread-active',
      status: 'running',
      title: 'Long Thinking Task',
      transcriptPath: rolloutActive,
      timestamp: now - 150_000,
    }).session;

    const abortedSess = store.ingestEvent({
      tool: 'codex',
      host: 'win',
      hostOs: 'win32',
      sessionId: 'aborted-thread',
      event: 'thread-active',
      status: 'running',
      title: 'Canceled Task',
      transcriptPath: rolloutAborted,
      timestamp: now - 10_000,
    }).session;

    const doneSess = store.ingestEvent({
      tool: 'codex',
      host: 'win',
      hostOs: 'win32',
      sessionId: 'done-thread',
      event: 'thread-active',
      status: 'running',
      title: 'Missed Notify Task',
      transcriptPath: rolloutDone,
      timestamp: now - 10_000,
    }).session;

    // An idle session whose rollout just started writing again (e.g. after reconnect)
    const resumeSess = store.ingestEvent({
      tool: 'codex',
      host: 'win',
      hostOs: 'win32',
      sessionId: 'resume-thread',
      event: 'session_idle',
      status: 'idle',
      title: 'Resumed Task',
      transcriptPath: rolloutResume,
      timestamp: now - 60_000,
    }).session;

    const watcher = createCodexSqliteWatcher({
      store,
      dbPath: codexDbPath,
      host: 'win',
      hostOs: 'win32',
      staleRunningMs: 120_000,
      activeTurnStaleRunningMs: 600_000,
    });

    // Initial poll establishes watermark; second poll runs reconcileStaleRunning()
    watcher.pollOnce();
    watcher.pollOnce();

    assert.equal(store.getSession(activeSess.id).status, 'running');
    assert.equal(store.getSession(abortedSess.id).status, 'idle');
    assert.equal(store.getSession(doneSess.id).status, 'completed');
    assert.equal(store.getSession(doneSess.id).unread, true);
    assert.equal(store.getSession(resumeSess.id).status, 'running');

    // Once an active turn exceeds activeTurnStaleRunningMs, it still falls back to idle
    const watcherShortActive = createCodexSqliteWatcher({
      store,
      dbPath: codexDbPath,
      host: 'win',
      hostOs: 'win32',
      staleRunningMs: 60_000,
      activeTurnStaleRunningMs: 100_000,
    });
    watcherShortActive.pollOnce();
    watcherShortActive.pollOnce();
    assert.equal(store.getSession(activeSess.id).status, 'idle');

    codexDb.close();
  });

  it('recognizes newer Codex rollout events (item_completed/response_item/token_usage_record) and recovers stale_reconcile sessions', () => {
    const dir = makeTempDir();
    const store = createStore(path.join(dir, 'tellme.db'));
    cleanups.push(() => store.close());

    const codexDbPath = path.join(dir, 'state_5.sqlite');
    const codexDb = createMockCodexDb(codexDbPath);

    const now = Date.now();
    const rolloutModernActive = path.join(dir, 'rollout-modern-active.jsonl');
    const rolloutModernDone = path.join(dir, 'rollout-modern-done.jsonl');

    fs.writeFileSync(
      rolloutModernActive,
      [
        JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'Reasoning' } } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command' } }),
        JSON.stringify({ type: 'token_usage_record', payload: { thread_id: 'modern-1' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution' } } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'ok' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {} } }),
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      rolloutModernDone,
      [
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant' } }),
        JSON.stringify({ type: 'token_usage_record', payload: { thread_id: 'modern-2' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }),
      ].join('\n') + '\n',
      'utf8',
    );

    assert.equal(inspectRolloutTurnState(rolloutModernActive), 'active');
    assert.equal(inspectRolloutTurnState(rolloutModernDone), 'completed');

    // Rollout was written 5 minutes ago and previously mis-marked idle by stale_reconcile 3.5 minutes ago
    const fiveMinAgo = new Date(now - 5 * 60 * 1000);
    fs.utimesSync(rolloutModernActive, fiveMinAgo, fiveMinAgo);

    const staleKilled = store.ingestEvent({
      tool: 'codex',
      host: 'mac',
      hostOs: 'darwin',
      sessionId: 'modern-1',
      event: 'stale_reconcile',
      status: 'idle',
      title: 'Modern Active Task',
      transcriptPath: rolloutModernActive,
      timestamp: now - 210_000,
    }).session;
    assert.equal(staleKilled.status, 'idle');

    const watcher = createCodexSqliteWatcher({
      store,
      dbPath: codexDbPath,
      host: 'mac',
      hostOs: 'darwin',
      staleRunningMs: 10 * 60 * 1000,
      activeTurnStaleRunningMs: 30 * 60 * 1000,
    });
    watcher.pollOnce();
    watcher.pollOnce();

    const recovered = store.getSession(staleKilled.id);
    assert.equal(recovered.status, 'running');
    assert.equal(recovered.lastEventType, 'thread-active-recovered');

    // Still expires once rollout mtime exceeds activeTurnStaleRunningMs
    const watcherShort = createCodexSqliteWatcher({
      store,
      dbPath: codexDbPath,
      host: 'mac',
      hostOs: 'darwin',
      staleRunningMs: 60_000,
      activeTurnStaleRunningMs: 120_000,
    });
    watcherShort.pollOnce();
    watcherShort.pollOnce();
    assert.equal(store.getSession(staleKilled.id).status, 'idle');

    codexDb.close();
  });
});

describe('watchers: macos-notify', () => {
  it('gracefully returns missing or disabled on non-darwin platforms', () => {
    const dir = makeTempDir();
    const store = createStore(path.join(dir, 'tellme.db'));
    cleanups.push(() => store.close());

    const winWatcher = createMacosNotifyWatcher({
      store,
      dbPath: path.join(dir, 'db'),
      platform: 'win32',
    });
    assert.equal(winWatcher.pollOnce().reason, 'not_darwin');
    assert.equal(winWatcher.getStatus().status, 'disabled');

    const missingWatcher = createMacosNotifyWatcher({
      store,
      dbPath: path.join(dir, 'missing-db'),
      platform: 'darwin',
    });
    assert.equal(missingWatcher.pollOnce().reason, 'missing');
    assert.equal(missingWatcher.getStatus().status, 'missing');
  });

  it('degrades gracefully to permission_denied when usernoted db cannot be opened', () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      // Root ignores chmod 0o000; skip file-perm check under root
      return;
    }
    const dir = makeTempDir();
    const store = createStore(path.join(dir, 'tellme.db'));
    cleanups.push(() => store.close());

    const lockedDbPath = path.join(dir, 'locked-db');
    const db = createMockUsernotedDb(lockedDbPath);
    db.close();
    fs.chmodSync(lockedDbPath, 0o000);
    cleanups.push(() => {
      try {
        fs.chmodSync(lockedDbPath, 0o600);
      } catch {
        // ignore
      }
    });

    const watcher = createMacosNotifyWatcher({
      store,
      dbPath: lockedDbPath,
      platform: 'darwin',
      host: 'mac',
    });

    const res = watcher.pollOnce();
    assert.equal(res.polled, false);
    assert.equal(res.reason, 'permission_denied');
    assert.equal(watcher.getStatus().status, 'permission_denied');
    assert.match(watcher.getStatus().error, /Full Disk Access/i);

    // Subsequent polls short-circuit cleanly without crashing
    const res2 = watcher.pollOnce();
    assert.equal(res2.reason, 'permission_denied');
  });

  it('filters ChatGPT notifications and deduplicates by rec_id watermark', () => {
    const dir = makeTempDir();
    const store = createStore(path.join(dir, 'tellme.db'));
    cleanups.push(() => store.close());

    const notifyDbPath = path.join(dir, 'usernoted-db');
    const db = createMockUsernotedDb(notifyDbPath);
    db.prepare('INSERT INTO app (app_id, identifier) VALUES (?, ?)').run(1, 'com.openai.chat');
    db.prepare('INSERT INTO app (app_id, identifier) VALUES (?, ?)').run(2, 'com.apple.mail');

    // Seed an existing notification prior to startup
    db.prepare(
      'INSERT INTO record (rec_id, app_id, data, delivered_date) VALUES (?, ?, ?, ?)',
    ).run(
      10,
      1,
      Buffer.from(JSON.stringify({ req: { titl: 'Old Chat', body: 'Historical' } })),
      1765000000,
    );

    const emitted = [];
    const watcher = createMacosNotifyWatcher({
      store,
      dbPath: notifyDbPath,
      platform: 'darwin',
      host: 'mac',
      hostOs: 'darwin',
      onEvent: (ev) => emitted.push(ev),
    });

    // Initial poll records rec_id=10 watermark and does not replay history
    const initRes = watcher.pollOnce();
    assert.equal(initRes.polled, true);
    assert.equal(initRes.initial, true);
    assert.equal(initRes.lastRecId, 10);
    assert.equal(store.listSessions().length, 0);

    // Insert non-ChatGPT notification (should be ignored) and ChatGPT notification (should ingest)
    db.prepare(
      'INSERT INTO record (rec_id, app_id, data, delivered_date) VALUES (?, ?, ?, ?)',
    ).run(
      11,
      2,
      Buffer.from(JSON.stringify({ req: { titl: 'Mail', body: 'Hello' } })),
      1765000005,
    );
    db.prepare(
      'INSERT INTO record (rec_id, app_id, data, delivered_date) VALUES (?, ?, ?, ?)',
    ).run(
      12,
      1,
      Buffer.from(JSON.stringify({ req: { titl: 'ChatGPT', subt: 'Deep Research', body: 'Analysis ready' } })),
      1765000010,
    );

    const poll1 = watcher.pollOnce();
    assert.equal(poll1.polled, true);
    assert.equal(poll1.ingested, 1);
    assert.equal(poll1.lastRecId, 12);
    assert.equal(emitted.length, 1);

    const sessions = store.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].tool, 'chatgpt');
    assert.equal(sessions[0].status, 'completed');
    assert.equal(sessions[0].unread, true);
    assert.match(sessions[0].summary, /Deep Research/);

    // Re-polling with no new rec_id produces 0 ingested
    const poll2 = watcher.pollOnce();
    assert.equal(poll2.ingested, 0);
    assert.equal(emitted.length, 1);

    // Also test decodeNotificationData fallback
    const decoded = decodeNotificationData(Buffer.from('bplist00\x00ChatGPT\x00\x00Task finished'), {
      platform: 'linux',
    });
    assert.ok(decoded);

    db.close();
  });

  it('converts Apple CoreData epoch delivered_date (e.g. 786680000) to Unix ms >= 1700000000000', () => {
    const dir = makeTempDir();
    const store = createStore(path.join(dir, 'tellme.db'));
    cleanups.push(() => store.close());

    const notifyDbPath = path.join(dir, 'usernoted-coredata-db');
    const db = createMockUsernotedDb(notifyDbPath);
    db.prepare('INSERT INTO app (app_id, identifier) VALUES (?, ?)').run(1, 'com.openai.chat');

    const coreDataSeconds = 786680000;
    const expectedUnixMs = (coreDataSeconds + 978307200) * 1000;
    db.prepare(
      'INSERT INTO record (rec_id, app_id, data, delivered_date) VALUES (?, ?, ?, ?)',
    ).run(
      1,
      1,
      Buffer.from(JSON.stringify({ req: { titl: 'ChatGPT', body: 'CoreData epoch check' } })),
      coreDataSeconds,
    );

    const watcher = createMacosNotifyWatcher({
      store,
      dbPath: notifyDbPath,
      platform: 'darwin',
      host: 'mac',
      hostOs: 'darwin',
      replayExisting: true,
    });

    const res = watcher.pollOnce();
    assert.equal(res.polled, true);
    assert.equal(res.ingested, 1);

    const sessions = store.listSessions();
    assert.equal(sessions.length, 1);
    assert.ok(
      sessions[0].updatedAt >= 1700000000000,
      `expected CoreData timestamp converted to >= 1700000000000, got ${sessions[0].updatedAt}`,
    );
    assert.equal(sessions[0].updatedAt, expectedUnixMs);

    db.close();
  });
});

describe('watchers: herdr (local & remote SSH machines: Kimi Code, OpenCode, etc.)', () => {
  it('monitors remote Kimi Code & OpenCode lifecycles (working -> blocked -> done) and reconciles closed panes', async () => {
    const store = createStore(':memory:');
    let phase = 1;
    const events = [];

    const mockExec = async (_bin, args) => {
      const cmd = args.join(' ');
      if (cmd === 'agent list') {
        return { stdout: JSON.stringify({ result: { agents: [] } }) };
      }
      if (cmd === 'machine list --json') {
        return {
          stdout: JSON.stringify([
            { id: 'gpu-box', label: 'gpu-box', os: 'linux', enabled: true },
            { id: 'disabled-box', label: 'disabled-box', os: 'linux', enabled: false },
          ]),
        };
      }
      if (cmd === '--machine gpu-box agent list') {
        if (phase === 1) {
          return {
            stdout: JSON.stringify({
              result: {
                agents: [
                  {
                    pane_id: 'w1:p1',
                    kind: 'kimi-code',
                    name: 'refactor-auth',
                    cwd: '/srv/app-api',
                    state: 'working',
                  },
                  {
                    pane_id: 'w1:p2',
                    kind: 'opencode',
                    title: 'fix-build',
                    cwd: '/srv/web-ui',
                    state: 'blocked',
                    message: 'Approve shell command?',
                  },
                ],
              },
            }),
          };
        }
        if (phase === 2) {
          return {
            stdout: JSON.stringify({
              result: {
                agents: [
                  {
                    pane_id: 'w1:p1',
                    kind: 'kimi-code',
                    name: 'refactor-auth',
                    cwd: '/srv/app-api',
                    state: 'done',
                  },
                ],
              },
            }),
          };
        }
      }
      return { stdout: '{}' };
    };

    const watcher = createHerdrWatcher({
      store,
      herdrBin: 'herdr',
      host: 'Mac-Mini',
      hostOs: 'darwin',
      execFileAsync: mockExec,
      onEvent: (res) => events.push(res),
    });

    const r1 = await watcher.pollOnce();
    assert.equal(r1.polled, true);
    assert.equal(r1.ingested, 2);
    assert.deepEqual(r1.machines, ['gpu-box']);

    const sessions1 = store.listSessions({ host: 'gpu-box' });
    assert.equal(sessions1.length, 2);
    const opencode = sessions1.find((s) => s.tool === 'opencode');
    const kimi = sessions1.find((s) => s.tool === 'kimi_code');
    assert.ok(opencode && kimi);
    assert.equal(opencode.status, 'waiting_input');
    assert.equal(opencode.title, '【web-ui】fix-build');
    assert.equal(kimi.status, 'running');
    assert.equal(kimi.title, '【app-api】refactor-auth');

    phase = 2;
    const r2 = await watcher.pollOnce();
    assert.equal(r2.polled, true);
    assert.equal(r2.ingested, 2);

    const sessions2 = store.listSessions({ host: 'gpu-box' });
    const kimi2 = sessions2.find((s) => s.tool === 'kimi_code');
    const opencode2 = sessions2.find((s) => s.tool === 'opencode');
    assert.equal(kimi2.status, 'completed');
    assert.equal(kimi2.unread, true);
    assert.equal(opencode2.status, 'idle');

    store.close();
  });

  it('degrades gracefully when herdr binary is missing', async () => {
    const store = createStore(':memory:');
    const watcher = createHerdrWatcher({
      store,
      herdrBin: '/nonexistent/herdr',
      execFileAsync: async () => {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
    });
    const res = await watcher.pollOnce();
    assert.equal(res.polled, false);
    assert.equal(res.reason, 'missing');
    assert.equal(watcher.getStatus().status, 'missing');
    store.close();
  });

  it('emits periodic running keepalive heartbeats for long-running herdr panes without resetting startedAt', async () => {
    const store = createStore(':memory:');
    const events = [];
    const mockExec = async (_bin, args) => {
      const cmd = args.join(' ');
      if (cmd === 'agent list') return { stdout: JSON.stringify({ result: { agents: [] } }) };
      if (cmd === 'machine list --json') {
        return {
          stdout: JSON.stringify([{ id: 'm-srv', label: 'test-server', os: 'linux', enabled: true }]),
        };
      }
      if (cmd === '--machine m-srv agent list') {
        return {
          stdout: JSON.stringify({
            result: {
              agents: [
                {
                  pane_id: 'w1:p1',
                  kind: 'kimi-code',
                  name: 'long-task',
                  cwd: '/srv/app',
                  state: 'working',
                  state_change_seq: 1,
                },
              ],
            },
          }),
        };
      }
      return { stdout: '{}' };
    };

    const watcher = createHerdrWatcher({
      store,
      herdrBin: 'herdr',
      host: 'Minggle-Work',
      hostOs: 'win32',
      runningKeepaliveMs: 40,
      execFileAsync: mockExec,
      onEvent: (res) => events.push(res),
    });

    const r1 = await watcher.pollOnce();
    assert.equal(r1.ingested, 1);
    const s1 = store.listSessions({ host: 'test-server' })[0];
    assert.equal(s1.status, 'running');
    assert.equal(s1.lastEventType, 'herdr_working');

    // Immediate second poll should be skipped (before keepalive interval)
    const r2 = await watcher.pollOnce();
    assert.equal(r2.ingested, 0);

    // After runningKeepaliveMs, watcher emits herdr_heartbeat preserving startedAt while refreshing updatedAt
    await new Promise((r) => setTimeout(r, 60));
    const r3 = await watcher.pollOnce();
    assert.equal(r3.ingested, 1);
    const s3 = store.listSessions({ host: 'test-server' })[0];
    assert.equal(s3.status, 'running');
    assert.equal(s3.lastEventType, 'herdr_heartbeat');
    assert.equal(s3.startedAt, s1.startedAt);
    assert.ok(s3.updatedAt > s1.updatedAt);

    store.close();
  });

  it('extracts model and reasoningEffort from Kimi Code and OpenCode pane status bars and preserves them on heartbeat', async () => {
    const kimiPane = [
      ' ╭──────────────────────────────────────────────────────╮',
      ' │ >                                                    │',
      ' ╰──────────────────────────────────────────────────────╯',
      ' Never Ask  K3.1 PRO thinking: high  /home/python/sec_dev_ops   /web: use the Web UI',
      '                                                                context: 72% (719k/1000k)',
    ].join('\n');
    assert.deepEqual(extractModelInfoFromPaneText(kimiPane, 'kimi_code'), {
      model: 'K3.1 PRO',
      reasoningEffort: 'high',
    });

    assert.deepEqual(
      extractModelInfoFromPaneText(' YOLO  K2.5 thinking  ~/repo\n context: 12%', 'kimi_code'),
      { model: 'K2.5', reasoningEffort: 'thinking' },
    );

    assert.deepEqual(
      extractModelInfoFromPaneText(' Never Ask  K3.1 PRO thinking: off  /srv/app', 'kimi_code'),
      { model: 'K3.1 PRO', reasoningEffort: '' },
    );

    assert.deepEqual(
      extractModelInfoFromPaneText(' Ask  K3.1 PRO  /srv/app   /web: use the Web UI', 'kimi_code'),
      { model: 'K3.1 PRO', reasoningEffort: '' },
    );

    assert.deepEqual(
      extractModelInfoFromPaneText(' ┃  Build · MiMo-V2.6-Flash Free OpenCode\n ╹▀▀▀▀▀▀', 'opencode'),
      { model: 'MiMo-V2.6-Flash', reasoningEffort: '' },
    );

    const store = createStore(':memory:');
    const mockExec = async (_bin, args) => {
      const cmd = args.join(' ');
      if (cmd === 'agent list') return { stdout: JSON.stringify({ result: { agents: [] } }) };
      if (cmd === 'machine list --json') {
        return {
          stdout: JSON.stringify([{ id: 'test-server', label: 'test-server', os: 'linux', enabled: true }]),
        };
      }
      if (cmd === '--machine test-server agent list') {
        return {
          stdout: JSON.stringify({
            result: {
              agents: [
                {
                  pane_id: 'wJ:p1',
                  agent: 'kimi',
                  name: 'complex-kimi',
                  cwd: '/home/python/sec_dev_ops',
                  agent_status: 'working',
                  state_change_seq: 10,
                },
              ],
            },
          }),
        };
      }
      if (cmd === '--machine test-server agent read wJ:p1 --source visible') {
        return { stdout: ` ❯ 部署验证\n  🌓 Working… · Press Ctrl+B to run in background\n${kimiPane}` };
      }
      if (cmd === '--machine test-server agent read wJ:p1 --lines 250') {
        throw new Error('agent_not_idle');
      }
      return { stdout: '{}' };
    };

    const watcher = createHerdrWatcher({
      store,
      herdrBin: 'herdr',
      host: 'Minggle-Work',
      hostOs: 'win32',
      runningKeepaliveMs: 30,
      execFileAsync: mockExec,
    });

    await watcher.pollOnce();
    const s1 = store.listSessions({ host: 'test-server' })[0];
    assert.equal(s1.meta.model, 'K3.1 PRO');
    assert.equal(s1.meta.reasoningEffort, 'high');
    assert.equal(s1.summary, '部署验证');

    await new Promise((r) => setTimeout(r, 50));
    await watcher.pollOnce();
    const s2 = store.listSessions({ host: 'test-server' })[0];
    assert.equal(s2.lastEventType, 'herdr_heartbeat');
    assert.equal(s2.meta.model, 'K3.1 PRO');
    assert.equal(s2.meta.reasoningEffort, 'high');

    store.close();
  });

  it('reconciles stuck herdr working Kimi pane to completed when visible screen shows Worked for ... done', async () => {
    const workingPane = [
      '  🌓 Working… · Press Ctrl+B to run in background',
      ' ╭──────────────────────────────────────────────────────╮',
      ' │ >                                                    │',
      ' ╰──────────────────────────────────────────────────────╯',
      ' Never Ask  K3.1 PRO thinking: high  /home/python/sec_dev_ops  master',
    ].join('\n');

    const donePane = [
      ' ● Compaction complete (770346 → 30707 tokens)',
      '  Worked for 6m 39s · done 9:02 AM',
      '  ▸ main · 1 update · 泛域名裸根域冒烟验收完成 · ctrl+n to expand',
      ' ╭──────────────────────────────────────────────────────╮',
      ' │ >                                                    │',
      ' ╰──────────────────────────────────────────────────────╯',
      ' Never Ask  K3.1 PRO thinking: high  /home/python/sec_dev_ops  master',
    ].join('\n');

    assert.equal(detectKimiPaneCompleted(workingPane, 'kimi_code'), false);
    assert.equal(detectKimiPaneCompleted(donePane, 'kimi_code'), true);
    assert.equal(detectKimiPaneCompleted(donePane, 'opencode'), false);

    let phase = 1; // 1: working, 2: stuck working in herdr but done on screen, 3: new turn seq=82 working
    const store = createStore(':memory:');
    const mockExec = async (_bin, args) => {
      const cmd = args.join(' ');
      if (cmd === 'agent list') return { stdout: JSON.stringify({ result: { agents: [] } }) };
      if (cmd === 'machine list --json') {
        return {
          stdout: JSON.stringify([{ id: 'test-server', label: 'test-server', os: 'linux', enabled: true }]),
        };
      }
      if (cmd === '--machine test-server agent list') {
        return {
          stdout: JSON.stringify({
            result: {
              agents: [
                {
                  pane_id: 'wJ:p1',
                  agent: 'kimi',
                  name: 'complex-kimi',
                  cwd: '/home/python/sec_dev_ops',
                  agent_status: 'working',
                  state_change_seq: phase === 3 ? 82 : 81,
                },
              ],
            },
          }),
        };
      }
      if (cmd === '--machine test-server agent read wJ:p1 --source visible') {
        return { stdout: phase === 2 ? donePane : workingPane };
      }
      return { stdout: '{}' };
    };

    const watcher = createHerdrWatcher({
      store,
      herdrBin: 'herdr',
      host: 'Minggle-Work',
      hostOs: 'win32',
      runningPaneCheckMs: 25,
      execFileAsync: mockExec,
    });

    // Phase 1: actively working
    await watcher.pollOnce();
    const s1 = store.listSessions({ host: 'test-server' })[0];
    assert.equal(s1.status, 'running');
    assert.equal(s1.meta.model, 'K3.1 PRO');
    assert.equal(s1.meta.reasoningEffort, 'high');

    // Phase 2: herdr stuck at working seq=81, but visible screen shows Worked for ... done
    phase = 2;
    await new Promise((r) => setTimeout(r, 40));
    const r2 = await watcher.pollOnce();
    assert.equal(r2.ingested, 1);
    const s2 = store.listSessions({ host: 'test-server' })[0];
    assert.equal(s2.status, 'completed');
    assert.equal(s2.unread, true);
    assert.equal(s2.lastEventType, 'herdr_done');

    // Subsequent poll with same seq=81 must NOT oscillate back to running
    const r2b = await watcher.pollOnce();
    assert.equal(r2b.ingested, 0);
    assert.equal(store.listSessions({ host: 'test-server' })[0].status, 'completed');

    // Phase 3: new turn starts (seq=82, screen shows Working…)
    phase = 3;
    const r3 = await watcher.pollOnce();
    assert.equal(r3.ingested, 1);
    const s3 = store.listSessions({ host: 'test-server' })[0];
    assert.equal(s3.status, 'running');
    assert.equal(s3.lastEventType, 'herdr_working');

    store.close();
  });

  it('reconciles stuck herdr working Kimi pane to error on quota/API Error and parses Never Ask plan status bar', async () => {
    const quotaErrorPane = [
      ' ❯ 只读握手测试：请仅执行 git status --short',
      "   Error: [provider.api_error] You've reached your weekly (7-day) usage limit. Your quota will reset when the current 7-day window ends.",
      '   If this persists, run `/export-debug-zip` and share the file with us for diagnosis.',
      ' ╭──────────────────────────────────────────────────────╮',
      ' │ >                                                    │',
      ' ╰──────────────────────────────────────────────────────╯',
      ' Never Ask plan  K2.8 Preview thinking: high  /home/python/sec_dev_ops  master',
      '                                                                context: 1% (1.1k/1M)',
    ].join('\n');

    assert.deepEqual(extractModelInfoFromPaneText(quotaErrorPane, 'kimi_code'), {
      model: 'K2.8 Preview',
      reasoningEffort: 'high',
    });
    assert.deepEqual(
      extractModelInfoFromPaneText(' Never Ask plan  K2.8 Preview  /home/python/sec_dev_ops  master', 'kimi_code'),
      { model: 'K2.8 Preview', reasoningEffort: '' },
    );

    const detected = detectKimiPaneState(quotaErrorPane, 'kimi_code');
    assert.equal(detected?.status, 'error');
    assert.equal(detected?.event, 'herdr_error');
    assert.match(detected?.summary || '', /\[provider\.api_error\].*usage limit/i);

    const store = createStore(':memory:');
    const mockExec = async (_bin, args) => {
      const cmd = args.join(' ');
      if (cmd === 'agent list') return { stdout: JSON.stringify({ result: { agents: [] } }) };
      if (cmd === 'machine list --json') {
        return {
          stdout: JSON.stringify([{ id: 'test-server', label: 'test-server', os: 'linux', enabled: true }]),
        };
      }
      if (cmd === '--machine test-server agent list') {
        return {
          stdout: JSON.stringify({
            result: {
              agents: [
                {
                  pane_id: 'wM:p1',
                  agent: 'kimi',
                  name: 'complex-kimi',
                  cwd: '/home/python/sec_dev_ops',
                  agent_status: 'working',
                  state_change_seq: 29,
                },
              ],
            },
          }),
        };
      }
      if (cmd === '--machine test-server agent read wM:p1 --source visible') {
        return { stdout: quotaErrorPane };
      }
      return { stdout: '{}' };
    };

    const watcher = createHerdrWatcher({
      store,
      herdrBin: 'herdr',
      host: 'Minggle-Work',
      hostOs: 'win32',
      execFileAsync: mockExec,
    });

    const r1 = await watcher.pollOnce();
    assert.equal(r1.ingested, 1);
    const s1 = store.listSessions({ host: 'test-server' })[0];
    assert.equal(s1.status, 'error');
    assert.equal(s1.unread, true);
    assert.equal(s1.lastEventType, 'herdr_error');
    assert.equal(s1.meta.model, 'K2.8 Preview');
    assert.equal(s1.meta.reasoningEffort, 'high');
    assert.match(s1.summary, /usage limit/i);

    // Next poll with unchanged seq=29 must stay error and not flip back to running
    const r2 = await watcher.pollOnce();
    assert.equal(r2.ingested, 0);
    assert.equal(store.listSessions({ host: 'test-server' })[0].status, 'error');

    store.close();
  });
});

describe('notifier-hook: remote notifier placeholders and custom registration', () => {
  it('registers built-in placeholders and skips disabled channels', async () => {
    const names = listNotifiers();
    assert.ok(names.includes('ntfy'));
    assert.ok(names.includes('bark'));
    assert.ok(names.includes('webhook'));

    const results = await dispatchRemoteNotification(
      { title: 'Done', body: 'Finished', status: 'completed' },
      {
        muted: false,
        remoteNotifiers: {
          ntfy: { enabled: false, url: 'https://ntfy.sh' },
          bark: { enabled: false, url: 'https://api.day.app' },
          webhook: { enabled: false, url: 'https://example.com/hook' },
        },
      },
    );
    assert.equal(results.length, 3);
    assert.ok(results.every((r) => r.ok && r.result.skipped === true));
  });

  it('supports custom notifier registration, mute suppression, error isolation, and webhook dispatch', async () => {
    const customCalls = [];
    registerNotifier('custom-ok', async (payload) => {
      customCalls.push(payload.title);
      return { delivered: true };
    });
    registerNotifier('custom-fail', async () => {
      throw new Error('simulated failure');
    });

    // Muted suppresses all notifiers
    const mutedRes = await dispatchRemoteNotification(
      { title: 'Muted Event' },
      { muted: true },
    );
    assert.deepEqual(mutedRes, []);
    assert.equal(customCalls.length, 0);

    // Local mock webhook server
    let receivedWebhook = null;
    const hookServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        receivedWebhook = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    const port = hookServer.address().port;
    cleanups.push(() => new Promise((resolve) => hookServer.close(resolve)));

    const res = await dispatchRemoteNotification(
      { title: 'Claude · 任务已完成', body: 'Tests passed', status: 'completed' },
      {
        muted: false,
        remoteNotifiers: {
          webhook: { enabled: true, url: `http://127.0.0.1:${port}/notify` },
        },
      },
    );

    assert.equal(customCalls.length, 1);
    const failEntry = res.find((r) => r.name === 'custom-fail');
    assert.equal(failEntry.ok, false);
    assert.match(failEntry.error, /simulated failure/);

    const webhookEntry = res.find((r) => r.name === 'webhook');
    assert.equal(webhookEntry.ok, true);
    assert.equal(webhookEntry.result.ok, true);
    assert.equal(receivedWebhook.title, 'Claude · 任务已完成');

    assert.equal(unregisterNotifier('custom-ok'), true);
    assert.equal(unregisterNotifier('custom-fail'), true);
  });
});
