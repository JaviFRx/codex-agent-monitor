'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { requestCodexAppServer } = require('../src/codex-app-server');
const { version } = require('../package.json');

// A stand-in `codex app-server` that answers each request with `reply(request)`.
function fakeServer(reply) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.requests = [];
  child.kill = () => { child.killed = true; };
  child.stdin.on('data', (chunk) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const request = JSON.parse(line);
      child.requests.push(request);
      const answer = reply(request);
      if (answer !== undefined) child.stdout.write(JSON.stringify({ id: request.id, ...answer }) + '\n');
    }
  });
  return child;
}

test('a Codex app-server request initializes, sends one request and returns its result', async () => {
  const limits = { rateLimits: { limitId: 'codex', primary: { usedPercent: 100 } } };
  const child = fakeServer((request) => (request.id === 1 ? { result: {} } : request.id === 2 ? { result: limits } : undefined));
  const result = await requestCodexAppServer('codex.exe', 'account/rateLimits/read', undefined, { task: 'consultar el uso', spawnProcess: () => child });
  assert.deepEqual(result, limits);
  assert.deepEqual(child.requests.map(({ method }) => method), ['initialize', 'initialized', 'account/rateLimits/read']);
  assert.equal(child.requests[0].params.clientInfo.version, version);
  assert.equal(child.killed, true);
});

test('a Codex app-server request names the task when Codex refuses, exits or does not start', async () => {
  const refusing = fakeServer((request) => (request.id === 1 ? { result: {} } : request.id === 2 ? { error: { message: 'not signed in' } } : undefined));
  await assert.rejects(requestCodexAppServer('codex.exe', 'account/rateLimits/read', undefined, { task: 'consultar el uso', spawnProcess: () => refusing }),
    { message: 'Codex no pudo consultar el uso: not signed in' });

  const exiting = fakeServer(() => undefined);
  const exited = requestCodexAppServer('codex.exe', 'account/rateLimits/read', undefined, { task: 'consultar el uso', spawnProcess: () => exiting });
  exiting.emit('exit', 1);
  await assert.rejects(exited, { message: 'Codex cerró la conexión antes de consultar el uso (1).' });

  await assert.rejects(requestCodexAppServer('codex.exe', 'account/rateLimits/read', undefined, {
    task: 'consultar el uso', spawnProcess() { throw Object.assign(new Error('spawn codex.exe ENOENT'), { code: 'ENOENT' }); }
  }), { message: 'No se pudo iniciar Codex: ENOENT' });
});
