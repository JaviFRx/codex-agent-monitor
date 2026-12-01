'use strict';

const { spawn } = require('node:child_process');
const { version } = require('../package.json');

const TIMEOUT_MS = 15000;
const MAX_OUTPUT = 1024 * 1024;

// One request to a short-lived `codex app-server`, which uses the same CODEX_HOME and sign-in as
// the installed Codex extension. `task` completes the messages: "Codex no pudo <task>: ...".
function requestCodexAppServer(executable, method, params, { task, spawnProcess = spawn, timeoutMs = TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnProcess(executable, ['app-server', '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
    } catch (error) {
      reject(new Error(`No se pudo iniciar Codex: ${error.code || error.message}`));
      return;
    }
    let settled = false;
    let buffer = '';
    let stderr = '';
    const timer = setTimeout(() => finish(new Error(`Codex tardó demasiado en ${task}.`)), timeoutMs);
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (error) reject(error);
      else resolve(result);
    }
    function send(message) {
      child.stdin.write(JSON.stringify(message) + '\n');
    }
    child.on('error', (error) => finish(new Error(`No se pudo iniciar Codex: ${error.code || error.message}`)));
    child.on('exit', (code) => finish(new Error(`Codex cerró la conexión antes de ${task} (${code}). ${stderr.slice(0, 300)}`.trim())));
    child.stdin.on('error', finish);
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-500); });
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      if (buffer.length > MAX_OUTPUT) return finish(new Error('Respuesta demasiado grande del servidor Codex.'));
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
          send({ id: 2, method, params });
        } else if (message.id === 2) {
          if (message.error) return finish(new Error(`Codex no pudo ${task}: ${message.error.message || 'Error desconocido'}`));
          finish(null, message.result);
        }
      }
    });
    send({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'codex-agent-monitor', title: 'Codex Agent Monitor', version },
      capabilities: null
    } });
  });
}

module.exports = { requestCodexAppServer };
