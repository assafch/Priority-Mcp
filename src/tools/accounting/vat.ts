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
import { runVatExport } from '../../services/accounting/vat-export.js';

export interface AccountingVatToolDeps {
  stateDir?: string;
  exportDir?: string;
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
  now?: () => number;
  notifyOutOfBand?: ApprovalDeliveryDeps['notifyOutOfBand'];
  elicitApproval?: ApprovalDeliveryDeps['elicitApproval'];
}

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected ISO YYYY-MM-DD date')
  .describe('ISO date YYYY-MM-DD');

const dryRun = z
  .boolean()
  .default(true)
  .describe(
    'true = preflight VAT workpaper + approval preview only (default); false = run NVATINTERFACE once',
  );

const approvalCode = z
  .string()
  .min(1)
  .max(512)
  .optional()
  .describe('Single-use Tier 3 approval code/token bound to the preview fingerprint');

/**
 * Register Phase-5 Tier-3 official VAT export tool (`acct_vat_export`) behind
 * `PRIORITY_ACCOUNTING_MODE=write`.
 */
export function registerAccountingVatTools(
  server: McpServer,
  client: PriorityClient,
  config: Config,
  deps: AccountingVatToolDeps = {},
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
      const outcome = await fn();
      return serializeAccountingOutcome(outcome, {
        isTier3Approval: outcome.status === 'preview' && Boolean(outcome.approval),
      });
    } catch (err) {
      throw toMcpError(err);
    }
  };

  if (isAccountingToolEnabled(acctCfg, 'acct_vat_export', 3)) {
    server.tool(
      'acct_vat_export',
      'IRREVERSIBLE Tier 3: Export PCN874 + HTML VAT report via NVATINTERFACE inside the isolated Web SDK worker using active netfiles session cookies. Saves files privately to PRIORITY_ACCOUNTING_EXPORT_DIR (outside Git), returns relative path/size/SHA-256, and cross-checks exact integer-cent totals against acct_vat_workpaper (any 0.01 gap returns incomplete). Never submits to the Tax Authority. dryRun=true by default.',
      {
        fromDate: isoDate,
        toDate: isoDate,
        dryRun,
        approvalCode,
      },
      (params) =>
        wrap(() =>
          runVatExport(client, config, params, {
            stateDir: resolveStateDir(),
            exportDir: deps.exportDir,
            companyScope,
            runSdkJob: deps.runSdkJob,
            now: deps.now,
            notifyOutOfBand: deps.notifyOutOfBand,
            elicitApproval: deps.elicitApproval,
          }),
        ),
    );
  }
}
