/**
 * Two-process lock contention helper script for `tests/accounting/locks-attempts-approvals.test.ts`.
 */
import { acquireLocks } from '../../../src/lib/accounting/locks.ts';

const stateDir = process.env.TEST_LOCK_STATE_DIR;
const claimKey = process.env.TEST_LOCK_KEY;
const holdMs = Number(process.env.TEST_LOCK_HOLD_MS ?? 250);

try {
  const lock = acquireLocks(stateDir, [{ rank: 'entity', key: claimKey }], {
    tool: 'contender-test',
  });
  process.send?.({ acquired: true, pid: process.pid });
  setTimeout(() => {
    lock.release();
    process.exit(0);
  }, holdMs);
} catch (err) {
  process.send?.({
    acquired: false,
    code: err?.code ?? 'ERR',
    pid: process.pid,
  });
  process.exit(0);
}
