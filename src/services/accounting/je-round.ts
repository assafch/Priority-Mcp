import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { type ExecuteAccountingDeps, executeAccounting } from '../../lib/accounting/execution.js';
import { entityLockClaim } from '../../lib/accounting/locks.js';
import { centsToODataNumber, formatCents } from '../../lib/accounting/money.js';
import {
  extractIsoDate,
  fetchAllODataPages,
  fetchAllSubformPages,
  fieldCents,
} from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { enforceFieldLimit } from '../../lib/accounting/text-limits.js';
import { escapeODataString } from '../../lib/sanitize.js';
import type { SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';

/**
 * `acct_je_round` — Tier 2 FX local-currency rounding plug helper (`FNCTRANS` + `FNCITEMS`).
 *
 * Iron rules (Master Plan §2.2 #12 & §4):
 *  - Only on temporary FX drafts (`^T\d+$`, `FINAL != 'Y'`, non-local `CODE3`).
 *  - Hard flat cap: `0 < |SUMDEBIT1 - SUMCREDIT1| <= 0.05` (5 agorot).
 *  - FORBIDDEN if caller indicates explicit `DEBIT1`/`CREDIT1` was supplied on any line.
 *  - Uses explicit `fxRoundingAccount` (input or `PRIORITY_FX_ROUNDING_ACCOUNT`).
 *  - Verifies on uncached OData readback that local gap == 0 AND `DEBIT5`/`CREDIT5` did NOT shift!
 */

export const MAX_FX_ROUNDING_CENTS = 5n; // 0.05 local currency

export interface JeRoundInput {
  fncnum: string;
  expectedFncRef: string;
  roundingAccount?: string;
  explicitLocalAmountsProvided?: boolean;
  details?: string;
  dryRun?: boolean;
}

export interface JeRoundDeps
  extends Pick<ExecuteAccountingDeps, 'stateDir' | 'companyScope' | 'now' | 'checkPeriods'> {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
}

interface JeRoundPlan {
  fncnum: string;
  fncRef: string;
  fxCurrency: string;
  roundingAccount: string;
  plugSide: 'debit' | 'credit';
  plugCents: bigint;
  beforeDebitFx: bigint;
  beforeCreditFx: bigint;
  beforeLineCount: number;
  details: string;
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

export async function runJeRound(
  client: PriorityClient,
  config: Config,
  input: JeRoundInput,
  deps: JeRoundDeps,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;

  return executeAccounting<JeRoundInput & Record<string, unknown>, JeRoundPlan>(
    {
      input: input as JeRoundInput & Record<string, unknown>,
      dryRun: input.dryRun,
    },
    {
      tool: 'acct_je_round',
      tier: 2,
      subjectOf: (i) => i.fncnum.trim(),

      preflight: async (i) => {
        const fncnum = i.fncnum.trim();
        if (!TEMP_JE_RE.test(fncnum)) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'NOT_A_DRAFT',
                detail: `Journal '${fncnum}' is not a temporary draft (^T\\d+$); rounding plugs are allowed only on unposted drafts.`,
              },
            },
          };
        }

        if (i.explicitLocalAmountsProvided === true) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'FX_PLUG_FORBIDDEN_WITH_EXPLICIT_LOCAL',
                detail:
                  'FX rounding plug is forbidden when explicit local DEBIT1/CREDIT1 amounts were supplied on any line.',
              },
            },
          };
        }

        const roundingAccount = (
          i.roundingAccount ??
          config.accounting?.fxRoundingAccount ??
          ''
        ).trim();
        if (!roundingAccount) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'admin-config',
              refusal: {
                code: 'FX_ROUNDING_ACCOUNT_REQUIRED',
                detail:
                  'Configure PRIORITY_FX_ROUNDING_ACCOUNT or pass roundingAccount explicitly.',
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
                detail: 'Supervised Web SDK worker is required for acct_je_round.',
              },
            },
          };
        }

        const hdrRes = await fetchAllODataPages<Record<string, unknown>>(client, 'FNCTRANS', {
          filter: `FNCNUM eq '${escapeODataString(fncnum)}'`,
          select: ['FNCNUM', 'FNCREF', 'FINAL', 'BALDATE', 'CURDATE', 'CODE3'],
          maxPages: 2,
          cache: false,
        });
        const hdr = hdrRes.rows[0];
        if (!hdr) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'DRAFT_NOT_FOUND',
                detail: `Temporary journal draft '${fncnum}' was not found in FNCTRANS.`,
              },
            },
          };
        }
        if (String(hdr.FINAL ?? '').toUpperCase() === 'Y') {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'DRAFT_ALREADY_FINAL',
                detail: `Journal '${fncnum}' has FINAL='Y' and cannot be modified.`,
              },
            },
          };
        }
        const obsRef = String(hdr.FNCREF ?? '').trim();
        if (obsRef !== i.expectedFncRef.trim()) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'FNCREF_MISMATCH',
                detail: `Draft '${fncnum}' has FNCREF='${obsRef}', expected '${i.expectedFncRef.trim()}'.`,
              },
            },
          };
        }

        const localCur = (config.accounting?.localCurrency ?? 'ILS').trim().toUpperCase();
        const fxCurrency = String(hdr.CODE3 ?? '').trim();
        if (!fxCurrency || fxCurrency.toUpperCase() === localCur) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'NOT_AN_FX_DRAFT',
                detail: `Draft '${fncnum}' has CODE3='${fxCurrency || localCur}'; rounding plugs apply only to foreign-currency drafts.`,
              },
            },
          };
        }

        // Verify rounding account exists
        const accRes = await fetchAllODataPages<Record<string, unknown>>(client, 'ACCOUNTS', {
          filter: `ACCNAME eq '${escapeODataString(roundingAccount)}'`,
          select: ['ACCNAME'],
          maxPages: 2,
          cache: false,
        });
        if (accRes.rows.length === 0) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'ACCOUNT_NOT_FOUND',
                detail: `FX rounding account '${roundingAccount}' does not exist in ACCOUNTS.`,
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
                detail: `Could not read complete FNCITEMS_SUBFORM lines for ${fncnum}.`,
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

        if (debitFx === 0n || debitFx !== creditFx) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'JE_FX_UNBALANCED',
                detail: `FX amounts on ${fncnum} do not balance (DEBIT5=${formatCents(debitFx)}, CREDIT5=${formatCents(creditFx)}); fix FX lines instead of plugging local currency.`,
              },
            },
          };
        }

        const localDiff = debitLocal - creditLocal;
        if (localDiff === 0n) {
          return {
            kind: 'already-done',
            previewSummary: {
              fncnum,
              fncRef: obsRef,
              fxCurrency,
              totalDebitLocal: formatCents(debitLocal),
              totalCreditLocal: formatCents(creditLocal),
              localGap: '0.00',
            },
          };
        }

        const absGap = localDiff < 0n ? -localDiff : localDiff;
        if (absGap > MAX_FX_ROUNDING_CENTS) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'FX_ROUNDING_EXCEEDS_CAP',
                detail: `Local-currency gap ${formatCents(absGap)} on ${fncnum} exceeds the hard 0.05 cap; investigate FX rates instead of adding a plug.`,
                localGap: formatCents(localDiff),
                cap: formatCents(MAX_FX_ROUNDING_CENTS),
              },
            },
          };
        }

        // If local debit > local credit, add plug on CREDIT1; if credit > debit, add plug on DEBIT1.
        const plugSide: 'debit' | 'credit' = localDiff > 0n ? 'credit' : 'debit';
        let details: string;
        try {
          details = enforceFieldLimit('FNCITEMS', 'DETAILS', i.details ?? 'FX rounding', {
            policy: 'reject',
          }).value;
        } catch (err) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: (err as { code?: string })?.code ?? 'FIELD_TOO_LONG',
                detail: err instanceof Error ? err.message : String(err),
              },
            },
          };
        }

        const balDate = extractIsoDate(hdr.BALDATE);
        const dates = balDate ? [balDate] : [];

        return {
          kind: 'ready',
          plan: {
            fncnum,
            fncRef: obsRef,
            fxCurrency,
            roundingAccount,
            plugSide,
            plugCents: absGap,
            beforeDebitFx: debitFx,
            beforeCreditFx: creditFx,
            beforeLineCount: lineRes.rows.length,
            details,
          },
          dates,
          lockClaims: [entityLockClaim('draft-id', company, fncnum)],
          scopeKey: `${company}:acct_je_round:${fncnum}`,
          amounts: { plug: formatCents(absGap) },
          previewSummary: {
            fncnum,
            fncRef: obsRef,
            fxCurrency,
            roundingAccount,
            plugSide,
            plugAmount: formatCents(absGap),
            beforeDebitLocal: formatCents(debitLocal),
            beforeCreditLocal: formatCents(creditLocal),
            fxTotal: formatCents(debitFx),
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
        const sdkRes = await deps.runSdkJob({
          kind: 'form-edit',
          contract: {
            form: 'FNCTRANS',
            autoRetrieve: 0,
            steps: [
              {
                action: 'locate',
                locate: {
                  form: 'FNCTRANS',
                  filter: [{ field: 'FNCNUM', fromval: plan.fncnum }],
                  match: { equals: { FNCNUM: plan.fncnum, FNCREF: plan.fncRef } },
                  requireUnique: true,
                },
              },
              { action: 'enterSubform', subform: 'FNCITEMS' },
              { action: 'newRow' },
              { action: 'fieldUpdate', column: 'ACCNAME', value: plan.roundingAccount },
              {
                action: 'fieldUpdate',
                column: plan.plugSide === 'debit' ? 'DEBIT1' : 'CREDIT1',
                value: centsToODataNumber(plan.plugCents),
              },
              { action: 'fieldUpdate', column: 'DETAILS', value: plan.details },
              { action: 'saveRow' },
              { action: 'leaveSubform' },
            ],
          },
        });
        return {
          dispatched: sdkRes.dispatched,
          cancelled: sdkRes.outcome === 'cancelled',
          errorCode: sdkRes.errorCode,
          detail: sdkRes.ok
            ? `Added FX local rounding plug (${plan.plugSide} ${formatCents(plan.plugCents)}) to ${plan.fncnum}.`
            : (sdkRes.error ?? 'FX rounding SDK edit failed.'),
        };
      },

      verify: async (_i, plan) => {
        const lineRes = await fetchAllSubformPages<Record<string, unknown>>(
          client,
          'FNCTRANS',
          plan.fncnum,
          'FNCITEMS_SUBFORM',
          { moneyFields: JE_MONEY_FIELDS, maxPages: 10, cache: false },
        );
        if (!lineRes.complete) {
          return {
            verified: false,
            detail: `Readback of FNCITEMS_SUBFORM on ${plan.fncnum} was incomplete.`,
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
        const fxUnchanged = debitFx === plan.beforeDebitFx && creditFx === plan.beforeCreditFx;
        const localBalanced = debitLocal === creditLocal && debitLocal > 0n;
        if (!fxUnchanged || !localBalanced) {
          return {
            verified: false,
            detail: `FX rounding verification failed on ${plan.fncnum}: localBalanced=${localBalanced} (${formatCents(debitLocal)} vs ${formatCents(creditLocal)}), fxUnchanged=${fxUnchanged} (${formatCents(debitFx)}/${formatCents(creditFx)} vs ${formatCents(plan.beforeDebitFx)}).`,
          };
        }
        return {
          verified: true,
          verifiedRef: plan.fncnum,
          detail: `Verified FX rounding plug on ${plan.fncnum}: local balanced at ${formatCents(debitLocal)}, FX unchanged at ${formatCents(debitFx)}.`,
          data: {
            fncnum: plan.fncnum,
            fncRef: plan.fncRef,
            roundingAccount: plan.roundingAccount,
            plugSide: plan.plugSide,
            plugAmount: formatCents(plan.plugCents),
            totalDebitLocal: formatCents(debitLocal),
            totalCreditLocal: formatCents(creditLocal),
            totalDebitFx: formatCents(debitFx),
            totalCreditFx: formatCents(creditFx),
            lineCount: lineRes.rows.length,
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
