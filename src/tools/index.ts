import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { PriorityClient } from '../client/priority-client.js';
import type { Config } from '../config.js';
import { type ToolRegistryGovernance, toolRegistry } from '../lib/tool-registry.js';
import { registerAccountingTools } from './accounting/index.js';
import { registerActivityTools } from './activities.js';
import { registerArCollectionsTools } from './ar-collections.js';
import { registerCapabilityTools } from './capabilities.js';
import { registerCloseInvoiceTool } from './close-invoice.js';
import { registerCustomerLedgerTool } from './customer-ledger.js';
import { registerCustomerTools } from './customers.js';
import { registerDebtTools } from './debts.js';
import { registerDocumentTools } from './documents.js';
import { registerEntityResolutionTools } from './entity-resolution.js';
import { registerFinanceTools } from './finance.js';
import { registerGenericTools } from './generic.js';
import { registerImpfileCostingTools } from './impfile-costing.js';
import { registerImpfileFinalStepTools } from './impfile-final-steps.js';
import { registerImpfileStepTools } from './impfile-steps.js';
import { registerBondedTools } from './impfiles-bonded.js';
import { registerImpfileTools } from './impfiles.js';
import { registerInvoiceTools } from './invoices.js';
import { registerMetaTools } from './meta.js';
import { registerOrderTools } from './orders.js';
import { registerPrintDocumentTool } from './print-document.js';
import { registerProductTools } from './products.js';
import { registerPurchaseOrderTools } from './purchase-orders.js';
import { registerQueryPlanningTools } from './query-planning.js';
import { registerSalesReportTools } from './sales-report.js';
import { registerSupplierTools } from './suppliers.js';
import { registerWarehouseTools } from './warehouses.js';
import { registerReadWorkflowTools } from './workflows.js';

export function registerAllTools(
  server: McpServer,
  client: PriorityClient,
  config: Config,
  governance?: ToolRegistryGovernance,
) {
  const gated = toolRegistry(server, config, client.metrics, governance);

  registerCapabilityTools(gated, client, config, governance?.usage);
  registerQueryPlanningTools(gated, client);
  registerEntityResolutionTools(gated, client, config);
  registerReadWorkflowTools(gated, client, config);

  // Generic, form-agnostic building blocks (discovery + read + guarded write).
  registerGenericTools(gated, client, config);

  // Curated, domain-specific convenience tools.
  registerCustomerTools(gated, client, config);
  registerDebtTools(gated, client, config);
  registerArCollectionsTools(gated, client, config);
  registerInvoiceTools(gated, client, config);
  // The sanctioned finalize: CLOSEANINVOICE through the Web SDK (never a FINAL write).
  registerCloseInvoiceTool(gated, client, config);
  // Official print layout via the same Web SDK (display mode; does not finalize).
  registerPrintDocumentTool(gated, client, config);
  // כרטסת לקוח via the same Web SDK (read-only form read), rendered as a PDF statement.
  registerCustomerLedgerTool(gated, client, config);
  registerOrderTools(gated, client, config);
  registerProductTools(gated, client, config);
  registerSalesReportTools(gated, client, config);
  registerWarehouseTools(gated, client);
  registerSupplierTools(gated, client);
  registerPurchaseOrderTools(gated, client, config);
  registerFinanceTools(gated, client);
  registerActivityTools(gated, client, config);
  registerDocumentTools(gated, client, config);
  registerMetaTools(gated, client, config);

  // Import files (תיקי יבוא) — read + write + match/close tools, and the bonded-warehouse module.
  registerImpfileTools(gated, client, config);
  registerBondedTools(gated, client, config);
  // The end of the official process: landed cost per product and costing readiness (read-only).
  registerImpfileCostingTools(gated, client, config);
  // The reversible steps of the official process, one executing tool per step (drafts only).
  registerImpfileStepTools(gated, client, config);
  // The irreversible steps (final, close, costing): each needs the approval code of its own preview.
  registerImpfileFinalStepTools(gated, client, config);

  // Opt-in accounting connectivity layer (hidden completely when PRIORITY_ACCOUNTING_MODE=off).
  registerAccountingTools(gated, client, config);
}
