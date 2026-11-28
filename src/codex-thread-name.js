'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');

const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_NAME = 200;
const TIMEOUT_MS = 15000;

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

// A short-lived app-server uses the same CODEX_HOME as the installed extension.
// Its stable thread/name/set request updates Codex's own title and session index.
function setCodexThreadName(executable, threadId, value, { spawnProcess = spawn, timeoutMs = TIMEOUT_MS, env = process.env } = {}) {
  if (!THREAD_ID.test(threadId)) return Promise.reject(new Error('Identificador de conversación inválido.'));
  let name;
  try { name = normalizeName(value); } catch (error) { return Promise.reject(error); }

  return new Promise((resolve, reject) => {
    const child = spawnProcess(executable, ['app-server', '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env
    });
    let settled = false;
    let buffer = '';
    let stderr = '';
    const timer = setTimeout(() => finish(new Error('Codex tardó demasiado en renombrar la conversación.')), timeoutMs);
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (error) reject(error);
      else resolve(name);
    }
    function send(message) {
      child.stdin.write(JSON.stringify(message) + '\n');
    }
    child.on('error', finish);
    child.on('exit', (code) => finish(new Error(`Codex cerró la conexión antes de renombrar la conversación (${code}). ${stderr.slice(0, 300)}`)));
    child.stdin.on('error', finish);
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-500); });
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      if (buffer.length > 1024 * 1024) return finish(new Error('Respuesta demasiado grande del servidor Codex.'));
      let end;
      while ((end = buffer.indexOf('\n')) >= 0 && !settled) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          if (message.error) return finish(new Error(`Codex rechazó la inicialización: ${message.error.message || 'Error desconocido'}`));
          send({ method: 'initialized' });
          send({ id: 2, method: 'thread/name/set', params: { threadId, name } });
        } else if (message.id === 2) {
          if (message.error) return finish(new Error(`Codex rechazó el nuevo nombre: ${message.error.message || 'Error desconocido'}`));
          finish();
        }
      }
    });
    send({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'codex-agent-monitor', title: 'Codex Agent Monitor', version: '0.5.1' },
      capabilities: null
    } });
  });
}

module.exports = { codexExecutable, normalizeName, setCodexThreadName };
