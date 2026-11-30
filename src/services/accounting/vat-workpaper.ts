import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import type { VatAccountsConfig } from '../../lib/accounting/config.js';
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

/**
 * `acct_vat_workpaper` — exact integer-cent monthly/bi-monthly VAT workpaper across:
 *  - Sales outputs: `AINVOICES`, `EINVOICES`, `CINVOICES` (final docs in date range)
 *  - Purchase inputs: `PINVOICES` (final docs in date range, splitting taxable vs zero/blocked)
 *  - GL VAT cross-check: `ACCOUNTS('<vatAccount>')/ACCFNCITEMS2_SUBFORM` (from config or input)
 *
 * IRON RULE: If ANY required source read is incomplete (`complete === false`) or fails,
 * returns `status: 'incomplete'` (`isError: true`) with `totals.reportableNetVat = null`.
 * Never presents a reportable net VAT number from partial data!
 */

export interface VatWorkpaperInput {
  fromDate: string;
  toDate: string;
  vatAccounts?: VatAccountsConfig;
  maxPages?: number;
}

const VAT_DOC_MONEY_FIELDS = new Set([
  'TOTPRICE',
  'QPRICE',
  'DISPRICE',
  'VAT',
  'VATPRICE',
  'IVPRICE',
]);
const VAT_GL_MONEY_FIELDS = new Set(['DEBIT1', 'CREDIT1', 'DEBIT', 'CREDIT']);

interface SourceSummary {
  form: string;
  complete: boolean;
  docCount: number;
  taxableBase: string;
  exemptBase: string;
  vatAmount: string;
  error?: string;
}

/**
 * Apply credit-memo sign safely: Priority credit memos may carry either:
 *  - `DEBIT='C'` with positive amounts (negate to negative), OR
 *  - `DEBIT='D'` or `'C'` with ALREADY-negative amounts (keep negative — never double-negate!).
 */
function applyCreditSign(row: Record<string, unknown>, cents: bigint): bigint {
  const isCreditFlag =
    String(row.DEBIT ?? 'D')
      .trim()
      .toUpperCase() === 'C';
  if (isCreditFlag && cents > 0n) return -cents;
  return cents;
}

export async function runVatWorkpaper(
  client: PriorityClient,
  config: Config,
  input: VatWorkpaperInput,
  now = Date.now(),
): Promise<AccountingOutcome> {
  const warnings: string[] = [];
  const maxPages = input.maxPages ?? 30;
  const dateFilter = `FINAL eq 'Y' and IVDATE ge ${odataDateLiteral(input.fromDate)} and IVDATE le ${odataDateLiteral(input.toDate)}`;

  let allSourcesComplete = true;
  const sources: SourceSummary[] = [];

  // 1. Output sales VAT across AINVOICES, EINVOICES, CINVOICES
  let totalOutputTaxableBase = 0n;
  let totalOutputExemptBase = 0n;
  let totalOutputVat = 0n;
  let totalSalesDocs = 0;

  for (const form of ['AINVOICES', 'EINVOICES', 'CINVOICES'] as const) {
    try {
      const res = await fetchAllODataPages<Record<string, unknown>>(client, form, {
        filter: dateFilter,
        select: ['IVNUM', 'DEBIT', 'IVDATE', 'FINAL', 'QPRICE', 'DISPRICE', 'VAT', 'TOTPRICE'],
        moneyFields: VAT_DOC_MONEY_FIELDS,
        maxPages,
        cache: false,
      });
      warnings.push(...res.warnings);
      if (!res.complete) allSourcesComplete = false;

      let formTaxable = 0n;
      let formExempt = 0n;
      let formVat = 0n;

      for (const row of res.rows) {
        const vatCents = applyCreditSign(row, fieldCents(row.VAT, warnings));
        const totCents = applyCreditSign(row, fieldCents(row.TOTPRICE, warnings));
        const netCents =
          row.DISPRICE !== undefined && row.DISPRICE !== null
            ? applyCreditSign(row, fieldCents(row.DISPRICE, warnings))
            : row.QPRICE !== undefined && row.QPRICE !== null
              ? applyCreditSign(row, fieldCents(row.QPRICE, warnings))
              : totCents - vatCents;

        if (vatCents === 0n) {
          formExempt += netCents;
        } else {
          formTaxable += netCents;
          formVat += vatCents;
        }
      }

      totalOutputTaxableBase += formTaxable;
      totalOutputExemptBase += formExempt;
      totalOutputVat += formVat;
      totalSalesDocs += res.rows.length;

      sources.push({
        form,
        complete: res.complete,
        docCount: res.rows.length,
        taxableBase: formatCents(formTaxable),
        exemptBase: formatCents(formExempt),
        vatAmount: formatCents(formVat),
      });
    } catch (err) {
      const c = classifyODataError(form, err);
      // CINVOICES may legitimately be absent on installations without centralized invoices;
      // still treat any unexpected error or missing AINVOICES/EINVOICES as incomplete!
      allSourcesComplete = false;
      warnings.push(`VAT sales source ${form} failed: ${c.detail}`);
      sources.push({
        form,
        complete: false,
        docCount: 0,
        taxableBase: '0.00',
        exemptBase: '0.00',
        vatAmount: '0.00',
        error: c.detail,
      });
    }
  }

  // 2. Input purchase VAT from PINVOICES
  let totalInputTaxableBase = 0n;
  let totalInputZeroVatBase = 0n;
  let totalInputVat = 0n;
  let totalPurchaseDocs = 0;

  try {
    const res = await fetchAllODataPages<Record<string, unknown>>(client, 'PINVOICES', {
      filter: dateFilter,
      select: [
        'IVNUM',
        'SUPNAME',
        'DEBIT',
        'IVDATE',
        'FINAL',
        'QPRICE',
        'DISPRICE',
        'VAT',
        'TOTPRICE',
      ],
      moneyFields: VAT_DOC_MONEY_FIELDS,
      maxPages,
      cache: false,
    });
    warnings.push(...res.warnings);
    if (!res.complete) allSourcesComplete = false;

    for (const row of res.rows) {
      const vatCents = applyCreditSign(row, fieldCents(row.VAT, warnings));
      const totCents = applyCreditSign(row, fieldCents(row.TOTPRICE, warnings));
      const netCents =
        row.DISPRICE !== undefined && row.DISPRICE !== null
          ? applyCreditSign(row, fieldCents(row.DISPRICE, warnings))
          : row.QPRICE !== undefined && row.QPRICE !== null
            ? applyCreditSign(row, fieldCents(row.QPRICE, warnings))
            : totCents - vatCents;

      if (vatCents === 0n) {
        totalInputZeroVatBase += netCents;
      } else {
        totalInputTaxableBase += netCents;
        totalInputVat += vatCents;
      }
    }
    totalPurchaseDocs = res.rows.length;
    sources.push({
      form: 'PINVOICES',
      complete: res.complete,
      docCount: res.rows.length,
      taxableBase: formatCents(totalInputTaxableBase),
      exemptBase: formatCents(totalInputZeroVatBase),
      vatAmount: formatCents(totalInputVat),
    });
  } catch (err) {
    allSourcesComplete = false;
    const c = classifyODataError('PINVOICES', err);
    warnings.push(`VAT inputs source PINVOICES failed: ${c.detail}`);
    sources.push({
      form: 'PINVOICES',
      complete: false,
      docCount: 0,
      taxableBase: '0.00',
      exemptBase: '0.00',
      vatAmount: '0.00',
      error: c.detail,
    });
  }

  // 3. Cross-check VAT GL accounts (manual JEs + invoice postings) via multi-year ACCFNCITEMS2_SUBFORM
  const vatAccounts = input.vatAccounts ?? config.accounting?.vatAccounts;
  const glCheck: Record<string, unknown> = {};
  let glSalesNetCredit: bigint | null = null;
  let glInputsNetDebit: bigint | null = null;

  if (!vatAccounts || (!vatAccounts.sales && !vatAccounts.inputs && !vatAccounts.fixedAssets)) {
    warnings.push(
      'No PRIORITY_VAT_ACCOUNTS configured; manual journal VAT entries, import customs declarations (Type R), and GL cross-check were not included.',
    );
    glCheck.configured = false;
  } else {
    glCheck.configured = true;
    const balFilter = `BALDATE ge ${odataDateLiteral(input.fromDate)} and BALDATE le ${odataDateLiteral(input.toDate)}`;

    const readVatGl = async (label: string, accName: string) => {
      try {
        const res = await fetchAllSubformPages<Record<string, unknown>>(
          client,
          'ACCOUNTS',
          accName,
          'ACCFNCITEMS2_SUBFORM',
          {
            filter: balFilter,
            moneyFields: VAT_GL_MONEY_FIELDS,
            maxPages,
            cache: false,
          },
        );
        warnings.push(...res.warnings);
        if (!res.complete) allSourcesComplete = false;
        let debit = 0n;
        let credit = 0n;
        for (const r of res.rows) {
          const d = extractIsoDate(r.BALDATE ?? r.CURDATE);
          if (d && (d < input.fromDate || d > input.toDate)) continue;
          debit += fieldCents(r.DEBIT1 ?? r.DEBIT, warnings);
          credit += fieldCents(r.CREDIT1 ?? r.CREDIT, warnings);
        }
        glCheck[label] = {
          accName,
          complete: res.complete,
          lineCount: res.rows.length,
          debit: formatCents(debit),
          credit: formatCents(credit),
          netDebitMinusCredit: formatCents(debit - credit),
          netCreditMinusDebit: formatCents(credit - debit),
        };
        return { debit, credit };
      } catch (err) {
        allSourcesComplete = false;
        const c = classifyODataError(`ACCOUNTS('${accName}')/ACCFNCITEMS2_SUBFORM`, err);
        warnings.push(`VAT GL cross-check (${label}: ${accName}) failed: ${c.detail}`);
        glCheck[label] = { accName, complete: false, error: c.detail };
        return null;
      }
    };

    if (vatAccounts.sales) {
      const s = await readVatGl('sales', vatAccounts.sales);
      if (s) glSalesNetCredit = s.credit - s.debit;
    }
    if (vatAccounts.inputs) {
      const inp = await readVatGl('inputs', vatAccounts.inputs);
      if (inp) glInputsNetDebit = inp.debit - inp.credit;
    }
    if (vatAccounts.fixedAssets) {
      const fa = await readVatGl('fixedAssets', vatAccounts.fixedAssets);
      if (fa) glInputsNetDebit = (glInputsNetDebit ?? 0n) + (fa.debit - fa.credit);
    }
  }

  const netVatPayable = totalOutputVat - totalInputVat;
  const salesGlDiff = glSalesNetCredit !== null ? glSalesNetCredit - totalOutputVat : null;
  const inputsGlDiff = glInputsNetDebit !== null ? glInputsNetDebit - totalInputVat : null;

  if (salesGlDiff !== null && salesGlDiff !== 0n) {
    warnings.push(
      `Output VAT GL differs from sales invoices by ${formatCents(salesGlDiff)} (possible manual VAT journal entries).`,
    );
  }
  if (inputsGlDiff !== null && inputsGlDiff !== 0n) {
    warnings.push(
      `Input VAT GL differs from supplier invoices by ${formatCents(inputsGlDiff)} (possible manual VAT journal entries or partial-deduction JEs).`,
    );
  }

  // IRON RULE: never expose a reportable net VAT when ANY source is incomplete!
  const totals: Record<string, unknown> = {
    outputTaxableBase: formatCents(totalOutputTaxableBase),
    outputExemptBase: formatCents(totalOutputExemptBase),
    outputVatFromInvoices: formatCents(totalOutputVat),
    inputTaxableBase: formatCents(totalInputTaxableBase),
    inputZeroVatBase: formatCents(totalInputZeroVatBase),
    inputVatFromInvoices: formatCents(totalInputVat),
    reportableNetVat: allSourcesComplete ? formatCents(netVatPayable) : null,
    ...(glSalesNetCredit !== null ? { glOutputVatNet: formatCents(glSalesNetCredit) } : {}),
    ...(glInputsNetDebit !== null ? { glInputVatNet: formatCents(glInputsNetDebit) } : {}),
    ...(salesGlDiff !== null ? { glOutputVatDiff: formatCents(salesGlDiff) } : {}),
    ...(inputsGlDiff !== null ? { glInputVatDiff: formatCents(inputsGlDiff) } : {}),
  };

  return {
    status: allSourcesComplete ? 'done' : 'incomplete',
    step: 'acct_vat_workpaper',
    verified: allSourcesComplete,
    totals,
    counts: {
      salesDocuments: totalSalesDocs,
      purchaseDocuments: totalPurchaseDocs,
      sourcesComplete: sources.filter((s) => s.complete).length,
      sourcesTotal: sources.length,
    },
    completeness: {
      complete: allSourcesComplete,
      source: 'AINVOICES + EINVOICES + CINVOICES + PINVOICES + VAT GL',
      observedAt: new Date(now).toISOString(),
    },
    nextAction: allSourcesComplete ? 'none' : 'retry-read',
    ...(warnings.length ? { warnings } : {}),
    ...(!allSourcesComplete
      ? {
          refusal: {
            code: 'VAT_WORKPAPER_INCOMPLETE',
            detail:
              'One or more VAT sources failed or were truncated; reportableNetVat is withheld (null).',
          },
        }
      : {}),
    period: { fromDate: input.fromDate, toDate: input.toDate },
    sources,
    glCrossCheck: glCheck,
  };
}
