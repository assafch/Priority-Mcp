import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { toMcpError } from '../../client/errors.js';
import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import type { ApprovalDeliveryDeps } from '../../lib/accounting/approvals.js';
import { isAccountingToolEnabled } from '../../lib/accounting/config.js';
import {
  type AccountingOutcome,
  serializeAccountingOutcome,
} from '../../lib/accounting/serializer.js';
import type { SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';
import { runAccountReconApprove } from '../../services/accounting/account-recon-approve.js';
import {
  type AccountReconAction,
  type AccountReconCategory,
  runAccountRecon,
} from '../../services/accounting/account-recon.js';
import { runBankReconApprove } from '../../services/accounting/bank-recon-approve.js';
import { type BankReconAction, runBankRecon } from '../../services/accounting/bank-recon.js';
import { runJeReverse } from '../../services/accounting/je-reverse.js';

export interface AccountingReconToolDeps {
  stateDir?: string;
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
  now?: () => number;
  notifyOutOfBand?: ApprovalDeliveryDeps['notifyOutOfBand'];
  elicitApproval?: ApprovalDeliveryDeps['elicitApproval'];
}

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected ISO YYYY-MM-DD date')
  .describe('ISO date YYYY-MM-DD');

const decimalStr = z
  .string()
  .regex(/^[+-]?\d+(?:\.\d{1,2})?$/, 'Expected canonical decimal string with up to 2 decimals')
  .describe('Exact decimal string (up to 2 decimal places), e.g. "1234.56"');

const dryRun = z
  .boolean()
  .default(true)
  .describe('true = preflight + preview only, nothing sent (default); false = execute once');

const approvalCode = z
  .string()
  .min(1)
  .max(512)
  .optional()
  .describe('Single-use Tier 3 approval code/token bound to the exact preview fingerprint');

/**
 * Register Phase-4 bank/account reconciliation & native storno tools (`acct_bank_recon`,
 * `acct_bank_recon_approve`, `acct_account_recon`, `acct_account_recon_approve`, `acct_je_reverse`)
 * behind `PRIORITY_ACCOUNTING_MODE=write`.
 */
export function registerAccountingReconTools(
  server: McpServer,
  client: PriorityClient,
  config: Config,
  deps: AccountingReconToolDeps = {},
): void {
  const acctCfg = config.accounting;
  if (!acctCfg || acctCfg.mode !== 'write') return;

  let demoTempStateDir: string | undefined;
  const resolveStateDir = () => {
    if (deps.stateDir) return deps.stateDir;
    if (acctCfg.stateDir) return acctCfg.stateDir;
    if (config.priorityDemo) {
      demoTempStateDir ??= mkdtempSync(join(tmpdir(), 'priority-acct-demo-'));
      return demoTempStateDir;
    }
    throw new Error('PRIORITY_ACCOUNTING_STATE_DIR is required for accounting writes.');
  };

  const companyScope = config.priorityCompany ?? client.scopeId.slice(0, 16);

  const wrap = async (fn: () => Promise<AccountingOutcome>, isTier3 = false) => {
    try {
      const outcome = await fn();
      return serializeAccountingOutcome(outcome, {
        isTier3Approval: isTier3 && outcome.status === 'preview' && Boolean(outcome.approval),
      });
    } catch (err) {
      throw toMcpError(err);
    }
  };

  if (isAccountingToolEnabled(acctCfg, 'acct_bank_recon', 2)) {
    server.tool(
      'acct_bank_recon',
      'Reversible Tier 2 bank/card reconciliation workspace steps (prepare=PREPBANKRECON | auto=BANKRECON | stage=BANKRECONSP+CLOSEBANKRECONISP | release). Enforces shared workspace mutex, 15-min advisory reservation, replaceWorkspace=true on occupied workspaces, exact-cent zero-sum groups within one cashbook, and SDK<->OData sign normalization. dryRun=true by default.',
      {
        action: z.enum(['prepare', 'auto', 'stage', 'release']),
        cashName: z.string().min(1).max(32),
        untilDate: isoDate.optional(),
        replaceWorkspace: z.boolean().optional(),
        holderId: z.string().min(1).max(64).optional(),
        acceptWarnings: z.array(z.string().min(1).max(200)).max(10).optional(),
        methodName: z.string().min(1).max(40).optional(),
        methodOption: z.number().int().positive().optional(),
        expectedWorkspaceFingerprint: z.string().length(64).optional(),
        groups: z
          .array(
            z.object({
              label: z.string().max(40).optional(),
              rows: z
                .array(
                  z.object({
                    side: z.enum(['books', 'bank']),
                    fncnum: z.string().min(1).max(32).optional(),
                    bpNumA: z.string().min(1).max(32).optional(),
                    ivnum: z.string().min(1).max(32).optional(),
                    amount: decimalStr,
                  }),
                )
                .min(2)
                .max(100),
            }),
          )
          .max(50)
          .optional(),
        dryRun,
      },
      (params) =>
        wrap(() =>
          runBankRecon(
            client,
            config,
            { ...params, action: params.action as BankReconAction },
            {
              stateDir: resolveStateDir(),
              companyScope,
              runSdkJob: deps.runSdkJob,
              now: deps.now,
            },
          ),
        ),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_bank_recon_approve', 3)) {
    server.tool(
      'acct_bank_recon_approve',
      'IRREVERSIBLE Tier 3: Approve all staged bank/card reconciliation groups via CLOSEBANKRECON. Fingerprint binds ALL staged groups in BANKRECONSP and refuses WORKSPACE_EXTRA_GROUPS if any unapproved staged group exists. Authoritative readback verifies BANKLINESA.ERECONNUM > 0 on every expected bank line (+ optional FNCITEMS_SUBFORM journal lines). dryRun=true by default.',
      {
        cashName: z.string().min(1).max(32),
        expectedWorkspaceFingerprint: z.string().length(64),
        expectedStagedGroupNums: z.array(z.number().int().positive()).min(1).max(200),
        expectedBankLines: z
          .array(
            z.object({
              bankPage: z.string().min(1).max(32),
              kline: z.number().int().positive(),
            }),
          )
          .min(1)
          .max(500),
        expectedJournalFncnums: z.array(z.string().min(1).max(32)).max(200).optional(),
        holderId: z.string().min(1).max(64).optional(),
        dryRun,
        approvalCode,
      },
      (params) =>
        wrap(
          () =>
            runBankReconApprove(client, config, params, {
              stateDir: resolveStateDir(),
              companyScope,
              runSdkJob: deps.runSdkJob,
              now: deps.now,
              notifyOutOfBand: deps.notifyOutOfBand,
              elicitApproval: deps.elicitApproval,
            }),
          true,
        ),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_account_recon', 2)) {
    server.tool(
      'acct_account_recon',
      'Reversible Tier 2 sub-ledger/GL account reconciliation workspace steps (prepare=PREPACCRECON with HE/EN category mapping | stage=ACCRECON with setSearchFilter(ACCNAME) and narrow intermediate unbalanced-warning window on rows 1..n-1 | release). Enforces shared workspace mutex and exact zero-sum group invariant. dryRun=true by default.',
      {
        action: z.enum(['prepare', 'stage', 'release']),
        accName: z.string().min(1).max(32),
        category: z.enum(['supplier', 'customer', 'general']).optional(),
        balDate: isoDate.optional(),
        replaceWorkspace: z.boolean().optional(),
        holderId: z.string().min(1).max(64).optional(),
        expectedWorkspaceFingerprint: z.string().length(64).optional(),
        tempReconNum: z.number().int().positive().optional(),
        rows: z
          .array(
            z.object({
              fncnum: z.string().min(1).max(32),
              ivnum: z.string().min(1).max(32).optional(),
              debit: decimalStr,
              credit: decimalStr,
            }),
          )
          .min(2)
          .max(100)
          .optional(),
        dryRun,
      },
      (params) =>
        wrap(() =>
          runAccountRecon(
            client,
            config,
            {
              ...params,
              action: params.action as AccountReconAction,
              category: params.category as AccountReconCategory | undefined,
            },
            {
              stateDir: resolveStateDir(),
              companyScope,
              runSdkJob: deps.runSdkJob,
              now: deps.now,
            },
          ),
        ),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_account_recon_approve', 3)) {
    server.tool(
      'acct_account_recon_approve',
      'IRREVERSIBLE Tier 3: Approve one staged zero-sum group in ACCRECON via CLOSEACCRECONI with bounded teardown. Authoritative readback verifies permanent RECONNUM > 0 in ARFNCITEMS4_SUBFORM AND absence from ARFNCITEMS3_SUBFORM (never relies on ACCRECON disappearance alone). dryRun=true by default.',
      {
        accName: z.string().min(1).max(32),
        expectedWorkspaceFingerprint: z.string().length(64),
        tempReconNum: z.number().int().positive(),
        expectedRows: z
          .array(
            z.object({
              fncnum: z.string().min(1).max(32),
              ivnum: z.string().min(1).max(32).optional(),
              debit: decimalStr,
              credit: decimalStr,
            }),
          )
          .min(2)
          .max(100),
        holderId: z.string().min(1).max(64).optional(),
        dryRun,
        approvalCode,
      },
      (params) =>
        wrap(
          () =>
            runAccountReconApprove(client, config, params, {
              stateDir: resolveStateDir(),
              companyScope,
              runSdkJob: deps.runSdkJob,
              now: deps.now,
              notifyOutOfBand: deps.notifyOutOfBand,
              elicitApproval: deps.elicitApproval,
            }),
          true,
        ),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_je_reverse', 3)) {
    server.tool(
      'acct_je_reverse',
      'IRREVERSIBLE Tier 3: Reverse a permanently posted journal entry via Priority native storno preserving STORNOFLAG="Y" and STOFNCNUM link. Enforces ACCDATES open period, explicit vatDate when original touches VAT, and bankLineLocked refusal when linked bank line has ERECONNUM > 0. For unposted drafts use acct_je_discard; for draft swap fallback use acct_je_draft(mode="swapReversal"). dryRun=true by default.',
      {
        originalFncnum: z.string().min(1).max(32),
        reversalDate: isoDate,
        vatDate: isoDate.optional(),
        linkedBankLine: z
          .object({
            cashName: z.string().min(1).max(32),
            bankPage: z.string().min(1).max(32),
            kline: z.number().int().positive(),
          })
          .optional(),
        dryRun,
        approvalCode,
      },
      (params) =>
        wrap(
          () =>
            runJeReverse(client, config, params, {
              stateDir: resolveStateDir(),
              companyScope,
              runSdkJob: deps.runSdkJob,
              now: deps.now,
              notifyOutOfBand: deps.notifyOutOfBand,
              elicitApproval: deps.elicitApproval,
            }),
          true,
        ),
    );
  }
}
