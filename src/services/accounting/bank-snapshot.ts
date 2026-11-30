import type { PriorityClient } from '../../client/priority-client.js';
import {
  type BankPageEquationResult,
  type OpenBankItemForMatch,
  type OpenBookItemForMatch,
  findExactMatchCandidates,
  verifyBankPageChain,
  verifyBankPageEquation,
} from '../../lib/accounting/math/bank.js';
import { formatCents } from '../../lib/accounting/money.js';
import {
  classifyODataError,
  extractIsoDate,
  fetchAllODataPages,
  fetchAllSubformPages,
  fieldCents,
  odataDateLiteral,
} from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { escapeODataString } from '../../lib/sanitize.js';

/**
 * `acct_bank_snapshot` — unified read-only snapshot for ONE bank or credit-card cashbook.
 *
 * Guarantees:
 *  - Exact integer-cent (`bigint`) page balance equations (`OPENBAL + ΣCREDIT - ΣDEBIT == CLOSEBAL`)
 *    and page chain continuity (`OPENBAL(n) == CLOSEBAL(n-1)`).
 *  - Strict ascending `KLINE` pagination on `BANKLINES_SUBFORM`.
 *  - Multi-year open book items via `ARFNCITEMS3_SUBFORM` / `ACCFNCITEMS2_SUBFORM`
 *    (NEVER `ACCFNCITEMS_SUBFORM`, which silently drops prior years!).
 *  - Totals are computed BEFORE 24KB serialization so exact figures survive display trimming.
 */

export type BankSnapshotSection =
  | 'pages'
  | 'unreconciledBank'
  | 'openBooks'
  | 'reconciledSummary'
  | 'candidates';

export interface BankSnapshotInput {
  cashName: string;
  year?: number;
  fromDate?: string;
  toDate?: string;
  sections?: BankSnapshotSection[];
  maxPages?: number;
}

const BANK_MONEY_FIELDS = new Set(['OPENBAL', 'CLOSEBAL', 'DEBIT', 'CREDIT']);
const BOOK_MONEY_FIELDS = new Set([
  'DEBIT',
  'CREDIT',
  'DEBIT1',
  'CREDIT1',
  'DEBIT5',
  'CREDIT5',
  'BALANCE',
  'BALANCE1',
]);

export async function runBankSnapshot(
  client: PriorityClient,
  input: BankSnapshotInput,
  now = Date.now(),
): Promise<AccountingOutcome> {
  const cashName = input.cashName.trim();
  const escapedCash = escapeODataString(cashName);
  const requested = new Set<BankSnapshotSection>(
    input.sections?.length
      ? input.sections
      : ['pages', 'unreconciledBank', 'openBooks', 'reconciledSummary'],
  );
  // Candidates require both open bank lines and open book lines.
  const needUnreconciled = requested.has('unreconciledBank') || requested.has('candidates');
  const needOpenBooks = requested.has('openBooks') || requested.has('candidates');

  const warnings: string[] = [];
  const counts: Record<string, number> = {};
  const totals: Record<string, unknown> = {};
  const payload: Record<string, unknown> = { cashName };
  let allComplete = true;

  // 1. Resolve cashbook identity (internal CASH id + GL ACCNAME)
  let cashId: number | null = null;
  let accName: string | null = null;
  let currency: string | null = null;

  try {
    const cb = await fetchAllODataPages<Record<string, unknown>>(client, 'CASH_BANKS', {
      filter: `CASHNAME eq '${escapedCash}'`,
      maxPages: 2,
      cache: false,
    });
    if (cb.rows[0]) {
      cashId =
        typeof cb.rows[0].CASH === 'number'
          ? cb.rows[0].CASH
          : Number(cb.rows[0].CASH ?? Number.NaN);
      if (!Number.isFinite(cashId)) cashId = null;
      if (cb.rows[0].ACCNAME) accName = String(cb.rows[0].ACCNAME).trim();
      if (cb.rows[0].CODE) currency = String(cb.rows[0].CODE).trim();
    }
  } catch (err) {
    warnings.push(`CASH_BANKS lookup skipped (${classifyODataError('CASH_BANKS', err).detail}).`);
  }

  try {
    const accts = await fetchAllODataPages<Record<string, unknown>>(client, 'ACCOUNTS', {
      filter: `CASHNAME eq '${escapedCash}'`,
      select: ['ACCNAME', 'ACCDES', 'CASHNAME', 'CODE', 'BALANCE1'],
      moneyFields: new Set(['BALANCE1']),
      maxPages: 2,
      cache: false,
    });
    if (accts.rows[0]) {
      accName ??= String(accts.rows[0].ACCNAME ?? '').trim() || null;
      currency ??= accts.rows[0].CODE ? String(accts.rows[0].CODE).trim() : null;
      totals.glCurrentBalance = formatCents(fieldCents(accts.rows[0].BALANCE1, warnings));
    }
  } catch (err) {
    warnings.push(`ACCOUNTS lookup failed (${classifyODataError('ACCOUNTS', err).detail}).`);
  }

  payload.identity = { cashName, cashId, accName, currency };

  // 2. Pages + balance equations + chain check
  if (requested.has('pages')) {
    const filters = [`CASHNAME eq '${escapedCash}'`];
    if (input.year) filters.push(`BPYEAR eq '${input.year}'`);
    try {
      const pagesRes = await fetchAllODataPages<Record<string, unknown>>(client, 'BANKPAGES', {
        filter: filters.join(' and '),
        orderBy: [
          { field: 'BPYEAR', dir: 'asc' },
          { field: 'BPNUM', dir: 'asc' },
        ],
        moneyFields: BANK_MONEY_FIELDS,
        maxPages: input.maxPages ?? 20,
        cache: false,
      });
      warnings.push(...pagesRes.warnings);
      if (!pagesRes.complete) allComplete = false;

      const pageChecks: BankPageEquationResult[] = [];
      const chainInputs: Array<{
        bpYear: string;
        bpNum: number;
        openBalCents: bigint;
        closeBalCents: bigint;
      }> = [];

      for (const p of pagesRes.rows) {
        const bpYear = String(p.BPYEAR ?? '').trim();
        const bpNum = Number(p.BPNUM ?? 0);
        const pageCash =
          typeof p.CASH === 'number' ? p.CASH : (cashId ?? Number(p.CASH ?? Number.NaN));
        const openBalCents = fieldCents(p.OPENBAL, warnings);
        const closeBalCents = fieldCents(p.CLOSEBAL, warnings);
        chainInputs.push({ bpYear, bpNum, openBalCents, closeBalCents });

        let lines: Array<{ debitCents: bigint; creditCents: bigint }> = [];
        if (bpYear && Number.isFinite(pageCash) && Number.isFinite(bpNum)) {
          const linesRes = await fetchAllSubformPages<Record<string, unknown>>(
            client,
            'BANKPAGES',
            { BPYEAR: bpYear, CASH: pageCash, BPNUM: bpNum },
            'BANKLINES_SUBFORM',
            {
              orderBy: [{ field: 'KLINE', dir: 'asc' }],
              strictAscendingKey: 'KLINE',
              moneyFields: BANK_MONEY_FIELDS,
              maxPages: input.maxPages ?? 20,
              cache: false,
            },
          );
          warnings.push(...linesRes.warnings);
          if (!linesRes.complete) allComplete = false;
          lines = linesRes.rows.map((l) => ({
            debitCents: fieldCents(l.DEBIT, warnings),
            creditCents: fieldCents(l.CREDIT, warnings),
          }));
        } else {
          allComplete = false;
          warnings.push(
            `Skipped BANKLINES_SUBFORM for page (${bpYear}/${bpNum}): missing composite key.`,
          );
        }

        pageChecks.push(
          verifyBankPageEquation({
            bpYear,
            bpNum,
            bpNumA: p.BPNUMA ? String(p.BPNUMA) : undefined,
            curDate: extractIsoDate(p.CURDATE),
            openBalCents,
            closeBalCents,
            lines,
          }),
        );
      }

      const chain = verifyBankPageChain(chainInputs);
      const unbalancedCount = pageChecks.filter((c) => !c.balanced).length;
      counts.pages = pageChecks.length;
      counts.unbalancedPages = unbalancedCount;
      counts.chainBreaks = chain.breaks.length;
      if (unbalancedCount > 0) {
        warnings.push(`${unbalancedCount} bank page(s) fail OPENBAL + CREDIT - DEBIT == CLOSEBAL.`);
      }
      if (!chain.intact) {
        warnings.push(
          `${chain.breaks.length} balance chain break(s) detected between consecutive pages.`,
        );
      }
      payload.pages = pageChecks.map(({ diffCents: _omit, ...rest }) => rest);
      payload.pageChain = {
        intact: chain.intact,
        breaks: chain.breaks.map(({ diffCents: _omit, ...rest }) => rest),
      };
    } catch (err) {
      allComplete = false;
      const c = classifyODataError('BANKPAGES', err);
      warnings.push(`BANKPAGES section failed: ${c.detail}`);
    }
  }

  // 3. Unreconciled bank lines (`BANKLINESA`, ERECONNUM eq 0)
  const openBankForMatch: OpenBankItemForMatch[] = [];
  if (needUnreconciled) {
    const filters = [`CASHNAME eq '${escapedCash}'`, 'ERECONNUM eq 0'];
    if (input.year) filters.push(`BPYEAR eq '${input.year}'`);
    if (input.fromDate) filters.push(`CURDATE ge ${odataDateLiteral(input.fromDate)}`);
    if (input.toDate) filters.push(`CURDATE le ${odataDateLiteral(input.toDate)}`);

    try {
      const bankRes = await fetchAllODataPages<Record<string, unknown>>(client, 'BANKLINESA', {
        filter: filters.join(' and '),
        orderBy: [
          { field: 'CURDATE', dir: 'asc' },
          { field: 'KLINE', dir: 'asc' },
        ],
        moneyFields: BANK_MONEY_FIELDS,
        maxPages: input.maxPages ?? 30,
        cache: false,
      });
      warnings.push(...bankRes.warnings);
      if (!bankRes.complete) allComplete = false;

      let sumDebit = 0n;
      let sumCredit = 0n;
      const items = bankRes.rows.map((r) => {
        const debitCents = fieldCents(r.DEBIT, warnings);
        const creditCents = fieldCents(r.CREDIT, warnings);
        sumDebit += debitCents;
        sumCredit += creditCents;
        const signedCents = creditCents - debitCents;
        const bpYear = String(r.BPYEAR ?? '');
        const bpNum = String(r.BPNUM ?? r.BPNUMA ?? '');
        const kline = Number(r.KLINE ?? 0);
        const date = extractIsoDate(r.CURDATE ?? r.FNCDATE);
        const id = `${cashName}:${bpYear}:${bpNum}:${kline}`;
        openBankForMatch.push({
          id,
          date,
          signedCents,
          ref: r.REF ? String(r.REF) : null,
          details: r.DETAILS ? String(r.DETAILS) : null,
        });
        return {
          id,
          bpYear,
          bpNum: r.BPNUM ?? null,
          bpNumA: r.BPNUMA ?? null,
          kline,
          curDate: date,
          fncDate: extractIsoDate(r.FNCDATE),
          debit: formatCents(debitCents),
          credit: formatCents(creditCents),
          signed: formatCents(signedCents),
          btCode: r.BTCODE ?? null,
          ref: r.REF ?? null,
          details: r.DETAILS ?? null,
          ereconNum: Number(r.ERECONNUM ?? 0),
        };
      });

      counts.unreconciledBankLines = items.length;
      totals.openBankDebit = formatCents(sumDebit);
      totals.openBankCredit = formatCents(sumCredit);
      totals.openBankNet = formatCents(sumCredit - sumDebit);
      if (requested.has('unreconciledBank')) {
        payload.unreconciledBank = items;
      }
    } catch (err) {
      allComplete = false;
      const c = classifyODataError('BANKLINESA', err);
      warnings.push(`BANKLINESA unreconciled read failed: ${c.detail}`);
    }
  }

  // 4. Multi-year open book items on the cashbook GL account (ARFNCITEMS3_SUBFORM -> fallback ACCFNCITEMS2_SUBFORM)
  const openBooksForMatch: OpenBookItemForMatch[] = [];
  if (needOpenBooks) {
    if (!accName) {
      allComplete = false;
      warnings.push(
        `Cannot read open book lines: no GL ACCNAME resolved for cashbook '${cashName}'.`,
      );
    } else {
      const filters: string[] = [];
      if (input.fromDate) filters.push(`BALDATE ge ${odataDateLiteral(input.fromDate)}`);
      if (input.toDate) filters.push(`BALDATE le ${odataDateLiteral(input.toDate)}`);
      const filterStr = filters.length ? filters.join(' and ') : undefined;

      let subformUsed = 'ARFNCITEMS3_SUBFORM';
      let booksRes: Awaited<
        ReturnType<typeof fetchAllSubformPages<Record<string, unknown>>>
      > | null = null;
      try {
        booksRes = await fetchAllSubformPages<Record<string, unknown>>(
          client,
          'ACCOUNTS',
          accName,
          'ARFNCITEMS3_SUBFORM',
          {
            filter: filterStr,
            moneyFields: BOOK_MONEY_FIELDS,
            maxPages: input.maxPages ?? 30,
            cache: false,
          },
        );
      } catch {
        // Fallback to multi-year ACCFNCITEMS2_SUBFORM (NEVER single-year ACCFNCITEMS_SUBFORM!)
        subformUsed = 'ACCFNCITEMS2_SUBFORM';
        try {
          booksRes = await fetchAllSubformPages<Record<string, unknown>>(
            client,
            'ACCOUNTS',
            accName,
            'ACCFNCITEMS2_SUBFORM',
            {
              filter: [filterStr, 'RECONNUM eq 0'].filter(Boolean).join(' and '),
              moneyFields: BOOK_MONEY_FIELDS,
              maxPages: input.maxPages ?? 30,
              cache: false,
            },
          );
          warnings.push(
            'ARFNCITEMS3_SUBFORM unavailable; fell back to multi-year ACCFNCITEMS2_SUBFORM.',
          );
        } catch (err2) {
          allComplete = false;
          warnings.push(
            `Open books read failed on ACCOUNTS('${accName}'): ${classifyODataError('ACCOUNTS', err2).detail}`,
          );
        }
      }

      if (booksRes) {
        warnings.push(...booksRes.warnings);
        if (!booksRes.complete) allComplete = false;
        let sumDebit = 0n;
        let sumCredit = 0n;
        const items = booksRes.rows.map((r, idx) => {
          const debitCents = fieldCents(r.DEBIT1 ?? r.DEBIT, warnings);
          const creditCents = fieldCents(r.CREDIT1 ?? r.CREDIT, warnings);
          sumDebit += debitCents;
          sumCredit += creditCents;
          const signedCents = debitCents - creditCents;
          const fncnum = String(r.FNCNUM ?? '');
          const kline = Number(r.KLINE ?? idx + 1);
          const date = extractIsoDate(r.BALDATE ?? r.CURDATE ?? r.FNCDATE);
          const id = `${fncnum}:${kline}`;
          openBooksForMatch.push({
            id,
            fncnum,
            date,
            signedCents,
            ref: r.FNCIREF1 ? String(r.FNCIREF1) : r.FNCREF ? String(r.FNCREF) : null,
            details: r.DETAILS ? String(r.DETAILS) : null,
          });
          return {
            id,
            fncnum,
            kline,
            balDate: date,
            debit: formatCents(debitCents),
            credit: formatCents(creditCents),
            signed: formatCents(signedCents),
            fncRef: r.FNCREF ?? null,
            fncIRef1: r.FNCIREF1 ?? null,
            details: r.DETAILS ?? null,
            reconNum: Number(r.RECONNUM ?? 0),
          };
        });
        counts.openBookLines = items.length;
        totals.openBooksDebit = formatCents(sumDebit);
        totals.openBooksCredit = formatCents(sumCredit);
        totals.openBooksNet = formatCents(sumDebit - sumCredit);
        totals.openBooksSource = subformUsed;
        if (requested.has('openBooks')) {
          payload.openBooks = items;
        }
      }
    }
  }

  // 5. Reconciled summary counts (compact aggregates only — never floods context with closed rows)
  if (requested.has('reconciledSummary')) {
    const filters = [`CASHNAME eq '${escapedCash}'`, 'ERECONNUM gt 0'];
    if (input.year) filters.push(`BPYEAR eq '${input.year}'`);
    if (input.fromDate) filters.push(`CURDATE ge ${odataDateLiteral(input.fromDate)}`);
    if (input.toDate) filters.push(`CURDATE le ${odataDateLiteral(input.toDate)}`);
    try {
      const recRes = await fetchAllODataPages<Record<string, unknown>>(client, 'BANKLINESA', {
        filter: filters.join(' and '),
        select: ['BPYEAR', 'BPNUM', 'KLINE', 'DEBIT', 'CREDIT', 'ERECONNUM'],
        moneyFields: BANK_MONEY_FIELDS,
        maxPages: input.maxPages ?? 30,
        cache: false,
      });
      warnings.push(...recRes.warnings);
      if (!recRes.complete) allComplete = false;
      let sumDebit = 0n;
      let sumCredit = 0n;
      const reconGroups = new Set<number>();
      for (const r of recRes.rows) {
        sumDebit += fieldCents(r.DEBIT, warnings);
        sumCredit += fieldCents(r.CREDIT, warnings);
        const rn = Number(r.ERECONNUM ?? 0);
        if (rn > 0) reconGroups.add(rn);
      }
      counts.reconciledBankLines = recRes.rows.length;
      counts.reconciledGroups = reconGroups.size;
      totals.reconciledBankDebit = formatCents(sumDebit);
      totals.reconciledBankCredit = formatCents(sumCredit);
    } catch (err) {
      allComplete = false;
      warnings.push(
        `Reconciled summary read failed: ${classifyODataError('BANKLINESA', err).detail}`,
      );
    }
  }

  // 6. Pure read-only match candidates
  if (requested.has('candidates')) {
    const candidates = findExactMatchCandidates(openBankForMatch, openBooksForMatch);
    counts.exactMatchCandidates = candidates.length;
    payload.candidates = candidates;
  }

  return {
    status: allComplete ? 'done' : 'incomplete',
    step: 'acct_bank_snapshot',
    verified: allComplete,
    totals,
    counts,
    completeness: {
      complete: allComplete,
      source: 'CASH_BANKS + BANKPAGES + BANKLINESA + ACCOUNTS',
      observedAt: new Date(now).toISOString(),
    },
    nextAction: allComplete ? 'none' : 'retry-read',
    ...(warnings.length ? { warnings } : {}),
    ...payload,
  };
}
