import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { formatCents } from '../../lib/accounting/money.js';
import {
  classifyODataError,
  extractIsoDate,
  fetchAllODataPages,
  fieldCents,
  odataDateLiteral,
} from '../../lib/accounting/odata-read.js';
import { type AccDatesRow, evaluatePeriodDates } from '../../lib/accounting/period.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { escapeODataString } from '../../lib/sanitize.js';
import type { SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';
import { runTrialBalance } from './trial-balance.js';
import { runVatWorkpaper } from './vat-workpaper.js';

/**
 * `acct_period_status` — uncached read of Priority accounting periods (`ACCDATES`),
 * plus optional Phase-5 read-only month-end closing checklist (`checklist: true`):
 *  - Open temporary `T*` journal drafts in the period
 *  - Unreconciled `BANKLINESA` lines (`ERECONNUM eq 0`)
 *  - Trial balance exact-cent zero-diff verification
 *  - VAT workpaper completeness & GL cross-check variance check
 */

export interface PeriodStatusInput {
  dates?: string[];
  year?: number;
  checklist?: boolean;
  fromDate?: string;
  toDate?: string;
  cashNames?: string[];
}

export interface PeriodStatusDeps {
  config?: Config;
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
  now?: () => number;
}

interface ChecklistItem {
  check: string;
  status: 'passed' | 'blocker' | 'incomplete';
  detail: string;
  metrics?: Record<string, unknown>;
}

const TEMP_JE_RE = /^T\d+$/;
const JE_MONEY_FIELDS = new Set(['SUMDEBIT', 'SUMCREDIT']);
const BANK_MONEY_FIELDS = new Set(['DEBIT', 'CREDIT']);

async function buildClosingChecklist(
  client: PriorityClient,
  config: Config | undefined,
  fromDate: string,
  toDate: string,
  cashNames: string[] | undefined,
  now: number,
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>,
): Promise<{
  complete: boolean;
  readyToClose: boolean;
  items: ChecklistItem[];
  summaryCounts: Record<string, number>;
}> {
  const items: ChecklistItem[] = [];
  let allComplete = true;

  // 1. Open temporary journal drafts (`T*`, `FINAL ne 'Y'`) in [fromDate, toDate]
  let openDraftCount = 0;
  try {
    const jeRes = await fetchAllODataPages<Record<string, unknown>>(client, 'FNCTRANS', {
      filter: `FINAL ne 'Y' and BALDATE ge ${odataDateLiteral(fromDate)} and BALDATE le ${odataDateLiteral(toDate)}`,
      select: ['FNCNUM', 'FNCREF', 'BALDATE', 'FINAL', 'SUMDEBIT'],
      moneyFields: JE_MONEY_FIELDS,
      maxPages: 20,
      cache: false,
    });
    const drafts = jeRes.rows.filter((r) => TEMP_JE_RE.test(String(r.FNCNUM ?? '').trim()));
    openDraftCount = drafts.length;
    const draftSum = drafts.reduce((acc, r) => acc + fieldCents(r.SUMDEBIT), 0n);
    if (!jeRes.complete) {
      allComplete = false;
      items.push({
        check: 'open_journal_drafts',
        status: 'incomplete',
        detail: `FNCTRANS draft scan reached page cap (${drafts.length} drafts seen so far).`,
      });
    } else if (drafts.length > 0) {
      items.push({
        check: 'open_journal_drafts',
        status: 'blocker',
        detail: `${drafts.length} unposted temporary journal draft(s) totaling ${formatCents(draftSum)} remain open in ${fromDate}..${toDate}.`,
        metrics: { openDraftCount: drafts.length, openDraftTotal: formatCents(draftSum) },
      });
    } else {
      items.push({
        check: 'open_journal_drafts',
        status: 'passed',
        detail: `0 unposted temporary journal drafts remain in ${fromDate}..${toDate}.`,
        metrics: { openDraftCount: 0, openDraftTotal: '0.00' },
      });
    }
  } catch (err) {
    allComplete = false;
    items.push({
      check: 'open_journal_drafts',
      status: 'incomplete',
      detail: classifyODataError('FNCTRANS', err).detail,
    });
  }

  // 2. Unreconciled BANKLINESA lines (`ERECONNUM eq 0`) in [fromDate, toDate]
  let unreconciledBankCount = 0;
  try {
    const clauses = [
      'ERECONNUM eq 0',
      `CURDATE ge ${odataDateLiteral(fromDate)}`,
      `CURDATE le ${odataDateLiteral(toDate)}`,
    ];
    if (cashNames?.length) {
      const cashOr = cashNames
        .map((c) => `CASHNAME eq '${escapeODataString(c.trim())}'`)
        .join(' or ');
      clauses.push(`(${cashOr})`);
    }
    const blRes = await fetchAllODataPages<Record<string, unknown>>(client, 'BANKLINESA', {
      filter: clauses.join(' and '),
      select: ['CASHNAME', 'BPNUMA', 'KLINE', 'CURDATE', 'DEBIT', 'CREDIT', 'ERECONNUM'],
      moneyFields: BANK_MONEY_FIELDS,
      maxPages: 20,
      cache: false,
    });
    unreconciledBankCount = blRes.rows.length;
    if (!blRes.complete) {
      allComplete = false;
      items.push({
        check: 'unreconciled_bank_lines',
        status: 'incomplete',
        detail: `BANKLINESA scan incomplete (${blRes.rows.length} unreconciled lines seen so far).`,
      });
    } else if (blRes.rows.length > 0) {
      items.push({
        check: 'unreconciled_bank_lines',
        status: 'blocker',
        detail: `${blRes.rows.length} bank/card statement line(s) still have ERECONNUM=0 in ${fromDate}..${toDate}.`,
        metrics: { unreconciledBankCount: blRes.rows.length },
      });
    } else {
      items.push({
        check: 'unreconciled_bank_lines',
        status: 'passed',
        detail: `All bank/card lines in ${fromDate}..${toDate} are reconciled (ERECONNUM > 0).`,
        metrics: { unreconciledBankCount: 0 },
      });
    }
  } catch (err) {
    allComplete = false;
    items.push({
      check: 'unreconciled_bank_lines',
      status: 'incomplete',
      detail: classifyODataError('BANKLINESA', err).detail,
    });
  }

  // 3. Trial balance exact balance check
  const tb = await runTrialBalance(client, { fromDate, toDate }, { runSdkJob, now: () => now });
  if (tb.status !== 'done' || !tb.completeness?.complete) {
    allComplete = false;
    items.push({
      check: 'trial_balance',
      status: 'incomplete',
      detail: tb.refusal?.detail ?? 'Trial balance read was incomplete.',
    });
  } else {
    const outOfBal = String(
      (tb.totals as { outOfBalanceDiff?: string })?.outOfBalanceDiff ?? '0.00',
    );
    if (outOfBal !== '0.00') {
      items.push({
        check: 'trial_balance',
        status: 'blocker',
        detail: `Trial balance is out of balance by ${outOfBal} for ${fromDate}..${toDate}.`,
        metrics: { outOfBalanceDiff: outOfBal, mode: tb.mode ?? null },
      });
    } else {
      items.push({
        check: 'trial_balance',
        status: 'passed',
        detail: `Trial balance balances exactly (diff=0.00, mode=${String(tb.mode ?? 'official')}).`,
        metrics: { outOfBalanceDiff: '0.00', mode: tb.mode ?? null },
      });
    }
  }

  // 4. VAT workpaper completeness & GL cross-check check
  const wpCfg = config ?? ({ accounting: undefined } as unknown as Config);
  const wp = await runVatWorkpaper(client, wpCfg, { fromDate, toDate }, now);
  if (wp.status !== 'done' || !wp.completeness?.complete) {
    allComplete = false;
    items.push({
      check: 'vat_workpaper',
      status: 'incomplete',
      detail: wp.refusal?.detail ?? 'VAT workpaper read was incomplete.',
    });
  } else {
    const totals = (wp.totals ?? {}) as Record<string, unknown>;
    const outDiff = totals.glOutputVatDiff ? String(totals.glOutputVatDiff) : '0.00';
    const inDiff = totals.glInputVatDiff ? String(totals.glInputVatDiff) : '0.00';
    if (outDiff !== '0.00' || inDiff !== '0.00') {
      items.push({
        check: 'vat_workpaper',
        status: 'blocker',
        detail: `VAT GL cross-check shows variance (outputDiff=${outDiff}, inputDiff=${inDiff}); review manual VAT JEs before filing.`,
        metrics: {
          reportableNetVat: totals.reportableNetVat ?? null,
          glOutputVatDiff: outDiff,
          glInputVatDiff: inDiff,
        },
      });
    } else {
      items.push({
        check: 'vat_workpaper',
        status: 'passed',
        detail: `VAT workpaper complete with zero GL variance (reportableNetVat=${String(totals.reportableNetVat ?? '0.00')}).`,
        metrics: { reportableNetVat: totals.reportableNetVat ?? '0.00' },
      });
    }
  }

  const blockerCount = items.filter((it) => it.status === 'blocker').length;
  const incompleteCount = items.filter((it) => it.status === 'incomplete').length;
  const readyToClose = allComplete && blockerCount === 0 && incompleteCount === 0;

  return {
    complete: allComplete,
    readyToClose,
    items,
    summaryCounts: {
      openDrafts: openDraftCount,
      unreconciledBankLines: unreconciledBankCount,
      blockers: blockerCount,
      incompleteChecks: incompleteCount,
    },
  };
}

export async function runPeriodStatus(
  client: PriorityClient,
  input: PeriodStatusInput = {},
  nowOrDeps: number | PeriodStatusDeps = Date.now(),
): Promise<AccountingOutcome> {
  const deps: PeriodStatusDeps =
    typeof nowOrDeps === 'number' ? { now: () => nowOrDeps } : nowOrDeps;
  const now = deps.now ? deps.now() : Date.now();

  if (input.checklist && (!input.fromDate || !input.toDate)) {
    return {
      status: 'refused',
      step: 'acct_period_status',
      verified: false,
      nextAction: 'human-decision',
      refusal: {
        code: 'CHECKLIST_DATES_REQUIRED',
        detail: 'checklist=true requires both fromDate and toDate (YYYY-MM-DD).',
      },
    };
  }

  try {
    const page = await fetchAllODataPages<AccDatesRow>(client, 'ACCDATES', {
      cache: false,
      pageSize: 500,
      maxPages: 10,
    });

    const allRows = page.rows;
    const filteredRows = input.year
      ? allRows.filter((row) => {
          const from = extractIsoDate(row.FROMDATE ?? row.STARTDATE ?? row.CURDATE);
          const to = extractIsoDate(row.TODATE ?? row.ENDDATE ?? row.CURDATE);
          const yr = String(input.year);
          return Boolean(from?.startsWith(yr) || to?.startsWith(yr));
        })
      : allRows;

    const periods = filteredRows.map((row) => ({
      fromDate: extractIsoDate(row.FROMDATE ?? row.STARTDATE ?? row.CURDATE),
      toDate: extractIsoDate(row.TODATE ?? row.ENDDATE ?? row.CURDATE),
      openFlag: row.OPENFLAG ?? null,
      closedFlag: row.CLOSED ?? row.CLOSEFLAG ?? null,
      statusDesc: row.STATDES ?? null,
    }));

    const dateChecks = input.dates?.length
      ? evaluatePeriodDates(input.dates, allRows, now)
      : undefined;

    const closingChecklist =
      input.checklist && input.fromDate && input.toDate
        ? await buildClosingChecklist(
            client,
            deps.config,
            input.fromDate,
            input.toDate,
            input.cashNames,
            now,
            deps.runSdkJob,
          )
        : undefined;

    const periodsComplete = page.complete && allRows.length > 0;
    const complete = periodsComplete && (closingChecklist ? closingChecklist.complete : true);
    const warnings = [...page.warnings];
    if (allRows.length === 0) {
      warnings.push('ACCDATES returned 0 rows; period open status cannot be proven.');
    }

    return {
      status: complete ? 'done' : 'incomplete',
      step: 'acct_period_status',
      verified: complete,
      counts: {
        totalPeriods: allRows.length,
        returnedPeriods: periods.length,
        ...(dateChecks
          ? {
              checkedDates: dateChecks.dates.length,
              openDates: dateChecks.dates.filter((d) => d.status === 'open').length,
              closedDates: dateChecks.dates.filter((d) => d.status === 'closed').length,
              unknownDates: dateChecks.dates.filter((d) => d.status === 'unknown').length,
            }
          : {}),
        ...(closingChecklist ? closingChecklist.summaryCounts : {}),
      },
      completeness: {
        complete,
        source: closingChecklist
          ? 'ACCDATES + FNCTRANS + BANKLINESA + TRIALBAL + VAT_WORKPAPER'
          : 'ACCDATES',
        observedAt: page.observedAt,
      },
      nextAction: complete ? 'none' : closingChecklist ? 'human-decision' : 'admin-config',
      ...(warnings.length ? { warnings } : {}),
      ...(dateChecks ? { dateChecks } : {}),
      ...(closingChecklist ? { closingChecklist } : {}),
      periods,
    };
  } catch (err) {
    const classified = classifyODataError('ACCDATES', err);
    return {
      status: 'incomplete',
      step: 'acct_period_status',
      verified: false,
      completeness: {
        complete: false,
        source: 'ACCDATES',
        observedAt: new Date(now).toISOString(),
      },
      nextAction: classified.kind === 'api-flag-off' ? 'admin-config' : 'retry-read',
      refusal: {
        code: classified.kind === 'api-flag-off' ? 'API_FLAG_OFF' : 'ACCDATES_UNREADABLE',
        detail: classified.detail,
      },
      ...(input.dates?.length
        ? {
            dateChecks: {
              checkedAt: new Date(now).toISOString(),
              source: 'ACCDATES',
              allOpen: false,
              dates: [...new Set(input.dates)].sort().map((date) => ({
                date,
                status: 'unknown',
                detail: classified.detail,
              })),
            },
          }
        : {}),
    };
  }
}
