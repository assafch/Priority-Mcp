import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { toMcpError } from '../../client/errors.js';
import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { isAccountingToolEnabled } from '../../lib/accounting/config.js';
import {
  type AccountingOutcome,
  serializeAccountingOutcome,
} from '../../lib/accounting/serializer.js';
import type { SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';
import { runApInvoiceDraft } from '../../services/accounting/ap-invoice-draft.js';
import { runArReceiptDraft } from '../../services/accounting/ar-receipt-draft.js';
import { runBankStatementSync } from '../../services/accounting/bank-sync.js';
import { runJeDiscard } from '../../services/accounting/je-discard.js';
import { type JeDraftMode, runJeDraft } from '../../services/accounting/je-draft.js';
import { runMasterDataCreate } from '../../services/accounting/master-data.js';

export interface AccountingDraftToolDeps {
  stateDir?: string;
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
  now?: () => number;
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
  .describe('true = preflight + plan preview only, nothing sent (default); false = execute once');

const bankLineAnchorSchema = z.object({
  cashName: z.string().min(1).max(32),
  bankPage: z.string().min(1).max(32),
  kline: z.number().int().positive(),
  valueDate: isoDate.optional(),
  legacyShortCash: z.string().min(1).max(16).optional(),
});

/**
 * Register the 6 Phase-2 Tier-2 reversible accounting write tools behind
 * `PRIORITY_ACCOUNTING_MODE=write` (+ allowlist / pilot gates).
 */
export function registerAccountingDraftTools(
  server: McpServer,
  client: PriorityClient,
  config: Config,
  deps: AccountingDraftToolDeps = {},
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

  const wrap = async (fn: () => Promise<AccountingOutcome>) => {
    try {
      return serializeAccountingOutcome(await fn());
    } catch (err) {
      throw toMcpError(err);
    }
  };

  if (isAccountingToolEnabled(acctCfg, 'acct_bank_statement_sync', 2)) {
    server.tool(
      'acct_bank_statement_sync',
      'Idempotently create or append missing lines to a Priority BANKPAGES statement (+ PATCH CLOSEBAL on the latest open page only). Enforces exact-cent OPENBAL+CREDIT-DEBIT==CLOSEBAL, balance-chain continuity, credit-card OPENBAL=0 & settlementGate, and refuses to alter reconciled lines or late lines in closed months. dryRun=true by default; blocked in PRIORITY_READ_ONLY.',
      {
        cashName: z.string().min(1).max(32).describe("Cashbook code (CASHNAME), e.g. 'CASH01'"),
        bpYear: z
          .string()
          .regex(/^\d{4}$/)
          .describe('4-digit statement year (BPYEAR)'),
        bpNumA: z.string().min(1).max(20).describe('Page number label (BPNUMA), e.g. "260430"'),
        curDate: isoDate.describe('Page closing date (CURDATE)'),
        openBal: decimalStr.describe('Opening balance (OPENBAL)'),
        closeBal: decimalStr.describe('Closing balance (CLOSEBAL)'),
        currency: z.string().min(1).max(16).optional(),
        lines: z
          .array(
            z.object({
              curDate: isoDate,
              fncDate: isoDate.optional(),
              debit: decimalStr,
              credit: decimalStr,
              btCode: z.string().min(1).max(16).optional(),
              ref: z.string().max(32).optional(),
              details: z.string().max(120).optional(),
            }),
          )
          .min(1)
          .max(1000),
        isCreditCard: z.boolean().optional(),
        settlementGate: z
          .object({
            bankSettlementTotal: decimalStr,
            bankDebitLinesCount: z.number().int().positive().optional(),
          })
          .optional(),
        detailsPolicy,
        dryRun,
      },
      (params) =>
        wrap(() =>
          runBankStatementSync(client, config, params, {
            stateDir: resolveStateDir(),
            companyScope,
            now: deps.now,
          }),
        ),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_je_draft', 2)) {
    server.tool(
      'acct_je_draft',
      'Create a reversible temporary Priority journal entry draft (T<digits> in FNCTRANS + FNCITEMS_SUBFORM / Web SDK FNCITEMS) in modes: local | vatSplit | fx | transfer | deposit | payroll | recurring | opening | lateMemo | swapReversal. Enforces exact-cent balance, deterministic 16-char FNCREF + 48-char BOOKNUM idempotency across all years, reserved-pattern blocking, ERECONNUM>0 bank-line lock, zero-P&L inter-bank transfers, FX CODE3/DEBIT5/CREDIT5 validation, opening-bank-line refusal, and physical-cheque deposit refusal. dryRun=true by default.',
      {
        mode: z.enum([
          'local',
          'vatSplit',
          'fx',
          'transfer',
          'deposit',
          'payroll',
          'recurring',
          'opening',
          'lateMemo',
          'swapReversal',
        ]),
        balDate: isoDate,
        curDate: isoDate.optional(),
        vatDate: isoDate.optional(),
        pattern: z.string().min(1).max(20).optional(),
        details: z.string().min(1).max(120),
        detailsPolicy,
        lines: z
          .array(
            z.object({
              accName: z.string().min(1).max(32),
              debit: decimalStr,
              credit: decimalStr,
              debitFx: decimalStr.optional(),
              creditFx: decimalStr.optional(),
              fncIRef1: z.string().min(1).max(32).optional(),
              details: z.string().max(120).optional(),
            }),
          )
          .min(2)
          .max(200)
          .optional(),
        fx: z
          .object({
            currency: z.string().min(1).max(16),
            explicitLocalAmounts: z.boolean().optional(),
          })
          .optional(),
        bankLine: bankLineAnchorSchema.optional(),
        transfer: z
          .object({
            fromLeg: bankLineAnchorSchema,
            toLeg: bankLineAnchorSchema.optional(),
            counterpartMissing: z.boolean().optional(),
          })
          .optional(),
        deposit: z
          .object({
            clearingCashName: z.string().min(1).max(32),
            targetBankCashName: z.string().min(1).max(32),
            settlementRef: z.string().min(1).max(40),
            isPhysicalCheque: z.boolean().optional(),
          })
          .optional(),
        payroll: z
          .object({
            yearMonth: z.string().regex(/^\d{6}$/, 'Expected YYYYMM'),
          })
          .optional(),
        recurring: z
          .object({
            scheduleId: z.string().min(1).max(24),
            periodKey: z.string().min(1).max(24),
          })
          .optional(),
        opening: z
          .object({
            fiscalYear: z.string().regex(/^\d{4}$/, 'Expected YYYY'),
            includesBankStatementLines: z.boolean().optional(),
          })
          .optional(),
        swapReversal: z
          .object({
            originalFncnum: z.string().min(1).max(32),
            linkedBankLine: bankLineAnchorSchema.optional(),
          })
          .optional(),
        explicitRef: z.string().min(1).max(32).optional(),
        allowReconciledMemo: z.boolean().optional(),
        dryRun,
      },
      (params) =>
        wrap(() =>
          runJeDraft(
            client,
            config,
            { ...params, mode: params.mode as JeDraftMode },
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

  if (isAccountingToolEnabled(acctCfg, 'acct_je_discard', 2)) {
    server.tool(
      'acct_je_discard',
      'Delete ONE unposted temporary journal entry draft (^T\\d+$) from FNCTRANS after verifying FINAL is empty, FNCREF and total match exactly, and no acct_je_post attempt is quarantined. Refuses permanent entries (use acct_je_reverse). dryRun=true by default.',
      {
        fncnum: z.string().min(1).max(32).describe('Temporary draft journal number, e.g. "T10001"'),
        expectedFncRef: z.string().min(1).max(16),
        expectedTotal: decimalStr,
        dryRun,
      },
      (params) =>
        wrap(() =>
          runJeDiscard(client, config, params, {
            stateDir: resolveStateDir(),
            companyScope,
            now: deps.now,
          }),
        ),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_ap_invoice_draft', 2)) {
    server.tool(
      'acct_ap_invoice_draft',
      'Create a general/expense AP supplier invoice or credit memo DRAFT in PINVOICES + PINVOICEITEMS_SUBFORM (separate from import-file pinvoice_create). Enforces live (SUPNAME, BOOKNUM) duplicate guard, 9-digit SDINUMIT allocation validation when required, exact-cent VAT deductibility splits (full | partial | none), and uncached readback (never $select=VATFLAG). Finalize separately via priority_close_invoice. dryRun=true by default.',
      {
        supName: z.string().min(1).max(32),
        booknum: z.string().min(1).max(32),
        ivDate: isoDate,
        debit: z.enum(['D', 'C']).default('D'),
        currency: z.string().min(1).max(16).optional(),
        details: z.string().min(1).max(120),
        detailsPolicy,
        allocation: z
          .object({
            mode: z.enum(['not-required', 'required']),
            sdinumit: z.string().max(16).optional(),
          })
          .optional(),
        vatMode: z.enum(['full', 'partial', 'none']),
        vatPartialRatio: z
          .string()
          .regex(/^0\.\d{1,6}$/)
          .optional(),
        netAmount: decimalStr,
        vatAmount: decimalStr,
        grossAmount: decimalStr,
        expenseAccount: z.string().min(1).max(32),
        partName: z.string().min(1).max(32).optional(),
        dryRun,
      },
      (params) =>
        wrap(() =>
          runApInvoiceDraft(client, config, params, {
            stateDir: resolveStateDir(),
            companyScope,
            now: deps.now,
          }),
        ),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_ar_receipt_draft', 2)) {
    server.tool(
      'acct_ar_receipt_draft',
      'Create a customer receipt DRAFT in TINVOICES + TPAYMENT_SUBFORM (+ optional TFNCITEMS_SUBFORM). Enforces live uncached duplicate protection on cheque tuples (BANKCODE, BRANCH, PAYACCOUNT, CARDNUM) and transfer/card references, and verifies TOTPRICE and DIFF==0 on readback. dryRun=true by default.',
      {
        custName: z.string().min(1).max(32),
        cashName: z.string().min(1).max(32),
        ivDate: isoDate,
        currency: z.string().min(1).max(16).optional(),
        details: z.string().max(120).optional(),
        detailsPolicy,
        payments: z
          .array(
            z.object({
              kind: z.enum(['cheque', 'transfer', 'card', 'cash']),
              paymentCode: z.string().min(1).max(16).optional(),
              payDate: isoDate,
              amount: decimalStr,
              cardNum: z.string().max(32).optional(),
              bankCode: z.string().max(16).optional(),
              branch: z.string().max(16).optional(),
              payAccount: z.string().max(32).optional(),
              reference: z.string().max(32).optional(),
            }),
          )
          .min(1)
          .max(50),
        allocations: z
          .array(
            z.object({
              fncIRef1: z.string().min(1).max(32),
              ivCode: z.string().min(1).max(16).optional(),
              credit: decimalStr,
            }),
          )
          .max(100)
          .optional(),
        lookbackDays: z.number().int().min(1).max(730).optional(),
        dryRun,
      },
      (params) =>
        wrap(() =>
          runArReceiptDraft(client, config, params, {
            stateDir: resolveStateDir(),
            companyScope,
            now: deps.now,
          }),
        ),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_master_data_create', 2)) {
    server.tool(
      'acct_master_data_create',
      'Idempotently create a Priority SUPPLIERS vendor or ACCOUNTS GL card. For suppliers, checks exact SUPNAME plus live tax-ID and normalized-name collisions (refuses DUPLICATE_CANDIDATE rather than auto-merging). For GL accounts, requires an explicit section and checks ACCNAME/OLDNAME. dryRun=true by default.',
      {
        kind: z.enum(['supplier', 'account']),
        supName: z.string().min(1).max(32).optional(),
        supDes: z.string().min(1).max(100).optional(),
        vatNum: z.string().min(1).max(20).optional(),
        countryName: z.string().min(1).max(40).optional(),
        accName: z.string().min(1).max(32).optional(),
        accDes: z.string().min(1).max(100).optional(),
        section: z.string().min(1).max(32).optional(),
        oldName: z.string().min(1).max(32).optional(),
        cashName: z.string().min(1).max(32).optional(),
        currency: z.string().min(1).max(16).optional(),
        dryRun,
      },
      (params) =>
        wrap(() =>
          runMasterDataCreate(client, config, params, {
            stateDir: resolveStateDir(),
            companyScope,
            now: deps.now,
          }),
        ),
    );
  }
}
