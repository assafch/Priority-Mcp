import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { type ExecuteAccountingDeps, executeAccounting } from '../../lib/accounting/execution.js';
import {
  reconWorkspaceLockClaim,
  releaseWorkspaceReservation,
} from '../../lib/accounting/locks.js';
import { fetchAllODataPages, fetchAllSubformPages } from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { escapeODataString } from '../../lib/sanitize.js';
import type { SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';
import { runReconWorkspaceRead } from './recon-read.js';

/**
 * `acct_bank_recon_approve` — Tier 3 IRREVERSIBLE bank reconciliation finalizer (`CLOSEBANKRECON`).
 *
 * Enforces Master Plan §0 #3/#10 & §2.2 #22:
 *  - Fingerprint covers ALL staged groups in `BANKRECONSP` (including any left by `auto`);
 *    refuses immediately with `WORKSPACE_EXTRA_GROUPS` if ANY unapproved staged group exists!
 *  - Acquires shared workspace mutex (`recon-ws:...`) + Approval v2.
 *  - Authoritative readback proof: `BANKLINESA` `(CASHNAME, BANKPAGE, KLINE)` shows `ERECONNUM > 0`
 *    on EVERY expected bank line (+ optional journal line check on `FNCITEMS_SUBFORM`).
 *    `BANKRECONQ` is NEVER used as sole proof because its key includes Priority `USER`.
 */

export interface ExpectedReconciledBankLine {
  bankPage: string;
  kline: number;
}

export interface BankReconApproveInput {
  cashName: string;
  expectedWorkspaceFingerprint: string;
  expectedStagedGroupNums: number[];
  expectedBankLines: ExpectedReconciledBankLine[];
  expectedJournalFncnums?: string[];
  holderId?: string;
  dryRun?: boolean;
  approvalCode?: string;
}

export interface BankReconApproveDeps
  extends Pick<
    ExecuteAccountingDeps,
    'stateDir' | 'companyScope' | 'now' | 'checkPeriods' | 'notifyOutOfBand' | 'elicitApproval'
  > {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
}

interface BankReconApprovePlan {
  cashName: string;
  programName: string;
  workspaceKey: string;
  holderId: string;
  workspaceFingerprint: string;
  stagedGroupNums: number[];
  expectedBankLines: ExpectedReconciledBankLine[];
  expectedJournalFncnums: string[];
}

async function readBankLineErecon(
  client: PriorityClient,
  cashName: string,
  line: ExpectedReconciledBankLine,
): Promise<{ found: boolean; ereconNum: number }> {
  const res = await fetchAllODataPages<Record<string, unknown>>(client, 'BANKLINESA', {
    filter: `CASHNAME eq '${escapeODataString(cashName)}' and KLINE eq ${line.kline}`,
    select: ['CASHNAME', 'BPYEAR', 'BPNUM', 'BPNUMA', 'KLINE', 'ERECONNUM'],
    maxPages: 5,
    cache: false,
  });
  const matching = res.rows.filter(
    (r) =>
      String(r.BPNUM ?? '').trim() === line.bankPage.trim() ||
      String(r.BPNUMA ?? '').trim() === line.bankPage.trim() ||
      `${String(r.BPYEAR ?? '')}:${String(r.BPNUM ?? '')}` === line.bankPage.trim(),
  );
  const hit = matching[0] ?? (res.rows.length === 1 ? res.rows[0] : undefined);
  if (!hit) return { found: false, ereconNum: 0 };
  return { found: true, ereconNum: Number(hit.ERECONNUM ?? 0) };
}

export async function runBankReconApprove(
  client: PriorityClient,
  config: Config,
  input: BankReconApproveInput,
  deps: BankReconApproveDeps,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;
  const nowFn = deps.now ?? (() => Date.now());
  const writerId = config.accounting?.writerId ?? 'local';
  const reconUser = config.accounting?.expectedReconUser ?? 'default';
  const wsLock = reconWorkspaceLockClaim(writerId, company, reconUser);
  const wsKey = wsLock.key;
  const holderId = input.holderId?.trim() || writerId;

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

  return executeAccounting<BankReconApproveInput & Record<string, unknown>, BankReconApprovePlan>(
    {
      input: input as BankReconApproveInput & Record<string, unknown>,
      dryRun: input.dryRun,
      approvalCode: input.approvalCode,
    },
    {
      tool: 'acct_bank_recon_approve',
      tier: 3,
      subjectOf: (i) => `${i.cashName.trim()}:${i.expectedWorkspaceFingerprint.slice(0, 12)}`,

      preflight: async (i) => {
        const cashName = i.cashName.trim();
        if (!deps.runSdkJob) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'admin-config',
              refusal: {
                code: 'SDK_REQUIRED',
                detail: 'Supervised Web SDK worker is required to run CLOSEBANKRECON.',
              },
            },
          };
        }
        if (i.expectedStagedGroupNums.length === 0 || i.expectedBankLines.length === 0) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'APPROVAL_SCOPE_EMPTY',
                detail:
                  'acct_bank_recon_approve requires both expectedStagedGroupNums and expectedBankLines for authoritative BANKLINESA verification.',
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
                detail: ws.refusal?.detail ?? 'Could not read BANKRECONSP workspace.',
              },
            },
          };
        }

        const owners = (ws.ownerCashNames as string[] | undefined) ?? [];
        const wsFp = String(ws.workspaceFingerprint ?? '');
        const stagedGroups =
          (ws.stagedGroups as
            | Array<{ tempReconNum: number; netSum: string; balanced: boolean }>
            | undefined) ?? [];

        if (owners.length !== 1 || owners[0] !== cashName) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'human-decision',
              refusal: {
                code: 'WORKSPACE_OWNER_MISMATCH',
                detail: `BANKRECONSP owners [${owners.join(', ')}] do not match cashName '${cashName}'.`,
              },
            },
          };
        }

        const unbalanced = stagedGroups.filter((g) => !g.balanced);
        if (unbalanced.length > 0) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'UNBALANCED_STAGED_GROUP',
                detail: `BANKRECONSP has ${unbalanced.length} unbalanced staged group(s); refusing to approve.`,
              },
            },
          };
        }

        // CRITICAL: Refuse if ANY extra unapproved staged group sits in the workspace!
        const expectedSet = new Set(i.expectedStagedGroupNums);
        const observedNums = stagedGroups.map((g) => g.tempReconNum);
        const extraGroups = observedNums.filter((n) => !expectedSet.has(n));
        if (extraGroups.length > 0) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'human-decision',
              refusal: {
                code: 'WORKSPACE_EXTRA_GROUPS',
                detail: `BANKRECONSP contains extra unapproved staged group(s) [${extraGroups.join(', ')}]; CLOSEBANKRECON approves ALL staged groups in the workspace. Re-inspect and include all groups or re-prepare.`,
                extraGroups,
              },
            },
          };
        }
        const missingGroups = i.expectedStagedGroupNums.filter((n) => !observedNums.includes(n));
        if (missingGroups.length > 0) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'retry-read',
              refusal: {
                code: 'STAGED_GROUPS_MISMATCH',
                detail: `Expected staged group(s) [${missingGroups.join(', ')}] are no longer present in BANKRECONSP.`,
              },
            },
          };
        }

        if (wsFp !== i.expectedWorkspaceFingerprint) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'retry-read',
              refusal: {
                code: 'WORKSPACE_FINGERPRINT_MISMATCH',
                detail:
                  'BANKRECONSP fingerprint changed since preview/read; re-read acct_recon_workspace and run a fresh preview.',
              },
            },
          };
        }

        // Verify none of the target bank lines is already closed (`ERECONNUM > 0`)!
        for (const bl of i.expectedBankLines) {
          const check = await readBankLineErecon(client, cashName, bl);
          if (!check.found) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'BANK_LINE_NOT_FOUND',
                  detail: `Bank line ${cashName}/${bl.bankPage}#${bl.kline} not found in BANKLINESA.`,
                },
              },
            };
          }
          if (check.ereconNum > 0) {
            return {
              kind: 'refused',
              outcome: {
                bankLineLocked: true,
                ereconNum: check.ereconNum,
                refusal: {
                  code: 'BANK_LINE_ALREADY_RECONCILED',
                  detail: `Bank line ${cashName}/${bl.bankPage}#${bl.kline} already has ERECONNUM=${check.ereconNum}.`,
                },
              },
            };
          }
        }

        const programName = config.accounting?.programs.CLOSEBANKRECON ?? 'CLOSEBANKRECON';
        const sortedGroups = [...new Set(i.expectedStagedGroupNums)].sort((a, b) => a - b);
        const rowIdentities = [
          `ws:${wsFp}`,
          ...sortedGroups.map((g) => `group:${g}`),
          ...i.expectedBankLines.map((b) => `bl:${cashName}:${b.bankPage}:${b.kline}`),
        ];

        return {
          kind: 'ready',
          plan: {
            cashName,
            programName,
            workspaceKey: wsKey,
            holderId,
            workspaceFingerprint: wsFp,
            stagedGroupNums: sortedGroups,
            expectedBankLines: i.expectedBankLines,
            expectedJournalFncnums: i.expectedJournalFncnums ?? [],
          },
          rowIdentities,
          amounts: {
            booksSum: String((ws.totals as { booksSum?: string })?.booksSum ?? '0.00'),
            bankSum: String((ws.totals as { bankSum?: string })?.bankSum ?? '0.00'),
          },
          dates: [],
          lockClaims: [wsLock],
          scopeKey: `${company}:acct_bank_recon_approve:${cashName}:${wsFp.slice(0, 16)}`,
          previewSummary: {
            cashName,
            programName,
            workspaceFingerprint: wsFp,
            stagedGroups: sortedGroups,
            expectedBankLines: i.expectedBankLines,
            counts: {
              stagedGroups: sortedGroups.length,
              bankLines: i.expectedBankLines.length,
            },
            totals: ws.totals,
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
          kind: 'procedure',
          contract: {
            kind: 'standalone',
            name: plan.programName,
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
                ],
              },
            ],
            acceptConfirmations: ['התאמ', 'אישור', 'להמשיך', 'reconcil', 'approve', 'continue'],
          },
        });
        return {
          dispatched: sdkRes.dispatched,
          cancelled: sdkRes.outcome === 'cancelled',
          errorCode: sdkRes.errorCode,
          detail: sdkRes.ok
            ? `Dispatched ${plan.programName} on ${plan.cashName}.`
            : (sdkRes.error ?? `${plan.programName} issue; verifying BANKLINESA.`),
        };
      },

      verify: async (_i, plan) => {
        // Authoritative bank-side proof: EVERY expected bank line MUST have ERECONNUM > 0 in BANKLINESA!
        const verifiedBankLines: Array<{ bankPage: string; kline: number; ereconNum: number }> = [];
        for (const bl of plan.expectedBankLines) {
          const check = await readBankLineErecon(client, plan.cashName, bl);
          if (!check.found || check.ereconNum <= 0) {
            return {
              verified: false,
              detail: `Authoritative BANKLINESA proof failed for ${plan.cashName}/${bl.bankPage}#${bl.kline}: found=${check.found}, ERECONNUM=${check.ereconNum}.`,
            };
          }
          verifiedBankLines.push({ ...bl, ereconNum: check.ereconNum });
        }

        // Optional book-side journal line check (`FNCITEMS_SUBFORM`)
        const verifiedJournals: Array<{ fncnum: string; reconciledLines: number }> = [];
        for (const fncnum of plan.expectedJournalFncnums) {
          const sub = await fetchAllSubformPages<Record<string, unknown>>(
            client,
            'FNCTRANS',
            fncnum.trim(),
            'FNCITEMS_SUBFORM',
            { maxPages: 10, cache: false },
          );
          if (!sub.complete) {
            return {
              verified: false,
              detail: `Book-side FNCITEMS_SUBFORM readback for ${fncnum} was incomplete.`,
            };
          }
          const recLines = sub.rows.filter(
            (r) => Number(r.ERECONNUM ?? r.RECONNUM ?? r.BANKRECONNUM ?? 0) > 0,
          ).length;
          if (recLines === 0) {
            return {
              verified: false,
              detail: `Journal ${fncnum} has 0 reconciled lines in FNCITEMS_SUBFORM after CLOSEBANKRECON.`,
            };
          }
          verifiedJournals.push({ fncnum: fncnum.trim(), reconciledLines: recLines });
        }

        releaseWorkspaceReservation(deps.stateDir, plan.workspaceKey, plan.holderId);
        const ereconNums = [...new Set(verifiedBankLines.map((b) => b.ereconNum))].sort(
          (a, b) => a - b,
        );

        return {
          verified: true,
          verifiedRef: ereconNums.join(','),
          detail: `Verified BANKLINESA ERECONNUM=[${ereconNums.join(', ')}] across ${verifiedBankLines.length} bank line(s).`,
          data: {
            cashName: plan.cashName,
            ereconNums,
            verifiedBankLines,
            ...(verifiedJournals.length ? { verifiedJournals } : {}),
            proofSource: 'BANKLINESA.ERECONNUM',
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
