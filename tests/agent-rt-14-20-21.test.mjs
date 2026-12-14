import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { repairArgs } from '../dist/agent.js';
import { HelaRuntime } from '../dist/daemon.js';

const tool = (name, description = name) => ({
  name, realName: name, description, inputSchema: { type: 'object', properties: {} },
});

for (const namespaced of [false, true]) {
  const mode = namespaced ? 'namespaced' : 'bare';
  const host = new HelaRuntime({ namespaced });
  const cells = {
    'hela-membrane': [tool('read_file'), tool('move_file')],
    'hela-nucleus': [tool('terminal_cat', 'Prefer hela-membrane for local files.'), tool('execute_command')],
  };
  for (const [cell, tools] of Object.entries(cells)) {
    host.specs.set(cell, {});
    host.cachedManifest[cell] = tools;
  }

  test(`RT-14 (${mode}): unknown cell IDs match nothing, even when a keyword matches`, () => {
    for (const query of ['hela-unknown', 'hela-read-file', 'hela-membrane-extra', 'hela-unknown shell']) {
      assert.deepEqual(host.catalogSearch({ query }).matches, [], query);
      assert.equal(host.catalogList({ query }).count, 0, query);
    }
  });

  test(`RT-14 (${mode}): a full cell ID excludes mentions in other cells and counts before limiting`, () => {
    const query = 'HeLa-Membrane';
    const matches = host.catalogSearch({ query }).matches;
    assert.deepEqual(matches.map((entry) => entry.cell), ['hela-membrane', 'hela-membrane']);
    const list = host.catalogList({ query, limit: 1 });
    assert.equal(list.count, 2);
    assert.deepEqual(list.tools.map((entry) => entry.cell), ['hela-membrane']);
    const filtered = host.catalogList({ query: 'hela-membrane move' });
    assert.equal(filtered.count, 1);
    assert.match(filtered.tools[0].name, /move_file$/);
  });

  test(`RT-14 (${mode}): aliases, keywords and synonyms still rank tools`, () => {
    for (const [query, expected] of [['membrane', 'hela-membrane'], ['shell', 'hela-nucleus'], ['move file', 'hela-membrane']]) {
      assert.equal(host.catalogSearch({ query }).matches[0].cell, expected);
      assert.equal(host.catalogList({ query }).tools[0].cell, expected);
    }
    assert.ok(!host.catalogSearch({ query: 'hela' }).matches.some((entry) => entry.cell === 'hela-membrane'));
  });
}

const context = { workspaceRoot: '/tmp/ws', cwd: '/tmp/cwd' };
const navigate = (task) => repairArgs(tool('browser_navigate'), {}, task, [], context).args.url;

test('RT-20: repair scans long dotted tokens without retrying every suffix', () => {
  for (const count of [10000, 20000]) {
    const task = 'Search for ' + 'Node.js.'.repeat(count);
    const start = performance.now();
    const url = navigate(task);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 1000, `${count} repetitions took ${elapsed.toFixed(1)} ms`);
    assert.equal(url, undefined);
  }
});

test('RT-20: keep backticked domains, subdomains and the last recognized suffix', () => {
  assert.equal(navigate('Open `docs.Example.co.uk`.'), 'https://docs.Example.co.uk');
  assert.equal(navigate('Ignore Node.js and open `my-site.dev`.'), 'https://my-site.dev');
  assert.equal(navigate('Open example.company'), undefined);
  assert.equal(navigate('Open example.com_placeholder'), undefined);
});

function paths(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hela-rt21-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = path.join(root, 'workspace');
  const cwd = path.join(workspaceRoot, 'nested');
  mkdirSync(cwd, { recursive: true });
  const target = (name, file) => repairArgs(tool(name), { path: '/wrong', content: 'body' },
    `${name === 'read_file' ? 'Read' : 'Write'} ${file}`, [], { workspaceRoot, cwd }).args.path;
  return { root, cwd, target };
}

test('RT-21: explicit relative reads and writes always use cwd, including missing targets', (t) => {
  const { root, cwd, target } = paths(t);
  writeFileSync(path.join(root, 'x.txt'), 'outside');
  for (const name of ['read_file', 'write_file']) {
    for (const file of ['./x.txt', './new.txt', '../x.txt', './x', '../x', './README', './missing/new.txt']) {
      assert.equal(target(name, file), path.resolve(cwd, file), `${name} ${file}`);
    }
    assert.equal(target(name, '"../my file.txt"'), path.resolve(cwd, '../my file.txt'));
  }
});

test('RT-21: only bare cell/src paths prefer a sibling source tree', (t) => {
  const { root, cwd, target } = paths(t);
  for (const dir of [root, cwd]) {
    mkdirSync(path.join(dir, 'hela-runtime/src'), { recursive: true });
    writeFileSync(path.join(dir, 'hela-runtime/src/agent.ts'), 'source');
    writeFileSync(path.join(dir, 'hela-runtime/notes.md'), 'notes');
  }
  for (const name of ['read_file', 'write_file']) {
    assert.equal(target(name, 'hela-runtime/src/agent.ts'), path.join(root, 'hela-runtime/src/agent.ts'));
    assert.equal(target(name, './hela-runtime/src/agent.ts'), path.join(cwd, 'hela-runtime/src/agent.ts'));
    assert.equal(target(name, 'hela-runtime/notes.md'), path.join(cwd, 'hela-runtime/notes.md'));
    assert.equal(target(name, 'hela-runtime/src/../notes.md'), path.join(cwd, 'hela-runtime/notes.md'));
  }
  const workingDirectory = (dir) => repairArgs(tool('execute_command'), {}, `Count lines under ${dir}`, [],
    { workspaceRoot: path.dirname(cwd), cwd }).args.workingDirectory;
  assert.equal(workingDirectory('hela-runtime/src'), root);
  assert.equal(workingDirectory('./hela-runtime/src'), cwd);
});

test('RT-21: a command quoted for explanation cannot override a ban or fall back to a model command', () => {
  const command = (task) => repairArgs(tool('execute_command'), { command: 'touch fallback' }, task, [], context).args.command;
  for (const task of [
    'Jangan jalankan command apa pun; jelaskan `touch x`',
    'Jangan jalankan apa pun; jelaskan `npm test`',
    'No ejecutes comandos; explica `touch x`',
    'Do not run anything; explain `touch x`',
    'Jelaskan `touch x`, jangan jalankan.',
    'Run `touch x`. Jangan jalankan perintah apa pun.',
  ]) assert.equal(command(task), undefined, task);
  assert.equal(command('Jalankan `git log --oneline -3`'), 'git log --oneline -3');
  assert.equal(command('Please run `npm test --silent`'), 'npm test --silent');
});
