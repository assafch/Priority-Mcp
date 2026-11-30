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
  fieldCents,
  odataDateLiteral,
} from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { escapeODataString } from '../../lib/sanitize.js';
import type { SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';

/**
 * `acct_ar_receipt_close` — Tier 3 IRREVERSIBLE customer receipt finalizer (`CLOSETIV` on `TINVOICES`).
 *
 * Key Priority 25.1+ protections (Master Plan §2.2 #25 & Dossier §3.1/§3.2):
 *  - Bypasses the Web SDK `IVNUM=T...` search bug by filtering `TINVOICES` on `CUSTNAME` +
 *    `STATDES='טיוטא'` and matching exact `IVNUM`, `TOTPRICE`, and `DIFF == 0` in memory.
 *  - Bounded teardown handles `CLOSETIV` `activateEnd`/`endCurrentForm` hangs cleanly.
 *  - Authoritative uncached OData readback confirms the draft disappeared and ONE matching final
 *    receipt (`!T*`, `FINAL='Y'`, non-empty `FNCNUM`, matching `TOTPRICE`) exists.
 *  - Schema supports `items[]` capped by `config.accounting.docBatchMax` (default 1, max 5),
 *    stopping immediately on the first non-`done` item.
 */

export interface ArReceiptCloseItemInput {
  ivnum: string;
  custName: string;
  expectedTotal: string;
}

export interface ArReceiptCloseInput {
  items: ArReceiptCloseItemInput[];
  dryRun?: boolean;
  approvalCode?: string;
}

export interface ArReceiptCloseDeps
  extends Pick<
    ExecuteAccountingDeps,
    'stateDir' | 'companyScope' | 'now' | 'checkPeriods' | 'notifyOutOfBand' | 'elicitApproval'
  > {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
}

interface CheckedReceiptItem {
  ivnum: string;
  custName: string;
  ivDate: string;
  expectedTotalCents: bigint;
  priorFinalIvnums: string[];
  scopeKey: string;
}

interface ArReceiptClosePlan {
  programName: string;
  items: CheckedReceiptItem[];
  totalBatchCents: bigint;
}

interface ClosedReceiptResult {
  draftIvnum: string;
  custName: string;
  status: 'done' | 'failed' | 'cancelled' | 'unverified' | 'unknown' | 'skipped';
  finalIvnum?: string;
  fncnum?: string;
  total?: string;
  detail: string;
}

const TEMP_DOC_RE = /^T\d+$/;
const RECEIPT_MONEY_FIELDS = new Set(['TOTPRICE', 'DIFF', 'QPRICE', 'DISPRICE']);

async function verifyClosedReceipt(
  client: PriorityClient,
  item: CheckedReceiptItem,
): Promise<{
  ok: boolean;
  finalIvnum?: string;
  fncnum?: string;
  total?: string;
  detail: string;
}> {
  const draftCheck = await fetchAllODataPages<Record<string, unknown>>(client, 'TINVOICES', {
    filter: `IVNUM eq '${escapeODataString(item.ivnum)}'`,
    select: ['IVNUM', 'FINAL', 'FNCNUM', 'TOTPRICE'],
    moneyFields: RECEIPT_MONEY_FIELDS,
    maxPages: 2,
    cache: false,
  });
  if (draftCheck.rows.length > 0 && TEMP_DOC_RE.test(String(draftCheck.rows[0].IVNUM ?? ''))) {
    return {
      ok: false,
      detail: `Receipt draft ${item.ivnum} still exists in TINVOICES after CLOSETIV.`,
    };
  }

  const finalRes = await fetchAllODataPages<Record<string, unknown>>(client, 'TINVOICES', {
    filter: `CUSTNAME eq '${escapeODataString(item.custName)}' and IVDATE eq ${odataDateLiteral(item.ivDate)} and FINAL eq 'Y'`,
    select: ['IVNUM', 'CUSTNAME', 'IVDATE', 'FINAL', 'FNCNUM', 'TOTPRICE', 'DIFF'],
    moneyFields: RECEIPT_MONEY_FIELDS,
    maxPages: 10,
    cache: false,
  });
  if (!finalRes.complete) {
    return { ok: false, detail: `TINVOICES final readback for ${item.custName} was incomplete.` };
  }

  const priorSet = new Set(item.priorFinalIvnums);
  const candidates = finalRes.rows.filter((r) => {
    const num = String(r.IVNUM ?? '').trim();
    if (!num || TEMP_DOC_RE.test(num) || priorSet.has(num)) return false;
    if (String(r.FINAL ?? '').toUpperCase() !== 'Y') return false;
    const tot = fieldCents(r.TOTPRICE);
    const fnc = String(r.FNCNUM ?? '').trim();
    return tot === item.expectedTotalCents && fnc.length > 0;
  });

  if (candidates.length !== 1) {
    return {
      ok: false,
      detail: `Expected 1 newly finalized receipt for ${item.custName} (${item.ivDate}, ${formatCents(item.expectedTotalCents)}), found ${candidates.length}.`,
    };
  }

  const hit = candidates[0];
  const finalIvnum = String(hit.IVNUM ?? '').trim();
  const fncnum = String(hit.FNCNUM ?? '').trim();
  return {
    ok: true,
    finalIvnum,
    fncnum,
    total: formatCents(fieldCents(hit.TOTPRICE)),
    detail: `Closed receipt ${item.ivnum} -> final ${finalIvnum} (FINAL='Y', FNCNUM=${fncnum}).`,
  };
}

export async function runArReceiptClose(
  client: PriorityClient,
  config: Config,
  input: ArReceiptCloseInput,
  deps: ArReceiptCloseDeps,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;
  const nowFn = deps.now ?? (() => Date.now());
  const batchResults: ClosedReceiptResult[] = [];

  return executeAccounting<ArReceiptCloseInput & Record<string, unknown>, ArReceiptClosePlan>(
    {
      input: input as ArReceiptCloseInput & Record<string, unknown>,
      dryRun: input.dryRun,
      approvalCode: input.approvalCode,
    },
    {
      tool: 'acct_ar_receipt_close',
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
                detail: 'acct_ar_receipt_close requires at least 1 receipt item.',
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
                detail: `Requested ${i.items.length} receipt(s), but PRIORITY_ACCOUNTING_DOC_BATCH_MAX is ${maxBatch}.`,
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
                detail: 'Supervised Web SDK worker is required to run CLOSETIV.',
              },
            },
          };
        }

        const seen = new Set<string>();
        const checkedItems: CheckedReceiptItem[] = [];
        const allDates = new Set<string>();
        let totalBatchCents = 0n;

        for (const raw of i.items) {
          const ivnum = raw.ivnum.trim();
          const custName = raw.custName.trim();
          if (seen.has(ivnum)) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'DUPLICATE_BATCH_ITEM',
                  detail: `Receipt '${ivnum}' appears more than once in items[].`,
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

          const itemScope = `${company}:acct_ar_receipt_close:${ivnum}`;
          if (i.items.length > 1) {
            const q = checkScopeQuarantine(deps.stateDir, itemScope, nowFn());
            if (q.blocked) {
              return {
                kind: 'refused',
                outcome: {
                  nextAction: 'retry-read',
                  refusal: {
                    code: q.reason === 'cooldown' ? 'ATTEMPT_COOLDOWN' : 'SCOPE_QUARANTINED',
                    detail: `Receipt ${ivnum} has a quarantined prior attempt (${q.record.attemptId}).`,
                  },
                },
              };
            }
          }

          const res = await fetchAllODataPages<Record<string, unknown>>(client, 'TINVOICES', {
            filter: `IVNUM eq '${escapeODataString(ivnum)}'`,
            select: [
              'IVNUM',
              'CUSTNAME',
              'IVDATE',
              'FINAL',
              'FNCNUM',
              'STATDES',
              'TOTPRICE',
              'DIFF',
            ],
            moneyFields: RECEIPT_MONEY_FIELDS,
            maxPages: 2,
            cache: false,
          });
          const row = res.rows[0];
          if (!row) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'RECEIPT_NOT_FOUND',
                  detail: `Customer receipt '${ivnum}' was not found in TINVOICES.`,
                },
              },
            };
          }

          const isFinal = String(row.FINAL ?? '').toUpperCase() === 'Y';
          if (!TEMP_DOC_RE.test(ivnum) && isFinal && i.items.length === 1) {
            return {
              kind: 'already-done',
              previewSummary: {
                finalIvnum: ivnum,
                custName: String(row.CUSTNAME ?? custName).trim(),
                fncnum: String(row.FNCNUM ?? '').trim() || null,
                total: formatCents(fieldCents(row.TOTPRICE)),
              },
            };
          }
          if (!TEMP_DOC_RE.test(ivnum)) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'NOT_TEMPORARY_DRAFT',
                  detail: `Receipt '${ivnum}' is not a temporary draft (^T\\d+$).`,
                },
              },
            };
          }
          if (isFinal) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'HALF_STATE_DRAFT',
                  detail: `Receipt draft '${ivnum}' has FINAL='Y' (half-state locked).`,
                },
              },
            };
          }

          const obsCust = String(row.CUSTNAME ?? '').trim();
          if (obsCust !== custName) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'CUSTOMER_MISMATCH',
                  detail: `Receipt '${ivnum}' belongs to '${obsCust}', expected '${custName}'.`,
                },
              },
            };
          }

          const obsTotal = fieldCents(row.TOTPRICE);
          if (obsTotal !== expectedTotalCents || obsTotal <= 0n) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'TOTAL_MISMATCH',
                  detail: `Receipt '${ivnum}' TOTPRICE=${formatCents(obsTotal)}, expected ${formatCents(expectedTotalCents)}.`,
                },
              },
            };
          }

          const obsDiff = fieldCents(row.DIFF);
          if (obsDiff !== 0n) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'RECEIPT_UNBALANCED',
                  detail: `Receipt '${ivnum}' has non-zero DIFF=${formatCents(obsDiff)}; refusing to close.`,
                },
              },
            };
          }

          const ivDate = extractIsoDate(row.IVDATE);
          if (!ivDate) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'MISSING_IVDATE',
                  detail: `Receipt '${ivnum}' has no valid IVDATE.`,
                },
              },
            };
          }
          allDates.add(ivDate);

          // Record existing final receipts for this customer/date so readback isolates the NEW final receipt!
          const existingFinals = await fetchAllODataPages<Record<string, unknown>>(
            client,
            'TINVOICES',
            {
              filter: `CUSTNAME eq '${escapeODataString(custName)}' and IVDATE eq ${odataDateLiteral(ivDate)} and FINAL eq 'Y'`,
              select: ['IVNUM'],
              maxPages: 10,
              cache: false,
            },
          );
          const priorFinalIvnums = existingFinals.rows
            .map((r) => String(r.IVNUM ?? '').trim())
            .filter(Boolean);

          totalBatchCents += obsTotal;
          checkedItems.push({
            ivnum,
            custName,
            ivDate,
            expectedTotalCents,
            priorFinalIvnums,
            scopeKey: itemScope,
          });
        }

        const programName = config.accounting?.programs.CLOSETIV ?? 'CLOSETIV';
        return {
          kind: 'ready',
          plan: {
            programName,
            items: checkedItems,
            totalBatchCents,
          },
          rowIdentities: checkedItems.map(
            (it) => `${it.ivnum}:${it.custName}:${formatCents(it.expectedTotalCents)}`,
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
              : `${company}:acct_ar_receipt_close:batch:${checkedItems.map((x) => x.ivnum).join(',')}`,
          previewSummary: {
            programName,
            totals: {
              batchTotal: formatCents(totalBatchCents),
              itemCount: checkedItems.length,
            },
            counts: { items: checkedItems.length },
            items: checkedItems.map((it) => ({
              ivnum: it.ivnum,
              custName: it.custName,
              ivDate: it.ivDate,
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
              tool: 'acct_ar_receipt_close',
              subject: item.ivnum,
              now: nowFn(),
            });
          }

          // CRITICAL: Filter by CUSTNAME + STATDES='טיוטא' (NEVER IVNUM=T... due to Priority 25.1+ bug!),
          // then match exact IVNUM, CUSTNAME, TOTPRICE, DIFF==0 in memory!
          const sdkRes = await deps.runSdkJob({
            kind: 'procedure',
            contract: {
              kind: 'activation',
              form: 'TINVOICES',
              name: plan.programName,
              type: 'P',
              locate: {
                form: 'TINVOICES',
                filter: [
                  { field: 'CUSTNAME', fromval: item.custName },
                  { field: 'STATDES', fromval: 'טיוטא' },
                ],
                match: {
                  equals: { IVNUM: item.ivnum, CUSTNAME: item.custName },
                  amountFields: {
                    TOTPRICE: formatCents(item.expectedTotalCents),
                    DIFF: '0.00',
                  },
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
                ? `Dispatched CLOSETIV for ${item.ivnum}.`
                : (sdkRes.error ?? `CLOSETIV issue on ${item.ivnum}; verifying via OData.`),
            };
          }

          if (!sdkRes.dispatched) {
            const st = sdkRes.outcome === 'cancelled' ? 'cancelled' : 'failed';
            if (st === 'cancelled') anyCancelled = true;
            lastErrorCode = sdkRes.errorCode;
            lastDetail = sdkRes.error ?? `CLOSETIV failed pre-dispatch on ${item.ivnum}.`;
            if (itemAttemptId) {
              recordAttemptOutcome(deps.stateDir, {
                attemptId: itemAttemptId,
                scopeKey: item.scopeKey,
                tool: 'acct_ar_receipt_close',
                subject: item.ivnum,
                status: st,
                dispatched: false,
                detail: lastDetail,
                now: nowFn(),
              });
            }
            batchResults.push({
              draftIvnum: item.ivnum,
              custName: item.custName,
              status: st,
              detail: lastDetail,
            });
            for (let rem = idx + 1; rem < plan.items.length; rem++) {
              batchResults.push({
                draftIvnum: plan.items[rem].ivnum,
                custName: plan.items[rem].custName,
                status: 'skipped',
                detail: `Stopped after item #${idx + 1} (${item.ivnum}) returned ${st}.`,
              });
            }
            break;
          }

          let v: Awaited<ReturnType<typeof verifyClosedReceipt>>;
          try {
            v = await verifyClosedReceipt(client, item);
          } catch (err) {
            v = { ok: false, detail: err instanceof Error ? err.message : String(err) };
          }
          const itemStatus: ClosedReceiptResult['status'] = v.ok
            ? 'done'
            : sdkRes.outcome === 'cancelled'
              ? 'cancelled'
              : 'unverified';
          if (itemStatus === 'cancelled') anyCancelled = true;

          if (itemAttemptId) {
            recordAttemptOutcome(deps.stateDir, {
              attemptId: itemAttemptId,
              scopeKey: item.scopeKey,
              tool: 'acct_ar_receipt_close',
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
            custName: item.custName,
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
                custName: plan.items[rem].custName,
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
            `Completed sequential CLOSETIV batch (${batchResults.filter((r) => r.status === 'done').length}/${plan.items.length}).`,
        };
      },

      verify: async (_i, plan) => {
        if (plan.items.length === 1) {
          const item = plan.items[0];
          const v = await verifyClosedReceipt(client, item);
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
              custName: item.custName,
              total: v.total,
              results: [
                {
                  draftIvnum: item.ivnum,
                  custName: item.custName,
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
            ? `Closed and verified all ${doneCount} receipt(s).`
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
