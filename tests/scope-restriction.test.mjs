// Restricted tokens: read-only enforcement, the callback cell, and the console's confirmation gate.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { HelaRuntime } from '../dist/daemon.js';
import { AdminApi } from '../dist/admin-api.js';
import { ControlStore } from '../dist/control-store.js';
import { buildDigest } from '../dist/manifest.js';
import { runWithAuth } from '../dist/scope.js';
import { isReadOnlyTool } from '../dist/tool-safety.js';

const fixture = new URL('./fixtures/mcp-cell.mjs', import.meta.url);
const TOOLS = {
  'hela-membrane': ['read_file', 'write_file', 'echo', 'verify_dataset_integrity'],
  'hela-mitosis': ['workflow_orchestrator', 'agent_run', 'list_skills'],
  'hela-nucleus': ['execute_command'],
  'hela-genome': ['memory_edit'],
};

async function boot(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hela-scope-'));
  mkdirSync(path.join(root, 'config'));
  const specs = Object.keys(TOOLS).map((id) => {
    mkdirSync(path.join(root, 'cells', id), { recursive: true });
    copyFileSync(fixture, path.join(root, 'cells', id, 'main.mjs'));
    return { id, alias: id, source: 'isolated-fixture', dir: `cells/${id}`, entry: 'main.mjs' };
  });
  writeFileSync(path.join(root, 'config', 'inventory.json'), JSON.stringify({ inventory: Object.fromEntries(specs.map((s) => [s.id, s])) }));
  writeFileSync(path.join(root, 'config', 'profiles.json'), JSON.stringify({ profiles: [{ id: 'dev-workspace', name: 'F', servers: Object.keys(TOOLS) }] }));
  const cells = Object.fromEntries(specs.map((spec) => [spec.id, {
    digest: buildDigest(root, spec),
    variants: [{ features: {}, tools: TOOLS[spec.id].map((name) => ({ name, inputSchema: { type: 'object' } })) }],
  }]));
  writeFileSync(path.join(root, 'config', 'tool-catalog.json'), JSON.stringify({ format: 1, cells }));
  const rt = new HelaRuntime({ root, specs, manifestPath: path.join(root, 'manifest.json'), profile: 'dev-workspace', namespaced: false, bootTimeoutMs: 5000, shutdownGraceMs: 80 });
  await rt.boot();
  t.after(async () => { await rt.shutdown(); rmSync(root, { recursive: true, force: true }); });
  return { rt, root };
}

const scope = (extra) => ({ allowedCells: null, allowedRuntimeTools: null, ...extra });

test('unlisted and unannotated tools count as mutating', () => {
  assert.equal(isReadOnlyTool('hela-membrane', 'read_file'), true);
  assert.equal(isReadOnlyTool('hela-membrane', 'write_file'), false);
  assert.equal(isReadOnlyTool('hela-ribosome', 'session_spawn'), false);
  assert.equal(isReadOnlyTool('hela-membrane', 'read_file', { destructiveHint: true }), false);
  assert.equal(isReadOnlyTool('hela-membrane', 'anything', { readOnlyHint: true }), true);
});

test('a read-only token cannot write, directly or through a pipe', async (t) => {
  const { rt } = await boot(t);
  const readOnly = scope({ allowedCells: ['hela-membrane'], allowedRuntimeTools: ['hela.pipe'], readOnly: true });
  assert.equal(rt.scopeAllowsExposedTool(readOnly, 'read_file'), true);
  assert.equal(rt.scopeAllowsExposedTool(readOnly, 'write_file'), false);
  const piped = await runWithAuth({ tokenId: 't', scope: readOnly }, () =>
    rt.callToolRuntime('hela.pipe', { steps: [{ cell: 'hela-membrane', tool: 'echo', args: {} }] }));
  assert.equal(piped.isError, true);
  assert.match(piped.content[0].text, /outside this token's scope/);
});

test('the dataset verifier is read-only: a scoped token can run it directly and in a pipe', async (t) => {
  const { rt } = await boot(t);
  assert.equal(isReadOnlyTool('hela-membrane', 'verify_dataset_integrity'), true, 'listed for builds without annotations');
  assert.equal(isReadOnlyTool('hela-nucleus', 'verify_dataset_integrity'), false, 'only as a membrane tool');
  assert.equal(isReadOnlyTool('hela-membrane', 'verify_dataset_integrity', { readOnlyHint: true, destructiveHint: true }), false);
  const readOnly = scope({ allowedCells: ['hela-membrane', 'hela-nucleus', 'hela-genome'], allowedRuntimeTools: ['hela.pipe'], readOnly: true });
  assert.equal(rt.scopeAllowsExposedTool(readOnly, 'verify_dataset_integrity'), true);
  assert.equal(rt.scopeAllowsExposedTool(readOnly, 'execute_command'), false);
  assert.equal(rt.scopeAllowsExposedTool(readOnly, 'memory_edit'), false);
  const pipe = (...steps) => runWithAuth({ tokenId: 't', scope: readOnly }, () => rt.callToolRuntime('hela.pipe', { steps }));
  const verify = { cell: 'hela-membrane', tool: 'verify_dataset_integrity', args: {} };
  assert.notEqual((await pipe(verify)).isError, true);
  const mixed = await pipe(verify, { cell: 'hela-nucleus', tool: 'echo', args: {} });
  assert.equal(mixed.isError, true);
  assert.match(mixed.content[0].text, /outside this token's scope/);
});

test('restricted tokens cannot drive the cell that calls back into the runtime', async (t) => {
  const { rt } = await boot(t);
  const limited = scope({ allowedCells: ['hela-mitosis'], allowedRuntimeTools: ['hela.pipe'] });
  assert.equal(rt.scopeAllowsExposedTool(limited, 'list_skills'), true);
  assert.equal(rt.scopeAllowsExposedTool(limited, 'workflow_orchestrator'), false);
  assert.equal(rt.scopeAllowsExposedTool(limited, 'agent_run'), false);
  assert.equal(rt.scopeAllowsExposedTool(scope(), 'workflow_orchestrator'), true);
  const piped = await runWithAuth({ tokenId: 't', scope: limited }, () =>
    rt.callToolRuntime('hela.pipe', { steps: [{ cell: 'hela-mitosis', tool: 'agent_run', args: {} }] }));
  assert.match(piped.content[0].text, /outside this token's scope/);
});

test('the admin API confirms everything that is not read-only', async (t) => {
  const { rt, root } = await boot(t);
  const stateDir = path.join(root, 'state');
  const api = new AdminApi({ runtime: rt, store: new ControlStore(stateDir), port: 0, adminToken: 'x', transport: 'http', httpHost: '127.0.0.1', httpPort: 1, authEnabled: true, limits: { maxBodyBytes: 4096, ratePerMinute: 9, maxConcurrent: 2 }, stateDir });
  await api.start();
  t.after(() => api.close());
  const invoke = async (tool, args = {}) => (await fetch(`http://127.0.0.1:${api.boundPort}/admin/v1/invoke`, {
    method: 'POST', headers: { 'x-admin-token': 'x', 'content-type': 'application/json' }, body: JSON.stringify({ tool, args }),
  })).status;
  assert.equal(await invoke('write_file'), 409);
  assert.equal(await invoke('workflow_orchestrator'), 409);
  assert.notEqual(await invoke('list_skills'), 409);
  const verify = { cell: 'hela-membrane', tool: 'verify_dataset_integrity', args: {} };
  assert.equal(await invoke('verify_dataset_integrity'), 200);
  assert.equal(await invoke('hela.pipe', { steps: [verify] }), 200);
  assert.equal(await invoke('hela.pipe', { steps: [verify, { cell: 'hela-membrane', tool: 'write_file', args: {} }] }), 409);
  assert.equal(await invoke('no_such_tool'), 404);
});

test('audit and logs without a limit return more than one entry', async (t) => {
  const { rt, root } = await boot(t);
  const stateDir = path.join(root, 'state');
  const store = new ControlStore(stateDir);
  for (const action of ['a', 'b', 'c']) store.recordAudit({ ts: new Date().toISOString(), kind: 'admin', ok: true, action });
  const api = new AdminApi({ runtime: rt, store, port: 0, adminToken: 'x', transport: 'http', httpHost: '127.0.0.1', httpPort: 1, authEnabled: true, limits: { maxBodyBytes: 4096, ratePerMinute: 9, maxConcurrent: 2 }, stateDir });
  await api.start();
  t.after(() => api.close());
  const response = await fetch(`http://127.0.0.1:${api.boundPort}/admin/v1/audit`, { headers: { 'x-admin-token': 'x' } });
  assert.equal((await response.json()).events.length, 3);
});

test('closing the admin API does not wait for open event streams', { timeout: 5000 }, async (t) => {
  const { rt, root } = await boot(t);
  const stateDir = path.join(root, 'state');
  const api = new AdminApi({ runtime: rt, store: new ControlStore(stateDir), port: 0, adminToken: 'x', transport: 'http', httpHost: '127.0.0.1', httpPort: 1, authEnabled: true, limits: { maxBodyBytes: 4096, ratePerMinute: 9, maxConcurrent: 2 }, stateDir });
  await api.start();
  const stream = await fetch(`http://127.0.0.1:${api.boundPort}/admin/v1/events`, { headers: { 'x-admin-token': 'x' } });
  await api.close();
  await assert.rejects(stream.text());
});
