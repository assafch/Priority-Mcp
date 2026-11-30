import { randomUUID } from 'node:crypto';
import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import {
  checkScopeQuarantine,
  recordAttemptOutcome,
  recordWriteIntent,
} from '../../lib/accounting/attempts.js';
import { type ExecuteAccountingDeps, executeAccounting } from '../../lib/accounting/execution.js';
import { entityLockClaim } from '../../lib/accounting/locks.js';
import { formatCents, parseDecimalToCents } from '../../lib/accounting/money.js';
import {
  extractIsoDate,
  fetchAllODataPages,
  fetchAllSubformPages,
  fieldCents,
} from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { escapeODataString } from '../../lib/sanitize.js';
import type { SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';

/**
 * `acct_ap_payment_close` — Tier 3 IRREVERSIBLE supplier payment closer (`CLOSEQIV` on `QINVOICES`).
 *
 * Key safety invariants (Master Plan §0 #5 & §2.2 #24):
 *  - Refuses to close if ANY partial-payment row in `HFNCITEMS_SUBFORM` still shows full balance
 *    instead of `paySum` (`PARTIAL_PAYMENT_DEBIT_NOT_EDITED`).
 *  - Refuses to close if `TOTPRICE != Σmarks + advance` (`PAYMENT_TOTAL_MISMATCH`).
 *  - Locates in Web SDK by `BOOKNUM` with full pagination (bypasses `IVNUM=T...` search bug).
 *  - Authoritative uncached OData readback confirms permanent payment number (`!T*`, `FINAL='Y'`,
 *    non-empty `FNCNUM`, matching `BOOKNUM` & `TOTPRICE`).
 *  - Schema accepts `items[]` capped by `config.accounting.docBatchMax` (default 1, max 5),
 *    stopping immediately on first non-`done` item.
 */

export interface ApPaymentCloseItemInput {
  ivnum: string;
  booknum: string;
  accName: string;
  expectedTotal: string;
  expectedMarks?: Array<{ ivnum: string; paySum: string }>;
  expectedAdvance?: string;
}

export interface ApPaymentCloseInput {
  items: ApPaymentCloseItemInput[];
  dryRun?: boolean;
  approvalCode?: string;
}

export interface ApPaymentCloseDeps
  extends Pick<
    ExecuteAccountingDeps,
    'stateDir' | 'companyScope' | 'now' | 'checkPeriods' | 'notifyOutOfBand' | 'elicitApproval'
  > {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
}

interface CheckedApCloseItem {
  ivnum: string;
  booknum: string;
  accName: string;
  expectedTotalCents: bigint;
  ivDate?: string;
  payDate?: string;
  scopeKey: string;
}

interface ApPaymentClosePlan {
  programName: string;
  items: CheckedApCloseItem[];
  totalBatchCents: bigint;
}

interface ClosedPaymentResult {
  draftIvnum: string;
  booknum: string;
  accName: string;
  status: 'done' | 'failed' | 'cancelled' | 'unverified' | 'unknown' | 'skipped';
  finalIvnum?: string;
  fncnum?: string;
  total?: string;
  detail: string;
}

const TEMP_DOC_RE = /^T\d+$/;
const PAY_MONEY_FIELDS = new Set(['TOTPRICE', 'DEBIT', 'CREDIT', 'DEBIT1', 'CREDIT1']);

async function verifyClosedPayment(
  client: PriorityClient,
  item: CheckedApCloseItem,
): Promise<{
  ok: boolean;
  finalIvnum?: string;
  fncnum?: string;
  total?: string;
  detail: string;
}> {
  const res = await fetchAllODataPages<Record<string, unknown>>(client, 'QINVOICES', {
    filter: `BOOKNUM eq '${escapeODataString(item.booknum)}'`,
    select: ['IVNUM', 'ACCNAME', 'BOOKNUM', 'FINAL', 'FNCNUM', 'TOTPRICE'],
    moneyFields: PAY_MONEY_FIELDS,
    maxPages: 5,
    cache: false,
  });
  if (!res.complete) {
    return { ok: false, detail: `QINVOICES readback for BOOKNUM=${item.booknum} was incomplete.` };
  }
  const stillDraft = res.rows.some((r) => String(r.IVNUM ?? '').trim() === item.ivnum);
  const finals = res.rows.filter((r) => {
    const iv = String(r.IVNUM ?? '').trim();
    return (
      iv.length > 0 &&
      !TEMP_DOC_RE.test(iv) &&
      String(r.FINAL ?? '').toUpperCase() === 'Y' &&
      String(r.ACCNAME ?? '').trim() === item.accName &&
      fieldCents(r.TOTPRICE) === item.expectedTotalCents &&
      String(r.FNCNUM ?? '').trim().length > 0
    );
  });
  if (stillDraft || finals.length !== 1) {
    return {
      ok: false,
      detail: `QINVOICES close readback for ${item.ivnum} (BOOKNUM=${item.booknum}) found ${finals.length} final doc(s), stillDraft=${stillDraft}.`,
    };
  }
  const hit = finals[0];
  const finalIvnum = String(hit.IVNUM ?? '').trim();
  const fncnum = String(hit.FNCNUM ?? '').trim();
  return {
    ok: true,
    finalIvnum,
    fncnum,
    total: formatCents(fieldCents(hit.TOTPRICE)),
    detail: `Closed AP payment ${item.ivnum} -> final ${finalIvnum} (FINAL='Y', FNCNUM=${fncnum}).`,
  };
}

export async function runApPaymentClose(
  client: PriorityClient,
  config: Config,
  input: ApPaymentCloseInput,
  deps: ApPaymentCloseDeps,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;
  const nowFn = deps.now ?? (() => Date.now());
  const batchResults: ClosedPaymentResult[] = [];

  return executeAccounting<ApPaymentCloseInput & Record<string, unknown>, ApPaymentClosePlan>(
    {
      input: input as ApPaymentCloseInput & Record<string, unknown>,
      dryRun: input.dryRun,
      approvalCode: input.approvalCode,
    },
    {
      tool: 'acct_ap_payment_close',
      tier: 3,
      subjectOf: (i) =>
        i.items.length === 1
          ? i.items[0].ivnum.trim()
          : `batch:${i.items.map((x) => x.ivnum.trim()).join(',')}`,

      preflight: async (i) => {
        const maxBatch = config.accounting?.docBatchMax ?? 1;
        if (!i.items || i.items.length === 0) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'EMPTY_BATCH',
                detail: 'acct_ap_payment_close requires at least 1 payment draft item.',
              },
            },
          };
        }
        if (i.items.length > maxBatch) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'BATCH_LIMIT_EXCEEDED',
                detail: `Requested ${i.items.length} payment(s), but PRIORITY_ACCOUNTING_DOC_BATCH_MAX is ${maxBatch}.`,
                requested: i.items.length,
                maxAllowed: maxBatch,
              },
            },
          };
        }
        if (!deps.runSdkJob) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'admin-config',
              refusal: {
                code: 'SDK_REQUIRED',
                detail: 'Supervised Web SDK worker is required to run CLOSEQIV.',
              },
            },
          };
        }

        const seen = new Set<string>();
        const checkedItems: CheckedApCloseItem[] = [];
        const allDates = new Set<string>();
        let totalBatchCents = 0n;

        for (const raw of i.items) {
          const ivnum = raw.ivnum.trim();
          const booknum = raw.booknum.trim();
          const accName = raw.accName.trim();
          if (seen.has(ivnum)) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'DUPLICATE_BATCH_ITEM',
                  detail: `Payment draft '${ivnum}' appears more than once in items[].`,
                },
              },
            };
          }
          seen.add(ivnum);

          let expectedTotalCents: bigint;
          try {
            expectedTotalCents = parseDecimalToCents(raw.expectedTotal);
          } catch (err) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'MONEY_SCALE',
                  detail: err instanceof Error ? err.message : String(err),
                },
              },
            };
          }

          const itemScope = `${company}:acct_ap_payment_close:${ivnum}`;
          if (i.items.length > 1) {
            const q = checkScopeQuarantine(deps.stateDir, itemScope, nowFn());
            if (q.blocked) {
              return {
                kind: 'refused',
                outcome: {
                  nextAction: 'retry-read',
                  refusal: {
                    code: q.reason === 'cooldown' ? 'ATTEMPT_COOLDOWN' : 'SCOPE_QUARANTINED',
                    detail: `Payment ${ivnum} has a quarantined prior attempt (${q.record.attemptId}).`,
                  },
                },
              };
            }
          }

          const qRes = await fetchAllODataPages<Record<string, unknown>>(client, 'QINVOICES', {
            filter: `BOOKNUM eq '${escapeODataString(booknum)}'`,
            select: [
              'IVNUM',
              'ACCNAME',
              'BOOKNUM',
              'IVDATE',
              'PAYDATE',
              'FINAL',
              'FNCNUM',
              'TOTPRICE',
            ],
            moneyFields: PAY_MONEY_FIELDS,
            maxPages: 5,
            cache: false,
          });
          const finalHit = qRes.rows.find(
            (r) =>
              !TEMP_DOC_RE.test(String(r.IVNUM ?? '').trim()) &&
              String(r.FINAL ?? '').toUpperCase() === 'Y',
          );
          const draftRow = qRes.rows.find((r) => String(r.IVNUM ?? '').trim() === ivnum);
          if (!draftRow && finalHit && i.items.length === 1) {
            return {
              kind: 'already-done',
              previewSummary: {
                draftIvnum: ivnum,
                finalIvnum: String(finalHit.IVNUM ?? '').trim(),
                fncnum: String(finalHit.FNCNUM ?? '').trim() || null,
                booknum,
                total: formatCents(fieldCents(finalHit.TOTPRICE)),
              },
            };
          }
          if (!draftRow) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'PAYMENT_DRAFT_NOT_FOUND',
                  detail: `Payment draft '${ivnum}' (BOOKNUM='${booknum}') was not found in QINVOICES.`,
                },
              },
            };
          }
          if (!TEMP_DOC_RE.test(ivnum)) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'NOT_TEMPORARY_DRAFT',
                  detail: `Payment '${ivnum}' is not a temporary draft (^T\\d+$).`,
                },
              },
            };
          }
          if (String(draftRow.FINAL ?? '').toUpperCase() === 'Y') {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'HALF_STATE_DRAFT',
                  detail: `Payment draft '${ivnum}' has FINAL='Y' (half-state locked).`,
                },
              },
            };
          }
          const obsAcc = String(draftRow.ACCNAME ?? '').trim();
          if (obsAcc !== accName) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'SUPPLIER_MISMATCH',
                  detail: `Payment draft '${ivnum}' belongs to '${obsAcc}', expected '${accName}'.`,
                },
              },
            };
          }

          const obsTotal = fieldCents(draftRow.TOTPRICE);
          if (obsTotal !== expectedTotalCents || obsTotal <= 0n) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'PAYMENT_TOTAL_MISMATCH',
                  detail: `Payment draft '${ivnum}' TOTPRICE=${formatCents(obsTotal)}, expected ${formatCents(expectedTotalCents)}.`,
                },
              },
            };
          }

          // Inspect HFNCITEMS_SUBFORM lines to guarantee partial-payment DEBIT edits completed AND sum == TOTPRICE!
          const lineRes = await fetchAllSubformPages<Record<string, unknown>>(
            client,
            'QINVOICES',
            ivnum,
            'HFNCITEMS_SUBFORM',
            { moneyFields: PAY_MONEY_FIELDS, maxPages: 10, cache: false },
          );
          if (!lineRes.complete || lineRes.rows.length === 0) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'PAYMENT_LINES_INCOMPLETE',
                  detail: `Could not read complete HFNCITEMS_SUBFORM lines for '${ivnum}'.`,
                },
              },
            };
          }

          let linesSum = 0n;
          const debitByRef = new Map<string, bigint>();
          let advanceObs = 0n;
          for (const l of lineRes.rows) {
            const d = fieldCents(l.DEBIT ?? l.DEBIT1);
            linesSum += d;
            const ref = String(l.FNCIREF1 ?? l.IVNUM ?? '').trim();
            if (ref) {
              debitByRef.set(ref, (debitByRef.get(ref) ?? 0n) + d);
            } else {
              advanceObs += d;
            }
          }

          if (linesSum !== obsTotal) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'PAYMENT_TOTAL_MISMATCH',
                  detail: `Payment draft '${ivnum}' TOTPRICE=${formatCents(obsTotal)} != ΣHFNCITEMS.DEBIT=${formatCents(linesSum)}.`,
                },
              },
            };
          }

          if (raw.expectedMarks || raw.expectedAdvance) {
            let expectedSum = 0n;
            for (const m of raw.expectedMarks ?? []) {
              const want = parseDecimalToCents(m.paySum);
              expectedSum += want;
              const obs = debitByRef.get(m.ivnum.trim());
              if (obs === undefined || obs !== want) {
                return {
                  kind: 'refused',
                  outcome: {
                    refusal: {
                      code: 'PARTIAL_PAYMENT_DEBIT_NOT_EDITED',
                      detail: `Invoice '${m.ivnum.trim()}' in '${ivnum}' has HFNCITEMS.DEBIT=${obs !== undefined ? formatCents(obs) : 'missing'}, expected paySum=${formatCents(want)} (stage: flagged-needs-debit-edit). Resume acct_ap_payment_draft before closing.`,
                      ivnum: m.ivnum.trim(),
                      observedDebit: obs !== undefined ? formatCents(obs) : null,
                      expectedPaySum: formatCents(want),
                    },
                  },
                };
              }
            }
            if (raw.expectedAdvance) {
              const wantAdv = parseDecimalToCents(raw.expectedAdvance);
              expectedSum += wantAdv;
              if (advanceObs !== wantAdv) {
                return {
                  kind: 'refused',
                  outcome: {
                    refusal: {
                      code: 'PAYMENT_TOTAL_MISMATCH',
                      detail: `Advance sum on '${ivnum}' is ${formatCents(advanceObs)}, expected ${formatCents(wantAdv)}.`,
                    },
                  },
                };
              }
            }
            if (expectedSum !== obsTotal) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'PAYMENT_TOTAL_MISMATCH',
                    detail: `Payment '${ivnum}' TOTPRICE=${formatCents(obsTotal)} != ΣexpectedMarks + expectedAdvance=${formatCents(expectedSum)}.`,
                  },
                },
              };
            }
          }

          const ivDate = extractIsoDate(draftRow.IVDATE);
          const payDate = extractIsoDate(draftRow.PAYDATE);
          if (ivDate) allDates.add(ivDate);
          if (payDate) allDates.add(payDate);

          totalBatchCents += obsTotal;
          checkedItems.push({
            ivnum,
            booknum,
            accName,
            expectedTotalCents,
            ivDate: ivDate ?? undefined,
            payDate: payDate ?? undefined,
            scopeKey: itemScope,
          });
        }

        const programName = config.accounting?.programs.CLOSEQIV ?? 'CLOSEQIV';
        return {
          kind: 'ready',
          plan: {
            programName,
            items: checkedItems,
            totalBatchCents,
          },
          rowIdentities: checkedItems.map(
            (it) => `${it.ivnum}:${it.booknum}:${it.accName}:${formatCents(it.expectedTotalCents)}`,
          ),
          amounts: {
            batchTotal: formatCents(totalBatchCents),
            ...Object.fromEntries(
              checkedItems.map((it) => [it.ivnum, formatCents(it.expectedTotalCents)]),
            ),
          },
          dates: [...allDates].sort(),
          lockClaims: checkedItems.map((it) => entityLockClaim('draft-id', company, it.ivnum)),
          scopeKey:
            checkedItems.length === 1
              ? checkedItems[0].scopeKey
              : `${company}:acct_ap_payment_close:batch:${checkedItems.map((x) => x.ivnum).join(',')}`,
          previewSummary: {
            programName,
            totals: {
              batchTotal: formatCents(totalBatchCents),
              itemCount: checkedItems.length,
            },
            counts: { items: checkedItems.length },
            items: checkedItems.map((it) => ({
              ivnum: it.ivnum,
              booknum: it.booknum,
              accName: it.accName,
              ivDate: it.ivDate ?? null,
              payDate: it.payDate ?? null,
              total: formatCents(it.expectedTotalCents),
            })),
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

        batchResults.length = 0;
        let anyDispatched = false;
        let anyCancelled = false;
        let lastErrorCode: string | undefined;
        let lastDetail = '';

        for (let idx = 0; idx < plan.items.length; idx++) {
          const item = plan.items[idx];
          const itemAttemptId = plan.items.length > 1 ? randomUUID() : undefined;
          if (itemAttemptId) {
            recordWriteIntent(deps.stateDir, {
              attemptId: itemAttemptId,
              scopeKey: item.scopeKey,
              tool: 'acct_ap_payment_close',
              subject: item.ivnum,
              now: nowFn(),
            });
          }

          const sdkRes = await deps.runSdkJob({
            kind: 'procedure',
            contract: {
              kind: 'activation',
              form: 'QINVOICES',
              name: plan.programName,
              type: 'P',
              locate: {
                form: 'QINVOICES',
                filter: [{ field: 'BOOKNUM', fromval: item.booknum }],
                match: {
                  equals: { IVNUM: item.ivnum, ACCNAME: item.accName },
                  amountFields: { TOTPRICE: formatCents(item.expectedTotalCents) },
                },
                requireUnique: true,
              },
              acceptConfirmations: [
                'סגור',
                'סגירת',
                'סופי',
                'להמשיך',
                'close',
                'final',
                'continue',
              ],
            },
          });

          if (sdkRes.dispatched) anyDispatched = true;

          if (plan.items.length === 1) {
            return {
              dispatched: sdkRes.dispatched,
              cancelled: sdkRes.outcome === 'cancelled',
              errorCode: sdkRes.errorCode,
              detail: sdkRes.ok
                ? `Dispatched CLOSEQIV for ${item.ivnum}.`
                : (sdkRes.error ?? `CLOSEQIV issue on ${item.ivnum}; verifying via OData.`),
            };
          }

          if (!sdkRes.dispatched) {
            const st = sdkRes.outcome === 'cancelled' ? 'cancelled' : 'failed';
            if (st === 'cancelled') anyCancelled = true;
            lastErrorCode = sdkRes.errorCode;
            lastDetail = sdkRes.error ?? `CLOSEQIV failed pre-dispatch on ${item.ivnum}.`;
            if (itemAttemptId) {
              recordAttemptOutcome(deps.stateDir, {
                attemptId: itemAttemptId,
                scopeKey: item.scopeKey,
                tool: 'acct_ap_payment_close',
                subject: item.ivnum,
                status: st,
                dispatched: false,
                detail: lastDetail,
                now: nowFn(),
              });
            }
            batchResults.push({
              draftIvnum: item.ivnum,
              booknum: item.booknum,
              accName: item.accName,
              status: st,
              detail: lastDetail,
            });
            for (let rem = idx + 1; rem < plan.items.length; rem++) {
              batchResults.push({
                draftIvnum: plan.items[rem].ivnum,
                booknum: plan.items[rem].booknum,
                accName: plan.items[rem].accName,
                status: 'skipped',
                detail: `Stopped after item #${idx + 1} (${item.ivnum}) returned ${st}.`,
              });
            }
            break;
          }

          let v: Awaited<ReturnType<typeof verifyClosedPayment>>;
          try {
            v = await verifyClosedPayment(client, item);
          } catch (err) {
            v = { ok: false, detail: err instanceof Error ? err.message : String(err) };
          }
          const itemStatus: ClosedPaymentResult['status'] = v.ok
            ? 'done'
            : sdkRes.outcome === 'cancelled'
              ? 'cancelled'
              : 'unverified';
          if (itemStatus === 'cancelled') anyCancelled = true;

          if (itemAttemptId) {
            recordAttemptOutcome(deps.stateDir, {
              attemptId: itemAttemptId,
              scopeKey: item.scopeKey,
              tool: 'acct_ap_payment_close',
              subject: item.ivnum,
              status: itemStatus,
              dispatched: true,
              verifiedRef: v.finalIvnum,
              detail: v.detail,
              now: nowFn(),
            });
          }

          batchResults.push({
            draftIvnum: item.ivnum,
            booknum: item.booknum,
            accName: item.accName,
            status: itemStatus,
            ...(v.finalIvnum ? { finalIvnum: v.finalIvnum } : {}),
            ...(v.fncnum ? { fncnum: v.fncnum } : {}),
            ...(v.total ? { total: v.total } : {}),
            detail: v.detail,
          });

          if (itemStatus !== 'done') {
            lastErrorCode = sdkRes.errorCode ?? 'BATCH_STOPPED_ON_NON_DONE';
            lastDetail = `Batch halted at item #${idx + 1} (${item.ivnum}): ${v.detail}`;
            for (let rem = idx + 1; rem < plan.items.length; rem++) {
              batchResults.push({
                draftIvnum: plan.items[rem].ivnum,
                booknum: plan.items[rem].booknum,
                accName: plan.items[rem].accName,
                status: 'skipped',
                detail: `Stopped after item #${idx + 1} (${item.ivnum}) returned ${itemStatus}.`,
              });
            }
            break;
          }
        }

        return {
          dispatched: anyDispatched,
          cancelled: anyCancelled && batchResults.every((r) => r.status !== 'done'),
          errorCode: lastErrorCode,
          detail:
            lastDetail ||
            `Completed sequential CLOSEQIV batch (${batchResults.filter((r) => r.status === 'done').length}/${plan.items.length}).`,
        };
      },

      verify: async (_i, plan) => {
        if (plan.items.length === 1) {
          const item = plan.items[0];
          const v = await verifyClosedPayment(client, item);
          if (!v.ok) {
            return { verified: false, detail: v.detail };
          }
          return {
            verified: true,
            verifiedRef: v.finalIvnum,
            detail: v.detail,
            data: {
              draftIvnum: item.ivnum,
              finalIvnum: v.finalIvnum,
              fncnum: v.fncnum,
              booknum: item.booknum,
              accName: item.accName,
              total: v.total,
              results: [
                {
                  draftIvnum: item.ivnum,
                  booknum: item.booknum,
                  accName: item.accName,
                  status: 'done',
                  finalIvnum: v.finalIvnum,
                  fncnum: v.fncnum,
                  total: v.total,
                  detail: v.detail,
                },
              ],
            },
          };
        }

        const doneCount = batchResults.filter((r) => r.status === 'done').length;
        const allDone = doneCount === plan.items.length;
        return {
          verified: allDone,
          verifiedRef: allDone ? batchResults.map((r) => r.finalIvnum).join(',') : undefined,
          detail: allDone
            ? `Closed and verified all ${doneCount} AP payment(s).`
            : `Batch stopped early: ${doneCount}/${plan.items.length} closed and verified.`,
          data: {
            counts: {
              requested: plan.items.length,
              closed: doneCount,
              skipped: batchResults.filter((r) => r.status === 'skipped').length,
            },
            totals: { batchTotal: formatCents(plan.totalBatchCents) },
            results: batchResults,
          },
        };
      },
    },
    {
      client,
      config,
      companyScope: company,
      stateDir: deps.stateDir,
      now: nowFn,
      checkPeriods: deps.checkPeriods,
      notifyOutOfBand: deps.notifyOutOfBand,
      elicitApproval: deps.elicitApproval,
    },
  );
}
