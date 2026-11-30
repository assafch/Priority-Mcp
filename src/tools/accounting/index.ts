import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';

/**
 * Opt-in Priority Accounting MCP tool registration gate.
 *
 * When `PRIORITY_ACCOUNTING_MODE` is unset or `'off'` (default), this function returns
 * immediately without registering any tool, resource, or prompt — preserving the exact 128-tool
 * baseline surface byte-for-byte.
 *
 * Phase 1 will register the 9 Tier-1 read tools behind this gate; Phases 2-5 add Tier-2/3 tools.
 */
export function registerAccountingTools(
  _server: McpServer,
  _client: PriorityClient,
  config: Config,
): void {
  if (!config.accounting || config.accounting.mode === 'off') return;
  // Phase 0 installs the safety kernel and config gate only; Phase 1 registers the first tools.
}
