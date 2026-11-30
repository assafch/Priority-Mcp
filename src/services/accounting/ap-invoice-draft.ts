import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { type ExecuteAccountingDeps, executeAccounting } from '../../lib/accounting/execution.js';
import { entityLockClaim } from '../../lib/accounting/locks.js';
import {
  type VatDeductibilityMode,
  type VatSplitResult,
  computeVatSplitLines,
} from '../../lib/accounting/math/vat-and-je.js';
import {
  centsToODataNumber,
  formatCents,
  parseDecimalToCents,
} from '../../lib/accounting/money.js';
import { fetchAllODataPages, fieldCents } from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { type TextLimitPolicy, enforceFieldLimit } from '../../lib/accounting/text-limits.js';
import { escapeODataString } from '../../lib/sanitize.js';

/**
 * `acct_ap_invoice_draft` — Tier 2 general/expense AP supplier invoice or credit memo draft
 * (`PINVOICES` + `PINVOICEITEMS_SUBFORM`), separate from import-file `pinvoice_create`.
 *
 * Enforces:
 *  - Live uncached duplicate guard on `(SUPNAME, BOOKNUM)` across drafts and finals.
 *  - Israeli Allocation Number (`SDINUMIT`, 9 digits) when `allocation.mode === 'required'`.
 *  - Config-driven exact-cent VAT deductibility split (`full` | `partial` | `none`, with any odd
 *    agora placed on the non-deductible `VATFLAG='N'` line).
 *  - Single-attempt `POST PINVOICES` (`retryMode: 'never'`) + uncached readback verifying
 *    `TOTPRICE`, `VAT`, `STATDES='טיוטא'`, and line `ACCNAME` (NEVER `$select=VATFLAG`!).
 */

export interface ApInvoiceDraftInput {
  supName: string;
  booknum: string;
  ivDate: string;
  debit?: 'D' | 'C';
  currency?: string;
  details: string;
  detailsPolicy?: TextLimitPolicy;
  allocation?: {
    mode: 'not-required' | 'required';
    sdinumit?: string;
  };
  vatMode: VatDeductibilityMode;
  vatPartialRatio?: string;
  netAmount: string;
  vatAmount: string;
  grossAmount: string;
  expenseAccount: string;
  partName?: string;
  dryRun?: boolean;
}

interface ApInvoicePlan {
  supName: string;
  booknum: string;
  ivDate: string;
  debit: 'D' | 'C';
  currency: string;
  details: string;
  sdinumit?: string;
  expenseAccount: string;
  partName: string;
  split: VatSplitResult;
}

const PINV_MONEY_FIELDS = new Set(['TOTPRICE', 'VAT', 'QPRICE', 'DISPRICE', 'PRICE']);
const TEMP_INV_RE = /^T\d+$/;
const ALLOCATION_RE = /^\d{9}$/;

export async function runApInvoiceDraft(
  client: PriorityClient,
  config: Config,
  input: ApInvoiceDraftInput,
  deps: Pick<ExecuteAccountingDeps, 'stateDir' | 'companyScope' | 'now' | 'checkPeriods'>,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;
  let createdIvnum: string | undefined;

  return executeAccounting<ApInvoiceDraftInput & Record<string, unknown>, ApInvoicePlan>(
    {
      input: input as ApInvoiceDraftInput & Record<string, unknown>,
      dryRun: input.dryRun,
    },
    {
      tool: 'acct_ap_invoice_draft',
      tier: 2,
      subjectOf: (i) => `${i.supName.trim()}:${i.booknum.trim()}`,

      preflight: async (i) => {
        const warnings: string[] = [];
        const supName = i.supName.trim();
        const debit: 'D' | 'C' = i.debit ?? 'D';

        // 1. Validate field lengths, allocation number, and exact-cent VAT split
        let booknum: string;
        let details: string;
        let split: VatSplitResult;
        let sdinumit: string | undefined;

        try {
          booknum = enforceFieldLimit('PINVOICES', 'BOOKNUM', i.booknum.trim(), {
            policy: 'reject',
          }).value;
          const detChecked = enforceFieldLimit('PINVOICES', 'DETAILS', i.details, {
            policy: i.detailsPolicy ?? 'reject',
          });
          details = detChecked.value;
          if (detChecked.truncated) {
            warnings.push(
              `Truncated PINVOICES.DETAILS from ${detChecked.originalLength} to ${detChecked.limit} chars.`,
            );
          }

          if (i.allocation?.mode === 'required') {
            const rawAlloc = (i.allocation.sdinumit ?? '').trim();
            if (!rawAlloc) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'ALLOCATION_NUMBER_REQUIRED',
                    detail:
                      'allocation.mode="required" demands a 9-digit allocation number (SDINUMIT).',
                  },
                },
              };
            }
            if (!ALLOCATION_RE.test(rawAlloc)) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'ALLOCATION_NUMBER_INVALID',
                    detail: 'SDINUMIT must be exactly 9 digits.',
                  },
                },
              };
            }
            sdinumit = rawAlloc;
          } else if (i.allocation?.sdinumit?.trim()) {
            const rawAlloc = i.allocation.sdinumit.trim();
            if (!ALLOCATION_RE.test(rawAlloc)) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'ALLOCATION_NUMBER_INVALID',
                    detail: 'Optional SDINUMIT must be exactly 9 digits when supplied.',
                  },
                },
              };
            }
            sdinumit = rawAlloc;
          }

          const netCents = parseDecimalToCents(i.netAmount);
          const vatCents = parseDecimalToCents(i.vatAmount);
          const grossCents = parseDecimalToCents(i.grossAmount);
          split = computeVatSplitLines({
            mode: i.vatMode,
            netCents,
            vatCents,
            grossCents,
            partialRatio: i.vatPartialRatio ?? config.accounting?.vatPartialRatio,
            vatRounding: config.accounting?.vatRounding ?? 'line',
          });
        } catch (err) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: (err as { code?: string })?.code ?? 'INVALID_INPUT',
                detail: err instanceof Error ? err.message : String(err),
              },
            },
          };
        }

        // 2. Live uncached duplicate guard on (SUPNAME, BOOKNUM) across drafts & finals
        const dupRes = await fetchAllODataPages<Record<string, unknown>>(client, 'PINVOICES', {
          filter: `SUPNAME eq '${escapeODataString(supName)}' and BOOKNUM eq '${escapeODataString(booknum)}'`,
          select: ['IVNUM', 'SUPNAME', 'BOOKNUM', 'DEBIT', 'STATDES', 'FINAL', 'TOTPRICE', 'VAT'],
          moneyFields: PINV_MONEY_FIELDS,
          maxPages: 5,
          cache: false,
        });
        if (!dupRes.complete) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'DUPLICATE_CHECK_INCOMPLETE',
                detail: `Duplicate check on PINVOICES (${supName}, ${booknum}) was incomplete.`,
              },
            },
          };
        }
        const sameDebitExisting = dupRes.rows.find(
          (r) =>
            String(r.DEBIT ?? 'D')
              .trim()
              .toUpperCase() === debit,
        );
        if (sameDebitExisting) {
          return {
            kind: 'already-done',
            previewSummary: {
              existingIvnum: sameDebitExisting.IVNUM,
              supName,
              booknum,
              statusDesc: sameDebitExisting.STATDES ?? null,
              final: sameDebitExisting.FINAL === 'Y',
              totPrice: formatCents(fieldCents(sameDebitExisting.TOTPRICE)),
            },
          };
        }

        // 3. Verify active supplier & expense GL account
        const supRes = await fetchAllODataPages<Record<string, unknown>>(client, 'SUPPLIERS', {
          filter: `SUPNAME eq '${escapeODataString(supName)}'`,
          select: ['SUPNAME', 'SUPDES', 'CODE'],
          maxPages: 2,
          cache: false,
        });
        if (supRes.rows.length !== 1) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'SUPPLIER_NOT_FOUND',
                detail: `Supplier '${supName}' was not found uniquely in SUPPLIERS (matched ${supRes.rows.length}).`,
              },
            },
          };
        }

        const expenseAccount = i.expenseAccount.trim();
        const accRes = await fetchAllODataPages<Record<string, unknown>>(client, 'ACCOUNTS', {
          filter: `ACCNAME eq '${escapeODataString(expenseAccount)}'`,
          select: ['ACCNAME', 'ACCDES'],
          maxPages: 2,
          cache: false,
        });
        if (accRes.rows.length !== 1) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'ACCOUNT_NOT_FOUND',
                detail: `Expense GL account '${expenseAccount}' was not found in ACCOUNTS.`,
              },
            },
          };
        }

        const currency =
          i.currency?.trim() ||
          (supRes.rows[0].CODE ? String(supRes.rows[0].CODE).trim() : '') ||
          config.accounting?.localCurrency ||
          'ILS';
        const partName = (i.partName ?? '000').trim() || '000';
        const scopeKey = `${company}:acct_ap_invoice_draft:${supName}:${booknum}:${debit}`;

        return {
          kind: 'ready',
          plan: {
            supName,
            booknum,
            ivDate: i.ivDate,
            debit,
            currency,
            details,
            sdinumit,
            expenseAccount,
            partName,
            split,
          },
          dates: [i.ivDate],
          lockClaims: [entityLockClaim('event', company, `PINV:${supName}:${booknum}:${debit}`)],
          scopeKey,
          amounts: {
            gross: formatCents(split.totalGrossCents),
            deductibleNet: formatCents(split.deductibleNetCents),
            deductibleVat: formatCents(split.deductibleVatCents),
            nonDeductibleGross: formatCents(split.nonDeductibleGrossCents),
          },
          previewSummary: {
            supName,
            booknum,
            ivDate: i.ivDate,
            debit,
            currency,
            details,
            ...(sdinumit ? { sdinumit } : {}),
            expenseAccount,
            vatMode: i.vatMode,
            lines: split.lines.map((l) => ({
              label: l.label,
              vatFlag: l.vatFlag,
              price: formatCents(l.priceCents),
              expectedVat: formatCents(l.expectedVatCents),
            })),
            expectedGross: formatCents(split.totalGrossCents),
            expectedDeductibleVat: formatCents(split.deductibleVatCents),
            note: 'Creates a DRAFT only; finalize via priority_close_invoice after review.',
            ...(warnings.length ? { warnings } : {}),
          },
        };
      },

      dispatch: async (_i, plan) => {
        const res = await client.create<Record<string, unknown>>(
          'PINVOICES',
          {
            SUPNAME: plan.supName,
            BOOKNUM: plan.booknum,
            IVDATE: `${plan.ivDate}T00:00:00Z`,
            DEBIT: plan.debit,
            CODE: plan.currency,
            DETAILS: plan.details,
            ...(plan.sdinumit ? { SDINUMIT: plan.sdinumit } : {}),
            PINVOICEITEMS_SUBFORM: plan.split.lines.map((l) => ({
              PARTNAME: plan.partName,
              TQUANT: 1,
              PRICE: centsToODataNumber(l.priceCents),
              ACCNAME: plan.expenseAccount,
              VATFLAG: l.vatFlag,
              PDES: plan.details,
            })),
          },
          { retryMode: 'never' },
        );
        createdIvnum = res?.IVNUM ? String(res.IVNUM).trim() : undefined;
        return {
          dispatched: true,
          detail: createdIvnum
            ? `Created PINVOICES draft ${createdIvnum}.`
            : 'Dispatched PINVOICES POST.',
        };
      },

      verify: async (_i, plan) => {
        // NEVER include VATFLAG in $select (Priority rejects $select=VATFLAG on PINVOICEITEMS)!
        const filter = createdIvnum
          ? `IVNUM eq '${escapeODataString(createdIvnum)}' and SUPNAME eq '${escapeODataString(plan.supName)}'`
          : `SUPNAME eq '${escapeODataString(plan.supName)}' and BOOKNUM eq '${escapeODataString(plan.booknum)}'`;
        const res = await fetchAllODataPages<Record<string, unknown>>(client, 'PINVOICES', {
          filter,
          select: [
            'IVNUM',
            'DEBIT',
            'IVTYPE',
            'SUPNAME',
            'BOOKNUM',
            'STATDES',
            'FINAL',
            'TOTPRICE',
            'VAT',
          ],
          expand: ['PINVOICEITEMS_SUBFORM'],
          moneyFields: PINV_MONEY_FIELDS,
          maxPages: 5,
          cache: false,
        });
        const row = res.rows.find(
          (r) =>
            String(r.DEBIT ?? 'D')
              .trim()
              .toUpperCase() === plan.debit,
        );
        if (!row) {
          return {
            verified: false,
            detail: `Created PINVOICES draft (${plan.supName}/${plan.booknum}) not visible in uncached readback.`,
          };
        }
        const ivnum = String(row.IVNUM ?? '').trim();
        const isDraft =
          TEMP_INV_RE.test(ivnum) &&
          String(row.STATDES ?? '').trim() === 'טיוטא' &&
          String(row.FINAL ?? '').toUpperCase() !== 'Y';
        const obsGross = fieldCents(row.TOTPRICE);
        const obsVat = fieldCents(row.VAT);
        const subLines = Array.isArray(row.PINVOICEITEMS_SUBFORM)
          ? (row.PINVOICEITEMS_SUBFORM as Array<Record<string, unknown>>)
          : [];
        const accountsMatch =
          subLines.length === plan.split.lines.length &&
          subLines.every((l) => String(l.ACCNAME ?? '').trim() === plan.expenseAccount);

        // Allow <= 1 agora rounding difference between Priority's line VAT engine and expected
        const grossDiff = obsGross - plan.split.totalGrossCents;
        const absGrossDiff = grossDiff < 0n ? -grossDiff : grossDiff;
        if (!isDraft || absGrossDiff > 1n || !accountsMatch) {
          return {
            verified: false,
            detail: `PINVOICES readback mismatch on ${ivnum}: isDraft=${isDraft}, totPrice=${formatCents(obsGross)} (expected ${formatCents(plan.split.totalGrossCents)}), vat=${formatCents(obsVat)}, accountsMatch=${accountsMatch}.`,
          };
        }

        return {
          verified: true,
          verifiedRef: ivnum,
          detail: `Verified PINVOICES draft ${ivnum} (TOTPRICE=${formatCents(obsGross)}, VAT=${formatCents(obsVat)}).`,
          data: {
            ivnum,
            supName: plan.supName,
            booknum: plan.booknum,
            totPrice: formatCents(obsGross),
            vat: formatCents(obsVat),
            lineCount: subLines.length,
          },
        };
      },
    },
    {
      client,
      config,
      companyScope: company,
      stateDir: deps.stateDir,
      now: deps.now,
      checkPeriods: deps.checkPeriods,
    },
  );
}
