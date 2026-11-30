import { createHash } from 'node:crypto';
import { type WebSdkSession, webSdkCookie, withTimeout } from '../../client/web-sdk.js';
import { buildStrictInputFieldsPayload, resolveInputOptionChoice } from './dialog.js';
import { SdkContractError, describeError, normalizeFormMessage } from './errors.js';
import { locateSdkRows, readAllFormRows } from './locate.js';
import type {
  DownloadedNetfile,
  FormEditContract,
  FormReadContract,
  ProcedureContract,
  SdkFormHandle,
  SdkJobResult,
  SdkProbeContract,
  SdkProcHandle,
  SdkProcStep,
  SdkWorkerJob,
  WebSdkServerMessage,
} from './types.js';

const DEFAULT_STEP_TIMEOUT_MS = 30_000;
const DEFAULT_END_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_STEPS = 20;
const DEFAULT_MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;

export interface ExecuteSdkJobHooks {
  /** Called IMMEDIATELY before any mutating SDK call is dispatched (IPC checkpoint in worker). */
  onDispatched?: () => void;
  /** Optional custom fetch for netfile downloads (tests). */
  fetchImpl?: typeof fetch;
  /** Optional cookie reader override (tests). */
  readCookie?: (name: string) => string | undefined;
}

interface OpenedSdkForm {
  form: SdkFormHandle;
  messages: WebSdkServerMessage[];
  failure: () => Error | undefined;
  clearFailure: () => void;
  setExpectedWarnings: (patterns: string[]) => void;
}

async function openSdkForm(
  session: WebSdkSession,
  formName: string,
  autoRetrieve: 0 | 1,
  stepTimeoutMs: number,
): Promise<OpenedSdkForm> {
  const messages: WebSdkServerMessage[] = [];
  let failure: Error | undefined;
  let opened: SdkFormHandle | undefined;
  let expectedWarnings: string[] = [];

  const onMessage = (...args: unknown[]) => {
    const { form, message: m } = normalizeFormMessage(args, opened);
    const msg: WebSdkServerMessage = {
      type: m?.type,
      code: m?.code,
      message: m?.message,
      fatal: m?.fatal,
    };
    messages.push(msg);

    if (msg.type === 'information') {
      form?.infoMsgConfirm?.();
      return;
    }

    if (msg.type === 'warning' && expectedWarnings.length > 0) {
      const text = String(msg.message ?? '').trim();
      const allowed = expectedWarnings.some((p) => p.trim() && text.includes(p.trim()));
      if (allowed) {
        form?.warningConfirm?.(1);
        return;
      }
    }

    failure = new Error(
      `form message: ${msg.type ?? 'unknown'} ${msg.code ?? ''} ${msg.message ?? ''}`.trim(),
    );
    if (msg.type === 'warning') form?.warningConfirm?.(0);
  };

  try {
    await session.ensureLogin();
    opened = (await withTimeout(
      session.sdk.formStart(formName, onMessage, null, { company: session.company }, autoRetrieve),
      stepTimeoutMs,
      `formStart(${formName})`,
    )) as SdkFormHandle;
  } catch (err) {
    session.reset();
    throw err instanceof Error ? err : new Error(describeError(err));
  }

  return {
    form: opened,
    messages,
    failure: () => failure,
    clearFailure: () => {
      failure = undefined;
    },
    setExpectedWarnings: (patterns: string[]) => {
      expectedWarnings = patterns;
    },
  };
}

async function safeCancel(proc: SdkProcHandle | undefined, timeoutMs: number): Promise<boolean> {
  if (!proc) return false;
  return withTimeout(
    Promise.resolve().then(() => proc.cancel()),
    timeoutMs,
    'proc.cancel',
  ).then(
    () => true,
    () => false,
  );
}

async function closeFormBounded(
  form: SdkFormHandle | undefined,
  endTimeoutMs: number,
  session: WebSdkSession,
): Promise<boolean> {
  if (!form) return false;
  try {
    await withTimeout(form.endCurrentForm(), endTimeoutMs, 'endCurrentForm');
    return false;
  } catch {
    session.reset();
    return true;
  }
}

/**
 * Download a `displayUrl` netfile inside the SDK worker using active session cookies.
 * Enforces same-origin host matching against the SDK login URL, HTTPS (unless explicitly relaxed
 * for localhost unit tests), `redirect: 'error'`, byte limits, and login-page HTML detection.
 */
export async function downloadNetfile(
  rawUrl: string,
  session: WebSdkSession,
  options: {
    maxBytes?: number;
    allowHttpForTests?: boolean;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    readCookie?: (name: string) => string | undefined;
  } = {},
): Promise<DownloadedNetfile> {
  const sdkOrigin = new URL(session.loginConfig.url);
  const resolved = new URL(rawUrl, sdkOrigin);
  if (resolved.host !== sdkOrigin.host) {
    throw new SdkContractError(
      'NETFILE_ORIGIN_MISMATCH',
      `Refusing netfile download from foreign host "${resolved.host}".`,
    );
  }
  if (!options.allowHttpForTests && resolved.protocol !== 'https:') {
    throw new SdkContractError(
      'NETFILE_INSECURE_SCHEME',
      `Refusing non-HTTPS netfile download (${resolved.protocol}).`,
    );
  }

  const readCookie = options.readCookie ?? webSdkCookie;
  const cookiePairs = ['PriUserV2', 'PriUser', 'Environment']
    .map((name) => {
      const val = readCookie(name);
      return val ? `${name}=${val}` : null;
    })
    .filter((v): v is string => v !== null);

  const maxBytes = options.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('Netfile download timed out')),
    options.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS,
  );
  timer.unref?.();

  try {
    const res = await (options.fetchImpl ?? fetch)(resolved.href, {
      method: 'GET',
      redirect: 'error',
      headers: cookiePairs.length > 0 ? { Cookie: cookiePairs.join('; ') } : undefined,
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new SdkContractError(
        'NETFILE_HTTP_ERROR',
        `Netfile download failed with HTTP ${res.status}.`,
      );
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    if (res.body) {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            void reader.cancel().catch(() => {});
            throw new SdkContractError(
              'NETFILE_TOO_LARGE',
              `Netfile exceeded max size of ${maxBytes} bytes.`,
            );
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    const buf = Buffer.concat(chunks, total);
    const contentType = res.headers.get('content-type') ?? 'application/octet-stream';

    // Detect Priority login-page fallback when cookies expired/missing.
    const headText = buf.subarray(0, 2048).toString('utf8');
    if (
      /text\/html/i.test(contentType) &&
      /(?:<input[^>]+type=["']password["']|priority.*login|signin|logon\.aspx)/i.test(headText)
    ) {
      throw new SdkContractError(
        'LOGIN_REDIRECT_DETECTED',
        'Netfile download returned a Priority login HTML page instead of the exported file.',
      );
    }

    return {
      url: resolved.href,
      contentType,
      byteLength: buf.byteLength,
      sha256: createHash('sha256').update(buf).digest('hex'),
      contentBase64: buf.toString('base64'),
    };
  } finally {
    clearTimeout(timer);
  }
}

function decodeDataUriNetfile(
  datauri: string,
  fallbackName: string,
  maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES,
): DownloadedNetfile {
  const comma = datauri.indexOf(',');
  if (comma < 0) {
    throw new SdkContractError('INVALID_DATAURI', 'Priority returned a malformed inline datauri.');
  }
  const header = datauri.slice(0, comma);
  const body = datauri.slice(comma + 1);
  const mimeMatch = /^data:([^;,]+)/i.exec(header);
  const contentType = mimeMatch?.[1]?.trim() || 'application/octet-stream';
  const isBase64 = /;base64/i.test(header);
  const buf = isBase64
    ? Buffer.from(body, 'base64')
    : Buffer.from(decodeURIComponent(body), 'utf8');
  if (buf.byteLength > maxBytes) {
    throw new SdkContractError(
      'NETFILE_TOO_LARGE',
      `Inline datauri exceeded max size of ${maxBytes} bytes.`,
    );
  }
  const headText = buf.subarray(0, 2048).toString('utf8');
  if (
    /text\/html/i.test(contentType) &&
    /(?:<input[^>]+type=["']password["']|priority.*login|signin|logon\.aspx)/i.test(headText)
  ) {
    throw new SdkContractError(
      'LOGIN_REDIRECT_DETECTED',
      'Inline datauri returned a Priority login HTML page instead of the exported file.',
    );
  }
  return {
    url: fallbackName,
    contentType,
    byteLength: buf.byteLength,
    sha256: createHash('sha256').update(buf).digest('hex'),
    contentBase64: buf.toString('base64'),
  };
}

function acceptsWarningPrompt(step: SdkProcStep, acceptWarnings: string[]): boolean {
  if (String(step.messagetype ?? '').toLowerCase() !== 'warning') return false;
  const text = String(step.message ?? '').trim();
  return text.length > 0 && acceptWarnings.some((p) => p.trim() === text);
}

function acceptsConfirmationPrompt(step: SdkProcStep, acceptConfirmations: string[]): boolean {
  const kind = String(step.messagetype ?? '').toLowerCase();
  if (kind !== 'confirmation' && kind !== 'question') return false;
  if (acceptConfirmations.length === 0) return false;
  const text = String(step.message ?? '')
    .trim()
    .toLowerCase();
  if (!text) return false;
  return acceptConfirmations.some((token) => {
    const t = token.trim().toLowerCase();
    return t.length > 0 && text.includes(t);
  });
}

/**
 * Drive a declarative Priority Web SDK procedure (`standalone` or form `activation`).
 * Never retries once `dispatched` flips to true. Marks `poisoned: true` if teardown hangs.
 */
export async function driveProcedure(
  session: WebSdkSession,
  contract: ProcedureContract,
  hooks: ExecuteSdkJobHooks = {},
): Promise<SdkJobResult> {
  const stepTimeoutMs = contract.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const endTimeoutMs = contract.endTimeoutMs ?? DEFAULT_END_TIMEOUT_MS;
  const maxSteps = contract.maxSteps ?? DEFAULT_MAX_STEPS;
  const acceptWarnings = contract.acceptWarnings ?? [];
  const acceptConfirmations = contract.acceptConfirmations ?? [];

  const result: SdkJobResult = {
    ok: false,
    dispatched: false,
    outcome: 'failed',
    steps: [],
    formMessages: [],
  };

  let opened: OpenedSdkForm | undefined;
  let current: SdkProcStep | undefined;
  let dialogCursor = 0;
  let optionCursor = 0;

  try {
    if (contract.kind === 'activation') {
      if (!contract.form || !contract.locate) {
        throw new SdkContractError(
          'INVALID_CONTRACT',
          'Activation procedure contract requires both form and locate.',
        );
      }
      opened = await openSdkForm(session, contract.form, 0, stepTimeoutMs);
      result.formMessages = opened.messages;
      const { form, failure } = opened;
      if (failure()) throw failure();

      const key = `${contract.name}.${contract.type ?? 'P'}`;
      const activation = form.activations?.[key];
      if (!activation) {
        throw new SdkContractError(
          'ACTIVATION_MISSING',
          `${key} is not an activation of ${contract.form} for this user.`,
        );
      }
      if (contract.requireForeground !== false && activation.background !== 0) {
        throw new SdkContractError(
          'ACTIVATION_BACKGROUND_UNEXPECTED',
          `Unexpected background activation metadata for ${key}.`,
        );
      }

      const { matches } = await locateSdkRows(form, contract.locate, { stepTimeoutMs, failure });
      const [index, row] = matches[0];
      result.matchedRowIndex = index;
      result.matchedRow = row;

      await withTimeout(form.setActiveRow(index), stepTimeoutMs, `setActiveRow(${index})`);
      if (failure()) throw failure();

      result.dispatched = true;
      hooks.onDispatched?.();
      const started = form.activateStart(contract.name, contract.type ?? 'P', () => {});
      current = await withTimeout(started, stepTimeoutMs, `activateStart(${contract.name})`).catch(
        (err) => {
          started.then((late) => safeCancel(late?.proc, endTimeoutMs)).catch(() => undefined);
          result.poisoned = true;
          throw err;
        },
      );
    } else {
      await session.ensureLogin();
      const procStart = session.sdk.procStart;
      if (!procStart) {
        throw new SdkContractError('SDK_NO_PROCSTART', 'Web SDK module does not expose procStart.');
      }
      result.dispatched = true;
      hooks.onDispatched?.();
      const started = procStart(
        contract.name,
        contract.type ?? 'P',
        () => {},
        session.company,
      ) as Promise<SdkProcStep>;
      current = await withTimeout(started, stepTimeoutMs, `procStart(${contract.name})`).catch(
        (err) => {
          started.then((late) => safeCancel(late?.proc, endTimeoutMs)).catch(() => undefined);
          result.poisoned = true;
          throw err;
        },
      );
    }

    for (let i = 0; i < maxSteps && current && current.type !== 'end'; i++) {
      const step: SdkProcStep = current;
      const trace = {
        type: step.type,
        messagetype: step.messagetype,
        message: step.message,
        action: '',
      };
      result.steps.push(trace);

      if (opened?.failure()) {
        trace.action = 'cancel (form message)';
        result.cancelConfirmed = await safeCancel(step.proc, endTimeoutMs);
        result.outcome = 'cancelled';
        if (!result.cancelConfirmed) result.poisoned = true;
        throw opened.failure();
      }

      if (step.type === 'message' && step.proc) {
        const kind = String(step.messagetype ?? '').toLowerCase();
        if (
          kind === 'information' ||
          acceptsWarningPrompt(step, acceptWarnings) ||
          acceptsConfirmationPrompt(step, acceptConfirmations)
        ) {
          trace.action =
            kind === 'information'
              ? 'message(1)'
              : kind === 'warning'
                ? 'message(1) [accepted warning]'
                : `message(1) [accepted ${kind}]`;
          current = await withTimeout(step.proc.message(1), stepTimeoutMs, 'proc.message');
          continue;
        }
        trace.action = 'cancel (unexpected message)';
        result.cancelConfirmed = await safeCancel(step.proc, endTimeoutMs);
        result.outcome = 'cancelled';
        if (!result.cancelConfirmed) result.poisoned = true;
        throw new SdkContractError(
          'UNEXPECTED_PROC_MESSAGE',
          `Unexpected ${kind || 'message'} from Priority: ${step.message ?? ''}`.trim(),
        );
      }

      if (step.type === 'inputFields' && step.proc?.inputFields) {
        const dialogContract = contract.inputDialogs?.[dialogCursor];
        if (!dialogContract) {
          trace.action = 'cancel (unexpected inputFields)';
          result.cancelConfirmed = await safeCancel(step.proc, endTimeoutMs);
          result.outcome = 'cancelled';
          if (!result.cancelConfirmed) result.poisoned = true;
          throw new SdkContractError(
            'UNEXPECTED_INPUT_DIALOG',
            `Priority opened unexpected inputFields dialog #${dialogCursor + 1}.`,
          );
        }
        dialogCursor++;
        let payload: { EditFields: import('./types.js').SdkEditField[] };
        try {
          payload = buildStrictInputFieldsPayload(step, dialogContract);
        } catch (err) {
          trace.action = `cancel (${err instanceof SdkContractError ? err.code : 'dialog-error'})`;
          result.cancelConfirmed = await safeCancel(step.proc, endTimeoutMs);
          result.outcome = 'cancelled';
          if (!result.cancelConfirmed) result.poisoned = true;
          throw err;
        }
        trace.action = `inputFields(1, ${payload.EditFields.length} field(s))`;
        current = await withTimeout(
          step.proc.inputFields(1, payload),
          stepTimeoutMs,
          'proc.inputFields',
        );
        continue;
      }

      if (step.type === 'inputOptions' && step.proc?.inputOptions) {
        const optContract = contract.inputOptions?.[optionCursor];
        if (!optContract) {
          trace.action = 'cancel (unexpected inputOptions)';
          result.cancelConfirmed = await safeCancel(step.proc, endTimeoutMs);
          result.outcome = 'cancelled';
          if (!result.cancelConfirmed) result.poisoned = true;
          throw new SdkContractError(
            'UNEXPECTED_INPUT_OPTIONS',
            `Priority opened unexpected inputOptions dialog #${optionCursor + 1}.`,
          );
        }
        optionCursor++;
        let choice: number;
        try {
          choice = resolveInputOptionChoice(step, optContract);
        } catch (err) {
          trace.action = `cancel (${err instanceof SdkContractError ? err.code : 'option-error'})`;
          result.cancelConfirmed = await safeCancel(step.proc, endTimeoutMs);
          result.outcome = 'cancelled';
          if (!result.cancelConfirmed) result.poisoned = true;
          throw err;
        }
        trace.action = `inputOptions(1, ${choice})`;
        current = await withTimeout(
          step.proc.inputOptions(1, choice),
          stepTimeoutMs,
          'proc.inputOptions',
        );
        continue;
      }

      if (step.type === 'reportOptions' && step.proc?.reportOptions) {
        if (!contract.acceptReportOptions && contract.reportFormat === undefined) {
          trace.action = 'cancel (unexpected reportOptions)';
          result.cancelConfirmed = await safeCancel(step.proc, endTimeoutMs);
          result.outcome = 'cancelled';
          if (!result.cancelConfirmed) result.poisoned = true;
          throw new SdkContractError(
            'UNEXPECTED_PROC_STEP',
            'Priority opened unexpected reportOptions dialog.',
          );
        }
        const fmtId = contract.reportFormat ?? step.formats?.[0]?.id ?? 1;
        trace.action = `reportOptions(1, ${fmtId})`;
        current = await withTimeout(
          step.proc.reportOptions(1, fmtId),
          stepTimeoutMs,
          'proc.reportOptions',
        );
        continue;
      }

      if (step.type === 'download' && step.proc?.continueProc) {
        if (contract.downloadDisplayUrl) {
          result.downloads ??= [];
          if (typeof step.datauri === 'string' && step.datauri.includes(',')) {
            result.downloads.push(
              decodeDataUriNetfile(
                step.datauri,
                step.filename || 'download.txt',
                contract.downloadDisplayUrl.maxBytes,
              ),
            );
            trace.action = 'download(datauri) + continueProc';
          } else if (typeof step.url === 'string' && step.url) {
            const downloaded = await downloadNetfile(step.url, session, {
              maxBytes: contract.downloadDisplayUrl.maxBytes,
              allowHttpForTests: contract.downloadDisplayUrl.allowHttpForTests,
              timeoutMs: stepTimeoutMs,
              fetchImpl: hooks.fetchImpl,
              readCookie: hooks.readCookie,
            });
            result.downloads.push(downloaded);
            trace.action = 'download(url) + continueProc';
          } else {
            trace.action = 'download(empty) + continueProc';
          }
        } else {
          trace.action = 'download(skipped) + continueProc';
        }
        current = await withTimeout(step.proc.continueProc(), stepTimeoutMs, 'proc.continueProc');
        continue;
      }

      if (step.type === 'displayUrl' && step.proc?.continueProc) {
        const entries: Array<{ url?: string; datauri?: string; filename?: string }> = [];
        if (
          (typeof step.url === 'string' && step.url) ||
          (typeof step.datauri === 'string' && step.datauri.includes(','))
        ) {
          entries.push({ url: step.url, datauri: step.datauri, filename: step.filename });
        }
        if (Array.isArray(step.Urls)) {
          for (const entry of step.Urls) {
            if (
              (typeof entry?.url === 'string' && entry.url) ||
              (typeof entry?.datauri === 'string' && entry.datauri.includes(','))
            ) {
              entries.push({ url: entry.url, datauri: entry.datauri, filename: entry.filename });
            }
          }
        }
        if (contract.downloadDisplayUrl && entries.length > 0) {
          result.downloads ??= [];
          for (let idx = 0; idx < entries.length; idx++) {
            const entry = entries[idx];
            if (entry.datauri?.includes(',')) {
              result.downloads.push(
                decodeDataUriNetfile(
                  entry.datauri,
                  entry.filename || `display-${idx + 1}.html`,
                  contract.downloadDisplayUrl.maxBytes,
                ),
              );
            } else if (entry.url) {
              const downloaded = await downloadNetfile(entry.url, session, {
                maxBytes: contract.downloadDisplayUrl.maxBytes,
                allowHttpForTests: contract.downloadDisplayUrl.allowHttpForTests,
                timeoutMs: stepTimeoutMs,
                fetchImpl: hooks.fetchImpl,
                readCookie: hooks.readCookie,
              });
              result.downloads.push(downloaded);
            }
          }
          trace.action = `displayUrl(downloaded ${entries.length}) + continueProc`;
        } else {
          trace.action = 'displayUrl(skipped) + continueProc';
        }
        current = await withTimeout(step.proc.continueProc(), stepTimeoutMs, 'proc.continueProc');
        continue;
      }

      trace.action = `cancel (unexpected step ${String(step.type)})`;
      result.cancelConfirmed = await safeCancel(step.proc, endTimeoutMs);
      result.outcome = 'cancelled';
      if (!result.cancelConfirmed) result.poisoned = true;
      throw new SdkContractError(
        'UNEXPECTED_PROC_STEP',
        `Unexpected Priority procedure step: ${String(step.type)}`,
      );
    }

    if (!current || current.type !== 'end') {
      result.cancelConfirmed = await safeCancel(current?.proc, endTimeoutMs);
      result.outcome = 'cancelled';
      if (!result.cancelConfirmed) result.poisoned = true;
      throw new SdkContractError(
        'PROC_MAX_STEPS',
        `Procedure did not end within ${maxSteps} steps.`,
      );
    }

    const endKind = String(current.messagetype ?? '').toLowerCase();
    result.steps.push({
      type: 'end',
      messagetype: current.messagetype,
      message: current.message,
      action: 'done',
    });
    result.outcome = endKind && endKind !== 'information' ? 'end-with-message' : 'end';
    if (result.outcome === 'end-with-message') {
      result.error = `end step carried a ${endKind}: ${current.message ?? ''}`.trim();
    } else {
      result.ok = true;
    }

    if (opened) {
      try {
        await withTimeout(opened.form.activateEnd(), endTimeoutMs, 'activateEnd');
      } catch {
        result.teardownTimedOut = true;
        result.poisoned = true;
        session.reset();
      }
      const late = opened.failure();
      if (late) {
        result.ok = false;
        result.error = `form message after procedure ended: ${late.message}`;
      }
    }

    return result;
  } catch (err) {
    if (err instanceof SdkContractError) result.errorCode = err.code;
    result.error = describeError(err);
    if (/timed out/i.test(result.error)) {
      result.poisoned = true;
      if (result.dispatched && current?.proc) {
        result.cancelConfirmed = await safeCancel(current.proc, endTimeoutMs);
      }
    }
    return result;
  } finally {
    const closeTimedOut = await closeFormBounded(opened?.form, endTimeoutMs, session);
    if (closeTimedOut) {
      result.teardownTimedOut = true;
      result.poisoned = true;
    }
  }
}

/** Declarative read-only SDK form reader with full multi-page pagination. */
export async function executeFormRead(
  session: WebSdkSession,
  contract: FormReadContract,
): Promise<SdkJobResult> {
  const stepTimeoutMs = contract.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const endTimeoutMs = contract.endTimeoutMs ?? DEFAULT_END_TIMEOUT_MS;
  const result: SdkJobResult = {
    ok: false,
    dispatched: false,
    outcome: 'failed',
    steps: [],
    formMessages: [],
  };
  let opened: OpenedSdkForm | undefined;
  let subform: SdkFormHandle | undefined;
  try {
    opened = await openSdkForm(session, contract.form, contract.autoRetrieve ?? 0, stepTimeoutMs);
    result.formMessages = opened.messages;
    const { form, failure } = opened;
    if (failure()) throw failure();

    if (contract.subform) {
      const { matches } = await locateSdkRows(form, contract.subform.parentLocate, {
        stepTimeoutMs,
        failure,
      });
      const [parentIdx, parentRow] = matches[0];
      result.matchedRowIndex = parentIdx;
      result.matchedRow = parentRow;
      await withTimeout(form.setActiveRow(parentIdx), stepTimeoutMs, 'setActiveRow');
      if (failure()) throw failure();
      if (!form.startSubForm) {
        throw new SdkContractError('SDK_NO_SUBFORM', 'Web SDK form does not expose startSubForm.');
      }
      subform = (await withTimeout(
        form.startSubForm(
          contract.subform.name,
          (msg) => {
            opened?.messages.push(msg);
            if (msg.type === 'information') subform?.infoMsgConfirm?.();
            if (msg.type === 'warning') subform?.warningConfirm?.(0);
          },
          null,
        ),
        stepTimeoutMs,
        `startSubForm(${contract.subform.name})`,
      )) as SdkFormHandle;
      if (contract.subform.filter?.length) {
        await withTimeout(
          subform.setSearchFilter({
            or: 0,
            ignorecase: 0,
            QueryValues: contract.subform.filter.map((c) => ({
              field: c.field,
              fromval: c.fromval,
              ...(c.toval !== undefined ? { toval: c.toval } : {}),
              op: c.op ?? '=',
            })),
          }),
          stepTimeoutMs,
          `setSearchFilter(${contract.subform.name})`,
        );
      }
      const subRows = await readAllFormRows(subform, contract.subform.name, {
        stepTimeoutMs,
        maxPages: contract.subform.maxPages,
        failure,
      });
      result.rows = subRows.map(([, r]) => r);
    } else {
      if (contract.filter?.length) {
        await withTimeout(
          form.setSearchFilter({
            or: contract.or ?? 0,
            ignorecase: contract.ignorecase ?? 0,
            QueryValues: contract.filter.map((c) => ({
              field: c.field,
              fromval: c.fromval,
              ...(c.toval !== undefined ? { toval: c.toval } : {}),
              op: c.op ?? '=',
            })),
          }),
          stepTimeoutMs,
          `setSearchFilter(${contract.form})`,
        );
        if (failure()) throw failure();
      }
      const rows = await readAllFormRows(form, contract.form, {
        stepTimeoutMs,
        maxPages: contract.maxPages,
        failure,
      });
      result.rows = rows.map(([, r]) => r);
    }

    result.ok = true;
    result.outcome = 'ok';
    return result;
  } catch (err) {
    if (err instanceof SdkContractError) result.errorCode = err.code;
    result.error = describeError(err);
    if (/timed out/i.test(result.error)) result.poisoned = true;
    return result;
  } finally {
    if (subform) {
      const subTimedOut = await closeFormBounded(subform, endTimeoutMs, session);
      if (subTimedOut) {
        result.teardownTimedOut = true;
        result.poisoned = true;
      }
    }
    const closeTimedOut = await closeFormBounded(opened?.form, endTimeoutMs, session);
    if (closeTimedOut) {
      result.teardownTimedOut = true;
      result.poisoned = true;
    }
  }
}

/** Declarative SDK form editor supporting narrow expected intermediate warning windows. */
export async function executeFormEdit(
  session: WebSdkSession,
  contract: FormEditContract,
  hooks: ExecuteSdkJobHooks = {},
): Promise<SdkJobResult> {
  const stepTimeoutMs = contract.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const endTimeoutMs = contract.endTimeoutMs ?? DEFAULT_END_TIMEOUT_MS;
  const result: SdkJobResult = {
    ok: false,
    dispatched: false,
    outcome: 'failed',
    steps: [],
    formMessages: [],
  };
  let opened: OpenedSdkForm | undefined;
  const subforms: SdkFormHandle[] = [];
  let currentExpectedWarnings: string[] = [];
  let subformFailure: Error | undefined;

  try {
    opened = await openSdkForm(session, contract.form, contract.autoRetrieve ?? 0, stepTimeoutMs);
    result.formMessages = opened.messages;
    let activeForm: SdkFormHandle = opened.form;
    const failure = () => subformFailure ?? opened?.failure();
    if (failure()) throw failure();

    for (const step of contract.steps) {
      currentExpectedWarnings = step.expectedIntermediateWarnings ?? [];
      opened.setExpectedWarnings(currentExpectedWarnings);
      try {
        if (step.action === 'locate') {
          if (!step.locate) {
            throw new SdkContractError('INVALID_CONTRACT', 'locate step requires locate spec.');
          }
          const { matches } = await locateSdkRows(activeForm, step.locate, {
            stepTimeoutMs,
            failure,
          });
          const [idx, row] = matches[0];
          result.matchedRowIndex = idx;
          result.matchedRow = row;
          await withTimeout(activeForm.setActiveRow(idx), stepTimeoutMs, `setActiveRow(${idx})`);
          if (failure()) throw failure();
          result.steps.push({ type: 'locate', action: `setActiveRow(${idx})` });
        } else if (step.action === 'setActiveRow') {
          if (typeof step.rowIndex !== 'number' || step.rowIndex < 1) {
            throw new SdkContractError(
              'INVALID_CONTRACT',
              'setActiveRow step requires positive rowIndex.',
            );
          }
          await withTimeout(
            activeForm.setActiveRow(step.rowIndex),
            stepTimeoutMs,
            `setActiveRow(${step.rowIndex})`,
          );
          if (failure()) throw failure();
          result.steps.push({ type: 'setActiveRow', action: `setActiveRow(${step.rowIndex})` });
        } else if (step.action === 'enterSubform') {
          if (!step.subform || !activeForm.startSubForm) {
            throw new SdkContractError('SDK_NO_SUBFORM', 'Cannot enter subform.');
          }
          const child = (await withTimeout(
            activeForm.startSubForm(
              step.subform,
              (msg) => {
                opened?.messages.push(msg);
                if (msg.type === 'information') {
                  child?.infoMsgConfirm?.();
                  return;
                }
                if (msg.type === 'warning') {
                  const text = String(msg.message ?? '').trim();
                  const allowed = currentExpectedWarnings.some(
                    (p) => p.trim() && text.includes(p.trim()),
                  );
                  if (allowed) {
                    child?.warningConfirm?.(1);
                    return;
                  }
                  child?.warningConfirm?.(0);
                }
                subformFailure = new Error(
                  `form message: ${msg.type ?? 'unknown'} ${msg.code ?? ''} ${msg.message ?? ''}`.trim(),
                );
              },
              null,
            ),
            stepTimeoutMs,
            `startSubForm(${step.subform})`,
          )) as SdkFormHandle;
          subforms.push(child);
          activeForm = child;
          result.steps.push({ type: 'enterSubform', action: step.subform });
        } else if (step.action === 'leaveSubform') {
          const closing = subforms.pop();
          if (!closing) {
            throw new SdkContractError('SDK_NO_SUBFORM', 'No active subform to leave.');
          }
          const t = await closeFormBounded(closing, endTimeoutMs, session);
          if (t) {
            result.teardownTimedOut = true;
            result.poisoned = true;
            throw new Error('Subform endCurrentForm timed out.');
          }
          activeForm = subforms.length > 0 ? subforms[subforms.length - 1] : opened.form;
          result.steps.push({ type: 'leaveSubform', action: 'leaveSubform' });
        } else if (step.action === 'activate') {
          if (!step.activationName) {
            throw new SdkContractError(
              'INVALID_CONTRACT',
              'activate step requires activationName.',
            );
          }
          const actType = step.activationType ?? 'P';
          const key = `${step.activationName}.${actType}`;
          const activation = activeForm.activations?.[key];
          if (!activation) {
            throw new SdkContractError(
              'ACTIVATION_MISSING',
              `${key} is not an activation of the active form for this user.`,
            );
          }
          if (step.requireForeground !== false && activation.background !== 0) {
            throw new SdkContractError(
              'ACTIVATION_BACKGROUND_UNEXPECTED',
              `Unexpected background activation metadata for ${key}.`,
            );
          }
          result.dispatched = true;
          hooks.onDispatched?.();
          const started = activeForm.activateStart(step.activationName, actType, () => {});
          let procStep = await withTimeout(
            started,
            stepTimeoutMs,
            `activateStart(${step.activationName})`,
          ).catch((err) => {
            started.then((late) => safeCancel(late?.proc, endTimeoutMs)).catch(() => undefined);
            result.poisoned = true;
            throw err;
          });
          const acceptWarnings = step.acceptWarnings ?? [];
          const acceptConfirmations = step.acceptConfirmations ?? [];
          for (let i = 0; i < DEFAULT_MAX_STEPS && procStep && procStep.type !== 'end'; i++) {
            const trace = {
              type: procStep.type,
              messagetype: procStep.messagetype,
              message: procStep.message,
              action: '',
            };
            result.steps.push(trace);
            if (procStep.type === 'message' && procStep.proc) {
              const kind = String(procStep.messagetype ?? '').toLowerCase();
              if (
                kind === 'information' ||
                acceptsWarningPrompt(procStep, acceptWarnings) ||
                acceptsConfirmationPrompt(procStep, acceptConfirmations)
              ) {
                trace.action =
                  kind === 'information' ? 'message(1)' : `message(1) [accepted ${kind}]`;
                procStep = await withTimeout(
                  procStep.proc.message(1),
                  stepTimeoutMs,
                  'proc.message',
                );
                continue;
              }
            }
            trace.action = 'cancel (unexpected activation step)';
            result.cancelConfirmed = await safeCancel(procStep.proc, endTimeoutMs);
            result.outcome = 'cancelled';
            if (!result.cancelConfirmed) result.poisoned = true;
            throw new SdkContractError(
              'UNEXPECTED_PROC_STEP',
              `Unexpected activation step in ${step.activationName}: ${String(procStep.type)} ${procStep.message ?? ''}`.trim(),
            );
          }
          if (!procStep || procStep.type !== 'end') {
            result.cancelConfirmed = await safeCancel(procStep?.proc, endTimeoutMs);
            result.outcome = 'cancelled';
            if (!result.cancelConfirmed) result.poisoned = true;
            throw new SdkContractError(
              'PROC_MAX_STEPS',
              `Activation ${step.activationName} did not end within ${DEFAULT_MAX_STEPS} steps.`,
            );
          }
          const endKind = String(procStep.messagetype ?? '').toLowerCase();
          if (endKind && endKind !== 'information') {
            throw new SdkContractError(
              'ACTIVATION_END_ERROR',
              `Activation ${step.activationName} ended with ${endKind}: ${procStep.message ?? ''}`.trim(),
            );
          }
          try {
            await withTimeout(activeForm.activateEnd(), endTimeoutMs, 'activateEnd');
          } catch {
            result.teardownTimedOut = true;
            result.poisoned = true;
            session.reset();
          }
          if (failure()) throw failure();
          result.steps.push({ type: 'activate', action: `${step.activationName}.${actType}` });
        } else if (step.action === 'newRow') {
          if (!activeForm.newRow) throw new SdkContractError('SDK_NO_NEWROW', 'newRow missing.');
          result.dispatched = true;
          hooks.onDispatched?.();
          await withTimeout(activeForm.newRow(), stepTimeoutMs, 'newRow');
          if (failure()) throw failure();
          result.steps.push({ type: 'newRow', action: 'newRow' });
        } else if (step.action === 'fieldUpdate') {
          if (!step.column || step.value === undefined || !activeForm.fieldUpdate) {
            throw new SdkContractError(
              'SDK_NO_FIELDUPDATE',
              'fieldUpdate requires column, value, and SDK fieldUpdate support.',
            );
          }
          result.dispatched = true;
          hooks.onDispatched?.();
          await withTimeout(
            activeForm.fieldUpdate(step.column, step.value),
            stepTimeoutMs,
            `fieldUpdate(${step.column})`,
          );
          if (failure()) throw failure();
          result.steps.push({ type: 'fieldUpdate', action: `${step.column}` });
        } else if (step.action === 'saveRow') {
          if (!activeForm.saveRow) throw new SdkContractError('SDK_NO_SAVEROW', 'saveRow missing.');
          result.dispatched = true;
          hooks.onDispatched?.();
          await withTimeout(activeForm.saveRow(0), stepTimeoutMs, 'saveRow');
          if (failure()) throw failure();
          result.steps.push({ type: 'saveRow', action: 'saveRow(0)' });
        } else if (step.action === 'delRow') {
          if (!activeForm.delRow) throw new SdkContractError('SDK_NO_DELROW', 'delRow missing.');
          result.dispatched = true;
          hooks.onDispatched?.();
          await withTimeout(activeForm.delRow(), stepTimeoutMs, 'delRow');
          if (failure()) throw failure();
          result.steps.push({ type: 'delRow', action: 'delRow' });
        }
      } finally {
        currentExpectedWarnings = [];
        opened.setExpectedWarnings([]);
      }
    }

    if (contract.readback) {
      const rows = await readAllFormRows(activeForm, contract.readback.formName, {
        stepTimeoutMs,
        maxPages: contract.readback.maxPages,
        failure,
      });
      result.rows = rows.map(([, r]) => r);
    }

    result.ok = true;
    result.outcome = 'ok';
    return result;
  } catch (err) {
    if (err instanceof SdkContractError) result.errorCode = err.code;
    result.error = describeError(err);
    if (/timed out/i.test(result.error)) result.poisoned = true;
    return result;
  } finally {
    for (const sf of [...subforms].reverse()) {
      const t = await closeFormBounded(sf, endTimeoutMs, session);
      if (t) {
        result.teardownTimedOut = true;
        result.poisoned = true;
      }
    }
    const closeTimedOut = await closeFormBounded(opened?.form, endTimeoutMs, session);
    if (closeTimedOut) {
      result.teardownTimedOut = true;
      result.poisoned = true;
    }
  }
}

export async function executeProbe(
  session: WebSdkSession,
  contract: SdkProbeContract,
): Promise<SdkJobResult> {
  const stepTimeoutMs = contract.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const endTimeoutMs = contract.endTimeoutMs ?? DEFAULT_END_TIMEOUT_MS;
  const result: SdkJobResult = {
    ok: false,
    dispatched: false,
    outcome: 'failed',
    steps: [],
    formMessages: [],
  };
  let opened: OpenedSdkForm | undefined;
  try {
    await session.ensureLogin();
    if (contract.form) {
      opened = await openSdkForm(session, contract.form, 0, stepTimeoutMs);
      result.formMessages = opened.messages;
      if (contract.locate) {
        const { matches } = await locateSdkRows(opened.form, contract.locate, {
          stepTimeoutMs,
          failure: opened.failure,
        });
        result.matchedRowIndex = matches[0]?.[0];
        result.matchedRow = matches[0]?.[1];
      }
    }
    result.ok = true;
    result.outcome = 'ok';
    return result;
  } catch (err) {
    if (err instanceof SdkContractError) result.errorCode = err.code;
    result.error = describeError(err);
    if (/timed out/i.test(result.error)) result.poisoned = true;
    return result;
  } finally {
    const closeTimedOut = await closeFormBounded(opened?.form, endTimeoutMs, session);
    if (closeTimedOut) {
      result.teardownTimedOut = true;
      result.poisoned = true;
    }
  }
}

/** Single entry point invoked inside the child worker (or directly in unit tests). */
export async function executeSdkJob(
  session: WebSdkSession,
  job: SdkWorkerJob,
  hooks: ExecuteSdkJobHooks = {},
): Promise<SdkJobResult> {
  switch (job.kind) {
    case 'procedure':
      return driveProcedure(session, job.contract, hooks);
    case 'form-read':
      return executeFormRead(session, job.contract);
    case 'form-edit':
      return executeFormEdit(session, job.contract, hooks);
    case 'probe':
      return executeProbe(session, job.contract);
  }
}
