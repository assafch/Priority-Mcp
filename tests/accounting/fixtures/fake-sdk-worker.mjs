/**
 * Fault-injecting child worker used by `tests/accounting/sdk-worker.test.ts` to prove real OS
 * process supervision: healthy reuse, SIGTERM-ignoring hang after `dispatched` escalated to
 * SIGKILL, unexpected crash, and late IPC isolation.
 */
process.on('SIGTERM', () => {
  if (process.env.FAKE_WORKER_IGNORE_SIGTERM === '1') {
    // Deliberately ignore SIGTERM so the supervisor must escalate to SIGKILL.
    return;
  }
  process.exit(0);
});

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'shutdown') {
    process.exit(0);
  }
  if (msg.type !== 'run') return;

  const { jobId, job } = msg;
  const name = job?.contract?.name ?? '';

  if (name === 'HANG_AFTER_DISPATCH') {
    process.send?.({ type: 'dispatched', jobId });
    // Simulate hung activateEnd() — never answers and ignores SIGTERM when env flag is set.
    setInterval(() => {}, 60_000);
    return;
  }

  if (name === 'CRASH_AFTER_DISPATCH') {
    process.send?.({ type: 'dispatched', jobId });
    setTimeout(() => process.exit(42), 20);
    return;
  }

  if (name === 'POISON_TEARDOWN') {
    process.send?.({ type: 'dispatched', jobId });
    process.send?.({
      type: 'result',
      jobId,
      result: {
        ok: true,
        dispatched: true,
        outcome: 'end',
        steps: [{ type: 'end', action: 'done' }],
        formMessages: [],
        teardownTimedOut: true,
        poisoned: true,
      },
    });
    return;
  }

  if (name === 'SLOW_OK') {
    setTimeout(() => {
      process.send?.({
        type: 'result',
        jobId,
        result: {
          ok: true,
          dispatched: true,
          outcome: 'end',
          steps: [{ type: 'end', action: `done:${process.pid}` }],
          formMessages: [],
        },
      });
    }, 120);
    return;
  }

  process.send?.({ type: 'dispatched', jobId });
  process.send?.({
    type: 'result',
    jobId,
    result: {
      ok: true,
      dispatched: true,
      outcome: 'end',
      steps: [{ type: 'end', action: `pid:${process.pid}` }],
      formMessages: [],
    },
  });
});

process.send?.({ type: 'ready' });
