import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { Config } from '../config.js';

export interface WriteAuditEntry {
  ts: string;
  actor: string;
  requestId: string;
  traceId: string;
  tool: string;
  form: string | null;
  dryRun: boolean;
  outcome: 'ok' | 'error' | 'cancelled' | 'incomplete' | 'blocked';
  status: string | null;
  docNum: string | null;
  counterparty: string | null;
  amount: number | null;
  booknum: string | null;
  duplicateBlocked: boolean;
  durationMs: number;
  error: string | null;
}

const TOOL_DEFAULT_FORM: Readonly<Record<string, string>> = {
  priority_create_invoice: 'AINVOICES',
  priority_create_credit_memo: 'AINVOICES',
  priority_close_invoice: 'AINVOICES',
  priority_create_order: 'ORDERS',
  priority_update_order: 'ORDERS',
  priority_cancel_order: 'ORDERS',
  priority_confirm_order: 'ORDERS',
  priority_create_purchase_order: 'PORDERS',
  priority_create_customer: 'CUSTOMERS',
  priority_update_customer: 'CUSTOMERS',
  priority_create_activity: 'DOCUMENTS_A',
  priority_schedule_followup: 'DOCUMENTS_A',
  impfile_open: 'IMPFILES',
  impfile_update: 'IMPFILES',
  impfile_close: 'IMPFILES',
  impfile_reopen: 'IMPFILES',
  impfile_close_run: 'IMPFILES',
  pinvoice_create: 'PINVOICES',
  pinvoice_set_declaration: 'PINVOICES',
  bonded_receipt: 'DOCUMENTS_P',
  bonded_receipt_finalize: 'DOCUMENTS_P',
  bonded_release_draft: 'DOCUMENTS_P',
  bonded_release_finalize: 'DOCUMENTS_P',
  acct_ap_invoice_draft: 'PINVOICES',
  acct_ar_receipt_draft: 'TINVOICES',
  acct_ar_receipt_close: 'TINVOICES',
  acct_ap_payment_draft: 'TINVOICES',
  acct_ap_payment_close: 'TINVOICES',
  acct_je_draft: 'FNCTRANS',
  acct_je_post: 'FNCTRANS',
  acct_je_reverse: 'FNCTRANS',
};

const DOC_KEY_FIELDS = ['IVNUM', 'ORDNAME', 'DOCNO', 'FNCNUM', 'IMPFILE', 'CUSTNAME', 'SUPNAME'];

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function pickString(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | null {
  if (!obj) return null;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 128);
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return null;
}

function pickNumber(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): number | null {
  if (!obj) return null;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v * 100) / 100;
  }
  return null;
}

function computeLineAmount(args: Record<string, unknown> | undefined): number | null {
  if (!args) return null;
  const items = Array.isArray(args.items) ? args.items : undefined;
  if (!items || items.length === 0) return null;
  let sum = 0;
  for (const item of items) {
    const rec = asRecord(item);
    if (!rec || typeof rec.quantity !== 'number' || typeof rec.price !== 'number') return null;
    sum += rec.quantity * rec.price;
  }
  return Math.round(sum * 100) / 100;
}

export function isDryRunCall(toolName: string, rawArgs: unknown): boolean {
  const args = asRecord(rawArgs);
  if (!args) return false;
  if (typeof args.dryRun === 'boolean') return args.dryRun;
  if (typeof args.confirm === 'boolean') return !args.confirm;
  if (
    toolName === 'priority_create_record' ||
    toolName === 'priority_update_record' ||
    toolName === 'priority_add_line' ||
    toolName === 'priority_update_line' ||
    toolName === 'priority_delete_line'
  ) {
    return args.confirm !== true;
  }
  return false;
}

export function extractWriteAuditEntry(params: {
  actor: string;
  requestId: string;
  traceId: string;
  tool: string;
  rawArgs: unknown;
  payload: unknown;
  outcome: WriteAuditEntry['outcome'];
  durationMs: number;
  error?: unknown;
}): WriteAuditEntry {
  const args = asRecord(params.rawArgs);
  const dataArg = asRecord(args?.data);
  const payload = asRecord(params.payload);
  const innerResult =
    asRecord(payload?.result) ??
    asRecord(payload?.invoice) ??
    asRecord(payload?.order) ??
    asRecord(payload?.creditMemo) ??
    asRecord(payload?.customer);

  const form =
    pickString(args, ['form']) ??
    pickString(payload, ['form']) ??
    TOOL_DEFAULT_FORM[params.tool] ??
    null;

  const dryRun =
    typeof payload?.dryRun === 'boolean'
      ? payload.dryRun
      : payload?.status === 'preview'
        ? true
        : isDryRunCall(params.tool, params.rawArgs);

  const duplicateBlocked =
    payload?.duplicateDetected === true || payload?.status === 'duplicate_blocked';

  const status = duplicateBlocked
    ? 'duplicate_blocked'
    : (pickString(payload, ['status']) ?? (dryRun ? 'preview' : null));

  const docNum =
    pickString(innerResult, DOC_KEY_FIELDS) ??
    pickString(payload, [
      'docNum',
      'documentNumber',
      'orderNumber',
      'invoiceNumber',
      ...DOC_KEY_FIELDS,
    ]) ??
    pickString(args, ['invoiceNumber', 'orderNumber', 'documentNumber', 'impfile', 'key']);

  const counterparty =
    pickString(innerResult, ['CUSTNAME', 'SUPNAME']) ??
    pickString(dataArg, ['CUSTNAME', 'SUPNAME']) ??
    pickString(args, ['customerId', 'supplierId', 'custname', 'supname']);

  const amount =
    pickNumber(innerResult, ['TOTPRICE', 'QPRICE', 'SUM1']) ??
    pickNumber(dataArg, ['TOTPRICE', 'QPRICE']) ??
    pickNumber(args, ['amount', 'total']) ??
    computeLineAmount(args);

  const booknum =
    pickString(innerResult, ['BOOKNUM']) ??
    pickString(dataArg, ['BOOKNUM']) ??
    pickString(args, ['booknum', 'reference', 'originalInvoice']);

  let errorStr: string | null = null;
  if (params.error !== undefined && params.error !== null) {
    errorStr = params.error instanceof Error ? params.error.message : String(params.error);
  } else if (typeof payload?.error === 'string') {
    errorStr = payload.error;
  } else if (duplicateBlocked) {
    const ver = asRecord(payload?.verification);
    errorStr = typeof ver?.reason === 'string' ? ver.reason : 'Duplicate document detected';
  }
  if (errorStr && errorStr.length > 300) errorStr = `${errorStr.slice(0, 297)}...`;

  return {
    ts: new Date().toISOString(),
    actor: params.actor,
    requestId: params.requestId,
    traceId: params.traceId,
    tool: params.tool,
    form,
    dryRun,
    outcome: duplicateBlocked ? 'blocked' : params.outcome,
    status,
    docNum,
    counterparty,
    amount,
    booknum,
    duplicateBlocked,
    durationMs: Math.round(params.durationMs),
    error: errorStr,
  };
}

/** Resolve the unified writes.jsonl path. Disabled in test runs unless explicitly configured. */
export function resolveWriteAuditPath(
  config: Config,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const configured = config.priorityWriteAuditLog?.trim();
  if (configured) {
    const lower = configured.toLowerCase();
    if (lower === 'off' || lower === 'none' || lower === 'false') return null;
    return resolve(configured);
  }
  if (env.VITEST || env.NODE_ENV === 'test') return null;
  return resolve(new URL('../../output/writes.jsonl', import.meta.url).pathname);
}

/** Append one audit line to writes.jsonl (0600 file, 0700 parent dir). Never throws. */
export async function appendWriteAudit(filePath: string, entry: WriteAuditEntry): Promise<void> {
  try {
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    await appendFile(filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Audit I/O errors must never mask or lose a committed ERP result.
  }
}
