'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { fileURLToPath } = require('node:url');
const { defaultAntigravityDir, readAntigravitySummaries } = require('./antigravity');

const RECENT_MS = 48 * 60 * 60 * 1000;
const MAX_FILES = 600;
const MAX_TASK = 220;
const STORAGE_KEY = 'codexAgentMonitor.activity.v1';

function plainText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TASK);
}

function taskFromMessage(message) {
  const parts = Array.isArray(message?.content) ? message.content : [];
  const text = parts.filter((part) => part?.type === 'input_text').map((part) => part.text || '').join('\n');
  const task = text.match(/(?:^|\n)Payload:\s*([^\n]+)/);
  return plainText(task ? task[1] : text);
}

const ENGINE_NAMES = { codex: 'Codex', claude: 'Claude', antigravity: 'Gemini' };

function engineOf(session) {
  return Object.hasOwn(ENGINE_NAMES, session.engine) ? session.engine : 'codex';
}

function fallbackTitle(session) {
  return session.task || session.nickname
    || (session.isSubagent ? 'Subagente Codex' : `Chat ${ENGINE_NAMES[engineOf(session)]}`);
}

function parseTitleIndex(content) {
  const titles = new Map();
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (typeof row.id !== 'string' || typeof row.thread_name !== 'string') continue;
    const title = row.thread_name.trim();
    if (!title) continue;
    const updatedAt = Date.parse(row.updated_at) || 0;
    const old = titles.get(row.id);
    if (!old || updatedAt >= old.updatedAt) titles.set(row.id, { title, updatedAt });
  }
  return titles;
}

function mergeEntry(existing, incoming) {
  if (!existing) return incoming;
  const newerSession = incoming.updatedAt >= existing.updatedAt ? incoming : existing;
  const newerTitle = (incoming.titleUpdatedAt || 0) >= (existing.titleUpdatedAt || 0) ? incoming : existing;
  return { ...newerSession, title: newerTitle.title || newerSession.title, titleUpdatedAt: newerTitle.titleUpdatedAt || 0 };
}

async function loadTitleIndex(indexPath, cache) {
  try {
    const stat = await fsp.stat(indexPath);
    if (cache?.mtime === stat.mtimeMs && cache?.size === stat.size) return cache.titles;
    const titles = parseTitleIndex(await fsp.readFile(indexPath, 'utf8'));
    if (cache) Object.assign(cache, { mtime: stat.mtimeMs, size: stat.size, titles });
    return titles;
  } catch {
    // The index is optional. Keep titles already retained if it is temporarily unavailable.
    return new Map();
  }
}

function parseRollout(content, filePath, fileMtime) {
  const lines = content.split('\n');
  let meta;
  let task = '';
  let lastTurn = null;
  let lastEventAt = fileMtime;
  const pendingInput = new Set();
  for (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; } // Incomplete final write.
    const payload = row.payload || {};
    // A subagent rollout can contain a copied parent session_meta in its inherited
    // history. Its own first metadata row identifies the file's actual thread.
    if (row.type === 'session_meta' && !meta) meta = payload;
    if (row.type === 'response_item' && payload.type === 'message' && payload.role === 'user') {
      const candidate = taskFromMessage(payload);
      if (candidate && !candidate.startsWith('# AGENTS.md') && !candidate.startsWith('<environment_context>')) {
        // Root threads may receive later instructions; subagents retain their assigned task.
        if (!task || !meta?.parent_thread_id) task = candidate;
      }
    }
    if (row.type === 'response_item' && lastTurn) {
      if (payload.type === 'function_call' && /^(?:functions\.)?request_user_input$/.test(payload.name || '')) {
        pendingInput.add(payload.call_id);
        lastTurn.status = 'waiting';
      } else if (payload.type === 'function_call_output' && pendingInput.delete(payload.call_id)) {
        lastTurn.status = pendingInput.size ? 'waiting' : 'running';
      }
      if (row.timestamp) lastEventAt = Date.parse(row.timestamp) || lastEventAt;
    }
    if (row.type === 'event_msg') {
      if (payload.type === 'task_started') {
        pendingInput.clear();
        lastTurn = { id: payload.turn_id, status: 'running' };
      }
      if (payload.type === 'task_complete' && lastTurn?.id === payload.turn_id) lastTurn.status = 'completed';
      if (payload.type === 'turn_aborted' && lastTurn?.id === payload.turn_id) lastTurn.status = 'aborted';
      if (row.timestamp) lastEventAt = Date.parse(row.timestamp) || lastEventAt;
    }
  }
  if (!meta?.id && !meta?.session_id) return null;
  if (meta.thread_source && !['user', 'subagent'].includes(meta.thread_source)) return null;
  const source = meta.source?.subagent?.thread_spawn || {};
  if (meta.parent_thread_id || meta.thread_source === 'subagent' || meta.source?.subagent || source.parent_thread_id) return null;
  return {
    id: meta.id || meta.session_id,
    parentId: meta.parent_thread_id || source.parent_thread_id || null,
    agentPath: source.agent_path || null,
    nickname: source.agent_nickname || null,
    cwd: meta.cwd || '',
    isSubagent: meta.thread_source === 'subagent' || Boolean(source.parent_thread_id),
    task,
    status: lastTurn?.status || 'idle',
    turnId: lastTurn?.id || null,
    updatedAt: lastEventAt,
    filePath,
  };
}

// Claude Code writes no explicit "turn started" event, and a crashed or killed CLI
// leaves the last turn open. Antigravity likewise keeps its run state if it is killed
// mid-turn. Without writes for this long the turn is treated as over.
const STALE_TURN_MS = 30 * 60 * 1000;

function claudePromptText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  if (content.some((part) => part?.type === 'tool_result')) return null;
  return content.filter((part) => part?.type === 'text').map((part) => part.text || '').join('\n');
}

function claudeTask(text) {
  return plainText(text
    .replace(/<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/\[Image[^\]]*\]/g, ' '));
}

function parseClaudeSession(content, filePath, fileMtime, subagent = false) {
  let cwd = '';
  let task = '';
  let aiTitle = '';
  let customTitle = '';
  let lastTurn = subagent ? { id: path.basename(filePath, '.jsonl'), status: 'running' } : null;
  let lastEventAt = 0;
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.isSidechain && !subagent) continue;
    if (!cwd && typeof row.cwd === 'string') cwd = row.cwd;
    if (row.type === 'ai-title' && row.aiTitle) aiTitle = plainText(row.aiTitle);
    if (row.type === 'custom-title' && row.customTitle) customTitle = plainText(row.customTitle);
    const at = Date.parse(row.timestamp) || 0;
    if (row.type === 'user' && !row.isMeta && row.message?.role === 'user') {
      const text = claudePromptText(row.message);
      if (text === null) {
        if (lastTurn) lastTurn.status = 'running';
        if (at) lastEventAt = Math.max(lastEventAt, at);
        continue;
      }
      if (!text.trim()) continue;
      if (text.startsWith('[Request interrupted')) {
        if (lastTurn) lastTurn.status = 'aborted';
      } else if (!/<local-command-(stdout|stderr|caveat)>/.test(text)) {
        const turnId = row.promptId || row.uuid;
        if (lastTurn?.id !== turnId) lastTurn = { id: turnId, status: 'running' };
        else lastTurn.status = 'running';
        const candidate = claudeTask(text);
        if (candidate) task = candidate;
      }
      if (at) lastEventAt = Math.max(lastEventAt, at);
    } else if (row.type === 'assistant') {
      // Continuations (including stop-hook retries) need not have a new user prompt.
      if (lastTurn && (row.message?.stop_reason === 'tool_use'
        || row.message?.content?.some?.((part) => part?.type === 'tool_use'))) lastTurn.status = 'running';
      if (lastTurn && row.message?.stop_reason && row.message.stop_reason !== 'tool_use') lastTurn.status = 'completed';
      if (lastTurn && row.message?.content?.some?.((part) => part?.type === 'tool_use' && ['AskUserQuestion', 'ExitPlanMode'].includes(part.name))) lastTurn.status = 'waiting';
      if (at) lastEventAt = Math.max(lastEventAt, at);
    } else if (row.type === 'api-request') {
      if (lastTurn) lastTurn.status = 'running';
      if (at) lastEventAt = Math.max(lastEventAt, at);
    } else if (row.type === 'system' && (row.subtype === 'stop_hook_summary' || row.subtype === 'turn_duration')) {
      if (lastTurn?.status === 'running') lastTurn.status = 'completed';
      if (at) lastEventAt = Math.max(lastEventAt, at);
    }
  }
  if (!lastTurn) return null;
  return {
    id: path.basename(filePath, '.jsonl'),
    engine: 'claude',
    parentId: null,
    agentPath: null,
    nickname: null,
    cwd,
    isSubagent: false,
    task,
    title: customTitle || aiTitle,
    status: lastTurn.status,
    turnId: lastTurn.id,
    updatedAt: lastEventAt || fileMtime,
    filePath,
  };
}

// Same scheme Claude Code uses for ~/.claude/projects/<dir>: every non-alphanumeric becomes '-'.
function claudeProjectKey(value) {
  return String(value).replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
}

async function collectClaudeFilesAsync(projectsDir, roots, cutoff, files) {
  let projects;
  try { projects = await fsp.readdir(projectsDir, { withFileTypes: true }); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const keys = roots.map(claudeProjectKey);
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const key = project.name.toLowerCase();
    if (keys.length && !keys.some((root) => key === root || key.startsWith(root + '-'))) continue;
    const projectPath = path.join(projectsDir, project.name);
    let entries;
    try { entries = await fsp.readdir(projectPath, { withFileTypes: true }); } catch { continue; }
    // Subagent transcripts live in nested folders; only top-level files are user chats.
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const fullPath = path.join(projectPath, entry.name);
      try {
        const stat = await fsp.stat(fullPath);
        if (stat.mtimeMs >= cutoff) files.push({ path: fullPath, mtime: stat.mtimeMs, size: stat.size, engine: 'claude' });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
}

async function claudeSubagentActivity(session, now, cache) {
  const directory = path.join(path.dirname(session.filePath), session.id, 'subagents');
  let entries;
  try { entries = await fsp.readdir(directory, { withFileTypes: true }); } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  let activeAt = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    const filePath = path.join(directory, entry.name);
    try {
      const stat = await fsp.stat(filePath);
      if (now - stat.mtimeMs > STALE_TURN_MS) continue;
      const cached = cache?.get(filePath);
      const parsed = cached?.mtime === stat.mtimeMs && cached?.size === stat.size
        ? cached.parsed
        : parseClaudeSession(await fsp.readFile(filePath, 'utf8'), filePath, stat.mtimeMs, true);
      cache?.set(filePath, { mtime: stat.mtimeMs, size: stat.size, parsed });
      if (parsed?.status === 'running') activeAt = Math.max(activeAt, parsed.updatedAt);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return activeAt;
}

// Values of Antigravity's run state while the agent is still working on a turn.
const ANTIGRAVITY_RUNNING = new Set(['CASCADE_RUN_STATUS_RUNNING', 'CASCADE_RUN_STATUS_BUSY', 'CASCADE_RUN_STATUS_CANCELING']);

// Antigravity stores times as "2026-11-28 09:12:34.77384+00:00". Date.parse reads that form
// loosely and turns its empty value (year 1) into a date in 2001, so it is normalized first.
function antigravityTime(value) {
  const match = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(\.\d{1,3})?\d*\s*(Z|[+-]\d\d:\d\d)?$/.exec(String(value || '').trim());
  if (!match) return 0;
  return Math.max(0, Date.parse(`${match[1]}T${match[2]}${match[3] || ''}${match[4] || 'Z'}`) || 0);
}

function fileUriPaths(value) {
  let uris;
  try { uris = JSON.parse(value || '[]'); } catch { return []; }
  if (!Array.isArray(uris)) return [];
  return uris.flatMap((uri) => {
    try { return typeof uri === 'string' && uri.startsWith('file:') ? [fileURLToPath(uri)] : []; }
    catch { return []; } // A folder written on another platform.
  });
}

// Antigravity marks a chat idle as soon as it hands work to a subagent, and the chat's own row
// stops moving until the subagent reports back. What the conversations a chat started are doing
// therefore decides whether its turn is still open and when it last moved.
function antigravitySubagentActivity(rows, now) {
  const parentOf = new Map(rows.map((row) => [row.conversation_id, row.parent_conversation_id]));
  const activity = new Map();
  for (const row of rows) {
    let chat = row.parent_conversation_id;
    if (!chat) continue;
    // A subagent can start its own; all of them count for the chat at the top.
    for (let depth = 0; depth < 16 && parentOf.get(chat); depth += 1) chat = parentOf.get(chat);
    const updatedAt = antigravityTime(row.last_modified_time);
    const entry = activity.get(chat) || { running: false, updatedAt: 0 };
    // A subagent whose backend was killed keeps its run state for good.
    if (ANTIGRAVITY_RUNNING.has(row.status) && now - updatedAt <= STALE_TURN_MS) entry.running = true;
    entry.updatedAt = Math.max(entry.updatedAt, updatedAt);
    activity.set(chat, entry);
  }
  return activity;
}

// One row of Antigravity's conversation_summaries table. `roots` are resolved, lower-case folders;
// `subagents` is the entry of antigravitySubagentActivity for this conversation, if it started any.
function parseAntigravitySummary(row, roots = [], subagents = {}) {
  const id = row?.conversation_id;
  if (typeof id !== 'string' || !id) return null;
  // A conversation started by another one is a subagent; only main chats are listed.
  if (row.parent_conversation_id || Number(row.nesting_depth) > 0) return null;
  const folders = fileUriPaths(row.workspace_uris);
  const title = plainText(row.title);
  const preview = plainText(row.preview);
  // not_fully_idle is the flag Antigravity's own "agent running" indicator reads: the chat, or
  // something it started, is still working.
  const working = ANTIGRAVITY_RUNNING.has(row.status) || Number(row.not_fully_idle) > 0 || Boolean(subagents.running);
  return {
    id,
    engine: 'antigravity',
    parentId: null,
    agentPath: null,
    nickname: null,
    cwd: folders.find((folder) => sameWorkspace(folder, roots)) || folders[0] || '',
    isSubagent: false,
    task: preview === title ? '' : preview,
    title,
    status: working ? 'running' : Number(row.step_count) > 0 ? 'completed' : 'idle',
    // Every user message moves this time, so it identifies the turn.
    turnId: String(row.last_user_input_time || '') || null,
    updatedAt: Math.max(antigravityTime(row.last_modified_time), subagents.updatedAt || 0),
  };
}

// Only a missing source counts as absent; anything else unreadable must surface as an error.
async function directoryExists(directory) {
  try { await fsp.stat(directory); return true; } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function collectFiles(directory, cutoff, files) {
  let entries;
  try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      collectFiles(fullPath, cutoff, files);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      const stat = fs.statSync(fullPath);
      if (stat.mtimeMs >= cutoff) files.push({ path: fullPath, mtime: stat.mtimeMs, size: stat.size });
    }
  }
}

async function collectFilesAsync(directory, cutoff, files) {
  let entries;
  try { entries = await fsp.readdir(directory, { withFileTypes: true }); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await collectFilesAsync(fullPath, cutoff, files);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      const stat = await fsp.stat(fullPath);
      if (stat.mtimeMs >= cutoff) files.push({ path: fullPath, mtime: stat.mtimeMs, size: stat.size });
    }
  }
}

function sameWorkspace(cwd, roots) {
  if (!roots.length) return true;
  if (!cwd) return false;
  const normalized = path.resolve(cwd).toLowerCase();
  return roots.some((root) => normalized === root || normalized.startsWith(root + path.sep));
}

function agentFromSession(session) {
  const status = session.status === 'waiting' ? 'waiting' : session.status === 'running' ? 'running'
    : session.status === 'completed' || session.status === 'aborted' ? 'complete' : 'idle';
  const engine = engineOf(session);
  return {
    id: session.id,
    engine,
    parentId: session.parentId,
    title: session.title || fallbackTitle(session),
    label: session.nickname || session.agentPath || (session.isSubagent ? 'Subagente' : 'Agente principal'),
    status,
    task: session.task || (session.isSubagent ? 'Tarea sin descripción' : `Sesión ${ENGINE_NAMES[engine]}`),
    detail: session.status === 'aborted' ? 'Turno cancelado'
      : undefined,
    updatedAt: new Date(session.updatedAt).toISOString(),
  };
}

function snapshotFromSessions(sessions, files, now) {
  const agents = [...sessions.values()].filter((session) => session.status === 'running' || session.status === 'waiting')
    .map((session) => agentFromSession(session))
    .sort((a, b) => (a.parentId === b.id ? 1 : b.parentId === a.id ? -1 : a.label.localeCompare(b.label)));
  return {
    agents,
    sourceStatus: 'ready',
    sourceMessage: `Sesiones locales · ${new Date(now).toLocaleTimeString()} · ${files.length} archivos recientes`,
  };
}

function keepNewestSession(sessions, parsed) {
  const previous = sessions.get(parsed.id);
  if (!previous || parsed.updatedAt > previous.updatedAt) sessions.set(parsed.id, parsed);
}

function buildSnapshot({ sessionsDir, workspaceRoots = [], now = Date.now(), recentMs = RECENT_MS, cache } = {}) {
  if (!fs.existsSync(sessionsDir)) {
    return { agents: [], sourceStatus: 'unavailable', sourceMessage: 'No se encontraron sesiones locales de Codex.' };
  }
  const files = [];
  collectFiles(sessionsDir, now - recentMs, files);
  files.sort((a, b) => b.mtime - a.mtime);
  const roots = workspaceRoots.map((root) => path.resolve(root).toLowerCase());
  const sessions = new Map();
  for (const file of files.slice(0, MAX_FILES)) {
    try {
      const cached = cache?.get(file.path);
      const parsed = cached?.mtime === file.mtime && cached?.size === file.size
        ? cached.parsed
        : parseRollout(fs.readFileSync(file.path, 'utf8'), file.path, file.mtime);
      if (cache && (cached?.mtime !== file.mtime || cached?.size !== file.size)) cache.set(file.path, { mtime: file.mtime, size: file.size, parsed });
      if (parsed && sameWorkspace(parsed.cwd, roots)) keepNewestSession(sessions, parsed);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return snapshotFromSessions(sessions, files, now);
}

async function scanSessionsAsync({ sessionsDir, claudeDir, antigravityDir, antigravityCache, workspaceRoots = [], now = Date.now(), recentMs = RECENT_MS, cache } = {}) {
  const hasCodex = await directoryExists(sessionsDir);
  const hasClaude = Boolean(claudeDir) && await directoryExists(claudeDir);
  const gemini = antigravityDir ? await readAntigravitySummaries(antigravityDir, antigravityCache) : { available: false, rows: [] };
  if (!hasCodex && !hasClaude && !gemini.available) {
    return { sessions: new Map(), files: [], sourceStatus: 'unavailable', note: gemini.note };
  }
  const roots = workspaceRoots.map((root) => path.resolve(root).toLowerCase());
  const files = [];
  if (hasCodex) await collectFilesAsync(sessionsDir, now - recentMs, files);
  if (hasClaude) await collectClaudeFilesAsync(claudeDir, roots, now - recentMs, files);
  files.sort((a, b) => b.mtime - a.mtime);
  const sessions = new Map();
  for (const file of files.slice(0, MAX_FILES)) {
    try {
      const cached = cache?.get(file.path);
      const parse = file.engine === 'claude' ? parseClaudeSession : parseRollout;
      let parsed = cached?.mtime === file.mtime && cached?.size === file.size
        ? cached.parsed
        : parse(await fsp.readFile(file.path, 'utf8'), file.path, file.mtime);
      if (cache && (cached?.mtime !== file.mtime || cached?.size !== file.size)) cache.set(file.path, { mtime: file.mtime, size: file.size, parsed });
      if (parsed?.engine === 'claude' && parsed.status === 'running' && now - file.mtime > STALE_TURN_MS) {
        parsed = { ...parsed, status: 'completed' };
      }
      if (parsed && sameWorkspace(parsed.cwd, roots)) {
        if (parsed.engine === 'claude') {
          const activeAt = await claudeSubagentActivity(parsed, now, cache);
          if (activeAt && parsed.status !== 'waiting') parsed = { ...parsed, status: 'running', updatedAt: Math.max(parsed.updatedAt, activeAt) };
        }
        keepNewestSession(sessions, parsed);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const subagents = antigravitySubagentActivity(gemini.rows, now);
  for (const row of gemini.rows) {
    let parsed = parseAntigravitySummary(row, roots, subagents.get(row.conversation_id));
    if (!parsed || parsed.updatedAt < now - recentMs || !sameWorkspace(parsed.cwd, roots)) continue;
    if (parsed.status === 'running' && now - parsed.updatedAt > STALE_TURN_MS) parsed = { ...parsed, status: 'completed' };
    keepNewestSession(sessions, parsed);
  }
  return { sessions, files, sourceStatus: 'ready', note: gemini.note };
}

async function buildSnapshotAsync(options = {}) {
  const now = options.now ?? Date.now();
  const result = await scanSessionsAsync({ ...options, now });
  if (result.sourceStatus === 'unavailable') {
    return { agents: [], sourceStatus: 'unavailable', sourceMessage: 'No se encontraron sesiones locales de Codex, Claude ni Gemini.' };
  }
  return snapshotFromSessions(result.sessions, result.files, now);
}

class ActivityStore {
  constructor({ onDidChange, sessionsDir, claudeDir, antigravityDir, indexPath, workspaceRoots, now, intervalMs = 3000, storage } = {}) {
    this.onDidChange = onDidChange || (() => {});
    this.sessionsDir = sessionsDir || path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
    this.claudeDir = claudeDir === undefined
      ? path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects')
      : claudeDir;
    this.antigravityDir = antigravityDir === undefined ? defaultAntigravityDir() : antigravityDir;
    this.antigravityCache = {};
    this.sourceNote = '';
    this.indexPath = indexPath || path.join(path.dirname(this.sessionsDir), 'session_index.jsonl');
    this.workspaceRoots = workspaceRoots || [];
    this.now = now || Date.now;
    this.startedAt = this.now();
    this.intervalMs = intervalMs;
    this.storage = storage;
    this.cache = new Map();
    this.titleIndexCache = {};
    const saved = storage?.get(STORAGE_KEY) || {};
    this.retained = new Map((saved.retained || []).filter((entry) => entry?.id).map((entry) => [entry.id, { ...entry }]));
    this.dismissed = new Map((saved.dismissed || []).filter((entry) => entry?.id).map((entry) => [entry.id, { ...entry }]));
    this.clearedDismissals = new Map();
    this.seen = new Map((saved.seen || []).filter((entry) => entry?.id).map((entry) => [entry.id, { ...entry }]));
    // Chats finished before unread tracking existed must not all appear as unread.
    this.trackingSince = saved.trackingSince || this.startedAt;
    this.persistChain = Promise.resolve();
    this.snapshot = { agents: [], sourceStatus: 'unavailable', sourceMessage: 'Buscando sesiones locales de Codex, Claude y Gemini…' };
  }

  start() {
    this.refresh();
    if (!this.timer) this.timer = setInterval(() => this.refresh(), this.intervalMs);
  }

  async refresh() {
    if (this.refreshing) {
      this.refreshAgain = true;
      return;
    }
    this.refreshing = true;
    try {
      this.syncFromStorage();
      const now = this.now();
      const [result, titles] = await Promise.all([
        scanSessionsAsync({
          sessionsDir: this.sessionsDir, claudeDir: this.claudeDir,
          antigravityDir: this.antigravityDir, antigravityCache: this.antigravityCache,
          workspaceRoots: this.workspaceRoots, now, cache: this.cache
        }),
        loadTitleIndex(this.indexPath, this.titleIndexCache),
      ]);
      this.sourceNote = result.note || '';
      for (const [id, record] of titles) {
        if (this.retained.has(id)) {
          const entry = this.retained.get(id);
          if (record.updatedAt >= (entry.titleUpdatedAt || 0)) {
            entry.title = record.title;
            entry.titleUpdatedAt = record.updatedAt;
          }
        }
      }
      if (result.sourceStatus === 'ready') {
        for (const session of result.sessions.values()) {
          const marker = this.dismissed.get(session.id);
          if (marker && session.turnId !== marker.turnId && session.updatedAt > marker.at) {
            this.dismissed.delete(session.id);
            this.clearedDismissals.set(session.id, marker);
          } else if (marker) {
            continue;
          }
          const seen = this.retained.has(session.id);
          const newlyActive = session.status === 'running';
          const finishedSinceStart = session.status !== 'idle' && session.updatedAt >= this.startedAt;
          const recentRootChat = !session.parentId && !session.isSubagent && session.status !== 'idle';
          if (seen || newlyActive || finishedSinceStart || recentRootChat) {
            const { id, engine, parentId, agentPath, nickname, cwd, isSubagent, task, status, turnId, updatedAt } = session;
            // Claude and Gemini titles come with the session itself; a local rename (titleUpdatedAt > 0) keeps priority.
            const indexed = titles.get(id) || (session.title ? { title: session.title, updatedAt: 0 } : undefined);
            const retained = this.retained.get(id);
            const useIndexedTitle = indexed && indexed.updatedAt >= (retained?.titleUpdatedAt || 0);
            const title = (useIndexedTitle ? indexed.title : retained?.title) || fallbackTitle(session);
            const titleUpdatedAt = (useIndexedTitle ? indexed.updatedAt : retained?.titleUpdatedAt) || 0;
            this.retained.set(id, { id, engine, parentId, agentPath, nickname, cwd, isSubagent, task, status, turnId, updatedAt, title, titleUpdatedAt, filePath: session.filePath });
          }
        }
      }
      this.updateSnapshot(result.sourceStatus, result.files.length, now);
      await this.persist();
    } catch (error) {
      this.updateSnapshot('error', 0, this.now(), `No se pudo actualizar la actividad local: ${error.code || error.name}`);
    } finally {
      this.refreshing = false;
    }
    this.onDidChange();
    if (this.refreshAgain) {
      this.refreshAgain = false;
      queueMicrotask(() => this.refresh());
    }
  }

  updateSnapshot(sourceStatus, fileCount, now, sourceMessage) {
    const roots = this.workspaceRoots.map((root) => path.resolve(root).toLowerCase());
    const agents = [...this.retained.values()]
      .filter((session) => !session.parentId && !session.isSubagent && !session.agentPath
        && sameWorkspace(session.cwd, roots)
        && this.dismissed.get(session.id)?.turnId !== session.turnId)
      .map((session) => {
        const agent = agentFromSession(session);
        agent.unread = agent.status === 'complete' && Boolean(session.turnId)
          && session.updatedAt >= this.trackingSince
          && this.seen.get(session.id)?.turnId !== session.turnId;
        return agent;
      })
      .sort((a, b) => (a.parentId === b.id ? 1 : b.parentId === a.id ? -1
        : (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)));
    this.snapshot = {
      agents,
      sourceStatus,
      sourceMessage: sourceMessage || (sourceStatus === 'ready'
        ? `Sesiones locales · ${new Date(now).toLocaleTimeString()} · ${fileCount} archivos recientes`
        : 'No se encontraron sesiones locales de Codex, Claude ni Gemini; se conservan los chats pendientes.'),
      // Why one engine is missing while the others are listed.
      sourceNote: this.sourceNote || undefined,
    };
  }

  syncFromStorage() {
    if (!this.storage) return;
    const remote = this.storage.get(STORAGE_KEY) || {};
    for (const entry of remote.retained || []) {
      if (!entry?.id) continue;
      const local = this.retained.get(entry.id);
      this.retained.set(entry.id, mergeEntry(local, entry));
    }
    for (const entry of remote.dismissed || []) {
      if (!entry?.id) continue;
      const cleared = this.clearedDismissals.get(entry.id);
      if (cleared?.turnId === entry.turnId && cleared?.at === entry.at) continue;
      const local = this.dismissed.get(entry.id);
      if (!local || entry.at > local.at) this.dismissed.set(entry.id, entry);
    }
    for (const [id, marker] of this.dismissed) {
      if (this.retained.get(id)?.turnId === marker.turnId) this.retained.delete(id);
    }
    for (const entry of remote.seen || []) {
      if (!entry?.id) continue;
      const local = this.seen.get(entry.id);
      if (!local || entry.at > local.at) this.seen.set(entry.id, entry);
    }
    if (remote.trackingSince && remote.trackingSince < this.trackingSince) this.trackingSince = remote.trackingSince;
  }

  persist() {
    if (!this.storage) return Promise.resolve();
    this.persistChain = this.persistChain.catch(() => {}).then(async () => {
      const remote = this.storage.get(STORAGE_KEY) || {};
      const retained = new Map((remote.retained || []).filter((entry) => entry?.id).map((entry) => [entry.id, entry]));
      const dismissed = new Map((remote.dismissed || []).filter((entry) => entry?.id).map((entry) => [entry.id, entry]));
      for (const [id, entry] of this.retained) {
        retained.set(id, mergeEntry(retained.get(id), entry));
      }
      for (const [id, entry] of this.dismissed) {
        if (!dismissed.has(id) || entry.at >= dismissed.get(id).at) dismissed.set(id, entry);
      }
      const cleared = [...this.clearedDismissals];
      for (const [id, marker] of cleared) {
        const current = dismissed.get(id);
        if (current?.turnId === marker.turnId && current?.at === marker.at) dismissed.delete(id);
      }
      for (const [id, marker] of dismissed) {
        if (retained.get(id)?.turnId === marker.turnId) retained.delete(id);
      }
      const seen = new Map((remote.seen || []).filter((entry) => entry?.id).map((entry) => [entry.id, entry]));
      for (const [id, entry] of this.seen) {
        if (!seen.has(id) || entry.at >= seen.get(id).at) seen.set(id, entry);
      }
      for (const id of seen.keys()) {
        if (!retained.has(id)) seen.delete(id);
      }
      const trackingSince = Math.min(remote.trackingSince || this.trackingSince, this.trackingSince);
      const value = { retained: [...retained.values()], dismissed: [...dismissed.values()], seen: [...seen.values()], trackingSince };
      if (JSON.stringify(value) !== JSON.stringify(remote)) await this.storage.update(STORAGE_KEY, value);
      for (const [id, marker] of cleared) {
        if (this.clearedDismissals.get(id) === marker) this.clearedDismissals.delete(id);
      }
    });
    return this.persistChain;
  }

  async dismiss(id) {
    if (!this.retained.has(id)) return false;
    const entry = this.retained.get(id);
    const previousMarker = this.dismissed.get(id);
    this.clearedDismissals.delete(id);
    this.dismissed.set(id, { id, turnId: entry.turnId, at: this.now() });
    this.retained.delete(id);
    try {
      await this.persist();
    } catch (error) {
      this.retained.set(id, entry);
      if (previousMarker) this.dismissed.set(id, previousMarker);
      else this.dismissed.delete(id);
      this.updateSnapshot(this.snapshot.sourceStatus, 0, this.now(), this.snapshot.sourceMessage);
      this.onDidChange();
      throw error;
    }
    this.updateSnapshot(this.snapshot.sourceStatus, 0, this.now(), this.snapshot.sourceMessage);
    this.onDidChange();
    return true;
  }

  async markSeen(id) {
    const entry = this.retained.get(id);
    if (!entry?.turnId || this.seen.get(id)?.turnId === entry.turnId) return;
    this.seen.set(id, { id, turnId: entry.turnId, at: this.now() });
    this.updateSnapshot(this.snapshot.sourceStatus, 0, this.now(), this.snapshot.sourceMessage);
    this.onDidChange();
    await this.persist();
  }

  async setTitle(id, title) {
    const entry = this.retained.get(id);
    if (!entry) return false;
    entry.title = title;
    entry.titleUpdatedAt = this.now();
    this.updateSnapshot(this.snapshot.sourceStatus, 0, this.now(), this.snapshot.sourceMessage);
    this.onDidChange();
    await this.persist();
    return true;
  }

  setWorkspaceRoots(roots) {
    this.workspaceRoots = roots || [];
    this.refresh();
  }

  getSnapshot() { return this.snapshot; }

  getFilePath(id) { return this.retained.get(id)?.filePath; }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

module.exports = { ActivityStore, parseRollout, parseClaudeSession, parseAntigravitySummary, parseTitleIndex, buildSnapshot, buildSnapshotAsync };
