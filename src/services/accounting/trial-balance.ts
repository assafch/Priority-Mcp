import type { PriorityClient } from '../../client/priority-client.js';
import { formatCents, parseSdkAmount } from '../../lib/accounting/money.js';
import {
  classifyODataError,
  extractIsoDate,
  fetchAllODataPages,
  fetchAllSubformPages,
  fieldCents,
  odataDateLiteral,
} from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import type { SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';

/**
 * `acct_trial_balance` — exact integer-cent trial balance for a requested date range.
 *
 * Strict source hierarchy:
 *  1. `official-odata`: Priority's `TRIALBAL` form over OData (when FORMLIMITED is ON).
 *  2. `official-sdk`:   Priority's `TRIALBAL` form over Web SDK fallback.
 *  3. `derived`:        Aggregated from period balances (`FNCBAL_SUBFORM` / `FNCBAL2_SUBFORM`)
 *                       across `ACCOUNTS` — explicitly tagged `mode: 'derived'`.
 *
 * Hard refusal (`NEED_PERIOD_BALANCE`): NEVER substitutes `ACCOUNTS.BALANCE1` (current cumulative
 * balance) for a historical closed period!
 */

export interface TrialBalanceInput {
  fromDate: string;
  toDate: string;
  section?: string;
  includeZeroBalances?: boolean;
  allowDerived?: boolean;
  maxPages?: number;
}

export interface TrialBalanceDeps {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
  now?: () => number;
}

const TB_MONEY_FIELDS = new Set([
  'DEBIT',
  'CREDIT',
  'DEBIT1',
  'CREDIT1',
  'BALANCE',
  'BALANCE1',
  'SUM',
  'SUM1',
  'OPENBAL',
  'CLOSEBAL',
]);

interface TrialBalanceRow {
  accName: string;
  description: string;
  section: string | null;
  debit: string;
  credit: string;
  net: string;
  debitCents: bigint;
  creditCents: bigint;
}

function summarizeRows(
  rows: TrialBalanceRow[],
  includeZero: boolean,
): {
  filtered: Array<Omit<TrialBalanceRow, 'debitCents' | 'creditCents'>>;
  totalDebit: bigint;
  totalCredit: bigint;
} {
  let totalDebit = 0n;
  let totalCredit = 0n;
  const filtered: Array<Omit<TrialBalanceRow, 'debitCents' | 'creditCents'>> = [];
  for (const r of rows) {
    totalDebit += r.debitCents;
    totalCredit += r.creditCents;
    if (!includeZero && r.debitCents === 0n && r.creditCents === 0n) continue;
    const { debitCents: _d, creditCents: _c, ...pub } = r;
    filtered.push(pub);
  }
  return { filtered, totalDebit, totalCredit };
}

export async function runTrialBalance(
  client: PriorityClient,
  input: TrialBalanceInput,
  deps: TrialBalanceDeps = {},
): Promise<AccountingOutcome> {
  const now = deps.now ? deps.now() : Date.now();
  const warnings: string[] = [];
  const includeZero = Boolean(input.includeZeroBalances);

  // 1. Try OData TRIALBAL
  try {
    const filters = [
      `BALDATE ge ${odataDateLiteral(input.fromDate)}`,
      `BALDATE le ${odataDateLiteral(input.toDate)}`,
    ];
    if (input.section) filters.push(`SECTION eq '${input.section.replace(/'/g, "''")}'`);
    const res = await fetchAllODataPages<Record<string, unknown>>(client, 'TRIALBAL', {
      filter: filters.join(' and '),
      moneyFields: TB_MONEY_FIELDS,
      maxPages: input.maxPages ?? 30,
      cache: false,
    });
    warnings.push(...res.warnings);

    const parsed: TrialBalanceRow[] = res.rows.map((r) => {
      const debitCents = fieldCents(r.DEBIT1 ?? r.DEBIT, warnings);
      const creditCents = fieldCents(r.CREDIT1 ?? r.CREDIT, warnings);
      return {
        accName: String(r.ACCNAME ?? ''),
        description: String(r.ACCDES ?? ''),
        section: r.SECTION ? String(r.SECTION) : null,
        debit: formatCents(debitCents),
        credit: formatCents(creditCents),
        net: formatCents(debitCents - creditCents),
        debitCents,
        creditCents,
      };
    });

    const { filtered, totalDebit, totalCredit } = summarizeRows(parsed, includeZero);
    const diff = totalDebit - totalCredit;

    return {
      status: res.complete ? 'done' : 'incomplete',
      step: 'acct_trial_balance',
      verified: res.complete,
      totals: {
        totalDebit: formatCents(totalDebit),
        totalCredit: formatCents(totalCredit),
        outOfBalanceDiff: formatCents(diff),
        balanced: diff === 0n,
      },
      counts: {
        accountsScanned: parsed.length,
        accountsReturned: filtered.length,
      },
      completeness: {
        complete: res.complete,
        source: 'TRIALBAL (odata)',
        observedAt: res.observedAt,
      },
      nextAction: res.complete ? 'none' : 'retry-read',
      ...(warnings.length ? { warnings } : {}),
      mode: 'official-odata',
      period: { fromDate: input.fromDate, toDate: input.toDate },
      rows: filtered,
    };
  } catch (err) {
    const c = classifyODataError('TRIALBAL', err);
    warnings.push(`OData TRIALBAL unavailable (${c.detail}).`);
  }

  // 2. Try Web SDK TRIALBAL fallback if injected
  if (deps.runSdkJob) {
    const sdkRes = await deps.runSdkJob({
      kind: 'form-read',
      contract: {
        form: 'TRIALBAL',
        autoRetrieve: 1,
        maxPages: input.maxPages ?? 30,
      },
    });
    if (sdkRes.ok && (sdkRes.rows?.length ?? 0) > 0) {
      const parsed: TrialBalanceRow[] = (sdkRes.rows ?? [])
        .filter((r) => {
          const d = extractIsoDate(r.BALDATE ?? r.CURDATE);
          if (!d) return true;
          return d >= input.fromDate && d <= input.toDate;
        })
        .filter((r) => !input.section || String(r.SECTION ?? '') === input.section)
        .map((r) => {
          const dRaw = r.DEBIT1 ?? r.DEBIT;
          const cRaw = r.CREDIT1 ?? r.CREDIT;
          const debitCents =
            dRaw !== undefined && dRaw !== null && String(dRaw).trim() !== ''
              ? parseSdkAmount(dRaw)
              : 0n;
          const creditCents =
            cRaw !== undefined && cRaw !== null && String(cRaw).trim() !== ''
              ? parseSdkAmount(cRaw)
              : 0n;
          return {
            accName: String(r.ACCNAME ?? ''),
            description: String(r.ACCDES ?? ''),
            section: r.SECTION ? String(r.SECTION) : null,
            debit: formatCents(debitCents),
            credit: formatCents(creditCents),
            net: formatCents(debitCents - creditCents),
            debitCents,
            creditCents,
          };
        });
      const { filtered, totalDebit, totalCredit } = summarizeRows(parsed, includeZero);
      const diff = totalDebit - totalCredit;
      return {
        status: 'done',
        step: 'acct_trial_balance',
        verified: true,
        totals: {
          totalDebit: formatCents(totalDebit),
          totalCredit: formatCents(totalCredit),
          outOfBalanceDiff: formatCents(diff),
          balanced: diff === 0n,
        },
        counts: {
          accountsScanned: parsed.length,
          accountsReturned: filtered.length,
        },
        completeness: {
          complete: true,
          source: 'TRIALBAL (sdk)',
          observedAt: new Date(now).toISOString(),
        },
        nextAction: 'none',
        ...(warnings.length ? { warnings } : {}),
        mode: 'official-sdk',
        period: { fromDate: input.fromDate, toDate: input.toDate },
        rows: filtered,
      };
    }
    warnings.push(`Web SDK TRIALBAL fallback unavailable (${sdkRes.error ?? '0 rows'}).`);
  }

  // 3. Derived fallback using period-specific FNCBAL_SUBFORM / FNCBAL2_SUBFORM (NEVER BALANCE1!)
  if (input.allowDerived === false) {
    return {
      status: 'refused',
      step: 'acct_trial_balance',
      verified: false,
      completeness: {
        complete: false,
        source: 'TRIALBAL',
        observedAt: new Date(now).toISOString(),
      },
      nextAction: 'admin-config',
      ...(warnings.length ? { warnings } : {}),
      refusal: {
        code: 'NEED_PERIOD_BALANCE',
        detail:
          'TRIALBAL is unavailable and allowDerived=false. Enable FORMLIMITED on TRIALBAL or allow derived FNCBAL period aggregation.',
      },
    };
  }

  try {
    const accountsRes = await fetchAllODataPages<Record<string, unknown>>(client, 'ACCOUNTS', {
      select: ['ACCNAME', 'ACCDES', 'SECTION'],
      ...(input.section ? { filter: `SECTION eq '${input.section.replace(/'/g, "''")}'` } : {}),
      maxPages: input.maxPages ?? 30,
      cache: false,
    });
    warnings.push(...accountsRes.warnings);

    const parsed: TrialBalanceRow[] = [];
    let anyPeriodSubformSucceeded = false;
    let allComplete = accountsRes.complete;

    for (const acc of accountsRes.rows) {
      const accName = String(acc.ACCNAME ?? '').trim();
      if (!accName) continue;

      let balRows: Record<string, unknown>[] | null = null;
      for (const sf of ['FNCBAL_SUBFORM', 'FNCBAL2_SUBFORM']) {
        try {
          const sfRes = await fetchAllSubformPages<Record<string, unknown>>(
            client,
            'ACCOUNTS',
            accName,
            sf,
            {
              moneyFields: TB_MONEY_FIELDS,
              maxPages: 5,
              cache: false,
            },
          );
          balRows = sfRes.rows;
          if (!sfRes.complete) allComplete = false;
          warnings.push(...sfRes.warnings);
          anyPeriodSubformSucceeded = true;
          break;
        } catch {
          // try next subform
        }
      }

      if (!balRows) continue;

      let debitCents = 0n;
      let creditCents = 0n;
      for (const b of balRows) {
        const d = extractIsoDate(b.BALDATE ?? b.CURDATE ?? b.FROMDATE);
        if (!d) continue;
        if (d < input.fromDate || d > input.toDate) continue;
        debitCents += fieldCents(b.DEBIT1 ?? b.DEBIT, warnings);
        creditCents += fieldCents(b.CREDIT1 ?? b.CREDIT, warnings);
      }

      parsed.push({
        accName,
        description: String(acc.ACCDES ?? ''),
        section: acc.SECTION ? String(acc.SECTION) : null,
        debit: formatCents(debitCents),
        credit: formatCents(creditCents),
        net: formatCents(debitCents - creditCents),
        debitCents,
        creditCents,
      });
    }

    // HARD GUARD: NEVER substitute current `ACCOUNTS.BALANCE1` when period subforms are unavailable!
    if (!anyPeriodSubformSucceeded) {
      return {
        status: 'refused',
        step: 'acct_trial_balance',
        verified: false,
        completeness: {
          complete: false,
          source: 'ACCOUNTS (no period balance subforms)',
          observedAt: new Date(now).toISOString(),
        },
        nextAction: 'admin-config',
        ...(warnings.length ? { warnings } : {}),
        refusal: {
          code: 'NEED_PERIOD_BALANCE',
          detail:
            'Neither TRIALBAL nor FNCBAL_SUBFORM/FNCBAL2_SUBFORM could be read for the requested historical period. Refusing to substitute current ACCOUNTS.BALANCE1.',
        },
      };
    }

    warnings.push(
      'Derived trial balance aggregated from FNCBAL period subforms (not Priority native TRIALBAL).',
    );
    const { filtered, totalDebit, totalCredit } = summarizeRows(parsed, includeZero);
    const diff = totalDebit - totalCredit;

    return {
      status: allComplete ? 'done' : 'incomplete',
      step: 'acct_trial_balance',
      verified: allComplete,
      totals: {
        totalDebit: formatCents(totalDebit),
        totalCredit: formatCents(totalCredit),
        outOfBalanceDiff: formatCents(diff),
        balanced: diff === 0n,
      },
      counts: {
        accountsScanned: parsed.length,
        accountsReturned: filtered.length,
      },
      completeness: {
        complete: allComplete,
        source: 'ACCOUNTS/FNCBAL (derived)',
        observedAt: new Date(now).toISOString(),
      },
      nextAction: allComplete ? 'none' : 'retry-read',
      warnings,
      mode: 'derived',
      period: { fromDate: input.fromDate, toDate: input.toDate },
      rows: filtered,
    };
  } catch (err) {
    const c = classifyODataError('ACCOUNTS', err);
    return {
      status: 'incomplete',
      step: 'acct_trial_balance',
      verified: false,
      completeness: {
        complete: false,
        source: 'ACCOUNTS',
        observedAt: new Date(now).toISOString(),
      },
      nextAction: 'retry-read',
      warnings,
      refusal: {
        code: 'TRIAL_BALANCE_FAILED',
        detail: c.detail,
      },
    };
  }
}
