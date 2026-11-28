'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { ActivityStore, parseAntigravitySummary } = require('../src/activity-store');
const { readAntigravitySummaries, setAntigravityThreadName } = require('../src/antigravity');

// Keep the real ~/.claude out of every store these tests build.
process.env.CLAUDE_CONFIG_DIR = path.join(os.tmpdir(), 'codex-monitor-no-claude');

let sqlite;
try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
const needsSqlite = { skip: sqlite ? false : 'node:sqlite is not available in this Node' };

const THREAD_ID = '12345678-1234-4234-8234-123456789abc';
const now = Date.parse('2026-10-07T12:00:00.000Z');
// The form Antigravity writes: "2026-10-07 12:00:00.0000000+00:00".
const goTime = (ms) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '0000+00:00');
const resolved = (folder) => path.resolve(folder).toLowerCase();
const summary = (values) => ({
  conversation_id: THREAD_ID, title: 'Revisión del proyecto', preview: 'Revisión del proyecto', step_count: 12,
  last_modified_time: goTime(now - 60000), workspace_uris: '[]', status: 'CASCADE_RUN_STATUS_IDLE',
  parent_conversation_id: '', nesting_depth: 0, not_fully_idle: 0, last_user_input_time: goTime(now - 120000), ...values
});

function withDatabase(directory, action) {
  const db = new sqlite.DatabaseSync(path.join(directory, 'conversation_summaries.db'));
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT '', preview text NOT NULL DEFAULT '',
      step_count integer NOT NULL DEFAULT 0, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT '', parent_conversation_id text NOT NULL DEFAULT '',
      nesting_depth integer NOT NULL DEFAULT 0, not_fully_idle numeric NOT NULL DEFAULT false,
      last_user_input_time datetime)`);
    return action(db);
  } finally {
    db.close();
  }
}

function saveSummary(directory, values) {
  const row = summary(values);
  const columns = Object.keys(row);
  withDatabase(directory, (db) => db.prepare(
    `INSERT OR REPLACE INTO conversation_summaries (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
  ).run(...columns.map((column) => row[column])));
}

test('an Antigravity summary gives engine, folder, title, turn and run state', () => {
  const folder = path.join(os.tmpdir(), 'codex-monitor-gemini-folder');
  const other = path.join(os.tmpdir(), 'codex-monitor-gemini-other');
  const uris = JSON.stringify([pathToFileURL(other).href, pathToFileURL(folder).href, 'vscode-remote://ssh/elsewhere']);
  const running = parseAntigravitySummary(summary({ status: 'CASCADE_RUN_STATUS_RUNNING', workspace_uris: uris }), [resolved(folder)]);
  assert.equal(running.id, THREAD_ID);
  assert.equal(running.engine, 'antigravity');
  assert.equal(running.cwd, folder);
  assert.equal(running.title, 'Revisión del proyecto');
  assert.equal(running.task, '');
  assert.equal(running.status, 'running');
  assert.equal(running.turnId, goTime(now - 120000));
  assert.equal(running.updatedAt, now - 60000);
  assert.equal(parseAntigravitySummary(summary({ workspace_uris: uris })).cwd, other);

  assert.equal(parseAntigravitySummary(summary({ status: 'CASCADE_RUN_STATUS_CANCELING' })).status, 'running');
  assert.equal(parseAntigravitySummary(summary({})).status, 'completed');
  const empty = parseAntigravitySummary(summary({ step_count: 0, title: '', preview: 'Arregla el login', workspace_uris: 'not json' }));
  assert.equal(empty.status, 'idle');
  assert.equal(empty.task, 'Arregla el login');
  assert.equal(empty.cwd, '');

  // Antigravity marks a chat idle while what it started keeps working.
  assert.equal(parseAntigravitySummary(summary({ not_fully_idle: 1 })).status, 'running');
  const delegating = parseAntigravitySummary(summary({}), [], { running: true, updatedAt: now });
  assert.equal(delegating.status, 'running');
  assert.equal(delegating.updatedAt, now);
  assert.equal(parseAntigravitySummary(summary({}), [], { running: false, updatedAt: now - 90000 }).updatedAt, now - 60000);

  assert.equal(parseAntigravitySummary(summary({ parent_conversation_id: 'parent' })), null);
  assert.equal(parseAntigravitySummary(summary({ nesting_depth: 1 })), null);
  assert.equal(parseAntigravitySummary(summary({ conversation_id: '' })), null);
});

test('Antigravity times keep their precision and its empty time is not a date', () => {
  const at = (value) => parseAntigravitySummary(summary({ last_modified_time: value })).updatedAt;
  assert.equal(at('2026-11-28 09:12:34.77384+00:00'), Date.parse('2026-11-28T09:12:34.773Z'));
  assert.equal(at('2026-11-28 10:12:34+01:00'), Date.parse('2026-11-28T09:12:34.000Z'));
  assert.equal(at('0001-01-01 00:00:00+00:00'), 0);
  assert.equal(at(''), 0);
  assert.equal(parseAntigravitySummary(summary({ last_user_input_time: null })).turnId, null);
});

test('a folder URI with an encoded drive colon maps to the Windows path', { skip: process.platform !== 'win32' }, () => {
  const parsed = parseAntigravitySummary(summary({ workspace_uris: '["file:///e%3A/CodeAdventur"]' }), ['e:\\codeadventur']);
  assert.equal(parsed.cwd, 'e:\\CodeAdventur');
});

test('Gemini chats of this project follow their turns like the other engines', needsSqlite, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-gemini-'));
  const folder = path.join(root, 'project');
  const antigravityDir = path.join(root, 'antigravity');
  fs.mkdirSync(antigravityDir);
  const here = JSON.stringify([pathToFileURL(folder).href]);
  const elsewhere = JSON.stringify([pathToFileURL(path.join(root, 'other')).href]);
  const values = new Map();
  const storage = { get: (key) => values.get(key), update: async (key, value) => values.set(key, value) };
  let clock = now;
  const options = {
    sessionsDir: path.join(root, 'no-codex'), claudeDir: null, antigravityDir,
    workspaceRoots: [folder], storage, now: () => clock
  };
  let store;
  try {
    saveSummary(antigravityDir, { status: 'CASCADE_RUN_STATUS_RUNNING', workspace_uris: here });
    saveSummary(antigravityDir, { conversation_id: 'other-project', status: 'CASCADE_RUN_STATUS_RUNNING', workspace_uris: elsewhere });
    saveSummary(antigravityDir, { conversation_id: 'subagent', status: 'CASCADE_RUN_STATUS_RUNNING', workspace_uris: here, parent_conversation_id: THREAD_ID, nesting_depth: 1 });
    saveSummary(antigravityDir, { conversation_id: 'last-week', workspace_uris: here, last_modified_time: goTime(now - 7 * 24 * 60 * 60 * 1000) });

    store = new ActivityStore(options);
    await store.refresh();
    assert.equal(store.getSnapshot().sourceStatus, 'ready');
    assert.equal(store.getSnapshot().sourceNote, undefined);
    assert.deepEqual(store.getSnapshot().agents.map(({ id, engine, status, title, task }) => ({ id, engine, status, title, task })), [
      { id: THREAD_ID, engine: 'antigravity', status: 'running', title: 'Revisión del proyecto', task: 'Sesión Gemini' }
    ]);

    clock += 10000;
    saveSummary(antigravityDir, { workspace_uris: here, last_modified_time: goTime(clock) });
    saveSummary(antigravityDir, { conversation_id: 'subagent', workspace_uris: here, parent_conversation_id: THREAD_ID, nesting_depth: 1, last_modified_time: goTime(clock) });
    await store.refresh();
    assert.equal(store.getSnapshot().agents[0].status, 'complete');
    assert.equal(store.getSnapshot().agents[0].unread, true);
    await store.markSeen(THREAD_ID);
    assert.equal(store.getSnapshot().agents[0].unread, false);
    assert.equal(await store.dismiss(THREAD_ID), true);
    await store.refresh();
    assert.equal(store.getSnapshot().agents.length, 0);

    clock += 10000;
    saveSummary(antigravityDir, {
      status: 'CASCADE_RUN_STATUS_RUNNING', workspace_uris: here, title: 'Revisión y despliegue',
      last_modified_time: goTime(clock), last_user_input_time: goTime(clock)
    });
    await store.refresh();
    assert.deepEqual(store.getSnapshot().agents.map(({ status, title }) => ({ status, title })), [
      { status: 'running', title: 'Revisión y despliegue' }
    ]);

    // A backend killed mid-turn never clears its run state.
    clock += 31 * 60 * 1000;
    await store.refresh();
    assert.equal(store.getSnapshot().agents[0].status, 'complete');
  } finally {
    store?.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a Gemini chat stays in progress while a subagent it started is still working', needsSqlite, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-gemini-subagents-'));
  const folder = path.join(root, 'project');
  const antigravityDir = path.join(root, 'antigravity');
  fs.mkdirSync(antigravityDir);
  const here = JSON.stringify([pathToFileURL(folder).href]);
  const RUNNING = 'CASCADE_RUN_STATUS_RUNNING';
  let clock = now;
  const chat = (values) => saveSummary(antigravityDir, { workspace_uris: here, ...values });
  const subagent = (id, parent, depth, values) => saveSummary(antigravityDir, {
    conversation_id: id, title: '', preview: '', workspace_uris: here, parent_conversation_id: parent, nesting_depth: depth, ...values
  });
  const listed = () => store.getSnapshot().agents.map(({ id, status, unread, updatedAt }) => ({ id, status, unread, updatedAt }));
  let store;
  try {
    // The chat delegated: its own row is idle and stops moving; only the subagent keeps writing.
    chat({ not_fully_idle: 1, last_modified_time: goTime(clock) });
    subagent('implementer', THREAD_ID, 1, { status: RUNNING, not_fully_idle: 1, last_modified_time: goTime(clock) });
    store = new ActivityStore({ sessionsDir: path.join(root, 'no-codex'), claudeDir: null, antigravityDir, workspaceRoots: [folder], now: () => clock });
    await store.refresh();
    assert.deepEqual(listed(), [{ id: THREAD_ID, status: 'running', unread: false, updatedAt: new Date(clock).toISOString() }]);

    // Long subagent work: its writes keep the turn open though the chat's row is 40 minutes old.
    clock += 40 * 60 * 1000;
    subagent('implementer', THREAD_ID, 1, { status: RUNNING, not_fully_idle: 1, last_modified_time: goTime(clock - 60000) });
    await store.refresh();
    assert.deepEqual(listed(), [{ id: THREAD_ID, status: 'running', unread: false, updatedAt: new Date(clock - 60000).toISOString() }]);

    // A subagent of the subagent counts for the chat at the top, also without the chat's own flag.
    clock += 10000;
    chat({ last_modified_time: goTime(now) });
    subagent('implementer', THREAD_ID, 1, { last_modified_time: goTime(clock) });
    subagent('reviewer', 'implementer', 2, { status: RUNNING, last_modified_time: goTime(clock) });
    await store.refresh();
    assert.equal(listed()[0].status, 'running');

    clock += 10000;
    chat({ last_modified_time: goTime(clock) });
    subagent('reviewer', 'implementer', 2, { last_modified_time: goTime(clock) });
    await store.refresh();
    assert.deepEqual(listed(), [{ id: THREAD_ID, status: 'complete', unread: true, updatedAt: new Date(clock).toISOString() }]);

    // A subagent killed mid-run keeps its state and the chat its flag; neither holds the turn open for good.
    clock += 10000;
    chat({ not_fully_idle: 1, last_modified_time: goTime(clock), last_user_input_time: goTime(clock) });
    subagent('implementer', THREAD_ID, 1, { status: RUNNING, not_fully_idle: 1, last_modified_time: goTime(clock) });
    await store.refresh();
    assert.equal(listed()[0].status, 'running');
    clock += 31 * 60 * 1000;
    await store.refresh();
    assert.equal(listed()[0].status, 'complete');

    // The dead subagent's state does not reopen the chat's later turns.
    chat({ last_modified_time: goTime(clock), last_user_input_time: goTime(clock) });
    await store.refresh();
    assert.equal(listed()[0].status, 'complete');
  } finally {
    store?.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an unreadable Antigravity database leaves the other engines listed and says why', needsSqlite, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-gemini-broken-'));
  const sessionsDir = path.join(root, 'sessions');
  const antigravityDir = path.join(root, 'antigravity');
  fs.mkdirSync(sessionsDir);
  fs.mkdirSync(antigravityDir);
  let store;
  try {
    fs.writeFileSync(path.join(antigravityDir, 'conversation_summaries.db'), 'this is not a database');
    fs.writeFileSync(path.join(sessionsDir, 'codex.jsonl'), [
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-chat', cwd: root } }),
      JSON.stringify({ type: 'event_msg', timestamp: new Date(now).toISOString(), payload: { type: 'task_started', turn_id: 'one' } })
    ].join('\n'));
    fs.utimesSync(path.join(sessionsDir, 'codex.jsonl'), new Date(now), new Date(now));
    store = new ActivityStore({ sessionsDir, claudeDir: null, antigravityDir, workspaceRoots: [root], now: () => now });
    await store.refresh();
    assert.equal(store.getSnapshot().sourceStatus, 'ready');
    assert.deepEqual(store.getSnapshot().agents.map((agent) => agent.id), ['codex-chat']);
    assert.match(store.getSnapshot().sourceNote, /^Gemini: /);

    assert.deepEqual(await readAntigravitySummaries(path.join(root, 'absent')), { available: false, rows: [] });
    const withoutSqlite = await readAntigravitySummaries(antigravityDir, {}, null);
    assert.equal(withoutSqlite.available, false);
    assert.match(withoutSqlite.note, /^Gemini: /);
  } finally {
    store?.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a Gemini rename goes to the running local backend with its token and skips stale ones', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-gemini-rename-'));
  const daemonDir = path.join(root, 'daemon');
  fs.mkdirSync(daemonDir);
  const hub = (port, values, mtime) => {
    const file = path.join(daemonDir, `hub_${port}.json`);
    fs.writeFileSync(file, JSON.stringify({ pid: 1, httpPort: port, csrfToken: `token-${port}`, ...values }));
    fs.utimesSync(file, new Date(mtime), new Date(mtime));
  };
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, token: init.headers['x-antigravity-csrf-token'], body: JSON.parse(init.body), method: init.method });
    if (url.startsWith('http://127.0.0.1:5001/')) throw new TypeError('fetch failed');
    return { ok: url.startsWith('http://127.0.0.1:5002/'), status: 404 };
  };
  try {
    await assert.rejects(setAntigravityThreadName(root, THREAD_ID, 'Nombre', { fetchImpl }), /no está en ejecución/);
    hub(5001, {}, now);
    hub(5002, {}, now - 60000);
    hub(5003, { httpPort: 'evil.example:80' }, now + 60000);
    hub(5004, { csrfToken: '' }, now + 60000);
    fs.writeFileSync(path.join(daemonDir, 'hub_5005.json'), '{"httpPort":');
    assert.equal(await setAntigravityThreadName(root, THREAD_ID, 'Nuevo nombre', { fetchImpl }), 'Nuevo nombre');
    assert.deepEqual(requests, [
      { url: 'http://127.0.0.1:5001/product.v1.ConversationService/UpdateConversation', token: 'token-5001', method: 'POST',
        body: { conversationId: THREAD_ID, annotations: { title: 'Nuevo nombre' } } },
      { url: 'http://127.0.0.1:5002/product.v1.ConversationService/UpdateConversation', token: 'token-5002', method: 'POST',
        body: { conversationId: THREAD_ID, annotations: { title: 'Nuevo nombre' } } }
    ]);

    fs.rmSync(path.join(daemonDir, 'hub_5002.json'));
    hub(5006, {}, now);
    await assert.rejects(setAntigravityThreadName(root, THREAD_ID, 'Otro', { fetchImpl }), /rechazó el nuevo nombre \(404\)/);
    await assert.rejects(setAntigravityThreadName(root, '../other', 'Otro', { fetchImpl }), /inválido/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
