import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { type ExecuteAccountingDeps, executeAccounting } from '../../lib/accounting/execution.js';
import {
  readWorkspaceReservation,
  reconWorkspaceLockClaim,
  releaseWorkspaceReservation,
  reserveWorkspace,
} from '../../lib/accounting/locks.js';
import { formatCents, parseDecimalToCents } from '../../lib/accounting/money.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import type { FormEditStep, SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';
import { runReconWorkspaceRead } from './recon-read.js';

/**
 * `acct_account_recon` — Tier 2 sub-ledger / GL account reconciliation workspace controller:
 *  - `action: 'prepare'` -> `PREPACCRECON` (bilingual HE/EN category option mapping: supplier/customer/general)
 *  - `action: 'stage'`   -> `ACCRECON` (enforces `setSearchFilter(ACCNAME)` + narrow intermediate unbalanced
 *                           warning window ONLY on rows 1..n-1, NOT on final balancing row n!)
 *  - `action: 'release'` -> release advisory workspace reservation
 *
 * Enforces Master Plan §0 #10 & §2.2 #19.
 */

export type AccountReconAction = 'prepare' | 'stage' | 'release';
export type AccountReconCategory = 'supplier' | 'customer' | 'general';

export interface AccountReconRowTarget {
  fncnum: string;
  ivnum?: string;
  debit: string;
  credit: string;
}

export interface AccountReconInput {
  action: AccountReconAction;
  accName: string;
  category?: AccountReconCategory;
  balDate?: string;
  replaceWorkspace?: boolean;
  holderId?: string;
  expectedWorkspaceFingerprint?: string;
  tempReconNum?: number;
  rows?: AccountReconRowTarget[];
  dryRun?: boolean;
}

export interface AccountReconDeps
  extends Pick<ExecuteAccountingDeps, 'stateDir' | 'companyScope' | 'now' | 'checkPeriods'> {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
}

interface WorkspaceAccRow {
  rowIndex: number;
  fncnum: string;
  ivnum: string | null;
  debit: string;
  credit: string;
  tempReconNum: number;
}

interface ResolvedAccRow {
  fncnum: string;
  ivnum?: string;
  debitCents: bigint;
  creditCents: bigint;
}

interface AccountReconPlan {
  action: AccountReconAction;
  accName: string;
  workspaceKey: string;
  holderId: string;
  category?: AccountReconCategory;
  balDate?: string;
  tempReconNum?: number;
  resolvedRows: ResolvedAccRow[];
}

const CATEGORY_TITLES: Record<AccountReconCategory, string[]> = {
  supplier: ['חשבונות ספק', 'חשבונות ספקים', 'Supplier Accounts', 'Vendors', 'Suppliers'],
  customer: ['חשבונות לקוח', 'חשבונות לקוחות', 'Customer Accounts', 'Customers'],
  general: ['חשבונות כלליים', 'General Accounts', 'General Ledger Accounts'],
};

/** Narrow allowlist of Priority's expected intermediate unbalanced-reconciliation warning. */
const INTERMEDIATE_UNBALANCED_WARNINGS = ['לא מאוזנת', 'אינה מאוזנת', 'not balanced', 'unbalanced'];

export async function runAccountRecon(
  client: PriorityClient,
  config: Config,
  input: AccountReconInput,
  deps: AccountReconDeps,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;
  const nowFn = deps.now ?? (() => Date.now());
  const writerId = config.accounting?.writerId ?? 'local';
  const reconUser = config.accounting?.expectedReconUser ?? 'default';
  const wsLock = reconWorkspaceLockClaim(writerId, company, reconUser);
  const wsKey = wsLock.key;
  const holderId = input.holderId?.trim() || writerId;

  if (input.action === 'release') {
    if (input.dryRun === false) {
      releaseWorkspaceReservation(deps.stateDir, wsKey, holderId);
    }
    return {
      status: input.dryRun === false ? 'done' : 'preview',
      step: 'acct_account_recon',
      verified: input.dryRun === false,
      nextAction: input.dryRun === false ? 'none' : 'preview',
      action: 'release',
      accName: input.accName.trim(),
      workspaceKey: wsKey,
      holderId,
    };
  }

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

  return executeAccounting<AccountReconInput & Record<string, unknown>, AccountReconPlan>(
    {
      input: input as AccountReconInput & Record<string, unknown>,
      dryRun: input.dryRun,
    },
    {
      tool: 'acct_account_recon',
      tier: 2,
      subjectOf: (i) => `${i.action}:${i.accName.trim()}`,

      preflight: async (i) => {
        const accName = i.accName.trim();
        if (!deps.runSdkJob) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'admin-config',
              refusal: {
                code: 'SDK_REQUIRED',
                detail: 'Supervised Web SDK worker is required for account reconciliation.',
              },
            },
          };
        }

        const existingRes = readWorkspaceReservation(deps.stateDir, wsKey, nowFn());
        if (existingRes && existingRes.holderId !== holderId && !i.replaceWorkspace) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'human-decision',
              refusal: {
                code: 'WORKSPACE_RESERVED',
                detail: `Reconciliation workspace is reserved by '${existingRes.holderId}' for '${existingRes.cashOrAccount}' until ${existingRes.expiresAt}. Pass replaceWorkspace=true to take over intentionally.`,
                reservation: existingRes,
              },
            },
          };
        }

        if (i.action === 'prepare') {
          if (!i.category || !i.balDate) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'PREPARE_FIELDS_REQUIRED',
                  detail:
                    'action="prepare" requires category (supplier|customer|general) and balDate.',
                },
              },
            };
          }
          return {
            kind: 'ready',
            plan: {
              action: 'prepare',
              accName,
              workspaceKey: wsKey,
              holderId,
              category: i.category,
              balDate: i.balDate,
              resolvedRows: [],
            },
            dates: [],
            lockClaims: [wsLock],
            scopeKey: `${company}:acct_account_recon:prepare:${accName}`,
            previewSummary: {
              action: 'prepare',
              accName,
              category: i.category,
              balDate: i.balDate,
              programName: config.accounting?.programs.PREPACCRECON ?? 'PREPACCRECON',
            },
          };
        }

        // `action === 'stage'`: read ACCRECON filtered by accName, check fingerprint, zero-sum & unique rows!
        if (!i.expectedWorkspaceFingerprint) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'FINGERPRINT_REQUIRED',
                detail:
                  'action="stage" requires expectedWorkspaceFingerprint from acct_recon_workspace.',
              },
            },
          };
        }
        const tempReconNum = i.tempReconNum;
        if (!tempReconNum || !Number.isInteger(tempReconNum) || tempReconNum <= 0) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'INVALID_TEMP_RECONNUM',
                detail: 'action="stage" requires a positive integer tempReconNum.',
              },
            },
          };
        }
        if (!i.rows || i.rows.length < 2) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'GROUP_TOO_SMALL',
                detail: 'Account reconciliation staging requires at least 2 rows.',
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
                detail: 'ACCRECON state changed since last read; re-read acct_recon_workspace.',
              },
            },
          };
        }

        const wsRows = (ws.rows as WorkspaceAccRow[] | undefined) ?? [];
        if (wsRows.some((r) => r.tempReconNum === tempReconNum)) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'TEMP_RECONNUM_IN_USE',
                detail: `Temporary RECONNUM=${tempReconNum} is already used on another ACCRECON row.`,
              },
            },
          };
        }

        const used = new Set<number>();
        const resolvedRows: ResolvedAccRow[] = [];
        let netCents = 0n;

        for (const t of i.rows) {
          let debitCents: bigint;
          let creditCents: bigint;
          try {
            debitCents = parseDecimalToCents(t.debit);
            creditCents = parseDecimalToCents(t.credit);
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

          const matches = wsRows.filter((r) => {
            if (r.fncnum.trim() !== t.fncnum.trim()) return false;
            if (t.ivnum && (r.ivnum ?? '').trim() !== t.ivnum.trim()) return false;
            return (
              parseDecimalToCents(r.debit) === debitCents &&
              parseDecimalToCents(r.credit) === creditCents
            );
          });
          if (matches.length !== 1) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: matches.length === 0 ? 'ROW_NOT_FOUND' : 'ROW_NOT_UNIQUE',
                  detail: `ACCRECON target (${t.fncnum}, debit=${t.debit}, credit=${t.credit}) matched ${matches.length} row(s).`,
                },
              },
            };
          }

          const hit = matches[0];
          if (hit.tempReconNum > 0) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'ROW_ALREADY_STAGED',
                  detail: `ACCRECON row ${hit.fncnum} already has RECONNUM=${hit.tempReconNum}.`,
                },
              },
            };
          }
          if (used.has(hit.rowIndex)) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'DUPLICATE_ROW_IN_GROUP',
                  detail: `ACCRECON row #${hit.rowIndex} appears more than once.`,
                },
              },
            };
          }
          used.add(hit.rowIndex);
          netCents += debitCents - creditCents;
          resolvedRows.push({
            fncnum: t.fncnum.trim(),
            ...(t.ivnum ? { ivnum: t.ivnum.trim() } : {}),
            debitCents,
            creditCents,
          });
        }

        if (netCents !== 0n) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'GROUP_NOT_ZERO_SUM',
                detail: `Account recon group does not balance to 0.00 (Σ(DEBIT3-CREDIT3)=${formatCents(netCents)}).`,
                netSum: formatCents(netCents),
              },
            },
          };
        }

        return {
          kind: 'ready',
          plan: {
            action: 'stage',
            accName,
            workspaceKey: wsKey,
            holderId,
            tempReconNum,
            resolvedRows,
          },
          dates: [],
          lockClaims: [wsLock],
          scopeKey: `${company}:acct_account_recon:stage:${accName}:${tempReconNum}`,
          previewSummary: {
            action: 'stage',
            accName,
            tempReconNum,
            workspaceFingerprint: wsFp,
            rowCount: resolvedRows.length,
            netSum: '0.00',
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

        if (plan.action === 'prepare') {
          const prog = config.accounting?.programs.PREPACCRECON ?? 'PREPACCRECON';
          const sdkRes = await deps.runSdkJob({
            kind: 'procedure',
            contract: {
              kind: 'standalone',
              name: prog,
              type: 'P',
              inputOptions: [
                {
                  matchTitles: CATEGORY_TITLES[plan.category ?? 'general'],
                },
              ],
              inputDialogs: [
                {
                  disallowExtraEditableFields: false,
                  disallowRangeOperators: true,
                  assignments: [
                    {
                      fieldName: 'ACCNAME',
                      titles: ['מספר חשבון', 'חשבון', 'Account', 'Account Number'],
                      value: plan.accName,
                    },
                    {
                      fieldName: 'BALDATE',
                      titles: ['עד תאריך מאזן', 'תאריך מאזן', 'Until Date', 'Balance Date'],
                      value: plan.balDate ?? '',
                      isDate: true,
                    },
                  ],
                },
              ],
            },
          });
          if (sdkRes.ok) {
            reserveWorkspace(deps.stateDir, {
              workspaceKey: plan.workspaceKey,
              holderId: plan.holderId,
              cashOrAccount: plan.accName,
              replaceWorkspace: true,
              now: nowFn(),
            });
          }
          return {
            dispatched: sdkRes.dispatched,
            cancelled: sdkRes.outcome === 'cancelled',
            errorCode: sdkRes.errorCode,
            detail: sdkRes.ok
              ? `Prepared ACCRECON for ${plan.accName} (${plan.category}, through ${plan.balDate}).`
              : (sdkRes.error ?? 'PREPACCRECON failed.'),
          };
        }

        // `stage`: mark RECONNUM on each row with narrow expected intermediate warning window on rows 0..n-2 ONLY!
        const steps: FormEditStep[] = [];
        for (let idx = 0; idx < plan.resolvedRows.length; idx++) {
          const r = plan.resolvedRows[idx];
          const isIntermediate = idx < plan.resolvedRows.length - 1;
          const equals: Record<string, string | number> = { FNCNUM: r.fncnum };
          if (r.ivnum) equals.IVNUM = r.ivnum;

          steps.push(
            {
              action: 'locate',
              locate: {
                form: 'ACCRECON',
                filter: [{ field: 'ACCNAME', fromval: plan.accName }],
                match: {
                  equals,
                  amountFields: {
                    DEBIT3: formatCents(r.debitCents),
                    CREDIT3: formatCents(r.creditCents),
                  },
                },
                requireUnique: true,
              },
            },
            {
              action: 'fieldUpdate',
              column: 'RECONNUM',
              value: plan.tempReconNum ?? 1,
              ...(isIntermediate
                ? { expectedIntermediateWarnings: INTERMEDIATE_UNBALANCED_WARNINGS }
                : {}),
            },
            {
              action: 'saveRow',
              ...(isIntermediate
                ? { expectedIntermediateWarnings: INTERMEDIATE_UNBALANCED_WARNINGS }
                : {}),
            },
          );
        }

        const sdkRes = await deps.runSdkJob({
          kind: 'form-edit',
          contract: {
            form: 'ACCRECON',
            autoRetrieve: 0,
            steps,
          },
        });
        return {
          dispatched: sdkRes.dispatched,
          cancelled: sdkRes.outcome === 'cancelled',
          errorCode: sdkRes.errorCode,
          detail: sdkRes.ok
            ? `Staged ${plan.resolvedRows.length} row(s) under RECONNUM=${plan.tempReconNum} in ACCRECON.`
            : (sdkRes.error ?? 'ACCRECON staging failed.'),
        };
      },

      verify: async (_i, plan) => {
        const ws = await readWorkspaceUnlocked(plan.accName);
        if (ws.status !== 'done') {
          return {
            verified: false,
            detail: `Post-action ACCRECON readback failed: ${ws.refusal?.detail ?? 'incomplete'}.`,
          };
        }

        if (plan.action === 'prepare') {
          return {
            verified: true,
            verifiedRef: `${plan.accName}:${String(ws.workspaceFingerprint ?? '').slice(0, 12)}`,
            detail: `Verified prepared ACCRECON workspace for ${plan.accName} (${(ws.counts as { totalRows?: number })?.totalRows ?? 0} rows).`,
            data: {
              action: 'prepare',
              accName: plan.accName,
              workspaceFingerprint: ws.workspaceFingerprint,
              counts: ws.counts,
              totals: ws.totals,
            },
          };
        }

        const wsRows = (ws.rows as WorkspaceAccRow[] | undefined) ?? [];
        const staged = wsRows.filter((r) => r.tempReconNum === plan.tempReconNum);
        const net = staged.reduce(
          (acc, r) => acc + parseDecimalToCents(r.debit) - parseDecimalToCents(r.credit),
          0n,
        );
        if (staged.length !== plan.resolvedRows.length || net !== 0n) {
          return {
            verified: false,
            detail: `ACCRECON staging readback mismatch for RECONNUM=${plan.tempReconNum}: rows=${staged.length}/${plan.resolvedRows.length}, net=${formatCents(net)}.`,
          };
        }

        return {
          verified: true,
          verifiedRef: `${plan.accName}:${plan.tempReconNum}`,
          detail: `Verified ${staged.length} balanced rows staged under RECONNUM=${plan.tempReconNum} in ACCRECON.`,
          data: {
            action: 'stage',
            accName: plan.accName,
            tempReconNum: plan.tempReconNum,
            workspaceFingerprint: ws.workspaceFingerprint,
            stagedRowCount: staged.length,
            netSum: '0.00',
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
    },
  );
}
