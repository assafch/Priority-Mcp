import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { type ExecuteAccountingDeps, executeAccounting } from '../../lib/accounting/execution.js';
import {
  reconWorkspaceLockClaim,
  releaseWorkspaceReservation,
} from '../../lib/accounting/locks.js';
import { formatCents, parseDecimalToCents } from '../../lib/accounting/money.js';
import { fetchAllSubformPages } from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import type { SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';
import { runReconWorkspaceRead } from './recon-read.js';

/**
 * `acct_account_recon_approve` — Tier 3 IRREVERSIBLE account reconciliation closer (`CLOSEACCRECONI`).
 *
 * Enforces Master Plan §2.2 #23 & Dossier §3.2 Domain 4:
 *  - Verifies exact `workspaceFingerprint` and exact staged group rows on `ACCRECON`.
 *  - Invokes direct activation `CLOSEACCRECONI` ('P') with bounded teardown (survives known
 *    `activateEnd`/`endCurrentForm` hangs cleanly!).
 *  - **Authoritative readback proof:** disappearance from `ACCRECON` alone is NOT proof!
 *    Must prove via `ACCOUNTS('<accName>')/ARFNCITEMS4_SUBFORM` (reconciled history, `RECONNUM > 0`)
 *    AND absence from `ACCOUNTS('<accName>')/ARFNCITEMS3_SUBFORM` (open items)!
 */

export interface ExpectedAccountReconRow {
  fncnum: string;
  ivnum?: string;
  debit: string;
  credit: string;
}

export interface AccountReconApproveInput {
  accName: string;
  expectedWorkspaceFingerprint: string;
  tempReconNum: number;
  expectedRows: ExpectedAccountReconRow[];
  holderId?: string;
  dryRun?: boolean;
  approvalCode?: string;
}

export interface AccountReconApproveDeps
  extends Pick<
    ExecuteAccountingDeps,
    'stateDir' | 'companyScope' | 'now' | 'checkPeriods' | 'notifyOutOfBand' | 'elicitApproval'
  > {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
}

interface WorkspaceAccRow {
  fncnum: string;
  ivnum: string | null;
  debit: string;
  credit: string;
  tempReconNum: number;
}

interface AccountReconApprovePlan {
  accName: string;
  programName: string;
  workspaceKey: string;
  holderId: string;
  tempReconNum: number;
  anchorRow: ExpectedAccountReconRow;
  expectedRows: ExpectedAccountReconRow[];
  totalDebitCents: bigint;
}

export async function runAccountReconApprove(
  client: PriorityClient,
  config: Config,
  input: AccountReconApproveInput,
  deps: AccountReconApproveDeps,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;
  const nowFn = deps.now ?? (() => Date.now());
  const writerId = config.accounting?.writerId ?? 'local';
  const reconUser = config.accounting?.expectedReconUser ?? 'default';
  const wsLock = reconWorkspaceLockClaim(writerId, company, reconUser);
  const wsKey = wsLock.key;
  const holderId = input.holderId?.trim() || writerId;

  const readWorkspaceUnlocked = async (accName: string): Promise<AccountingOutcome> => {
    const noLockConfig: Config = {
      ...config,
      accounting: config.accounting ? { ...config.accounting, stateDir: undefined } : undefined,
    };
    return runReconWorkspaceRead(
      client,
      noLockConfig,
      { kind: 'account', accName },
      { runSdkJob: deps.runSdkJob, now: nowFn },
    );
  };

  return executeAccounting<
    AccountReconApproveInput & Record<string, unknown>,
    AccountReconApprovePlan
  >(
    {
      input: input as AccountReconApproveInput & Record<string, unknown>,
      dryRun: input.dryRun,
      approvalCode: input.approvalCode,
    },
    {
      tool: 'acct_account_recon_approve',
      tier: 3,
      subjectOf: (i) => `${i.accName.trim()}:recon#${i.tempReconNum}`,

      preflight: async (i) => {
        const accName = i.accName.trim();
        if (!deps.runSdkJob) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'admin-config',
              refusal: {
                code: 'SDK_REQUIRED',
                detail: 'Supervised Web SDK worker is required to run CLOSEACCRECONI.',
              },
            },
          };
        }
        if (i.expectedRows.length < 2) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'GROUP_TOO_SMALL',
                detail: 'Account reconciliation approval requires at least 2 rows.',
              },
            },
          };
        }

        const ws = await readWorkspaceUnlocked(accName);
        if (ws.status !== 'done') {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'retry-read',
              refusal: {
                code: ws.refusal?.code ?? 'WORKSPACE_UNREADABLE',
                detail: ws.refusal?.detail ?? 'Could not read ACCRECON workspace.',
              },
            },
          };
        }

        const wsFp = String(ws.workspaceFingerprint ?? '');
        if (wsFp !== i.expectedWorkspaceFingerprint) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'retry-read',
              refusal: {
                code: 'WORKSPACE_FINGERPRINT_MISMATCH',
                detail: 'ACCRECON state changed since staging; re-read acct_recon_workspace.',
              },
            },
          };
        }

        const wsRows = (ws.rows as WorkspaceAccRow[] | undefined) ?? [];
        const stagedRows = wsRows.filter((r) => r.tempReconNum === i.tempReconNum);
        if (stagedRows.length !== i.expectedRows.length) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'STAGED_GROUP_MISMATCH',
                detail: `Expected ${i.expectedRows.length} row(s) under RECONNUM=${i.tempReconNum}, observed ${stagedRows.length}.`,
              },
            },
          };
        }

        let netCents = 0n;
        let totalDebitCents = 0n;
        for (const exp of i.expectedRows) {
          const d = parseDecimalToCents(exp.debit);
          const c = parseDecimalToCents(exp.credit);
          const matched = stagedRows.some(
            (r) =>
              r.fncnum.trim() === exp.fncnum.trim() &&
              (!exp.ivnum || (r.ivnum ?? '').trim() === exp.ivnum.trim()) &&
              parseDecimalToCents(r.debit) === d &&
              parseDecimalToCents(r.credit) === c,
          );
          if (!matched) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'STAGED_ROW_MISSING',
                  detail: `Expected staged row (${exp.fncnum}, debit=${exp.debit}, credit=${exp.credit}) not found under RECONNUM=${i.tempReconNum}.`,
                },
              },
            };
          }
          netCents += d - c;
          totalDebitCents += d;
        }

        if (netCents !== 0n) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'GROUP_NOT_ZERO_SUM',
                detail: `Staged group RECONNUM=${i.tempReconNum} is unbalanced (net=${formatCents(netCents)}).`,
              },
            },
          };
        }

        const programName = config.accounting?.programs.CLOSEACCRECONI ?? 'CLOSEACCRECONI';
        return {
          kind: 'ready',
          plan: {
            accName,
            programName,
            workspaceKey: wsKey,
            holderId,
            tempReconNum: i.tempReconNum,
            anchorRow: i.expectedRows[0],
            expectedRows: i.expectedRows,
            totalDebitCents,
          },
          rowIdentities: [
            `ws:${wsFp}`,
            ...i.expectedRows.map((r) => `${r.fncnum}:${r.ivnum ?? ''}:${r.debit}:${r.credit}`),
          ],
          amounts: { groupDebitTotal: formatCents(totalDebitCents) },
          dates: [],
          lockClaims: [wsLock],
          scopeKey: `${company}:acct_account_recon_approve:${accName}:${i.tempReconNum}:${wsFp.slice(0, 12)}`,
          previewSummary: {
            accName,
            programName,
            tempReconNum: i.tempReconNum,
            workspaceFingerprint: wsFp,
            rowCount: i.expectedRows.length,
            groupDebitTotal: formatCents(totalDebitCents),
            rows: i.expectedRows,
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
        const equals: Record<string, string | number> = {
          FNCNUM: plan.anchorRow.fncnum.trim(),
          RECONNUM: plan.tempReconNum,
        };
        if (plan.anchorRow.ivnum) equals.IVNUM = plan.anchorRow.ivnum.trim();

        const sdkRes = await deps.runSdkJob({
          kind: 'procedure',
          contract: {
            kind: 'activation',
            form: 'ACCRECON',
            name: plan.programName,
            type: 'P',
            locate: {
              form: 'ACCRECON',
              filter: [{ field: 'ACCNAME', fromval: plan.accName }],
              match: {
                equals,
                amountFields: {
                  DEBIT3: plan.anchorRow.debit,
                  CREDIT3: plan.anchorRow.credit,
                },
              },
              requireUnique: true,
            },
            acceptConfirmations: ['התאמ', 'אישור', 'להמשיך', 'reconcil', 'approve', 'continue'],
          },
        });
        return {
          dispatched: sdkRes.dispatched,
          cancelled: sdkRes.outcome === 'cancelled',
          errorCode: sdkRes.errorCode,
          detail: sdkRes.ok
            ? `Dispatched ${plan.programName} for ${plan.accName} group #${plan.tempReconNum}.`
            : (sdkRes.error ?? `${plan.programName} issue; verifying ARFNCITEMS4_SUBFORM.`),
        };
      },

      verify: async (_i, plan) => {
        // Authoritative proof:
        //  1. Target rows MUST be absent from ARFNCITEMS3_SUBFORM (open items)
        //  2. Target rows MUST appear in ARFNCITEMS4_SUBFORM (reconciled items) with permanent RECONNUM > 0!
        const [openRes, recRes] = await Promise.all([
          fetchAllSubformPages<Record<string, unknown>>(
            client,
            'ACCOUNTS',
            plan.accName,
            'ARFNCITEMS3_SUBFORM',
            { maxPages: 20, cache: false },
          ),
          fetchAllSubformPages<Record<string, unknown>>(
            client,
            'ACCOUNTS',
            plan.accName,
            'ARFNCITEMS4_SUBFORM',
            { maxPages: 20, cache: false },
          ),
        ]);

        if (!openRes.complete || !recRes.complete) {
          return {
            verified: false,
            detail: `Incomplete ledger readback for ${plan.accName} (openComplete=${openRes.complete}, recComplete=${recRes.complete}).`,
          };
        }

        const expectedFncs = plan.expectedRows.map((r) => r.fncnum.trim());
        const stillOpen = expectedFncs.filter((fnc) =>
          openRes.rows.some((r) => String(r.FNCNUM ?? '').trim() === fnc),
        );
        if (stillOpen.length > 0) {
          return {
            verified: false,
            detail: `Row(s) [${stillOpen.join(', ')}] still appear in ARFNCITEMS3_SUBFORM (open items).`,
          };
        }

        const permReconNums = new Set<number>();
        const missingFromReconciled: string[] = [];
        for (const fnc of expectedFncs) {
          const hit = recRes.rows.find(
            (r) => String(r.FNCNUM ?? '').trim() === fnc && Number(r.RECONNUM ?? 0) > 0,
          );
          if (!hit) {
            missingFromReconciled.push(fnc);
          } else {
            permReconNums.add(Number(hit.RECONNUM));
          }
        }

        if (missingFromReconciled.length > 0 || permReconNums.size === 0) {
          return {
            verified: false,
            detail: `Authoritative ARFNCITEMS4_SUBFORM proof missing permanent RECONNUM for [${missingFromReconciled.join(', ')}].`,
          };
        }

        releaseWorkspaceReservation(deps.stateDir, plan.workspaceKey, plan.holderId);
        const finalReconNums = [...permReconNums].sort((a, b) => a - b);

        return {
          verified: true,
          verifiedRef: finalReconNums.join(','),
          detail: `Verified account reconciliation on ${plan.accName}: permanent RECONNUM=[${finalReconNums.join(', ')}] in ARFNCITEMS4_SUBFORM and absent from ARFNCITEMS3_SUBFORM.`,
          data: {
            accName: plan.accName,
            permanentReconNums: finalReconNums,
            reconciledFncnums: expectedFncs,
            proofSource: 'ARFNCITEMS4_SUBFORM + ARFNCITEMS3_SUBFORM',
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
