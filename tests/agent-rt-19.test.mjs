// RT-19: memory_edit deletes only what the task asks to delete. "Remember that …" never deletes, and every entity a
// deletion touches must be named in the task. Run-loop cases use a bare and a namespaced catalog.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { NativeNeedleAgent, memoryEditPermitted } from '../dist/agent.js';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hela-agent-rt19-'));
const assetRoot = path.join(scratch, 'install');
try {
  mkdirSync(path.join(assetRoot, 'chaining-mcp', 'assets', 'needle'), { recursive: true });
  for (const name of ['needle3', 'needle3.cact']) writeFileSync(path.join(assetRoot, 'chaining-mcp', 'assets', 'needle', name), '');
  writeFileSync(path.join(assetRoot, 'chaining-mcp', 'assets', 'needle', 'hela-system.txt'), 'HeLa cells.\n');
} catch (error) {
  rmSync(scratch, { recursive: true, force: true });
  throw error;
}
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const context = { workspaceRoot: path.join(scratch, 'ws'), cwd: path.join(scratch, 'cwd') };
const array = { type: 'array' };
const MEMORY_SCHEMA = {
  action: { type: 'string', enum: ['create_entities', 'create_relations', 'add_observations', 'delete_entities', 'delete_observations', 'delete_relations'] },
  entities: array, relations: array, observations: array, entityNames: array, deletions: array,
};
const catalogFor = (flavour, required = ['action'], extra = {}) => [{
  name: flavour === 'bare' ? 'memory_edit' : 'hela_genome_memory_edit', cell: 'hela-genome', realName: 'memory_edit',
  description: 'Store or delete knowledge-graph entities, relations and observations.',
  inputSchema: { type: 'object', properties: { ...MEMORY_SCHEMA, ...extra }, required },
}];

async function run(tools, task, args, { fail = false } = {}) {
  const calls = [];
  const agent = new NativeNeedleAgent({
    agentCatalog: () => tools, agentContext: () => context,
    executeAgentTool: async (tool, repaired, permits) => {
      if (!permits(tool, repaired)) throw new Error('vetoed at dispatch');
      calls.push({ tool: tool.realName, args: structuredClone(repaired) });
      if (fail) throw new Error('cell crashed');
      return { content: [{ type: 'text', text: 'done' }] };
    },
  }, { root: assetRoot, profile: null });
  agent.choose = async () => tools[0].name;
  agent.arguments = async () => ({ args: structuredClone(args) });
  const result = await agent.run({ task, maxIterations: 3, maxToolCalls: 3 });
  return { result, calls };
}

for (const flavour of ['bare', 'namespaced']) {
  test(`RT-19 (${flavour}): "Remember that …" stores a note and never deletes`, async () => {
    const { result, calls } = await run(catalogFor(flavour), 'Remember that /tmp/src.md is the canonical source',
      { action: 'delete_entities', entityNames: ['project:x'] });
    assert.ok(calls.length >= 1, 'the note is stored');
    const step = result.history.find((entry) => entry.ok);
    assert.ok(step.repairs.some((note) => /memory deletion not requested; rewritten as a note/.test(note)), 'the rewrite is in the history');
    assert.ok(step.repairs.some((note) => /synthesized memory observation/.test(note)), 'so is the synthesized note');
    for (const call of calls) {
      assert.equal(call.args.action, 'add_observations');
      assert.equal(call.args.entityNames, undefined);
      assert.match(JSON.stringify(call.args.observations), /canonical source/);
    }
  });

  test(`RT-19 (${flavour}): a failed dispatch keeps its repairs in the history`, async () => {
    const { result } = await run(catalogFor(flavour), 'Remember that the build is green', { action: 'delete_entities', entityNames: ['project:x'] }, { fail: true });
    const step = result.history.find((entry) => entry.error === 'cell crashed');
    assert.ok(step.repairs.some((note) => /memory deletion not requested/.test(note)));
    assert.ok(step.repairs.some((note) => /synthesized memory observation/.test(note)));
  });

  test(`RT-19 (${flavour}): validation and permission refusals keep their repairs in the history`, async () => {
    const rejected = await run(catalogFor(flavour, ['action', 'entities']), 'Remember that the build is green', { action: 'delete_entities', entityNames: ['project:x'] });
    assert.deepEqual(rejected.calls, []);
    const invalid = rejected.result.history.find((entry) => !entry.ok);
    assert.match(invalid.error, /entities/);
    assert.ok(invalid.repairs.some((note) => /memory deletion not requested/.test(note)), 'validation failure');
    // weight arrives as a string and is coerced, so the refused call carries a repair.
    const refused = await run(catalogFor(flavour, ['action'], { weight: { type: 'number' } }), 'Delete the entity project:old-notes',
      { action: 'delete_entities', entityNames: ['project:other'], weight: '5' });
    assert.deepEqual(refused.calls, []);
    const denial = refused.result.history.find((entry) => entry.error === 'not permitted for this task');
    assert.ok(denial.repairs.some((note) => /^weight: coerced/.test(note)), 'permission refusal');
  });

  test(`RT-19 (${flavour}): a file task never turns a stray deletion into a memory note`, async () => {
    for (const task of ['Create the file /tmp/out.md with a summary', 'Create /tmp/notes.md describing what we keep in memory',
      'Write a guide to storing notes in memory to /tmp/guide.md', 'Write a guide to storing notes in memory',
      'Save the summary in memory and in a file', 'Write a file explaining how operators archive logs and remember the last result']) {
      const { calls } = await run(catalogFor(flavour), task, { action: 'delete_entities', entityNames: ['project:x'] });
      assert.deepEqual(calls, [], task);
    }
  });

  test(`RT-19 (${flavour}): a non-string action is refused, never coerced or rewritten`, async () => {
    const { calls, result } = await run(catalogFor(flavour), 'Remember that project:x is archived', { action: ['delete_entities'], entityNames: ['project:x'] });
    assert.deepEqual(calls, []);
    assert.ok(!result.history.some((entry) => entry.repairs?.some((note) => /^action:/.test(note))), 'no action repair is reported');
  });

  test(`RT-19 (${flavour}): a named deletion runs; an unnamed target never does`, async () => {
    const named = await run(catalogFor(flavour), 'Delete the entity project:old-notes from memory',
      { action: 'delete_entities', entityNames: ['project:old-notes'] });
    assert.deepEqual(named.calls.map((call) => call.args.entityNames), [['project:old-notes']]);
    for (const entityNames of [['project:other'], ['project:old-notes', 'project:other']]) {
      const { calls } = await run(catalogFor(flavour), 'Delete the entity project:old-notes from memory', { action: 'delete_entities', entityNames });
      assert.deepEqual(calls, [], JSON.stringify(entityNames));
    }
  });
}

test('RT-19: deletions need a delete request outside bans and quotes', () => {
  const del = (names) => ({ action: 'delete_entities', entityNames: names });
  assert.equal(memoryEditPermitted(del(['project:foo']), 'Remember that we never delete project:foo'), false);
  assert.equal(memoryEditPermitted(del(['project:foo']), 'Note: "delete project:foo" is a bad idea'), false);
  assert.equal(memoryEditPermitted(del(['project:foo']), 'Forget project:foo'), true);
  assert.equal(memoryEditPermitted(del(['project:foo']), 'Remove project:foo.'), true);
  assert.equal(memoryEditPermitted(del(['project:foo']), 'Please delete project:foo'), true);
  assert.equal(memoryEditPermitted(del(['project:foo']), 'Store the note in memory, then delete project:foo'), true);
  assert.equal(memoryEditPermitted(del(['project:foo']), 'Remember that operators sometimes delete project:foo'), false, 'a description is not an order');
  assert.equal(memoryEditPermitted(del(['project:foo']), 'Save a note in memory: we delete project:foo weekly'), false);
  assert.equal(memoryEditPermitted({ action: 'add_observations', observations: [] }, 'Remember this'), true, 'writes are not RT-19 scope');
});

test('RT-19: every target is named, whole, and present', () => {
  const task = 'Delete the entity "project:old notes" and its relation from project:hela';
  assert.equal(memoryEditPermitted({ action: 'delete_entities', entityNames: ['project:old notes'] }, task), true, 'a quoted name is still named');
  assert.equal(memoryEditPermitted({ action: 'delete_entities', entityNames: ['project:hela-dev'] }, task), false);
  assert.equal(memoryEditPermitted({ action: 'delete_entities', entityNames: ['project:hel'] }, task), false, 'a prefix is not the name');
  assert.equal(memoryEditPermitted({ action: 'delete_entities', entityNames: ['project:hela'] }, 'Delete project:hela-dev'), false);
  for (const entityNames of [undefined, [], [''], [42], 'project:hela']) {
    assert.equal(memoryEditPermitted({ action: 'delete_entities', entityNames }, task), false, JSON.stringify(entityNames));
  }
  assert.equal(memoryEditPermitted({ action: 'delete_observations', deletions: [{ entityName: 'project:hela', observations: ['x'] }] }, task), true);
  assert.equal(memoryEditPermitted({ action: 'delete_observations', deletions: [{ entityName: 'project:other', observations: ['x'] }] }, task), false);
  assert.equal(memoryEditPermitted({ action: 'delete_observations', deletions: [null] }, task), false);
  assert.equal(memoryEditPermitted({ action: 'delete_relations', relations: [{ from: 'project:hela', to: 'project:old notes', relationType: 'owns' }] }, task), true);
  assert.equal(memoryEditPermitted({ action: 'delete_relations', relations: [{ from: 'project:hela', to: 'project:other', relationType: 'owns' }] }, task), false);
  assert.equal(memoryEditPermitted({ action: 'delete_entities', entityNames: ['a.b'] }, 'Delete axb'), false, 'regex characters are literal');
  assert.equal(memoryEditPermitted({ action: { toString: 'x' }, entityNames: ['project:hela'] }, task), false, 'a non-string action is refused, not thrown');
  assert.equal(memoryEditPermitted({ action: 'delete_entities', entityNames: ['projekt:m'] }, 'Delete projekt:müller'), false, 'a non-ASCII letter continues the name');
  assert.equal(memoryEditPermitted({ action: 'delete_entities', entityNames: ['caf'] }, 'Delete café'), false);
  assert.equal(memoryEditPermitted({ action: 'delete_entities', entityNames: ['projekt:müller'] }, 'Delete projekt:müller'), true);
  assert.equal(memoryEditPermitted({ action: 'delete_entities', entityNames: ["it's done"] }, 'Delete the entity “it’s done”'), true, 'a straight name matches a curly task');
  assert.equal(memoryEditPermitted({ action: 'delete_entities', entityNames: ['it’s done'] }, "Delete the entity it's done"), true, 'and the other way round');
  assert.equal(memoryEditPermitted({ action: 'delete_entities', entityNames: Array(500).fill('project:hela') }, task), true, 'duplicates are checked once');
});
