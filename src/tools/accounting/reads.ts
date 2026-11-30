import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { toMcpError } from '../../client/errors.js';
import type { PriorityClient } from '../../client/priority-client.js';
import { WebSdkSupervisor } from '../../client/web-sdk-supervisor.js';
import { deriveWebSdkLoginConfig } from '../../client/web-sdk.js';
import type { Config } from '../../config.js';
import { isAccountingToolEnabled } from '../../lib/accounting/config.js';
import {
  type AccountingOutcome,
  serializeAccountingOutcome,
} from '../../lib/accounting/serializer.js';
import type { SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';
import {
  type BankSnapshotSection,
  runBankSnapshot,
} from '../../services/accounting/bank-snapshot.js';
import { runJournalFind } from '../../services/accounting/journals-read.js';
import { type LedgerView, runAccountLedger } from '../../services/accounting/ledger.js';
import { runPeriodStatus } from '../../services/accounting/periods.js';
import {
  type ReadinessSection,
  runAccountingReadiness,
} from '../../services/accounting/readiness.js';
import { runReconWorkspaceRead } from '../../services/accounting/recon-read.js';
import { type ReferenceCatalog, runReferenceData } from '../../services/accounting/reference.js';
import { runTrialBalance } from '../../services/accounting/trial-balance.js';
import { runVatWorkpaper } from '../../services/accounting/vat-workpaper.js';

export interface AccountingReadToolDeps {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
  now?: () => number;
}

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected ISO YYYY-MM-DD date')
  .describe('ISO date YYYY-MM-DD');

const maxPages = z
  .number()
  .int()
  .min(1)
  .max(100)
  .optional()
  .describe('Max OData/SDK pages to scan (completeness is reported honestly if cap is reached)');

/**
 * Register the 9 Tier-1 read-only accounting tools behind `PRIORITY_ACCOUNTING_MODE`.
 * Every response uses `serializeAccountingOutcome` so totals and `completeness.complete`
 * survive the 24KB budget and non-success states always set `isError: true`.
 */
export function registerAccountingReadTools(
  server: McpServer,
  client: PriorityClient,
  config: Config,
  deps: AccountingReadToolDeps = {},
): void {
  const acctCfg = config.accounting;
  if (!acctCfg || acctCfg.mode === 'off') return;

  let lazySupervisor: WebSdkSupervisor | undefined;
  const runSdkJob: ((job: SdkWorkerJob) => Promise<SdkJobResult>) | undefined =
    deps.runSdkJob ??
    (config.priorityDemo
      ? undefined
      : (job: SdkWorkerJob) => {
          lazySupervisor ??= new WebSdkSupervisor(deriveWebSdkLoginConfig(config));
          return lazySupervisor.runJob(job);
        });

  const wrap = async (fn: () => Promise<AccountingOutcome>) => {
    try {
      return serializeAccountingOutcome(await fn());
    } catch (err) {
      throw toMcpError(err);
    }
  };

  if (isAccountingToolEnabled(acctCfg, 'acct_readiness', 1)) {
    server.tool(
      'acct_readiness',
      'Live read-only accounting readiness probe. Checks FORMLIMITED OData availability on accounting forms ($top=1), optional $metadata maxLength overrides, sanitized accounting configuration, local quarantine/attempt state, and optional read-only Web SDK connectivity. Never mutates Priority and never runs procStart.',
      {
        sections: z
          .array(z.enum(['forms', 'metadata', 'config', 'sdk', 'attempts']))
          .optional()
          .describe("Sections to probe (default: ['forms', 'config', 'attempts'])"),
        forms: z
          .array(z.string().min(1).max(40))
          .max(40)
          .optional()
          .describe('Optional custom list of Priority form names to probe'),
        attemptLimit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('Max recent attempt ledger entries to return (default 25)'),
      },
      (params) =>
        wrap(() =>
          runAccountingReadiness(
            client,
            config,
            {
              sections: params.sections as ReadinessSection[] | undefined,
              forms: params.forms,
              attemptLimit: params.attemptLimit,
            },
            { runSdkJob, now: deps.now },
          ),
        ),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_period_status', 1)) {
    server.tool(
      'acct_period_status',
      'Uncached read of Priority accounting periods (ACCDATES). Classifies each requested date as open | closed | unknown (failing closed on unknown) and optionally runs a read-only month-end closing checklist (checklist=true: open T* drafts, unreconciled bank lines, trial balance diff, and VAT workpaper/GL cross-check).',
      {
        dates: z
          .array(isoDate)
          .max(100)
          .optional()
          .describe('Optional list of YYYY-MM-DD dates to classify as open / closed / unknown'),
        year: z
          .number()
          .int()
          .min(1990)
          .max(2100)
          .optional()
          .describe('Optional 4-digit year filter for returned period rows'),
        checklist: z
          .boolean()
          .optional()
          .describe(
            'When true, runs the read-only month-end closing checklist for fromDate..toDate',
          ),
        fromDate: isoDate.optional(),
        toDate: isoDate.optional(),
        cashNames: z.array(z.string().min(1).max(32)).max(20).optional(),
      },
      (params) =>
        wrap(() =>
          runPeriodStatus(client, params, {
            config,
            runSdkJob,
            now: deps.now,
          }),
        ),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_reference_data', 1)) {
    server.tool(
      'acct_reference_data',
      'Read accounting master catalogs (accounts, cashbooks, patterns, btcodes, reconMethods, reconTypes) with exact-cent balances and automatic Web SDK fallback when FORMLIMITED is OFF.',
      {
        catalog: z
          .enum(['accounts', 'cashbooks', 'patterns', 'btcodes', 'reconMethods', 'reconTypes'])
          .describe('Catalog to read'),
        prefix: z
          .string()
          .min(1)
          .max(40)
          .optional()
          .describe('Optional case-insensitive code prefix filter'),
        maxPages,
      },
      (params) =>
        wrap(() =>
          runReferenceData(
            client,
            {
              catalog: params.catalog as ReferenceCatalog,
              prefix: params.prefix,
              maxPages: params.maxPages,
            },
            { runSdkJob, now: deps.now },
          ),
        ),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_bank_snapshot', 1)) {
    server.tool(
      'acct_bank_snapshot',
      'Unified read-only snapshot for ONE bank or credit-card cashbook: statement pages with exact-cent OPENBAL+CREDIT-DEBIT==CLOSEBAL & chain checks, unreconciled BANKLINESA lines, multi-year open GL book lines (ARFNCITEMS3_SUBFORM / ACCFNCITEMS2_SUBFORM — never single-year ACCFNCITEMS_SUBFORM), compact reconciled aggregates, and exact-cent match candidates. Totals are locked before 24KB display trimming.',
      {
        cashName: z.string().min(1).max(32).describe("Cashbook code (CASHNAME), e.g. 'CASH01'"),
        year: z.number().int().min(1990).max(2100).optional().describe('Optional BPYEAR filter'),
        fromDate: isoDate.optional(),
        toDate: isoDate.optional(),
        sections: z
          .array(
            z.enum(['pages', 'unreconciledBank', 'openBooks', 'reconciledSummary', 'candidates']),
          )
          .optional()
          .describe(
            "Snapshot sections to include (default: ['pages', 'unreconciledBank', 'openBooks', 'reconciledSummary'])",
          ),
        maxPages,
      },
      (params) =>
        wrap(() =>
          runBankSnapshot(
            client,
            {
              cashName: params.cashName,
              year: params.year,
              fromDate: params.fromDate,
              toDate: params.toDate,
              sections: params.sections as BankSnapshotSection[] | undefined,
              maxPages: params.maxPages,
            },
            deps.now?.(),
          ),
        ),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_ledger', 1)) {
    server.tool(
      'acct_ledger',
      'Read multi-year GL or sub-ledger movements and monthly balances for any Priority account (ACCOUNTS). Uses multi-year ACCFNCITEMS2_SUBFORM (never single-year ACCFNCITEMS_SUBFORM), ARFNCITEMS3_SUBFORM (open), ARFNCITEMS4_SUBFORM (reconciled), and FNCBAL_SUBFORM (monthly balances) with exact integer-cent totals.',
      {
        accName: z.string().min(1).max(32).describe("Exact account code (ACCNAME), e.g. '1010'"),
        view: z
          .enum(['all', 'open', 'reconciled', 'monthlyBalances'])
          .default('open')
          .describe("Ledger view (default: 'open')"),
        fromDate: isoDate.optional(),
        toDate: isoDate.optional(),
        includeFx: z
          .boolean()
          .default(false)
          .describe('Include foreign-currency DEBIT5/CREDIT5 columns and per-currency totals'),
        maxPages,
      },
      (params) =>
        wrap(() =>
          runAccountLedger(
            client,
            {
              accName: params.accName,
              view: params.view as LedgerView,
              fromDate: params.fromDate,
              toDate: params.toDate,
              includeFx: params.includeFx,
              maxPages: params.maxPages,
            },
            deps.now?.(),
          ),
        ),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_je_find', 1)) {
    server.tool(
      'acct_je_find',
      'Find journal entries in FNCTRANS (+ optional FNCITEMS_SUBFORM lines) across ALL years — drafts (T*) and posted finals — by FNCNUM, FNCREF (including alternate/legacy refs), BOOKNUM/BOOKNUM2, pattern, or BALDATE range. Flags half-state drafts and computes exact-cent totals.',
      {
        fncnum: z
          .string()
          .min(1)
          .max(32)
          .optional()
          .describe('Exact journal number (draft T* or final)'),
        fncRef: z.string().min(1).max(16).optional().describe('Exact FNCREF (<= 16 chars)'),
        altFncRefs: z
          .array(z.string().min(1).max(16))
          .max(10)
          .optional()
          .describe('Additional FNCREF values for dual-format idempotency lookup'),
        booknum: z.string().min(1).max(48).optional().describe('Matches BOOKNUM or BOOKNUM2'),
        fromDate: isoDate.optional(),
        toDate: isoDate.optional(),
        pattern: z.string().min(1).max(20).optional().describe('FNCPATNAME filter'),
        draftsOnly: z.boolean().optional(),
        finalOnly: z.boolean().optional(),
        includeLines: z
          .boolean()
          .optional()
          .describe(
            'Include FNCITEMS_SUBFORM lines (default true for exact key lookup, false for scans)',
          ),
        maxPages,
      },
      (params) => wrap(() => runJournalFind(client, params, deps.now?.())),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_recon_workspace', 1)) {
    server.tool(
      'acct_recon_workspace',
      `Read Priority's shared reconciliation workspace under the short cross-process workspace mutex (kind='bank' reads BANKRECONSP and normalizes SDK sign inversion to canonical OData sign; kind='account' reads ACCRECON filtered by required accName). Returns staged groups and a deterministic 64-hex workspaceFingerprint.`,
      {
        kind: z
          .enum(['bank', 'account'])
          .describe("Workspace type: 'bank' (BANKRECONSP) or 'account' (ACCRECON)"),
        accName: z
          .string()
          .min(1)
          .max(32)
          .optional()
          .describe('Required when kind="account" (ACCRECON opens empty without ACCNAME filter)'),
        maxPages,
      },
      (params) =>
        wrap(() => runReconWorkspaceRead(client, config, params, { runSdkJob, now: deps.now })),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_trial_balance', 1)) {
    server.tool(
      'acct_trial_balance',
      `Read exact-cent trial balance for a period: tries native TRIALBAL (OData -> SDK), then derived period aggregation from FNCBAL_SUBFORM/FNCBAL2_SUBFORM (explicitly marked mode='derived'). Refuses with NEED_PERIOD_BALANCE rather than substituting current ACCOUNTS.BALANCE1 for historical periods.`,
      {
        fromDate: isoDate,
        toDate: isoDate,
        section: z.string().min(1).max(32).optional().describe('Optional GL section filter'),
        includeZeroBalances: z.boolean().default(false),
        allowDerived: z
          .boolean()
          .default(true)
          .describe('Allow derived FNCBAL period aggregation when TRIALBAL is unavailable'),
        maxPages,
      },
      (params) => wrap(() => runTrialBalance(client, params, { runSdkJob, now: deps.now })),
    );
  }

  if (isAccountingToolEnabled(acctCfg, 'acct_vat_workpaper', 1)) {
    server.tool(
      'acct_vat_workpaper',
      `Exact integer-cent VAT workpaper across final AINVOICES, EINVOICES, CINVOICES, PINVOICES, and configured VAT GL accounts (ACCFNCITEMS2_SUBFORM). If ANY source fails or is truncated, returns status='incomplete' (isError=true) and sets reportableNetVat=null — never reports a net VAT figure on partial data.`,
      {
        fromDate: isoDate,
        toDate: isoDate,
        vatAccounts: z
          .object({
            sales: z.string().min(1).max(32).optional(),
            inputs: z.string().min(1).max(32).optional(),
            fixedAssets: z.string().min(1).max(32).optional(),
            clearing: z.string().min(1).max(32).optional(),
          })
          .optional()
          .describe('Optional override for PRIORITY_VAT_ACCOUNTS'),
        maxPages,
      },
      (params) => wrap(() => runVatWorkpaper(client, config, params, deps.now?.())),
    );
  }
}
