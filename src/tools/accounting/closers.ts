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
import { runApPaymentClose } from '../../services/accounting/ap-payment-close.js';
import { runApPaymentDraft } from '../../services/accounting/ap-payment-draft.js';
import { runArReceiptClose } from '../../services/accounting/ar-receipt-close.js';
import { runJePost } from '../../services/accounting/je-post.js';
import { runJeRound } from '../../services/accounting/je-round.js';

export interface AccountingCloserToolDeps {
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

const detailsPolicy = z
  .enum(['reject', 'truncate-head'])
  .default('reject')
  .describe("How to handle DETAILS exceeding Priority maxLength (default 'reject')");

const dryRun = z
  .boolean()
  .default(true)
  .describe(
    'true = preflight + approval preview only, nothing sent (default); false = execute once',
  );

const approvalCode = z
  .string()
  .min(1)
  .max(512)
  .optional()
  .describe('Single-use Tier 3 approval code/token bound to the exact preview fingerprint');

/**
 * Register Phase-3 Tier-2/Tier-3 accounting tools (`acct_je_round`, `acct_je_post`,
 * `acct_ar_receipt_close`, `acct_ap_payment_draft`, `acct_ap_payment_close`) behind
 * `PRIORITY_ACCOUNTING_MODE=write`.
 */
export function registerAccountingCloserTools(
  server: McpServer,
  client: PriorityClient,
  config: Config,
  deps: AccountingCloserToolDeps = {},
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

  if (isAccountingToolEnabled(acctCfg, 'acct_je_round', 2)) {
    server.tool(
      'acct_je_round',
      'Balance a temporary FX journal draft (^T\\d+$) whose local-currency rounding gap is strictly <= 0.05 on PRIORITY_FX_ROUNDING_ACCOUNT. Forbidden when explicit DEBIT1/CREDIT1 amounts were supplied; verifies DEBIT5/CREDIT5 remain unchanged on readback. dryRun=true by default.',
      {
        fncnum: z.string().min(1).max(32).describe('Temporary FX draft ID, e.g. "T10001"'),
        expectedFncRef: z.string().min(1).max(16),
        roundingAccount: z.string().min(1).max(32).optional(),
        explicitLocalAmountsProvided: z.boolean().optional(),
        details: z.string().max(48).optional(),
        dryRun,
      },
      (params) =>
        wrap(() =>
          runJeRound(client, config, params, {
            stateDir: resolveStateDir(),
            companyScope,
            runSdkJob: deps.runSdkJob,
            now: deps.now,
          }),
        ),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_je_post', 3)) {
    server.tool(
      'acct_je_post',
      'IRREVERSIBLE Tier 3: Post temporary journal draft(s) (^T\\d+$) to permanent posted entries via CLOSEFNC in the isolated Web SDK worker. Enforces strict single-field FNCTRANS.FNCNUM dialog contract (replaces wildcard default with exact ^T\\d+$ + op:0), PRIORITY_ACCOUNTING_JE_BATCH_MAX cap (default 1, max 15), Approval v2, ACCDATES open period, stop-on-first-non-done batching, and uncached OData readback. dryRun=true by default.',
      {
        items: z
          .array(
            z.object({
              fncnum: z.string().min(1).max(32),
              expectedFncRef: z.string().min(1).max(16),
              expectedTotal: decimalStr,
            }),
          )
          .min(1)
          .max(15),
        dryRun,
        approvalCode,
      },
      (params) =>
        wrap(
          () =>
            runJePost(client, config, params, {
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

  if (isAccountingToolEnabled(acctCfg, 'acct_ar_receipt_close', 3)) {
    server.tool(
      'acct_ar_receipt_close',
      'IRREVERSIBLE Tier 3: Finalize customer receipt draft(s) in TINVOICES via CLOSETIV. Locates by CUSTNAME + STATDES="טיוטא" (bypassing Priority 25.1+ IVNUM=T... search bug), verifies exact TOTPRICE and DIFF==0, applies bounded teardown, enforces PRIORITY_ACCOUNTING_DOC_BATCH_MAX (default 1, max 5), Approval v2, and uncached OData readback. dryRun=true by default.',
      {
        items: z
          .array(
            z.object({
              ivnum: z.string().min(1).max(32),
              custName: z.string().min(1).max(32),
              expectedTotal: decimalStr,
            }),
          )
          .min(1)
          .max(5),
        dryRun,
        approvalCode,
      },
      (params) =>
        wrap(
          () =>
            runArReceiptClose(client, config, params, {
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

  if (isAccountingToolEnabled(acctCfg, 'acct_ap_payment_draft', 2)) {
    server.tool(
      'acct_ap_payment_draft',
      'Create or safely resume a supplier payment / bank transfer DRAFT in QINVOICES + HFNCITEMS2 + HFNCITEMS via Web SDK. Enforces BOOKNUM duplicate guard, IVBALANCE >= paySum (OVERPAY refusal), two-step partial payment (PAYFLAG="Y" then HFNCITEMS.DEBIT=paySum) with flagged-needs-debit-edit stage tracking, advance lines without writing ACCNAME, and uncached OData readback. dryRun=true by default.',
      {
        accName: z.string().min(1).max(32),
        cashName: z.string().min(1).max(32),
        booknum: z.string().min(1).max(32),
        ivDate: isoDate,
        payDate: isoDate,
        currency: z.string().min(1).max(16).optional(),
        details: z.string().min(1).max(120),
        detailsPolicy,
        marks: z
          .array(
            z.object({
              ivnum: z.string().min(1).max(32),
              paySum: decimalStr,
              isPartial: z.boolean().optional(),
            }),
          )
          .max(100)
          .optional(),
        advance: z
          .object({
            amount: decimalStr,
            details: z.string().max(120).optional(),
          })
          .optional(),
        resumeDraftIvnum: z.string().min(1).max(32).optional(),
        dryRun,
      },
      (params) =>
        wrap(() =>
          runApPaymentDraft(client, config, params, {
            stateDir: resolveStateDir(),
            companyScope,
            runSdkJob: deps.runSdkJob,
            now: deps.now,
          }),
        ),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_ap_payment_close', 3)) {
    server.tool(
      'acct_ap_payment_close',
      'IRREVERSIBLE Tier 3: Finalize supplier payment draft(s) in QINVOICES via CLOSEQIV. Refuses to close if any partial-payment row still has unedited full balance (PARTIAL_PAYMENT_DEBIT_NOT_EDITED) or TOTPRICE != sum(marks)+advance. Enforces PRIORITY_ACCOUNTING_DOC_BATCH_MAX (default 1, max 5), Approval v2, and uncached OData readback. dryRun=true by default.',
      {
        items: z
          .array(
            z.object({
              ivnum: z.string().min(1).max(32),
              booknum: z.string().min(1).max(32),
              accName: z.string().min(1).max(32),
              expectedTotal: decimalStr,
              expectedMarks: z
                .array(
                  z.object({
                    ivnum: z.string().min(1).max(32),
                    paySum: decimalStr,
                  }),
                )
                .optional(),
              expectedAdvance: decimalStr.optional(),
            }),
          )
          .min(1)
          .max(5),
        dryRun,
        approvalCode,
      },
      (params) =>
        wrap(
          () =>
            runApPaymentClose(client, config, params, {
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
