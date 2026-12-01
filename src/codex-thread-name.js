'use strict';

const path = require('node:path');
const { requestCodexAppServer } = require('./codex-app-server');

const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_NAME = 200;

function normalizeName(value) {
  if (typeof value !== 'string') throw new Error('El nombre debe ser texto.');
  const name = value.trim();
  if (!name) throw new Error('Escribe un nombre para la conversación.');
  if (name.length > MAX_NAME) throw new Error(`El nombre no puede superar ${MAX_NAME} caracteres.`);
  if (/[\r\n\0-\x1f\x7f]/.test(name)) throw new Error('El nombre debe ocupar una sola línea.');
  return name;
}

function codexExecutable(extensionPath, platform = process.platform, arch = process.arch) {
  const systems = { win32: 'windows', linux: 'linux', darwin: 'macos' };
  const architectures = { x64: 'x86_64', arm64: 'aarch64' };
  const system = systems[platform];
  const architecture = architectures[arch];
  if (!extensionPath || !system || !architecture) throw new Error('No se encontró un binario Codex compatible.');
  return path.join(extensionPath, 'bin', `${system}-${architecture}`, platform === 'win32' ? 'codex.exe' : 'codex');
}

// Codex's stable thread/name/set request updates its own title and session index.
function setCodexThreadName(executable, threadId, value, options = {}) {
  if (!THREAD_ID.test(threadId)) return Promise.reject(new Error('Identificador de conversación inválido.'));
  let name;
  try { name = normalizeName(value); } catch (error) { return Promise.reject(error); }
  return requestCodexAppServer(executable, 'thread/name/set', { threadId, name }, { ...options, task: 'renombrar la conversación' })
    .then(() => name);
}

module.exports = { codexExecutable, normalizeName, setCodexThreadName };
