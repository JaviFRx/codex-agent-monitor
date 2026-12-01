'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { readCodexUsage, readClaudeUsage, readGeminiUsage, describeUsage } = require('./usage');

// Left to right in the status bar. Codex is read from local files on every tick; the other two
// ask a service, so they wait for the configured interval.
const ENGINES = [
  { id: 'codex', name: 'Codex', icon: 'terminal', priority: 102, local: true },
  { id: 'claude', name: 'Claude', icon: 'sparkle', priority: 101 },
  { id: 'gemini', name: 'Gemini', icon: 'star-full', priority: 100 }
];
const TICK_MS = 60000;
const MAX_BACKOFF_MS = 60 * 60000;
const MAX_REQUESTED_WAIT_MS = 24 * 60 * 60000;

// Limit names come from the services, so they are shown as text, never as Markdown.
function escapeMarkdown(value) {
  return String(value).replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, '\\$&');
}

function clockTime(ms) {
  return new Date(ms).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
}

// After a failure a service is left alone for as long as it asked, or else for the refresh
// interval doubled on each failure in a row: 5, 10, 20, 40 and then 60 minutes by default.
function waitAfterFailure(result, failures, interval) {
  if (typeof result.retryAfterMs === 'number') return Math.min(MAX_REQUESTED_WAIT_MS, Math.max(TICK_MS, result.retryAfterMs));
  return Math.max(interval, Math.min(MAX_BACKOFF_MS, interval * 2 ** (failures - 1)));
}

// A window that has reset since the figures were read has started again from zero.
function currentLimits(limits, now) {
  return limits.map((entry) => (typeof entry.resetsAt === 'number' && entry.resetsAt <= now
    ? { ...entry, percent: 0, resetsAt: null } : entry));
}

// What another window saved is only used if it has the shape this version writes.
function isRecord(value) {
  if (!value || typeof value !== 'object' || !Number.isFinite(value.fetchedAt)) return false;
  const { result, lastGood } = value;
  if (result?.state === 'ok') return Array.isArray(result.limits);
  if (result?.state !== 'error') return false;
  return lastGood == null || (Array.isArray(lastGood.limits) && Number.isFinite(lastGood.at));
}

class UsageBar {
  // With `sharedFile`, every VS Code window uses the same answers, so only one of them asks each
  // service per interval. Without it, each window keeps its own.
  constructor(vscode, { sessionsDir, antigravityDir, readers, now = Date.now, sharedFile } = {}) {
    this.vscode = vscode;
    this.now = now;
    this.sharedFile = sharedFile;
    this.readers = readers || {
      codex: () => readCodexUsage(sessionsDir, { now: this.now() }),
      claude: () => readClaudeUsage(),
      gemini: () => readGeminiUsage(antigravityDir)
    };
    this.items = new Map();
    // Per engine: { fetchedAt, result, lastGood: { limits, at } | null, failures, retryAt, hold }.
    this.records = new Map();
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
    // Not forced: a window that opens shortly after another one uses the answer it saved.
    return this.refresh(false);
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
    const shared = this.sharedFile ? await this.readShared() : {};
    const changes = {};
    await Promise.all(ENGINES.map(async (engine) => {
      if (!enabled.has(engine.id)) {
        this.records.delete(engine.id);
        this.items.get(engine.id)?.hide();
        return;
      }
      let record = this.records.get(engine.id);
      // Another window may have asked the service since; its answer saves a request.
      const other = engine.local ? undefined : shared[engine.id];
      if (isRecord(other) && other.fetchedAt > (record?.fetchedAt ?? -Infinity)) record = other;
      const now = this.now();
      if (this.isDue(engine, record, force, interval, now)) {
        record = await this.read(engine, record, interval, now);
        if (!engine.local) changes[engine.id] = record;
      }
      if (record) this.records.set(engine.id, record);
      else this.records.delete(engine.id);
      this.render(engine);
    }));
    if (this.sharedFile && Object.keys(changes).length) await this.writeShared(changes);
  }

  // Codex is local and read on every tick. A service is asked when its interval is over or on a
  // click, never before the wait that follows a failure; and a click does not cut short a wait
  // that the service itself asked for.
  isDue(engine, record, force, interval, now) {
    if (engine.local || !record) return true;
    if (record.retryAt) return now >= record.retryAt || (force && !record.hold);
    return force || now - record.fetchedAt >= interval;
  }

  async read(engine, record, interval, now) {
    let result;
    try { result = await this.readers[engine.id](); } catch (error) { result = { state: 'error', message: error.message }; }
    // An engine that is not there yet is cheap to look for again on the next tick.
    if (result.state === 'absent') return null;
    if (result.state === 'ok') {
      return { fetchedAt: now, result, lastGood: { limits: result.limits, at: now }, failures: 0, retryAt: null, hold: false };
    }
    // Local files have nothing to wait for, and an old figure would hide that they cannot be read.
    if (engine.local) return { fetchedAt: now, result, lastGood: null, failures: 0, retryAt: null, hold: false };
    const failures = (record?.failures ?? 0) + 1;
    return {
      fetchedAt: now,
      result,
      lastGood: record?.lastGood ?? null,
      failures,
      retryAt: now + waitAfterFailure(result, failures, interval),
      hold: result.limited === true || typeof result.retryAfterMs === 'number'
    };
  }

  render(engine) {
    const item = this.items.get(engine.id);
    if (!item) return;
    const record = this.records.get(engine.id);
    if (!record) {
      item.hide();
      return;
    }
    const now = this.now();
    const { result, lastGood } = record;
    const failed = result.state === 'error';
    const waiting = failed && record.retryAt > now;
    const clickable = !(waiting && record.hold);
    const limits = failed ? lastGood?.limits : result.limits;
    if (!limits) {
      // A service that asked to wait is not broken: the clock says the bar is waiting for it.
      item.text = `$(${record.hold ? 'clock' : 'warning'}) ${engine.name}`;
      item.backgroundColor = undefined;
      item.tooltip = [
        result.message,
        waiting ? `Siguiente intento a las ${clockTime(record.retryAt)}.` : '',
        clickable ? 'Clic para actualizar.' : ''
      ].filter(Boolean).join(' ');
      item.show();
      return;
    }
    const usage = describeUsage(engine.name, currentLimits(limits, now), now);
    // $(history) marks figures kept from the last good answer while the service cannot be asked.
    item.text = `$(${engine.icon}) ${usage.text}${failed ? ' $(history)' : ''}`;
    item.backgroundColor = usage.level === 'ok' ? undefined
      : new this.vscode.ThemeColor(usage.level === 'error' ? 'statusBarItem.errorBackground' : 'statusBarItem.warningBackground');
    const tooltip = new this.vscode.MarkdownString();
    tooltip.appendMarkdown(`**Uso de ${engine.name}**\n\n| Límite | Uso | Reinicio |\n|---|---:|---|\n`);
    for (const row of usage.rows) {
      tooltip.appendMarkdown(`| ${escapeMarkdown(row.label)} | ${row.percent}% | ${escapeMarkdown(row.reset)} |\n`);
    }
    const note = failed
      ? [`Datos de las ${clockTime(lastGood.at)}`, String(result.message).replace(/\.$/, ''),
        waiting ? `siguiente intento a las ${clockTime(record.retryAt)}` : '', clickable ? 'clic para actualizar' : '']
      : [`Actualizado ${new Date(record.fetchedAt).toLocaleTimeString('es-ES')}`, 'clic para actualizar'];
    tooltip.appendMarkdown(`\n_${note.filter(Boolean).map(escapeMarkdown).join(' · ')}_`);
    item.tooltip = tooltip;
    item.show();
  }

  async readShared() {
    try {
      const data = JSON.parse(await fsp.readFile(this.sharedFile, 'utf8'));
      return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch {
      return {};
    }
  }

  // The file is read again just before writing, so what another window saved for another engine
  // stays. Sharing only saves requests: if the file cannot be written, each window goes on alone.
  async writeShared(changes) {
    const temporary = `${this.sharedFile}.${process.pid}.tmp`;
    try {
      const data = { ...(await this.readShared()), ...changes };
      for (const [id, record] of Object.entries(changes)) if (!record) delete data[id];
      await fsp.mkdir(path.dirname(this.sharedFile), { recursive: true });
      await fsp.writeFile(temporary, JSON.stringify(data));
      await fsp.rename(temporary, this.sharedFile);
    } catch {
      await fsp.rm(temporary, { force: true }).catch(() => {});
    }
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const disposable of this.disposables) disposable.dispose();
    this.disposables = [];
    for (const item of this.items.values()) item.dispose();
    this.items.clear();
    this.records.clear();
  }
}

module.exports = { UsageBar };
