'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const extensionPath = path.resolve(__dirname, '../src/extension.js');
const { MonitorViewProvider, createHtml } = require('../src/monitor-view');
const { ActivityStore: RealActivityStore } = require('../src/activity-store');
const THREAD_ID = '12345678-1234-4234-8234-123456789abc';
// Keep the real ~/.claude and ~/.gemini out of every store these tests build.
process.env.CLAUDE_CONFIG_DIR = path.join(os.tmpdir(), 'codex-monitor-no-claude');
process.env.CODEX_AGENT_MONITOR_ANTIGRAVITY_DIR = path.join(os.tmpdir(), 'codex-monitor-no-antigravity');

// The real usage bar reads this machine's credentials and services; activation tests use a stand-in.
const usageBars = [];
class FakeUsageBar {
  constructor(vscode, options) { this.options = options; this.refreshes = []; usageBars.push(this); }
  start() { this.started = true; }
  refresh(force) { this.refreshes.push(force); }
  dispose() { this.disposed = true; }
}

test('contributed Activity Bar container has a valid VS Code ID and owns the view', () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));
  // The usage items must appear without opening the view first.
  assert.ok(manifest.activationEvents.includes('onStartupFinished'));
  assert.ok(manifest.contributes.commands.some((command) => command.command === 'codexAgentMonitor.refreshUsage'));
  const containers = manifest.contributes.viewsContainers.activitybar;
  assert.equal(containers.length, 1);
  const containerId = containers[0].id;
  assert.match(containerId, /^[a-z0-9_-]+$/i);
  assert.deepEqual(Object.keys(manifest.contributes.views), [containerId]);
  assert.equal(manifest.contributes.views[containerId][0].id, 'codexAgentMonitor.agentsPanel');
});

test('activation wires the view, commands, change callback, and disposal', async () => {
  const registrations = new Map();
  const commands = new Map();
  const executed = [];
  const opened = [];
  const warnings = [];
  let openResult = true;
  const instances = [];
  const state = new Map();
  const vscode = {
    workspace: {
      workspaceFolders: [{ uri: { scheme: 'file', fsPath: 'E:\\CodeAdventur' } }, { uri: { scheme: 'vscode-vfs', fsPath: '/remote' } }],
      onDidChangeWorkspaceFolders() { return { dispose() {} }; }
    },
    window: {
      showWarningMessage(message) { warnings.push(message); },
      registerWebviewViewProvider(id, provider) {
        registrations.set(id, provider);
        return { dispose() {} };
      }
    },
    env: {
      uriScheme: 'vscode-insiders',
      async openExternal(uri) { opened.push(uri); return openResult; }
    },
    Uri: { parse(value) { return value; } },
    extensions: { getExtension(id) { return id === 'openai.chatgpt' ? {} : undefined; } },
    commands: {
      executeCommand(id) { executed.push(id); return Promise.resolve(); },
      registerCommand(id, command) {
        commands.set(id, command);
        return { dispose() {} };
      }
    }
  };
  class ActivityStore {
    constructor(options) {
      this.onDidChange = options.onDidChange;
      this.started = false;
      this.disposed = false;
      this.refreshes = 0;
      this.roots = options.workspaceRoots;
      this.storage = options.storage;
      this.dismissed = [];
      instances.push(this);
    }
    start() { this.started = true; }
    refresh() { this.refreshes++; this.onDidChange(); }
    setWorkspaceRoots(roots) { this.roots = roots; }
    async dismiss(id) { this.dismissed.push(id); }
    async markSeen() {}
    dispose() { this.disposed = true; }
    getSnapshot() { return { agents: [{ id: THREAD_ID, engine: 'codex', task: 'Analizando' }], sourceStatus: 'ready' }; }
  }
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === extensionPath && request === 'vscode') return vscode;
    if (parent?.filename === extensionPath && request === './activity-store') return { ActivityStore };
    if (parent?.filename === extensionPath && request === './usage-bar') return { UsageBar: FakeUsageBar };
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    delete require.cache[extensionPath];
    const extension = require(extensionPath);
    const context = {
      subscriptions: [],
      globalState: { get(key) { return state.get(key); }, update(key, value) { state.set(key, value); } }
    };
    extension.activate(context);
    assert.equal(instances.length, 1);
    assert.equal(instances[0].started, true);
    assert.equal(instances[0].storage, context.globalState);
    assert.equal(context.subscriptions.length, 7);
    assert.deepEqual(instances[0].roots, ['E:\\CodeAdventur']);
    const usageBar = usageBars.at(-1);
    assert.equal(usageBar.started, true);
    assert.ok(context.subscriptions.includes(usageBar));
    commands.get('codexAgentMonitor.refreshUsage')();
    assert.deepEqual(usageBar.refreshes, [true]);
    const provider = registrations.get('codexAgentMonitor.agentsPanel');
    assert.ok(provider);

    let onMessage;
    let onDispose;
    let reveals = 0;
    const sent = [];
    const view = {
      webview: {
        onDidReceiveMessage(callback) { onMessage = callback; },
        postMessage(message) { sent.push(message); }
      },
      show(preserveFocus) { assert.equal(preserveFocus, true); reveals++; },
      onDidDispose(callback) { onDispose = callback; }
    };
    provider.resolveWebviewView(view);
    assert.equal(reveals, 1);
    assert.equal(state.get('initialViewRevealed'), true);
    assert.equal(view.webview.options.enableScripts, true);
    onMessage({ type: 'ready' });
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].snapshot.agents.map((agent) => agent.id), [THREAD_ID]);
    await onMessage({ type: 'open', id: THREAD_ID });
    assert.deepEqual(opened, ['vscode-insiders://openai.chatgpt/local/' + THREAD_ID]);
    await onMessage({ type: 'dismiss', id: THREAD_ID });
    assert.deepEqual(instances[0].dismissed, [THREAD_ID]);
    await onMessage({ type: 'open', id: '../unlisted-thread' });
    await onMessage({ type: 'dismiss', id: '../unlisted-thread' });
    assert.equal(opened.length, 1);
    assert.equal(instances[0].dismissed.length, 1);
    openResult = false;
    await onMessage({ type: 'open', id: THREAD_ID });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /No se pudo abrir/);

    instances[0].onDidChange();
    assert.equal(sent.length, 2);
    commands.get('codexAgentMonitor.refresh')();
    assert.equal(instances[0].refreshes, 1);
    assert.equal(sent.length, 3);
    await commands.get('codexAgentMonitor.show')();
    assert.deepEqual(executed, ['codexAgentMonitor.agentsPanel.focus']);

    onDispose();
    instances[0].onDidChange();
    assert.equal(sent.length, 3);
    extension.deactivate();
    assert.equal(instances[0].disposed, true);
    assert.equal(usageBar.disposed, true);
  } finally {
    Module._load = originalLoad;
    delete require.cache[extensionPath];
  }
});

test('workspace wiring lists only this project\'s chats and keeps a completed one until Acabado', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-monitor-global-'));
  const resolvedRoot = path.resolve(root);
  assert.equal(path.dirname(resolvedRoot), path.resolve(os.tmpdir()));
  const sessionsDir = path.join(root, 'sessions');
  fs.mkdirSync(sessionsDir);
  const timestamp = new Date(Date.now() - 60000).toISOString();
  const writeSession = (name, id, cwd) => fs.writeFileSync(path.join(sessionsDir, name), [
    JSON.stringify({ type: 'session_meta', payload: { id, cwd, thread_source: 'user' } }),
    JSON.stringify({ type: 'event_msg', timestamp, payload: { type: 'task_started', turn_id: 'turn-1' } }),
    JSON.stringify({ type: 'event_msg', timestamp, payload: { type: 'task_complete', turn_id: 'turn-1' } })
  ].join('\n'));
  writeSession('this-workspace.jsonl', THREAD_ID, 'E:\\CodeAdventur');
  writeSession('other-workspace.jsonl', '87654321-1234-4234-8234-123456789abc', 'E:\\ModelSolid');
  const state = new Map();
  const vscode = {
    workspace: {
      workspaceFolders: [{ uri: { scheme: 'file', fsPath: 'E:\\CodeAdventur' } }],
      onDidChangeWorkspaceFolders() { return { dispose() {} }; }
    },
    window: { registerWebviewViewProvider() { return { dispose() {} }; } },
    commands: { registerCommand() { return { dispose() {} }; } }
  };
  const instances = [];
  class ActivityStore extends RealActivityStore {
    constructor(options) {
      super({ ...options, sessionsDir, claudeDir: null, antigravityDir: null, indexPath: path.join(root, 'absent-index.jsonl') });
      instances.push(this);
    }
    start() {} // Explicit refresh below keeps the fixture deterministic.
  }
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === extensionPath && request === 'vscode') return vscode;
    if (parent?.filename === extensionPath && request === './activity-store') return { ActivityStore };
    if (parent?.filename === extensionPath && request === './usage-bar') return { UsageBar: FakeUsageBar };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[extensionPath];
    const extension = require(extensionPath);
    extension.activate({ subscriptions: [], globalState: { get: (key) => state.get(key), update: async (key, value) => state.set(key, value) } });
    assert.deepEqual(instances[0].workspaceRoots, ['E:\\CodeAdventur']);
    await instances[0].refresh();
    assert.deepEqual(instances[0].getSnapshot().agents.map((agent) => agent.id), [THREAD_ID]);
    assert.equal(instances[0].getSnapshot().agents[0].status, 'complete');
    assert.equal(await instances[0].dismiss(THREAD_ID), true);
    await instances[0].refresh();
    assert.equal(instances[0].getSnapshot().agents.length, 0);
    extension.deactivate();
    extension.activate({ subscriptions: [], globalState: { get: (key) => state.get(key), update: async (key, value) => state.set(key, value) } });
    await instances[1].refresh();
    assert.equal(instances[1].getSnapshot().agents.length, 0);
    extension.deactivate();
  } finally {
    Module._load = originalLoad;
    delete require.cache[extensionPath];
    fs.rmSync(resolvedRoot, { recursive: true, force: true });
  }
});

test('a Gemini chat opens with Antigravity\'s own command and is renamed through its local service', async () => {
  const executed = [];
  const renamed = [];
  const titles = [];
  const warnings = [];
  const installed = new Set(['google.google-antigravity']);
  let provider;
  const vscode = {
    workspace: { workspaceFolders: [], onDidChangeWorkspaceFolders() { return { dispose() {} }; } },
    window: {
      registerWebviewViewProvider(id, value) { provider = value; return { dispose() {} }; },
      showWarningMessage(message) { warnings.push(message); },
      async showInputBox(options) {
        assert.match(options.prompt, /Antigravity/);
        return '  Nuevo nombre  ';
      }
    },
    extensions: { getExtension(id) { return installed.has(id) ? {} : undefined; } },
    commands: {
      executeCommand(...call) { executed.push(call); return Promise.resolve(); },
      registerCommand() { return { dispose() {} }; }
    }
  };
  class ActivityStore {
    constructor() { this.antigravityDir = 'gemini-data'; }
    start() {}
    refresh() {}
    dispose() {}
    async markSeen() {}
    async setTitle(...call) { titles.push(call); }
    getSnapshot() { return { agents: [{ id: THREAD_ID, engine: 'antigravity', title: 'Chat Gemini' }], sourceStatus: 'ready' }; }
  }
  const antigravity = { async setAntigravityThreadName(...call) { renamed.push(call); } };
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === extensionPath && request === 'vscode') return vscode;
    if (parent?.filename === extensionPath && request === './activity-store') return { ActivityStore };
    if (parent?.filename === extensionPath && request === './usage-bar') return { UsageBar: FakeUsageBar };
    if (parent?.filename === extensionPath && request === './antigravity') return antigravity;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[extensionPath];
    const extension = require(extensionPath);
    extension.activate({ subscriptions: [], globalState: { get() { return true; }, update() {} } });
    let onMessage;
    provider.resolveWebviewView({
      webview: { onDidReceiveMessage(callback) { onMessage = callback; }, postMessage() {} },
      onDidDispose() {}
    });
    await onMessage({ type: 'open', id: THREAD_ID });
    assert.deepEqual(executed, [['antigravity.openConversation', THREAD_ID]]);
    await onMessage({ type: 'rename', id: THREAD_ID });
    assert.deepEqual(renamed, [['gemini-data', THREAD_ID, 'Nuevo nombre']]);
    assert.deepEqual(titles, [[THREAD_ID, 'Nuevo nombre']]);
    assert.deepEqual(warnings, []);

    installed.clear();
    await onMessage({ type: 'open', id: THREAD_ID });
    assert.equal(executed.length, 1);
    assert.match(warnings[0], /No se pudo abrir/);
    extension.deactivate();
  } finally {
    Module._load = originalLoad;
    delete require.cache[extensionPath];
  }
});

test('rename message invokes the rename callback only for a listed root chat', async () => {
  const renamed = [];
  const opened = [];
  const dismissed = [];
  const warnings = [];
  let onMessage;
  const provider = new MonitorViewProvider(
    { window: { showWarningMessage(message) { warnings.push(message); } } },
    {
      getSnapshot() { return { agents: [
        { id: THREAD_ID, title: 'Chat principal' },
        { id: 'child', parentId: THREAD_ID, title: 'Subagente' }
      ] }; },
      async dismiss(id) { dismissed.push(id); }
    },
    undefined,
    async (id) => { opened.push(id); },
    async (id) => { renamed.push(id); }
  );
  provider.resolveWebviewView({
    webview: { onDidReceiveMessage(callback) { onMessage = callback; }, postMessage() {} },
    onDidDispose() {}
  });
  await onMessage({ type: 'rename', id: THREAD_ID });
  await onMessage({ type: 'rename', id: 'child' });
  await onMessage({ type: 'rename', id: 'missing' });
  assert.deepEqual(renamed, [THREAD_ID]);
  assert.deepEqual(opened, []);
  assert.deepEqual(dismissed, []);
  assert.deepEqual(warnings, []);
});

test('webview renders untrusted agent text as text nodes under a restrictive CSP', () => {
  const html = createHtml('testnonce');
  assert.match(html, /default-src 'none'/);
  assert.match(html, /script-src 'nonce-testnonce'/);
  assert.doesNotMatch(html, /\binnerHTML\s*=/);

  const script = html.match(/<script nonce="testnonce">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const elements = new Map();
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.textContent = '';
      this.value = '';
      this.classList = { toggle() {}, add() {} };
      this.style = { setProperty() {} };
      this.listeners = new Map();
    }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    setAttribute(name, value) { this[name] = value; }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
  }
  const document = {
    body: new Element('body'),
    hidden: false,
    addEventListener() {},
    documentElement: { scrollTop: 0 },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element(id));
      return elements.get(id);
    },
    createElement(tag) { return new Element(tag); },
    createTextNode(text) { return { textContent: text }; }
  };
  const listeners = new Map();
  const messages = [];
  const window = { addEventListener(name, callback) { listeners.set(name, callback); } };
  vm.runInNewContext(script, { document, window, acquireVsCodeApi: () => ({ postMessage(message) { messages.push(message); } }), setInterval: () => 0, Object, Array, String, Date, Number });
  const attack = '<img src=x onerror=alert(1)>';
  const updatedAt = new Date(Date.now() - 132000).toISOString();
  listeners.get('message')({ data: { type: 'snapshot', snapshot: { agents: [
    { id: 'agent', title: attack, label: 'Agente', task: 'Revisar pruebas', detail: attack, status: 'running', updatedAt },
    { id: 'older-running', title: 'Otro chat activo', status: 'running', updatedAt: new Date(Date.now() - 900000).toISOString() },
    { id: 'finished', title: 'Definir propuesta nivel 30 Nexo', status: 'complete', updatedAt },
    { id: 'child', title: 'Russell', status: 'running', parentId: 'agent', isSubagent: true },
    { id: 'orphan-child', title: 'Avicenna', status: 'complete', agentPath: 'root/avicenna' },
    { id: 'gemini', engine: 'antigravity', title: 'Revisión del proyecto', status: 'complete', updatedAt }
  ], sourceStatus: 'ready' } } });
  assert.equal(elements.get('count').textContent, '4');
  assert.equal(elements.get('agents').children.length, 4);
  const geminiOpen = elements.get('agents').children[3].children[0];
  assert.equal(geminiOpen.children[0].textContent, 'Gemini');
  assert.equal(geminiOpen.children[0].className, 'engine antigravity');
  assert.match(geminiOpen.title, /Gemini · Antigravity/);
  const row = elements.get('agents').children[0];
  const [open, rename, done] = row.children;
  assert.equal(open.tag, 'button');
  assert.equal(rename.tag, 'button');
  assert.equal(done.tag, 'button');
  assert.equal(rename.textContent, '✎');
  assert.equal(rename.title, 'Editar nombre');
  assert.equal(rename['aria-label'], 'Editar nombre: ' + attack);
  assert.equal(open.children[0].textContent, 'Codex');
  assert.equal(open.children[1].textContent, attack);
  assert.equal(open.children.length, 3);
  assert.equal(open.children[2].children[0].textContent, 'En curso');
  assert.match(open.title, /Revisar pruebas/);
  assert.match(open.title, /<img src=x onerror=alert\(1\)>/);
  const olderRunningOpen = elements.get('agents').children[1].children[0];
  assert.equal(olderRunningOpen.children[1].textContent, 'Otro chat activo');
  assert.equal(olderRunningOpen.children[2].children[0].textContent, 'En curso');
  const finishedOpen = elements.get('agents').children[2].children[0];
  assert.equal(finishedOpen.children[1].textContent, 'Definir propuesta nivel 30 Nexo');
  assert.equal(finishedOpen.children[2].textContent, '2 m');
  assert.equal(finishedOpen.children.length, 3);
  assert.match(finishedOpen['aria-label'], /Terminado/);
  const search = elements.get('search');
  search.value = 'nivel 30';
  search.listeners.get('input')();
  assert.equal(elements.get('count').textContent, '1');
  assert.equal(elements.get('agents').children[0].children[0].children[1].textContent, 'Definir propuesta nivel 30 Nexo');
  search.value = '';
  search.listeners.get('input')();
  open.listeners.get('click')();
  let renameStopped = false;
  rename.listeners.get('click')({ stopPropagation() { renameStopped = true; } });
  assert.equal(renameStopped, true);
  let doneStopped = false;
  done.listeners.get('click')({ stopPropagation() { doneStopped = true; } });
  assert.equal(doneStopped, true);
  assert.equal(messages.length, 4);
  assert.equal(messages[1].type, 'open');
  assert.deepEqual({ ...messages[2] }, { type: 'rename', id: 'agent' });
  assert.equal(messages[3].type, 'dismiss');
  assert.equal(messages[3].id, 'agent');
});
