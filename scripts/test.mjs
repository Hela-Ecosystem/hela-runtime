import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const scratch = existsSync('/var/tmp/scratch/opencode') ? '/var/tmp/scratch/opencode' : os.tmpdir();
const home = mkdtempSync(path.join(scratch, 'hela-runtime-tests-'));
try {
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', 'tests/timeout-recovery.test.mjs', 'tests/cell-protocol.test.mjs', 'tests/agent-retrieval.test.mjs', 'tests/pipe-contract.test.mjs', 'tests/agent-failed-payload.test.mjs', 'tests/agent-rt-fixes.test.mjs', 'tests/agent-rt-08-10.test.mjs', 'tests/agent-safety-gate.test.mjs', 'tests/agent-model-names.test.mjs', 'tests/catalog-search.test.mjs', 'tests/agent-annotations.test.mjs', 'tests/agent-live-gate.test.mjs', 'tests/runtime-url.test.mjs', 'tests/passive-mode.test.mjs', 'tests/agent-rt-11-17.test.mjs', 'tests/agent-rt-19.test.mjs', 'tests/agent-rt-14-20-21.test.mjs', 'tests/agent-rt-15-50.test.mjs', 'tests/version.test.mjs', 'tests/auth-control.test.mjs', 'tests/concurrency-lease.test.mjs', 'tests/scope-restriction.test.mjs', 'tests/integrity-pipe.test.mjs'], {
    stdio: 'inherit',
    env: { PATH: path.dirname(process.execPath), HOME: home, TMPDIR: home, XDG_CACHE_HOME: path.join(home, 'cache') },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
