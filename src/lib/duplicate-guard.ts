import type { PriorityClient } from '../client/priority-client.js';

interface GuardedFormSpec {
  counterpartyField: 'CUSTNAME' | 'SUPNAME';
  dateField: 'IVDATE' | 'CURDATE';
  docKeyField: 'IVNUM' | 'ORDNAME';
  amountFields: readonly ('TOTPRICE' | 'QPRICE')[];
  statusField: 'STATDES' | 'ORDSTATUSDES';
  lineSubform?: string;
}

const GUARDED_FORMS: Readonly<Record<string, GuardedFormSpec>> = {
  AINVOICES: {
    counterpartyField: 'CUSTNAME',
    dateField: 'IVDATE',
    docKeyField: 'IVNUM',
    amountFields: ['TOTPRICE', 'QPRICE'],
    statusField: 'STATDES',
    lineSubform: 'AINVOICEITEMS_SUBFORM',
  },
  CINVOICES: {
    counterpartyField: 'CUSTNAME',
    dateField: 'IVDATE',
    docKeyField: 'IVNUM',
    amountFields: ['TOTPRICE', 'QPRICE'],
    statusField: 'STATDES',
  },
  EINVOICES: {
    counterpartyField: 'CUSTNAME',
    dateField: 'IVDATE',
    docKeyField: 'IVNUM',
    amountFields: ['TOTPRICE', 'QPRICE'],
    statusField: 'STATDES',
    lineSubform: 'EINVOICEITEMS_SUBFORM',
  },
  TINVOICES: {
    counterpartyField: 'CUSTNAME',
    dateField: 'IVDATE',
    docKeyField: 'IVNUM',
    amountFields: ['TOTPRICE'],
    statusField: 'STATDES',
  },
  PINVOICES: {
    counterpartyField: 'SUPNAME',
    dateField: 'IVDATE',
    docKeyField: 'IVNUM',
    amountFields: ['TOTPRICE', 'QPRICE'],
    statusField: 'STATDES',
    lineSubform: 'PINVOICEITEMS_SUBFORM',
  },
  ORDERS: {
    counterpartyField: 'CUSTNAME',
    dateField: 'CURDATE',
    docKeyField: 'ORDNAME',
    amountFields: ['TOTPRICE', 'QPRICE'],
    statusField: 'ORDSTATUSDES',
    lineSubform: 'ORDERITEMS_SUBFORM',
  },
  PORDERS: {
    counterpartyField: 'SUPNAME',
    dateField: 'CURDATE',
    docKeyField: 'ORDNAME',
    amountFields: ['TOTPRICE', 'QPRICE'],
    statusField: 'ORDSTATUSDES',
    lineSubform: 'PORDERITEMS_SUBFORM',
  },
};

const CANCELLED_STATUSES = new Set([
  'מבוטלת',
  'מבוטל',
  'דחיית הזמנה',
  'cancelled',
  'canceled',
  'void',
]);

const AMOUNT_TOLERANCE = 0.05;

export interface DuplicateMatch {
  docKey: string;
  counterparty: string;
  date: string | null;
  booknum: string | null;
  amount: number | null;
  status: string | null;
}

export interface DuplicateCheckResult {
  duplicate: boolean;
  matchType?: 'booknum' | 'counterparty_date_amount';
  matches?: DuplicateMatch[];
  skippedReason?: string;
}

function escapeODataString(value: string): string {
  return value.replace(/'/g, "''");
}

function normalizeDate(value: unknown): string {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value.trim())) {
    return value.trim().slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

function isCancelled(row: Record<string, unknown>, statusField: string): boolean {
  const status = row[statusField];
  if (typeof status !== 'string') return false;
  return (
    CANCELLED_STATUSES.has(status.trim().toLowerCase()) || CANCELLED_STATUSES.has(status.trim())
  );
}

function extractBodyAmount(body: Record<string, unknown>, spec: GuardedFormSpec): number | null {
  for (const field of spec.amountFields) {
    const v = body[field];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  if (spec.lineSubform && Array.isArray(body[spec.lineSubform])) {
    const lines = body[spec.lineSubform] as unknown[];
    if (lines.length === 0) return null;
    let total = 0;
    for (const line of lines) {
      if (!line || typeof line !== 'object') return null;
      const rec = line as Record<string, unknown>;
      const qty =
        typeof rec.TQUANT === 'number'
          ? rec.TQUANT
          : typeof rec.QUANT === 'number'
            ? rec.QUANT
            : null;
      const price = typeof rec.PRICE === 'number' ? rec.PRICE : null;
      if (qty === null || price === null) return null;
      total += qty * price;
    }
    return Math.round(total * 100) / 100;
  }
  return null;
}

function toDuplicateMatch(row: Record<string, unknown>, spec: GuardedFormSpec): DuplicateMatch {
  const docKey = String(row[spec.docKeyField] ?? '');
  const counterparty = String(row[spec.counterpartyField] ?? '');
  const dateRaw = row[spec.dateField];
  const date = typeof dateRaw === 'string' ? dateRaw.slice(0, 10) : null;
  const booknum = typeof row.BOOKNUM === 'string' && row.BOOKNUM.trim() ? row.BOOKNUM.trim() : null;
  let amount: number | null = null;
  for (const field of spec.amountFields) {
    if (typeof row[field] === 'number' && Number.isFinite(row[field] as number)) {
      amount = row[field] as number;
      break;
    }
  }
  const status =
    typeof row[spec.statusField] === 'string' ? (row[spec.statusField] as string) : null;
  return { docKey, counterparty, date, booknum, amount, status };
}

/**
 * Live pre-create duplicate check against Priority ERP for financial/document forms.
 * Checks BOOKNUM first (strong identity), then same counterparty + date + amount (±0.05).
 * Never mutates; skips gracefully if the backing client does not support list queries.
 */
export async function checkDuplicateBeforeCreate(
  client: PriorityClient,
  form: string,
  body: Record<string, unknown>,
): Promise<DuplicateCheckResult> {
  const spec = GUARDED_FORMS[form.toUpperCase()];
  if (!spec) return { duplicate: false };

  const counterpartyRaw = body[spec.counterpartyField];
  const counterparty = typeof counterpartyRaw === 'string' ? counterpartyRaw.trim() : '';
  if (!counterparty) return { duplicate: false };

  if (typeof client.list !== 'function') {
    return { duplicate: false, skippedReason: 'client.list unavailable' };
  }

  const selectFields = [
    spec.docKeyField,
    spec.counterpartyField,
    spec.dateField,
    'BOOKNUM',
    ...spec.amountFields,
    spec.statusField,
  ].join(',');

  const safeCp = escapeODataString(counterparty);
  const rawBooknum = typeof body.BOOKNUM === 'string' ? body.BOOKNUM.trim() : '';
  const hasBooknum = rawBooknum.length > 0 && rawBooknum !== '-';

  // 1. Strong duplicate check: counterparty + BOOKNUM
  if (hasBooknum) {
    const safeBooknum = escapeODataString(rawBooknum);
    const filter = `${spec.counterpartyField} eq '${safeCp}' and BOOKNUM eq '${safeBooknum}'`;
    const query = `?$filter=${encodeURIComponent(filter)}&$select=${selectFields}&$top=5`;
    try {
      const res = await client.list(form, query, { cache: false });
      const rows = (res?.value ?? []) as Record<string, unknown>[];
      const active = rows.filter((r) => !isCancelled(r, spec.statusField));
      if (active.length > 0) {
        return {
          duplicate: true,
          matchType: 'booknum',
          matches: active.map((r) => toDuplicateMatch(r, spec)),
        };
      }
    } catch (err) {
      return {
        duplicate: false,
        skippedReason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // 2. Content duplicate check: counterparty + same date + matching amount (±0.05)
  const targetAmount = extractBodyAmount(body, spec);
  if (targetAmount === null || targetAmount === 0) {
    return { duplicate: false };
  }

  const day = normalizeDate(body[spec.dateField]);
  const filter = `${spec.counterpartyField} eq '${safeCp}' and ${spec.dateField} ge ${day}T00:00:00Z and ${spec.dateField} le ${day}T23:59:59Z`;
  const query = `?$filter=${encodeURIComponent(filter)}&$select=${selectFields}&$top=25`;
  try {
    const res = await client.list(form, query, { cache: false });
    const rows = (res?.value ?? []) as Record<string, unknown>[];
    const matching = rows.filter((r) => {
      if (isCancelled(r, spec.statusField)) return false;
      return spec.amountFields.some((f) => {
        const val = r[f];
        return typeof val === 'number' && Math.abs(val - targetAmount) <= AMOUNT_TOLERANCE;
      });
    });
    if (matching.length > 0) {
      return {
        duplicate: true,
        matchType: 'counterparty_date_amount',
        matches: matching.map((r) => toDuplicateMatch(r, spec)),
      };
    }
  } catch (err) {
    return {
      duplicate: false,
      skippedReason: err instanceof Error ? err.message : String(err),
    };
  }

  return { duplicate: false };
}
