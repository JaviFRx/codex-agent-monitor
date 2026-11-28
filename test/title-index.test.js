'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ActivityStore, parseTitleIndex } = require('../src/activity-store');

// Keep the real ~/.gemini out of the stores these tests build.
process.env.CODEX_AGENT_MONITOR_ANTIGRAVITY_DIR = path.join(os.tmpdir(), 'codex-monitor-no-antigravity');

const now = Date.parse('2026-10-07T12:00:00Z');
const row = (type, payload) => JSON.stringify({ timestamp: '2026-10-07T11:59:00Z', type, payload });
const titleRow = (title, updatedAt) => JSON.stringify({ id: 'thread-1', thread_name: title, updated_at: updatedAt });

test('title index selects the latest rename and ignores incomplete writes', () => {
  const titles = parseTitleIndex([
    titleRow('Original', '2026-10-07T10:00:00Z'),
    titleRow('Nombre personalizado', '2026-10-07T11:00:00Z'),
    titleRow('Older', '2026-10-07T09:00:00Z'),
    '{"id":"thread-1","thread_name":',
  ].join('\n'));
  assert.equal(titles.get('thread-1').title, 'Nombre personalizado');
});

test('a rename updates a retained chat, survives restart and index loss, with task fallback', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-title-test-'));
  const sessionsDir = path.join(directory, 'sessions');
  const indexPath = path.join(directory, 'session_index.jsonl');
  fs.mkdirSync(sessionsDir);
  const rollout = path.join(sessionsDir, 'thread.jsonl');
  fs.writeFileSync(rollout, [
    row('session_meta', { id: 'thread-1', cwd: directory, thread_source: 'user' }),
    row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Resolver la tarea' }] }),
    row('event_msg', { type: 'task_started', turn_id: 'turn-1' }),
  ].join('\n'));
  fs.utimesSync(rollout, new Date(now), new Date(now));
  const memory = new Map();
  const storage = {
    get(key) { return structuredClone(memory.get(key)); },
    async update(key, value) { memory.set(key, structuredClone(value)); },
  };
  const createStore = () => new ActivityStore({ sessionsDir, indexPath, workspaceRoots: [directory], now: () => now, storage });
  try {
    let store = createStore();
    await store.refresh();
    assert.equal(store.getSnapshot().agents[0].title, 'Resolver la tarea');
    store.dispose();

    fs.writeFileSync(indexPath, titleRow('Título original', '2026-10-07T11:00:00Z'));
    fs.utimesSync(indexPath, new Date(now), new Date(now));
    store = createStore();
    await store.refresh();
    assert.equal(store.getSnapshot().agents[0].title, 'Título original');

    fs.writeFileSync(indexPath, titleRow('Título cambiado', '2026-10-07T11:30:00Z'));
    fs.utimesSync(indexPath, new Date(now + 1000), new Date(now + 1000));
    await store.refresh();
    assert.equal(store.getSnapshot().agents[0].title, 'Título cambiado');
    store.dispose();

    fs.unlinkSync(indexPath);
    store = createStore();
    await store.refresh();
    assert.equal(store.getSnapshot().agents[0].title, 'Título cambiado');
    store.dispose();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
