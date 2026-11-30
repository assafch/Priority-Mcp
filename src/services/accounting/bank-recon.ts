import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { type ExecuteAccountingDeps, executeAccounting } from '../../lib/accounting/execution.js';
import {
  readWorkspaceReservation,
  reconWorkspaceLockClaim,
  releaseWorkspaceReservation,
  reserveWorkspace,
} from '../../lib/accounting/locks.js';
import {
  formatCents,
  fromCanonicalCentsForSdk,
  parseDecimalToCents,
} from '../../lib/accounting/money.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import type { FormEditStep, SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';
import { runReconWorkspaceRead } from './recon-read.js';

/**
 * `acct_bank_recon` — Tier 2 reversible bank & credit-card reconciliation workspace controller:
 *  - `action: 'prepare'` -> `PREPBANKRECON` (requires `replaceWorkspace: true` if workspace occupied)
 *  - `action: 'auto'`    -> `BANKRECON` (auto-matching by RECONMETHODS method)
 *  - `action: 'stage'`   -> `BANKRECONSP` flag `RECON='Y'` + `CLOSEBANKRECONISP` for exact zero-sum groups
 *  - `action: 'release'` -> release caller's advisory workspace reservation
 *
 * Enforces Master Plan §0 #10 & §2.2 #18:
 *  - Short cross-process workspace mutex (`recon-ws:<writerId>:<company>:<effectiveUser>`)
 *  - 15-minute advisory workspace reservation (prevents agent livelock, never authorizes dispatch)
 *  - Full `workspaceFingerprint` verification before staging
 *  - Exact integer-cent zero-sum groups within ONE cashbook + SDK<->OData sign inversion handling
 */

export type BankReconAction = 'prepare' | 'auto' | 'stage' | 'release';

export interface BankReconStageRowRef {
  side: 'books' | 'bank';
  fncnum?: string;
  bpNumA?: string;
  ivnum?: string;
  /** Canonical OData-sign decimal string (as returned by `acct_recon_workspace`). */
  amount: string;
}

export interface BankReconStageGroup {
  label?: string;
  rows: BankReconStageRowRef[];
}

export interface BankReconInput {
  action: BankReconAction;
  cashName: string;
  untilDate?: string;
  replaceWorkspace?: boolean;
  holderId?: string;
  acceptWarnings?: string[];
  methodName?: string;
  methodOption?: number;
  expectedWorkspaceFingerprint?: string;
  groups?: BankReconStageGroup[];
  dryRun?: boolean;
}

export interface BankReconDeps
  extends Pick<ExecuteAccountingDeps, 'stateDir' | 'companyScope' | 'now' | 'checkPeriods'> {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
}

interface WorkspaceBankRow {
  rowIndex: number;
  side: string;
  cond: number;
  cashName: string | null;
  amount: string;
  fncnum: string | null;
  bpNumA: string | null;
  ivnum: string | null;
  flagged: boolean;
  tempReconNum: number;
}

interface ResolvedStageRow {
  side: 'books' | 'bank';
  cond: number;
  fncnum?: string;
  bpNumA?: string;
  ivnum?: string;
  canonicalCents: bigint;
  sdkAmountStr: string;
}

interface BankReconPlan {
  action: BankReconAction;
  cashName: string;
  workspaceKey: string;
  holderId: string;
  untilDate?: string;
  methodName?: string;
  methodOption?: number;
  acceptWarnings: string[];
  resolvedGroups: Array<{ label: string; rows: ResolvedStageRow[] }>;
  beforeStagedGroupCount: number;
  beforeWorkspaceFingerprint?: string;
}

function workspaceKeyFor(config: Config, company: string): string {
  const writerId = config.accounting?.writerId ?? 'local';
  const user = config.accounting?.expectedReconUser ?? 'default';
  return `recon-ws:${writerId}:${company}:${user}`;
}

export async function runBankRecon(
  client: PriorityClient,
  config: Config,
  input: BankReconInput,
  deps: BankReconDeps,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;
  const nowFn = deps.now ?? (() => Date.now());
  const wsKey = workspaceKeyFor(config, company);
  const wsLock = reconWorkspaceLockClaim(
    config.accounting?.writerId ?? 'local',
    company,
    config.accounting?.expectedReconUser ?? 'default',
  );
  const holderId = input.holderId?.trim() || config.accounting?.writerId || 'local';

  // Advisory reservation release is local-only and immediate (no ERP mutation).
  if (input.action === 'release') {
    if (input.dryRun === false) {
      releaseWorkspaceReservation(deps.stateDir, wsKey, holderId);
    }
    return {
      status: input.dryRun === false ? 'done' : 'preview',
      step: 'acct_bank_recon',
      verified: input.dryRun === false,
      nextAction: input.dryRun === false ? 'none' : 'preview',
      action: 'release',
      cashName: input.cashName.trim(),
      workspaceKey: wsKey,
      holderId,
    };
  }

  // Helper to inspect BANKRECONSP directly (without re-acquiring the workspace lock already held
  // by executeAccounting on dryRun=false).
  const readWorkspaceUnlocked = async (): Promise<AccountingOutcome> => {
    const noLockConfig: Config = {
      ...config,
      accounting: config.accounting ? { ...config.accounting, stateDir: undefined } : undefined,
    };
    return runReconWorkspaceRead(
      client,
      noLockConfig,
      { kind: 'bank' },
      { runSdkJob: deps.runSdkJob, now: nowFn },
    );
  };

  return executeAccounting<BankReconInput & Record<string, unknown>, BankReconPlan>(
    {
      input: input as BankReconInput & Record<string, unknown>,
      dryRun: input.dryRun,
    },
    {
      tool: 'acct_bank_recon',
      tier: 2,
      subjectOf: (i) => `${i.action}:${i.cashName.trim()}`,

      preflight: async (i) => {
        const cashName = i.cashName.trim();
        if (!deps.runSdkJob) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'admin-config',
              refusal: {
                code: 'SDK_REQUIRED',
                detail: 'Supervised Web SDK worker is required for bank reconciliation actions.',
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
                detail: `Bank reconciliation workspace is reserved by '${existingRes.holderId}' for '${existingRes.cashOrAccount}' until ${existingRes.expiresAt}. Pass replaceWorkspace=true to take over intentionally.`,
                reservation: existingRes,
              },
            },
          };
        }

        const ws = await readWorkspaceUnlocked();
        if (ws.status !== 'done') {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'retry-read',
              refusal: {
                code: ws.refusal?.code ?? 'WORKSPACE_UNREADABLE',
                detail: ws.refusal?.detail ?? 'Could not read BANKRECONSP workspace cleanly.',
              },
            },
          };
        }

        const owners = (ws.ownerCashNames as string[] | undefined) ?? [];
        const rows = (ws.rows as WorkspaceBankRow[] | undefined) ?? [];
        const stagedGroups =
          (ws.stagedGroups as Array<{ tempReconNum: number; balanced: boolean }> | undefined) ?? [];
        const wsFp = String(ws.workspaceFingerprint ?? '');

        if (i.action === 'prepare') {
          if (!i.untilDate) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'UNTILDATE_REQUIRED',
                  detail: 'action="prepare" requires untilDate (YYYY-MM-DD).',
                },
              },
            };
          }
          const occupied =
            rows.length > 0 &&
            (owners.some((o) => o !== cashName) || stagedGroups.length > 0 || rows.length > 0);
          if (occupied && !i.replaceWorkspace) {
            return {
              kind: 'refused',
              outcome: {
                nextAction: 'human-decision',
                refusal: {
                  code: 'WORKSPACE_OCCUPIED',
                  detail: `BANKRECONSP already contains ${rows.length} row(s) (${stagedGroups.length} staged group(s), owners: ${owners.join(', ') || 'unknown'}). Pass replaceWorkspace=true to overwrite with PREPBANKRECON.`,
                  ownerCashNames: owners,
                  rowCount: rows.length,
                  stagedGroupCount: stagedGroups.length,
                },
              },
            };
          }

          return {
            kind: 'ready',
            plan: {
              action: 'prepare',
              cashName,
              workspaceKey: wsKey,
              holderId,
              untilDate: i.untilDate,
              acceptWarnings: i.acceptWarnings ?? [],
              resolvedGroups: [],
              beforeStagedGroupCount: stagedGroups.length,
              beforeWorkspaceFingerprint: wsFp,
            },
            dates: [],
            lockClaims: [wsLock],
            scopeKey: `${company}:acct_bank_recon:prepare:${cashName}`,
            previewSummary: {
              action: 'prepare',
              cashName,
              untilDate: i.untilDate,
              replacesRows: rows.length,
              priorOwners: owners,
              programName: config.accounting?.programs.PREPBANKRECON ?? 'PREPBANKRECON',
            },
          };
        }

        // For `auto` and `stage`, workspace MUST belong to `cashName` and match fingerprint if supplied.
        if (rows.length === 0) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'WORKSPACE_EMPTY',
                detail: `BANKRECONSP is empty; run acct_bank_recon(action="prepare", cashName="${cashName}") first.`,
              },
            },
          };
        }
        if (owners.length !== 1 || owners[0] !== cashName) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'human-decision',
              refusal: {
                code: 'WORKSPACE_OWNER_MISMATCH',
                detail: `BANKRECONSP owners [${owners.join(', ')}] do not match requested cashName '${cashName}'.`,
              },
            },
          };
        }
        if (i.expectedWorkspaceFingerprint && i.expectedWorkspaceFingerprint !== wsFp) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'retry-read',
              refusal: {
                code: 'WORKSPACE_FINGERPRINT_MISMATCH',
                detail:
                  'BANKRECONSP state changed since last read; re-read acct_recon_workspace before proceeding.',
              },
            },
          };
        }

        if (i.action === 'auto') {
          if (!i.methodName && i.methodOption === undefined) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'METHOD_REQUIRED',
                  detail: 'action="auto" requires methodName or methodOption.',
                },
              },
            };
          }
          return {
            kind: 'ready',
            plan: {
              action: 'auto',
              cashName,
              workspaceKey: wsKey,
              holderId,
              methodName: i.methodName?.trim(),
              methodOption: i.methodOption,
              acceptWarnings: i.acceptWarnings ?? [],
              resolvedGroups: [],
              beforeStagedGroupCount: stagedGroups.length,
              beforeWorkspaceFingerprint: wsFp,
            },
            dates: [],
            lockClaims: [wsLock],
            scopeKey: `${company}:acct_bank_recon:auto:${cashName}`,
            previewSummary: {
              action: 'auto',
              cashName,
              methodName: i.methodName ?? null,
              methodOption: i.methodOption ?? null,
              workspaceFingerprint: wsFp,
              priorStagedGroupCount: stagedGroups.length,
              programName: config.accounting?.programs.BANKRECON ?? 'BANKRECON',
            },
          };
        }

        // `action === 'stage'`: validate exact zero-sum groups + unique unstaged rows!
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
        if (!i.groups || i.groups.length === 0) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'NO_GROUPS_PROVIDED',
                detail: 'action="stage" requires at least one zero-sum match group.',
              },
            },
          };
        }

        const usedRowIndices = new Set<number>();
        const resolvedGroups: Array<{ label: string; rows: ResolvedStageRow[] }> = [];

        for (let gIdx = 0; gIdx < i.groups.length; gIdx++) {
          const g = i.groups[gIdx];
          const label = g.label?.trim() || `group-${gIdx + 1}`;
          if (g.rows.length < 2) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'GROUP_TOO_SMALL',
                  detail: `Group '${label}' requires at least 2 rows.`,
                },
              },
            };
          }

          let groupSum = 0n;
          const resolvedRows: ResolvedStageRow[] = [];

          for (const target of g.rows) {
            let targetCents: bigint;
            try {
              targetCents = parseDecimalToCents(target.amount);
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

            const matches = rows.filter((r) => {
              if (r.side !== target.side) return false;
              if (parseDecimalToCents(r.amount) !== targetCents) return false;
              if (target.fncnum && (r.fncnum ?? '').trim() !== target.fncnum.trim()) return false;
              if (target.bpNumA && (r.bpNumA ?? '').trim() !== target.bpNumA.trim()) return false;
              if (target.ivnum && (r.ivnum ?? '').trim() !== target.ivnum.trim()) return false;
              return true;
            });

            if (matches.length !== 1) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: matches.length === 0 ? 'ROW_NOT_FOUND' : 'ROW_NOT_UNIQUE',
                    detail: `Group '${label}' target (${target.side}, amount=${target.amount}, fncnum=${target.fncnum ?? ''}, bpNumA=${target.bpNumA ?? ''}) matched ${matches.length} row(s) in BANKRECONSP.`,
                  },
                },
              };
            }

            const hit = matches[0];
            if (hit.flagged || hit.tempReconNum > 0) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'ROW_ALREADY_STAGED',
                    detail: `Row #${hit.rowIndex} in group '${label}' is already flagged/staged (RECON=${hit.flagged}, RECONNUM=${hit.tempReconNum}).`,
                  },
                },
              };
            }
            if (usedRowIndices.has(hit.rowIndex)) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'DUPLICATE_ROW_IN_GROUPS',
                    detail: `Workspace row #${hit.rowIndex} appears in more than one group.`,
                  },
                },
              };
            }
            usedRowIndices.add(hit.rowIndex);
            groupSum += targetCents;

            const sdkCents = fromCanonicalCentsForSdk('BANKRECONSP', targetCents);
            resolvedRows.push({
              side: target.side,
              cond: hit.cond,
              ...(target.fncnum ? { fncnum: target.fncnum.trim() } : {}),
              ...(target.bpNumA ? { bpNumA: target.bpNumA.trim() } : {}),
              ...(target.ivnum ? { ivnum: target.ivnum.trim() } : {}),
              canonicalCents: targetCents,
              sdkAmountStr: formatCents(sdkCents),
            });
          }

          if (groupSum !== 0n) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'GROUP_NOT_ZERO_SUM',
                  detail: `Group '${label}' does not sum to 0.00 (net=${formatCents(groupSum)}); exact zero-sum is required.`,
                  groupLabel: label,
                  netSum: formatCents(groupSum),
                },
              },
            };
          }

          resolvedGroups.push({ label, rows: resolvedRows });
        }

        return {
          kind: 'ready',
          plan: {
            action: 'stage',
            cashName,
            workspaceKey: wsKey,
            holderId,
            acceptWarnings: i.acceptWarnings ?? [],
            resolvedGroups,
            beforeStagedGroupCount: stagedGroups.length,
            beforeWorkspaceFingerprint: wsFp,
          },
          dates: [],
          lockClaims: [wsLock],
          scopeKey: `${company}:acct_bank_recon:stage:${cashName}:${wsFp.slice(0, 12)}`,
          previewSummary: {
            action: 'stage',
            cashName,
            workspaceFingerprint: wsFp,
            groupCount: resolvedGroups.length,
            rowCount: usedRowIndices.size,
            groups: resolvedGroups.map((g) => ({
              label: g.label,
              rowCount: g.rows.length,
              netSum: '0.00',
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

        if (plan.action === 'prepare') {
          const prog = config.accounting?.programs.PREPBANKRECON ?? 'PREPBANKRECON';
          const sdkRes = await deps.runSdkJob({
            kind: 'procedure',
            contract: {
              kind: 'standalone',
              name: prog,
              type: 'P',
              inputDialogs: [
                {
                  disallowExtraEditableFields: false,
                  disallowRangeOperators: true,
                  assignments: [
                    {
                      fieldName: 'CASHNAME',
                      titles: ['קופה', 'קוד קופה', 'Cashbook', 'Cash'],
                      value: plan.cashName,
                    },
                    {
                      fieldName: 'UNTILDATE',
                      titles: ['עד תאריך', 'תאריך', 'Until Date', 'Date'],
                      value: plan.untilDate ?? '',
                      isDate: true,
                    },
                  ],
                },
              ],
              acceptWarnings: plan.acceptWarnings,
            },
          });
          if (sdkRes.ok) {
            reserveWorkspace(deps.stateDir, {
              workspaceKey: plan.workspaceKey,
              holderId: plan.holderId,
              cashOrAccount: plan.cashName,
              replaceWorkspace: true,
              now: nowFn(),
            });
          }
          return {
            dispatched: sdkRes.dispatched,
            cancelled: sdkRes.outcome === 'cancelled',
            errorCode: sdkRes.errorCode,
            detail: sdkRes.ok
              ? `Prepared BANKRECONSP workspace for ${plan.cashName} through ${plan.untilDate}.`
              : (sdkRes.error ?? 'PREPBANKRECON failed.'),
          };
        }

        if (plan.action === 'auto') {
          const prog = config.accounting?.programs.BANKRECON ?? 'BANKRECON';
          const sdkRes = await deps.runSdkJob({
            kind: 'procedure',
            contract: {
              kind: 'standalone',
              name: prog,
              type: 'P',
              inputDialogs: [
                {
                  disallowExtraEditableFields: false,
                  disallowRangeOperators: true,
                  assignments: [
                    {
                      fieldName: 'CASHNAME',
                      titles: ['קופה', 'קוד קופה', 'Cashbook'],
                      value: plan.cashName,
                    },
                    ...(plan.methodName
                      ? [
                          {
                            fieldName: 'RECONMETHOD',
                            titles: ['שיטת התאמה', 'Reconciliation Method', 'Method'],
                            value: plan.methodName,
                          },
                        ]
                      : []),
                  ],
                },
              ],
              ...(plan.methodOption !== undefined
                ? { inputOptions: [{ matchOption: plan.methodOption }] }
                : {}),
              acceptWarnings: plan.acceptWarnings,
            },
          });
          return {
            dispatched: sdkRes.dispatched,
            cancelled: sdkRes.outcome === 'cancelled',
            errorCode: sdkRes.errorCode,
            detail: sdkRes.ok
              ? `Ran automatic bank reconciliation (${prog}) on ${plan.cashName}.`
              : (sdkRes.error ?? 'BANKRECON failed.'),
          };
        }

        // `stage`: flag each row RECON='Y' and invoke CLOSEBANKRECONISP per zero-sum group
        const stageAct = config.accounting?.programs.CLOSEBANKRECONISP ?? 'CLOSEBANKRECONISP';
        const steps: FormEditStep[] = [];
        for (const group of plan.resolvedGroups) {
          for (const row of group.rows) {
            const equals: Record<string, string | number> = { COND: row.cond };
            if (row.fncnum) equals.FRST_FNCNUM = row.fncnum;
            if (row.bpNumA) equals.SCND_BPNUMA = row.bpNumA;
            if (row.ivnum) equals.SCND_IVNUM = row.ivnum;

            steps.push(
              {
                action: 'locate',
                locate: {
                  form: 'BANKRECONSP',
                  filter: [],
                  match: {
                    equals,
                    amountFields: { FRST_SUM: row.sdkAmountStr },
                  },
                  requireUnique: true,
                },
              },
              { action: 'fieldUpdate', column: 'RECON', value: 'Y' },
              { action: 'saveRow' },
            );
          }
          steps.push({
            action: 'activate',
            activationName: stageAct,
            activationType: 'P',
            acceptWarnings: plan.acceptWarnings,
            acceptConfirmations: ['התאמ', 'להמשיך', 'reconcil', 'continue'],
          });
        }

        const sdkRes = await deps.runSdkJob({
          kind: 'form-edit',
          contract: {
            form: 'BANKRECONSP',
            autoRetrieve: 1,
            steps,
          },
        });
        return {
          dispatched: sdkRes.dispatched,
          cancelled: sdkRes.outcome === 'cancelled',
          errorCode: sdkRes.errorCode,
          detail: sdkRes.ok
            ? `Staged ${plan.resolvedGroups.length} zero-sum group(s) via ${stageAct}.`
            : (sdkRes.error ?? 'BANKRECONSP staging failed.'),
        };
      },

      verify: async (_i, plan) => {
        const ws = await readWorkspaceUnlocked();
        if (ws.status !== 'done') {
          return {
            verified: false,
            detail: `Post-action BANKRECONSP readback failed: ${ws.refusal?.detail ?? 'incomplete'}.`,
          };
        }
        const owners = (ws.ownerCashNames as string[] | undefined) ?? [];
        const stagedGroups =
          (ws.stagedGroups as
            | Array<{ tempReconNum: number; netSum: string; balanced: boolean }>
            | undefined) ?? [];

        if (plan.action === 'prepare') {
          const ownerOk =
            owners.length === 0 || (owners.length === 1 && owners[0] === plan.cashName);
          if (!ownerOk) {
            return {
              verified: false,
              detail: `PREPBANKRECON readback shows unexpected owners [${owners.join(', ')}] instead of ${plan.cashName}.`,
            };
          }
          return {
            verified: true,
            verifiedRef: `${plan.cashName}:${String(ws.workspaceFingerprint ?? '').slice(0, 12)}`,
            detail: `Verified prepared BANKRECONSP workspace for ${plan.cashName} (${(ws.counts as { totalRows?: number })?.totalRows ?? 0} rows).`,
            data: {
              action: 'prepare',
              cashName: plan.cashName,
              ownerCashNames: owners,
              workspaceFingerprint: ws.workspaceFingerprint,
              counts: ws.counts,
              totals: ws.totals,
              stagedGroups,
            },
          };
        }

        if (plan.action === 'stage') {
          const expectedCount = plan.beforeStagedGroupCount + plan.resolvedGroups.length;
          const allBalanced = stagedGroups.every((g) => g.balanced);
          if (stagedGroups.length < expectedCount || !allBalanced) {
            return {
              verified: false,
              detail: `Staging readback expected >=${expectedCount} balanced staged group(s), observed ${stagedGroups.length} (allBalanced=${allBalanced}).`,
            };
          }
          return {
            verified: true,
            verifiedRef: String(ws.workspaceFingerprint ?? '').slice(0, 16),
            detail: `Verified ${stagedGroups.length} balanced staged group(s) in BANKRECONSP for ${plan.cashName}.`,
            data: {
              action: 'stage',
              cashName: plan.cashName,
              workspaceFingerprint: ws.workspaceFingerprint,
              stagedGroups,
              totals: ws.totals,
              counts: ws.counts,
            },
          };
        }

        // `auto`
        const allBalanced = stagedGroups.every((g) => g.balanced);
        if (!allBalanced) {
          return {
            verified: false,
            detail: 'BANKRECON auto-matching produced unbalanced staged group(s).',
          };
        }
        return {
          verified: true,
          verifiedRef: String(ws.workspaceFingerprint ?? '').slice(0, 16),
          detail: `Verified BANKRECON auto-match on ${plan.cashName}: ${stagedGroups.length} staged group(s).`,
          data: {
            action: 'auto',
            cashName: plan.cashName,
            workspaceFingerprint: ws.workspaceFingerprint,
            stagedGroups,
            totals: ws.totals,
            counts: ws.counts,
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
