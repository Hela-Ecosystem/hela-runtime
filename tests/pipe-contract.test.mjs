import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { HelaRuntime } from '../dist/daemon.js';
import { buildDigest } from '../dist/manifest.js';

const fixture = new URL('./fixtures/mcp-cell.mjs', import.meta.url);
const TOOLS = ['echo', 'hang', 'hold', 'crash', 'agent_run', 'fail', 'summarize', 'degrade', 'truncate', 'status_failed', 'verify_dataset_integrity'];
const VERIFIER_HINTS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function sandbox(entry = 'normal.mjs') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ecosystem-pipe-'));
  mkdirSync(path.join(root, 'config'));
  const id = 'hela-fixture';
  const dir = path.join(root, 'cells', id);
  mkdirSync(dir, { recursive: true });
  copyFileSync(fixture, path.join(dir, entry));
  const spec = { id, alias: id, source: 'isolated-fixture', dir: `cells/${id}`, entry };
  writeFileSync(path.join(root, 'config', 'inventory.json'), JSON.stringify({ inventory: { [id]: spec } }));
  writeFileSync(path.join(root, 'config', 'profiles.json'), JSON.stringify({ profiles: [{ id: 'dev-workspace', name: 'Fixture', servers: [id] }] }));
  writeFileSync(path.join(root, 'config', 'tool-catalog.json'), JSON.stringify({ format: 1, cells: { [id]: {
    digest: buildDigest(root, spec),
    variants: [{ features: {}, tools: TOOLS.map((name) => ({ name, inputSchema: { type: 'object' }, ...(name === 'verify_dataset_integrity' ? { annotations: VERIFIER_HINTS } : {}) })) }],
  } } }));
  return { root, specs: [spec], manifestPath: path.join(root, 'manifest.json') };
}

function events(box) {
  const file = path.join(box.root, 'cells', 'hela-fixture', 'events.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}

async function connect(t, { namespaced = false, entry } = {}) {
  const box = sandbox(entry);
  const rt = new HelaRuntime({ ...box, profile: 'dev-workspace', namespaced, bootTimeoutMs: 500, toolTimeoutMs: 2000, shutdownGraceMs: 80 });
  t.after(() => rt.shutdown());
  const client = new Client({ name: 'pipe-contract', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await rt.server.connect(serverTransport);
  await client.connect(clientTransport);
  await rt.boot();
  return { box, client };
}

const payload = (response) => JSON.parse(response.content[0].text);

test('a failing step makes the pipe report failure and stop', { timeout: 10000 }, async (t) => {
  const { box, client } = await connect(t);
  const response = await client.callTool({
    name: 'hela.pipe',
    arguments: { steps: [
      { cell: 'hela-fixture', tool: 'echo' },
      { cell: 'hela-fixture', tool: 'fail' },
      { cell: 'hela-fixture', tool: 'summarize', args: { text: '{{prev}}' } },
    ] },
  });

  const body = payload(response);
  assert.equal(body.ok, false, 'ok must reflect the failed step');
  assert.equal(body.status, 'failed');
  assert.equal(body.failedStep, 1);
  assert.equal(body.steps, 2, 'the third step must not run when onError defaults to stop');
  assert.equal(body.results[0].ok, true);
  assert.equal(body.results[1].ok, false);
  assert.match(body.results[1].error, /boom/);
  assert.equal(response.isError, true);
  assert.ok(!events(box).some((event) => event.event === 'summarize'), 'stopped pipe must not call later steps');
});

test('a clean pipe reports status ok', { timeout: 10000 }, async (t) => {
  const { client } = await connect(t);
  const response = await client.callTool({
    name: 'hela.pipe',
    arguments: { steps: [
      { cell: 'hela-fixture', tool: 'echo' },
      { cell: 'hela-fixture', tool: 'summarize', args: { text: '{{prev}}' } },
    ] },
  });
  const body = payload(response);
  assert.equal(body.ok, true);
  assert.equal(body.status, 'ok');
  assert.equal(body.degraded, undefined);
  assert.deepEqual(body.results.map((step) => step.status), ['ok', 'ok']);
});

test('a degraded step makes the pipe report degraded, not clean success', { timeout: 10000 }, async (t) => {
  const { client } = await connect(t);
  const response = await client.callTool({
    name: 'hela.pipe',
    arguments: { steps: [
      { cell: 'hela-fixture', tool: 'degrade' },
      { cell: 'hela-fixture', tool: 'summarize', args: { text: '{{prev}}' } },
    ] },
  });
  const body = payload(response);
  assert.equal(body.ok, true, 'the step still produced a result');
  assert.equal(body.status, 'degraded', 'lossiness must be visible in the shape');
  assert.equal(response.isError, undefined);
  assert.equal(body.results[0].status, 'degraded');
  assert.deepEqual(body.degraded[0].reasons, ['two rows dropped: no id field']);
  assert.equal(body.degraded[0].step, 0);
});

test('truncated output is degraded even when the step reports ok', { timeout: 10000 }, async (t) => {
  const { client } = await connect(t);
  const response = await client.callTool({
    name: 'hela.pipe',
    arguments: { steps: [{ cell: 'hela-fixture', tool: 'truncate' }] },
  });
  const body = payload(response);
  assert.equal(body.status, 'degraded');
  assert.deepEqual(body.degraded[0].reasons, ['truncated']);
});

test('onError=continue never pipes a failure payload onward as data', { timeout: 10000 }, async (t) => {
  const { client } = await connect(t);
  const response = await client.callTool({
    name: 'hela.pipe',
    arguments: {
      onError: 'continue',
      steps: [
        { cell: 'hela-fixture', tool: 'fail' },
        { cell: 'hela-fixture', tool: 'summarize', args: { text: '{{prev}}' } },
      ],
    },
  });

  const body = payload(response);
  assert.equal(body.ok, false, 'a failed step keeps ok false even when continuing');
  assert.equal(body.failedStep, 0);
  assert.equal(body.steps, 2, 'continue runs the remaining steps');
  assert.equal(body.results[1].ok, true);
  const inner = JSON.parse(body.results[1].result.content[0].text);
  assert.equal(inner.got, null, `error text leaked into the next step: ${JSON.stringify(inner)}`);
});

test('a successful chain pipes the parsed payload and reports ok', { timeout: 10000 }, async (t) => {
  const { client } = await connect(t);
  const response = await client.callTool({
    name: 'hela.pipe',
    arguments: { steps: [
      { cell: 'hela-fixture', tool: 'echo' },
      { cell: 'hela-fixture', tool: 'summarize', args: { text: '{{prev}}' } },
    ] },
  });

  const body = payload(response);
  assert.equal(body.ok, true);
  assert.equal(body.steps, 2);
  assert.equal(response.isError, undefined);
  assert.ok(body.results.every((step) => step.ok === true));
  const summarized = JSON.parse(body.results[1].result.content[0].text);
  const echoPayload = JSON.parse(body.results[0].result.content[0].text);
  assert.deepEqual(JSON.parse(summarized.got), echoPayload, 'the next step receives the previous payload, not the envelope');
});

// Issue hela-mcp-ecosystem#11. The fixture answers any name it is sent, much as a cell that returns
// "Unknown tool" as plain text does, so only the runtime's own gate can tell these calls apart.
test('a pipe step naming a tool the cell does not expose fails without calling the cell', { timeout: 10000 }, async (t) => {
  const { box, client } = await connect(t);
  const response = await client.callTool({
    name: 'hela.pipe',
    arguments: { steps: [{ cell: 'hela-fixture', tool: 'get_current_time' }, { cell: 'hela-fixture', tool: 'echo' }] },
  });
  const body = payload(response);
  assert.equal(response.isError, true);
  assert.equal(body.ok, false);
  assert.equal(body.status, 'failed');
  assert.equal(body.failedStep, 0);
  assert.equal(body.steps, 1, 'onError=stop ends the pipe at the unknown tool');
  assert.match(body.results[0].error, /Unknown tool: get_current_time is not exposed by hela-fixture/);
  assert.match(body.error, /Unknown tool: get_current_time is not exposed by hela-fixture/, 'the top-level error names the failed step');
  assert.ok(!events(box).some((event) => event.event === 'get_current_time' || event.event === 'echo'), 'the cell must not be called');
});

test('with onError=continue an unknown tool passes nothing on, and a malformed name is a failed step', { timeout: 10000 }, async (t) => {
  const { client } = await connect(t);
  const body = payload(await client.callTool({
    name: 'hela.pipe',
    arguments: { onError: 'continue', steps: [
      { cell: 'hela-fixture', tool: 'echo' },
      { cell: 'hela-fixture', tool: 'nope' },
      { cell: 'hela-fixture', tool: 'summarize', args: { text: '{{prev}}' } },
      { cell: 'hela-fixture', tool: { toString: 'x' } },
      { cell: 'hela-fixture', tool: '' },
    ] },
  }));
  assert.equal(body.ok, false);
  assert.equal(body.steps, 5);
  assert.equal(body.failedStep, 1);
  assert.match(body.error, /Unknown tool: nope is not exposed/);
  assert.deepEqual(JSON.parse(body.results[2].result.content[0].text), { success: true, got: null, prev: null }, 'the echo output must not skip past the failed step');
  assert.equal(body.results[3].ok, false);
  assert.match(body.results[3].error, /Pipe step 3 has no tool name/);
  assert.match(body.results[4].error, /Pipe step 4 has no tool name/);
});

test('namespaced: the advertised name called directly matches an explicit-cell pipe', { timeout: 10000 }, async (t) => {
  const { client } = await connect(t, { namespaced: true });
  const listed = (await client.listTools()).tools.map((tool) => tool.name);
  assert.ok(listed.includes('hela_fixture_summarize'));
  assert.ok(!listed.includes('summarize'), 'the cell-local name is not advertised');
  const direct = await client.callTool({ name: 'hela_fixture_summarize', arguments: { text: 'variants' } });
  assert.notEqual(direct.isError, true);
  const piped = payload(await client.callTool({
    name: 'hela.pipe', arguments: { steps: [{ cell: 'hela-fixture', tool: 'summarize', args: { text: 'variants' } }] },
  }));
  assert.equal(piped.ok, true);
  assert.deepEqual(piped.results[0].result.content, direct.content, 'inner output is the same either way');
  assert.deepEqual(JSON.parse(direct.content[0].text), { success: true, got: 'variants', prev: null });
});

test('namespaced: a cell-local name is refused, names the advertised one, and is not dispatched', { timeout: 10000 }, async (t) => {
  const { box, client } = await connect(t, { namespaced: true });
  await assert.rejects(
    client.callTool({ name: 'summarize', arguments: { text: 'x' } }),
    (error) => error.code === -32601 && /Unknown tool: summarize\. This endpoint advertises it as hela_fixture_summarize/.test(error.message),
  );
  await assert.rejects(client.callTool({ name: 'no_such_tool', arguments: {} }), (error) => error.code === -32601 && !/advertises/.test(error.message));
  await assert.rejects(client.callTool({ name: 'echo_suffix', arguments: {} }), (error) => error.code === -32601 && !/advertises/.test(error.message));
  await assert.rejects(client.callTool({ name: 'run', arguments: {} }), (error) => error.code === -32601 && !/advertises/.test(error.message), 'agent_run ends in _run but is not the tool run');
  assert.ok(!events(box).some((event) => event.event === 'summarize'), 'a hint never dispatches');
});

test('flat names: an unknown name gets no hint', { timeout: 10000 }, async (t) => {
  const { client } = await connect(t);
  await assert.rejects(client.callTool({ name: 'hela_fixture_echo', arguments: {} }), (error) => error.code === -32601 && !/advertises/.test(error.message));
});

test('a tool on a later tools/list page is loaded and callable', { timeout: 10000 }, async (t) => {
  const { client } = await connect(t, { entry: 'paged.mjs' });
  const body = payload(await client.callTool({ name: 'hela.pipe', arguments: { steps: [{ cell: 'hela-fixture', tool: 'late_tool' }] } }));
  assert.equal(body.ok, true, 'the second page was read');
  assert.deepEqual(JSON.parse(body.results[0].result.content[0].text).name, 'late_tool');
});

test('a cell that pages without end does not start, and its pipe step fails without ending the pipe', { timeout: 10000 }, async (t) => {
  const { client } = await connect(t, { entry: 'paged-loop.mjs' });
  const response = await client.callTool({ name: 'hela.pipe', arguments: { onError: 'continue', steps: [
    { cell: 'hela-fixture', tool: 'echo' },
    { cell: 'hela-elsewhere', tool: 'echo' },
    null,
  ] } });
  const body = payload(response);
  assert.equal(response.isError, true);
  assert.equal(body.steps, 3, 'onError=continue reaches every step');
  assert.match(body.results[0].error, /Pipe step 0: cell hela-fixture not ready/);
  assert.match(body.results[1].error, /Pipe step 1: cell hela-elsewhere is not in the selected profile/);
  assert.match(body.results[2].error, /Pipe step 2: cell missing is not in the selected profile/);
  assert.equal(body.failedStep, 0);
});

test('a status-only failed payload stops the pipe before its consumer', { timeout: 10000 }, async (t) => {
  const { box, client } = await connect(t);
  const response = await client.callTool({ name: 'hela.pipe', arguments: { onError: 'stop', steps: [
    { cell: 'hela-fixture', tool: 'status_failed' },
    { cell: 'hela-fixture', tool: 'summarize', args: { text: '{{prev}}' } },
  ] } });
  const body = payload(response);
  assert.equal(response.isError, true);
  assert.equal(body.status, 'failed');
  assert.equal(body.failedStep, 0);
  assert.equal(body.error, 'payload collapsed');
  assert.equal(body.results[0].status, 'failed');
  assert.ok(!events(box).some((event) => event.event === 'summarize'));
});

test('a step that throws carries status failed like every other failed step', { timeout: 10000 }, async (t) => {
  const { client } = await connect(t);
  const body = payload(await client.callTool({ name: 'hela.pipe', arguments: { steps: [{ cell: 'hela-fixture', tool: 'crash' }] } }));
  assert.equal(body.results[0].ok, false);
  assert.equal(body.results[0].status, 'failed');
});

test('hela.pipe declares onError inside inputSchema.properties', { timeout: 10000 }, async (t) => {
  const { client } = await connect(t);
  const { inputSchema } = (await client.listTools()).tools.find((tool) => tool.name === 'hela.pipe');
  assert.deepEqual(inputSchema.properties.onError.enum, ['stop', 'continue']);
  assert.equal(inputSchema.properties.onError.default, 'stop');
  assert.equal(inputSchema.onError, undefined);
  assert.deepEqual(inputSchema.required, ['steps']);
});

for (const namespaced of [false, true]) {
  test(`tools/list keeps validated annotations, cold and live (namespaced=${namespaced})`, { timeout: 10000 }, async (t) => {
    const { box, client } = await connect(t, { namespaced, entry: 'hints.mjs' });
    const name = (tool) => (namespaced ? `hela_fixture_${tool}` : tool);
    const hints = async (tool) => (await client.listTools()).tools.find((entry) => entry.name === name(tool)).annotations;
    assert.ok(!events(box).some((event) => event.event === 'spawn'), 'the first listing must come from the cached catalog');
    assert.deepEqual(await hints('verify_dataset_integrity'), VERIFIER_HINTS);
    assert.equal(await hints('echo'), undefined);
    await client.callTool({ name: name('echo'), arguments: {} });
    assert.ok(events(box).some((event) => event.event === 'spawn'));
    assert.deepEqual(await hints('verify_dataset_integrity'), VERIFIER_HINTS);
    assert.equal(await hints('malformed_hints'), undefined, 'unreadable hints are dropped, not forwarded');
  });
}
