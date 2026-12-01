'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { ActivityStore } = require('./activity-store');
const { MonitorViewProvider } = require('./monitor-view');
const { codexExecutable, normalizeName, setCodexThreadName } = require('./codex-thread-name');
const { setAntigravityThreadName } = require('./antigravity');
const { UsageBar } = require('./usage-bar');

const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let store;
let usage;

function workspaceRoots() {
  return (vscode.workspace.workspaceFolders || [])
    .filter((folder) => folder.uri.scheme === 'file')
    .map((folder) => folder.uri.fsPath);
}

function findAgent(id) {
  const agent = store.getSnapshot().agents.find((item) => item.id === id);
  if (!agent) throw new Error('La conversación ya no aparece en el monitor.');
  return agent;
}

async function openThread(id) {
  if (!THREAD_ID.test(id)) throw new Error('Identificador de conversación inválido.');
  const { engine } = findAgent(id);
  if (engine === 'claude') {
    if (!vscode.extensions.getExtension('anthropic.claude-code')) {
      throw new Error('La extensión Claude Code no está instalada.');
    }
    await vscode.commands.executeCommand('claude-vscode.primaryEditor.open', id);
    return;
  }
  if (engine === 'antigravity') {
    if (!vscode.extensions.getExtension('google.google-antigravity')) {
      throw new Error('La extensión Antigravity no está instalada.');
    }
    // The command behind Antigravity's own "Open Chat" notifications, checked in
    // google.google-antigravity 1.13.0; like the Codex route below, not a public API.
    await vscode.commands.executeCommand('antigravity.openConversation', id);
    return;
  }
  if (!vscode.extensions.getExtension('openai.chatgpt')) {
    throw new Error('La extensión Codex no está instalada.');
  }
  const uri = vscode.Uri.parse(
    [vscode.env.uriScheme, '://openai.chatgpt/local/', encodeURIComponent(id)].join('')
  );
  if (!await vscode.env.openExternal(uri)) {
    throw new Error('VS Code no pudo abrir la conversación.');
  }
}

// Same row Claude Code's own rename appends; its title reader lets custom-title win over ai-title.
async function setClaudeThreadName(filePath, id, name) {
  if (!filePath) throw new Error('No se encontró el transcript de Claude.');
  await fsp.appendFile(filePath, JSON.stringify({ type: 'custom-title', sessionId: id, customTitle: name }) + '\n', 'utf8');
}

async function renameThread(id) {
  const agent = findAgent(id);
  const isClaude = agent.engine === 'claude';
  const isGemini = agent.engine === 'antigravity';
  const codex = isClaude || isGemini ? undefined : vscode.extensions.getExtension('openai.chatgpt');
  if (!isClaude && !isGemini && !codex) throw new Error('La extensión Codex no está instalada.');
  const input = await vscode.window.showInputBox({
    title: 'Cambiar nombre de conversación',
    prompt: `Nuevo nombre de la conversación en ${isClaude ? 'Claude' : isGemini ? 'Antigravity' : 'Codex'}`,
    value: agent.title || '',
    valueSelection: [0, (agent.title || '').length],
    validateInput(value) {
      try { normalizeName(value); return undefined; }
      catch (error) { return error.message; }
    }
  });
  if (input === undefined) return;
  const name = normalizeName(input);
  if (name === agent.title) return;
  if (isClaude) await setClaudeThreadName(store.getFilePath(id), id, name);
  else if (isGemini) await setAntigravityThreadName(store.antigravityDir, id, name);
  else await setCodexThreadName(codexExecutable(codex.extensionPath), id, name);
  await store.setTitle(id, name);
  await store.refresh();
}

function installedCodexExecutable() {
  const codex = vscode.extensions.getExtension('openai.chatgpt');
  if (!codex) return null;
  try {
    const file = codexExecutable(codex.extensionPath);
    return fs.existsSync(file) ? file : null;
  } catch {
    return null;
  }
}

function activate(context) {
  let provider;
  store = new ActivityStore({
    onDidChange: () => provider?.refresh(),
    workspaceRoots: workspaceRoots(),
    storage: context.globalState
  });
  provider = new MonitorViewProvider(vscode, store, (view) => {
    if (!context.globalState?.get('initialViewRevealed')) {
      view.show(true);
      void context.globalState?.update('initialViewRevealed', true);
    }
  }, openThread, renameThread);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('codexAgentMonitor.agentsPanel', provider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    vscode.commands.registerCommand('codexAgentMonitor.show', async () => {
      await vscode.commands.executeCommand('codexAgentMonitor.agentsPanel.focus');
    }),
    vscode.commands.registerCommand('codexAgentMonitor.refresh', () => {
      return store.refresh();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => store.setWorkspaceRoots(workspaceRoots())),
    { dispose: () => store.dispose() }
  );

  store.start();

  // Usage is per account, not per project, so it does not follow the workspace folders. The
  // extension's global storage is the same for every window, so the windows share one answer.
  usage = new UsageBar(vscode, {
    sessionsDir: store.sessionsDir,
    antigravityDir: store.antigravityDir,
    // Looked up on every read: an update of the Codex extension moves its binary.
    codexExecutable: installedCodexExecutable,
    sharedFile: context.globalStorageUri ? path.join(context.globalStorageUri.fsPath, 'usage.json') : undefined
  });
  context.subscriptions.push(
    vscode.commands.registerCommand('codexAgentMonitor.refreshUsage', () => usage.refresh(true)),
    usage
  );
  usage.start();
}

function deactivate() {
  store?.dispose();
  store = undefined;
  usage?.dispose();
  usage = undefined;
}

module.exports = { activate, deactivate };
