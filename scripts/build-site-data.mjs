#!/usr/bin/env node
/**
 * Generate `site/showcase-data.json` & `site/showcase-data.js` by running the real MCP server in
 * `--demo` sandbox mode over an in-memory transport:
 *  - Exports the exact catalog of all registered MCP tools:
 *      * 128 core Priority ERP tools (default `--demo` surface)
 *      * 26 opt-in Automated Bookkeeping tools (`PRIORITY_ACCOUNTING_MODE=write` in `--demo`)
 *      * 5 `priority://accounting/*` SOP resources
 *  - Captures authentic request/response payloads for every showcase scenario on the GitHub Pages
 *    site directly from the live demo engine (plus strict placeholder-grammar accounting snapshots).
 *
 * Run after building: `npm run build && node scripts/build-site-data.mjs`
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { loadConfig } = await import(join(root, 'dist', 'config.js'));
const { createLogger } = await import(join(root, 'dist', 'logger.js'));
const { createServer } = await import(join(root, 'dist', 'server.js'));
const { TOOL_DEFINITIONS, ACCOUNTING_TOOL_DEFINITIONS } = await import(
  join(root, 'dist', 'lib', 'capability-definitions.js')
);
const { packageVersion } = await import(join(root, 'dist', 'lib', 'connection-info.js'));

const TIER3_ACCOUNTING_TOOLS = new Set([
  'acct_je_post',
  'acct_je_reverse',
  'acct_bank_recon_approve',
  'acct_account_recon_approve',
  'acct_ap_payment_close',
  'acct_ar_receipt_close',
  'acct_vat_export',
]);

// 1. Default `--demo` server (128 core ERP tools, accounting=off) for authentic baseline snapshots.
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

// 2. Opt-in accounting `--demo` server (`PRIORITY_ACCOUNTING_MODE=write`) to export exact schemas
//    for all 26 `acct_*` tools and 5 `priority://accounting/*` SOP resources with zero live calls.
const tempAcctRoot = mkdtempSync(join(tmpdir(), 'priority-site-acct-'));
const tempStateDir = join(tempAcctRoot, 'state');
const tempExportDir = join(tempAcctRoot, 'exports');
mkdirSync(tempStateDir, { recursive: true, mode: 0o700 });
mkdirSync(tempExportDir, { recursive: true, mode: 0o700 });

const acctConfig = loadConfig(
  {
    LOG_LEVEL: 'error',
    RATE_LIMIT_PER_MINUTE: '1000',
    PRIORITY_ACCOUNTING_MODE: 'write',
    PRIORITY_ACCOUNTING_STATE_DIR: tempStateDir,
    PRIORITY_ACCOUNTING_EXPORT_DIR: tempExportDir,
    PRIORITY_APPROVAL_DELIVERY: 'inline',
  },
  ['node', 'index.js', '--demo'],
);
const acctServer = createServer(acctConfig, createLogger(acctConfig));
const acctClient = new Client({ name: 'site-data-acct-builder', version: '1.0.0' });
const [acctClientTransport, acctServerTransport] = InMemoryTransport.createLinkedPair();
await Promise.all([
  acctServer.connect(acctServerTransport),
  acctClient.connect(acctClientTransport),
]);

function parseJson(res) {
  const first = res.content?.[0];
  return first?.type === 'text' ? JSON.parse(first.text) : res;
}

async function runCall(name, args, targetClient = client) {
  const res = await targetClient.callTool({ name, arguments: args });
  return { tool: name, args, response: parseJson(res) };
}

try {
  const { tools: baselineListed } = await client.listTools();
  const { tools: acctListed } = await acctClient.listTools();
  const { resources: acctResourcesListed } = await acctClient.listResources();

  const defByName = new Map(
    [...TOOL_DEFINITIONS, ...ACCOUNTING_TOOL_DEFINITIONS].map((d) => [d.name, d]),
  );

  // Merge baseline 128 tools + 26 opt-in accounting tools (deduped by exact name)
  const mergedByName = new Map();
  for (const t of baselineListed) mergedByName.set(t.name, t);
  for (const t of acctListed) {
    if (!mergedByName.has(t.name)) mergedByName.set(t.name, t);
  }

  const tools = [...mergedByName.values()]
    .map((t) => {
      const def = defByName.get(t.name);
      const firstLine = (t.description ?? '').split('\n')[0].trim();
      const props = t.inputSchema?.properties ? Object.keys(t.inputSchema.properties) : [];
      const required = Array.isArray(t.inputSchema?.required) ? t.inputSchema.required : [];
      const isAcct = t.name.startsWith('acct_');
      const tier = isAcct
        ? def?.mode === 'read'
          ? 'T1'
          : TIER3_ACCOUNTING_TOOLS.has(t.name)
            ? 'T3'
            : 'T2'
        : undefined;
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
        ...(isAcct ? { optIn: 'accounting', tier } : {}),
      };
    })
    .sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name));

  const accountingResources = acctResourcesListed
    .filter((r) => r.uri.startsWith('priority://accounting/'))
    .map((r) => ({ uri: r.uri, name: r.name, description: r.description ?? '' }))
    .sort((a, b) => a.uri.localeCompare(b.uri));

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

  // Synthetic placeholder-only showcase payloads for the Automated Bookkeeping workbench scenarios
  // (strictly synthetic placeholders: CASH01, 1010, 2210, 2220, 6400, 7990, T10001, GI260001).
  const acctBankSnapshot = {
    tool: 'acct_bank_snapshot',
    args: {
      cashName: 'CASH01',
      year: 2026,
      sections: ['pages', 'unreconciledBank', 'openBooks', 'reconciledSummary'],
    },
    response: {
      status: 'done',
      step: 'acct_bank_snapshot',
      verified: true,
      cashName: 'CASH01',
      glAccount: '1010',
      totals: {
        latestCloseBal: '142850.40',
        unreconciledBankNet: '-1200.00',
        openBooksNet: '1200.00',
        reconciledBankCount: 48,
      },
      counts: {
        pages: 4,
        chainBreaks: 0,
        equationMismatches: 0,
        unreconciledBankLines: 1,
        openBookLines: 1,
      },
      completeness: {
        complete: true,
        displayTruncated: false,
        source: 'BANKPAGES+BANKLINESA+ARFNCITEMS3',
      },
      nextAction: 'none',
      pages: [
        {
          bpNumA: '260430',
          openBal: '118400.00',
          closeBal: '142850.40',
          equationOk: true,
          chainOk: true,
        },
      ],
      unreconciledBank: [
        {
          bpNumA: '260430',
          kline: 14,
          curDate: '2026-04-28',
          debit: '1200.00',
          credit: '0.00',
          ereconNum: 0,
          details: 'Cloud hosting invoice',
        },
      ],
      openBooks: [
        {
          fncnum: 'GI260041',
          balDate: '2026-04-28',
          debit: '0.00',
          credit: '1200.00',
          fncRef: 'BL7Q4M2K9P8X3V1A',
        },
      ],
    },
  };

  const acctBankReconApprovePreview = {
    tool: 'acct_bank_recon_approve',
    args: {
      cashName: 'CASH01',
      expectedWorkspaceFingerprint:
        'a4f9c2e1b8034d1765f0e2c9a1b3d5f78901c2d4e6f8a0b2c4d6e8f0a1b3c5d7',
      expectedStagedGroupNums: [10],
      expectedBankLines: [{ bankPage: '260430', kline: 14 }],
      expectedJournalFncnums: ['GI260041'],
      dryRun: true,
    },
    response: {
      status: 'preview',
      step: 'acct_bank_recon_approve',
      verified: false,
      nextAction: 'needs-approval',
      programName: 'CLOSEBANKRECON',
      cashName: 'CASH01',
      stagedGroups: [10],
      totals: {
        booksSum: '1200.00',
        bankSum: '-1200.00',
        stagedGroupCount: 1,
        unbalancedStagedGroups: 0,
      },
      approval: {
        delivery: 'outofband',
        fingerprint: 'a4f9c2e1b8034d1765f0e2c9a1b3d5f78901c2d4e6f8a0b2c4d6e8f0a1b3c5d7',
        hint: 'Approval code withheld from chat output; owner verifies on private out-of-band channel.',
      },
    },
  };

  const acctVatWorkpaper = {
    tool: 'acct_vat_workpaper',
    args: { fromDate: '2026-04-01', toDate: '2026-04-30' },
    response: {
      status: 'done',
      step: 'acct_vat_workpaper',
      verified: true,
      period: { fromDate: '2026-04-01', toDate: '2026-04-30' },
      totals: {
        outputTaxableBase: '185000.00',
        outputExemptBase: '12400.00',
        outputVatFromInvoices: '33300.00',
        inputTaxableBase: '74200.00',
        inputZeroVatBase: '6150.00',
        inputVatFromInvoices: '13356.00',
        reportableNetVat: '19944.00',
        glOutputVatDiff: '0.00',
        glInputVatDiff: '0.00',
      },
      counts: { salesDocuments: 34, purchaseDocuments: 29, sourcesComplete: 4, sourcesTotal: 4 },
      completeness: {
        complete: true,
        source: 'AINVOICES + EINVOICES + CINVOICES + PINVOICES + VAT GL',
      },
      nextAction: 'none',
    },
  };

  const acctClosingChecklist = {
    tool: 'acct_period_status',
    args: { checklist: true, fromDate: '2026-04-01', toDate: '2026-04-30' },
    response: {
      status: 'done',
      step: 'acct_period_status',
      verified: true,
      counts: { openDrafts: 0, unreconciledBankLines: 0, blockers: 0, incompleteChecks: 0 },
      closingChecklist: {
        complete: true,
        readyToClose: true,
        items: [
          {
            check: 'open_journal_drafts',
            status: 'passed',
            detail: '0 unposted temporary journal drafts remain.',
          },
          {
            check: 'unreconciled_bank_lines',
            status: 'passed',
            detail: 'All bank/card lines have ERECONNUM > 0.',
          },
          {
            check: 'trial_balance',
            status: 'passed',
            detail: 'Trial balance balances exactly (diff=0.00).',
          },
          {
            check: 'vat_workpaper',
            status: 'passed',
            detail: 'VAT workpaper complete with 0.00 GL variance (net=19944.00).',
          },
        ],
      },
      nextAction: 'none',
    },
  };

  const acctJeRound = {
    tool: 'acct_je_round',
    args: { fncnum: 'T10001', expectedFncRef: 'FX20260428', dryRun: false },
    response: {
      status: 'done',
      step: 'acct_je_round',
      verified: true,
      fncnum: 'T10001',
      roundingAccount: '7990',
      plugSide: 'credit',
      plugAmount: '0.03',
      totalDebitLocal: '3700.03',
      totalCreditLocal: '3700.03',
      totalDebitFx: '1000.00',
      totalCreditFx: '1000.00',
      nextAction: 'none',
    },
  };

  const acctJePostPreview = {
    tool: 'acct_je_post',
    args: {
      items: [{ fncnum: 'T10001', expectedFncRef: 'FX20260428', expectedTotal: '3700.03' }],
      dryRun: true,
    },
    response: {
      status: 'preview',
      step: 'acct_je_post',
      verified: false,
      nextAction: 'needs-approval',
      programName: 'CLOSEFNC',
      dialogContract:
        'Single editable field FNCTRANS.FNCNUM (op:0, exact ^T\\d+$ replaces wildcard *)',
      totals: { batchTotal: '3700.03', itemCount: 1 },
      periodProof: { source: 'ACCDATES', allOpen: true },
      approval: {
        delivery: 'outofband',
        fingerprint: '8f12e9b47c30a6d19e5f23a8b7c4d0e2f1a3b5c7d9e1f3a5b7c9d1e3f5a7b9c1',
        hint: 'Owner confirms exact SHA-256 fingerprint via out-of-band / elicit channel.',
      },
    },
  };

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
    acctBankSnapshot,
    acctBankReconApprovePreview,
    acctVatWorkpaper,
    acctClosingChecklist,
    acctJeRound,
    acctJePostPreview,
  };

  const accountingToolsList = tools.filter((t) => t.optIn === 'accounting');
  const out = {
    version: packageVersion,
    generatedAt: new Date().toISOString().slice(0, 10),
    stats: {
      totalTools: tools.length,
      coreTools: baselineListed.length,
      accountingTools: accountingToolsList.length,
      accountingReadTools: accountingToolsList.filter((t) => t.tier === 'T1').length,
      accountingDraftTools: accountingToolsList.filter((t) => t.tier === 'T2').length,
      accountingCloserTools: accountingToolsList.filter((t) => t.tier === 'T3').length,
      accountingResources: accountingResources.length,
      implementedTools: tools.filter((t) => t.implementation === 'implemented').length,
      readTools: tools.filter((t) => t.mode === 'read').length,
      writeTools: tools.filter((t) => t.mode === 'write').length,
      guideTools: tools.filter((t) => t.mode === 'guide').length,
      domains: [...new Set(tools.map((t) => t.domain))].length,
      importSteps: 12,
    },
    tools,
    accountingResources,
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
    `[site] Wrote site/showcase-data.json & site/showcase-data.js (${tools.length} tools: ${baselineListed.length} core + ${accountingToolsList.length} accounting, ${accountingResources.length} SOP resources, ${Object.keys(snapshots).length} snapshots).`,
  );
} finally {
  await Promise.allSettled([
    client.close(),
    server.close(),
    acctClient.close(),
    acctServer.close(),
  ]);
  rmSync(tempAcctRoot, { recursive: true, force: true });
}
