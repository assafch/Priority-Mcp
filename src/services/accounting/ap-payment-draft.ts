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
  fetchAllODataPages,
  fetchAllSubformPages,
  fieldCents,
} from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { type TextLimitPolicy, enforceFieldLimit } from '../../lib/accounting/text-limits.js';
import { escapeODataString } from '../../lib/sanitize.js';
import type { FormEditStep, SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';

/**
 * `acct_ap_payment_draft` — Tier 2 supplier payment / bank transfer draft (`QINVOICES` + `HFNCITEMS2` + `HFNCITEMS`).
 *
 * Enforces Master Plan §0 #5 & §2.2 #15:
 *  - Duplicate guard on `QINVOICES.BOOKNUM` (returns `already-done` if final or already complete).
 *  - Verifies `IVBALANCE >= paySum` on every target invoice (refuses `OVERPAY`).
 *  - Partial payment two-step order:
 *      1. `HFNCITEMS2`: `PAYFLAG='Y'` (creates the `HFNCITEMS` row)
 *      2. `HFNCITEMS`: edit `DEBIT=paySum` for partial payments
 *  - Tracks exact per-mark stage (`unflagged` | `flagged-needs-debit-edit` | `ready`) for safe resume!
 *  - Supplier advances: `newRow` on `HFNCITEMS` setting `DEBIT` (NEVER writes `ACCNAME`).
 *  - Uncached OData readback verifies `TOTPRICE == Σmarks + advance` and zero `flagged-needs-debit-edit` rows.
 */

export type ApPaymentMarkStage = 'unflagged' | 'flagged-needs-debit-edit' | 'ready';

export interface ApPaymentMarkInput {
  ivnum: string;
  paySum: string;
  isPartial?: boolean;
}

export interface ApPaymentDraftInput {
  accName: string;
  cashName: string;
  booknum: string;
  ivDate: string;
  payDate: string;
  currency?: string;
  details: string;
  detailsPolicy?: TextLimitPolicy;
  marks?: ApPaymentMarkInput[];
  advance?: {
    amount: string;
    details?: string;
  };
  resumeDraftIvnum?: string;
  dryRun?: boolean;
}

export interface ApPaymentDraftDeps
  extends Pick<ExecuteAccountingDeps, 'stateDir' | 'companyScope' | 'now' | 'checkPeriods'> {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
}

interface CheckedMark {
  ivnum: string;
  paySumCents: bigint;
  ivBalanceCents: bigint;
  isPartial: boolean;
  stage: ApPaymentMarkStage;
  observedDebitCents?: bigint;
}

interface ApPaymentDraftPlan {
  accName: string;
  cashName: string;
  booknum: string;
  ivDate: string;
  payDate: string;
  currency: string;
  details: string;
  existingDraftIvnum?: string;
  marks: CheckedMark[];
  advance?: { amountCents: bigint; details?: string; alreadyPresent: boolean };
  expectedTotalCents: bigint;
}

const TEMP_DOC_RE = /^T\d+$/;
const PAY_MONEY_FIELDS = new Set([
  'TOTPRICE',
  'IVBALANCE',
  'BALANCE',
  'DEBIT',
  'CREDIT',
  'DEBIT1',
  'CREDIT1',
]);

async function readSupplierOpenBalances(
  client: PriorityClient,
  accName: string,
  ivnums: string[],
): Promise<Map<string, bigint>> {
  const map = new Map<string, bigint>();
  if (ivnums.length === 0) return map;

  // Query PINVOICES directly for IVBALANCE (authoritative supplier invoice balances)
  const filter = ivnums.map((n) => `IVNUM eq '${escapeODataString(n)}'`).join(' or ');
  const pinvRes = await fetchAllODataPages<Record<string, unknown>>(client, 'PINVOICES', {
    filter,
    select: ['IVNUM', 'SUPNAME', 'TOTPRICE', 'IVBALANCE', 'FINAL'],
    moneyFields: PAY_MONEY_FIELDS,
    maxPages: 5,
    cache: false,
  });
  for (const r of pinvRes.rows) {
    const iv = String(r.IVNUM ?? '').trim();
    if (!iv) continue;
    const rawBal = r.IVBALANCE ?? r.TOTPRICE;
    if (rawBal !== undefined && rawBal !== null) {
      map.set(iv, fieldCents(rawBal));
    }
  }

  // Fallback for any invoice not found in PINVOICES: check supplier ARFNCITEMS3_SUBFORM
  const missing = ivnums.filter((n) => !map.has(n));
  if (missing.length > 0) {
    try {
      const openRes = await fetchAllSubformPages<Record<string, unknown>>(
        client,
        'ACCOUNTS',
        accName,
        'ARFNCITEMS3_SUBFORM',
        { moneyFields: PAY_MONEY_FIELDS, maxPages: 10, cache: false },
      );
      for (const r of openRes.rows) {
        const ref = String(r.IVNUM ?? r.FNCIREF1 ?? '').trim();
        if (ref && missing.includes(ref) && !map.has(ref)) {
          const bal = fieldCents(r.CREDIT1 ?? r.CREDIT ?? r.IVBALANCE ?? r.BALANCE);
          if (bal > 0n) map.set(ref, bal);
        }
      }
    } catch {
      // Leave missing entries absent so preflight refuses honestly.
    }
  }

  return map;
}

function classifyExistingMarks(
  marks: Array<{ ivnum: string; paySumCents: bigint; ivBalanceCents: bigint; isPartial: boolean }>,
  existingLines: Record<string, unknown>[],
  advanceCents?: bigint,
): { checked: CheckedMark[]; advanceAlreadyPresent: boolean } {
  const byRef = new Map<string, bigint>();
  let advanceAlreadyPresent = false;

  for (const line of existingLines) {
    const ref = String(line.FNCIREF1 ?? line.IVNUM ?? '').trim();
    const debit = fieldCents(line.DEBIT ?? line.DEBIT1);
    if (ref) {
      byRef.set(ref, (byRef.get(ref) ?? 0n) + debit);
    } else if (advanceCents !== undefined && debit === advanceCents) {
      advanceAlreadyPresent = true;
    }
  }

  const checked: CheckedMark[] = marks.map((m) => {
    const obs = byRef.get(m.ivnum);
    let stage: ApPaymentMarkStage;
    if (obs === undefined) {
      stage = 'unflagged';
    } else if (obs === m.paySumCents) {
      stage = 'ready';
    } else {
      stage = 'flagged-needs-debit-edit';
    }
    return {
      ...m,
      stage,
      ...(obs !== undefined ? { observedDebitCents: obs } : {}),
    };
  });

  return { checked, advanceAlreadyPresent };
}

export async function runApPaymentDraft(
  client: PriorityClient,
  config: Config,
  input: ApPaymentDraftInput,
  deps: ApPaymentDraftDeps,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;

  return executeAccounting<ApPaymentDraftInput & Record<string, unknown>, ApPaymentDraftPlan>(
    {
      input: input as ApPaymentDraftInput & Record<string, unknown>,
      dryRun: input.dryRun,
    },
    {
      tool: 'acct_ap_payment_draft',
      tier: 2,
      subjectOf: (i) => `${i.accName.trim()}:${i.booknum.trim()}`,

      preflight: async (i) => {
        const accName = i.accName.trim();
        const cashName = i.cashName.trim();
        const booknum = i.booknum.trim();
        const currency = (i.currency ?? config.accounting?.localCurrency ?? 'ILS').trim();

        if (!deps.runSdkJob) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'admin-config',
              refusal: {
                code: 'SDK_REQUIRED',
                detail: 'Supervised Web SDK worker is required for QINVOICES payment drafts.',
              },
            },
          };
        }

        const rawMarks = i.marks ?? [];
        if (rawMarks.length === 0 && !i.advance) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'EMPTY_PAYMENT',
                detail: 'Supply at least one invoice mark or an advance amount.',
              },
            },
          };
        }

        const warnings: string[] = [];
        let checkedDetails: string;
        let advanceDetails: string | undefined;
        let advanceCents: bigint | undefined;
        const parsedMarks: Array<{ ivnum: string; paySumCents: bigint; isPartial: boolean }> = [];
        const seenInv = new Set<string>();

        try {
          const det = enforceFieldLimit('QINVOICES', 'DETAILS', i.details, {
            policy: i.detailsPolicy ?? 'reject',
          });
          checkedDetails = det.value;
          if (det.truncated) warnings.push(`Truncated QINVOICES.DETAILS to ${det.limit} chars.`);

          for (const m of rawMarks) {
            const ivnum = m.ivnum.trim();
            if (seenInv.has(ivnum)) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'DUPLICATE_INVOICE_MARK',
                    detail: `Invoice '${ivnum}' appears more than once in marks[].`,
                  },
                },
              };
            }
            seenInv.add(ivnum);
            const paySumCents = parseDecimalToCents(m.paySum);
            if (paySumCents <= 0n) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'INVALID_PAYMENT_AMOUNT',
                    detail: `paySum for invoice '${ivnum}' must be positive.`,
                  },
                },
              };
            }
            parsedMarks.push({ ivnum, paySumCents, isPartial: Boolean(m.isPartial) });
          }

          if (i.advance) {
            advanceCents = parseDecimalToCents(i.advance.amount);
            if (advanceCents <= 0n) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'INVALID_PAYMENT_AMOUNT',
                    detail: 'Advance amount must be positive.',
                  },
                },
              };
            }
            if (i.advance.details) {
              const ad = enforceFieldLimit('FNCITEMS', 'DETAILS', i.advance.details, {
                policy: i.detailsPolicy ?? 'reject',
              });
              advanceDetails = ad.value;
            }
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

        // 1. Check live QINVOICES by BOOKNUM (duplicate guard & safe resume inspection)
        const existingRes = await fetchAllODataPages<Record<string, unknown>>(client, 'QINVOICES', {
          filter: `BOOKNUM eq '${escapeODataString(booknum)}'`,
          select: ['IVNUM', 'ACCNAME', 'CASHNAME', 'BOOKNUM', 'FINAL', 'TOTPRICE', 'STATDES'],
          moneyFields: PAY_MONEY_FIELDS,
          maxPages: 5,
          cache: false,
        });
        if (!existingRes.complete) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'DUPLICATE_CHECK_INCOMPLETE',
                detail: 'Could not complete live QINVOICES BOOKNUM duplicate check.',
              },
            },
          };
        }

        const existingFinal = existingRes.rows.find(
          (r) => String(r.FINAL ?? '').toUpperCase() === 'Y',
        );
        if (existingFinal) {
          return {
            kind: 'already-done',
            previewSummary: {
              finalIvnum: String(existingFinal.IVNUM ?? '').trim(),
              booknum,
              accName: String(existingFinal.ACCNAME ?? accName).trim(),
              total: formatCents(fieldCents(existingFinal.TOTPRICE)),
            },
          };
        }

        const existingDraft = existingRes.rows.find((r) =>
          TEMP_DOC_RE.test(String(r.IVNUM ?? '').trim()),
        );
        const existingDraftIvnum = existingDraft
          ? String(existingDraft.IVNUM ?? '').trim()
          : undefined;
        if (
          i.resumeDraftIvnum &&
          existingDraftIvnum &&
          existingDraftIvnum !== i.resumeDraftIvnum.trim()
        ) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'RESUME_DRAFT_MISMATCH',
                detail: `BOOKNUM '${booknum}' belongs to draft '${existingDraftIvnum}', not resumeDraftIvnum '${i.resumeDraftIvnum.trim()}'.`,
              },
            },
          };
        }

        // 2. Verify IVBALANCE >= paySum on every target invoice (refuse OVERPAY!)
        const balances = await readSupplierOpenBalances(
          client,
          accName,
          parsedMarks.map((m) => m.ivnum),
        );
        const marksWithBalances: Array<{
          ivnum: string;
          paySumCents: bigint;
          ivBalanceCents: bigint;
          isPartial: boolean;
        }> = [];

        for (const m of parsedMarks) {
          const bal = balances.get(m.ivnum);
          if (bal === undefined) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'INVOICE_BALANCE_UNKNOWN',
                  detail: `Could not verify open IVBALANCE for supplier invoice '${m.ivnum}'.`,
                },
              },
            };
          }
          if (m.paySumCents > bal) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'OVERPAY',
                  detail: `paySum ${formatCents(m.paySumCents)} exceeds open IVBALANCE ${formatCents(bal)} on invoice '${m.ivnum}'.`,
                  ivnum: m.ivnum,
                  paySum: formatCents(m.paySumCents),
                  ivBalance: formatCents(bal),
                },
              },
            };
          }
          const isPartial = m.isPartial || m.paySumCents < bal;
          marksWithBalances.push({
            ivnum: m.ivnum,
            paySumCents: m.paySumCents,
            ivBalanceCents: bal,
            isPartial,
          });
        }

        const expectedTotalCents =
          marksWithBalances.reduce((acc, m) => acc + m.paySumCents, 0n) + (advanceCents ?? 0n);

        // 3. Inspect existing draft HFNCITEMS_SUBFORM lines for safe stage tracking & resume
        let existingLines: Record<string, unknown>[] = [];
        if (existingDraftIvnum) {
          const lineRes = await fetchAllSubformPages<Record<string, unknown>>(
            client,
            'QINVOICES',
            existingDraftIvnum,
            'HFNCITEMS_SUBFORM',
            { moneyFields: PAY_MONEY_FIELDS, maxPages: 10, cache: false },
          );
          if (!lineRes.complete) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'EXISTING_DRAFT_UNREADABLE',
                  detail: `Could not read HFNCITEMS_SUBFORM on existing draft '${existingDraftIvnum}'.`,
                },
              },
            };
          }
          existingLines = lineRes.rows;
        }

        const { checked, advanceAlreadyPresent } = classifyExistingMarks(
          marksWithBalances,
          existingLines,
          advanceCents,
        );

        const allMarksReady = checked.every((m) => m.stage === 'ready');
        const advanceReady = advanceCents === undefined || advanceAlreadyPresent;
        const obsDraftTotal = existingDraft ? fieldCents(existingDraft.TOTPRICE) : 0n;

        if (
          existingDraftIvnum &&
          allMarksReady &&
          advanceReady &&
          obsDraftTotal === expectedTotalCents
        ) {
          return {
            kind: 'already-done',
            previewSummary: {
              draftIvnum: existingDraftIvnum,
              booknum,
              accName,
              total: formatCents(obsDraftTotal),
              stages: checked.map((m) => ({
                ivnum: m.ivnum,
                paySum: formatCents(m.paySumCents),
                stage: m.stage,
              })),
            },
          };
        }

        const scopeKey = `${company}:acct_ap_payment_draft:${booknum}`;
        return {
          kind: 'ready',
          plan: {
            accName,
            cashName,
            booknum,
            ivDate: i.ivDate,
            payDate: i.payDate,
            currency,
            details: checkedDetails,
            existingDraftIvnum,
            marks: checked,
            ...(advanceCents !== undefined
              ? {
                  advance: {
                    amountCents: advanceCents,
                    details: advanceDetails,
                    alreadyPresent: advanceAlreadyPresent,
                  },
                }
              : {}),
            expectedTotalCents,
          },
          dates: [i.ivDate, i.payDate],
          lockClaims: [entityLockClaim('event', company, `qinv:${booknum}`)],
          scopeKey,
          amounts: { expectedTotal: formatCents(expectedTotalCents) },
          previewSummary: {
            action: existingDraftIvnum ? 'resume-draft' : 'create-draft',
            ...(existingDraftIvnum ? { existingDraftIvnum } : {}),
            accName,
            cashName,
            booknum,
            ivDate: i.ivDate,
            payDate: i.payDate,
            currency,
            expectedTotal: formatCents(expectedTotalCents),
            stages: checked.map((m) => ({
              ivnum: m.ivnum,
              paySum: formatCents(m.paySumCents),
              ivBalance: formatCents(m.ivBalanceCents),
              isPartial: m.isPartial,
              stage: m.stage,
            })),
            ...(advanceCents !== undefined
              ? {
                  advance: {
                    amount: formatCents(advanceCents),
                    alreadyPresent: advanceAlreadyPresent,
                  },
                }
              : {}),
            ...(warnings.length ? { warnings } : {}),
          },
        };
      },

      dispatch: async (_i, plan) => {
        if (!deps.runSdkJob) {
          return {
            dispatched: false,
            errorCode: 'SDK_REQUIRED',
            detail: 'Supervised Web SDK worker is not available.',
          };
        }

        const steps: FormEditStep[] = [];
        if (plan.existingDraftIvnum) {
          steps.push({
            action: 'locate',
            locate: {
              form: 'QINVOICES',
              filter: [{ field: 'BOOKNUM', fromval: plan.booknum }],
              match: { equals: { IVNUM: plan.existingDraftIvnum, ACCNAME: plan.accName } },
              requireUnique: true,
            },
          });
        } else {
          steps.push(
            { action: 'newRow' },
            { action: 'fieldUpdate', column: 'ACCNAME', value: plan.accName },
            { action: 'fieldUpdate', column: 'CASHNAME', value: plan.cashName },
            { action: 'fieldUpdate', column: 'CODE', value: plan.currency },
            { action: 'fieldUpdate', column: 'IVDATE', value: plan.ivDate },
            { action: 'fieldUpdate', column: 'PAYDATE', value: plan.payDate },
            { action: 'fieldUpdate', column: 'BOOKNUM', value: plan.booknum },
            { action: 'fieldUpdate', column: 'DETAILS', value: plan.details },
            { action: 'saveRow' },
          );
        }

        // Step 1: Flag unflagged invoices in HFNCITEMS2 with PAYFLAG='Y' (creates HFNCITEMS rows)
        const toFlag = plan.marks.filter((m) => m.stage === 'unflagged');
        if (toFlag.length > 0) {
          steps.push({ action: 'enterSubform', subform: 'HFNCITEMS2' });
          for (const m of toFlag) {
            steps.push(
              {
                action: 'locate',
                locate: {
                  form: 'HFNCITEMS2',
                  filter: [{ field: 'IVNUM', fromval: m.ivnum }],
                  match: { equals: { IVNUM: m.ivnum } },
                  requireUnique: true,
                },
              },
              { action: 'fieldUpdate', column: 'PAYFLAG', value: 'Y' },
              { action: 'saveRow' },
            );
          }
          steps.push({ action: 'leaveSubform' });
        }

        // Step 2: Edit DEBIT=paySum in HFNCITEMS for partial marks (either newly flagged or resumed from flagged-needs-debit-edit)
        const needDebitEdit = plan.marks.filter(
          (m) => m.stage === 'flagged-needs-debit-edit' || (m.stage === 'unflagged' && m.isPartial),
        );
        const needAdvance = Boolean(plan.advance && !plan.advance.alreadyPresent);

        if (needDebitEdit.length > 0 || needAdvance) {
          steps.push({ action: 'enterSubform', subform: 'HFNCITEMS' });
          for (const m of needDebitEdit) {
            steps.push(
              {
                action: 'locate',
                locate: {
                  form: 'HFNCITEMS',
                  filter: [{ field: 'FNCIREF1', fromval: m.ivnum }],
                  match: { equals: { FNCIREF1: m.ivnum } },
                  requireUnique: true,
                },
              },
              {
                action: 'fieldUpdate',
                column: 'DEBIT',
                value: centsToODataNumber(m.paySumCents),
              },
              { action: 'saveRow' },
            );
          }
          if (needAdvance && plan.advance) {
            // Advance row: newRow WITHOUT writing ACCNAME (Priority derives supplier account from QINVOICES header)
            steps.push(
              { action: 'newRow' },
              {
                action: 'fieldUpdate',
                column: 'DEBIT',
                value: centsToODataNumber(plan.advance.amountCents),
              },
            );
            if (plan.advance.details) {
              steps.push({
                action: 'fieldUpdate',
                column: 'DETAILS',
                value: plan.advance.details,
              });
            }
            steps.push({ action: 'saveRow' });
          }
          steps.push({ action: 'leaveSubform' });
        }

        const sdkRes = await deps.runSdkJob({
          kind: 'form-edit',
          contract: {
            form: 'QINVOICES',
            autoRetrieve: 0,
            steps,
          },
        });
        return {
          dispatched: sdkRes.dispatched,
          cancelled: sdkRes.outcome === 'cancelled',
          errorCode: sdkRes.errorCode,
          detail: sdkRes.ok
            ? `Dispatched QINVOICES payment draft (BOOKNUM=${plan.booknum}).`
            : (sdkRes.error ?? 'QINVOICES SDK edit failed.'),
        };
      },

      verify: async (_i, plan) => {
        const qRes = await fetchAllODataPages<Record<string, unknown>>(client, 'QINVOICES', {
          filter: `BOOKNUM eq '${escapeODataString(plan.booknum)}'`,
          select: ['IVNUM', 'ACCNAME', 'CASHNAME', 'BOOKNUM', 'FINAL', 'TOTPRICE'],
          moneyFields: PAY_MONEY_FIELDS,
          maxPages: 5,
          cache: false,
        });
        const draft = qRes.rows.find(
          (r) =>
            TEMP_DOC_RE.test(String(r.IVNUM ?? '').trim()) &&
            String(r.FINAL ?? '').toUpperCase() !== 'Y',
        );
        if (!draft) {
          return {
            verified: false,
            detail: `QINVOICES draft with BOOKNUM='${plan.booknum}' not visible in uncached readback.`,
          };
        }
        const draftIvnum = String(draft.IVNUM ?? '').trim();
        const lineRes = await fetchAllSubformPages<Record<string, unknown>>(
          client,
          'QINVOICES',
          draftIvnum,
          'HFNCITEMS_SUBFORM',
          { moneyFields: PAY_MONEY_FIELDS, maxPages: 10, cache: false },
        );
        if (!lineRes.complete) {
          return {
            verified: false,
            detail: `Readback of HFNCITEMS_SUBFORM on ${draftIvnum} was incomplete.`,
          };
        }

        const { checked, advanceAlreadyPresent } = classifyExistingMarks(
          plan.marks.map((m) => ({
            ivnum: m.ivnum,
            paySumCents: m.paySumCents,
            ivBalanceCents: m.ivBalanceCents,
            isPartial: m.isPartial,
          })),
          lineRes.rows,
          plan.advance?.amountCents,
        );

        const obsTotal = fieldCents(draft.TOTPRICE);
        const allReady = checked.every((m) => m.stage === 'ready');
        const advOk = !plan.advance || advanceAlreadyPresent;
        const totOk = obsTotal === plan.expectedTotalCents;

        const stages = checked.map((m) => ({
          ivnum: m.ivnum,
          paySum: formatCents(m.paySumCents),
          observedDebit:
            m.observedDebitCents !== undefined ? formatCents(m.observedDebitCents) : null,
          stage: m.stage,
        }));

        if (!allReady || !advOk || !totOk) {
          const pendingPartial = checked.filter((m) => m.stage === 'flagged-needs-debit-edit');
          return {
            verified: false,
            detail: `AP payment draft ${draftIvnum} incomplete: totOk=${totOk} (${formatCents(obsTotal)}/${formatCents(plan.expectedTotalCents)}), allReady=${allReady}, flaggedNeedsDebitEdit=${pendingPartial.length}, advanceOk=${advOk}.`,
            data: {
              draftIvnum,
              booknum: plan.booknum,
              observedTotal: formatCents(obsTotal),
              expectedTotal: formatCents(plan.expectedTotalCents),
              stages,
            },
          };
        }

        return {
          verified: true,
          verifiedRef: draftIvnum,
          detail: `Verified AP payment draft ${draftIvnum} (BOOKNUM=${plan.booknum}, TOTPRICE=${formatCents(obsTotal)}).`,
          data: {
            draftIvnum,
            booknum: plan.booknum,
            accName: plan.accName,
            cashName: plan.cashName,
            total: formatCents(obsTotal),
            stages,
            ...(plan.advance ? { advanceAmount: formatCents(plan.advance.amountCents) } : {}),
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
