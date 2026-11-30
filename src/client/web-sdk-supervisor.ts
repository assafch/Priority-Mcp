import { type ChildProcess, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SdkBusyError } from '../lib/sdk/errors.js';
import { WebSdkGateway } from '../lib/sdk/gateway.js';
import type { SdkJobResult, SdkWorkerJob } from '../lib/sdk/types.js';
import type { WorkerInboundMessage, WorkerOutboundMessage } from './web-sdk-worker.js';
import type { WebSdkLoginConfig } from './web-sdk.js';

export interface WebSdkSupervisorOptions {
  /** Custom worker entrypoint (used in multi-process fault-injection tests). */
  workerScript?: string;
  /** Extra Node execArgv passed to `fork`. */
  execArgv?: string[];
  /** Extra sanitized env vars passed to the worker (never inherits full unrelated secrets unless omitted). */
  workerEnv?: NodeJS.ProcessEnv;
  /** Time allowed for the worker to emit `ready` after spawn (default 10s). */
  startupTimeoutMs?: number;
  /** Hard wall-clock deadline per job before poisoning and killing the worker (default 120s). */
  jobTimeoutMs?: number;
  /** Max time waiting in FIFO queue before refusing `SDK_BUSY` pre-dispatch (default 30s). */
  queueTimeoutMs?: number;
  /** Grace period after `SIGTERM` before escalating to `SIGKILL` (default 2000ms). */
  killGraceMs?: number;
}

export interface SupervisorRunOptions {
  jobTimeoutMs?: number;
  queueTimeoutMs?: number;
  signal?: AbortSignal;
}

interface WorkerInstance {
  generation: number;
  child: ChildProcess;
  exited: boolean;
  exitPromise: Promise<void>;
}

function defaultWorkerLocation(): { script: string; execArgv: string[] } {
  const isTs = import.meta.url.endsWith('.ts');
  const script = fileURLToPath(
    new URL(isTs ? './web-sdk-worker.ts' : './web-sdk-worker.js', import.meta.url),
  );
  return {
    script,
    execArgv: isTs ? ['--experimental-strip-types'] : [],
  };
}

/**
 * Supervised child-process Priority Web SDK runner (Phase 0b).
 *
 * Guarantees:
 *  - Serializes jobs strictly FIFO (`SDK_BUSY` pre-dispatch if queue timeout elapses).
 *  - Tracks the exact `dispatched` boundary via an immediate IPC checkpoint before mutation.
 *  - On job timeout, `poisoned`, `teardownTimedOut`, or unexpected worker crash:
 *      1. Ignores any late IPC messages from the doomed worker generation.
 *      2. Sends `SIGTERM`, escalates to `SIGKILL` after `killGraceMs`, and awaits confirmed exit.
 *      3. Never reuses a poisoned worker; the next safe job spawns a brand-new clean process.
 */
export class WebSdkSupervisor {
  private readonly gateway = new WebSdkGateway();
  private readonly workerScript: string;
  private readonly execArgv: string[];
  private readonly workerEnv: NodeJS.ProcessEnv | undefined;
  private readonly startupTimeoutMs: number;
  private readonly defaultJobTimeoutMs: number;
  private readonly defaultQueueTimeoutMs: number;
  private readonly killGraceMs: number;

  private worker: WorkerInstance | undefined;
  private generation = 0;
  private closed = false;
  private _spawnCount = 0;
  private _killCount = 0;

  constructor(
    private readonly loginConfig: WebSdkLoginConfig,
    options: WebSdkSupervisorOptions = {},
  ) {
    const def = defaultWorkerLocation();
    this.workerScript = options.workerScript ?? def.script;
    this.execArgv =
      options.execArgv ??
      (this.workerScript.endsWith('.ts') ? ['--experimental-strip-types'] : def.execArgv);
    this.workerEnv = options.workerEnv;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
    this.defaultJobTimeoutMs = options.jobTimeoutMs ?? 120_000;
    this.defaultQueueTimeoutMs = options.queueTimeoutMs ?? 30_000;
    this.killGraceMs = options.killGraceMs ?? 2_000;
  }

  get spawnCount(): number {
    return this._spawnCount;
  }

  get killCount(): number {
    return this._killCount;
  }

  get activeWorkerPid(): number | undefined {
    return this.worker && !this.worker.exited ? this.worker.child.pid : undefined;
  }

  private async ensureWorker(): Promise<WorkerInstance> {
    if (this.closed) {
      throw new SdkBusyError('WebSdkSupervisor is closed.');
    }
    if (this.worker && !this.worker.exited && this.worker.child.connected) {
      return this.worker;
    }

    const gen = ++this.generation;
    this._spawnCount++;
    const child = fork(this.workerScript, [], {
      execArgv: this.execArgv,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      ...(this.workerEnv ? { env: this.workerEnv } : {}),
    });

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const inst: WorkerInstance = {
      generation: gen,
      child,
      exited: false,
      exitPromise,
    };
    child.once('exit', () => {
      inst.exited = true;
      if (this.worker === inst) this.worker = undefined;
      resolveExit();
    });

    // Wait for explicit `ready` handshake so a broken worker fails cleanly before dispatch.
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off('message', onMsg);
        child.off('exit', onExit);
        child.off('error', onErr);
        if (err) reject(err);
        else resolve();
      };
      const onMsg = (raw: unknown) => {
        const msg = raw as WorkerOutboundMessage | null;
        if (msg?.type === 'ready') done();
      };
      const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
        done(new Error(`SDK worker exited during startup (code=${code}, signal=${sig})`));
      };
      const onErr = (err: Error) => done(err);
      const timer = setTimeout(() => {
        done(new Error(`SDK worker failed to become ready within ${this.startupTimeoutMs}ms`));
      }, this.startupTimeoutMs);
      timer.unref?.();
      child.on('message', onMsg);
      child.once('exit', onExit);
      child.once('error', onErr);
    }).catch(async (err) => {
      await this.terminateWorker(inst);
      throw err;
    });

    this.worker = inst;
    return inst;
  }

  /**
   * Terminate a worker with `SIGTERM`, escalate to `SIGKILL` after `killGraceMs`, and WAIT until
   * the OS confirms process exit before returning.
   */
  private async terminateWorker(inst: WorkerInstance): Promise<void> {
    if (this.worker === inst) this.worker = undefined;
    if (inst.exited) return;
    this._killCount++;

    try {
      inst.child.kill('SIGTERM');
    } catch {
      // process may already be gone
    }

    let killTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        inst.exitPromise,
        new Promise<void>((resolve) => {
          killTimer = setTimeout(() => {
            if (!inst.exited) {
              try {
                inst.child.kill('SIGKILL');
              } catch {
                // ignore
              }
            }
            resolve();
          }, this.killGraceMs);
          killTimer.unref?.();
        }),
      ]);
      // Always await confirmed exit after SIGKILL as well.
      if (!inst.exited) {
        await inst.exitPromise;
      }
    } finally {
      if (killTimer) clearTimeout(killTimer);
    }
  }

  /**
   * Execute one declarative `SdkWorkerJob` in the supervised child worker.
   * Never retries; always reports exact `dispatched` state and cleans up poisoned workers.
   */
  async runJob(job: SdkWorkerJob, options: SupervisorRunOptions = {}): Promise<SdkJobResult> {
    const queueTimeoutMs = options.queueTimeoutMs ?? this.defaultQueueTimeoutMs;
    const jobTimeoutMs = options.jobTimeoutMs ?? this.defaultJobTimeoutMs;

    return this.gateway.run(
      `sdk-worker:${job.kind}`,
      async () => {
        const inst = await this.ensureWorker();
        const jobId = randomUUID();
        const expectedGen = inst.generation;

        let dispatched = false;
        let mustKill = false;

        const result = await new Promise<SdkJobResult>((resolve) => {
          let settled = false;
          const finish = (res: SdkJobResult, killWorker: boolean) => {
            if (settled) return;
            settled = true;
            mustKill = killWorker;
            clearTimeout(timer);
            inst.child.off('message', onMessage);
            inst.child.off('exit', onExit);
            inst.child.off('error', onError);
            options.signal?.removeEventListener('abort', onAbort);
            resolve(res);
          };

          const onMessage = (raw: unknown) => {
            // Strictly ignore late IPC frames from other jobs or poisoned generations.
            if (settled || inst.generation !== expectedGen) return;
            const msg = raw as WorkerOutboundMessage | null;
            if (!msg || typeof msg !== 'object') return;
            if (msg.type === 'dispatched' && msg.jobId === jobId) {
              dispatched = true;
              return;
            }
            if (msg.type === 'result' && msg.jobId === jobId) {
              const mergedDispatched = dispatched || msg.result.dispatched;
              const poisoned = Boolean(msg.result.poisoned || msg.result.teardownTimedOut);
              finish({ ...msg.result, dispatched: mergedDispatched, poisoned }, poisoned);
            }
          };

          const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
            finish(
              {
                ok: false,
                dispatched,
                outcome: 'failed',
                steps: [],
                formMessages: [],
                poisoned: true,
                errorCode: dispatched ? 'SDK_WORKER_CRASHED_AFTER_DISPATCH' : 'SDK_WORKER_CRASHED',
                error: `SDK worker exited unexpectedly (code=${code}, signal=${signal}).`,
              },
              true,
            );
          };

          const onError = (err: Error) => {
            finish(
              {
                ok: false,
                dispatched,
                outcome: 'failed',
                steps: [],
                formMessages: [],
                poisoned: true,
                errorCode: 'SDK_WORKER_IPC_ERROR',
                error: err.message,
              },
              true,
            );
          };

          const onAbort = () => {
            finish(
              {
                ok: false,
                dispatched,
                outcome: 'failed',
                steps: [],
                formMessages: [],
                poisoned: true,
                errorCode: dispatched ? 'SDK_JOB_ABORTED_AFTER_DISPATCH' : 'SDK_JOB_ABORTED',
                error: 'SDK job aborted by caller signal.',
              },
              true,
            );
          };

          const timer = setTimeout(() => {
            finish(
              {
                ok: false,
                dispatched,
                outcome: 'failed',
                steps: [],
                formMessages: [],
                poisoned: true,
                errorCode: dispatched ? 'SDK_WORKER_TIMEOUT_AFTER_DISPATCH' : 'SDK_WORKER_TIMEOUT',
                error: `SDK worker job exceeded deadline (${jobTimeoutMs}ms); terminating worker.`,
              },
              true,
            );
          }, jobTimeoutMs);
          timer.unref?.();

          inst.child.on('message', onMessage);
          inst.child.once('exit', onExit);
          inst.child.once('error', onError);
          if (options.signal) {
            if (options.signal.aborted) {
              onAbort();
              return;
            }
            options.signal.addEventListener('abort', onAbort, { once: true });
          }

          const payload: WorkerInboundMessage = {
            type: 'run',
            jobId,
            loginConfig: this.loginConfig,
            job,
          };
          inst.child.send(payload);
        });

        // Always wait for confirmed worker exit before releasing the lane so a hung worker can
        // never race with the next job.
        if (mustKill) {
          await this.terminateWorker(inst);
        }
        return result;
      },
      { queueTimeoutMs, signal: options.signal },
    );
  }

  /** Gracefully close the supervisor and terminate any running worker process. */
  async close(): Promise<void> {
    this.closed = true;
    const current = this.worker;
    if (!current) return;
    if (!current.exited && current.child.connected) {
      try {
        current.child.send({ type: 'shutdown' } satisfies WorkerInboundMessage);
      } catch {
        // fallback to terminateWorker
      }
    }
    await this.terminateWorker(current);
  }
}
