'use strict';

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUMMARY_DB = 'conversation_summaries.db';
const MAX_ROWS = 200;
const TIMEOUT_MS = 5000;
const SUMMARY_QUERY = `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
  status, parent_conversation_id, nesting_depth, not_fully_idle, last_user_input_time
  FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT ?`;

// The Antigravity extension starts its backend with --app_data_dir=antigravity under ~/.gemini.
function defaultAntigravityDir(env = process.env) {
  return env.CODEX_AGENT_MONITOR_ANTIGRAVITY_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
}

// Built into the Node of VS Code 1.106+. Where it is missing, Codex and Claude chats keep working.
function loadSqlite() {
  try { return require('node:sqlite'); } catch { return null; }
}

// Antigravity keeps one row per conversation here: title, run state, workspace folders and times.
// The database is opened read-only for a single query; Antigravity stays its only writer.
async function readAntigravitySummaries(directory, cache = {}, sqlite = loadSqlite()) {
  const dbPath = path.join(directory, SUMMARY_DB);
  try { await fsp.access(dbPath); } catch (error) {
    if (error.code === 'ENOENT') return { available: false, rows: [] };
    return { available: true, rows: cache.rows || [], note: `Gemini: ${error.code || error.name}` };
  }
  if (!sqlite) return { available: false, rows: [], note: 'Gemini: este VS Code no puede leer la base de Antigravity.' };
  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    cache.rows = db.prepare(SUMMARY_QUERY).all(MAX_ROWS);
    return { available: true, rows: cache.rows };
  } catch (error) {
    // A locked database or a changed schema must not hide the other engines; keep the last good rows.
    return { available: true, rows: cache.rows || [], note: `Gemini: ${error.errstr || error.code || error.name}` };
  } finally {
    try { db?.close(); } catch { /* Never opened. */ }
  }
}

// Each running backend writes its loopback port and request token to daemon/hub_<port>.json.
async function readHubs(directory) {
  const daemonDir = path.join(directory, 'daemon');
  let names;
  try { names = await fsp.readdir(daemonDir); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const hubs = [];
  for (const name of names) {
    if (!/^hub_\d+\.json$/.test(name)) continue;
    try {
      const file = path.join(daemonDir, name);
      const hub = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (Number.isInteger(hub.httpPort) && hub.httpPort > 0 && hub.httpPort < 65536
        && typeof hub.csrfToken === 'string' && hub.csrfToken) {
        hubs.push({ port: hub.httpPort, token: hub.csrfToken, mtime: (await fsp.stat(file)).mtimeMs });
      }
    } catch { /* A backend that is starting or already gone. */ }
  }
  return hubs.sort((a, b) => b.mtime - a.mtime);
}

// Calls one method of the running backend and returns its response. The request only ever goes
// to this machine: the host is fixed and the file supplies just the port. An error carries
// `status` when a backend answered and refused, and none when no backend is running.
async function requestAntigravity(directory, method, body, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const hubs = await readHubs(directory);
  let failure = new Error('Antigravity no está en ejecución.');
  for (const hub of hubs) {
    try {
      const response = await fetchImpl(`http://127.0.0.1:${hub.port}/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': hub.token
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.ok) return response;
      failure = Object.assign(new Error(`Antigravity respondió ${response.status}.`), { status: response.status });
    } catch { /* A stale file from a backend that has exited; try the next one. */ }
  }
  throw failure;
}

// Antigravity's own ConversationService renames the chat, so its title stays the single source.
async function setAntigravityThreadName(directory, id, name, options) {
  if (!THREAD_ID.test(id)) throw new Error('Identificador de conversación inválido.');
  try {
    await requestAntigravity(directory, 'product.v1.ConversationService/UpdateConversation',
      { conversationId: id, annotations: { title: name } }, options);
  } catch (error) {
    if (error.status) throw new Error(`Antigravity rechazó el nuevo nombre (${error.status}).`);
    throw error;
  }
  return name;
}

module.exports = { defaultAntigravityDir, readAntigravitySummaries, requestAntigravity, setAntigravityThreadName };
