import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { PriorityClient } from './client/priority-client.js';
import type { Config } from './config.js';
import { ActorUsageTracker } from './lib/actor-quota.js';
import { packageVersion } from './lib/connection-info.js';
import type { ToolRegistryGovernance } from './lib/tool-registry.js';
import type { Logger } from './logger.js';
import { registerAllPrompts } from './prompts/index.js';
import { registerAllResources } from './resources/index.js';
import { registerAllTools } from './tools/index.js';

export function createServer(
  config: Config,
  logger: Logger,
  sharedClient?: PriorityClient,
  governance?: ToolRegistryGovernance,
): McpServer {
  const server = new McpServer({
    name: 'priority-mcp-server',
    version: packageVersion,
  });

  const client = sharedClient ?? new PriorityClient(config, logger);
  const usage = governance?.usage ?? new ActorUsageTracker();
  if (!sharedClient) {
    // The stdio/server owner owns its client; HTTP session servers borrow their listener's.
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      client.close();
    };
    const close = server.close.bind(server);
    server.close = async () => {
      try {
        await close();
      } finally {
        release();
      }
    };
    const onclose = server.server.onclose;
    server.server.onclose = () => {
      try {
        onclose?.();
      } finally {
        release();
      }
    };
  }

  registerAllTools(server, client, config, { ...governance, usage });
  registerAllResources(server, client, config);
  registerAllPrompts(server);

  logger.info(
    config.priorityDemo
      ? 'MCP server initialized with in-memory Priority Demo Sandbox (democo)'
      : 'MCP server initialized with Priority ERP backend',
  );

  return server;
}
