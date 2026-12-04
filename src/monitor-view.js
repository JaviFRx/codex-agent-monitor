'use strict';

const crypto = require('node:crypto');

class MonitorViewProvider {
  constructor(vscode, store, onFirstResolve, openThread, renameThread) {
    this.vscode = vscode;
    this.store = store;
    this.onFirstResolve = onFirstResolve;
    this.openThread = openThread;
    this.renameThread = renameThread;
    this.view = undefined;
  }

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = createHtml(crypto.randomBytes(16).toString('hex'));
    view.webview.onDidReceiveMessage(async (message) => {
      if (message?.type === 'ready') {
        this.refresh();
        return;
      }
      if (message?.type !== 'open' && message?.type !== 'dismiss' && message?.type !== 'rename') return;
      const id = message.id;
      if (typeof id !== 'string' || !this.store.getSnapshot().agents.some((agent) =>
        agent.id === id && !agent.parentId && !agent.isSubagent && !agent.agentPath)) return;
      try {
        if (message.type === 'dismiss') await this.store.dismiss(id);
        else if (message.type === 'rename') await this.renameThread(id);
        else {
          await this.openThread(id);
          await this.store.markSeen(id);
        }
      } catch {
        this.vscode.window.showWarningMessage(
          message.type === 'dismiss' ? 'No se pudo marcar la conversación como acabada.'
            : message.type === 'rename' ? 'No se pudo cambiar el nombre de la conversación.'
              : 'No se pudo abrir la conversación.'
        );
      }
    });
    this.onFirstResolve?.(view);
    view.onDidDispose(() => {
      if (this.view === view) this.view = undefined;
    });
  }

  refresh() {
    if (!this.view) return;
    const snapshot = this.store.getSnapshot();
    const unread = snapshot.agents.filter((agent) => agent.unread).length;
    if (unread !== this.lastBadge) {
      this.lastBadge = unread;
      this.view.badge = unread ? { value: unread, tooltip: `${unread} chat${unread === 1 ? '' : 's'} terminado${unread === 1 ? '' : 's'} sin ver` } : undefined;
    }
    this.view.webview.postMessage({ type: 'snapshot', snapshot });
  }
}

function createHtml(nonce) {
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
  <style nonce="${nonce}">
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 6px 6px 18px; color: var(--vscode-foreground); font: 13px/1.35 var(--vscode-font-family); }
    .summary { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin: 0 0 6px; padding: 4px 3px; }
    .summary-label { color: var(--vscode-foreground); font-size: 13px; font-weight: 650; }
    .summary-count { min-width: 18px; padding: 0 5px; border-radius: 8px; color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); font-size: 10px; font-variant-numeric: tabular-nums; text-align: center; }
    .source { margin: 0 3px 9px; color: var(--vscode-descriptionForeground); font-size: 11px; }
    .source.ready { display: none; }
    .source.error { color: var(--vscode-errorForeground); }
    .list { display: block; }
    .row { display: flex; align-items: center; gap: 3px; min-width: 0; min-height: 34px; border-radius: 4px; }
    .search { width: 100%; height: 26px; margin: 0 0 7px; padding: 3px 7px; border: 1px solid var(--vscode-input-border, transparent); border-radius: 3px; outline: none; color: var(--vscode-input-foreground); background: var(--vscode-input-background); font: inherit; }
    .search::placeholder { color: var(--vscode-input-placeholderForeground); }
    .search:focus { border-color: var(--vscode-focusBorder); }
    button { font: inherit; }
    .open { display: flex; align-items: center; gap: 7px; flex: 1; min-width: 0; min-height: 33px; padding: 5px 4px; border: 0; border-radius: 4px; color: inherit; background: transparent; text-align: left; cursor: pointer; }
    .row:hover, .row:focus-within { background: var(--vscode-list-hoverBackground); }
    .open:focus-visible, .action:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
    .action { flex: none; display: grid; place-items: center; width: 20px; height: 24px; padding: 0; border: 0; border-radius: 3px; color: var(--vscode-descriptionForeground); background: transparent; cursor: pointer; font-size: 14px; line-height: 1; opacity: 0; }
    .row:hover .action, .row:focus-within .action { opacity: 1; }
    @media (hover: none) { .action { opacity: 1; } }
    .action:hover { color: var(--vscode-foreground); background: var(--vscode-list-hoverBackground); }
    .title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 500; }
    .engine { flex: none; padding: 0 4px; border-radius: 3px; font-size: 9px; font-weight: 700; letter-spacing: .03em; text-transform: uppercase; line-height: 15px; }
    .engine.claude { color: #d97757; border: 1px solid #d9775766; }
    .engine.codex { color: var(--vscode-descriptionForeground); border: 1px solid var(--vscode-widget-border, #8884); }
    .engine.antigravity { color: var(--vscode-textLink-foreground, #3794ff); border: 1px solid color-mix(in oklab, var(--vscode-textLink-foreground, #3794ff) 40%, transparent); }
    .unread-dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--vscode-notificationsInfoIcon-foreground, #3794ff); }
    .row.unread .title { font-weight: 700; }
    .time { flex: none; color: var(--vscode-descriptionForeground); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .state { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 12px; color: var(--vscode-charts-green, #4ec9b0); }
    .state::before { content: ''; display: inline-block; width: 9px; height: 9px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: thinking 900ms linear infinite; animation-delay: var(--spin-delay, 0ms); }
    .state.waiting { color: var(--vscode-errorForeground, #f14c4c); }
    .state.waiting::before { width: 10px; height: 10px; border: 0; background: currentColor; animation: none; }
    @media (prefers-reduced-motion: no-preference) {
      .state.waiting::before { animation: attention 1200ms ease-in-out infinite; animation-delay: var(--spin-delay, 0ms); }
    }
    @keyframes attention { 50% { opacity: .25; } }
    @keyframes thinking { to { transform: rotate(360deg); } }
    body.paused .state::before { animation-play-state: paused; }
    .state-label { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
    .empty { padding: 13px 8px; border: 1px dashed var(--vscode-panel-border, var(--vscode-widget-border)); border-radius: 4px; color: var(--vscode-descriptionForeground); text-align: center; }
  </style>
</head>
<body>
  <input id="search" class="search" type="search" placeholder="Buscar chats recientes" aria-label="Buscar chats recientes" autocomplete="off" spellcheck="false">
  <div class="summary"><span class="summary-label">Chats de este proyecto</span><span id="count" class="summary-count">0</span></div>
  <p id="source" class="source" role="status"></p>
  <main id="agents" class="list" role="list" aria-label="Chats de Codex, Claude y Gemini de este proyecto"></main>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const list = document.getElementById('agents');
    const count = document.getElementById('count');
    const source = document.getElementById('source');
    const search = document.getElementById('search');
    const syncVisibility = () => document.body.classList.toggle('paused', document.hidden);
    document.addEventListener('visibilitychange', syncVisibility);
    syncVisibility();
    const states = { running: 'Pensando…', stale: 'Sin actividad', waiting: 'Esperando tu respuesta', idle: 'En espera', complete: 'Terminado', error: 'Error' };
    // Row tag and tooltip name of each engine.
    const engines = { codex: ['Codex', 'Codex'], claude: ['Claude', 'Claude Code'], antigravity: ['Gemini', 'Gemini · Antigravity'] };
    let currentSnapshot = { agents: [] };
    function element(tag, className, value) {
      const node = document.createElement(tag);
      node.className = className;
      if (value !== undefined && value !== null) node.textContent = String(value);
      return node;
    }
    function relativeTime(value) {
      if (!value) return '';
      const timestamp = new Date(value).getTime();
      if (Number.isNaN(timestamp)) return '';
      const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60000));
      if (minutes < 1) return '<1 min';
      if (minutes < 60) return minutes + ' m';
      if (minutes < 1440) return Math.floor(minutes / 60) + ' h';
      if (minutes < 10080) return Math.floor(minutes / 1440) + ' d';
      return new Date(timestamp).toLocaleDateString();
    }
    function render() {
      const snapshot = currentSnapshot;
      const query = search.value.trim().toLocaleLowerCase();
      const agents = (Array.isArray(snapshot?.agents) ? snapshot.agents : [])
        .filter((agent) => !agent.parentId && !agent.isSubagent && !agent.agentPath)
        .filter((agent) => !query || String(agent.title || agent.task || agent.label || 'Chat sin título').toLocaleLowerCase().includes(query));
      count.textContent = String(agents.length);
      const sourceStatus = snapshot?.sourceStatus || 'unavailable';
      source.classList.toggle('error', sourceStatus === 'error');
      const sourceNote = sourceStatus === 'ready' ? snapshot?.sourceNote : '';
      source.classList.toggle('ready', sourceStatus === 'ready' && !sourceNote);
      source.textContent = sourceNote || (sourceStatus === 'ready'
        ? 'Actualizado ' + new Date().toLocaleTimeString()
        : (snapshot?.sourceMessage || 'Esperando actividad local de Codex, Claude y Gemini.'));
      source.title = snapshot?.sourceMessage || source.textContent;
      const rows = agents.map((agent) => {
        const row = element('div', 'row');
        row.setAttribute('role', 'listitem');
        const open = element('button', 'open');
        open.type = 'button';
        const title = element('span', 'title', agent.title || agent.task || agent.label || 'Chat sin título');
        title.title = title.textContent;
        const stateName = String(agent.status || 'idle').toLowerCase();
        const stateDescription = stateName === 'stale' ? 'Turno abierto sin actividad reciente confirmada'
          : (states[stateName] || agent.status || 'Sin estado');
        const engineName = Object.hasOwn(engines, agent.engine) ? agent.engine : 'codex';
        const [engineLabel, engineProduct] = engines[engineName];
        const engineTag = element('span', 'engine ' + engineName, engineLabel);
        engineTag.setAttribute('aria-hidden', 'true');
        open.append(engineTag, title);
        if (stateName === 'running' || stateName === 'waiting') {
          const state = element('span', stateName === 'waiting' ? 'state waiting' : 'state');
          // Rows are rebuilt on every snapshot; a clock-based phase keeps the spinner turning smoothly.
          state.style.setProperty('--spin-delay', '-' + (Date.now() % (stateName === 'waiting' ? 1200 : 900)) + 'ms');
          const indicatorLabel = stateName === 'waiting' ? states.waiting : 'En curso';
          state.append(element('span', 'state-label', indicatorLabel));
          state.title = indicatorLabel;
          open.append(state);
        } else {
          const time = element('span', 'time', relativeTime(agent.updatedAt));
          time.setAttribute('aria-hidden', 'true');
          open.append(time);
          if (agent.unread) {
            row.classList.add('unread');
            const dot = element('span', 'unread-dot');
            dot.title = 'Terminado, sin ver';
            open.append(dot);
          }
        }
        const tooltip = [title.textContent, engineProduct, agent.task, agent.label, agent.detail, stateDescription].filter(Boolean);
        if (agent.updatedAt) {
          const stamp = new Date(agent.updatedAt);
          if (!Number.isNaN(stamp.getTime())) tooltip.push('Actualizado ' + stamp.toLocaleString());
        }
        open.title = tooltip.join('\\n');
        open.setAttribute('aria-label', 'Abrir conversación: ' + title.textContent + '. ' + stateDescription + (agent.unread ? '. Sin ver' : ''));
        open.addEventListener('click', () => vscode.postMessage({ type: 'open', id: agent.id }));
        const rename = element('button', 'action rename', '✎');
        rename.type = 'button';
        rename.title = 'Editar nombre';
        rename.setAttribute('aria-label', 'Editar nombre: ' + title.textContent);
        rename.addEventListener('click', (event) => {
          event.stopPropagation();
          vscode.postMessage({ type: 'rename', id: agent.id });
        });
        const done = element('button', 'action done', '✓');
        done.type = 'button';
        done.title = 'Acabado: quitar del monitor';
        done.setAttribute('aria-label', 'Marcar como acabado: ' + title.textContent);
        done.addEventListener('click', (event) => {
          event.stopPropagation();
          vscode.postMessage({ type: 'dismiss', id: agent.id });
        });
        row.append(open, rename, done);
        return row;
      });
      if (rows.length === 0) rows.push(element('p', 'empty', query ? 'No hay chats que coincidan.' : 'No hay conversaciones pendientes.'));
      const scroll = document.documentElement.scrollTop;
      list.replaceChildren(...rows);
      document.documentElement.scrollTop = scroll;
    }
    search.addEventListener('input', render);
    let lastRendered = '';
    window.addEventListener('message', (event) => {
      if (event.data?.type === 'snapshot') {
        currentSnapshot = event.data.snapshot;
        const key = JSON.stringify([currentSnapshot.agents, currentSnapshot.sourceNote]);
        if (key === lastRendered) return;
        lastRendered = key;
        render();
      }
    });
    window.addEventListener('focus', syncVisibility);
    setInterval(render, 60000);
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}

module.exports = { MonitorViewProvider, createHtml };
