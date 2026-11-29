#!/usr/bin/env node
/**
 * Generate `site/showcase-data.json` by running the real MCP server in `--demo` sandbox mode
 * over an in-memory transport:
 *  - Exports the exact catalog of all registered MCP tools (names, domains, modes, forms,
 *    summaries, parameter schemas).
 *  - Captures 100% authentic request/response payloads for every showcase scenario on the
 *    GitHub Pages site directly from the live demo engine.
 *
 * Run after building: `npm run build && node scripts/build-site-data.mjs`
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { loadConfig } = await import(join(root, 'dist', 'config.js'));
const { createLogger } = await import(join(root, 'dist', 'logger.js'));
const { createServer } = await import(join(root, 'dist', 'server.js'));
const { TOOL_DEFINITIONS } = await import(join(root, 'dist', 'lib', 'capability-definitions.js'));
const { packageVersion } = await import(join(root, 'dist', 'lib', 'connection-info.js'));

// Anchor demo snapshot dates to a clean, deterministic reference date so repeated runs produce
// stable diffs while keeping realistic aging buckets and dates.
const config = loadConfig({ LOG_LEVEL: 'error', RATE_LIMIT_PER_MINUTE: '1000' }, [
  'node',
  'index.js',
  '--demo',
]);
const logger = createLogger(config);
const server = createServer(config, logger);
const client = new Client({ name: 'site-data-builder', version: '1.0.0' });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

function parseJson(res) {
  const first = res.content?.[0];
  return first?.type === 'text' ? JSON.parse(first.text) : res;
}

async function runCall(name, args) {
  const res = await client.callTool({ name, arguments: args });
  return { tool: name, args, response: parseJson(res) };
}

try {
  const { tools: listedTools } = await client.listTools();
  const defByName = new Map(TOOL_DEFINITIONS.map((d) => [d.name, d]));

  const tools = listedTools
    .map((t) => {
      const def = defByName.get(t.name);
      const firstLine = (t.description ?? '').split('\n')[0].trim();
      const props = t.inputSchema?.properties ? Object.keys(t.inputSchema.properties) : [];
      const required = Array.isArray(t.inputSchema?.required) ? t.inputSchema.required : [];
      return {
        name: t.name,
        summary: firstLine,
        description: (t.description ?? '').trim(),
        domain: def?.domain ?? 'other',
        mode: def?.mode ?? 'read',
        implementation: def?.implementation ?? 'implemented',
        forms: def?.requiredForms ?? [],
        params: props,
        required,
      };
    })
    .sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name));

  // Capture authentic outputs for every interactive chatbot capability directly from --demo
  const whoami = await runCall('priority_get_current_user', {});
  const customersList = await runCall('priority_list_customers', { top: 20 });
  const ordersList = await runCall('priority_list_orders', { top: 20 });
  const productsList = await runCall('priority_list_products', { top: 20 });
  const stockPump100 = await runCall('priority_get_stock_levels', { productId: 'PUMP-100' });
  const stockPump250 = await runCall('priority_get_stock_levels', { productId: 'PUMP-250' });
  const stockValve24 = await runCall('priority_get_stock_levels', { productId: 'VALVE-24' });
  const today = new Date();
  const fromDate = new Date(today.getTime() - 60 * 86_400_000).toISOString().slice(0, 10);
  const toDate = today.toISOString().slice(0, 10);
  const salesReport = await runCall('priority_product_sales_by_period', {
    products: ['PUMP-100', 'PUMP-250'],
    fromDate,
    toDate,
    bucket: 'month',
  });
  const overdueList = await runCall('priority_ar_open_items', { overdueOnly: true, limit: 10 });
  const arC1001 = await runCall('priority_ar_open_items', { custname: 'C1001' });
  const arC1004 = await runCall('priority_ar_open_items', { custname: 'C1004' });
  const deltaReceipts = await runCall('priority_customer_receipts_cheques', {
    custname: 'C1004',
    sinceDays: 90,
  });
  const acmeReceipts = await runCall('priority_customer_receipts_cheques', {
    custname: 'C1001',
    sinceDays: 90,
  });
  const chainBranches = await runCall('priority_ar_open_items', {
    custname: 'C1002',
    includeBranches: true,
    includeOpenReturnsAndOrders: false,
  });
  const creditNetted = await runCall('priority_ar_open_items', {
    custname: 'C1005',
    includeOpenReturnsAndOrders: false,
  });
  const impGet = await runCall('impfile_get', { impfnum: 'IM99000101' });
  const impPreflight = await runCall('impfile_preflight', { impfnum: 'IM99000101' });
  const impCostReport = await runCall('impfile_cost_report', { impfnum: 'IM99000102' });
  const costingReadiness = await runCall('impfile_costing_readiness', {});
  const orderPreview = await runCall('priority_create_order', {
    customerId: 'C1001',
    items: [{ productId: 'PUMP-100', quantity: 5 }],
    remarks: 'Sandbox demo order',
  });
  const orderExecuted = await runCall('priority_create_order', {
    customerId: 'C1001',
    items: [{ productId: 'PUMP-100', quantity: 5 }],
    remarks: 'Sandbox demo order',
    dryRun: false,
  });
  const createdOrdName = orderExecuted.response?.order?.ORDNAME ?? 'SO2600201';
  const orderReadback = await runCall('priority_get_order', { orderNumber: createdOrdName });

  const snapshots = {
    whoami,
    customersList,
    ordersList,
    productsList,
    stockPump100,
    stockPump250,
    stockValve24,
    salesReport,
    overdueList,
    arC1001,
    arC1004,
    deltaReceipts,
    acmeReceipts,
    chainBranches,
    creditNetted,
    impGet,
    impPreflight,
    impCostReport,
    costingReadiness,
    orderPreview,
    orderExecuted,
    orderReadback,
  };

  const out = {
    version: packageVersion,
    generatedAt: new Date().toISOString().slice(0, 10),
    stats: {
      totalTools: tools.length,
      implementedTools: tools.filter((t) => t.implementation === 'implemented').length,
      readTools: tools.filter((t) => t.mode === 'read').length,
      writeTools: tools.filter((t) => t.mode === 'write').length,
      guideTools: tools.filter((t) => t.mode === 'guide').length,
      domains: [...new Set(tools.map((t) => t.domain))].length,
      importSteps: 12,
    },
    tools,
    snapshots,
  };

  const outDir = join(root, 'site');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'showcase-data.json'), `${JSON.stringify(out, null, 2)}\n`, 'utf8');
  // Also emit a tiny JS wrapper so `site/index.html` works seamlessly BOTH over HTTP/GitHub Pages
  // AND when opened directly from disk (`file://`) without CORS fetch failures.
  writeFileSync(
    join(outDir, 'showcase-data.js'),
    `window.__PRIORITY_MCP_SHOWCASE__ = ${JSON.stringify(out)};\n`,
    'utf8',
  );
  console.error(
    `[site] Wrote site/showcase-data.json & site/showcase-data.js (${tools.length} tools, ${Object.keys(snapshots).length} live demo snapshots).`,
  );
} finally {
  await client.close();
  await server.close();
}
