'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

// No test here may reach this machine's real credentials or services: every reader gets a
// temporary folder and a stand-in fetch, and the default Claude folder points nowhere.
process.env.CLAUDE_CONFIG_DIR = path.join(os.tmpdir(), 'codex-monitor-no-claude');

const { readCodexUsage, readClaudeUsage, readGeminiUsage, describeUsage, timeLeft } = require('../src/usage');
const { UsageBar } = require('../src/usage-bar');

const now = Date.parse('2026-10-07T12:00:00.000Z');
const HOUR = 3600000;
const DAY = 24 * HOUR;
const tokenCount = (at, rateLimits) => JSON.stringify({
  timestamp: new Date(at).toISOString(), type: 'event_msg', payload: { type: 'token_count', info: {}, rate_limits: rateLimits }
});

function writeRollout(sessionsDir, name, mtime, lines) {
  const directory = path.join(sessionsDir, '2026', '10', '07');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, name);
  fs.writeFileSync(file, lines.join('\n'));
  fs.utimesSync(file, new Date(mtime), new Date(mtime));
}

test('Codex usage is the newest limits record of the latest sessions, read from local files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-usage-'));
  const sessionsDir = path.join(root, 'sessions');
  try {
    assert.deepEqual(await readCodexUsage(sessionsDir, { now }), { state: 'absent' });

    writeRollout(sessionsDir, 'rollout-without-limits.jsonl', now - 30000, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'a' } })
    ]);
    assert.deepEqual(await readCodexUsage(sessionsDir, { now }), { state: 'absent' });

    writeRollout(sessionsDir, 'rollout-older.jsonl', now - 2 * HOUR, [
      tokenCount(now - 2 * HOUR, {
        primary: { used_percent: 40, window_minutes: 300, resets_in_seconds: 3 * 3600 },
        secondary: { used_percent: 70.4, window_minutes: 10080, resets_at: (now + 4 * DAY) / 1000 }
      })
    ]);
    assert.deepEqual(await readCodexUsage(sessionsDir, { now }), { state: 'ok', limits: [
      { window: 'session', label: 'Sesión (5 h)', percent: 40, resetsAt: now + HOUR },
      { window: 'week', label: 'Semanal', percent: 70, resetsAt: now + 4 * DAY }
    ] });

    writeRollout(sessionsDir, 'rollout-newer.jsonl', now - 60000, [
      tokenCount(now - 10 * 60000, { primary: { used_percent: 97, window_minutes: 10080, resets_at: (now + 3 * DAY) / 1000 }, secondary: null }),
      tokenCount(now - 60000, { primary: { used_percent: 98, window_minutes: 10080, resets_at: (now + 3 * DAY) / 1000 }, secondary: null }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', content: 'the word "rate_limits" inside a message' } }),
      tokenCount(now - 30000, { primary: null, secondary: null }),
      '{"type":"event_msg","payload":{"type":"token_count","rate_limits":'
    ]);
    assert.deepEqual(await readCodexUsage(sessionsDir, { now }), { state: 'ok', limits: [
      { window: 'week', label: 'Semanal', percent: 98, resetsAt: now + 3 * DAY }
    ] });

    // Once the window has restarted, the old figure no longer counts.
    assert.deepEqual((await readCodexUsage(sessionsDir, { now: now + 4 * DAY })).limits, [
      { window: 'week', label: 'Semanal', percent: 0, resetsAt: null }
    ]);
    assert.deepEqual(await readCodexUsage(sessionsDir, { now: now + 30 * DAY }), { state: 'absent' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex usage looks past recent sessions without limits, and stops once no older one can be newer', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-usage-'));
  const sessionsDir = path.join(root, 'sessions');
  const cache = new Map();
  try {
    writeRollout(sessionsDir, 'rollout-with-limits.jsonl', now - 3 * HOUR, [
      tokenCount(now - 3 * HOUR, { primary: { used_percent: 78, window_minutes: 10080, resets_at: (now + 2 * DAY) / 1000 }, secondary: null })
    ]);
    // Imported or resumed chats changed later, whose records carry no limits.
    for (let index = 0; index < 5; index++) {
      writeRollout(sessionsDir, `rollout-imported-${index}.jsonl`, now - (index + 1) * 60000, [
        tokenCount(now - (index + 1) * 60000, null)
      ]);
    }
    writeRollout(sessionsDir, 'rollout-older-limits.jsonl', now - 5 * HOUR, [
      tokenCount(now - 5 * HOUR, { primary: { used_percent: 50, window_minutes: 10080, resets_at: (now + 2 * DAY) / 1000 }, secondary: null })
    ]);
    const expected = { state: 'ok', limits: [{ window: 'week', label: 'Semanal', percent: 78, resetsAt: now + 2 * DAY }] };
    assert.deepEqual(await readCodexUsage(sessionsDir, { now, cache }), expected);
    // The file older than the record found is never opened.
    assert.equal(cache.has(path.join(sessionsDir, '2026', '10', '07', 'rollout-older-limits.jsonl')), false);
    assert.equal(cache.size, 6);
    // A second read answers from the cache.
    assert.deepEqual(await readCodexUsage(sessionsDir, { now, cache }), expected);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('with the Codex extension, Codex usage is asked live to its app-server', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-usage-live-'));
  const sessionsDir = path.join(root, 'sessions');
  const requests = [];
  let answer;
  const request = async (executable, method, params, options) => {
    requests.push({ executable, method, params, task: options.task });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const resetsAt = (now + 21 * HOUR) / 1000;
  const bucket = (limitId, limitName, primary, secondary = null) => ({ limitId, limitName, primary, secondary, credits: null, planType: 'prolite' });
  try {
    // Codex has never run on this machine: nothing to ask.
    assert.deepEqual(await readCodexUsage(sessionsDir, { now, executable: 'codex.exe', request }), { state: 'absent' });
    assert.equal(requests.length, 0);
    // A session file with an old figure, which the live answer must win over.
    writeRollout(sessionsDir, 'rollout-old.jsonl', now - DAY, [
      tokenCount(now - DAY, { primary: { used_percent: 78, window_minutes: 10080, resets_at: resetsAt }, secondary: null })
    ]);

    answer = {
      rateLimits: bucket('codex', null, { usedPercent: 100, windowDurationMins: 10080, resetsAt }),
      rateLimitsByLimitId: {
        spark: bucket('spark', 'GPT Spark', { usedPercent: 12.4, windowDurationMins: 300, resetsAt: (now + HOUR) / 1000 }),
        codex: bucket('codex', null, { usedPercent: 100, windowDurationMins: 10080, resetsAt })
      }
    };
    assert.deepEqual(await readCodexUsage(sessionsDir, { now, executable: 'codex.exe', request }), { state: 'ok', limits: [
      { window: 'week', label: 'Semanal', percent: 100, resetsAt: now + 21 * HOUR },
      { window: 'other', label: 'GPT Spark · Sesión (5 h)', percent: 12, resetsAt: now + HOUR }
    ] });
    assert.deepEqual(requests, [{ executable: 'codex.exe', method: 'account/rateLimits/read', params: undefined, task: 'consultar el uso' }]);

    // Without the per-limit view, the single bucket is used.
    answer = { rateLimits: bucket('codex', null, { usedPercent: 40, windowDurationMins: 300, resetsAt: (now + HOUR) / 1000 }, { usedPercent: 70, windowDurationMins: 10080, resetsAt }) };
    assert.deepEqual((await readCodexUsage(sessionsDir, { now, executable: 'codex.exe', request })).limits, [
      { window: 'session', label: 'Sesión (5 h)', percent: 40, resetsAt: now + HOUR },
      { window: 'week', label: 'Semanal', percent: 70, resetsAt: now + 21 * HOUR }
    ]);

    answer = { rateLimits: null, rateLimitsByLimitId: null };
    assert.deepEqual(await readCodexUsage(sessionsDir, { now, executable: 'codex.exe', request }), { state: 'error', message: 'Codex no devolvió límites de uso.' });
    answer = new Error('Codex no pudo consultar el uso: not signed in');
    assert.deepEqual(await readCodexUsage(sessionsDir, { now, executable: 'codex.exe', request }), { state: 'error', message: 'Codex no pudo consultar el uso: not signed in' });

    // Without the Codex extension, the session files are all there is.
    assert.deepEqual((await readCodexUsage(sessionsDir, { now, request })).limits, [
      { window: 'week', label: 'Semanal', percent: 78, resetsAt: now + 21 * HOUR }
    ]);
    assert.equal(requests.length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Claude usage sends the stored token only to Anthropic and reports each failure in words', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-usage-claude-'));
  const credentialsPath = path.join(root, '.credentials.json');
  const requests = [];
  let answer;
  const fetchImpl = async (url, init) => {
    requests.push({ url, authorization: init.headers.Authorization, beta: init.headers['anthropic-beta'] });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const json = (data, status = 200, headers = {}) => ({
    ok: status >= 200 && status < 300, status, headers: { get: (name) => headers[name.toLowerCase()] ?? null }, json: async () => data
  });
  try {
    assert.deepEqual(await readClaudeUsage({ credentialsPath, fetchImpl }), { state: 'absent' });
    fs.writeFileSync(credentialsPath, JSON.stringify({ claudeAiOauth: {} }));
    assert.match((await readClaudeUsage({ credentialsPath, fetchImpl })).message, /sin token/);
    assert.equal(requests.length, 0);

    fs.writeFileSync(credentialsPath, JSON.stringify({ claudeAiOauth: { accessToken: 'test-token' } }));
    answer = json({
      five_hour: { utilization: 41.6, resets_at: new Date(now + 2 * HOUR).toISOString() },
      seven_day: { utilization: 16, resets_at: new Date(now + 5 * DAY).toISOString() },
      limits: [
        { kind: 'session', percent: 41.6 },
        { kind: 'weekly_all', percent: 16 },
        { kind: 'weekly_model', percent: 80.2, resets_at: new Date(now + 5 * DAY).toISOString(), scope: { model: { display_name: 'Opus' } } }
      ]
    });
    assert.deepEqual(await readClaudeUsage({ credentialsPath, fetchImpl }), { state: 'ok', limits: [
      { window: 'session', label: 'Sesión (5 h)', percent: 42, resetsAt: now + 2 * HOUR },
      { window: 'week', label: 'Semanal', percent: 16, resetsAt: now + 5 * DAY },
      { window: 'other', label: 'Semanal Opus', percent: 80, resetsAt: now + 5 * DAY }
    ] });
    assert.deepEqual(requests, [{ url: 'https://api.anthropic.com/api/oauth/usage', authorization: 'Bearer test-token', beta: 'oauth-2025-04-20' }]);

    answer = json({}, 401);
    assert.match((await readClaudeUsage({ credentialsPath, fetchImpl })).message, /caducado/);
    answer = json({}, 503);
    assert.deepEqual(await readClaudeUsage({ credentialsPath, fetchImpl }), { state: 'error', message: 'La API de Claude respondió 503.' });

    // A 429 says the account asked too often; Retry-After, in seconds or as a date, says for how long.
    answer = json({}, 429, { 'retry-after': '120' });
    assert.deepEqual(await readClaudeUsage({ credentialsPath, fetchImpl }), {
      state: 'error', message: 'La API de Claude limita las consultas (429).', limited: true, retryAfterMs: 120000
    });
    answer = json({}, 429, { 'retry-after': 'pronto' });
    assert.deepEqual(await readClaudeUsage({ credentialsPath, fetchImpl }), {
      state: 'error', message: 'La API de Claude limita las consultas (429).', limited: true
    });
    answer = json({}, 503, { 'retry-after': new Date(Date.now() + 30 * 60000).toUTCString() });
    const unavailable = await readClaudeUsage({ credentialsPath, fetchImpl });
    assert.equal(unavailable.limited, undefined);
    assert.ok(unavailable.retryAfterMs > 29 * 60000 && unavailable.retryAfterMs <= 30 * 60000, String(unavailable.retryAfterMs));
    answer = new TypeError('fetch failed');
    assert.deepEqual(await readClaudeUsage({ credentialsPath, fetchImpl }), { state: 'error', message: 'Sin conexión con Claude: fetch failed' });
    answer = json({});
    assert.equal((await readClaudeUsage({ credentialsPath, fetchImpl })).state, 'error');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Gemini usage comes from the local Antigravity backend as used share per model group', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-usage-gemini-'));
  const antigravityDir = path.join(root, 'antigravity');
  const requests = [];
  let answer;
  const fetchImpl = async (url, init) => {
    requests.push({ url, token: init.headers['x-antigravity-csrf-token'], body: init.body });
    return answer;
  };
  try {
    assert.deepEqual(await readGeminiUsage(antigravityDir, { fetchImpl }), { state: 'absent' });
    fs.mkdirSync(path.join(antigravityDir, 'daemon'), { recursive: true });
    assert.deepEqual(await readGeminiUsage(antigravityDir, { fetchImpl }), { state: 'absent' });
    assert.equal(requests.length, 0);

    fs.writeFileSync(path.join(antigravityDir, 'daemon', 'hub_5001.json'), JSON.stringify({ httpPort: 5001, csrfToken: 'local-token' }));
    answer = { ok: true, status: 200, json: async () => ({ response: { groups: [
      { displayName: 'Claude and GPT models', buckets: [
        { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1 },
        { bucketId: '3p-5h', window: '5h', remainingFraction: 0.05 }
      ] },
      { displayName: 'Gemini Models', buckets: [
        { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.9701874, resetTime: new Date(now + 6 * DAY).toISOString() },
        { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.8807496, resetTime: new Date(now + 4 * HOUR).toISOString() },
        { bucketId: 'gemini-unknown', window: 'daily' }
      ] }
    ] } }) };
    assert.deepEqual(await readGeminiUsage(antigravityDir, { fetchImpl }), { state: 'ok', limits: [
      { window: 'session', label: 'Gemini Models · 5 h', percent: 12, resetsAt: now + 4 * HOUR },
      { window: 'week', label: 'Gemini Models · semanal', percent: 3, resetsAt: now + 6 * DAY },
      { window: 'other', label: 'Claude and GPT models · 5 h', percent: 95, resetsAt: null },
      { window: 'other', label: 'Claude and GPT models · semanal', percent: 0, resetsAt: null }
    ] });
    assert.deepEqual(requests, [{
      url: 'http://127.0.0.1:5001/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary', token: 'local-token', body: '{}'
    }]);

    answer = { ok: false, status: 500 };
    assert.match((await readGeminiUsage(antigravityDir, { fetchImpl })).message, /respondió 500/);
    answer = { ok: true, status: 200, json: async () => ({}) };
    assert.equal((await readGeminiUsage(antigravityDir, { fetchImpl })).state, 'error');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a status bar text shows the 5-hour and weekly figures and the time to the weekly reset', () => {
  const limits = [
    { window: 'session', label: 'Sesión (5 h)', percent: 42, resetsAt: now + 2 * HOUR },
    { window: 'week', label: 'Semanal', percent: 16, resetsAt: now + 5 * DAY + 8 * HOUR + 60000 }
  ];
  const claude = describeUsage('Claude', limits, now);
  assert.equal(claude.text, 'Claude 5h 42% · Sem 16% · 5d 8h');
  assert.equal(claude.level, 'ok');
  assert.deepEqual(claude.rows.map(({ label, percent }) => ({ label, percent })), [
    { label: 'Sesión (5 h)', percent: 42 }, { label: 'Semanal', percent: 16 }
  ]);
  assert.match(claude.rows[0].reset, /\(2h 0m\)$/);

  const codex = describeUsage('Codex', [{ window: 'week', label: 'Semanal', percent: 98, resetsAt: now + 3 * DAY + 22 * HOUR }], now);
  assert.equal(codex.text, 'Codex Sem 98% · 3d 22h');
  assert.equal(codex.level, 'error');
  assert.equal(describeUsage('Claude', [...limits, { window: 'other', label: 'Semanal Opus', percent: 80, resetsAt: null }], now).level, 'warning');
  const other = describeUsage('Codex', [{ window: 'other', label: '2 días', percent: 5, resetsAt: null }], now);
  assert.equal(other.text, 'Codex 5%');
  assert.equal(other.rows[0].reset, '—');

  assert.equal(timeLeft(0), 'ya');
  assert.equal(timeLeft(59 * 60000), '59m');
  assert.equal(timeLeft(3 * HOUR + 5 * 60000), '3h 5m');
});

function fakeVscode(settings) {
  const items = [];
  const listeners = [];
  return {
    items,
    listeners,
    StatusBarAlignment: { Left: 1 },
    ThemeColor: class { constructor(id) { this.id = id; } },
    MarkdownString: class { constructor() { this.value = ''; } appendMarkdown(text) { this.value += text; } },
    window: {
      createStatusBarItem(id, alignment, priority) {
        const item = { id, alignment, priority, visible: false, disposed: false,
          show() { this.visible = true; }, hide() { this.visible = false; }, dispose() { this.disposed = true; } };
        items.push(item);
        return item;
      }
    },
    workspace: {
      getConfiguration(section) {
        assert.equal(section, 'codexAgentMonitor.usage');
        return { get: (key, fallback) => (key in settings ? settings[key] : fallback) };
      },
      onDidChangeConfiguration(listener) {
        listeners.push(listener);
        return { dispose() { listeners.splice(listeners.indexOf(listener), 1); } };
      }
    }
  };
}

test('the usage bar shows one item per engine in use, colours the fullest and hides the rest', async () => {
  const settings = {};
  const vscode = fakeVscode(settings);
  const calls = { codex: 0, claude: 0, gemini: 0 };
  const answers = {
    codex: { state: 'ok', limits: [{ window: 'week', label: 'Semanal', percent: 98, resetsAt: now + 3 * DAY + 22 * HOUR }] },
    claude: { state: 'ok', limits: [
      { window: 'session', label: 'Sesión (5 h)', percent: 42, resetsAt: now + 2 * HOUR },
      { window: 'other', label: 'Semanal | *Opus*', percent: 80, resetsAt: null }
    ] },
    gemini: { state: 'absent' }
  };
  let clock = now;
  const readers = Object.fromEntries(Object.keys(calls).map((id) => [id, async () => { calls[id]++; return answers[id]; }]));
  const bar = new UsageBar(vscode, { readers, now: () => clock });
  try {
    await bar.start();
    const [codex, claude, gemini] = vscode.items;
    assert.deepEqual(vscode.items.map(({ id, alignment, priority, command, name }) => ({ id, alignment, priority, command, name })), [
      { id: 'codexAgentMonitor.usage.codex', alignment: 1, priority: 102, command: 'codexAgentMonitor.refreshUsage', name: 'Uso de Codex' },
      { id: 'codexAgentMonitor.usage.claude', alignment: 1, priority: 101, command: 'codexAgentMonitor.refreshUsage', name: 'Uso de Claude' },
      { id: 'codexAgentMonitor.usage.gemini', alignment: 1, priority: 100, command: 'codexAgentMonitor.refreshUsage', name: 'Uso de Gemini' }
    ]);
    assert.equal(codex.text, '$(terminal) Codex Sem 98% · 3d 22h');
    assert.equal(codex.backgroundColor.id, 'statusBarItem.errorBackground');
    assert.equal(claude.text, '$(sparkle) Claude 5h 42% · 2h 0m');
    assert.equal(claude.backgroundColor.id, 'statusBarItem.warningBackground');
    assert.match(claude.tooltip.value, /\| Semanal \\\| \\\*Opus\\\* \| 80% \|/);
    assert.deepEqual([codex.visible, claude.visible, gemini.visible], [true, true, false]);
    assert.deepEqual(calls, { codex: 1, claude: 1, gemini: 1 });

    // A tick looks again for an absent engine, but does not ask Codex or Claude before their interval.
    clock += 60000;
    answers.gemini = { state: 'error', message: 'Antigravity respondió 500 al pedir la cuota.' };
    await bar.refresh(false);
    assert.deepEqual(calls, { codex: 1, claude: 1, gemini: 2 });
    assert.equal(gemini.text, '$(warning) Gemini');
    assert.equal(gemini.backgroundColor, undefined);
    assert.match(gemini.tooltip, /respondió 500/);
    assert.equal(gemini.visible, true);
    assert.equal(claude.text, '$(sparkle) Claude 5h 42% · 1h 59m');

    clock += 5 * 60000;
    answers.gemini = { state: 'ok', limits: [{ window: 'session', label: 'Gemini Models · 5 h', percent: 12, resetsAt: null }] };
    await bar.refresh(false);
    assert.deepEqual(calls, { codex: 2, claude: 2, gemini: 3 });
    assert.equal(gemini.text, '$(star-full) Gemini 5h 12%');
    assert.equal(gemini.backgroundColor, undefined);

    // A Codex that cannot be asked keeps its last figures, like the other services.
    readers.codex = async () => { calls.codex++; throw new Error('Codex tardó demasiado en consultar el uso.'); };
    await bar.refresh(true);
    assert.deepEqual(calls, { codex: 3, claude: 3, gemini: 4 });
    assert.equal(codex.text, '$(terminal) Codex Sem 98% · 3d 21h $(history)');
    assert.match(codex.tooltip.value, /Codex tardó demasiado en consultar el uso/);

    // Leaving an engine out of the setting stops its requests as well as hiding it.
    settings.engines = ['gemini'];
    vscode.listeners[0]({ affectsConfiguration: (section) => section === 'codexAgentMonitor.usage' });
    await bar.refresh(false);
    assert.deepEqual([codex.visible, claude.visible, gemini.visible], [false, false, true]);
    assert.deepEqual(calls, { codex: 3, claude: 3, gemini: 5 });
  } finally {
    bar.dispose();
  }
  assert.deepEqual(vscode.items.map((item) => item.disposed), [true, true, true]);
  assert.equal(vscode.listeners.length, 0);
});

const CLAUDE_OK = { state: 'ok', limits: [
  { window: 'session', label: 'Sesión (5 h)', percent: 42, resetsAt: now + 2 * HOUR },
  { window: 'week', label: 'Semanal', percent: 16, resetsAt: now + 5 * DAY }
] };
const CLAUDE_429 = { state: 'error', message: 'La API de Claude limita las consultas (429).', limited: true };

test('a refused service keeps its last figures and is asked less often, never sooner than it asked', async () => {
  const vscode = fakeVscode({ engines: ['claude'] });
  let clock = now;
  let answer = CLAUDE_OK;
  const calls = [];
  const bar = new UsageBar(vscode, { readers: { claude: async () => { calls.push((clock - now) / 60000); return answer; } }, now: () => clock });
  // One tick a minute, as the timer does, until `minutes` after the start.
  const runUntil = async (minutes) => {
    while (clock < now + minutes * 60000) { clock += 60000; await bar.refresh(false); }
  };
  try {
    await bar.start();
    const claude = vscode.items[1];
    assert.equal(claude.text, '$(sparkle) Claude 5h 42% · Sem 16% · 5d 0h');

    answer = CLAUDE_429;
    await runUntil(5);
    assert.deepEqual(calls, [0, 5]);
    assert.equal(claude.text, '$(sparkle) Claude 5h 42% · Sem 16% · 4d 23h $(history)');
    assert.match(claude.tooltip.value, /_Datos de las \d\d:\d\d · La API de Claude limita las consultas \\\(429\\\) · siguiente intento a las \d\d:\d\d_$/);

    // A click does not cut short the wait after a 429, which doubles on each refusal up to an hour.
    await bar.refresh(true);
    await runUntil(200);
    assert.deepEqual(calls, [0, 5, 10, 20, 40, 80, 140, 200]);
    // The 5-hour window has reset since the last figures, so it counts from zero again.
    assert.equal(claude.text, '$(sparkle) Claude 5h 0% · Sem 16% · 4d 20h $(history)');

    // When the service says how long to wait, that is the wait.
    answer = { ...CLAUDE_429, retryAfterMs: 90 * 60000 };
    await runUntil(349);
    assert.deepEqual(calls.slice(-2), [200, 260]);
    answer = CLAUDE_OK;
    await runUntil(350);
    assert.deepEqual(calls.slice(-1), [350]);
    assert.equal(claude.text, '$(sparkle) Claude 5h 0% · Sem 16% · 4d 18h');
    assert.match(claude.tooltip.value, /_Actualizado .* · clic para actualizar_$/);

    // An answer resets the count, and after other failures a click may try sooner.
    answer = { state: 'error', message: 'La API de Claude respondió 503.' };
    await runUntil(355);
    assert.deepEqual(calls.slice(-2), [350, 355]);
    assert.match(claude.tooltip.value, /respondió 503 · siguiente intento a las \d\d:\d\d · clic para actualizar_$/);
    await bar.refresh(true);
    assert.deepEqual(calls.slice(-3), [350, 355, 355]);
  } finally {
    bar.dispose();
  }
});

test('a service that refuses before its first answer shows a clock, not a warning', async () => {
  const vscode = fakeVscode({ engines: ['claude'] });
  const bar = new UsageBar(vscode, { readers: { claude: async () => CLAUDE_429 }, now: () => now });
  try {
    await bar.start();
    const claude = vscode.items[1];
    assert.equal(claude.text, '$(clock) Claude');
    assert.equal(claude.visible, true);
    assert.match(claude.tooltip, /^La API de Claude limita las consultas \(429\)\. Siguiente intento a las \d\d:\d\d\.$/);
  } finally {
    bar.dispose();
  }
});

test('the windows share one answer per service, and its wait, through the shared file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-usage-shared-'));
  const sharedFile = path.join(root, 'globalStorage', 'usage.json');
  let clock = now;
  let answer = CLAUDE_OK;
  const calls = { first: 0, second: 0 };
  const windows = {};
  for (const name of Object.keys(calls)) {
    const vscode = fakeVscode({ engines: ['claude'] });
    windows[name] = { vscode, bar: new UsageBar(vscode, { sharedFile, now: () => clock, readers: { claude: async () => { calls[name]++; return answer; } } }) };
  }
  const tickUntil = async (minutes) => {
    while (clock < now + minutes * 60000) {
      clock += 60000;
      await windows.first.bar.refresh(false);
      await windows.second.bar.refresh(false);
    }
  };
  try {
    await windows.first.bar.start();
    // A window opened a minute later shows the first one's answer without asking again.
    clock += 60000;
    await windows.second.bar.start();
    assert.deepEqual(calls, { first: 1, second: 0 });
    assert.equal(windows.second.vscode.items[1].text, '$(sparkle) Claude 5h 42% · Sem 16% · 4d 23h');

    await tickUntil(5);
    assert.deepEqual(calls, { first: 2, second: 0 });

    // The first window meets the 429; the second waits just as long, even on a click.
    answer = CLAUDE_429;
    await tickUntil(10);
    await windows.second.bar.refresh(true);
    assert.deepEqual(calls, { first: 3, second: 0 });
    assert.equal(windows.second.vscode.items[1].text, '$(sparkle) Claude 5h 42% · Sem 16% · 4d 23h $(history)');
    await tickUntil(24);
    assert.deepEqual(calls, { first: 4, second: 0 });

    // A damaged file is ignored: each window goes on with what it already knows, and rewrites it.
    fs.writeFileSync(sharedFile, '{ no es JSON');
    answer = CLAUDE_OK;
    clock += 60000;
    await windows.second.bar.refresh(false);
    assert.deepEqual(calls, { first: 4, second: 1 });
    assert.equal(JSON.parse(fs.readFileSync(sharedFile, 'utf8')).claude.result.state, 'ok');
  } finally {
    for (const { bar } of Object.values(windows)) bar.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
