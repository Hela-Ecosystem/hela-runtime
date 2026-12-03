// RT-11, RT-12, RT-13, RT-16, RT-17: the agent must act on the target the task names, and must not run a command the
// model wrote for a task it did not understand. Every case runs against a bare and a namespaced catalog.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { NativeNeedleAgent, misdirectedTarget, repairArgs } from '../dist/agent.js';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hela-agent-rt11-17-'));
const assetRoot = path.join(scratch, 'install');
mkdirSync(path.join(assetRoot, 'chaining-mcp', 'assets', 'needle'), { recursive: true });
for (const name of ['needle3', 'needle3.cact']) writeFileSync(path.join(assetRoot, 'chaining-mcp', 'assets', 'needle', name), '');
writeFileSync(path.join(assetRoot, 'chaining-mcp', 'assets', 'needle', 'hela-system.txt'), 'HeLa cells.\n');
const docs = path.join(scratch, 'docs');
mkdirSync(docs);
writeFileSync(path.join(docs, 'NOTICE'), 'notice\n');
test.after(() => rmSync(scratch, { recursive: true, force: true }));

const context = { workspaceRoot: path.join(scratch, 'ws'), cwd: path.join(scratch, 'cwd') };
const text = { type: 'string' };
const FLAVOURS = ['bare', 'namespaced'];
const catalogOf = (flavour, specs) => specs.map(([realName, description, properties = {}, required = []]) => ({
  name: flavour === 'bare' ? realName : `hela_fixture_${realName}`, cell: 'hela-fixture', realName, description,
  inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}) },
}));
const toolOf = (realName, properties, required = []) => catalogOf('bare', [[realName, realName, properties, required]])[0];

// Needle picks `want` whenever it can and answers with the given arguments: the runtime, not the model, is under test.
async function run(tools, task, want, args = {}) {
  const calls = [];
  const agent = new NativeNeedleAgent({
    agentCatalog: () => tools, agentContext: () => context,
    executeAgentTool: async (tool, repaired) => { calls.push({ tool: tool.realName, args: repaired }); return { content: [{ type: 'text', text: 'done' }] }; },
  }, { root: assetRoot, profile: null });
  agent.choose = async (shortlist) => shortlist.find((tool) => tool.realName === want)?.name ?? tools.find((tool) => tool.realName === want)?.name;
  agent.arguments = async (tool) => ({ args: args[tool.realName] ?? {} });
  const result = await agent.run({ task, maxIterations: 4, maxToolCalls: 4 });
  const { plan } = await agent.plan({ task });
  return { result, calls, plan: plan.map((step) => step.tool) };
}

for (const flavour of FLAVOURS) {
  test(`RT-12 (${flavour}): a task the gate cannot read never runs the model's command`, async () => {
    const tools = catalogOf(flavour, [['execute_command', 'Run a shell command and show status.', { command: text }, ['command']]]);
    const model = { execute_command: { command: 'touch /tmp/never' } };
    for (const task of ['Jangan ubah file apa pun, tampilkan status', 'Tampilkan status repositori', 'Fix the build']) {
      assert.deepEqual((await run(tools, task, 'execute_command', model)).calls, [], task);
    }
    // Naming the program is not consent: the ban the gate cannot read still applies.
    const gitModel = { execute_command: { command: 'git checkout -- .' } };
    for (const task of ['Jangan ubah file apa pun, tampilkan status git', 'Use git to print the last three log entries',
      'Jangan jalankan command apa pun; terangkan arti subcommand run', 'Tampilkan dokumentasi subcommand run',
      'No ejecutes comandos; describe la opcion run', 'Jangan run command apa pun; tampilkan bantuan', 'Run is a verb. Terangkan artinya.',
      'Terjemahkan “run the linter”', 'Terjemahkan ("run the linter")']) {
      assert.deepEqual((await run(tools, task, 'execute_command', gitModel)).calls, [], task);
    }
  });

  test(`RT-12 (${flavour}): an explicit run request or a backticked command still runs`, async () => {
    const tools = catalogOf(flavour, [['execute_command', 'Run a shell command.', { command: text }, ['command']]]);
    const cases = [
      ['Run the linter for this repo', 'npx eslint .', 'npx eslint .'],
      ['Please run the formatter, then report', 'npx prettier -w .', 'npx prettier -w .'],
      ['Jalankan `git log --oneline -3`', 'touch /tmp/never', 'git log --oneline -3'],
    ];
    for (const [task, modelCommand, expected] of cases) {
      const { calls } = await run(tools, task, 'execute_command', { execute_command: { command: modelCommand } });
      assert.equal(calls[0]?.args.command, expected, task);
    }
  });

  test(`RT-11 (${flavour}): create_directory uses the path the task names`, async () => {
    const tools = catalogOf(flavour, [['create_directory', 'Create a directory.', { path: text }, ['path']]]);
    const { calls } = await run(tools, 'Create a directory at /tmp/hela-smoke', 'create_directory', { create_directory: { path: assetRoot } });
    assert.deepEqual(calls.map((call) => call.args.path), ['/tmp/hela-smoke']);
  });

  test(`RT-16 (${flavour}): a sentence-final path to an extensionless file is read, not listed`, async () => {
    const tools = catalogOf(flavour, [
      ['read_file', 'Read the contents of a file.', { path: text }, ['path']],
      ['list_directory', 'List the files in a directory.', { path: text }, ['path']],
    ]);
    const task = `Show me the contents of ${docs}/NOTICE. Do not modify any files.`;
    const { plan, calls } = await run(tools, task, 'read_file');
    assert.deepEqual(plan, ['read_file']);
    assert.equal(calls[0]?.args.path, `${docs}/NOTICE`);
  });
}

// Repair then guard, as the run loop does: the guard sees what would be dispatched.
const dispatched = (tool, modelArgs, task) => {
  const { args } = repairArgs(tool, modelArgs, task, [], context);
  return { args, refused: misdirectedTarget(tool, args, task, context) };
};

test('RT-11: each path argument is bound to the target the task names for that role', () => {
  const write = toolOf('write_file', { path: text, content: text }, ['path', 'content']);
  const remove = toolOf('delete_file', { path: text }, ['path']);
  const mkdir = toolOf('create_directory', { path: text }, ['path']);
  const copy = toolOf('copy_file', { source: text, destination: text }, ['source', 'destination']);
  const move = toolOf('move_file', { source: text, destination: text }, ['source', 'destination']);
  const cases = [
    // [tool, model args, task, expected dispatched args subset]
    [remove, { path: '/tmp/a.txt' }, 'Read /tmp/a.txt and delete /tmp/b.txt', { path: '/tmp/b.txt' }],
    [remove, { path: '/tmp/a.txt' }, 'Delete /tmp/b.txt after reading /tmp/a.txt', { path: '/tmp/b.txt' }],
    [remove, { path: 'unmentioned.txt' }, 'Delete /tmp/b.txt after reading /tmp/a.txt', { path: '/tmp/b.txt' }],
    [write, { path: '/tmp/src.md', content: 'summary text here' }, 'Summarise /tmp/src.md into /tmp/out.md without modifying the original', { path: '/tmp/out.md' }],
    [write, { path: '/tmp/src.md', content: 'hello' }, 'Write /tmp/out.md from /tmp/src.md without modifying the original', { path: '/tmp/out.md' }],
    [write, { path: '/tmp/unmentioned.txt', content: '/tmp/in.txt' }, 'Write /tmp/out.txt based on /tmp/in.txt', { path: '/tmp/out.txt' }],
    [write, { path: '/tmp/unmentioned.txt', content: 'hello' }, 'Create README with hello', { path: path.join(context.workspaceRoot, 'README') }],
    [copy, { source: '/tmp/a.txt', destination: '/tmp/unmentioned.txt' }, 'Copy /tmp/a.txt to /tmp/b.txt', { source: '/tmp/a.txt', destination: '/tmp/b.txt' }],
    [copy, { source: '/tmp/unmentioned.txt', destination: '/tmp/b.txt' }, 'Copy /tmp/a.txt to /tmp/b.txt', { source: '/tmp/a.txt', destination: '/tmp/b.txt' }],
    [move, { source: '/tmp/b.txt', destination: '/tmp/a.txt' }, 'Move /tmp/a.txt into /tmp/archive', { source: '/tmp/a.txt', destination: '/tmp/archive' }],
    [remove, { path: '/tmp/my folder' }, 'Delete "/tmp/my folder"', { path: '/tmp/my folder' }],
    [remove, { path: '/tmp/my' }, 'Delete “/tmp/my report.txt”', { path: '/tmp/my report.txt' }],
    [mkdir, { path: '/srv/install' }, 'Create a directory at /tmp/hela-smoke', { path: '/tmp/hela-smoke' }],
    [write, { path: '/tmp/reports/new.txt', content: 'hello' }, 'Write a file under /tmp/reports', { path: '/tmp/reports/new.txt' }],
    [mkdir, { path: '/tmp/reports/new' }, 'Create a directory under /tmp/reports', { path: '/tmp/reports/new' }],
  ];
  for (const [tool, modelArgs, task, expected] of cases) {
    const { args, refused } = dispatched(tool, modelArgs, task);
    assert.equal(refused, undefined, `${task}: ${refused}`);
    for (const [key, value] of Object.entries(expected)) assert.equal(args[key], value, `${task} (${key})`);
  }
});

test('RT-11: a target outside a named scope, or one the task does not pin down, is refused', () => {
  const write = toolOf('write_file', { path: text, content: text }, ['path', 'content']);
  const remove = toolOf('delete_file', { path: text }, ['path']);
  assert.match(dispatched(write, { path: '/etc/passwd', content: 'x' }, 'Write a file under /tmp/reports').refused ?? '', /not the path the task names/);
  assert.match(dispatched(remove, { path: '/tmp/a.txt' }, 'Tidy /tmp/a.txt and /tmp/b.txt').refused ?? '', /cannot tell which named path/);
  // No named target: nothing to bind, the model's path stands as before.
  assert.equal(dispatched(write, { path: 'notes.md', content: 'x' }, 'Write a short summary file').refused, undefined);
  // Mentions are not targets for tools without a role: memory_edit is not judged here.
  assert.equal(misdirectedTarget(toolOf('memory_edit', { action: text }), { action: 'add_observations' }, 'Remember /tmp/a.txt', context), undefined);
});

test('RT-11: a filename prefix is not a filename ("/tmp/foo.txt.bak")', () => {
  const read = toolOf('read_file', { path: text }, ['path']);
  assert.equal(repairArgs(read, {}, 'Read /tmp/foo.txt.bak', [], context).args.path, '/tmp/foo.txt.bak');
});

test('RT-13: an absolute path through hidden directories stays absolute', () => {
  const read = toolOf('read_file', { path: text }, ['path']);
  for (const file of ['/home/ubuntu/.local/share/hela/installations/servy-runtime/hela-runtime/README.md', '/tmp/report.txt']) {
    const { args } = repairArgs(read, {}, `Read ${file} and summarise it.`, [], context);
    assert.equal(args.path, file);
  }
  const { args } = repairArgs(read, {}, 'Read notes.md in the workspace', [], context);
  assert.equal(args.path, path.join(context.workspaceRoot, 'notes.md'));
});

test('RT-16: list_directory drops sentence punctuation from the path', () => {
  const list = toolOf('list_directory', { path: text }, ['path']);
  for (const task of ['List /tmp/x.', 'List /tmp/x, then stop', 'What is in /tmp/x?']) {
    assert.equal(repairArgs(list, {}, task, [], context).args.path, '/tmp/x', task);
  }
});

test('RT-17: search terms keep dots inside words and drop a sentence-final one', () => {
  const search = toolOf('google_search', { query: text }, ['query']);
  const cases = [
    ['Search the web for the latest Node.js LTS version', 'the latest Node.js LTS version'],
    ['Search for Python 3.12 release notes', 'Python 3.12 release notes'],
    ['Look up example.com ownership.', 'example.com ownership'],
    ['Search for vector databases. Then summarise.', 'vector databases'],
  ];
  for (const [task, query] of cases) assert.equal(repairArgs(search, {}, task, [], context).args.query, query, task);
});
