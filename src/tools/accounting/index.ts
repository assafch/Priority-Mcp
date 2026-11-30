import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { PriorityClient } from '../../client/priority-client.js';
import { WebSdkSupervisor } from '../../client/web-sdk-supervisor.js';
import { deriveWebSdkLoginConfig } from '../../client/web-sdk.js';
import type { Config } from '../../config.js';
import type { SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';
import { type AccountingCloserToolDeps, registerAccountingCloserTools } from './closers.js';
import { type AccountingDraftToolDeps, registerAccountingDraftTools } from './drafts.js';
import { type AccountingReadToolDeps, registerAccountingReadTools } from './reads.js';
import { type AccountingReconToolDeps, registerAccountingReconTools } from './recon.js';
import { registerAccountingResources } from './resources.js';
import { type AccountingVatToolDeps, registerAccountingVatTools } from './vat.js';

export type AccountingToolDeps = AccountingReadToolDeps &
  AccountingDraftToolDeps &
  AccountingCloserToolDeps &
  AccountingReconToolDeps &
  AccountingVatToolDeps;

/**
 * Opt-in Priority Accounting MCP tool registration gate.
 *
 * When `PRIORITY_ACCOUNTING_MODE` is unset or `'off'` (default), this function returns
 * immediately without registering any tool, resource, or prompt — preserving the exact 128-tool
 * baseline surface byte-for-byte.
 *
 * Shares ONE lazy `WebSdkSupervisor` across all accounting tools in this process so every
 * SDK read, draft edit, and irreversible procedure serializes strictly FIFO in a single isolated
 * child worker.
 */
export function registerAccountingTools(
  server: McpServer,
  client: PriorityClient,
  config: Config,
  deps: AccountingToolDeps = {},
): void {
  if (!config.accounting || config.accounting.mode === 'off') return;

  let lazySupervisor: WebSdkSupervisor | undefined;
  const sharedRunSdkJob: ((job: SdkWorkerJob) => Promise<SdkJobResult>) | undefined =
    deps.runSdkJob ??
    (config.priorityDemo
      ? undefined
      : (job: SdkWorkerJob) => {
          lazySupervisor ??= new WebSdkSupervisor(deriveWebSdkLoginConfig(config));
          return lazySupervisor.runJob(job);
        });

  const sharedDeps: AccountingToolDeps = {
    ...deps,
    runSdkJob: sharedRunSdkJob,
  };

  registerAccountingReadTools(server, client, config, sharedDeps);
  registerAccountingResources(server, config);
  if (config.accounting.mode === 'write') {
    registerAccountingDraftTools(server, client, config, sharedDeps);
    registerAccountingCloserTools(server, client, config, sharedDeps);
    registerAccountingReconTools(server, client, config, sharedDeps);
    registerAccountingVatTools(server, client, config, sharedDeps);
  }
}
