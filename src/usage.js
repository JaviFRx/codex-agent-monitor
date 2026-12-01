'use strict';

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { requestAntigravity } = require('./antigravity');
const { requestCodexAppServer } = require('./codex-app-server');

// Each reader returns { state: 'ok', limits }, { state: 'absent' } when that engine is not in
// use on this machine, or { state: 'error', message }. A limit is { window, label, percent,
// resetsAt }: `window` is 'session' (5 hours), 'week' or 'other', and `resetsAt` is in ms.

const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const GEMINI_QUOTA_METHOD = 'exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary';
const NETWORK_TIMEOUT_MS = 10000;
const CODEX_LOOKBACK_MS = 8 * 24 * 60 * 60 * 1000;
const CODEX_TAIL_BYTES = 512 * 1024;
const CODEX_MAX_FILES = 40;
// What the tail of each session file held, by path, while its size and date stay the same.
const codexTailCache = new Map();

function toTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  return typeof value === 'string' ? Date.parse(value) || null : null;
}

function limit(window, label, percent, resetsAt) {
  return { window, label, percent: Math.min(100, Math.max(0, Math.round(Number(percent) || 0))), resetsAt: toTime(resetsAt) };
}

function failure(message) {
  return { state: 'error', message };
}

// Retry-After holds either seconds or an HTTP date; null when the service did not send it.
function retryAfterMs(response, now = Date.now()) {
  const value = response?.headers?.get?.('retry-after');
  if (typeof value !== 'string' || !value.trim()) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

// A refusal from a service, with the wait it asked for when it said how long.
function refusal(message, response, extra = {}) {
  const wait = retryAfterMs(response);
  return { ...failure(message), ...extra, ...(wait === null ? {} : { retryAfterMs: wait }) };
}

async function collectRollouts(directory, cutoff, files) {
  const entries = await fsp.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await collectRollouts(fullPath, cutoff, files);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try {
        const stat = await fsp.stat(fullPath);
        if (stat.mtimeMs >= cutoff) files.push({ path: fullPath, mtime: stat.mtimeMs, size: stat.size });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
}

// Codex appends its account limits to the session file after every model call.
async function lastRateLimits(file) {
  const handle = await fsp.open(file.path, 'r');
  try {
    const length = Math.min(file.size, CODEX_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, file.size - length);
    const lines = buffer.toString('utf8').split('\n');
    for (let index = lines.length - 1; index >= 0; index--) {
      if (!lines[index].includes('"rate_limits"')) continue;
      let row;
      try { row = JSON.parse(lines[index]); } catch { continue; } // The cut first line or an incomplete last one.
      const limits = row.payload?.rate_limits;
      if (limits?.primary || limits?.secondary) return { limits, at: Date.parse(row.timestamp) || file.mtime };
    }
    return null;
  } finally {
    await handle.close();
  }
}

// Session files write the figures in snake_case and Codex's app-server in camelCase.
function codexLimit(entry, at, now) {
  const used = entry?.used_percent ?? entry?.usedPercent;
  if (typeof used !== 'number') return null;
  const minutes = Number(entry.window_minutes ?? entry.windowDurationMins) || 0;
  const window = minutes === 300 ? 'session' : minutes === 10080 ? 'week' : 'other';
  const label = window === 'session' ? 'Sesión (5 h)' : window === 'week' ? 'Semanal'
    : minutes >= 1440 ? `${Math.round(minutes / 1440)} días` : `${Math.round(minutes / 60)} h`;
  const resetsAtSeconds = entry.resets_at ?? entry.resetsAt;
  const resetsAt = typeof resetsAtSeconds === 'number' ? resetsAtSeconds * 1000
    : typeof entry.resets_in_seconds === 'number' ? at + entry.resets_in_seconds * 1000 : null;
  // Past its reset the window has started again, and nothing has been spent in it since.
  return resetsAt !== null && resetsAt <= now ? limit(window, label, 0, null) : limit(window, label, used, resetsAt);
}

// The account's limits as the app-server reports them: the general `codex` bucket feeds the
// status bar text, and any other bucket (a model with its own limit) appears in the tooltip.
function codexLiveLimits(data, now) {
  const byId = data?.rateLimitsByLimitId;
  const buckets = (byId && typeof byId === 'object' ? Object.values(byId) : []).filter((bucket) => bucket && typeof bucket === 'object');
  if (!buckets.length && data?.rateLimits && typeof data.rateLimits === 'object') buckets.push(data.rateLimits);
  const main = buckets.find((bucket) => bucket.limitId === 'codex') || buckets[0];
  const limits = [];
  for (const bucket of main ? [main, ...buckets.filter((other) => other !== main)] : []) {
    for (const entry of [bucket.primary, bucket.secondary]) {
      const found = codexLimit(entry, now, now);
      if (!found) continue;
      limits.push(bucket === main ? found
        : { ...found, window: 'other', label: `${bucket.limitName || bucket.limitId || 'Otro límite'} · ${found.label}` });
    }
  }
  return limits;
}

// Codex is in use on this machine when it has a sessions folder. With the Codex extension's
// binary, its app-server asks the account's current limits, as the Codex app does; without it,
// the last limits Codex wrote into a session file are the best there is.
async function readCodexUsage(sessionsDir, { now = Date.now(), cache = codexTailCache, executable, request = requestCodexAppServer } = {}) {
  if (!executable) return readCodexSessionUsage(sessionsDir, { now, cache });
  try { await fsp.access(sessionsDir); } catch { return { state: 'absent' }; }
  let data;
  try { data = await request(executable, 'account/rateLimits/read', undefined, { task: 'consultar el uso' }); } catch (error) {
    return failure(error.message);
  }
  const limits = codexLiveLimits(data, now);
  return limits.length ? { state: 'ok', limits } : failure('Codex no devolvió límites de uso.');
}

// The newest limits record in the local session files. Recent sessions may hold none (imported
// chats, and newer Codex versions write `rate_limits: null`), so the search goes on to older ones
// until no older file can hold a newer record.
async function readCodexSessionUsage(sessionsDir, { now, cache }) {
  const files = [];
  try { await collectRollouts(sessionsDir, now - CODEX_LOOKBACK_MS, files); } catch (error) {
    if (error.code === 'ENOENT') return { state: 'absent' };
    return failure(`No se pudieron leer las sesiones de Codex: ${error.code || error.name}`);
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const seen = new Set();
  let latest = null;
  for (const file of files.slice(0, CODEX_MAX_FILES)) {
    // A file changed before the newest record found cannot hold a newer one.
    if (latest && file.mtime < latest.at) break;
    seen.add(file.path);
    let cached = cache.get(file.path);
    if (!cached || cached.mtime !== file.mtime || cached.size !== file.size) {
      try {
        cached = { mtime: file.mtime, size: file.size, found: await lastRateLimits(file) };
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        return failure(`No se pudieron leer las sesiones de Codex: ${error.code || error.name}`);
      }
      cache.set(file.path, cached);
    }
    if (cached.found && (!latest || cached.found.at > latest.at)) latest = cached.found;
  }
  for (const key of cache.keys()) if (!seen.has(key)) cache.delete(key);
  if (!latest) return { state: 'absent' };
  const limits = [latest.limits.primary, latest.limits.secondary].map((entry) => codexLimit(entry, latest.at, now)).filter(Boolean);
  return limits.length ? { state: 'ok', limits } : { state: 'absent' };
}

function claudeCredentialsPath(env = process.env) {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), '.credentials.json');
}

function claudeLimits(data) {
  const limits = [];
  if (data?.five_hour) limits.push(limit('session', 'Sesión (5 h)', data.five_hour.utilization, data.five_hour.resets_at));
  if (data?.seven_day) limits.push(limit('week', 'Semanal', data.seven_day.utilization, data.seven_day.resets_at));
  for (const entry of Array.isArray(data?.limits) ? data.limits : []) {
    if (!entry || entry.kind === 'session' || entry.kind === 'weekly_all') continue;
    const model = entry.scope?.model?.display_name;
    limits.push(limit('other', model ? `Semanal ${model}` : String(entry.kind || 'Otro límite'), entry.percent, entry.resets_at));
  }
  return limits;
}

// Uses the token Claude Code stored on this machine. It goes to Anthropic's API and nowhere else.
async function readClaudeUsage({ credentialsPath = claudeCredentialsPath(), fetchImpl = fetch, timeoutMs = NETWORK_TIMEOUT_MS } = {}) {
  let token;
  try {
    token = JSON.parse(await fsp.readFile(credentialsPath, 'utf8'))?.claudeAiOauth?.accessToken;
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'absent' };
    return failure('No se pudieron leer las credenciales de Claude Code.');
  }
  if (typeof token !== 'string' || !token) return failure('Credenciales sin token. Inicia sesión con `claude`.');
  let response;
  try {
    response = await fetchImpl(CLAUDE_USAGE_URL, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    return failure(`Sin conexión con Claude: ${error.message}`);
  }
  if (response.status === 401) return failure('Token de Claude caducado. Usa Claude Code un momento para que lo renueve.');
  // 429: too many requests for this account. The bar stops asking until the service allows it.
  if (response.status === 429) return refusal('La API de Claude limita las consultas (429).', response, { limited: true });
  if (!response.ok) return refusal(`La API de Claude respondió ${response.status}.`, response);
  let limits;
  try { limits = claudeLimits(await response.json()); } catch { limits = []; }
  return limits.length ? { state: 'ok', limits } : failure('La API de Claude no devolvió límites.');
}

// Antigravity's backend on this machine reports what is left of each model group's limits.
async function readGeminiUsage(antigravityDir, options) {
  try { await fsp.access(antigravityDir); } catch { return { state: 'absent' }; }
  let data;
  try {
    data = await (await requestAntigravity(antigravityDir, GEMINI_QUOTA_METHOD, {}, { timeoutMs: NETWORK_TIMEOUT_MS, ...options })).json();
  } catch (error) {
    // Without a running backend there is nothing to ask until Antigravity is open again.
    return error.status ? failure(`Antigravity respondió ${error.status} al pedir la cuota.`) : { state: 'absent' };
  }
  const groups = (Array.isArray(data?.response?.groups) ? data.response.groups : []).filter((group) => Array.isArray(group?.buckets));
  const gemini = groups.find((group) => group.buckets.some((bucket) => String(bucket?.bucketId).startsWith('gemini'))) || groups[0];
  const limits = [];
  const order = { '5h': 0, weekly: 1 };
  for (const group of gemini ? [gemini, ...groups.filter((other) => other !== gemini)] : []) {
    for (const bucket of [...group.buckets].sort((a, b) => (order[a?.window] ?? 2) - (order[b?.window] ?? 2))) {
      if (typeof bucket?.remainingFraction !== 'number') continue;
      const window = bucket.window === '5h' ? 'session' : bucket.window === 'weekly' ? 'week' : 'other';
      const span = window === 'session' ? '5 h' : window === 'week' ? 'semanal' : String(bucket.displayName || bucket.window || 'límite');
      // Only the Gemini group feeds the status bar text; the other groups appear in the tooltip.
      limits.push(limit(group === gemini ? window : 'other', `${group.displayName || 'Modelos'} · ${span}`,
        (1 - bucket.remainingFraction) * 100, bucket.resetTime));
    }
  }
  return limits.length ? { state: 'ok', limits } : failure('Antigravity no devolvió límites de uso.');
}

function timeLeft(ms) {
  if (ms <= 0) return 'ya';
  const hours = Math.floor(ms / 3600000);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}d ${hours % 24}h`;
  const minutes = Math.floor((ms % 3600000) / 60000);
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

// What one status bar item shows: "Claude 5h 42% · Sem 16% · 5d 8h", how full the fullest limit
// is, and one row per limit for the tooltip.
function describeUsage(name, limits, now = Date.now()) {
  const session = limits.find((entry) => entry.window === 'session');
  const week = limits.find((entry) => entry.window === 'week');
  const parts = [];
  if (session) parts.push(`5h ${session.percent}%`);
  if (week) parts.push(`Sem ${week.percent}%`);
  if (!parts.length && limits[0]) parts.push(`${limits[0].percent}%`);
  const reset = (week || session || limits[0])?.resetsAt;
  if (reset) parts.push(timeLeft(reset - now));
  const worst = Math.max(0, ...limits.map((entry) => entry.percent));
  return {
    text: `${name} ${parts.join(' · ')}`,
    level: worst >= 90 ? 'error' : worst >= 75 ? 'warning' : 'ok',
    rows: limits.map((entry) => ({
      label: entry.label,
      percent: entry.percent,
      reset: entry.resetsAt ? `${new Date(entry.resetsAt).toLocaleString('es-ES', { weekday: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} (${timeLeft(entry.resetsAt - now)})` : '—'
    }))
  };
}

module.exports = { readCodexUsage, readClaudeUsage, readGeminiUsage, describeUsage, timeLeft };
