import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { type ExecuteAccountingDeps, executeAccounting } from '../../lib/accounting/execution.js';
import { entityLockClaim } from '../../lib/accounting/locks.js';
import {
  centsToODataNumber,
  formatCents,
  parseDecimalToCents,
} from '../../lib/accounting/money.js';
import {
  extractIsoDate,
  fetchAllODataPages,
  fieldCents,
  odataDateLiteral,
} from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { type TextLimitPolicy, enforceFieldLimit } from '../../lib/accounting/text-limits.js';
import { escapeODataString } from '../../lib/sanitize.js';

/**
 * `acct_ar_receipt_draft` — Tier 2 customer receipt draft (`TINVOICES` + `TPAYMENT_SUBFORM` +
 * optional `TFNCITEMS_SUBFORM`).
 *
 * Enforces:
 *  - Live uncached duplicate guard over lookback window:
 *      - Cheques: exact tuple `(BANKCODE, BRANCH, PAYACCOUNT, CARDNUM)`
 *      - Transfers / cards: exact `(CUSTNAME, PAYDATE, QPRICE, reference/CARDNUM)`
 *  - Exact-cent total verification (`TOTPRICE == Σpayments > 0`, `DIFF == 0` in readback).
 *  - Single-attempt `POST TINVOICES` (`retryMode: 'never'`) + uncached OData readback.
 */

export interface ArPaymentLineInput {
  kind: 'cheque' | 'transfer' | 'card' | 'cash';
  paymentCode?: string;
  payDate: string;
  amount: string;
  cardNum?: string;
  bankCode?: string;
  branch?: string;
  payAccount?: string;
  reference?: string;
}

export interface ArAllocationLineInput {
  fncIRef1: string;
  ivCode?: string;
  credit: string;
}

export interface ArReceiptDraftInput {
  custName: string;
  cashName: string;
  ivDate: string;
  currency?: string;
  details?: string;
  detailsPolicy?: TextLimitPolicy;
  payments: ArPaymentLineInput[];
  allocations?: ArAllocationLineInput[];
  lookbackDays?: number;
  dryRun?: boolean;
}

interface CheckedPaymentLine {
  kind: ArPaymentLineInput['kind'];
  paymentCode?: string;
  payDate: string;
  amountCents: bigint;
  cardNum: string;
  bankCode: string;
  branch: string;
  payAccount: string;
}

interface CheckedAllocationLine {
  fncIRef1: string;
  ivCode?: string;
  creditCents: bigint;
}

interface ArReceiptPlan {
  custName: string;
  cashName: string;
  ivDate: string;
  currency: string;
  details?: string;
  payments: CheckedPaymentLine[];
  allocations: CheckedAllocationLine[];
  totalCents: bigint;
}

const TINV_MONEY_FIELDS = new Set(['TOTPRICE', 'DIFF', 'QPRICE', 'CREDIT', 'SUM']);
const TEMP_INV_RE = /^T\d+$/;

function chequeKey(p: {
  bankCode: string;
  branch: string;
  payAccount: string;
  cardNum: string;
}): string {
  return `${p.bankCode.trim()}|${p.branch.trim()}|${p.payAccount.trim()}|${p.cardNum.trim()}`;
}

function transferKey(p: { payDate: string; amountCents: bigint; cardNum: string }): string {
  return `${p.payDate}|${p.amountCents.toString()}|${p.cardNum.trim()}`;
}

function subtractDaysIso(isoDate: string, days: number): string {
  const ms = Date.parse(`${isoDate}T00:00:00Z`) - days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

export async function runArReceiptDraft(
  client: PriorityClient,
  config: Config,
  input: ArReceiptDraftInput,
  deps: Pick<ExecuteAccountingDeps, 'stateDir' | 'companyScope' | 'now' | 'checkPeriods'>,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;
  let createdIvnum: string | undefined;

  return executeAccounting<ArReceiptDraftInput & Record<string, unknown>, ArReceiptPlan>(
    {
      input: input as ArReceiptDraftInput & Record<string, unknown>,
      dryRun: input.dryRun,
    },
    {
      tool: 'acct_ar_receipt_draft',
      tier: 2,
      subjectOf: (i) => `${i.custName.trim()}:${i.ivDate}`,

      preflight: async (i) => {
        const warnings: string[] = [];
        const custName = i.custName.trim();
        const cashName = i.cashName.trim();

        if (!i.payments || i.payments.length === 0) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'NO_PAYMENTS',
                detail: 'Receipt draft requires at least one payment line.',
              },
            },
          };
        }

        let details: string | undefined;
        const checkedPayments: CheckedPaymentLine[] = [];
        const checkedAllocations: CheckedAllocationLine[] = [];
        let totalCents = 0n;
        let allocTotalCents = 0n;

        try {
          if (i.details !== undefined) {
            const detChecked = enforceFieldLimit('TINVOICES', 'DETAILS', i.details, {
              policy: i.detailsPolicy ?? 'reject',
            });
            details = detChecked.value;
            if (detChecked.truncated) {
              warnings.push(`Truncated TINVOICES.DETAILS to ${detChecked.limit} chars.`);
            }
          }

          for (const p of i.payments) {
            const amountCents = parseDecimalToCents(p.amount);
            if (amountCents <= 0n) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'NON_POSITIVE_PAYMENT',
                    detail: `Payment amount on ${p.payDate} must be > 0.`,
                  },
                },
              };
            }
            const cardNum = (p.cardNum ?? p.reference ?? '').trim();
            const bankCode = (p.bankCode ?? '').trim();
            const branch = (p.branch ?? '').trim();
            const payAccount = (p.payAccount ?? '').trim();

            if (p.kind === 'cheque' && (!bankCode || !branch || !payAccount || !cardNum)) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'CHEQUE_IDENTITY_INCOMPLETE',
                    detail:
                      'Cheque payment requires bankCode, branch, payAccount, and cardNum (cheque number) for duplicate protection.',
                  },
                },
              };
            }

            totalCents += amountCents;
            checkedPayments.push({
              kind: p.kind,
              paymentCode: p.paymentCode?.trim(),
              payDate: p.payDate,
              amountCents,
              cardNum,
              bankCode,
              branch,
              payAccount,
            });
          }

          for (const alloc of i.allocations ?? []) {
            const creditCents = parseDecimalToCents(alloc.credit);
            if (creditCents <= 0n) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'NON_POSITIVE_ALLOCATION',
                    detail: `Allocation for ${alloc.fncIRef1} must be > 0.`,
                  },
                },
              };
            }
            const refChecked = enforceFieldLimit('FNCITEMS', 'FNCIREF1', alloc.fncIRef1, {
              policy: 'reject',
            }).value;
            allocTotalCents += creditCents;
            checkedAllocations.push({
              fncIRef1: refChecked,
              ivCode: alloc.ivCode?.trim(),
              creditCents,
            });
          }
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

        if (allocTotalCents > totalCents) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'ALLOCATION_EXCEEDS_RECEIPT',
                detail: `Total invoice allocations (${formatCents(allocTotalCents)}) exceed total receipt payments (${formatCents(totalCents)}).`,
              },
            },
          };
        }

        // 2. Verify active customer & cashbook
        const custRes = await fetchAllODataPages<Record<string, unknown>>(client, 'CUSTOMERS', {
          filter: `CUSTNAME eq '${escapeODataString(custName)}'`,
          select: ['CUSTNAME', 'CUSTDES', 'CODE'],
          maxPages: 2,
          cache: false,
        });
        if (custRes.rows.length !== 1) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'CUSTOMER_NOT_FOUND',
                detail: `Customer '${custName}' was not found uniquely in CUSTOMERS.`,
              },
            },
          };
        }

        const cbRes = await fetchAllODataPages<Record<string, unknown>>(client, 'CASH_BANKS', {
          filter: `CASHNAME eq '${escapeODataString(cashName)}'`,
          select: ['CASHNAME', 'CASH', 'CODE'],
          maxPages: 2,
          cache: false,
        });
        if (cbRes.rows.length === 0) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'CASHBOOK_NOT_FOUND',
                detail: `Cashbook '${cashName}' was not found in CASH_BANKS.`,
              },
            },
          };
        }

        // 3. Live uncached duplicate check across customer receipts in lookback window
        const lookbackStart = subtractDaysIso(i.ivDate, i.lookbackDays ?? 180);
        const existingRes = await fetchAllODataPages<Record<string, unknown>>(client, 'TINVOICES', {
          filter: `CUSTNAME eq '${escapeODataString(custName)}' and IVDATE ge ${odataDateLiteral(lookbackStart)}`,
          select: [
            'IVNUM',
            'DEBIT',
            'IVTYPE',
            'CUSTNAME',
            'IVDATE',
            'STATDES',
            'FINAL',
            'TOTPRICE',
          ],
          expand: ['TPAYMENT_SUBFORM'],
          moneyFields: TINV_MONEY_FIELDS,
          maxPages: 20,
          cache: false,
        });
        if (!existingRes.complete) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'DUPLICATE_CHECK_INCOMPLETE',
                detail: `TINVOICES duplicate scan for '${custName}' was incomplete; refusing to write.`,
              },
            },
          };
        }

        const wantedCheques = new Set(
          checkedPayments.filter((p) => p.kind === 'cheque').map(chequeKey),
        );
        const wantedTransfers = new Set(
          checkedPayments
            .filter((p) => (p.kind === 'transfer' || p.kind === 'card') && p.cardNum)
            .map(transferKey),
        );

        for (const rec of existingRes.rows) {
          const stat = String(rec.STATDES ?? '').trim();
          if (stat === 'מבוטלת') continue;
          const pays = Array.isArray(rec.TPAYMENT_SUBFORM)
            ? (rec.TPAYMENT_SUBFORM as Array<Record<string, unknown>>)
            : [];
          for (const exPay of pays) {
            const cKey = chequeKey({
              bankCode: String(exPay.BANKCODE ?? ''),
              branch: String(exPay.BRANCH ?? ''),
              payAccount: String(exPay.PAYACCOUNT ?? ''),
              cardNum: String(exPay.CARDNUM ?? ''),
            });
            if (wantedCheques.has(cKey)) {
              return {
                kind: 'already-done',
                previewSummary: {
                  duplicateReason: 'cheque-tuple',
                  existingIvnum: rec.IVNUM,
                  existingFinal: rec.FINAL === 'Y',
                  chequeTuple: cKey,
                },
              };
            }
            const tKey = transferKey({
              payDate: extractIsoDate(exPay.PAYDATE) ?? '',
              amountCents: fieldCents(exPay.QPRICE),
              cardNum: String(exPay.CARDNUM ?? ''),
            });
            if (wantedTransfers.has(tKey)) {
              return {
                kind: 'already-done',
                previewSummary: {
                  duplicateReason: 'transfer-or-card-ref',
                  existingIvnum: rec.IVNUM,
                  existingFinal: rec.FINAL === 'Y',
                  paymentKey: tKey,
                },
              };
            }
          }
        }

        const currency =
          i.currency?.trim() ||
          (cbRes.rows[0].CODE ? String(cbRes.rows[0].CODE).trim() : '') ||
          config.accounting?.localCurrency ||
          'ILS';

        const dedupeAnchor =
          [...wantedCheques][0] ??
          [...wantedTransfers][0] ??
          `${custName}:${i.ivDate}:${totalCents.toString()}`;
        const scopeKey = `${company}:acct_ar_receipt_draft:${custName}:${dedupeAnchor}`;

        return {
          kind: 'ready',
          plan: {
            custName,
            cashName,
            ivDate: i.ivDate,
            currency,
            details,
            payments: checkedPayments,
            allocations: checkedAllocations,
            totalCents,
          },
          dates: [i.ivDate],
          lockClaims: [entityLockClaim('event', company, `TINV:${custName}:${dedupeAnchor}`)],
          scopeKey,
          amounts: { totalReceipt: formatCents(totalCents) },
          previewSummary: {
            custName,
            cashName,
            ivDate: i.ivDate,
            currency,
            paymentCount: checkedPayments.length,
            allocationCount: checkedAllocations.length,
            total: formatCents(totalCents),
            ...(warnings.length ? { warnings } : {}),
          },
        };
      },

      dispatch: async (_i, plan) => {
        const res = await client.create<Record<string, unknown>>(
          'TINVOICES',
          {
            CUSTNAME: plan.custName,
            CASHNAME: plan.cashName,
            IVDATE: `${plan.ivDate}T00:00:00Z`,
            CODE: plan.currency,
            ...(plan.details ? { DETAILS: plan.details } : {}),
            TPAYMENT_SUBFORM: plan.payments.map((p) => ({
              ...(p.paymentCode ? { PAYMENTCODE: p.paymentCode } : {}),
              PAYDATE: `${p.payDate}T00:00:00Z`,
              QPRICE: centsToODataNumber(p.amountCents),
              CODE: plan.currency,
              ...(p.cardNum ? { CARDNUM: p.cardNum } : {}),
              ...(p.bankCode ? { BANKCODE: p.bankCode } : {}),
              ...(p.branch ? { BRANCH: p.branch } : {}),
              ...(p.payAccount ? { PAYACCOUNT: p.payAccount } : {}),
            })),
            ...(plan.allocations.length > 0
              ? {
                  TFNCITEMS_SUBFORM: plan.allocations.map((a) => ({
                    FNCIREF1: a.fncIRef1,
                    ...(a.ivCode ? { IVCODE: a.ivCode } : {}),
                    CREDIT: centsToODataNumber(a.creditCents),
                  })),
                }
              : {}),
          },
          { retryMode: 'never' },
        );
        createdIvnum = res?.IVNUM ? String(res.IVNUM).trim() : undefined;
        return {
          dispatched: true,
          detail: createdIvnum
            ? `Created TINVOICES receipt draft ${createdIvnum}.`
            : 'Dispatched TINVOICES POST.',
        };
      },

      verify: async (_i, plan) => {
        if (!createdIvnum) {
          return {
            verified: false,
            detail: 'TINVOICES POST did not return created IVNUM; cannot verify uniquely.',
          };
        }
        const res = await fetchAllODataPages<Record<string, unknown>>(client, 'TINVOICES', {
          filter: `IVNUM eq '${escapeODataString(createdIvnum)}' and CUSTNAME eq '${escapeODataString(plan.custName)}'`,
          select: ['IVNUM', 'CUSTNAME', 'STATDES', 'FINAL', 'TOTPRICE', 'DIFF'],
          moneyFields: TINV_MONEY_FIELDS,
          maxPages: 2,
          cache: false,
        });
        const row = res.rows[0];
        if (!row) {
          return {
            verified: false,
            detail: `Created receipt draft ${createdIvnum} not visible in uncached TINVOICES readback.`,
          };
        }
        const ivnum = String(row.IVNUM ?? '').trim();
        const isDraft =
          TEMP_INV_RE.test(ivnum) &&
          String(row.STATDES ?? '').trim() === 'טיוטא' &&
          String(row.FINAL ?? '').toUpperCase() !== 'Y';
        const obsTotal = fieldCents(row.TOTPRICE);
        const obsDiff = fieldCents(row.DIFF);
        if (!isDraft || obsTotal !== plan.totalCents || obsDiff !== 0n) {
          return {
            verified: false,
            detail: `Receipt draft readback mismatch on ${ivnum}: isDraft=${isDraft}, totPrice=${formatCents(obsTotal)} (expected ${formatCents(plan.totalCents)}), diff=${formatCents(obsDiff)}.`,
          };
        }
        return {
          verified: true,
          verifiedRef: ivnum,
          detail: `Verified TINVOICES draft ${ivnum} (TOTPRICE=${formatCents(obsTotal)}, DIFF=0.00).`,
          data: {
            ivnum,
            custName: plan.custName,
            cashName: plan.cashName,
            totPrice: formatCents(obsTotal),
            diff: formatCents(obsDiff),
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
