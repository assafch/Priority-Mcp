import { executeSdkJob } from '../lib/sdk/procedure.js';
import type { SdkJobResult, SdkWorkerJob } from '../lib/sdk/types.js';
/**
 * Isolated child-process Priority Web SDK worker (Phase 0b).
 *
 * Each worker process holds exactly one CommonJS `priority-web-sdk` instance and executes one
 * declarative JSON `SdkWorkerJob` at a time. When a form teardown (`activateEnd`/`endCurrentForm`)
 * or procedure step hangs, the parent `WebSdkSupervisor` kills this worker with SIGTERM -> SIGKILL
 * and spawns a clean process — dropping any stuck SDK request queue and cookies completely.
 */
import { type WebSdkLoginConfig, WebSdkSession, loadWebSdk } from './web-sdk.js';

export type WorkerInboundMessage =
  | { type: 'run'; jobId: string; loginConfig: WebSdkLoginConfig; job: SdkWorkerJob }
  | { type: 'shutdown' };

export type WorkerOutboundMessage =
  | { type: 'ready' }
  | { type: 'dispatched'; jobId: string }
  | { type: 'result'; jobId: string; result: SdkJobResult };

let cachedScopeKey: string | undefined;
let cachedSession: WebSdkSession | undefined;
let busy = false;

function send(msg: WorkerOutboundMessage): void {
  if (typeof process.send === 'function') {
    process.send(msg);
  }
}

function getSession(loginConfig: WebSdkLoginConfig): WebSdkSession {
  const key = JSON.stringify([
    loginConfig.url,
    loginConfig.tabulaini,
    loginConfig.language,
    loginConfig.profile.company,
    loginConfig.appname,
    loginConfig.appid,
    loginConfig.username ?? '',
  ]);
  if (!cachedSession || cachedScopeKey !== key) {
    cachedScopeKey = key;
    cachedSession = new WebSdkSession(loadWebSdk(), loginConfig);
  }
  return cachedSession;
}

process.on('message', async (raw: unknown) => {
  const msg = raw as WorkerInboundMessage | null;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'shutdown') {
    process.exit(0);
  }

  if (msg.type !== 'run') return;

  if (busy) {
    send({
      type: 'result',
      jobId: msg.jobId,
      result: {
        ok: false,
        dispatched: false,
        outcome: 'failed',
        steps: [],
        formMessages: [],
        errorCode: 'WORKER_REENTRANT_REJECTED',
        error: 'Worker received a job while already executing another job.',
      },
    });
    return;
  }

  busy = true;
  try {
    const session = getSession(msg.loginConfig);
    const result = await executeSdkJob(session, msg.job, {
      onDispatched: () => send({ type: 'dispatched', jobId: msg.jobId }),
    });
    send({ type: 'result', jobId: msg.jobId, result });
  } catch (err) {
    send({
      type: 'result',
      jobId: msg.jobId,
      result: {
        ok: false,
        dispatched: false,
        outcome: 'failed',
        steps: [],
        formMessages: [],
        poisoned: true,
        error: err instanceof Error ? err.message : String(err),
      },
    });
  } finally {
    busy = false;
  }
});

send({ type: 'ready' });
