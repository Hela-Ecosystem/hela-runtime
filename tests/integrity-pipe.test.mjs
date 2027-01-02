// The dataset gate end to end: real nucleus and membrane builds from sibling checkouts, when they are present.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HelaRuntime } from '../dist/daemon.js';
import { buildDigest } from '../dist/manifest.js';
import { runWithAuth } from '../dist/scope.js';

const workspace = fileURLToPath(new URL('../../', import.meta.url));
const SIBLINGS = {
  'hela-nucleus': { checkout: 'terminal-mcp', entry: 'build/index.js', marker: 'build/command-result.js' },
  'hela-membrane': { checkout: 'filesystem-mcp', entry: 'dist/index.js', marker: 'dist/dataset-integrity.js' },
};
const skip = Object.values(SIBLINGS).every(({ checkout, marker }) => existsSync(path.join(workspace, checkout, marker)))
  ? false : 'sibling cell builds are not available';
const HINTS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const SCRIPTS = {
  'transform.mjs': `import { readFileSync, renameSync, writeFileSync } from 'node:fs';
const mode = process.argv[2];
if (mode === 'crash') { console.error('transform failed'); process.exit(42); }
const rows = readFileSync('source.jsonl', 'utf8').trim().split('\\n').map((line) => JSON.parse(line));
const out = rows.map((row) => (mode === 'strip' ? { ...row, sequence: '' } : { sequence: row.sequence, id: row.id }));
writeFileSync('target.tmp.jsonl', out.map((row) => JSON.stringify(row)).join('\\n') + '\\n');
renameSync('target.tmp.jsonl', 'target.jsonl');
if (mode === 'chatty') console.log('x'.repeat(5000));
`,
  'consume.mjs': `import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const saved = JSON.parse(readFileSync('verification.json', 'utf8'));
const report = saved.data ?? saved;
const actual = createHash('sha256').update(readFileSync('target.jsonl')).digest('hex');
if (report.status !== 'ok' || report.target.sha256 !== actual) process.exit(9);
writeFileSync('consumed', actual);
`,
};

async function boot(t, { cells = Object.keys(SIBLINGS), envelope = false } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hela-integrity-'));
  const run = path.join(root, 'run');
  for (const directory of ['config', 'cells', 'run']) mkdirSync(path.join(root, directory));
  const specs = cells.map((id) => {
    symlinkSync(path.join(workspace, SIBLINGS[id].checkout), path.join(root, 'cells', id));
    return { id, alias: id, source: 'sibling-checkout', dir: `cells/${id}`, entry: SIBLINGS[id].entry };
  });
  writeFileSync(path.join(root, 'config', 'inventory.json'), JSON.stringify({ inventory: Object.fromEntries(specs.map((spec) => [spec.id, spec])) }));
  writeFileSync(path.join(root, 'config', 'profiles.json'), JSON.stringify({ profiles: [{ id: 'dev-workspace', name: 'F', servers: cells }] }));
  const advertised = { 'hela-nucleus': [{ name: 'execute_command', inputSchema: { type: 'object' } }], 'hela-membrane': [{ name: 'verify_dataset_integrity', inputSchema: { type: 'object' }, annotations: HINTS }] };
  writeFileSync(path.join(root, 'config', 'tool-catalog.json'), JSON.stringify({ format: 1, cells: Object.fromEntries(specs.map((spec) => [
    spec.id, { digest: buildDigest(root, spec), variants: [{ features: {}, tools: advertised[spec.id] }] },
  ])) }));
  for (const [name, source] of Object.entries(SCRIPTS)) writeFileSync(path.join(run, name), source);
  const source = Array.from({ length: 50 }, (_, index) => JSON.stringify({ id: `p${index}`, sequence: 'MKVLA'.repeat(8) })).join('\n') + '\n';
  writeFileSync(path.join(run, 'source.jsonl'), source);
  writeFileSync(path.join(run, 'target.jsonl'), `${source}`);

  const overrides = { HELA_ENVELOPE: envelope ? 'true' : undefined, MAX_OUTPUT_SIZE: '2000', RTK_AUTO_INSTALL: 'false' };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  const apply = (values) => { for (const [key, value] of Object.entries(values)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
  apply(overrides);
  const runtime = new HelaRuntime({ root, specs, manifestPath: path.join(root, 'manifest.json'), profile: 'dev-workspace', namespaced: false, bootTimeoutMs: 15000, toolTimeoutMs: 20000, shutdownGraceMs: 500 });
  await runtime.boot();
  t.after(async () => { await runtime.shutdown(); apply(previous); rmSync(root, { recursive: true, force: true }); });

  const command = (script) => ({ cell: 'hela-nucleus', tool: 'execute_command', args: { command: `'${process.execPath}' ${script}`, workingDirectory: run, useRtk: false } });
  const verify = { cell: 'hela-membrane', tool: 'verify_dataset_integrity', args: {
    sourcePath: path.join(run, 'source.jsonl'), targetPath: path.join(run, 'target.jsonl'), requiredFields: ['sequence'], minPayloadRatio: 1, allowRowDelta: false,
  } };
  const save = { cell: 'hela-membrane', tool: 'write_file', args: { path: path.join(run, 'verification.json'), content: '{{prev}}' } };
  const pipe = async (mode, extra = {}) => {
    const response = await runtime.callToolRuntime('hela.pipe', { onError: 'stop', steps: [command(`transform.mjs ${mode}`), verify, save, command('consume.mjs')], ...extra });
    return { response, body: JSON.parse(response.content[0].text) };
  };
  return { runtime, verify, pipe, consumed: () => existsSync(path.join(run, 'consumed')), run };
}
const reportOf = (step, envelope) => { const body = step.result.structuredContent; return envelope ? body.data : body; };

for (const envelope of [false, true]) {
  const mode = `envelope ${envelope ? 'on' : 'off'}`;

  test(`a failed transform stops the pipe although an old valid target exists (${mode})`, { skip, timeout: 60000 }, async (t) => {
    const { pipe, consumed } = await boot(t, { envelope });
    const { response, body } = await pipe('crash');
    assert.equal(response.isError, true);
    assert.equal(body.status, 'failed');
    assert.equal(body.failedStep, 0);
    assert.equal(body.steps, 1, 'the verifier must not run against the old target');
    assert.match(body.error, /exited with code 42/);
    assert.equal(consumed(), false);
  });

  test(`stripped sequences fail the gate and the consumer never runs (${mode})`, { skip, timeout: 60000 }, async (t) => {
    const { pipe, consumed, run } = await boot(t, { envelope });
    const { response, body } = await pipe('strip');
    assert.equal(response.isError, true);
    assert.equal(body.failedStep, 1);
    assert.equal(body.steps, 2);
    const report = reportOf(body.results[1], envelope);
    assert.equal(report.comparison.rowDelta, 0);
    assert.equal(report.target.fields.sequence.emptyCount, 50);
    assert.equal(consumed(), false);
    assert.equal(existsSync(path.join(run, 'verification.json')), false);
  });

  test(`a preserved payload reaches the consumer, which rechecks the verified hash (${mode})`, { skip, timeout: 60000 }, async (t) => {
    const { pipe, run } = await boot(t, { envelope });
    const { response, body } = await pipe('keep');
    assert.equal(response.isError, undefined, body.error);
    assert.equal(body.status, 'ok');
    assert.deepEqual(body.results.map((step) => step.status), ['ok', 'ok', 'ok', 'ok']);
    assert.equal(readFileSync(path.join(run, 'consumed'), 'utf8'), reportOf(body.results[1], envelope).target.sha256);
  });
}

test('truncated transform output is degraded, and the disk-backed gate still decides', { skip, timeout: 60000 }, async (t) => {
  const { pipe, consumed } = await boot(t);
  const { body } = await pipe('chatty');
  assert.equal(body.ok, true);
  assert.equal(body.status, 'degraded');
  assert.deepEqual(body.results.map((step) => step.status), ['degraded', 'ok', 'ok', 'ok']);
  assert.equal(body.results[0].result.structuredContent.originalBytes, 5001);
  assert.equal(consumed(), true);
});

test('onError=continue is not a gate: later steps run, without the failed output', { skip, timeout: 60000 }, async (t) => {
  const { pipe, run } = await boot(t);
  const { response, body } = await pipe('strip', { onError: 'continue' });
  assert.equal(response.isError, true);
  assert.equal(body.steps, 4);
  assert.equal(body.failedStep, 1);
  assert.equal(existsSync(path.join(run, 'verification.json')), false, 'the failed report is not passed on as content');
});

test('the gate is discoverable cold, runs under a read-only token, and is absent without membrane', { skip, timeout: 60000 }, async (t) => {
  const { runtime, verify } = await boot(t);
  const scope = { allowedCells: ['hela-membrane'], allowedRuntimeTools: ['hela.pipe'], readOnly: true };
  assert.equal(runtime.scopeAllowsExposedTool(scope, 'verify_dataset_integrity'), true);
  const allowed = await runWithAuth({ tokenId: 't', scope }, () => runtime.callToolRuntime('hela.pipe', { steps: [verify] }));
  assert.equal(JSON.parse(allowed.content[0].text).status, 'ok');

  const without = await boot(t, { cells: ['hela-nucleus'] });
  assert.equal(without.runtime.cellForExposedTool('verify_dataset_integrity'), '__runtime__', 'no cell routes it');
  const refused = JSON.parse((await without.runtime.callToolRuntime('hela.pipe', { steps: [verify] })).content[0].text);
  assert.match(refused.error, /not in the selected profile/);
});
