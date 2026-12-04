'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { parseRollout, parseClaudeSession, buildSnapshot, buildSnapshotAsync, ActivityStore } = require('../src/activity-store');

// Keep the real ~/.claude and ~/.gemini out of every store these tests build.
process.env.CLAUDE_CONFIG_DIR = path.join(os.tmpdir(), 'codex-monitor-no-claude');
process.env.CODEX_AGENT_MONITOR_ANTIGRAVITY_DIR = path.join(os.tmpdir(), 'codex-monitor-no-antigravity');

const now = Date.parse('2026-10-07T12:00:00.000Z');
const row = (type, payload, timestamp = '2026-10-07T11:59:00.000Z') => JSON.stringify({ type, payload, timestamp });
const meta = (id, cwd, parentId) => row('session_meta', {
  id, cwd,
  source: parentId ? { subagent: { thread_spawn: { parent_thread_id: parentId, agent_nickname: 'reviewer' } } } : {}
});
const user = (task) => row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: task }] });
const started = (turn) => row('event_msg', { type: 'task_started', turn_id: turn });
const completed = (turn) => row('event_msg', { type: 'task_complete', turn_id: turn });

test('latest turn wins, completed turns are recognized, and incomplete JSONL tails are ignored', () => {
  const content = [
    meta('agent-1', 'E:\\CodeAdventur'), user('Payload: Revisar parser'),
    started('one'), completed('one'), started('two'),
    '{"type":"event_msg","payload":'
  ].join('\n');
  const agent = parseRollout(content, 'session.jsonl', now - 60000);
  assert.equal(agent.status, 'running');
  assert.equal(agent.task, 'Revisar parser');
  assert.equal(agent.updatedAt, Date.parse('2026-10-07T11:59:00.000Z'));
  const finished = parseRollout(content + '\n' + completed('two'), 'session.jsonl', now);
  assert.equal(finished.status, 'completed');
});

test('a subagent with inherited parent metadata cannot replace the parent chat', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-inherited-'));
  try {
    const parentMeta = row('session_meta', { id: 'parent', session_id: 'parent', cwd: 'E:\\ModelSolid', thread_source: 'user', source: 'vscode' });
    const childMeta = row('session_meta', {
      id: 'child', session_id: 'parent', cwd: 'E:\\ModelSolid', thread_source: 'subagent',
      parent_thread_id: 'parent', source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } }
    });
    const parentFile = path.join(directory, 'parent.jsonl');
    const childFile = path.join(directory, 'child.jsonl');
    fs.writeFileSync(parentFile, [parentMeta, started('parent-turn')].join('\n'));
    fs.writeFileSync(childFile, [childMeta, parentMeta, started('child-turn'),
      row('event_msg', { type: 'turn_aborted', turn_id: 'child-turn' })].join('\n'));
    fs.utimesSync(childFile, new Date(now - 120000), new Date(now - 120000));
    fs.utimesSync(parentFile, new Date(now - 60000), new Date(now - 60000));
    assert.equal(parseRollout(fs.readFileSync(childFile, 'utf8'), childFile, now), null);
    const snapshot = buildSnapshot({ sessionsDir: directory, now });
    assert.deepEqual(snapshot.agents.map(({ id, status }) => ({ id, status })), [
      { id: 'parent', status: 'running' }
    ]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the first session metadata remains authoritative when inherited history contains another thread', () => {
  const content = [
    row('session_meta', { id: 'actual-root', cwd: 'E:\\CodeAdventur', thread_source: 'user' }),
    row('session_meta', { id: 'copied-root', cwd: 'E:\\ModelSolid', thread_source: 'user' }),
    started('actual-turn')
  ].join('\n');
  const parsed = parseRollout(content, 'actual-root.jsonl', now);
  assert.equal(parsed.id, 'actual-root');
  assert.equal(parsed.cwd, 'E:\\CodeAdventur');
});

test('duplicate root rollouts retain the latest event with either file mtime order', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-duplicate-'));
  let store;
  try {
    const oldFile = path.join(directory, 'older-event.jsonl');
    const newFile = path.join(directory, 'newer-event.jsonl');
    fs.writeFileSync(oldFile, [meta('root', 'E:\\CodeAdventur'),
      row('event_msg', { type: 'task_started', turn_id: 'old' }, new Date(now - 300000).toISOString()),
      row('event_msg', { type: 'task_complete', turn_id: 'old' }, new Date(now - 240000).toISOString())].join('\n'));
    fs.writeFileSync(newFile, [meta('root', 'E:\\CodeAdventur'),
      row('event_msg', { type: 'task_started', turn_id: 'new' }, new Date(now - 60000).toISOString())].join('\n'));
    for (const [oldMtime, newMtime] of [[-180000, -120000], [-120000, -180000]]) {
      fs.utimesSync(oldFile, new Date(now + oldMtime), new Date(now + oldMtime));
      fs.utimesSync(newFile, new Date(now + newMtime), new Date(now + newMtime));
      assert.equal(buildSnapshot({ sessionsDir: directory, now }).agents[0].status, 'running');
      store = new ActivityStore({ sessionsDir: directory, now: () => now });
      await store.refresh();
      assert.equal(store.getSnapshot().agents[0].status, 'running');
      store.dispose();
      store = null;
    }
  } finally {
    store?.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a window reopening an old dismissal cannot erase another window finishing the new turn', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-windows-'));
  assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
  const values = new Map();
  const storage = { get(key) { return values.get(key); }, async update(key, value) { values.set(key, value); } };
  let clock = now;
  const options = { sessionsDir: directory, workspaceRoots: ['E:\\CodeAdventur'], storage, now: () => clock };
  const first = new ActivityStore(options);
  let second;
  let release;
  let pending;
  try {
    const file = path.join(directory, 'agent.jsonl');
    const write = (turn) => {
      fs.writeFileSync(file, [meta('agent', 'E:\\CodeAdventur'), user('Shared chat'), row('event_msg', {
        type: 'task_started', turn_id: turn
      }, new Date(clock).toISOString())].join('\n'));
      fs.utimesSync(file, new Date(clock), new Date(clock));
    };
    write('first');
    await first.refresh();
    await first.dismiss('agent');
    clock += 10000;
    write('second');

    let entered;
    const reachedPersistence = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const originalPersist = first.persist.bind(first);
    first.persist = async () => { entered(); await gate; return originalPersist(); };
    pending = first.refresh();
    await reachedPersistence;

    second = new ActivityStore(options);
    await second.refresh();
    await second.dismiss('agent');
    release();
    await pending;
    first.persist = originalPersist;
    await first.refresh();
    assert.equal(first.getSnapshot().agents.length, 0);
    const restarted = new ActivityStore(options);
    await restarted.refresh();
    assert.equal(restarted.getSnapshot().agents.length, 0);
    restarted.dispose();
  } finally {
    release?.();
    await pending;
    first.dispose();
    second?.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('storage failures are reported and a failed Acabado leaves the conversation visible', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-storage-'));
  assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
  const values = new Map();
  let fail = false;
  const storage = {
    get(key) { return values.get(key); },
    async update(key, value) {
      if (fail) throw Object.assign(new Error('Storage unavailable'), { code: 'EIO' });
      values.set(key, value);
    }
  };
  const store = new ActivityStore({ sessionsDir: directory, storage, now: () => now });
  try {
    const file = path.join(directory, 'agent.jsonl');
    fs.writeFileSync(file, [meta('agent', 'E:\\CodeAdventur'), user('Keep this chat'), started('first')].join('\n'));
    await store.refresh();
    fail = true;
    await assert.rejects(store.dismiss('agent'), /Storage unavailable/);
    assert.deepEqual(store.getSnapshot().agents.map((agent) => agent.id), ['agent']);
    fs.appendFileSync(file, '\n' + completed('first'));
    await store.refresh();
    assert.equal(store.getSnapshot().sourceStatus, 'error');
    assert.deepEqual(store.getSnapshot().agents.map((agent) => agent.id), ['agent']);
  } finally {
    store.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('renamed title survives refresh with an older native index entry', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-title-'));
  const values = new Map();
  const storage = { get: (key) => values.get(key), update: async (key, value) => values.set(key, value) };
  const indexPath = path.join(directory, 'session_index.jsonl');
  const store = new ActivityStore({ sessionsDir: directory, indexPath, storage, now: () => now });
  try {
    const id = '12345678-1234-4234-8234-123456789abc';
    fs.writeFileSync(path.join(directory, 'agent.jsonl'), [meta(id, 'E:\\CodeAdventur'), user('Original task'), started('one')].join('\n'));
    fs.writeFileSync(indexPath, JSON.stringify({ id, thread_name: 'Old name', updated_at: new Date(now - 60000).toISOString() }));
    await store.refresh();
    assert.equal(store.getSnapshot().agents[0].title, 'Old name');
    await store.setTitle(id, 'New native title');
    await store.refresh();
    assert.equal(store.getSnapshot().agents[0].title, 'New native title');
    const restarted = new ActivityStore({ sessionsDir: directory, indexPath, storage, now: () => now });
    await restarted.refresh();
    assert.equal(restarted.getSnapshot().agents[0].title, 'New native title');
    restarted.dispose();
  } finally {
    store.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('internal guardian review threads are excluded from the agent list', () => {
  const content = [
    row('session_meta', { id: 'guardian', cwd: 'E:\\CodeAdventur', thread_source: 'guardian_review', parent_thread_id: 'parent', source: { subagent: { other: 'guardian' } } }),
    started('one')
  ].join('\n');
  assert.equal(parseRollout(content, 'guardian.jsonl', now), null);
});

test('global monitor retains only principal chats, including completed roots across projects', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-roots-'));
  const sessionsDir = path.join(directory, 'sessions');
  fs.mkdirSync(sessionsDir);
  const values = new Map([['codexAgentMonitor.activity.v1', {
    retained: [
      { id: 'old-child', parentId: 'root-a', isSubagent: true, cwd: 'E:\\CodeAdventur', status: 'running', turnId: 'old', updatedAt: now - 1000 },
      { id: 'old-child-path', agentPath: '/root/helper', cwd: 'E:\\CodeAdventur', status: 'running', turnId: 'old', updatedAt: now - 1000 },
    ],
    dismissed: [],
  }]]);
  const storage = { get(key) { return values.get(key); }, async update(key, value) { values.set(key, value); } };
  let store;
  try {
    const files = [
      ['root-a', [meta('root-a', 'E:\\CodeAdventur'), user('Root A'), started('a'), completed('a')]],
      ['root-b', [meta('root-b', 'E:\\ModelSolid'), user('Root B'), started('b')]],
      ['child-a', [meta('child-a', 'E:\\CodeAdventur', 'root-a'), user('Child A'), started('ca')]],
      ['child-b', [row('session_meta', { id: 'child-b', cwd: 'E:\\ModelSolid', thread_source: 'subagent' }), user('Child B'), started('cb')]],
    ];
    for (const [name, lines] of files) {
      const file = path.join(sessionsDir, `${name}.jsonl`);
      fs.writeFileSync(file, lines.join('\n'));
      fs.utimesSync(file, new Date(now), new Date(now));
    }
    store = new ActivityStore({ sessionsDir, workspaceRoots: [], storage, now: () => now });
    await store.refresh();
    assert.deepEqual(store.getSnapshot().agents.map((agent) => agent.id).sort(), ['root-a', 'root-b']);
    assert.equal(store.getSnapshot().agents.find((agent) => agent.id === 'root-a').status, 'complete');
    assert.equal(await store.dismiss('root-a'), true);
    store.dispose();
    store = new ActivityStore({ sessionsDir, workspaceRoots: [], storage, now: () => now });
    await store.refresh();
    assert.deepEqual(store.getSnapshot().agents.map((agent) => agent.id), ['root-b']);
  } finally {
    store?.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('snapshot includes only active principal chats in the selected workspace', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-test-'));
  const resolvedRoot = path.resolve(root);
  assert.equal(path.dirname(resolvedRoot), path.resolve(os.tmpdir()));
  try {
    const sessionsDir = path.join(root, 'sessions');
    fs.mkdirSync(sessionsDir);
    const files = [
      ['parent', [meta('parent', 'E:\\CodeAdventur'), user('Main task'), started('p'), completed('p')]],
      ['child', [meta('child', 'E:\\CodeAdventur', 'parent'), user('Payload: Check the monitor'), started('c')]],
      ['active', [meta('active', 'E:\\CodeAdventur'), user('Main live chat'), started('a')]],
      ['elsewhere', [meta('elsewhere', 'E:\\OtherProject'), user('Unrelated task'), started('e')]],
      ['done', [meta('done', 'E:\\CodeAdventur'), user('Past task'), started('d'), completed('d')]]
    ];
    for (const [name, lines] of files) {
      const file = path.join(sessionsDir, `${name}.jsonl`);
      fs.writeFileSync(file, lines.join('\n'));
      fs.utimesSync(file, new Date(now), new Date(now));
    }
    const snapshot = buildSnapshot({ sessionsDir, workspaceRoots: ['E:\\CodeAdventur'], now });
    assert.equal(snapshot.sourceStatus, 'ready');
    assert.deepEqual(snapshot.agents.map((agent) => agent.id), ['active']);
    assert.deepEqual(snapshot.agents.map((agent) => agent.status), ['running']);
    assert.equal(snapshot.agents[0].task, 'Main live chat');

    const stillRunning = buildSnapshot({ sessionsDir, workspaceRoots: ['E:\\CodeAdventur'], now: now + 6 * 60000 });
    assert.equal(stillRunning.agents.find((agent) => agent.id === 'active').status, 'running');
  } finally {
    fs.rmSync(resolvedRoot, { recursive: true, force: true });
  }
});

test('concurrent open turns stay running until their own completion or cancellation', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-concurrent-'));
  const values = new Map();
  const storage = { get: (key) => values.get(key), update: async (key, value) => values.set(key, value) };
  const options = { sessionsDir: directory, workspaceRoots: [], storage, now: () => now };
  let store;
  try {
    const olderFile = path.join(directory, 'older.jsonl');
    const newerFile = path.join(directory, 'newer.jsonl');
    const olderStartedAt = new Date(now - 12 * 60000);
    const newerStartedAt = new Date(now - 60000);
    fs.writeFileSync(olderFile, [
      meta('older', 'E:\\CodeAdventur'), user('Long task'),
      row('event_msg', { type: 'task_started', turn_id: 'older-turn' }, olderStartedAt.toISOString())
    ].join('\n'));
    fs.writeFileSync(newerFile, [
      meta('newer', 'E:\\ModelSolid'), user('New task'),
      row('event_msg', { type: 'task_started', turn_id: 'newer-turn' }, newerStartedAt.toISOString())
    ].join('\n'));
    fs.utimesSync(olderFile, olderStartedAt, olderStartedAt);
    fs.utimesSync(newerFile, newerStartedAt, newerStartedAt);

    store = new ActivityStore(options);
    await store.refresh();
    assert.deepEqual(new Map(store.getSnapshot().agents.map(({ id, status }) => [id, status])),
      new Map([['newer', 'running'], ['older', 'running']]));
    store.dispose();

    store = new ActivityStore(options);
    await store.refresh();
    assert.equal(store.getSnapshot().agents.filter(({ status }) => status === 'running').length, 2);

    fs.appendFileSync(olderFile, '\n' + row('event_msg', { type: 'task_complete', turn_id: 'older-turn' }, new Date(now).toISOString()));
    await store.refresh();
    assert.equal(store.getSnapshot().agents.find(({ id }) => id === 'older').status, 'complete');
    assert.equal(store.getSnapshot().agents.find(({ id }) => id === 'newer').status, 'running');

    fs.appendFileSync(newerFile, '\n' + row('event_msg', { type: 'turn_aborted', turn_id: 'newer-turn' }, new Date(now).toISOString()));
    await store.refresh();
    assert.equal(store.getSnapshot().agents.find(({ id }) => id === 'newer').status, 'complete');
    assert.equal(await store.dismiss('older'), true);
    store.dispose();

    store = new ActivityStore(options);
    await store.refresh();
    assert.deepEqual(store.getSnapshot().agents.map(({ id, status }) => [id, status]), [['newer', 'complete']]);
  } finally {
    store?.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('missing sessions and read errors produce distinct source states', async () => {
  const absent = path.join(os.tmpdir(), `codex-monitor-absent-${process.pid}-${Date.now()}`);
  assert.equal(buildSnapshot({ sessionsDir: absent }).sourceStatus, 'unavailable');
  const store = new ActivityStore({ sessionsDir: __filename, onDidChange() {} });
  await store.refresh();
  assert.equal(store.getSnapshot().sourceStatus, 'error');
  store.dispose();
});

test('completed chats remain until dismissed, survive restart and source loss, and reopen on a new turn', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-retained-'));
  const resolvedRoot = path.resolve(root);
  assert.equal(path.dirname(resolvedRoot), path.resolve(os.tmpdir()));
  const values = new Map();
  const storage = { get(key) { return values.get(key); }, async update(key, value) { values.set(key, value); } };
  let clock = now;
  let store;
  try {
    const sessionsDir = path.join(root, 'sessions');
    fs.mkdirSync(sessionsDir);
    const file = path.join(sessionsDir, 'agent.jsonl');
    const write = (events) => {
      fs.writeFileSync(file, [meta('agent', 'E:\\CodeAdventur'), user('Payload: Retained task'), ...events].join('\n'));
      fs.utimesSync(file, new Date(clock), new Date(clock));
    };
    const options = { sessionsDir, workspaceRoots: ['E:\\CodeAdventur'], storage, now: () => clock };
    write([started('first')]);
    store = new ActivityStore(options);
    await store.refresh();
    await store.persistChain;
    assert.deepEqual(store.getSnapshot().agents.map((agent) => agent.status), ['running']);

    clock += 10000;
    write([started('first'), completed('first')]);
    await store.refresh();
    await store.persistChain;
    assert.deepEqual(store.getSnapshot().agents.map((agent) => agent.status), ['complete']);
    store.dispose();

    store = new ActivityStore(options);
    await store.refresh();
    assert.deepEqual(store.getSnapshot().agents.map((agent) => agent.id), ['agent']);
    assert.equal(await store.dismiss('agent'), true);
    assert.equal(store.getSnapshot().agents.length, 0);
    store.dispose();

    store = new ActivityStore(options);
    await store.refresh();
    assert.equal(store.getSnapshot().agents.length, 0);
    clock += 10000;
    write([started('first'), completed('first'), row('event_msg', { type: 'task_started', turn_id: 'second' }, new Date(clock).toISOString())]);
    await store.refresh();
    await store.persistChain;
    assert.deepEqual(store.getSnapshot().agents.map((agent) => agent.status), ['running']);

    store.dispose();
    store = new ActivityStore(options);
    fs.unlinkSync(file);
    fs.rmdirSync(sessionsDir);
    await store.refresh();
    assert.equal(store.getSnapshot().sourceStatus, 'unavailable');
    assert.deepEqual(store.getSnapshot().agents.map((agent) => agent.id), ['agent']);

    await new Promise((resolve) => {
      store.onDidChange = resolve;
      store.setWorkspaceRoots(['E:\\OtherProject']);
    });
    assert.equal(store.getSnapshot().agents.length, 0);
  } finally {
    store?.dispose();
    fs.rmSync(resolvedRoot, { recursive: true, force: true });
  }
});

test('Claude transcripts give engine, cwd, task, custom title over ai-title, and turn state', () => {
  const at = (minute) => `2026-10-07T11:5${minute}:00.000Z`;
  const lines = [
    { type: 'user', cwd: 'E:\CodeAdventur', promptId: 'p1', timestamp: at(0), message: { role: 'user', content: 'Revisa <system-reminder>x</system-reminder>el parser' } },
    { type: 'assistant', timestamp: at(1), message: { stop_reason: 'tool_use' } },
    { type: 'user', promptId: 'p1', timestamp: at(2), message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } },
    { type: 'ai-title', aiTitle: 'Revisión del parser' },
    { type: 'custom-title', customTitle: 'Parser' },
  ].map((value) => JSON.stringify(value));
  const file = path.join('projects', '12345678-1234-4234-8234-123456789abc.jsonl');
  const running = parseClaudeSession(lines.join('\n'), file, now);
  assert.equal(running.engine, 'claude');
  assert.equal(running.id, '12345678-1234-4234-8234-123456789abc');
  assert.equal(running.cwd, 'E:\CodeAdventur');
  assert.equal(running.task, 'Revisa el parser');
  assert.equal(running.title, 'Parser');
  assert.equal(running.status, 'running');
  const done = JSON.stringify({ type: 'assistant', timestamp: at(3), message: { stop_reason: 'end_turn' } });
  assert.equal(parseClaudeSession(lines.concat(done).join('\n'), file, now).status, 'completed');
  assert.equal(parseClaudeSession(JSON.stringify({ type: 'ai-title', aiTitle: 'x' }), file, now), null);
});

test('Claude continuations reactivate a completed turn without replacing its task', () => {
  const rows = [
    { type: 'user', uuid: 'prompt', message: { role: 'user', content: 'Revisa el parser' } },
    { type: 'assistant', message: { stop_reason: 'end_turn' } },
    { type: 'system', subtype: 'stop_hook_summary' },
  ];
  const parse = (extra) => parseClaudeSession(rows.concat(extra).map(JSON.stringify).join('\n'), 'chat.jsonl', now);
  for (const activity of [
    { type: 'api-request', timestamp: '2026-10-07T11:59:00.000Z' },
    { type: 'assistant', message: { stop_reason: 'tool_use' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use' }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } },
  ]) {
    assert.equal(parse(activity).status, 'running');
    assert.equal(parse(activity).task, 'Revisa el parser');
    assert.equal(parse([activity, { type: 'assistant', message: { stop_reason: 'end_turn' } }]).status, 'completed');
  }
  assert.equal(parse({ type: 'api-request', timestamp: '2026-10-07T11:59:00.000Z' }).updatedAt,
    Date.parse('2026-10-07T11:59:00.000Z'));
});

test('Claude parent stays running while any nested subagent works, including forked transcripts', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-claude-children-'));
  try {
    const project = path.join(directory, 'projects', 'test');
    const children = path.join(project, 'parent', 'subagents');
    fs.mkdirSync(children, { recursive: true });
    const write = (file, rows, at = now) => {
      fs.writeFileSync(file, rows.map(JSON.stringify).join('\n'));
      fs.utimesSync(file, new Date(at), new Date(at));
    };
    write(path.join(project, 'parent.jsonl'), [
      { type: 'user', uuid: 'prompt', message: { role: 'user', content: 'Catalogos' } },
      { type: 'assistant', message: { stop_reason: 'end_turn' } },
    ]);
    const working = [
      { type: 'fork-context-ref' },
      { type: 'assistant', isSidechain: true, message: { stop_reason: 'tool_use' } },
    ];
    const done = { type: 'assistant', isSidechain: true, message: { stop_reason: 'end_turn' } };
    const first = path.join(children, 'agent-one.jsonl');
    const second = path.join(children, 'agent-two.jsonl');
    write(first, working);
    write(second, working.concat(done));
    const cache = new Map();
    const snapshot = () => buildSnapshotAsync({ sessionsDir: path.join(directory, 'missing'), claudeDir: path.join(directory, 'projects'), now, cache });
    let result = await snapshot();
    assert.equal(result.agents.length, 1);
    assert.equal(result.agents[0].id, 'parent');
    assert.equal(result.agents[0].status, 'running');
    assert.equal(result.agents[0].task, 'Catalogos');
    write(first, working.concat(done));
    assert.equal((await snapshot()).agents.length, 0);
    write(first, working, now - 31 * 60 * 1000);
    assert.equal((await snapshot()).agents.length, 0);
    write(first, working);
    assert.equal((await snapshot()).agents[0].status, 'running');
    fs.unlinkSync(first);
    assert.equal((await snapshot()).agents.length, 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('Claude questions wait for an answer and resume after the tool result', () => {
  const rows = [
    { type: 'user', uuid: 'prompt', message: { role: 'user', content: 'Elige mejoras' } },
    { type: 'assistant', message: { stop_reason: 'tool_use', content: [
      { type: 'tool_use', id: 'question', name: 'AskUserQuestion', input: { questions: [] } },
    ] } },
  ];
  const parse = (extra = []) => parseClaudeSession(rows.concat(extra).map(JSON.stringify).join('\n'), 'chat.jsonl', now);
  assert.equal(parse().status, 'waiting');
  assert.equal(parse([{ type: 'system', subtype: 'turn_duration' }]).status, 'waiting');
  assert.equal(parse([{ type: 'user', message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'question', content: 'Simetria' },
  ] } }]).status, 'running');
  assert.equal(parse([{ type: 'user', message: { role: 'user', content: '[Request interrupted by user]' } }]).status, 'aborted');
  assert.equal(parse([{ type: 'assistant', message: { stop_reason: 'end_turn' } }]).status, 'completed');
});

test('Codex input requests wait until their matching response, then resume', () => {
  const events = [meta('chat', 'E:\\Project'), started('one'),
    row('response_item', { type: 'function_call', name: 'request_user_input', call_id: 'q1' })];
  const parse = (extra = []) => parseRollout(events.concat(extra).join('\n'), 'chat.jsonl', now);
  assert.equal(parse().status, 'waiting');
  assert.equal(parse([row('response_item', { type: 'function_call_output', call_id: 'other', output: '{}' })]).status, 'waiting');
  assert.equal(parse([row('response_item', { type: 'function_call_output', call_id: 'q1', output: '{}' })]).status, 'running');
  assert.equal(parse([completed('one')]).status, 'completed');
  assert.equal(parse([started('two')]).status, 'running');
});

test('Claude plan approval remains waiting in the store and resumes after approval', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-waiting-'));
  let store;
  try {
    const project = path.join(directory, 'projects', 'test');
    fs.mkdirSync(project, { recursive: true });
    const file = path.join(project, 'chat.jsonl');
    const rows = [
      { type: 'user', uuid: 'prompt', message: { role: 'user', content: 'Plan' } },
      { type: 'assistant', message: { stop_reason: 'tool_use', content: [
        { type: 'tool_use', id: 'plan', name: 'ExitPlanMode', input: {} },
      ] } },
    ];
    fs.writeFileSync(file, rows.map(JSON.stringify).join('\n'));
    store = new ActivityStore({ sessionsDir: path.join(directory, 'missing'), claudeDir: path.join(directory, 'projects'), now: () => now });
    await store.refresh();
    assert.equal(store.getSnapshot().agents[0].status, 'waiting');
    fs.appendFileSync(file, '\n' + JSON.stringify({ type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'plan', content: 'Approved' },
    ] } }));
    await store.refresh();
    assert.equal(store.getSnapshot().agents[0].status, 'running');
  } finally {
    store?.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
