import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { type AccountingDraftToolDeps, registerAccountingDraftTools } from './drafts.js';
import { type AccountingReadToolDeps, registerAccountingReadTools } from './reads.js';

export type AccountingToolDeps = AccountingReadToolDeps & AccountingDraftToolDeps;

/**
 * Opt-in Priority Accounting MCP tool registration gate.
 *
 * When `PRIORITY_ACCOUNTING_MODE` is unset or `'off'` (default), this function returns
 * immediately without registering any tool, resource, or prompt — preserving the exact 128-tool
 * baseline surface byte-for-byte.
 *
 * Phase 1 registers the 9 Tier-1 read tools (`read` or `write` mode).
 * Phase 2 registers the 6 Tier-2 reversible draft tools (`write` mode only).
 */
export function registerAccountingTools(
  server: McpServer,
  client: PriorityClient,
  config: Config,
  deps: AccountingToolDeps = {},
): void {
  if (!config.accounting || config.accounting.mode === 'off') return;
  registerAccountingReadTools(server, client, config, deps);
  if (config.accounting.mode === 'write') {
    registerAccountingDraftTools(server, client, config, deps);
  }
}
