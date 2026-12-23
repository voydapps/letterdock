// npm run perf:senders : one measured run of senders, clean-up and "Select all" on 50,000 messages (under a minute).
import { spawnSync } from 'node:child_process';

const r = spawnSync(
  process.execPath,
  ['node_modules/vitest/vitest.mjs', 'run', '--reporter=verbose', '--maxWorkers=1', 'tests/perf/sendersPerf.test.ts'],
  { stdio: 'inherit', env: { ...process.env, PERF_SENDERS: '1' } },
);
process.exit(r.status ?? 1);
