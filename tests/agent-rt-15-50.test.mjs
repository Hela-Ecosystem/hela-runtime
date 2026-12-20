// RT-15 (stdio orphan on closed pipe) and ISS-50 (HELA_HTTP_PORT collision with --transport http).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { buildDigest } from '../dist/manifest.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = new URL('./fixtures/mcp-cell.mjs', import.meta.url);
const extra = ['arg-marker', 'crash-loop', 'degrade', 'fail', 'hang', 'hold', 'paged', 'paged-loop', 'summarize', 'truncate'];

function sandbox(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hela-rt-15-50-'));
  const home = path.join(root, 'home');
  mkdirSync(home, { recursive: true });
  mkdirSync(path.join(root, 'config'));
  const cellDir = path.join(root, 'cells', 'hela-fixture');
  mkdirSync(cellDir, { recursive: true });
  copyFileSync(fixture, path.join(cellDir, 'normal.mjs'));
  const spec = { id: 'hela-fixture', alias: 'hela-fixture', source: 'isolated-fixture', dir: 'cells/hela-fixture', entry: 'normal.mjs' };
  writeFileSync(path.join(root, 'config', 'inventory.json'), JSON.stringify({ inventory: { 'hela-fixture': spec } }));
  writeFileSync(path.join(root, 'config', 'profiles.json'), JSON.stringify({ profiles: [{ id: 'minimal', name: 'Fixture Minimal', servers: ['hela-fixture'] }] }));
  writeFileSync(path.join(root, 'config', 'tool-catalog.json'), JSON.stringify({ format: 1, cells: { 'hela-fixture': {
    digest: buildDigest(root, spec),
    variants: [{ features: {}, tools: ['echo', ...extra].map(name => ({ name, inputSchema: { type: 'object' } })) }],
  } } }));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HELA_ECOSYSTEM_ROOT: root, HELA_PROFILE: 'minimal', HELA_NAMESPACE_TOOLS: '0',
    HELA_NATIVE_AGENT: 'false', HOME: home, XDG_CACHE_HOME: path.join(home, '.cache'), TMPDIR: home };
  delete env.HELA_HTTP_PORT; delete env.HELA_TRANSPORT; delete env.HELA_RUNTIME_URL; delete env.MITOSIS_EXTERNAL_ORCHESTRATOR;
  return { root, env, events: path.join(cellDir, 'events.jsonl') };
}

function spawnRuntime(t, env, args = []) {
  const child = spawn(process.execPath, [path.join(rootDir, 'dist', 'index.js'), ...args], { cwd: rootDir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return { child, stderr: () => stderr };
}

function rpc(child, id, method, params = {}) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const onData = chunk => {
      buffer += chunk;
      for (const line of buffer.split('\n')) {
        if (!line.trim()) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === id) {
          child.stdout.off('data', onData);
          resolve(message);
          return;
        }
      }
    };
    child.stdout.on('data', onData);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    setTimeout(() => reject(new Error(`timed out waiting for ${method}`)), 8000).unref();
  });
}

function waitExit(child, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) { resolve({ code: child.exitCode, signal: child.signalCode }); return; }
    const timer = setTimeout(() => reject(new Error('runtime did not exit')), timeoutMs);
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a stdio runtime shuts down and reaps its cell when the client closes stdin (RT-15)', { timeout: 20000 }, async t => {
  const box = sandbox(t);
  const { child, stderr } = spawnRuntime(t, box.env);
  const init = await rpc(child, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'rt15', version: '1' } });
  assert.equal(init.result?.serverInfo?.name, 'hela-runtime', stderr());
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const call = await rpc(child, 2, 'tools/call', { name: 'echo', arguments: { text: 'hi' } });
  assert.equal(call.result?.isError ?? false, false, stderr());
  const spawned = readFileSync(box.events, 'utf8').trim().split('\n').map(JSON.parse).find(event => event.event === 'spawn');
  assert.ok(spawned?.pid && alive(spawned.pid), 'fixture cell should be running');

  child.stdin.end();
  const exit = await waitExit(child, 5000);
  assert.equal(exit.code, 0, `expected a clean shutdown, got ${JSON.stringify(exit)}; stderr: ${stderr()}`);
  for (let i = 0; i < 50 && alive(spawned.pid); i += 1) await sleep(20);
  assert.equal(alive(spawned.pid), false, 'the stdio runtime must reap its cells before exiting');
});

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
  });
}

test('HTTP transport owns HELA_HTTP_PORT instead of colliding with the daemon health server (ISS-50)', { timeout: 20000 }, async t => {
  const box = sandbox(t);
  const port = await freePort();
  const { child, stderr } = spawnRuntime(t, { ...box.env, HELA_HTTP_PORT: String(port) }, ['--transport', 'http', '--port', String(port), '--no-auth', '--admin-port', '0']);
  let response;
  for (let i = 0; i < 100; i += 1) {
    try {
      response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'rt50', version: '1' } } }),
      });
      if (response.status === 200) break;
    } catch { /* not listening yet */ }
    await sleep(50);
  }
  assert.ok(response && response.status === 200, `POST /mcp should answer MCP, got ${response?.status}; stderr: ${stderr()}`);
  const text = await response.text();
  assert.match(text, /2024-11-05|serverInfo|protocolVersion/);
  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).transport, 'http');
  assert.doesNotMatch(stderr(), /EADDRINUSE/);
  child.kill('SIGTERM');
  await waitExit(child, 5000);
});
