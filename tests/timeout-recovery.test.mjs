import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { bootCell, callTool, CellTimeoutError, shutdownCell } from '../dist/cell-loader.js';
import { HelaRuntime } from '../dist/daemon.js';
import { buildDigest, ManifestStore } from '../dist/manifest.js';

const fixture = new URL('./fixtures/mcp-cell.mjs', import.meta.url);
const sandboxes = [];

function sandbox(mode = 'normal', ids = ['hela-fixture']) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ecosystem-'));
  mkdirSync(path.join(root, 'config'));
  const specs = ids.map((id) => {
    const dir = path.join(root, 'cells', id);
    mkdirSync(dir, { recursive: true });
    copyFileSync(fixture, path.join(dir, `${mode}.mjs`));
    return { id, alias: id, source: 'isolated-fixture', dir: `cells/${id}`, entry: `${mode}.mjs` };
  });
  writeFileSync(path.join(root, 'config', 'inventory.json'), JSON.stringify({ inventory: Object.fromEntries(specs.map((s) => [s.id, s])) }));
  writeFileSync(path.join(root, 'config', 'profiles.json'), JSON.stringify({ profiles: [
    { id: 'minimal', name: 'Fixture Minimal', servers: ids },
    { id: 'dev-workspace', name: 'Fixture Workspace', servers: ids },
  ] }));
  writeFileSync(path.join(root, 'config', 'tool-catalog.json'), JSON.stringify({ format: 1, cells: Object.fromEntries(specs.map((spec, index) => [spec.id, {
    digest: buildDigest(root, spec), variants: [{ features: {}, tools: (index === 0 ? ['echo', 'hang', 'hold', 'crash', 'agent_run'] : [])
      .map(name => ({ name, inputSchema: { type: 'object' } })) }],
  }])) }));
  const box = { root, specs, manifestPath: path.join(root, 'manifest.json') };
  sandboxes.push(box);
  return box;
}

function events(box, id = box.specs[0].id) {
  const file = path.join(box.root, 'cells', id, 'events.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}

async function until(predicate, label, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const result = predicate();
    if (result) return result;
    await sleep(10);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function assertGone(pid) {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

async function connectRuntime(t, box, overrides = {}) {
  // Namespacing is on by default; these tests are about supervision, not naming, so
  // they opt out and address tools by their cell-local names.
  const rt = new HelaRuntime({ ...box, profile: 'dev-workspace', namespaced: false, bootTimeoutMs: 500, toolTimeoutMs: 100, agentTimeoutMs: 100, shutdownGraceMs: 80, restartDelayMs: 40, ...overrides });
  t.after(() => rt.shutdown());
  const client = new Client({ name: 'isolated-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await rt.server.connect(serverTransport);
  await client.connect(clientTransport);
  await rt.boot();
  return { box, rt, client };
}

async function runtime(t, mode = 'normal', overrides = {}, ids) {
  return connectRuntime(t, sandbox(mode, ids), overrides);
}

test('aggregated tools expose only the runtime-native agent run entry', { timeout: 10000 }, async (t) => {
  const { rt, client } = await runtime(t, 'normal', {}, ['hela-mitosis']);
  rt.nativeAgentReady = true;
  rt.nativeAgent = {};

  const agentRunTools = (await client.listTools()).tools
    .filter((tool) => tool.name === 'agent_run' || tool.name === 'hela.agent.run');
  assert.deepEqual(agentRunTools.map((tool) => tool.name), ['hela.agent.run']);
});

test('cell tools are namespaced unless the client opts out', async (t) => {
  const inherited = process.env.HELA_NAMESPACE_TOOLS;
  try {
    delete process.env.HELA_NAMESPACE_TOOLS;
    const byDefault = await connectRuntime(t, sandbox('normal'), { namespaced: undefined });
    const names = (await byDefault.client.listTools()).tools.map((tool) => tool.name);
    assert.ok(names.includes('hela_fixture_echo'), `default should namespace: ${names.join(', ')}`);
    assert.ok(!names.includes('echo'), 'bare name must not be advertised by default');

    process.env.HELA_NAMESPACE_TOOLS = '0';
    const optedOut = await connectRuntime(t, sandbox('normal'), { namespaced: undefined });
    const bare = (await optedOut.client.listTools()).tools.map((tool) => tool.name);
    assert.ok(bare.includes('echo'), 'HELA_NAMESPACE_TOOLS=0 must expose the cell-local name');
    assert.ok(!bare.includes('hela_fixture_echo'), 'opt-out must not namespace');
  } finally {
    if (inherited === undefined) delete process.env.HELA_NAMESPACE_TOOLS;
    else process.env.HELA_NAMESPACE_TOOLS = inherited;
  }
});

test('a namespaced tool still reaches its cell and reports its real name', async (t) => {
  const { client } = await connectRuntime(t, sandbox('normal'), { namespaced: undefined });
  const result = await client.callTool({ name: 'hela_fixture_echo', arguments: { text: 'routed' } });
  const inner = JSON.parse(result.content[0].text);
  assert.equal(inner.name, 'echo', 'the namespaced call must reach the cell tool with its real name');
  assert.equal(typeof inner.pid, 'number');
});

test('test runner removes inherited environment hooks and credentials', () => {
  assert.deepEqual(Object.keys(process.env)
    .filter((key) => !['NODE_TEST_CONTEXT', 'NODE_TEST_WORKER_ID'].includes(key)).sort(), ['HOME', 'PATH', 'TMPDIR', 'XDG_CACHE_HOME']);
});

test('runtime defaults to the minimal profile when no profile is selected', { timeout: 10000 }, async (t) => {
  const box = sandbox();
  const rt = new HelaRuntime({ ...box, namespaced: false, bootTimeoutMs: 500, toolTimeoutMs: 100, shutdownGraceMs: 80 });
  t.after(() => rt.shutdown());
  const client = new Client({ name: 'isolated-default-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await rt.server.connect(serverTransport);
  await client.connect(clientTransport);
  await rt.boot();
  assert.equal(rt.profile, 'minimal');
  const resource = await client.readResource({ uri: 'hela://profile/context' });
  assert.match(resource.contents[0].text, /Profile:\*\* `minimal`/);
});

test('observability tracks calls, readiness follows manifest loading, and logs redact arguments and paths', { timeout: 10000 }, async (t) => {
  const box = sandbox();
  const rt = new HelaRuntime({ ...box, profile: 'dev-workspace', namespaced: false, bootTimeoutMs: 500, shutdownGraceMs: 80 });
  t.after(() => rt.shutdown());
  assert.equal(rt.isReady(), false);
  const client = new Client({ name: 'observability-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await rt.server.connect(serverTransport);
  await client.connect(clientTransport);
  await rt.boot();
  assert.equal(rt.isReady(), true);

  const secret = 'synthetic-secret-ops05';
  const path = '/home/private/person/file.txt';
  const records = [];
  const originalError = console.error;
  console.error = (line) => records.push(String(line));
  try {
    await client.callTool({ name: 'echo', arguments: { secret, path } });
  } finally { console.error = originalError; }

  const parsed = records.map((line) => JSON.parse(line));
  assert.equal(parsed.length, 2);
  const toolEvent = parsed.find((entry) => entry.event === 'tool');
  assert.ok(toolEvent);
  assert.deepEqual(Object.keys(toolEvent).sort(), ['cell', 'durationMs', 'event', 'ok', 'tool', 'ts']);
  assert.equal(toolEvent.ok, true);
  assert.ok(parsed.some((entry) => entry.event === 'start' && entry.ok));
  assert.ok(!records.join('\n').includes(secret));
  assert.ok(!records.join('\n').includes(path));
  assert.deepEqual(rt.metricsSnapshot()['hela-fixture'], {
    starts: 1, restarts: 0, failures: 0, toolCalls: 1,
    totalMs: toolEvent.durationMs, maxMs: toolEvent.durationMs,
  });
});

test('missing manifests are recovered by one live probe and expose the learned tools', async (t) => {
  const box = sandbox();
  unlinkSync(path.join(box.root, 'config/tool-catalog.json'));
  const { rt, client } = await connectRuntime(t, box);
  assert.equal(rt.isReady(), true);
  assert.equal(rt.manifestSources.get('hela-fixture'), 'live');
  assert.equal(events(box).filter(event => event.event === 'spawn').length, 1);
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'echo'));
});

test('runtime exposes profile context as a prompt and resource without starting cells', { timeout: 10000 }, async (t) => {
  const box = sandbox('normal', ['hela-fixture', 'hela-unused']);
  writeFileSync(path.join(box.root, 'config', 'profiles.json'), JSON.stringify({ profiles: [{
    id: 'dev-workspace', name: 'Fixture Workspace', system: 'test', persona: 'Fixture operator', servers: ['hela-fixture'],
  }] }));
  const { rt, client } = await connectRuntime(t, box);

  const prompts = await client.listPrompts();
  assert.deepEqual(prompts.prompts.map((prompt) => prompt.name), ['hela-profile-bootstrap']);
  const prompt = await client.getPrompt({ name: 'hela-profile-bootstrap', arguments: { focus: 'Verify the selected runtime boundary.' } });
  const promptText = prompt.messages[0].content.type === 'text' ? prompt.messages[0].content.text : '';
  assert.match(promptText, /Fixture Workspace/);
  assert.match(promptText, /hela-fixture/);
  assert.match(promptText, /Verify the selected runtime boundary/);
  assert.match(promptText, /do not connect to or deploy individual/);

  const resources = await client.listResources();
  assert.deepEqual(resources.resources.map((resource) => resource.uri), ['hela://profile/context']);
  const resource = await client.readResource({ uri: 'hela://profile/context' });
  assert.match(resource.contents[0].text, /Fixture operator/);
  assert.match(resource.contents[0].text, /hela-unused/);
  assert.equal(rt.cells.size, 0);
  assert.deepEqual(events(box), []);
});

test('loader tools/call timeout rejects only that RPC and cancels without killing the cell; shutdown still escalates to SIGKILL', { timeout: 10000 }, async (t) => {
  const box = sandbox();
  const handle = await bootCell(box.specs[0], { root: box.root, timeoutMs: 1000, shutdownGraceMs: 80 });
  t.after(() => shutdownCell(handle));
  const pid = handle.proc.pid;
  const held = callTool(handle, 'hold', {}, 5000).catch((error) => error);
  await assert.rejects(callTool(handle, 'hang', {}, 100), CellTimeoutError);
  const quick = await callTool(handle, 'summarize', { text: 'still-alive' }, 1000);
  assert.match(quick.content[0].text, /still-alive/);
  assert.equal(handle.ready, true);
  assert.equal(handle.stopReason, undefined);
  assert.doesNotThrow(() => process.kill(pid, 0), 'cell stays alive after a tool-call timeout');
  await until(() => events(box).some((e) => e.event === 'cancelled'), 'cancelled notification');
  const stopping = shutdownCell(handle, 'timeout');
  const heldError = await held;
  assert.match(String(heldError?.message ?? heldError), /stopped \(timeout\)/);
  assert.equal(handle.ready, false);
  assert.equal(handle.stopReason, 'timeout');
  assert.equal(handle.proc.killed, true);
  await until(() => events(box).some((e) => e.event === 'SIGTERM'), 'SIGTERM receipt');
  await handle.exited;
  await stopping;
  assert.equal(handle.proc.signalCode, 'SIGKILL');
  assertGone(pid);
  assert.equal(events(box).filter((e) => e.event === 'SIGTERM').length, 1);
  t.diagnostic(`loader PID ${pid}: call timeout kept cell alive; explicit shutdown -> SIGTERM -> SIGKILL -> ESRCH`);
});

for (const route of ['plain', 'namespaced', 'pipe', 'agent-alias']) {
  test(`${route}: tools/call timeout returns an error, cancels, and keeps the cell alive with the same PID`, { timeout: 10000 }, async (t) => {
    const id = route === 'agent-alias' ? 'hela-mitosis' : 'hela-fixture';
    const { box, rt, client } = await runtime(t, 'normal', { namespaced: route === 'namespaced' }, [id]);
    assert.equal(rt.profile, 'dev-workspace');
    assert.equal(rt.namespaced, route === 'namespaced');
    const cell = await rt.ensureCell(id);
    assert.ok(cell?.ready);
    const prefix = route === 'namespaced' ? 'hela_fixture_' : '';
    const before = await client.callTool({ name: `${prefix}echo` });
    assert.equal(JSON.parse(before.content[0].text).pid, cell.proc.pid);
    const response = await client.callTool(route === 'pipe'
      ? { name: 'hela.pipe', arguments: { steps: [{ cell: id, tool: 'hang' }] } }
      : route === 'agent-alias' ? { name: 'hela.agent.run', arguments: { hang: true } }
        : { name: `${prefix}hang` });
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /timeout after 100ms/);
    assert.equal(cell.ready, true);
    assert.equal(cell.stopReason, undefined);
    assert.equal(cell.proc.exitCode, null);
    assert.equal(cell.proc.signalCode, null);
    assert.doesNotThrow(() => process.kill(cell.proc.pid, 0));
    const after = await client.callTool({ name: `${prefix}echo` });
    assert.equal(JSON.parse(after.content[0].text).pid, cell.proc.pid, 'same cell process continues serving');
    assert.equal(events(box).filter((e) => e.event === 'spawn').length, 1);
    assert.equal(events(box).filter((e) => e.event === 'SIGTERM').length, 0);
    assert.ok(events(box).some((e) => e.pid === cell.proc.pid && e.event === (route === 'agent-alias' ? 'agent_run' : 'hang')));
    await until(() => events(box).some((e) => e.event === 'cancelled'), 'cancellation notification');
    assert.equal(rt.restartAttempts.size, 0);
    assert.equal(rt.metricsSnapshot()[id].restarts, 0);
    assert.ok(rt.metricsSnapshot()[id].failures >= 1);
    await rt.shutdown();
    assertGone(cell.proc.pid);
    assert.equal(cell.stopReason, 'shutdown');
  });
}

test('call timeout honours a declared numeric timeout on direct and pipe calls; absent timeout keeps the base', { timeout: 10000 }, async (t) => {
  const { box, rt, client } = await runtime(t, 'normal', { toolTimeoutMs: 100, restartDelayMs: 20 });
  const cell = await rt.ensureCell('hela-fixture');
  assert.ok(cell?.ready);
  const direct = await client.callTool({ name: 'summarize', arguments: { text: 'honoured', timeout: 400, delayMs: 250 } });
  assert.equal(direct.isError ?? false, false);
  assert.match(direct.content[0].text, /honoured/);
  const pipe = await client.callTool({
    name: 'hela.pipe',
    arguments: { steps: [{ cell: 'hela-fixture', tool: 'summarize', args: { text: 'pipe-honoured', timeout: 400, delayMs: 250 } }] },
  });
  assert.equal(pipe.isError ?? false, false);
  const body = JSON.parse(pipe.content[0].text);
  assert.equal(body.ok, true);
  assert.match(body.results[0].result.content[0].text, /pipe-honoured/);
  const unbounded = await client.callTool({ name: 'summarize', arguments: { text: 'unbounded', delayMs: 400 } });
  assert.equal(unbounded.isError, true);
  assert.match(unbounded.content[0].text, /timeout after 100ms/);
  const echo = await client.callTool({ name: 'echo' });
  assert.equal(echo.isError ?? false, false);
  assert.ok(cell?.ready, 'cell survives the timed-out call');
  assert.equal(events(box).filter((e) => e.event === 'spawn').length, 1);
  assert.equal(rt.metricsSnapshot()['hela-fixture'].restarts, 0);
});

test('callTimeout: declared timeout/timeoutMs honoured and capped; absent, zero, invalid or undeclared keep the base', { timeout: 10000 }, async (t) => {
  const { rt } = await runtime(t, 'normal');
  const cell = (properties) => ({ tools: new Map([['x', { inputSchema: { type: 'object', ...(properties ? { properties } : {}) } }]]) });
  const call = (properties, args, base = 100, ceiling) => rt.callTimeout(cell(properties), 'x', args, base, ceiling);
  assert.equal(call({ timeout: { type: 'number' } }, { timeout: 120000 }), 125000);
  assert.equal(call({ timeout: { type: 'number' } }, { timeout: 9e9 }), 615000);
  assert.equal(call({ timeoutMs: { type: 'integer' } }, { timeoutMs: 120000 }, 100, 300000), 125000);
  assert.equal(call({ timeout: { type: 'number' } }, { timeout: 400000 }, 100, 300000), 300000);
  for (const value of ['120000', NaN, -1, 0, undefined, null]) assert.equal(call({ timeout: { type: 'number' } }, { timeout: value }), 100);
  assert.equal(call(undefined, { timeout: 120000 }), 100);
  assert.equal(call({ timeout: { type: 'string' } }, { timeout: 120000 }), 100);
});

test('a cell that ignores ping after a tools/call timeout is recycled by the probe', { timeout: 10000 }, async (t) => {
  const box = sandbox('ping-hang');
  const handle = await bootCell(box.specs[0], { root: box.root, timeoutMs: 1000, shutdownGraceMs: 80 });
  t.after(() => shutdownCell(handle));
  const pid = handle.proc.pid;
  await assert.rejects(callTool(handle, 'hang', {}, 100), CellTimeoutError);
  await until(() => events(box).some((e) => e.event === 'SIGTERM'), 'probe timeout shutdown');
  await handle.exited;
  assert.equal(handle.stopReason, 'timeout');
  assert.equal(handle.ready, false);
  assert.equal(handle.proc.signalCode, 'SIGKILL');
  assertGone(pid);
});

test('restart window reports not ready instead of Unknown tool, and a successful call resets the restart budget', { timeout: 10000 }, async (t) => {
  const { box, rt, client } = await runtime(t, 'normal', { restartDelayMs: 200 });
  const first = await rt.ensureCell('hela-fixture');
  assert.ok(first?.ready);
  const crashed = await client.callTool({ name: 'crash' });
  assert.equal(crashed.isError, true);
  const during = await client.callTool({ name: 'echo' });
  assert.equal(during.isError, true);
  assert.match(during.content[0].text, /Cell not ready/);
  const fresh = await until(() => {
    const cell = rt.cells.get('hela-fixture');
    return cell?.ready && cell !== first ? cell : undefined;
  }, 'restart after crash');
  assert.equal(rt.restartAttempts.get('hela-fixture'), 1);
  const ok = await client.callTool({ name: 'echo' });
  assert.equal(JSON.parse(ok.content[0].text).pid, fresh.proc.pid);
  assert.equal(rt.restartAttempts.has('hela-fixture'), false, 'successful call clears the restart budget');
  assert.equal(events(box).filter((e) => e.event === 'spawn').length, 2);
});

test('lifetime restarts separated by successful calls never mark a healthy cell dead', { timeout: 15000 }, async (t) => {
  const { box, rt, client } = await runtime(t, 'normal', { toolTimeoutMs: 1000, restartDelayMs: 20 });
  const waitReplacement = async (previous) => {
    await previous.exited;
    return until(() => {
      const cell = rt.cells.get('hela-fixture');
      return cell?.ready && cell !== previous ? cell : undefined;
    }, 'replacement cell');
  };
  let cell = await rt.ensureCell('hela-fixture');
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const previous = cell;
    const response = await client.callTool({ name: 'crash' });
    assert.equal(response.isError, true);
    cell = await waitReplacement(previous);
    assert.equal(rt.restartAttempts.get('hela-fixture'), attempt);
    assert.equal(rt.deadCells.has('hela-fixture'), false);
  }
  const ok = await client.callTool({ name: 'echo' });
  assert.equal(JSON.parse(ok.content[0].text).pid, cell.proc.pid);
  assert.equal(rt.restartAttempts.has('hela-fixture'), false);
  const fourth = cell;
  await client.callTool({ name: 'crash' });
  cell = await waitReplacement(fourth);
  assert.equal(rt.deadCells.has('hela-fixture'), false);
  assert.equal(rt.restartAttempts.get('hela-fixture'), 1);
  assert.equal(events(box).filter((e) => e.event === 'spawn').length, 5);
});

for (const namespaced of [false, true]) {
  test(`dead cell revives through restartCell and keeps its cached routes (namespaced=${namespaced})`, { timeout: 10000 }, async (t) => {
    const { box, rt, client } = await runtime(t, 'normal', { namespaced, maxRestartAttempts: 0 }, ['hela-fixture']);
    const prefix = namespaced ? 'hela_fixture_' : '';
    await client.callTool({ name: `${prefix}crash` });
    await until(() => rt.deadCells.has('hela-fixture'), 'dead cell');
    await assert.rejects(client.callTool({ name: `${prefix}echo` }), /unavailable/);
    const restarted = await rt.restartCell('hela-fixture');
    assert.equal(restarted.ok, true);
    assert.equal(restarted.wasRunning, false);
    assert.equal(rt.deadCells.has('hela-fixture'), false);
    const cached = rt.cachedManifest['hela-fixture'] ?? [];
    assert.ok(cached.length > 0);
    for (const tool of cached) {
      const exposed = namespaced ? `hela_fixture_${tool.name}` : tool.name;
      assert.equal(rt.toolToCell.get(exposed), 'hela-fixture');
      assert.equal(rt.toolToReal.get(exposed), tool.name);
    }
    const after = await client.callTool({ name: `${prefix}echo` });
    assert.equal(after.isError ?? false, false);
    assert.ok(rt.cells.get('hela-fixture')?.ready);
    assert.equal(events(box).filter((e) => e.event === 'spawn').length, 2);
  });
}

test('crash promptly rejects pending RPCs and concurrent ensure calls cannot duplicate restart', { timeout: 10000 }, async (t) => {
  const { box, rt, client } = await runtime(t, 'normal', { toolTimeoutMs: 5000, restartDelayMs: 100 });
  const old = await rt.ensureCell('hela-fixture');
  const held = client.callTool({ name: 'hold' });
  const crash = client.callTool({ name: 'crash' });
  assert.match((await held).content[0].text, /exited/);
  assert.match((await crash).content[0].text, /exited/);
  assert.equal(old.stopReason, undefined);
  assertGone(old.proc.pid);
  await Promise.all(Array.from({ length: 10 }, () => rt.ensureCell('hela-fixture')));
  const fresh = await until(() => rt.cells.get('hela-fixture')?.ready && rt.cells.get('hela-fixture') !== old, 'crash restart');
  assert.ok(fresh);
  assert.equal(rt.restartAttempts.get('hela-fixture'), 1);
  assert.equal(events(box).filter((e) => e.event === 'spawn').length, 2);
});

test('shutdown rejects pending RPC, reaps SIGTERM-resistant child, and never restarts', { timeout: 10000 }, async (t) => {
  const { box, rt, client } = await runtime(t, 'normal', { toolTimeoutMs: 5000 });
  const handle = await rt.ensureCell('hela-fixture');
  const held = client.callTool({ name: 'hold' }).catch((error) => error);
  await until(() => events(box).some((e) => e.event === 'hold'), 'pending RPC');
  const shutdown = rt.shutdown();
  assert.equal(rt.shutdown(), shutdown);
  await shutdown;
  await held;
  assert.equal(handle.stopReason, 'shutdown');
  assert.equal(handle.proc.signalCode, 'SIGKILL');
  assertGone(handle.proc.pid);
  await sleep(150);
  assert.equal(events(box).filter((e) => e.event === 'spawn').length, 1);
  assert.equal(rt.restartAttempts.size, 0);
  assert.equal(await rt.ensureCell('hela-fixture'), undefined);
});

test('shutdown cancels queued crash restart', { timeout: 10000 }, async (t) => {
  const { box, rt, client } = await runtime(t, 'normal', { restartDelayMs: 200 });
  const handle = await rt.ensureCell('hela-fixture');
  await client.callTool({ name: 'crash' });
  await handle.exited;
  assert.equal(rt.restartAttempts.get('hela-fixture'), 1);
  await rt.shutdown();
  await sleep(250);
  assert.equal(events(box).filter((e) => e.event === 'spawn').length, 1);
});

test('uninvoked cells never start in the background', { timeout: 10000 }, async (t) => {
  const { box, rt } = await runtime(t, 'normal', {}, ['hela-a', 'hela-b', 'hela-c']);
  await sleep(450);
  assert.equal(rt.cells.size, 0);
  await rt.shutdown();
  await rt.boot();
  await sleep(450);
  for (const spec of box.specs) assert.deepEqual(events(box, spec.id), []);
  assert.equal(rt.cells.size, 0);
});

test('shutdown aborts and reaps in-flight initialization without a late boot', { timeout: 10000 }, async (t) => {
  const { box, rt } = await runtime(t, 'boot-hang', { bootTimeoutMs: 5000 });
  const boot = rt.ensureCell('hela-fixture');
  const started = await until(() => events(box).find((e) => e.event === 'initialize'), 'initialization');
  await rt.shutdown();
  assert.equal(await boot, undefined);
  assertGone(started.pid);
  assert.equal(events(box).filter((e) => e.event === 'SIGTERM').length, 1);
  assert.equal(rt.cells.size, 0);
  assert.equal(rt.booting.size, 0);
  assert.equal(rt.restartAttempts.size, 0);
  await sleep(150);
  assert.equal(events(box).filter((e) => e.event === 'spawn').length, 1);
});

for (const mode of ['boot-hang', 'boot-fail', 'crash-loop']) {
  test(`${mode}: initial boot plus exactly three bounded retries, all children reaped`, { timeout: 10000 }, async (t) => {
    const { box, rt } = await runtime(t, mode, { restartDelayMs: 20 });
    void rt.ensureCell('hela-fixture');
    await until(() => rt.deadCells.has('hela-fixture'), 'retry exhaustion');
    assert.equal(rt.restartAttempts.get('hela-fixture'), 3);
    const started = events(box).filter((e) => e.event === 'spawn');
    assert.equal(started.length, 4);
    for (const { pid } of started) assertGone(pid);
    if (mode !== 'crash-loop') assert.equal(events(box).filter((e) => e.event === 'SIGTERM').length, 4);
    await Promise.all(Array.from({ length: 10 }, () => rt.ensureCell('hela-fixture')));
    await sleep(200);
    assert.equal(events(box).filter((e) => e.event === 'spawn').length, 4);
    assert.equal(rt.cells.size, 0);
    t.diagnostic(`${mode}: ${started.map((e) => e.pid).join(', ')} all ESRCH; retry count=3`);
  });
}

test('a cell that cannot start rejects without leaving a boot or shutdown timer hanging', { timeout: 3000 }, async () => {
  const box = sandbox();
  await assert.rejects(bootCell({ ...box.specs[0], entry: 'missing.mjs' }, { root: box.root, timeoutMs: 1000 }), /exited/);
});

for (const namespaced of [false, true]) {
  test(`warm cache cannot advertise or invoke out-of-profile cells (namespaced=${namespaced})`, { timeout: 10000 }, async (t) => {
    const box = sandbox('normal', ['hela-fixture', 'hela-outside', 'hela-mitosis']);
    writeFileSync(path.join(box.root, 'config', 'profiles.json'), JSON.stringify({ profiles: [{ id: 'dev-workspace', servers: ['hela-fixture'] }] }));
    const tool = (name) => ({ name, inputSchema: { type: 'object' } });
    writeFileSync(box.manifestPath, JSON.stringify({
      'hela-fixture': [tool('echo')],
      'hela-outside': [tool('forbidden_tool')],
      'hela-mitosis': [tool('agent_run')],
      'hela-ghost': [tool('ghost_tool')],
    }));
    const store = new ManifestStore(box.manifestPath, box.root, 'dev-workspace', namespaced);
    for (const spec of box.specs) {
      store.save(spec.id, store.identity({ ...spec, env: [], lazy: false }).fingerprint,
        [tool(spec.id === 'hela-fixture' ? 'echo' : spec.id === 'hela-outside' ? 'forbidden_tool' : 'agent_run')]);
    }
    const { rt, client } = await connectRuntime(t, box, { namespaced });
    assert.deepEqual([...rt.specs.keys()], ['hela-fixture']);
    assert.deepEqual([...rt.lazyCells], ['hela-fixture']);
    const listed = (await client.listTools()).tools.map((entry) => entry.name);
    assert.ok(listed.includes(namespaced ? 'hela_fixture_echo' : 'echo'));
    assert.ok(!listed.some((name) => /forbidden|ghost|hela\.agent\.run|hela_mitosis_/.test(name)));
    for (const name of [namespaced ? 'hela_outside_forbidden_tool' : 'forbidden_tool', namespaced ? 'hela_ghost_ghost_tool' : 'ghost_tool', 'hela.agent.run']) {
      await assert.rejects(client.callTool({ name }), /Unknown tool/);
    }
    const piped = await client.callTool({ name: 'hela.pipe', arguments: { steps: [{ cell: 'hela-outside', tool: 'echo' }] } });
    assert.equal(piped.isError, true);
    assert.match(piped.content[0].text, /not in the selected profile/);
    assert.equal(await rt.ensureCell('hela-outside'), undefined);
    assert.equal(await rt.ensureCell('hela-mitosis'), undefined);
    assert.equal(await rt.ensureCell('hela-ghost'), undefined);
    const response = await client.callTool({ name: namespaced ? 'hela_fixture_echo' : 'echo' });
    assert.equal(response.isError, undefined);
    assert.deepEqual([...rt.cells.keys()], ['hela-fixture']);
    assert.deepEqual(events(box, 'hela-outside'), []);
    assert.deepEqual(events(box, 'hela-mitosis'), []);
  });
}

test('unknown profile fails closed before any background startup', { timeout: 3000 }, async (t) => {
  const box = sandbox();
  const rt = new HelaRuntime({ ...box, profile: 'typo' });
  t.after(() => rt.shutdown());
  await assert.rejects(rt.boot(), /Unknown profile: typo/);
  assert.equal(rt.specs.size, 0);
  assert.equal(rt.lazyCells.size, 0);
  await sleep(50);
  assert.deepEqual(events(box), []);
});

test('explicit all-cells mode supports standalone inventories without profiles', { timeout: 3000 }, async (t) => {
  const box = sandbox();
  unlinkSync(path.join(box.root, 'config', 'profiles.json'));
  const { rt, client } = await connectRuntime(t, box, { profile: null });
  assert.equal(rt.profile, null);
  const response = await client.callTool({ name: 'echo' });
  assert.equal(response.isError, undefined);
  assert.deepEqual([...rt.specs.keys()], ['hela-fixture']);
});

for (const namespaced of [false, true]) {
  test(`cold discovery and concurrent first calls stay truly lazy; warm cache works (namespaced=${namespaced})`, { timeout: 10000 }, async (t) => {
    const box = sandbox('normal', ['hela-fixture', 'hela-unused']);
    const { rt, client } = await connectRuntime(t, box, { namespaced, bootTimeoutMs: 1000 });
    await sleep(250);
    const listed = (await client.listTools()).tools;
    assert.equal(rt.manifestSources.get('hela-fixture'), 'catalog');
    assert.equal(rt.cells.size, 0);
    assert.deepEqual(events(box), []);
    const name = namespaced ? 'hela_fixture_echo' : 'echo';
    assert.ok(listed.some(tool => tool.name === name));
    for (const unknown of ['missing_tool', namespaced ? 'echo' : 'hela_fixture_echo']) {
      await assert.rejects(client.callTool({ name: unknown }), /Unknown tool/);
    }
    assert.equal(rt.cells.size, 0);
    const coldStart = performance.now();
    const responses = await Promise.all(Array.from({ length: 24 }, () => client.callTool({ name })));
    const coldMs = performance.now() - coldStart;
    assert.ok(responses.every(response => !response.isError));
    assert.equal(new Set(responses.map(response => JSON.parse(response.content[0].text).pid)).size, 1);
    assert.equal(events(box).filter(event => event.event === 'spawn').length, 1);
    assert.deepEqual(events(box, 'hela-unused'), []);
    const warmStart = performance.now();
    await client.callTool({ name });
    t.diagnostic(`cold/concurrent=${coldMs.toFixed(2)}ms warm=${(performance.now() - warmStart).toFixed(2)}ms boot=${rt.cellStartupMs.get('hela-fixture').toFixed(2)}ms`);
    await rt.shutdown();
    const warm = await connectRuntime(t, box, { namespaced });
    assert.equal(warm.rt.manifestSources.get('hela-fixture'), 'cache');
    assert.equal(warm.rt.cells.size, 0);
    await warm.client.callTool({ name });
    assert.equal(events(box).filter(event => event.event === 'spawn').length, 2);
  });
}

for (const change of ['revision', 'version', 'build', 'environment', 'features']) {
  test(`manifest cache invalidates on ${change} without stale advertisement or eager startup`, { timeout: 10000 }, async (t) => {
    const box = sandbox();
    const inherited = process.env.TODO103_FIXTURE_OPTION;
    t.after(() => {
      if (inherited === undefined) delete process.env.TODO103_FIXTURE_OPTION;
      else process.env.TODO103_FIXTURE_OPTION = inherited;
    });
    const inventoryFile = path.join(box.root, 'config/inventory.json');
    const inventory = JSON.parse(readFileSync(inventoryFile, 'utf8'));
    const spec = inventory.inventory['hela-fixture'];
    spec.env = ['TODO103_FIXTURE_OPTION'];
    writeFileSync(inventoryFile, JSON.stringify(inventory));
    const first = await connectRuntime(t, box);
    await first.client.callTool({ name: 'echo' });
    await first.rt.shutdown();
    if (change === 'revision') spec.revision = 'changed-revision';
    if (change === 'version') spec.version = '99.0.0';
    if (change === 'build') {
      const file = path.join(box.root, spec.dir, spec.entry);
      writeFileSync(file, readFileSync(file, 'utf8') + '\nvoid 0;\n');
    }
    if (change === 'environment') process.env.TODO103_FIXTURE_OPTION = 'synthetic-value-must-not-be-persisted';
    if (change === 'features') spec.toolFeatures = { TODO103_FIXTURE_ENABLED: { default: true } };
    writeFileSync(inventoryFile, JSON.stringify(inventory));
    const second = await connectRuntime(t, box);
    assert.notEqual(second.rt.manifestSources.get(spec.id), 'cache');
    if (change !== 'environment') {
      const tools = (await second.client.listTools()).tools;
      assert.ok(tools.some(tool => tool.name === 'echo'));
      assert.equal(second.rt.manifestSources.get(spec.id), 'live');
      assert.equal(events(box).filter(event => event.event === 'spawn').length, 2);
      assert.equal((await second.client.callTool({ name: 'echo' })).isError, undefined);
    } else {
      assert.equal(second.rt.manifestSources.get(spec.id), 'catalog');
      assert.equal(second.rt.cells.size, 0);
      await second.client.callTool({ name: 'echo' });
      assert.ok(!readFileSync(box.manifestPath, 'utf8').includes('synthetic-value-must-not-be-persisted'));
    }
  });
}

test('switching profiles, roots, and namespace modes cannot reuse another cache identity', { timeout: 10000 }, async (t) => {
  const box = sandbox();
  const profiles = { profiles: [
    { id: 'dev-workspace', servers: ['hela-fixture'] },
    { id: 'minimal', servers: ['hela-fixture'] },
  ] };
  writeFileSync(path.join(box.root, 'config/profiles.json'), JSON.stringify(profiles));
  const initial = await connectRuntime(t, box);
  await initial.client.callTool({ name: 'echo' });
  await initial.rt.shutdown();
  for (const overrides of [{ profile: 'minimal' }, { namespaced: true }]) {
    const next = await connectRuntime(t, box, overrides);
    assert.equal(next.rt.manifestSources.get('hela-fixture'), 'catalog');
    assert.equal(next.rt.cells.size, 0);
    await next.rt.shutdown();
  }
  const other = sandbox();
  const next = await connectRuntime(t, { ...other, manifestPath: box.manifestPath });
  assert.equal(next.rt.manifestSources.get('hela-fixture'), 'catalog');
  assert.equal(next.rt.cells.size, 0);
});

for (const content of ['{"hela-fixture":[{"name":"obsolete"}]}', '{broken', '{"format":2,"profiles":null}']) {
  test(`legacy or corrupt caches recover from the catalog (${content.length} bytes)`, async (t) => {
    const box = sandbox();
    writeFileSync(box.manifestPath, content);
    const { rt, client } = await connectRuntime(t, box);
    assert.equal(rt.manifestSources.get('hela-fixture'), 'catalog');
    assert.ok(!(await client.listTools()).tools.some(tool => tool.name === 'obsolete'));
    assert.deepEqual(events(box), []);
  });
}

test('missing catalog recovers each selected cell and pipe can use its learned tools', async (t) => {
  const box = sandbox('normal', ['hela-fixture', 'hela-unused']);
  unlinkSync(path.join(box.root, 'config/tool-catalog.json'));
  const { rt, client } = await connectRuntime(t, box);
  assert.equal(rt.manifestSources.get('hela-fixture'), 'live');
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'echo'));
  assert.equal(rt.cells.size, 2);
  assert.equal(events(box, 'hela-unused').filter(event => event.event === 'spawn').length, 1);
  const response = await client.callTool({ name: 'hela.pipe', arguments: { steps: [{ cell: 'hela-fixture', tool: 'echo' }] } });
  assert.equal(response.isError, undefined);
  assert.deepEqual([...rt.cells.keys()].sort(), ['hela-fixture', 'hela-unused']);
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'echo'));
});

test('digest mismatch warns with the cell name and recovers its tools once at startup', { timeout: 10000 }, async (t) => {
  const box = sandbox();
  const cellFile = path.join(box.root, box.specs[0].dir, box.specs[0].entry);
  writeFileSync(cellFile, readFileSync(cellFile, 'utf8') + '\nvoid 0;\n');
  const rt = new HelaRuntime({ ...box, profile: 'dev-workspace', namespaced: false, bootTimeoutMs: 1000, shutdownGraceMs: 80 });
  t.after(() => rt.shutdown());
  const client = new Client({ name: 'digest-mismatch-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await rt.server.connect(serverTransport);
  await client.connect(clientTransport);
  const logs = [];
  const originalError = console.error;
  console.error = line => logs.push(String(line));
  try { await rt.boot(); } finally { console.error = originalError; }
  assert.equal(rt.manifestSources.get('hela-fixture'), 'live');
  assert.equal(events(box).filter(event => event.event === 'spawn').length, 1);
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'echo'));
  assert.ok(logs.some(line => line.includes('manifest cell=hela-fixture source=missing') && line.includes('digest mismatch')));
  assert.ok(logs.some(line => line.includes('regenerate: cd ') && line.includes('npm run catalog:generate -- --profile dev-workspace')));
});

test('runtime exposes update controls without exposing arbitrary installer commands', async (t) => {
  const box = sandbox();
  const { rt, client } = await connectRuntime(t, box);
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.filter(tool => tool.name.startsWith('hela.update.')).map(tool => tool.name), ['hela.update.check', 'hela.update.apply']);
  const denied = await client.callTool({ name: 'hela.update.apply', arguments: { confirm: false } });
  assert.equal(denied.isError, true);
  assert.match(denied.content?.[0]?.text ?? '', /confirm=true/);
  assert.equal(rt.cells.size, 0);
});

test('all fixture PIDs are reaped and default manifest cache remains untouched', (t) => {
  let count = 0;
  for (const box of sandboxes) {
    for (const spec of box.specs) {
      for (const event of events(box, spec.id).filter((e) => e.event === 'spawn')) {
        assertGone(event.pid);
        count++;
      }
    }
  }
  assert.equal(existsSync(path.join(os.homedir(), '.cache', 'hela-runtime')), false);
  t.diagnostic(`${count} fixture PIDs verified ESRCH; no default cache writes`);
});
