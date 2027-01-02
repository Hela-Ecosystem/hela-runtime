// A token's concurrency slot belongs to the work it started, not to the connection (hela-runtime#18).
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CallScope } from '../dist/call-scope.js';
import { ControlStore } from '../dist/control-store.js';
import { HelaRuntime } from '../dist/daemon.js';
import { HttpAdapter } from '../dist/http-adapter.js';
import { buildDigest } from '../dist/manifest.js';

const TOOLS = ['echo', 'honest', 'silent', 'stubborn', 'crash', 'garble'];
const CELL = 'hela-membrane';

async function boot(t, options = {}, maxConcurrent = 1) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ecosystem-lease-'));
  const dir = path.join(root, 'cells', CELL);
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(root, 'config'));
  copyFileSync(new URL('./fixtures/lease-cell.mjs', import.meta.url), path.join(dir, 'main.mjs'));
  const spec = { id: CELL, alias: CELL, source: 'isolated-fixture', dir: `cells/${CELL}`, entry: 'main.mjs' };
  const config = (name, value) => writeFileSync(path.join(root, 'config', name), JSON.stringify(value));
  config('inventory.json', { inventory: { [CELL]: spec } });
  config('profiles.json', { profiles: [{ id: 'dev-workspace', name: 'Fixture', servers: [CELL] }] });
  config('tool-catalog.json', { format: 1, cells: { [CELL]: {
    digest: buildDigest(root, spec), variants: [{ features: {}, tools: TOOLS.map((name) => ({ name, inputSchema: { type: 'object' } })) }],
  } } });
  const store = new ControlStore(mkdtempSync(path.join(os.tmpdir(), 'hela-lease-state-')));
  const rt = new HelaRuntime({ root, specs: [spec], manifestPath: path.join(root, 'manifest.json'), profile: 'dev-workspace', namespaced: false,
    bootTimeoutMs: 5000, toolTimeoutMs: 5000, shutdownGraceMs: 80, restartDelayMs: 20, ...options });
  await rt.boot();
  let factoryError;
  const adapter = new HttpAdapter((auth) => {
    if (factoryError) throw factoryError;
    const server = rt.createServer();
    rt.attachHandlers(server, auth ?? null);
    return server;
  }, { port: 0, auth: { store }, limits: { maxBodyBytes: 4096, ratePerMinute: 1000, maxConcurrent } });
  await adapter.start();
  t.after(async () => { await rt.shutdown(); await adapter.close(); });

  const makeToken = () => store.createToken({ label: 't', profile: 'dev-workspace', allowedCells: null, allowedRuntimeTools: null, expiresAt: null }).token;
  const token = makeToken();
  const post = async (body, { signal, as = token } = {}) => {
    const response = await fetch(`http://127.0.0.1:${adapter.boundPort}/mcp`, {
      method: 'POST', signal, body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${as}` },
    });
    return { status: response.status, text: await response.text() };
  };
  const call = (name, args = {}, options_) => post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, options_);
  const events = (name) => {
    const file = path.join(dir, 'events.jsonl');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter(({ event }) => event === name) : [];
  };
  /** Start a call, wait until the cell has it, then drop the connection. */
  const abandon = async (name, args, started = name) => {
    const before = events(started).length;
    const controller = new AbortController();
    const response = call(name, args, { signal: controller.signal });
    response.catch(() => {});
    await until(() => events(started).length > before, `${started} to start`);
    controller.abort();
    await assert.rejects(response);
  };
  const freed = () => until(async () => (await call('echo')).status === 200, 'the slot to be released');
  return { rt, adapter, post, call, events, abandon, freed, makeToken, failFactory: (error) => { factoryError = error; } };
}

async function until(predicate, label, timeoutMs = 4000) {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(10)) if (await predicate()) return;
  assert.fail(`Timed out waiting for ${label}`);
}

test('a disconnected client keeps its slot until the cell finishes', { timeout: 15000 }, async (t) => {
  const env = await boot(t);
  await env.abandon('stubborn', { ms: 600 });
  assert.equal((await env.call('echo')).status, 429);
  assert.equal((await env.call('echo', {}, { as: env.makeToken() })).status, 200, 'another token has its own slots');
  assert.equal(env.events('finished').length, 0);
  await env.freed();
  assert.equal(env.events('finished').length, 1);
  assert.equal(env.adapter.inflight.size, 0);
});

test('a disconnect cancels the right request and a cooperative cell frees the slot at once', { timeout: 15000 }, async (t) => {
  const env = await boot(t, {}, 3);
  const other = env.call('stubborn', { ms: 500 });
  await until(() => env.events('stubborn').length === 1, 'the other call');
  await env.abandon('honest');
  await until(() => env.events('cancelled').length === 1, 'the cancellation');
  assert.equal(env.events('cancelled')[0].id, env.events('honest')[0].id);
  await until(() => [...env.adapter.inflight.values()].join() === '1', 'only the other call to remain');
  assert.match((await other).text, /ok/);
  assert.equal(env.events('cancelled').length, 1);
});

test('a cell that never answers a cancelled call holds the slot for the drain limit', { timeout: 15000 }, async (t) => {
  const env = await boot(t, { cancelDrainMs: 400 });
  await env.abandon('silent');
  const started = Date.now();
  await until(() => env.events('cancelled').length === 1, 'the cancellation');
  assert.equal((await env.call('echo')).status, 429);
  await env.freed();
  assert.ok(Date.now() - started >= 350);
  assert.equal(env.events('spawn').length, 1, 'the shared cell is not restarted');
});

test('a timed-out call answers the client but keeps the slot until the cell finishes', { timeout: 15000 }, async (t) => {
  const env = await boot(t, { toolTimeoutMs: 100, cancelDrainMs: 3000 });
  assert.match((await env.call('stubborn', { ms: 500 })).text, /timeout after 100ms/);
  assert.equal((await env.call('echo')).status, 429);
  await env.freed();
  assert.equal(env.events('finished').length, 1);
});

test('a garbled frame fails the calls but frees no slot while the cell still works', { timeout: 15000 }, async (t) => {
  const env = await boot(t, { cancelDrainMs: 3000 }, 2);
  const held = env.call('stubborn', { ms: 500 });
  await until(() => env.events('stubborn').length === 1, 'the held call');
  assert.match((await env.call('garble')).text, /unparsable JSON-RPC/);
  assert.match((await held).text, /unparsable JSON-RPC/);
  assert.equal(env.events('finished').length, 0);
  assert.deepEqual([...env.adapter.inflight.values()], [2]);
  await until(() => env.events('finished').length === 1, 'the held call to finish');
  await until(() => [...env.adapter.inflight.values()].join() === '1', 'its slot to be released');
});

test('a cell exit frees the slot', { timeout: 15000 }, async (t) => {
  const env = await boot(t, { cancelDrainMs: 60000 });
  await env.abandon('crash', { ms: 300 });
  assert.equal((await env.call('echo')).status, 429);
  await env.freed();
});

test('an abandoned pipe starts no further step, even with onError continue', { timeout: 15000 }, async (t) => {
  const env = await boot(t);
  await env.abandon('hela.pipe', { onError: 'continue', steps: [{ cell: CELL, tool: 'stubborn', args: { ms: 200 } }, { cell: CELL, tool: 'honest' }] }, 'stubborn');
  await env.freed();
  await sleep(100);
  assert.equal(env.events('honest').length, 0);
});

test('early rejections and factory errors release the slot', { timeout: 15000 }, async (t) => {
  const env = await boot(t);
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  assert.equal((await env.post('{oops')).status, 400);
  assert.equal((await env.post([ping, ping])).status, 400);
  assert.equal((await env.post({ ...ping, pad: 'x'.repeat(5000) })).status, 413);
  const original = console.error;
  console.error = () => {};
  env.failFactory(new Error('factory failed'));
  assert.equal((await env.post(ping)).status, 500);
  console.error = original;
  env.failFactory(undefined);
  await until(() => env.adapter.inflight.size === 0, 'every slot to be released');
  for (let i = 0; i < 5; i++) assert.equal((await env.call('echo')).status, 200);
});

test('a call scope drains work added while it drains, and cancels once', async () => {
  const scope = new CallScope();
  const order = [];
  void scope.track(sleep(20).then(() => { order.push('first'); void scope.track(sleep(20).then(() => order.push('second'))); }));
  scope.track(Promise.reject(new Error('failed work still counts as ended'))).catch(() => {});
  const outer = new AbortController();
  const unlink = scope.follow(outer.signal);
  await scope.drained();
  assert.deepEqual(order, ['first', 'second']);
  unlink();
  outer.abort();
  assert.equal(scope.signal.aborted, false);
  scope.cancel('one');
  scope.cancel('two');
  assert.equal(scope.signal.reason.message, 'one');
});
