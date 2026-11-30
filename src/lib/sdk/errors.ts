import type { WebSdkForm, WebSdkServerMessage } from '../../client/web-sdk.js';

/** Plain-object rejections from the SDK ({type, code, message}) must not become "[object Object]". */
export function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const o = err as Record<string, unknown>;
    const parts = ['type', 'code', 'message']
      .filter((k) => o[k] !== undefined && o[k] !== null && o[k] !== '')
      .map((k) => `${k}=${String(o[k])}`);
    if (parts.length) return parts.join(' ');
    try {
      return JSON.stringify(err).slice(0, 500);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

/**
 * The SDK calls the formStart message callback with ONE argument — the message, carrying the form
 * as `.form` (index.js sendMessage; typings MessagesCallback). Older in-house scripts assumed
 * `(form, message)`; both shapes are accepted so a message is never read as `undefined`.
 */
export function normalizeFormMessage(
  args: unknown[],
  fallbackForm?: WebSdkForm,
): { form: WebSdkForm | undefined; message: WebSdkServerMessage } {
  if (args.length >= 2 && args[1] && typeof args[1] === 'object') {
    return {
      form: (args[0] as WebSdkForm) ?? fallbackForm,
      message: args[1] as WebSdkServerMessage,
    };
  }
  const message = (args[0] ?? {}) as WebSdkServerMessage & { form?: WebSdkForm };
  return { form: message.form ?? fallbackForm, message };
}

export class SdkContractError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SdkContractError';
    this.code = code;
  }
}

export class SdkBusyError extends SdkContractError {
  constructor(message = 'Priority Web SDK lane is busy; queue timeout elapsed before dispatch.') {
    super('SDK_BUSY', message);
    this.name = 'SdkBusyError';
  }
}

export class SdkPoisonedError extends SdkContractError {
  constructor(message = 'Priority Web SDK worker was poisoned and terminated.') {
    super('SDK_POISONED', message);
    this.name = 'SdkPoisonedError';
  }
}
