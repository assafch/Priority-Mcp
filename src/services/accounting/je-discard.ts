import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { listActiveQuarantines } from '../../lib/accounting/attempts.js';
import { type ExecuteAccountingDeps, executeAccounting } from '../../lib/accounting/execution.js';
import { entityLockClaim } from '../../lib/accounting/locks.js';
import { formatCents, parseDecimalToCents } from '../../lib/accounting/money.js';
import { fetchAllODataPages, fieldCents } from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { escapeODataString } from '../../lib/sanitize.js';

/**
 * `acct_je_discard` — Tier 2 deletion of an unposted temporary journal draft (`^T\d+$`).
 *
 * Refuses permanent entries (pointing to `acct_je_reverse`), half-state drafts (`FINAL='Y'`),
 * `FNCREF` or total mismatches, and any draft with an active `acct_je_post` quarantine.
 */

export interface JeDiscardInput {
  fncnum: string;
  expectedFncRef: string;
  expectedTotal: string;
  dryRun?: boolean;
}

interface JeDiscardPlan {
  fncnum: string;
  fncRef: string;
  totalCents: bigint;
}

const TEMP_JE_RE = /^T\d+$/;
const JE_MONEY_FIELDS = new Set(['SUMDEBIT', 'SUMCREDIT']);

export async function runJeDiscard(
  client: PriorityClient,
  config: Config,
  input: JeDiscardInput,
  deps: Pick<ExecuteAccountingDeps, 'stateDir' | 'companyScope' | 'now' | 'checkPeriods'>,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;

  return executeAccounting<JeDiscardInput & Record<string, unknown>, JeDiscardPlan>(
    {
      input: input as JeDiscardInput & Record<string, unknown>,
      dryRun: input.dryRun,
    },
    {
      tool: 'acct_je_discard',
      tier: 2,
      subjectOf: (i) => i.fncnum.trim(),

      preflight: async (i) => {
        const fncnum = i.fncnum.trim();
        if (!TEMP_JE_RE.test(fncnum)) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'human-decision',
              refusal: {
                code: 'PERMANENT_JE_CANNOT_DISCARD',
                detail: `${fncnum} is not a temporary draft (^T\\d+$). Permanent journal entries cannot be deleted; use acct_je_reverse instead.`,
              },
            },
          };
        }

        let expectedTotalCents: bigint;
        try {
          expectedTotalCents = parseDecimalToCents(i.expectedTotal);
        } catch (err) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'MONEY_INVALID',
                detail: err instanceof Error ? err.message : String(err),
              },
            },
          };
        }

        // Block discard if an `acct_je_post` attempt for this draft is quarantined / in-flight!
        const activeQ = listActiveQuarantines(deps.stateDir);
        const postInFlight = activeQ.find((q) => q.tool === 'acct_je_post' && q.subject === fncnum);
        if (postInFlight) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'stop',
              refusal: {
                code: 'POST_IN_FLIGHT',
                detail: `Draft ${fncnum} has an active acct_je_post quarantine (${postInFlight.attemptId}); verify Priority state before discarding.`,
              },
            },
          };
        }

        const res = await fetchAllODataPages<Record<string, unknown>>(client, 'FNCTRANS', {
          filter: `FNCNUM eq '${escapeODataString(fncnum)}'`,
          select: ['FNCNUM', 'FNCREF', 'FINAL', 'BALDATE', 'SUMDEBIT', 'SUMCREDIT'],
          moneyFields: JE_MONEY_FIELDS,
          maxPages: 2,
          cache: false,
        });
        const row = res.rows[0];
        if (!row) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'NOT_FOUND',
                detail: `Temporary journal draft ${fncnum} was not found in FNCTRANS.`,
              },
            },
          };
        }

        if (
          String(row.FINAL ?? '')
            .trim()
            .toUpperCase() === 'Y'
        ) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'HALF_STATE_OR_FINAL',
                detail: `${fncnum} carries FINAL='Y' and cannot be discarded via OData DELETE.`,
              },
            },
          };
        }

        const liveRef = String(row.FNCREF ?? '').trim();
        const liveDebit = fieldCents(row.SUMDEBIT);
        if (liveRef !== i.expectedFncRef.trim()) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'IDENTITY_MISMATCH',
                detail: `Draft ${fncnum} FNCREF is '${liveRef}', not '${i.expectedFncRef.trim()}'.`,
              },
            },
          };
        }
        if (liveDebit !== expectedTotalCents) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'IDENTITY_MISMATCH',
                detail: `Draft ${fncnum} SUMDEBIT is ${formatCents(liveDebit)}, not ${formatCents(expectedTotalCents)}.`,
              },
            },
          };
        }

        return {
          kind: 'ready',
          plan: { fncnum, fncRef: liveRef, totalCents: liveDebit },
          dates: [], // Discarding a temporary unposted draft does not post into a period
          lockClaims: [entityLockClaim('draft-id', company, `FNCTRANS:${fncnum}`)],
          scopeKey: `${company}:acct_je_discard:${fncnum}`,
          previewSummary: {
            fncnum,
            fncRef: liveRef,
            total: formatCents(liveDebit),
            action: 'delete-temporary-draft',
          },
        };
      },

      dispatch: async (_i, plan) => {
        await client.delete('FNCTRANS', plan.fncnum, { retryMode: 'never' });
        return { dispatched: true, detail: `Sent DELETE FNCTRANS('${plan.fncnum}').` };
      },

      verify: async (_i, plan) => {
        const res = await fetchAllODataPages<Record<string, unknown>>(client, 'FNCTRANS', {
          filter: `FNCNUM eq '${escapeODataString(plan.fncnum)}'`,
          select: ['FNCNUM'],
          maxPages: 2,
          cache: false,
        });
        if (res.rows.length > 0) {
          return {
            verified: false,
            detail: `Temporary draft ${plan.fncnum} still exists in FNCTRANS after DELETE.`,
          };
        }
        return {
          verified: true,
          verifiedRef: plan.fncnum,
          detail: `Verified temporary draft ${plan.fncnum} was deleted.`,
          data: { deletedFncnum: plan.fncnum, fncRef: plan.fncRef },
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
