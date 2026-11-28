'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { codexExecutable, normalizeName, setCodexThreadName } = require('../src/codex-thread-name');

const ID = '12345678-1234-4234-8234-123456789abc';

test('validates title and uses the installed Codex binary path', () => {
  assert.equal(normalizeName('  Nombre nuevo  '), 'Nombre nuevo');
  assert.throws(() => normalizeName('  '), /Escribe un nombre/);
  assert.throws(() => normalizeName('Línea\nnueva'), /sola línea/);
  assert.match(codexExecutable('C:\\extensions\\openai.chatgpt', 'win32', 'x64'), /windows-x86_64[\\/]codex\.exe$/);
});

test('uses initialized app-server session and sends only the chosen thread rename', async () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { child.killed = true; };
  const requests = [];
  child.stdin.on('data', (chunk) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const request = JSON.parse(line);
      requests.push(request);
      if (request.id === 1) child.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\n');
      if (request.id === 2) child.stdout.write(JSON.stringify({ id: 2, result: {} }) + '\n');
    }
  });
  const result = await setCodexThreadName('codex.exe', ID, '  Prueba  ', {
    spawnProcess(file, args, options) {
      assert.equal(file, 'codex.exe');
      assert.deepEqual(args, ['app-server', '--stdio']);
      assert.equal(options.windowsHide, true);
      return child;
    }
  });
  assert.equal(result, 'Prueba');
  assert.deepEqual(requests.map(({ method }) => method), ['initialize', 'initialized', 'thread/name/set']);
  assert.deepEqual(requests[2].params, { threadId: ID, name: 'Prueba' });
  assert.equal(child.killed, true);
});

test('rejects malformed IDs before starting Codex and propagates server errors', async () => {
  await assert.rejects(setCodexThreadName('codex.exe', '../other', 'Nuevo', {
    spawnProcess() { throw new Error('Should not start'); }
  }), /Identificador/);
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  child.stdin.on('data', (chunk) => {
    const request = JSON.parse(chunk.toString().trim());
    if (request.id === 1) child.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\n');
    if (request.id === 2) child.stdout.write(JSON.stringify({ id: 2, error: { message: 'Thread not found' } }) + '\n');
  });
  await assert.rejects(setCodexThreadName('codex.exe', ID, 'Nuevo', { spawnProcess: () => child }), /Thread not found/);
});
