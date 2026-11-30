import {
  type WebSdkLoginConfig,
  WebSdkSession,
  deriveWebSdkLoginConfig,
  loadWebSdk,
} from '../../client/web-sdk.js';
import type { Config } from '../../config.js';
import { SdkBusyError } from './errors.js';

export interface GatewayRunOptions {
  /** Max time to wait in the FIFO queue before refusing with `SDK_BUSY` (never dispatched). */
  queueTimeoutMs?: number;
  signal?: AbortSignal;
}

interface Waiter {
  resolve: () => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
  onAbort?: () => void;
  signal?: AbortSignal;
  settled: boolean;
}

/**
 * Phase 0a process-wide FIFO serialization lane for `priority-web-sdk`.
 *
 * `priority-web-sdk` keeps a single CommonJS global session per Node process; interleaving two
 * tool calls (`priority_print_document`, `priority_close_invoice`, `priority_customer_ledger`,
 * import steps) corrupts the active form/procedure state. All in-process SDK calls serialize here.
 */
export class WebSdkGateway {
  private active = false;
  private activeLabel: string | undefined;
  private readonly queue: Waiter[] = [];

  get isBusy(): boolean {
    return this.active;
  }

  get currentLabel(): string | undefined {
    return this.activeLabel;
  }

  get queueLength(): number {
    return this.queue.length;
  }

  private acquire(label: string, options: GatewayRunOptions): Promise<() => void> {
    if (options.signal?.aborted) {
      return Promise.reject(
        new SdkBusyError(`SDK queue wait for ${label} was aborted before dispatch.`),
      );
    }

    const release = () => {
      this.active = false;
      this.activeLabel = undefined;
      this.pump();
    };

    if (!this.active) {
      this.active = true;
      this.activeLabel = label;
      return Promise.resolve(release);
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        settled: false,
        signal: options.signal,
        resolve: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          this.cleanupWaiter(waiter);
          this.active = true;
          this.activeLabel = label;
          resolve(release);
        },
        reject: (err: Error) => {
          if (waiter.settled) return;
          waiter.settled = true;
          this.cleanupWaiter(waiter);
          const idx = this.queue.indexOf(waiter);
          if (idx >= 0) this.queue.splice(idx, 1);
          reject(err);
        },
      };

      const queueTimeoutMs = options.queueTimeoutMs ?? 30_000;
      if (Number.isFinite(queueTimeoutMs) && queueTimeoutMs >= 0) {
        waiter.timer = setTimeout(() => {
          waiter.reject(
            new SdkBusyError(
              `Priority Web SDK lane busy (held by ${this.activeLabel ?? 'another job'}); queue timeout ${queueTimeoutMs}ms elapsed before dispatch.`,
            ),
          );
        }, queueTimeoutMs);
        waiter.timer.unref?.();
      }

      if (options.signal) {
        waiter.onAbort = () => {
          waiter.reject(
            new SdkBusyError(`SDK queue wait for ${label} was aborted before dispatch.`),
          );
        };
        options.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }

      this.queue.push(waiter);
    });
  }

  private cleanupWaiter(waiter: Waiter): void {
    if (waiter.timer) clearTimeout(waiter.timer);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
  }

  private pump(): void {
    while (!this.active && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next && !next.settled) {
        next.resolve();
        return;
      }
    }
  }

  async run<T>(label: string, fn: () => Promise<T>, options: GatewayRunOptions = {}): Promise<T> {
    const release = await this.acquire(label, options);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/** Process-wide default FIFO lane shared by all legacy in-process Web SDK tool modules. */
export const defaultWebSdkGateway = new WebSdkGateway();

let sharedSession: { key: string; session: WebSdkSession } | undefined;

function loginScopeKey(cfg: WebSdkLoginConfig): string {
  return JSON.stringify([
    cfg.url,
    cfg.tabulaini,
    cfg.language,
    cfg.profile.company,
    cfg.appname,
    cfg.appid,
    cfg.username ?? '',
  ]);
}

/**
 * Return the process-wide shared `WebSdkSession` for `config`.
 * Replaces per-tool `new WebSdkSession(...)` instances so all 5 existing tools share one session
 * over `priority-web-sdk`'s CommonJS singleton without re-logging in across modules.
 */
export function getSharedWebSdkSession(config: Config): WebSdkSession {
  const loginCfg = deriveWebSdkLoginConfig(config);
  const key = loginScopeKey(loginCfg);
  if (!sharedSession || sharedSession.key !== key) {
    sharedSession = {
      key,
      session: new WebSdkSession(loadWebSdk(), loginCfg),
    };
  }
  return sharedSession.session;
}

/** Test-only reset for the process-wide shared session cache. */
export function resetSharedWebSdkSession(): void {
  sharedSession = undefined;
}
