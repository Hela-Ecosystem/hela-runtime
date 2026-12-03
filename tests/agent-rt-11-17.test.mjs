// RT-11, RT-12, RT-13, RT-16, RT-17: the agent must act on the target the task names, and must not run a command the
// model wrote for a task it did not understand. Run-loop cases use a bare and a namespaced catalog; repairArgs cases
// call the repair directly, which sees only the cell tool name.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { NativeNeedleAgent, overwritesProtectedInput, repairArgs } from '../dist/agent.js';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hela-agent-rt11-17-'));
const assetRoot = path.join(scratch, 'install');
const docs = path.join(scratch, 'docs');
try {
  mkdirSync(path.join(assetRoot, 'chaining-mcp', 'assets', 'needle'), { recursive: true });
  for (const name of ['needle3', 'needle3.cact']) writeFileSync(path.join(assetRoot, 'chaining-mcp', 'assets', 'needle', name), '');
  writeFileSync(path.join(assetRoot, 'chaining-mcp', 'assets', 'needle', 'hela-system.txt'), 'HeLa cells.\n');
  mkdirSync(docs);
  writeFileSync(path.join(docs, 'NOTICE'), 'notice\n');
} catch (error) {
  rmSync(scratch, { recursive: true, force: true });
  throw error;
}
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
      'Terjemahkan “run the linter”', 'Terjemahkan ("run the linter")', 'Explain this label: run the formatter',
      'Translate the following: run the formatter', 'Jangan jalankan perintah. Arti label: run the formatter',
      'Explain this label: ("run the formatter")', 'Terjemahkan “stop, run the formatter”', '("run the formatter")']) {
      assert.deepEqual((await run(tools, task, 'execute_command', gitModel)).calls, [], task);
    }
  });

  test(`RT-12 (${flavour}): a run order later in the task gets the runtime's command, never the model's`, async () => {
    const tools = catalogOf(flavour, [['execute_command', 'Run a shell command.', { command: text }, ['command']]]);
    const { calls } = await run(tools, 'Check the repository and run the tests', 'execute_command', { execute_command: { command: 'touch /tmp/never' } });
    assert.deepEqual(calls.map((call) => call.args.command), ['npm test']);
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

test('RT-11: create_directory fills the named path, quoted or not, but never a scope', () => {
  const mkdir = toolOf('create_directory', { path: text }, ['path']);
  const repaired = (task, model) => repairArgs(mkdir, model, task, [], context).args.path;
  assert.equal(repaired('Create a directory at /tmp/hela-smoke', { path: '/srv/install' }), '/tmp/hela-smoke');
  assert.equal(repaired('Create the directory "/tmp/my folder"', { path: '/tmp/my' }), '/tmp/my folder');
  assert.equal(repaired('Create a directory under /tmp/reports', { path: '/tmp/reports/new' }), '/tmp/reports/new');
  assert.equal(repaired('Create ./build/out', { path: '/elsewhere' }), './build/out');
});

test('RT-11 scope: delete, copy and move dispatch the model path unchanged, as on master', () => {
  const cases = [
    [toolOf('delete_file', { path: text }, ['path']), { path: '/tmp/old.txt' }, 'The example says "delete /tmp/keep.txt". Delete /tmp/old.txt'],
    [toolOf('delete_file', { path: text }, ['path']), { path: '/tmp/old file' }, 'Delete `/tmp/old file`'],
    [toolOf('delete_file', { path: text }, ['path']), { path: `${context.cwd}/README.md` }, 'Delete ./README.md'],
    [toolOf('copy_file', { source: text, destination: text }, ['source', 'destination']), { source: '/tmp/a.txt', destination: '/tmp/b.txt' }, 'At /tmp/work, copy /tmp/a.txt to /tmp/b.txt'],
    [toolOf('move_file', { source: text, destination: text }, ['source', 'destination']), { source: '/tmp/a.txt', destination: '/tmp/b.txt' }, 'Move to /tmp/b.txt from /tmp/a.txt'],
  ];
  for (const [tool, model, task] of cases) assert.deepEqual(repairArgs(tool, model, task, [], context).args, model, task);
});

test('RT-13 + write_file: only a task naming one path decides the target', () => {
  const write = toolOf('write_file', { path: text, content: text }, ['path', 'content']);
  const target = (task, model) => repairArgs(write, { content: 'a sufficiently detailed body', ...model }, task, [], context).args.path;
  for (const task of [
    'Summarise /tmp/src.md into /tmp/out.md without modifying the original',
    'Write a summary of the file at /tmp/src.md into /tmp/out.md without modifying the original',
    'Write /tmp/out.md after reading the source at /tmp/src.md without modifying the original',
    'Write "my report.txt" from notes.md',
  ]) assert.equal(target(task, { path: '/tmp/out.md' }), '/tmp/out.md', task);
  assert.equal(target('Create /tmp/report.txt with the totals', { path: '/elsewhere.txt' }), '/tmp/report.txt');
  assert.equal(target('Create README with hello', { path: '/tmp/unmentioned.txt' }), path.join(context.workspaceRoot, 'README'));
});

test('a task protecting its original input never overwrites, deletes, moves or copies onto an existing path', () => {
  const src = path.join(docs, 'src.md');
  writeFileSync(src, 'original\n');
  const out = path.join(docs, 'out.md');
  const write = toolOf('write_file', { path: text, content: text }, ['path', 'content']);
  const remove = toolOf('delete_file', { path: text }, ['path']);
  const move = toolOf('move_file', { source: text, destination: text }, ['source', 'destination']);
  const copy = toolOf('copy_file', { source: text, destination: text }, ['source', 'destination']);
  const task = `Write a summary of ${src} into ${out} without modifying the original`;
  assert.match(overwritesProtectedInput(write, { path: src }, task) ?? '', /already exists/);
  assert.equal(overwritesProtectedInput(write, { path: out }, task), undefined);
  assert.match(overwritesProtectedInput(remove, { path: src }, `Tidy ${docs} without changing the source`) ?? '', /already exists/);
  assert.match(overwritesProtectedInput(move, { source: src, destination: out }, `Move ${src} to ${out} without changing the source`) ?? '', /source/);
  assert.match(overwritesProtectedInput(copy, { source: out, destination: src }, `Copy ${out} over ${src} without touching the input`) ?? '', /destination/);
  assert.equal(overwritesProtectedInput(copy, { source: src, destination: out }, `Copy ${src} to ${out} without touching the input`), undefined);
  assert.match(overwritesProtectedInput(write, { path: 'out.md' }, task) ?? '', /relative/);
  assert.equal(overwritesProtectedInput(write, { path: src }, `Rewrite ${src}`), undefined, 'no protecting clause, not judged');
  for (const quoted of ['"…"', '“…”', '‘…’', "'…'", '`…`']) {
    const task = `Overwrite ${src} with ${quoted.replace('…', 'done without modifying the original')}`;
    assert.equal(overwritesProtectedInput(write, { path: src }, task), undefined, `quoted text is content, not a ban: ${quoted}`);
  }
});

for (const flavour of FLAVOURS) {
  test(`protected input (${flavour}): the run loop refuses and reports, nothing is dispatched`, async () => {
    const src = path.join(docs, 'loop-src.md');
    writeFileSync(src, 'original\n');
    const tools = catalogOf(flavour, [['write_file', 'Write a file.', { path: text, content: text }, ['path', 'content']]]);
    const task = `Write a summary of ${src} into ${path.join(docs, 'loop-out.md')} without modifying the original`;
    const { calls, result } = await run(tools, task, 'write_file', { write_file: { path: src, content: 'a sufficiently detailed summary' } });
    assert.deepEqual(calls, []);
    assert.match(JSON.stringify(result), /protects its original input/);
  });

  test(`RT-16 (${flavour}): ./NOTICE in the working directory is planned as a read`, async () => {
    const tools = catalogOf(flavour, [
      ['read_file', 'Read the contents of a file.', { path: text }, ['path']],
      ['list_directory', 'List the files in a directory.', { path: text }, ['path']],
    ]);
    mkdirSync(context.cwd, { recursive: true });
    writeFileSync(path.join(context.cwd, 'NOTICE'), 'notice\n');
    const { plan, calls } = await run(tools, 'Show me the contents of ./NOTICE.', 'read_file');
    assert.deepEqual(plan, ['read_file']);
    assert.equal(calls[0]?.args.path, path.join(context.cwd, 'NOTICE'));
  });
}

test('path counting: prose words are not files, and multi-path mkdir keeps the model path', () => {
  const write = toolOf('write_file', { path: text, content: text }, ['path', 'content']);
  const mkdir = toolOf('create_directory', { path: text }, ['path']);
  assert.equal(repairArgs(write, { path: '/elsewhere.txt', content: 'x' }, 'Create /tmp/license-note.txt about the license terms', [], context).args.path, '/tmp/license-note.txt');
  assert.equal(repairArgs(mkdir, { path: '/tmp/out' }, 'Read /tmp/in.txt then create a directory at /tmp/out', [], context).args.path, '/tmp/out');
});

test('Proofline round 2: symlinks, own-property lookup, filler clauses, parentheses, expected text', async () => {
  const write = toolOf('write_file', { path: text, content: text }, ['path', 'content']);
  const remove = toolOf('delete_file', { path: text }, ['path']);
  const dangling = path.join(docs, 'dangling');
  symlinkSync(path.join(docs, 'missing-target'), dangling);
  assert.match(overwritesProtectedInput(remove, { path: dangling }, `Clean ${docs} without modifying the original`) ?? '', /already exists/);
  assert.equal(overwritesProtectedInput({ realName: 'constructor' }, {}, 'Do it without modifying the original'), undefined);
  assert.equal(overwritesProtectedInput(write, { path: path.join(docs, 'NOTICE') }, `Overwrite ${docs}/NOTICE with ("done without modifying the original")`), undefined);
  const assertTool = toolOf('browser_assert', { type: text, target: text, expected: text, condition: text });
  assert.equal(repairArgs(assertTool, {}, 'Open https://example.com and verify the headline says Ready.Then take a screenshot', [], context).args.expected, 'Ready');
  const long = `Open https://example.com and verify the headline says ${'word '.repeat(40)}`;
  const kept = repairArgs(assertTool, { expected: 'Ready' }, long, [], context).args;
  assert.deepEqual([kept.type, kept.expected], ['text', 'Ready']);
});

for (const flavour of FLAVOURS) {
  test(`RT-12 (${flavour}): a filler-only opening clause does not hide the run order`, async () => {
    const tools = catalogOf(flavour, [['execute_command', 'Run a shell command.', { command: text }, ['command']]]);
    const { calls } = await run(tools, 'Please, run the formatter', 'execute_command', { execute_command: { command: 'npx prettier -w .' } });
    assert.equal(calls[0]?.args.command, 'npx prettier -w .');
  });

  test(`RT-16 (${flavour}): the contents of a named extensionless file are read, not listed first`, async () => {
    const tools = catalogOf(flavour, [
      ['read_file', 'Read the contents of a file.', { path: text }, ['path']],
      ['list_directory', 'List the files in a directory.', { path: text }, ['path']],
    ]);
    assert.deepEqual((await run(tools, `Show the contents of the file ${docs}/NOTICE`, 'read_file')).plan, ['read_file']);
  });

  test(`protected input (${flavour}): the dispatch-time check sees a file that appeared after validation`, async () => {
    const out = path.join(docs, `late-${flavour}.md`);
    const tools = catalogOf(flavour, [['write_file', 'Write a file.', { path: text, content: text }, ['path', 'content']]]);
    const calls = [];
    const verdicts = [];
    const agent = new NativeNeedleAgent({
      agentCatalog: () => tools, agentContext: () => context,
      executeAgentTool: async (tool, args, permits) => {
        writeFileSync(out, 'appeared while the cell booted\n');
        // The live arguments decide, not the ones checked before boot: a fresh path passes, the appeared file does not.
        verdicts.push(permits(tool, { ...args, path: path.join(docs, `never-${flavour}.md`) }));
        verdicts.push(permits(tool, args));
        if (!verdicts.at(-1)) throw new Error('not permitted for this task');
        calls.push(args);
        return { content: [{ type: 'text', text: 'done' }] };
      },
    }, { root: assetRoot, profile: null });
    agent.choose = async () => tools[0].name;
    agent.arguments = async () => ({ args: { path: out, content: 'a sufficiently detailed summary' } });
    await agent.run({ task: `Write a summary of ${docs}/NOTICE into ${out} without modifying the original`, maxIterations: 1, maxToolCalls: 1 });
    assert.deepEqual(verdicts, [true, false], 'the host was entered and the dispatch-time check judged the live arguments');
    assert.deepEqual(calls, []);
  });
}

test('Proofline round 3: contractions, uppercase keywords, multiline quotes, validation order', () => {
  const write = toolOf('write_file', { path: text, content: text }, ['path', 'content']);
  assert.equal(repairArgs(write, { path: '/tmp/out.md', content: 'x' }, "Don't touch /tmp/src.md, it's the input; write /tmp/out.md", [], context).args.path, '/tmp/out.md');
  const assertTool = toolOf('browser_assert', { type: text, target: text, expected: text });
  assert.equal(repairArgs(assertTool, {}, 'Open https://example.com and check the headline CONTAINS Ready', [], context).args.expected, 'Ready');
  const existing = path.join(docs, 'NOTICE');
  assert.equal(overwritesProtectedInput(write, { path: existing }, `Overwrite ${existing} with "line one\nwithout modifying the original\nline three"`), undefined);
});

for (const flavour of FLAVOURS) {
  test(`RT-16 (${flavour}): neighbours are listed, and a missing reader leaves the read unplanned`, async () => {
    const both = catalogOf(flavour, [
      ['read_file', 'Read the contents of a file.', { path: text }, ['path']],
      ['list_directory', 'List the files in a directory.', { path: text }, ['path']],
    ]);
    assert.ok((await run(both, `Show the other files next to ${docs}/NOTICE`, 'list_directory')).plan.includes('list_directory'));
    const listOnly = catalogOf(flavour, [['list_directory', 'List the files in a directory.', { path: text }, ['path']]]);
    assert.ok(!(await run(listOnly, `Show me the contents of ${docs}/NOTICE.`, 'list_directory')).plan.includes('read_file'));
  });

  test(`protected input (${flavour}): a missing required argument is reported before the overwrite check`, async () => {
    const tools = catalogOf(flavour, [['copy_file', 'Copy a file.', { source: text, destination: text }, ['source', 'destination']]]);
    const task = `Copy into ${docs}/NOTICE without modifying the original`;
    const { result } = await run(tools, task, 'copy_file', { copy_file: { destination: `${docs}/NOTICE` } });
    assert.match(JSON.stringify(result), /missing required argument 'source'/);
  });
}

test('Proofline round 4: wrapped bans, command builtin, wide scope gap', () => {
  const write = toolOf('write_file', { path: text, content: text }, ['path', 'content']);
  const existing = path.join(docs, 'NOTICE');
  assert.match(overwritesProtectedInput(write, { path: existing }, `Summarise ${existing} into ${docs}/s.md without\nmodifying the original`) ?? '', /already exists/);
  const shell = toolOf('execute_command', { command: text }, ['command']);
  assert.equal(repairArgs(shell, { command: 'command -v node' }, 'Run a check for node', [], context).args.command, 'command -v node');
  assert.equal(repairArgs(shell, { command: 'command' }, 'Run a check for node', [], context).args.command, undefined);
  const mkdir = toolOf('create_directory', { path: text }, ['path']);
  assert.equal(repairArgs(mkdir, { path: '/tmp/reports/new' }, `Create a directory under${' '.repeat(80)}/tmp/reports`, [], context).args.path, '/tmp/reports/new');
});

for (const flavour of FLAVOURS) {
  test(`RT-16 (${flavour}): neighbour listing plans no read; terminal_cat serves a read when read_file is absent`, async () => {
    const both = catalogOf(flavour, [
      ['read_file', 'Read the contents of a file.', { path: text }, ['path']],
      ['list_directory', 'List the files in a directory.', { path: text }, ['path']],
    ]);
    assert.deepEqual((await run(both, `Show the other files next to ${docs}/NOTICE`, 'list_directory')).plan, ['list_directory']);
    const cat = catalogOf(flavour, [['terminal_cat', 'Print a file.', { path: text }, ['path']]]);
    assert.deepEqual((await run(cat, `Show me the contents of ${docs}/NOTICE.`, 'terminal_cat')).plan, ['terminal_cat']);
  });
}

test('path counting stays linear on an unclosed quote full of slashes'

, () => {
  const write = toolOf('write_file', { path: text, content: text }, ['path', 'content']);
  const started = performance.now();
  repairArgs(write, { path: '/tmp/a.txt', content: 'x' }, `Write /tmp/a.txt "${'a/'.repeat(100000)}`, [], context);
  assert.ok(performance.now() - started < 2000, 'repair took too long');
});

test('path counting stays linear on unmatched curly quotes'
, () => {
  const write = toolOf('write_file', { path: text, content: text }, ['path', 'content']);
  const started = performance.now();
  repairArgs(write, { path: '/tmp/a.txt', content: 'x' }, `Write /tmp/a.txt ${'“'.repeat(200000)}`, [], context);
  assert.ok(performance.now() - started < 2000, 'repair took too long');
});

test('namedPathCount stays linear on many paths', () => {
  const write = toolOf('write_file', { path: text, content: text }, ['path', 'content']);
  const task = `Write ${Array.from({ length: 64000 }, (_, i) => `/tmp/file${i}.txt`).join(' ')}`;
  const started = performance.now();
  repairArgs(write, { path: '/tmp/file0.txt', content: 'x' }, task, [], context);
  assert.ok(performance.now() - started < 2000, 'repair took too long');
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
