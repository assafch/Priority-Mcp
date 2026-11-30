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
 * `acct_je_post` — Tier 3 IRREVERSIBLE journal entry final poster (`CLOSEFNC`).
 *
 * Security & accounting invariants (Master Plan §0 #4/#13 & §2.2 #20):
 *  - Schema accepts `items[]` from Day 1, enforced against `config.accounting.jeBatchMax`
 *    (default 1 in Phases 1–4; up to 15 in Phase 5).
 *  - Every target MUST match `^T\d+$` (strictly NO wildcards `*`/`?` or ranges).
 *  - Strict `InputDialogContract` on `CLOSEFNC`:
 *      * Verifies exactly ONE editable field (`FNCTRANS.FNCNUM`) — cancels on ANY extra field.
 *      * Discards Priority's pre-filled wildcard default (`*`) and submits a fresh payload with
 *        `op: 0` (`=`), `value2: ''`, and exact `^T\d+$`.
 *  - Authoritative OData readback confirms ONE permanent (`!T*`) record with `FINAL='Y'`,
 *    matching `FNCREF`, line count, and exact-cent totals.
 *  - Sequential batch execution records per-item intents/outcomes and STOPS immediately on the
 *    first item whose verified status is not `'done'`.
 */

export interface JePostItemInput {
  fncnum: string;
  expectedFncRef: string;
  expectedTotal: string;
}

export interface JePostInput {
  items: JePostItemInput[];
  dryRun?: boolean;
  approvalCode?: string;
}

export interface JePostDeps
  extends Pick<
    ExecuteAccountingDeps,
    'stateDir' | 'companyScope' | 'now' | 'checkPeriods' | 'notifyOutOfBand' | 'elicitApproval'
  > {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
}

interface CheckedPostItem {
  fncnum: string;
  expectedFncRef: string;
  expectedTotalCents: bigint;
  lineCount: number;
  balDate?: string;
  curDate?: string;
  vatDate?: string;
  scopeKey: string;
}

interface JePostPlan {
  programName: string;
  items: CheckedPostItem[];
  totalBatchCents: bigint;
}

interface PostedItemResult {
  draftFncnum: string;
  fncRef: string;
  status: 'done' | 'failed' | 'cancelled' | 'unverified' | 'unknown' | 'skipped';
  finalFncnum?: string;
  total?: string;
  detail: string;
}

const TEMP_JE_RE = /^T\d+$/;
const JE_MONEY_FIELDS = new Set([
  'SUMDEBIT',
  'SUMCREDIT',
  'DEBIT1',
  'CREDIT1',
  'DEBIT5',
  'CREDIT5',
  'DEBIT',
  'CREDIT',
]);

async function verifyPostedJournal(
  client: PriorityClient,
  item: CheckedPostItem,
): Promise<{ ok: boolean; finalFncnum?: string; total?: string; detail: string }> {
  const res = await fetchAllODataPages<Record<string, unknown>>(client, 'FNCTRANS', {
    filter: `FNCREF eq '${escapeODataString(item.expectedFncRef)}'`,
    select: ['FNCNUM', 'FNCREF', 'FINAL', 'SUMDEBIT', 'SUMCREDIT'],
    moneyFields: JE_MONEY_FIELDS,
    maxPages: 10,
    cache: false,
  });
  if (!res.complete) {
    return { ok: false, detail: `FNCTRANS readback for ${item.expectedFncRef} was incomplete.` };
  }
  const finals = res.rows.filter((r) => {
    const num = String(r.FNCNUM ?? '').trim();
    return num.length > 0 && !TEMP_JE_RE.test(num) && String(r.FINAL ?? '').toUpperCase() === 'Y';
  });
  const stillDraft = res.rows.some((r) => String(r.FNCNUM ?? '').trim() === item.fncnum);
  if (finals.length !== 1 || stillDraft) {
    return {
      ok: false,
      detail: `Post readback for ${item.fncnum} (FNCREF=${item.expectedFncRef}) found ${finals.length} final entry(ies) and stillDraft=${stillDraft}.`,
    };
  }
  const finalRow = finals[0];
  const finalFncnum = String(finalRow.FNCNUM ?? '').trim();
  const sumDebit = fieldCents(finalRow.SUMDEBIT);
  const sumCredit = fieldCents(finalRow.SUMCREDIT);
  const lineRes = await fetchAllSubformPages<Record<string, unknown>>(
    client,
    'FNCTRANS',
    finalFncnum,
    'FNCITEMS_SUBFORM',
    { moneyFields: JE_MONEY_FIELDS, maxPages: 10, cache: false },
  );
  let lineDebit = 0n;
  let lineCredit = 0n;
  for (const l of lineRes.rows) {
    lineDebit += fieldCents(l.DEBIT1 ?? l.DEBIT);
    lineCredit += fieldCents(l.CREDIT1 ?? l.CREDIT);
  }
  const effectiveDebit = lineRes.rows.length > 0 ? lineDebit : sumDebit;
  const effectiveCredit = lineRes.rows.length > 0 ? lineCredit : sumCredit;
  const linesMatch = lineRes.rows.length === 0 || lineRes.rows.length === item.lineCount;
  if (
    !lineRes.complete ||
    !linesMatch ||
    effectiveDebit !== item.expectedTotalCents ||
    effectiveCredit !== item.expectedTotalCents
  ) {
    return {
      ok: false,
      detail: `Final journal ${finalFncnum} mismatch: lines=${lineRes.rows.length}/${item.lineCount}, debit=${formatCents(effectiveDebit)}, credit=${formatCents(effectiveCredit)}, expected=${formatCents(item.expectedTotalCents)}.`,
    };
  }
  return {
    ok: true,
    finalFncnum,
    total: formatCents(effectiveDebit),
    detail: `Posted ${item.fncnum} -> permanent journal ${finalFncnum} (FINAL='Y', total=${formatCents(effectiveDebit)}).`,
  };
}

export async function runJePost(
  client: PriorityClient,
  config: Config,
  input: JePostInput,
  deps: JePostDeps,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;
  const nowFn = deps.now ?? (() => Date.now());
  const batchResults: PostedItemResult[] = [];

  return executeAccounting<JePostInput & Record<string, unknown>, JePostPlan>(
    {
      input: input as JePostInput & Record<string, unknown>,
      dryRun: input.dryRun,
      approvalCode: input.approvalCode,
    },
    {
      tool: 'acct_je_post',
      tier: 3,
      subjectOf: (i) =>
        i.items.length === 1
          ? i.items[0].fncnum.trim()
          : `batch:${i.items.map((x) => x.fncnum.trim()).join(',')}`,

      preflight: async (i) => {
        const maxBatch = config.accounting?.jeBatchMax ?? 1;
        if (!i.items || i.items.length === 0) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'EMPTY_BATCH',
                detail: 'acct_je_post requires at least 1 draft item.',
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
                detail: `Requested ${i.items.length} journal(s), but PRIORITY_ACCOUNTING_JE_BATCH_MAX is ${maxBatch}.`,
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
                detail: 'Supervised Web SDK worker is required to run CLOSEFNC.',
              },
            },
          };
        }

        const seenDrafts = new Set<string>();
        const checkedItems: CheckedPostItem[] = [];
        const allDates = new Set<string>();
        let totalBatchCents = 0n;

        for (const raw of i.items) {
          const fncnum = raw.fncnum.trim();
          const expectedFncRef = raw.expectedFncRef.trim();
          if (!TEMP_JE_RE.test(fncnum) || /[*?]/.test(fncnum)) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'NOT_TEMPORARY_DRAFT',
                  detail: `CLOSEFNC accepts only exact temporary draft IDs (^T\\d+$); refused '${fncnum}'.`,
                },
              },
            };
          }
          if (seenDrafts.has(fncnum)) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'DUPLICATE_BATCH_ITEM',
                  detail: `Draft '${fncnum}' appears more than once in items[].`,
                },
              },
            };
          }
          seenDrafts.add(fncnum);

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
          if (expectedTotalCents <= 0n) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'JE_ZERO_TOTAL',
                  detail: `expectedTotal for ${fncnum} must be positive.`,
                },
              },
            };
          }

          // Check individual item quarantine for multi-item batches as well.
          const itemScope = `${company}:acct_je_post:${fncnum}`;
          if (i.items.length > 1) {
            const q = checkScopeQuarantine(deps.stateDir, itemScope, nowFn());
            if (q.blocked) {
              return {
                kind: 'refused',
                outcome: {
                  nextAction: 'retry-read',
                  refusal: {
                    code: q.reason === 'cooldown' ? 'ATTEMPT_COOLDOWN' : 'SCOPE_QUARANTINED',
                    detail: `Draft ${fncnum} has a quarantined prior attempt (${q.record.attemptId}); verify Priority before posting.`,
                  },
                },
              };
            }
          }

          // Uncached lookup by FNCNUM
          const hdrRes = await fetchAllODataPages<Record<string, unknown>>(client, 'FNCTRANS', {
            filter: `FNCNUM eq '${escapeODataString(fncnum)}'`,
            select: [
              'FNCNUM',
              'FNCREF',
              'FINAL',
              'BALDATE',
              'CURDATE',
              'VATDATE',
              'SUMDEBIT',
              'SUMCREDIT',
              'DETAILS',
            ],
            moneyFields: JE_MONEY_FIELDS,
            maxPages: 2,
            cache: false,
          });
          const hdr = hdrRes.rows[0];
          if (!hdr) {
            // Check if already permanently posted by FNCREF (idempotent single-item already-done!)
            const postedRes = await fetchAllODataPages<Record<string, unknown>>(
              client,
              'FNCTRANS',
              {
                filter: `FNCREF eq '${escapeODataString(expectedFncRef)}'`,
                select: ['FNCNUM', 'FNCREF', 'FINAL', 'SUMDEBIT', 'SUMCREDIT'],
                moneyFields: JE_MONEY_FIELDS,
                maxPages: 5,
                cache: false,
              },
            );
            const finalHit = postedRes.rows.find(
              (r) =>
                !TEMP_JE_RE.test(String(r.FNCNUM ?? '').trim()) &&
                String(r.FINAL ?? '').toUpperCase() === 'Y',
            );
            if (finalHit && i.items.length === 1) {
              return {
                kind: 'already-done',
                previewSummary: {
                  draftFncnum: fncnum,
                  finalFncnum: String(finalHit.FNCNUM ?? '').trim(),
                  fncRef: expectedFncRef,
                  total: formatCents(fieldCents(finalHit.SUMDEBIT)),
                },
              };
            }
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'DRAFT_NOT_FOUND',
                  detail: `Temporary draft '${fncnum}' was not found in FNCTRANS.`,
                },
              },
            };
          }

          if (String(hdr.FINAL ?? '').toUpperCase() === 'Y') {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'HALF_STATE_DRAFT',
                  detail: `Temporary draft '${fncnum}' has FINAL='Y' (half-state locked); human intervention required.`,
                },
              },
            };
          }

          const obsRef = String(hdr.FNCREF ?? '').trim();
          if (obsRef !== expectedFncRef) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'FNCREF_MISMATCH',
                  detail: `Draft '${fncnum}' has FNCREF='${obsRef}', expected '${expectedFncRef}'.`,
                },
              },
            };
          }

          const lineRes = await fetchAllSubformPages<Record<string, unknown>>(
            client,
            'FNCTRANS',
            fncnum,
            'FNCITEMS_SUBFORM',
            { moneyFields: JE_MONEY_FIELDS, maxPages: 10, cache: false },
          );
          if (!lineRes.complete || lineRes.rows.length < 2) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'DRAFT_LINES_INCOMPLETE',
                  detail: `Could not read complete FNCITEMS_SUBFORM lines for '${fncnum}'.`,
                },
              },
            };
          }

          let debitLocal = 0n;
          let creditLocal = 0n;
          let debitFx = 0n;
          let creditFx = 0n;
          for (const l of lineRes.rows) {
            debitLocal += fieldCents(l.DEBIT1 ?? l.DEBIT);
            creditLocal += fieldCents(l.CREDIT1 ?? l.CREDIT);
            debitFx += fieldCents(l.DEBIT5);
            creditFx += fieldCents(l.CREDIT5);
          }

          if (debitLocal !== creditLocal || debitLocal === 0n) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'JE_UNBALANCED',
                  detail: `Draft '${fncnum}' local currency is unbalanced (${formatCents(debitLocal)} vs ${formatCents(creditLocal)}); run acct_je_round or fix lines before posting.`,
                },
              },
            };
          }
          if (debitFx !== creditFx) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'JE_FX_UNBALANCED',
                  detail: `Draft '${fncnum}' FX currency is unbalanced (${formatCents(debitFx)} vs ${formatCents(creditFx)}).`,
                },
              },
            };
          }
          if (debitLocal !== expectedTotalCents) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'TOTAL_MISMATCH',
                  detail: `Draft '${fncnum}' total is ${formatCents(debitLocal)}, expected ${formatCents(expectedTotalCents)}.`,
                },
              },
            };
          }

          const balDate = extractIsoDate(hdr.BALDATE);
          const curDate = extractIsoDate(hdr.CURDATE);
          const vatDate = extractIsoDate(hdr.VATDATE);
          if (balDate) allDates.add(balDate);
          if (curDate) allDates.add(curDate);
          if (vatDate) allDates.add(vatDate);

          totalBatchCents += debitLocal;
          checkedItems.push({
            fncnum,
            expectedFncRef,
            expectedTotalCents,
            lineCount: lineRes.rows.length,
            balDate: balDate ?? undefined,
            curDate: curDate ?? undefined,
            vatDate: vatDate ?? undefined,
            scopeKey: itemScope,
          });
        }

        const programName = config.accounting?.programs.CLOSEFNC ?? 'CLOSEFNC';
        const rowIdentities = checkedItems.map(
          (it) => `${it.fncnum}:${it.expectedFncRef}:${formatCents(it.expectedTotalCents)}`,
        );
        const lockClaims = checkedItems.map((it) =>
          entityLockClaim('draft-id', company, it.fncnum),
        );
        const amounts: Record<string, string> = {
          batchTotal: formatCents(totalBatchCents),
        };
        for (const it of checkedItems) {
          amounts[it.fncnum] = formatCents(it.expectedTotalCents);
        }

        return {
          kind: 'ready',
          plan: {
            programName,
            items: checkedItems,
            totalBatchCents,
          },
          rowIdentities,
          amounts,
          dates: [...allDates].sort(),
          lockClaims,
          scopeKey:
            checkedItems.length === 1
              ? checkedItems[0].scopeKey
              : `${company}:acct_je_post:batch:${checkedItems.map((x) => x.fncnum).join(',')}`,
          previewSummary: {
            programName,
            totals: {
              batchTotal: formatCents(totalBatchCents),
              itemCount: checkedItems.length,
            },
            counts: { items: checkedItems.length },
            items: checkedItems.map((it) => ({
              fncnum: it.fncnum,
              fncRef: it.expectedFncRef,
              total: formatCents(it.expectedTotalCents),
              lineCount: it.lineCount,
              balDate: it.balDate ?? null,
              vatDate: it.vatDate ?? null,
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
              tool: 'acct_je_post',
              subject: item.fncnum,
              now: nowFn(),
            });
          }

          const sdkRes = await deps.runSdkJob({
            kind: 'procedure',
            contract: {
              kind: 'standalone',
              name: plan.programName,
              type: 'P',
              inputDialogs: [
                {
                  exactEditableFields: [{ fieldName: 'FNCNUM', formName: 'FNCTRANS' }],
                  disallowExtraEditableFields: true,
                  disallowRangeOperators: true,
                  assignments: [
                    {
                      fieldName: 'FNCNUM',
                      formName: 'FNCTRANS',
                      value: item.fncnum,
                      op: 0,
                      value2: '',
                      valuePattern: '^T\\d+$',
                      disallowWildcards: true,
                    },
                  ],
                },
              ],
              acceptConfirmations: [
                'לרשום',
                'רישום',
                'סופי',
                'להמשיך',
                'post',
                'final',
                'continue',
              ],
            },
          });

          if (sdkRes.dispatched) anyDispatched = true;

          // Single item path: let executeAccounting perform the single authoritative readback!
          if (plan.items.length === 1) {
            if (!sdkRes.dispatched) {
              return {
                dispatched: false,
                cancelled: sdkRes.outcome === 'cancelled',
                errorCode: sdkRes.errorCode,
                detail: sdkRes.error ?? 'CLOSEFNC failed before dispatch.',
              };
            }
            if (sdkRes.outcome === 'cancelled') {
              return {
                dispatched: true,
                cancelled: true,
                errorCode: sdkRes.errorCode ?? 'DIALOG_CANCELLED',
                detail: sdkRes.error ?? 'CLOSEFNC dialog cancelled cleanly.',
              };
            }
            return {
              dispatched: true,
              errorCode: sdkRes.errorCode,
              detail: sdkRes.ok
                ? `Dispatched CLOSEFNC for ${item.fncnum}.`
                : (sdkRes.error ??
                  `CLOSEFNC reported issue on ${item.fncnum}; verifying via OData.`),
            };
          }

          // Multi-item sequential batch: verify each item immediately and STOP on first non-done!
          if (!sdkRes.dispatched) {
            const st = sdkRes.outcome === 'cancelled' ? 'cancelled' : 'failed';
            if (st === 'cancelled') anyCancelled = true;
            lastErrorCode = sdkRes.errorCode;
            lastDetail = sdkRes.error ?? `CLOSEFNC failed pre-dispatch on ${item.fncnum}.`;
            if (itemAttemptId) {
              recordAttemptOutcome(deps.stateDir, {
                attemptId: itemAttemptId,
                scopeKey: item.scopeKey,
                tool: 'acct_je_post',
                subject: item.fncnum,
                status: st,
                dispatched: false,
                detail: lastDetail,
                now: nowFn(),
              });
            }
            batchResults.push({
              draftFncnum: item.fncnum,
              fncRef: item.expectedFncRef,
              status: st,
              detail: lastDetail,
            });
            for (let rem = idx + 1; rem < plan.items.length; rem++) {
              batchResults.push({
                draftFncnum: plan.items[rem].fncnum,
                fncRef: plan.items[rem].expectedFncRef,
                status: 'skipped',
                detail: `Stopped after item #${idx + 1} (${item.fncnum}) did not reach done.`,
              });
            }
            break;
          }

          let itemVerified = false;
          let finalFncnum: string | undefined;
          let verifiedTotal: string | undefined;
          let verifyDetail = '';
          try {
            const v = await verifyPostedJournal(client, item);
            itemVerified = v.ok;
            finalFncnum = v.finalFncnum;
            verifiedTotal = v.total;
            verifyDetail = v.detail;
          } catch (err) {
            verifyDetail = err instanceof Error ? err.message : String(err);
          }

          const itemStatus: PostedItemResult['status'] = itemVerified
            ? 'done'
            : sdkRes.outcome === 'cancelled'
              ? 'cancelled'
              : 'unverified';
          if (itemStatus === 'cancelled') anyCancelled = true;

          if (itemAttemptId) {
            recordAttemptOutcome(deps.stateDir, {
              attemptId: itemAttemptId,
              scopeKey: item.scopeKey,
              tool: 'acct_je_post',
              subject: item.fncnum,
              status: itemStatus,
              dispatched: true,
              verifiedRef: finalFncnum,
              detail: verifyDetail,
              now: nowFn(),
            });
          }

          batchResults.push({
            draftFncnum: item.fncnum,
            fncRef: item.expectedFncRef,
            status: itemStatus,
            ...(finalFncnum ? { finalFncnum } : {}),
            ...(verifiedTotal ? { total: verifiedTotal } : {}),
            detail: verifyDetail,
          });

          if (itemStatus !== 'done') {
            lastErrorCode = sdkRes.errorCode ?? 'BATCH_STOPPED_ON_NON_DONE';
            lastDetail = `Batch halted at item #${idx + 1} (${item.fncnum}): ${verifyDetail}`;
            for (let rem = idx + 1; rem < plan.items.length; rem++) {
              batchResults.push({
                draftFncnum: plan.items[rem].fncnum,
                fncRef: plan.items[rem].expectedFncRef,
                status: 'skipped',
                detail: `Stopped after item #${idx + 1} (${item.fncnum}) returned ${itemStatus}.`,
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
            `Completed sequential CLOSEFNC batch (${batchResults.filter((r) => r.status === 'done').length}/${plan.items.length}).`,
        };
      },

      verify: async (_i, plan) => {
        if (plan.items.length === 1) {
          const item = plan.items[0];
          const v = await verifyPostedJournal(client, item);
          if (!v.ok) {
            return { verified: false, detail: v.detail };
          }
          return {
            verified: true,
            verifiedRef: v.finalFncnum,
            detail: v.detail,
            data: {
              draftFncnum: item.fncnum,
              finalFncnum: v.finalFncnum,
              fncRef: item.expectedFncRef,
              total: v.total,
              results: [
                {
                  draftFncnum: item.fncnum,
                  fncRef: item.expectedFncRef,
                  status: 'done',
                  finalFncnum: v.finalFncnum,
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
          verifiedRef: allDone ? batchResults.map((r) => r.finalFncnum).join(',') : undefined,
          detail: allDone
            ? `Posted and verified all ${doneCount} journal(s) in batch.`
            : `Batch stopped early: ${doneCount}/${plan.items.length} posted and verified.`,
          data: {
            counts: {
              requested: plan.items.length,
              posted: doneCount,
              skipped: batchResults.filter((r) => r.status === 'skipped').length,
            },
            totals: {
              batchTotal: formatCents(plan.totalBatchCents),
            },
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
