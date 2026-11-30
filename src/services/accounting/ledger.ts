import type { PriorityClient } from '../../client/priority-client.js';
import { formatCents } from '../../lib/accounting/money.js';
import {
  classifyODataError,
  extractIsoDate,
  fetchAllSubformPages,
  fieldCents,
  odataDateLiteral,
} from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';

/**
 * `acct_ledger` — multi-year GL / sub-ledger reader for any account (`ACCOUNTS('<accName>')`).
 *
 * CRITICAL Priority rule:
 *  - Uses `ACCFNCITEMS2_SUBFORM` (all years) — NEVER `ACCFNCITEMS_SUBFORM` (current year only!).
 *  - `open` -> `ARFNCITEMS3_SUBFORM`
 *  - `reconciled` -> `ARFNCITEMS4_SUBFORM`
 *  - `monthlyBalances` -> `FNCBAL_SUBFORM` (fallback `FNCBAL2_SUBFORM`)
 */

export type LedgerView = 'all' | 'open' | 'reconciled' | 'monthlyBalances';

export interface LedgerInput {
  accName: string;
  view?: LedgerView;
  fromDate?: string;
  toDate?: string;
  includeFx?: boolean;
  maxPages?: number;
}

const LEDGER_MONEY_FIELDS = new Set([
  'DEBIT',
  'CREDIT',
  'DEBIT1',
  'CREDIT1',
  'DEBIT2',
  'CREDIT2',
  'DEBIT3',
  'CREDIT3',
  'DEBIT5',
  'CREDIT5',
  'BALANCE',
  'BALANCE1',
  'BALANCE2',
  'SUM',
  'SUM1',
]);

export async function runAccountLedger(
  client: PriorityClient,
  input: LedgerInput,
  now = Date.now(),
): Promise<AccountingOutcome> {
  const accName = input.accName.trim();
  const view: LedgerView = input.view ?? 'open';
  const warnings: string[] = [];

  const subformCandidates: Record<LedgerView, string[]> = {
    all: ['ACCFNCITEMS2_SUBFORM'],
    open: ['ARFNCITEMS3_SUBFORM', 'ACCFNCITEMS2_SUBFORM'],
    reconciled: ['ARFNCITEMS4_SUBFORM'],
    monthlyBalances: ['FNCBAL_SUBFORM', 'FNCBAL2_SUBFORM'],
  };

  const filters: string[] = [];
  if (view !== 'monthlyBalances') {
    if (input.fromDate) filters.push(`BALDATE ge ${odataDateLiteral(input.fromDate)}`);
    if (input.toDate) filters.push(`BALDATE le ${odataDateLiteral(input.toDate)}`);
  }

  let subformUsed = subformCandidates[view][0];
  let result: Awaited<ReturnType<typeof fetchAllSubformPages<Record<string, unknown>>>> | null =
    null;
  let lastErr: unknown;

  for (const candidate of subformCandidates[view]) {
    try {
      const extraFilter =
        view === 'open' && candidate === 'ACCFNCITEMS2_SUBFORM'
          ? [...filters, 'RECONNUM eq 0']
          : filters;
      result = await fetchAllSubformPages<Record<string, unknown>>(
        client,
        'ACCOUNTS',
        accName,
        candidate,
        {
          filter: extraFilter.length ? extraFilter.join(' and ') : undefined,
          moneyFields: LEDGER_MONEY_FIELDS,
          maxPages: input.maxPages ?? 30,
          cache: false,
        },
      );
      subformUsed = candidate;
      if (candidate !== subformCandidates[view][0]) {
        warnings.push(
          `Primary subform ${subformCandidates[view][0]} unavailable; fell back to ${candidate}.`,
        );
      }
      break;
    } catch (err) {
      lastErr = err;
    }
  }

  if (!result) {
    const c = classifyODataError(`ACCOUNTS/${subformUsed}`, lastErr);
    return {
      status: 'incomplete',
      step: 'acct_ledger',
      verified: false,
      completeness: {
        complete: false,
        source: `ACCOUNTS('${accName}')/${subformUsed}`,
        observedAt: new Date(now).toISOString(),
      },
      nextAction: c.kind === 'api-flag-off' ? 'admin-config' : 'retry-read',
      refusal: {
        code: c.kind === 'api-flag-off' ? 'API_FLAG_OFF' : 'LEDGER_READ_FAILED',
        detail: c.detail,
      },
    };
  }

  warnings.push(...result.warnings);

  if (view === 'monthlyBalances') {
    const rows = result.rows.map((r) => ({
      balDate: extractIsoDate(r.BALDATE ?? r.CURDATE ?? r.FROMDATE),
      period: r.PERIOD ?? r.MONTH ?? r.YEAR ?? null,
      debit: formatCents(fieldCents(r.DEBIT1 ?? r.DEBIT, warnings)),
      credit: formatCents(fieldCents(r.CREDIT1 ?? r.CREDIT, warnings)),
      balance: formatCents(fieldCents(r.BALANCE1 ?? r.BALANCE ?? r.SUM1 ?? r.SUM, warnings)),
      currency: r.CODE ?? null,
    }));
    return {
      status: result.complete ? 'done' : 'incomplete',
      step: 'acct_ledger',
      verified: result.complete,
      counts: { rows: rows.length },
      completeness: {
        complete: result.complete,
        source: `ACCOUNTS('${accName}')/${subformUsed}`,
        observedAt: result.observedAt,
      },
      nextAction: result.complete ? 'none' : 'retry-read',
      ...(warnings.length ? { warnings } : {}),
      accName,
      view,
      rows,
    };
  }

  let totalDebit = 0n;
  let totalCredit = 0n;
  const fxTotals = new Map<string, { debit: bigint; credit: bigint }>();

  const rows = result.rows.map((r) => {
    const debitCents = fieldCents(r.DEBIT1 ?? r.DEBIT, warnings);
    const creditCents = fieldCents(r.CREDIT1 ?? r.CREDIT, warnings);
    totalDebit += debitCents;
    totalCredit += creditCents;

    let fxPart: Record<string, unknown> = {};
    if (input.includeFx) {
      const fxCurrency = String(r.CODE3 ?? r.CODE5 ?? r.CODE ?? '').trim();
      const fxDebit = fieldCents(r.DEBIT5 ?? r.DEBIT3 ?? r.DEBIT2, warnings);
      const fxCredit = fieldCents(r.CREDIT5 ?? r.CREDIT3 ?? r.CREDIT2, warnings);
      if (fxCurrency && (fxDebit !== 0n || fxCredit !== 0n)) {
        const cur = fxTotals.get(fxCurrency) ?? { debit: 0n, credit: 0n };
        cur.debit += fxDebit;
        cur.credit += fxCredit;
        fxTotals.set(fxCurrency, cur);
      }
      fxPart = {
        fxCurrency: fxCurrency || null,
        fxDebit: formatCents(fxDebit),
        fxCredit: formatCents(fxCredit),
      };
    }

    return {
      fncnum: String(r.FNCNUM ?? ''),
      kline: r.KLINE ?? null,
      balDate: extractIsoDate(r.BALDATE ?? r.CURDATE ?? r.FNCDATE),
      curDate: extractIsoDate(r.CURDATE),
      debit: formatCents(debitCents),
      credit: formatCents(creditCents),
      fncRef: r.FNCREF ?? null,
      fncIRef1: r.FNCIREF1 ?? null,
      ivnum: r.IVNUM ?? null,
      booknum: r.BOOKNUM ?? null,
      details: r.DETAILS ?? null,
      reconNum: Number(r.RECONNUM ?? 0),
      ...fxPart,
    };
  });

  const totals: Record<string, unknown> = {
    totalDebit: formatCents(totalDebit),
    totalCredit: formatCents(totalCredit),
    netDebitMinusCredit: formatCents(totalDebit - totalCredit),
  };
  if (input.includeFx && fxTotals.size > 0) {
    totals.fxByCurrency = Object.fromEntries(
      [...fxTotals.entries()].map(([cur, v]) => [
        cur,
        {
          debit: formatCents(v.debit),
          credit: formatCents(v.credit),
          net: formatCents(v.debit - v.credit),
        },
      ]),
    );
  }

  return {
    status: result.complete ? 'done' : 'incomplete',
    step: 'acct_ledger',
    verified: result.complete,
    totals,
    counts: { rows: rows.length },
    completeness: {
      complete: result.complete,
      source: `ACCOUNTS('${accName}')/${subformUsed}`,
      observedAt: result.observedAt,
    },
    nextAction: result.complete ? 'none' : 'retry-read',
    ...(warnings.length ? { warnings } : {}),
    accName,
    view,
    rows,
  };
}
