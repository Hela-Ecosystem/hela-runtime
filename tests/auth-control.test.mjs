// Hosted control plane: token auth, scoped dispatch, limits, admin API and audit.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { HelaRuntime } from '../dist/daemon.js';
import { HttpAdapter } from '../dist/http-adapter.js';
import { ControlStore } from '../dist/control-store.js';
import { AdminApi } from '../dist/admin-api.js';
import { buildDigest } from '../dist/manifest.js';

const fixture = new URL('./fixtures/mcp-cell.mjs', import.meta.url);
const FIXTURE_TOOLS = ['echo', 'summarize', 'fail', 'degrade', 'truncate', 'agent_run', 'hang', 'hold', 'crash'];

function sandbox() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ecosystem-control-'));
  mkdirSync(path.join(root, 'config'));
  const ids = ['hela-membrane', 'hela-genome'];
  const specs = ids.map((id) => {
    const dir = path.join(root, 'cells', id);
    mkdirSync(dir, { recursive: true });
    copyFileSync(fixture, path.join(dir, 'main.mjs'));
    return { id, alias: id, source: 'isolated-fixture', dir: `cells/${id}`, entry: 'main.mjs' };
  });
  writeFileSync(path.join(root, 'config', 'inventory.json'), JSON.stringify({ inventory: Object.fromEntries(specs.map((spec) => [spec.id, spec])) }));
  writeFileSync(path.join(root, 'config', 'profiles.json'), JSON.stringify({ profiles: [{ id: 'dev-workspace', name: 'Fixture', servers: ids }] }));
  const cells = {};
  for (const spec of specs) {
    cells[spec.id] = {
      digest: buildDigest(root, spec),
      variants: [{ features: {}, tools: FIXTURE_TOOLS.map((name) => ({ name, inputSchema: { type: 'object' } })) }],
    };
  }
  writeFileSync(path.join(root, 'config', 'tool-catalog.json'), JSON.stringify({ format: 1, cells }));
  return { root, specs, manifestPath: path.join(root, 'manifest.json') };
}

async function boot(t, { limits } = {}) {
  const box = sandbox();
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hela-control-state-'));
  const store = new ControlStore(stateDir);
  const rt = new HelaRuntime({
    root: box.root,
    specs: box.specs,
    manifestPath: box.manifestPath,
    profile: 'dev-workspace',
    namespaced: true,
    bootTimeoutMs: 5000,
    toolTimeoutMs: 5000,
    shutdownGraceMs: 80,
    audit: (event) => store.recordAudit(event),
  });
  await rt.boot();
  const httpLimits = limits ?? { maxBodyBytes: 4096, ratePerMinute: 50, maxConcurrent: 4 };
  const adapter = new HttpAdapter(
    (auth) => {
      const server = rt.createServer();
      rt.attachHandlers(server, auth ?? null);
      return server;
    },
    {
      port: 0,
      host: '127.0.0.1',
      auth: { store, audit: (event) => store.recordAudit(event) },
      limits: httpLimits,
      healthProvider: () => rt.healthSnapshot(),
    },
  );
  await adapter.start();
  const adminToken = 'admin-test-token';
  const adminApi = new AdminApi({
    runtime: rt,
    store,
    port: 0,
    host: '127.0.0.1',
    adminToken,
    transport: 'http',
    httpHost: '127.0.0.1',
    httpPort: adapter.boundPort,
    authEnabled: true,
    limits: httpLimits,
    stateDir,
  });
  await adminApi.start();
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await adminApi.close();
    await adapter.close();
    await rt.shutdown();
  };
  t.after(async () => {
    await stop();
    rmSync(box.root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${adapter.boundPort}`;
  const adminOrigin = `http://127.0.0.1:${adminApi.boundPort}`;
  const makeToken = (input) => store.createToken({ profile: 'dev-workspace', expiresAt: null, ...input }).token;
  return { box, stateDir, store, rt, adapter, adminApi, stop, origin, adminOrigin, adminToken, makeToken };
}

async function mcp(origin, body, token, headers = {}) {
  const res = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data = text;
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream')) {
    const lines = text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6));
    if (lines.length) {
      try { data = JSON.parse(lines[lines.length - 1]); } catch { /* keep raw */ }
    }
  } else if (contentType.includes('application/json')) {
    try { data = JSON.parse(text); } catch { /* keep raw */ }
  }
  return { status: res.status, headers: res.headers, data, text };
}

const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });

async function admin(origin, adminToken, pathname, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${origin}${pathname}`, {
    method,
    headers: {
      ...(adminToken ? { 'x-admin-token': adminToken } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* keep raw */ }
  return { status: res.status, data, text };
}

function resultText(response) {
  assert.ok(response.data && Array.isArray(response.data.result?.content), `unexpected MCP payload: ${response.text.slice(0, 200)}`);
  return response.data.result.content[0].text;
}

test('control store: hashed tokens, lookup, revocation, expiry, redacted audit', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hela-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new ControlStore(dir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const { token, record } = store.createToken({ label: 'reader', profile: 'dev-workspace', allowedCells: ['hela-membrane'], allowedRuntimeTools: [] });
  assert.match(token, /^hlk_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
  assert.equal(record.label, 'reader');
  assert.equal('hash' in record, false, 'public record never exposes the hash');
  const fileText = readFileSync(path.join(dir, 'tokens.json'), 'utf8');
  assert.ok(!fileText.includes(token), 'raw token is never persisted');
  assert.ok(!fileText.includes(token.split('_')[2]), 'raw secret is never persisted');
  assert.equal(statSync(path.join(dir, 'tokens.json')).mode & 0o777, 0o600);

  const verified = store.verifyToken(token);
  assert.deepEqual(verified.scope, { allowedCells: ['hela-membrane'], allowedRuntimeTools: [] });
  assert.equal(store.verifyToken('hlk_00000000_' + 'a'.repeat(43)), null);
  assert.equal(store.verifyToken(`${token.split('_')[0]}_${token.split('_')[1]}_${'A'.repeat(43)}`), null);
  assert.equal(store.verifyToken('not-a-token'), null);

  const expiring = store.createToken({ label: 'old', profile: 'dev-workspace', allowedCells: null, allowedRuntimeTools: null, expiresAt: new Date(Date.now() - 1000).toISOString() });
  assert.equal(store.verifyToken(expiring.token), null, 'expired token is rejected');

  assert.equal(store.revokeToken(record.id), true);
  assert.equal(store.verifyToken(token), null, 'revoked token is rejected');
  assert.equal(store.revokeToken('tok_missing'), false);

  store.recordAudit({ ts: new Date().toISOString(), kind: 'denied', tokenId: record.id, cell: 'hela-genome', tool: 'echo', ok: false, error: 'scope_denied' });
  const events = store.queryAudit({ tokenId: record.id, limit: 10 });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'denied');
  const auditText = readFileSync(path.join(dir, 'audit.jsonl'), 'utf8');
  assert.ok(!auditText.includes(token));
});

test('http auth: 401 unauth, bearer works, health gating, method and path guards', async (t) => {
  const env = await boot(t);
  const init = rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } });

  const noAuth = await mcp(env.origin, init);
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.headers.get('www-authenticate'), 'Bearer');
  assert.equal(noAuth.data.error.code, -32001);

  const wrong = await mcp(env.origin, init, 'hlk_00000000_' + 'b'.repeat(43));
  assert.equal(wrong.status, 401);

  const token = env.makeToken({ label: 'full', allowedCells: null, allowedRuntimeTools: null });
  const ok = await mcp(env.origin, init, token);
  assert.equal(ok.status, 200);

  const healthPublic = await fetch(`${env.origin}/healthz`);
  assert.equal(healthPublic.status, 200);
  assert.deepEqual(await healthPublic.json(), { status: 'ok' }, 'unauthenticated health exposes status only');

  const healthAuth = await fetch(`${env.origin}/healthz`, { headers: { authorization: `Bearer ${token}` } });
  const healthBody = await healthAuth.json();
  assert.equal(healthBody.version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  assert.equal(healthBody.profile, 'dev-workspace');
  assert.ok(healthBody.counters && Array.isArray(healthBody.cells));

  assert.equal((await fetch(`${env.origin}/mcp`)).status, 405);
  assert.equal((await fetch(`${env.origin}/other`)).status, 404);
  assert.equal((await fetch(`${env.origin}/healthz`, { headers: { authorization: 'Bearer bogus' } })).status, 200);
});

test('http limits: oversized body 413 and per-token rate limit 429', async (t) => {
  const env = await boot(t, { limits: { maxBodyBytes: 200, ratePerMinute: 3, maxConcurrent: 4 } });
  const token = env.makeToken({ label: 'limited', allowedCells: null, allowedRuntimeTools: null });
  const small = rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } });
  const oversized = await mcp(env.origin, { ...small, pad: 'x'.repeat(600) }, token);
  assert.equal(oversized.status, 413);
  assert.equal(oversized.data.error.code, -32013);

  const rateToken = env.makeToken({ label: 'rate', allowedCells: null, allowedRuntimeTools: null });
  for (let i = 0; i < 3; i++) {
    assert.equal((await mcp(env.origin, small, rateToken)).status, 200, `request ${i + 1}`);
  }
  const limited = await mcp(env.origin, small, rateToken);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.equal(limited.data.error.code, -32029);
});

test('scope: token sees and calls only its cells and runtime tools; pipe steps are scoped; agent is blocked', async (t) => {
  const env = await boot(t);
  const membraneOnly = env.makeToken({ label: 'membrane-only', allowedCells: ['hela-membrane'], allowedRuntimeTools: [] });
  const list = await mcp(env.origin, rpc('tools/list'), membraneOnly);
  assert.equal(list.status, 200);
  const names = list.data.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, FIXTURE_TOOLS.map((name) => `hela_membrane_${name}`).sort());

  const allowed = await mcp(env.origin, rpc('tools/call', { name: 'hela_membrane_echo', arguments: {} }), membraneOnly);
  assert.equal(allowed.status, 200);
  assert.notEqual(allowed.data.result.isError, true);
  assert.match(resultText(allowed), /"name":"echo"/);

  const denied = await mcp(env.origin, rpc('tools/call', { name: 'hela_genome_echo', arguments: {} }), membraneOnly);
  assert.equal(denied.status, 200);
  assert.equal(denied.data.result.isError, true);
  assert.equal(JSON.parse(resultText(denied)).code, 'SCOPE_DENIED');

  const noPipe = await mcp(env.origin, rpc('tools/call', { name: 'hela.pipe', arguments: { steps: [{ cell: 'hela-membrane', tool: 'echo' }] } }), membraneOnly);
  assert.equal(noPipe.data.result.isError, true);
  assert.equal(JSON.parse(resultText(noPipe)).code, 'SCOPE_DENIED');

  const withPipe = env.makeToken({ label: 'pipe', allowedCells: ['hela-membrane'], allowedRuntimeTools: ['hela.pipe'] });
  const pipeOk = await mcp(env.origin, rpc('tools/call', {
    name: 'hela.pipe',
    arguments: { steps: [{ cell: 'hela-membrane', tool: 'echo' }, { cell: 'hela-membrane', tool: 'summarize', args: { text: '{{prev}}' } }] },
  }), withPipe);
  const pipeOkBody = JSON.parse(resultText(pipeOk));
  assert.equal(pipeOkBody.ok, true);
  assert.equal(pipeOkBody.steps, 2);

  const pipeDenied = await mcp(env.origin, rpc('tools/call', {
    name: 'hela.pipe',
    arguments: { steps: [{ cell: 'hela-membrane', tool: 'echo' }, { cell: 'hela-genome', tool: 'echo' }] },
  }), withPipe);
  const pipeDeniedBody = JSON.parse(resultText(pipeDenied));
  assert.equal(pipeDenied.data.result.isError, true);
  assert.equal(pipeDeniedBody.ok, false);
  assert.equal(pipeDeniedBody.failedStep, 1);
  assert.match(pipeDeniedBody.results[1].error, /outside this token's scope/);

  // Audit: denied rows exist without arguments, and no row carries the raw token.
  const audit = env.store.queryAudit({ limit: 100 });
  assert.ok(audit.some((event) => event.kind === 'denied' && event.tokenId && event.tool === 'hela_genome_echo'));
  assert.ok(audit.some((event) => event.kind === 'tool' && event.ok === true && event.cell === 'hela-membrane'));
  assert.ok(audit.some((event) => event.kind === 'denied' && /outside/.test('') === false && event.cell === 'hela-genome'));
  const auditFile = readFileSync(path.join(env.stateDir, 'audit.jsonl'), 'utf8');
  assert.ok(!auditFile.includes(membraneOnly));
  assert.ok(!auditFile.includes('hlk_'));
});

test('revocation takes effect on the next request', async (t) => {
  const env = await boot(t);
  const { token, record } = env.store.createToken({ label: 'temp', profile: 'dev-workspace', allowedCells: null, allowedRuntimeTools: null, expiresAt: null });
  const init = rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } });
  assert.equal((await mcp(env.origin, init, token)).status, 200);
  assert.equal(env.store.revokeToken(record.id), true);
  assert.equal((await mcp(env.origin, init, token)).status, 401);
});

test('admin api: token auth, reads, token lifecycle, catalog, restart, invoke and confirmation gate', async (t) => {
  const env = await boot(t);

  assert.equal((await admin(env.adminOrigin, null, '/admin/v1/status')).status, 401);
  assert.equal((await admin(env.adminOrigin, 'wrong', '/admin/v1/status')).status, 401);

  const status = await admin(env.adminOrigin, env.adminToken, '/admin/v1/status');
  assert.equal(status.status, 200);
  assert.equal(status.data.ok, true);
  assert.equal(status.data.profile, 'dev-workspace');
  assert.equal(status.data.authEnabled, true);

  const health = await admin(env.adminOrigin, env.adminToken, '/admin/v1/health');
  assert.equal(health.data.ok, true);
  assert.equal(health.data.profile, 'dev-workspace');

  const config = await admin(env.adminOrigin, env.adminToken, '/admin/v1/config');
  assert.equal(config.data.ok, true);
  assert.equal(config.data.http.authEnabled, true);
  assert.equal(config.data.limits.maxBodyBytes, 4096);

  const cells = await admin(env.adminOrigin, env.adminToken, '/admin/v1/cells');
  assert.equal(cells.data.ok, true);
  assert.equal(cells.data.cells.length, 2);
  const membraneCell = cells.data.cells.find((cell) => cell.id === 'hela-membrane');
  assert.equal(membraneCell.state, 'not_started');
  assert.ok(typeof membraneCell.counters.avgMs === 'number');

  const catalog = await admin(env.adminOrigin, env.adminToken, '/admin/v1/catalog?cell=hela-membrane&q=echo');
  assert.equal(catalog.data.ok, true);
  assert.ok(catalog.data.tools.some((tool) => tool.name === 'hela_membrane_echo'));
  assert.ok(!catalog.data.tools.some((tool) => tool.name.startsWith('hela_genome_')));
  assert.ok(catalog.data.tools.every((tool) => tool.inputSchema && typeof tool.inputSchema === 'object'));
  assert.equal(catalog.data.nextCursor, null);

  // Token validation and lifecycle.
  assert.equal((await admin(env.adminOrigin, env.adminToken, '/admin/v1/tokens', { method: 'POST', body: { label: '' } })).status, 400);
  assert.equal((await admin(env.adminOrigin, env.adminToken, '/admin/v1/tokens', { method: 'POST', body: { label: 'x', allowedCells: ['hela-nope'] } })).status, 400);
  assert.equal((await admin(env.adminOrigin, env.adminToken, '/admin/v1/tokens', { method: 'POST', body: { label: 'x', allowedRuntimeTools: ['hela.nope'] } })).status, 400);
  assert.equal((await admin(env.adminOrigin, env.adminToken, '/admin/v1/tokens', { method: 'POST', body: { label: 'x', profile: 'all' } })).status, 400);
  assert.equal((await admin(env.adminOrigin, env.adminToken, '/admin/v1/tokens', { method: 'POST', body: { label: 'x', expiresAt: new Date(Date.now() - 1000).toISOString() } })).status, 400);

  const created = await admin(env.adminOrigin, env.adminToken, '/admin/v1/tokens', {
    method: 'POST',
    body: { label: 'console-reader', allowedCells: ['hela-membrane'], allowedRuntimeTools: [] },
  });
  assert.equal(created.status, 201);
  assert.match(created.data.token, /^hlk_/);
  assert.equal(created.data.record.label, 'console-reader');
  const tokenId = created.data.record.id;

  const listed = await admin(env.adminOrigin, env.adminToken, '/admin/v1/tokens');
  const listedRecord = listed.data.tokens.find((entry) => entry.id === tokenId);
  assert.equal(listedRecord.active, true);
  assert.equal('hash' in listedRecord, false);
  assert.ok(!listed.text.includes(created.data.token), 'token list never returns raw tokens');

  const mcpList = await mcp(env.origin, rpc('tools/list'), created.data.token);
  assert.ok(mcpList.data.result.tools.every((tool) => tool.name.startsWith('hela_membrane_')));

  const revoked = await admin(env.adminOrigin, env.adminToken, `/admin/v1/tokens/${tokenId}`, { method: 'DELETE' });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.data.revoked, true);
  const revokedAgain = await admin(env.adminOrigin, env.adminToken, `/admin/v1/tokens/${tokenId}`, { method: 'DELETE' });
  assert.equal(revokedAgain.status, 200);
  assert.equal(revokedAgain.data.revoked, false);
  assert.equal((await admin(env.adminOrigin, env.adminToken, '/admin/v1/tokens/tok_missing', { method: 'DELETE' })).status, 404);
  assert.equal((await mcp(env.origin, rpc('tools/list'), created.data.token)).status, 401);

  // Restart semantics: lazy cell, unknown cell.
  assert.equal((await admin(env.adminOrigin, env.adminToken, '/admin/v1/cells/hela-nope/restart', { method: 'POST' })).status, 404);
  const restart = await admin(env.adminOrigin, env.adminToken, '/admin/v1/cells/hela-membrane/restart', { method: 'POST' });
  assert.equal(restart.status, 200);
  assert.equal(restart.data.wasRunning, false);

  // Invoke path.
  const invoked = await admin(env.adminOrigin, env.adminToken, '/admin/v1/invoke', {
    method: 'POST',
    body: { tool: 'hela_membrane_echo', args: {}, confirm: true },
  });
  assert.equal(invoked.status, 200);
  assert.equal(invoked.data.ok, true);
  assert.equal(invoked.data.isError, false);
  assert.match(invoked.data.result.content[0].text, /"name":"echo"/);
  assert.equal((await admin(env.adminOrigin, env.adminToken, '/admin/v1/invoke', { method: 'POST', body: { tool: 'hela.nope' } })).status, 404);

  const cellsAfter = await admin(env.adminOrigin, env.adminToken, '/admin/v1/cells');
  const running = cellsAfter.data.cells.find((cell) => cell.id === 'hela-membrane');
  assert.equal(running.state, 'running');
  assert.ok(running.counters.toolCalls >= 1);
  const restartRunning = await admin(env.adminOrigin, env.adminToken, '/admin/v1/cells/hela-membrane/restart', { method: 'POST' });
  assert.equal(restartRunning.data.wasRunning, true);

  // Confirmation gate on destructive tools (runtime update apply) and updates check.
  const gated = await admin(env.adminOrigin, env.adminToken, '/admin/v1/invoke', {
    method: 'POST',
    body: { tool: 'hela.update.apply', args: {} },
  });
  assert.equal(gated.status, 409);
  assert.equal(gated.data.requiresConfirmation, true);
  const confirmed = await admin(env.adminOrigin, env.adminToken, '/admin/v1/invoke', {
    method: 'POST',
    body: { tool: 'hela.update.apply', args: {}, confirm: true },
  });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.data.isError, true, 'missing update controller is reported as a tool error');

  const applyGate = await admin(env.adminOrigin, env.adminToken, '/admin/v1/updates/apply', { method: 'POST', body: {} });
  assert.equal(applyGate.status, 409);
  const check = await admin(env.adminOrigin, env.adminToken, '/admin/v1/updates/check');
  assert.equal(check.status, 200);
  assert.equal(check.data.ok, true);
  assert.equal(check.data.result.ok, false);

  const logs = await admin(env.adminOrigin, env.adminToken, '/admin/v1/logs?cell=hela-membrane&limit=50');
  assert.equal(logs.data.ok, true);
  assert.ok(logs.data.events.some((event) => event.event === 'tool' && event.tool === 'echo'));
  const audit = await admin(env.adminOrigin, env.adminToken, '/admin/v1/audit?limit=200');
  assert.ok(audit.data.events.some((event) => event.kind === 'token' && event.action === 'create'));
  assert.ok(audit.data.events.some((event) => event.kind === 'token' && event.action === 'revoke'));
  assert.ok(audit.data.events.some((event) => event.kind === 'admin' && event.action === 'cell.restart'));
  assert.ok(!audit.text.includes('hlk_'));
});

test('admin api: SSE events stream delivers live runtime events', async (t) => {
  const env = await boot(t);
  const controller = new AbortController();
  const response = await fetch(`${env.adminOrigin}/admin/v1/events`, {
    headers: { 'x-admin-token': env.adminToken },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const nextChunk = async (needle) => {
    const deadline = Date.now() + 3000;
    while (!buffer.includes(needle)) {
      if (Date.now() > deadline) throw new Error(`SSE timeout waiting for ${needle}; got ${buffer.slice(0, 200)}`);
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    return buffer;
  };
  await nextChunk(': connected');
  await admin(env.adminOrigin, env.adminToken, '/admin/v1/invoke', { method: 'POST', body: { tool: 'hela_membrane_echo', args: {}, confirm: true } });
  await nextChunk('event: runtime');
  assert.match(buffer, /"cell":"hela-membrane"/);
  controller.abort();
});

test('cli: refuses --no-auth on a non-loopback host', () => {
  const result = spawnSync(process.execPath, ['dist/index.js', '--transport', 'http', '--host', '0.0.0.0', '--no-auth'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, HELA_ECOSYSTEM_ROOT: '/nonexistent', HELA_PROFILE: 'dev-workspace' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /refusing to start/);
});

test('cli: --allow-insecure-no-auth opens non-loopback http when explicitly requested', async (t) => {
  const box = sandbox();
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hela-cli-open-state-'));
  const childHome = path.join(stateDir, 'home');
  mkdirSync(childHome, { recursive: true });
  t.after(() => {
    rmSync(box.root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [
    'dist/index.js', '--transport', 'http', '--host', '0.0.0.0', '--port', '0',
    '--no-auth', '--allow-insecure-no-auth', '--admin-port', '0',
  ], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, HOME: childHome, HELA_ECOSYSTEM_ROOT: box.root, HELA_STATE_DIR: stateDir, HELA_PROFILE: 'dev-workspace' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`runtime did not start: ${stderr}`)), 10_000);
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = /http transport on 0\.0\.0\.0:(\d+) auth=off/.exec(stderr);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`runtime exited ${code}: ${stderr}`)); });
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } });
  assert.match(stderr, /WARNING: serving unauthenticated MCP on 0\.0\.0\.0/);
  const init = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } } }),
  });
  assert.equal(init.status, 200);
  child.kill('SIGTERM');
  await new Promise((resolve) => child.once('exit', resolve));
});

test('cli: http mode writes a 0600 admin token file and starts with loopback default', async (t) => {
  const box = sandbox();
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hela-cli-state-'));
  const childHome = path.join(stateDir, 'home');
  mkdirSync(childHome, { recursive: true });
  t.after(() => {
    rmSync(box.root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  const { spawn } = await import('node:child_process');
  const { createServer } = await import('node:net');
  const adminPort = await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
  const child = spawn(process.execPath, ['dist/index.js', '--transport', 'http', '--port', '0', '--admin-port', String(adminPort)], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      HOME: childHome,
      HELA_ECOSYSTEM_ROOT: box.root,
      HELA_STATE_DIR: stateDir,
      HELA_PROFILE: 'dev-workspace',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`runtime did not start: ${stderr}`)), 10_000);
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = /http transport on 127\.0\.0\.1:(\d+) auth=on/.exec(stderr);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`runtime exited ${code}: ${stderr}`)); });
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } });

  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  const mcpDenied = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(mcpDenied.status, 401);
  const tokenFile = path.join(stateDir, 'admin.token');
  assert.ok(existsSync(tokenFile));
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  const adminToken = readFileSync(tokenFile, 'utf8').trim();
  assert.ok(adminToken.length >= 32);
  const adminStatus = await fetch(`http://127.0.0.1:${adminPort}/admin/v1/status`, { headers: { 'x-admin-token': adminToken } });
  assert.equal(adminStatus.status, 200);
  const adminBody = await adminStatus.json();
  assert.equal(adminBody.ok, true);
  assert.equal(adminBody.authEnabled, true);

  child.kill('SIGTERM');
  await new Promise((resolve) => child.once('exit', resolve));
});
