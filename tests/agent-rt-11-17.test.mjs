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
    for (const task of ['Jangan ubah file apa pun, tampilkan status git', 'Use git to print the last three log entries']) {
      assert.deepEqual((await run(tools, task, 'execute_command', gitModel)).calls, [], task);
    }
  });

  test(`RT-12 (${flavour}): an explicit run request or a backticked command still runs`, async () => {
    const tools = catalogOf(flavour, [['execute_command', 'Run a shell command.', { command: text }, ['command']]]);
    const cases = [
      ['Run the linter for this repo', 'npx eslint .', 'npx eslint .'],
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

test('RT-11: a mutating call aimed away from every named path is refused; a read is not judged', () => {
  const write = toolOf('write_file', { path: text, content: text });
  assert.match(misdirectedTarget(write, { path: '/srv/install/notes.md' }, 'Create /tmp/a.txt with hello') ?? '', /not a path the task names/);
  assert.equal(misdirectedTarget(write, { path: '/tmp/out.md' }, 'Summarise /tmp/src.md into /tmp/out.md.'), undefined);
  assert.equal(misdirectedTarget(write, { path: '/tmp/dir/new.md' }, 'Write a note under /tmp/dir'), undefined);
  assert.equal(misdirectedTarget(write, { path: 'relative.md' }, 'Create /tmp/a.txt'), undefined);
  assert.equal(misdirectedTarget(toolOf('read_file', { path: text }), { path: '/etc/hosts' }, 'Read /tmp/a.txt'), undefined);
  assert.equal(misdirectedTarget(write, { path: '/tmp/applications' }, 'Create /tmp/app'), 'target /tmp/applications is not a path the task names (/tmp/app)');
});

test('RT-11: with several named paths a mutating tool keeps the model pick, never the first path', () => {
  const remove = toolOf('delete_file', { path: text }, ['path']);
  const write = toolOf('write_file', { path: text, content: text }, ['path', 'content']);
  const del = 'Read /tmp/a.txt and delete /tmp/b.txt';
  assert.equal(repairArgs(remove, { path: '/tmp/b.txt' }, del, [], context).args.path, '/tmp/b.txt');
  const summary = 'Summarise /tmp/src.md into /tmp/out.md without modifying the original';
  assert.equal(repairArgs(write, { path: '/tmp/out.md', content: 'summary of the source' }, summary, [], context).args.path, '/tmp/out.md');
  // A model pick outside the named paths is refused, not redirected.
  const stray = repairArgs(remove, { path: '/srv/data' }, del, [], context).args;
  assert.match(misdirectedTarget(remove, stray, del) ?? '', /not a path the task names/);
  assert.equal(repairArgs(remove, { path: '/srv/data' }, 'Delete /tmp/b.txt', [], context).args.path, '/tmp/b.txt');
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
