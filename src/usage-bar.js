'use strict';

const { readCodexUsage, readClaudeUsage, readGeminiUsage, describeUsage } = require('./usage');

// Left to right in the status bar. Codex is read from local files on every tick; the other two
// ask a service, so they wait for the configured interval.
const ENGINES = [
  { id: 'codex', name: 'Codex', icon: 'terminal', priority: 102, local: true },
  { id: 'claude', name: 'Claude', icon: 'sparkle', priority: 101 },
  { id: 'gemini', name: 'Gemini', icon: 'star-full', priority: 100 }
];
const TICK_MS = 60000;

// Limit names come from the services, so they are shown as text, never as Markdown.
function escapeMarkdown(value) {
  return String(value).replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, '\\$&');
}

class UsageBar {
  constructor(vscode, { sessionsDir, antigravityDir, readers, now = Date.now } = {}) {
    this.vscode = vscode;
    this.now = now;
    this.readers = readers || {
      codex: () => readCodexUsage(sessionsDir, { now: this.now() }),
      claude: () => readClaudeUsage(),
      gemini: () => readGeminiUsage(antigravityDir)
    };
    this.items = new Map();
    this.results = new Map();
    this.fetchedAt = new Map();
    this.queue = Promise.resolve();
    this.disposables = [];
  }

  start() {
    for (const engine of ENGINES) {
      const item = this.vscode.window.createStatusBarItem(`codexAgentMonitor.usage.${engine.id}`, this.vscode.StatusBarAlignment.Left, engine.priority);
      item.name = `Uso de ${engine.name}`;
      item.command = 'codexAgentMonitor.refreshUsage';
      this.items.set(engine.id, item);
    }
    this.disposables.push(this.vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('codexAgentMonitor.usage')) this.refresh(true);
    }));
    this.timer = setInterval(() => this.refresh(false), TICK_MS);
    return this.refresh(true);
  }

  // Refreshes run one after another, so a click during a tick cannot show an older answer last.
  refresh(force) {
    this.queue = this.queue.then(() => this.update(force)).catch(() => {});
    return this.queue;
  }

  async update(force) {
    const settings = this.vscode.workspace.getConfiguration('codexAgentMonitor.usage');
    const enabled = new Set(settings.get('engines', ENGINES.map((engine) => engine.id)));
    const interval = Math.max(1, Number(settings.get('refreshMinutes', 5)) || 5) * 60000;
    await Promise.all(ENGINES.map(async (engine) => {
      if (!enabled.has(engine.id)) {
        this.results.delete(engine.id);
        this.fetchedAt.delete(engine.id);
        this.items.get(engine.id)?.hide();
        return;
      }
      const now = this.now();
      if (force || engine.local || now - (this.fetchedAt.get(engine.id) ?? -Infinity) >= interval) {
        let result;
        try { result = await this.readers[engine.id](); } catch (error) { result = { state: 'error', message: error.message }; }
        this.results.set(engine.id, result);
        // An engine that is not there yet is cheap to look for again on the next tick.
        if (result.state === 'absent') this.fetchedAt.delete(engine.id);
        else this.fetchedAt.set(engine.id, now);
      }
      this.render(engine);
    }));
  }

  render(engine) {
    const item = this.items.get(engine.id);
    const result = this.results.get(engine.id);
    if (!item) return;
    if (!result || result.state === 'absent') {
      item.hide();
      return;
    }
    if (result.state === 'error') {
      item.text = `$(warning) ${engine.name}`;
      item.backgroundColor = undefined;
      item.tooltip = `${result.message} Clic para actualizar.`;
      item.show();
      return;
    }
    const usage = describeUsage(engine.name, result.limits, this.now());
    item.text = `$(${engine.icon}) ${usage.text}`;
    item.backgroundColor = usage.level === 'ok' ? undefined
      : new this.vscode.ThemeColor(usage.level === 'error' ? 'statusBarItem.errorBackground' : 'statusBarItem.warningBackground');
    const tooltip = new this.vscode.MarkdownString();
    tooltip.appendMarkdown(`**Uso de ${engine.name}**\n\n| Límite | Uso | Reinicio |\n|---|---:|---|\n`);
    for (const row of usage.rows) {
      tooltip.appendMarkdown(`| ${escapeMarkdown(row.label)} | ${row.percent}% | ${escapeMarkdown(row.reset)} |\n`);
    }
    const fetchedAt = this.fetchedAt.get(engine.id);
    tooltip.appendMarkdown(`\n_Actualizado ${new Date(fetchedAt ?? this.now()).toLocaleTimeString('es-ES')} · clic para actualizar_`);
    item.tooltip = tooltip;
    item.show();
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const disposable of this.disposables) disposable.dispose();
    this.disposables = [];
    for (const item of this.items.values()) item.dispose();
    this.items.clear();
  }
}

module.exports = { UsageBar };
