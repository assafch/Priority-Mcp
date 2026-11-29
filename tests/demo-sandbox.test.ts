import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSdkSession, deriveWebSdkLoginConfig } from '../src/client/web-sdk.js';
import { isDemoRequested, loadConfig } from '../src/config.js';
import { DEMO_BONDED_WAREHOUSE, DEMO_COMPANY, DEMO_SERVICE_ROOT } from '../src/demo/demo-data.js';
import { createLogger } from '../src/logger.js';
import { createServer } from '../src/server.js';

function parseToolJson(result: Awaited<ReturnType<Client['callTool']>>) {
  const content = result.content as Array<{ type: string; text: string }>;
  return JSON.parse(content[0].text);
}

async function openDemoClient(envOverrides: NodeJS.ProcessEnv = {}) {
  const config = loadConfig(
    { LOG_LEVEL: 'error', RATE_LIMIT_PER_MINUTE: '1000', ...envOverrides },
    ['node', 'index.js', '--demo'],
  );
  const logger = createLogger(config);
  const server = createServer(config, logger);
  const client = new Client({ name: 'demo-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    config,
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Demo sandbox configuration & isolation', () => {
  it('activates via --demo argv or truthy PRIORITY_DEMO and ignores live ERP env vars', () => {
    expect(isDemoRequested({}, ['node', 'index.js', '--demo'])).toBe(true);
    expect(isDemoRequested({ PRIORITY_DEMO: '1' }, ['node', 'index.js'])).toBe(true);
    expect(isDemoRequested({ PRIORITY_DEMO: 'true' }, ['node', 'index.js'])).toBe(true);
    expect(isDemoRequested({}, ['node', 'index.js'])).toBe(false);

    const cfg = loadConfig(
      {
        PRIORITY_BASE_URL: 'https://live-erp.example.com/odata/Priority/tabula.ini',
        PRIORITY_COMPANY: 'prodco',
        PRIORITY_PAT: 'live-secret-token',
        PRIORITY_USERNAME: 'admin',
        PRIORITY_PASSWORD: 'secret',
      },
      ['node', 'index.js', '--demo'],
    );
    expect(cfg.priorityDemo).toBe(true);
    expect(cfg.priorityServiceRoot).toBe(DEMO_SERVICE_ROOT);
    expect(cfg.priorityCompany).toBe(DEMO_COMPANY);
    expect(cfg.priorityBaseUrl).toBeUndefined();
    expect(cfg.priorityUsername).toBeUndefined();
    expect(cfg.priorityPassword).toBeUndefined();
    expect(cfg.priorityPat).toBe('demo-sandbox-token');
    expect(cfg.priorityBondedWarehouse).toBe(DEMO_BONDED_WAREHOUSE);
    // Demo mode permits in-memory sandbox writes by default (still dryRun=true per tool)
    expect(cfg.priorityReadOnly).toBe(false);

    // Explicit PRIORITY_READ_ONLY=true is still respected in demo mode
    const locked = loadConfig({ PRIORITY_READ_ONLY: 'true' }, ['node', 'index.js', '--demo']);
    expect(locked.priorityDemo).toBe(true);
    expect(locked.priorityReadOnly).toBe(true);
  });

  it('refuses Web SDK login in demo mode and ignores PRIORITY_WEB_URL', async () => {
    const cfg = loadConfig({}, ['node', 'index.js', '--demo']);
    const loginCfg = deriveWebSdkLoginConfig(cfg, {
      PRIORITY_WEB_URL: 'https://live-erp.example.com/wcf/service.svc',
    });
    expect(loginCfg.url).toBe('https://demo.priority-mcp.local/wcf/service.svc');

    const fakeSdk = {
      login: vi.fn(async () => {}),
      formStart: vi.fn(),
    };
    const session = new WebSdkSession(fakeSdk, loginCfg);
    await expect(session.ensureLogin()).rejects.toThrow(/--demo sandbox mode/);
    expect(fakeSdk.login).not.toHaveBeenCalled();
  });
});

describe('Demo sandbox end-to-end MCP tools (zero outbound network)', () => {
  it('runs identity, discovery, AR collections, receipts, sales, stock, import files, and stateful writes with global fetch blocked', async () => {
    const blockedFetch = vi.fn(async (url: unknown) => {
      throw new Error(`Demo mode must never call real fetch: ${String(url)}`);
    });
    vi.stubGlobal('fetch', blockedFetch);

    const { client, close } = await openDemoClient();
    try {
      // 1. Identity & metadata discovery
      const whoami = parseToolJson(
        await client.callTool({ name: 'priority_get_current_user', arguments: {} }),
      );
      expect(whoami.priorityUser.company).toBe(DEMO_COMPANY);
      expect(whoami.priorityUser.userName).toBe('demo-user');
      expect(whoami.serverConfig.demoMode).toBe(true);

      const forms = parseToolJson(
        await client.callTool({ name: 'priority_list_forms', arguments: { contains: 'OBLIGO' } }),
      );
      expect(forms.forms.map((f: { name: string }) => f.name)).toContain('OBLIGO');

      const obligoSchema = parseToolJson(
        await client.callTool({
          name: 'priority_get_entity_schema',
          arguments: { entity: 'OBLIGO' },
        }),
      );
      expect(obligoSchema.key).toEqual(['CUST']);
      expect(obligoSchema.subforms).toContain('OBLIGO_FNCITEMS_SUBFORM');

      // 2. AR open items — list mode, branch separation, credit-netted overdue, single mode
      const overdueList = parseToolJson(
        await client.callTool({
          name: 'priority_ar_open_items',
          arguments: { overdueOnly: true, limit: 20 },
        }),
      );
      expect(overdueList.mode).toBe('list');
      expect(overdueList.customers.length).toBeGreaterThanOrEqual(4);
      expect(overdueList.customers[0].custname).toBe('C1004');
      expect(overdueList.summary.unreconciledCount).toBe(0);

      const chain = parseToolJson(
        await client.callTool({
          name: 'priority_ar_open_items',
          arguments: { custname: 'C1002', includeBranches: true },
        }),
      );
      expect(chain.found).toBe(true);
      expect(chain.customer.accDebit).toBe(9200);
      expect(chain.branchesCount).toBe(2);
      expect(chain.branches.map((b: { custname: string }) => b.custname)).toEqual([
        'C1002-N',
        'C1002-S',
      ]);

      const creditNetted = parseToolJson(
        await client.callTool({
          name: 'priority_ar_open_items',
          arguments: { custname: 'C1005', includeOpenReturnsAndOrders: false },
        }),
      );
      expect(creditNetted.customer.overdueGross).toBe(4500);
      expect(creditNetted.customer.netOverdue).toBe(2100);
      expect(creditNetted.customer.reconcilesToAccDebit).toBe(true);

      const acme = parseToolJson(
        await client.callTool({
          name: 'priority_ar_open_items',
          arguments: { custname: 'C1001' },
        }),
      );
      expect(acme.customer.reconcilesToAccDebit).toBe(true);
      expect(acme.customer.openReturnsAndOrders.openReturnsCount).toBe(1);
      expect(acme.customer.openReturnsAndOrders.openOrdersCount).toBe(1);

      // 3. Receipts, post-dated cheques, draft receipt & bounced/storno cheque
      const acmeReceipts = parseToolJson(
        await client.callTool({
          name: 'priority_customer_receipts_cheques',
          arguments: { custname: 'C1001', sinceDays: 90 },
        }),
      );
      expect(acmeReceipts.postDatedCheques).toHaveLength(2);
      expect(acmeReceipts.postDatedChequesTotal).toBe(6200);
      expect(acmeReceipts.paymentBehavior.sampleCount).toBe(2);

      const deltaReceipts = parseToolJson(
        await client.callTool({
          name: 'priority_customer_receipts_cheques',
          arguments: { custname: 'C1004', sinceDays: 90 },
        }),
      );
      expect(deltaReceipts.hasDraftReceipts).toBe(true);
      expect(deltaReceipts.bouncedOrStornoCheques).toHaveLength(1);
      expect(deltaReceipts.bouncedOrStornoChequesTotal).toBe(5500);

      // 4. Products & warehouse stock
      const stock = parseToolJson(
        await client.callTool({
          name: 'priority_get_stock_levels',
          arguments: { productId: 'PUMP-100' },
        }),
      );
      expect(stock.totalOnHand).toBe(124);
      expect(stock.byWarehouse).toHaveLength(2);

      // 5. Sales report by period
      const today = new Date();
      const fromDate = new Date(today.getTime() - 60 * 86_400_000).toISOString().slice(0, 10);
      const toDate = today.toISOString().slice(0, 10);
      const sales = parseToolJson(
        await client.callTool({
          name: 'priority_product_sales_by_period',
          arguments: { products: ['PUMP-100'], fromDate, toDate, bucket: 'month' },
        }),
      );
      expect(sales.grandTotal).toBeGreaterThan(0);
      expect(sales.meta.complete).toBe(true);

      // 6. Import files end-to-end (active file preflight + completed landed-cost report)
      const impGet = parseToolJson(
        await client.callTool({ name: 'impfile_get', arguments: { impfnum: 'IM99000101' } }),
      );
      expect(impGet.header.IMPFNUM).toBe('IM99000101');
      expect(impGet.derived.invoiceCount).toBe(2);
      expect(impGet.derived.goodsLineCount).toBe(2);

      const preflight = parseToolJson(
        await client.callTool({ name: 'impfile_preflight', arguments: { impfnum: 'IM99000101' } }),
      );
      expect(preflight.impfnum).toBe('IM99000101');

      const landedCost = parseToolJson(
        await client.callTool({
          name: 'impfile_cost_report',
          arguments: { impfnum: 'IM99000102' },
        }),
      );
      expect(landedCost.byPart).toHaveLength(2);
      expect(landedCost.totals.totalILS).toBe(77500);

      const readiness = parseToolJson(
        await client.callTool({ name: 'impfile_costing_readiness', arguments: {} }),
      );
      expect(readiness).toBeDefined();

      // 7. Stateful write flow: dryRun preview first → execute → verified read-back
      const preview = parseToolJson(
        await client.callTool({
          name: 'priority_create_order',
          arguments: {
            customerId: 'C1001',
            items: [{ productId: 'PUMP-100', quantity: 5 }],
          },
        }),
      );
      expect(preview.dryRun).toBe(true);

      const created = parseToolJson(
        await client.callTool({
          name: 'priority_create_order',
          arguments: {
            customerId: 'C1001',
            items: [{ productId: 'PUMP-100', quantity: 5 }],
            dryRun: false,
          },
        }),
      );
      expect(created.created).toBe(true);
      const ordName = created.order?.ORDNAME;
      expect(typeof ordName).toBe('string');

      const fetched = parseToolJson(
        await client.callTool({
          name: 'priority_get_order',
          arguments: { orderNumber: ordName },
        }),
      );
      expect(fetched.ORDNAME).toBe(ordName);
      expect(fetched.CUSTNAME).toBe('C1001');
      expect(fetched.ORDERITEMS_SUBFORM).toHaveLength(1);

      // Guarantee zero calls ever touched global fetch
      expect(blockedFetch).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it('starts cleanly over real stdio in --demo mode with zero env vars', async () => {
    const distEntry = resolve('dist/index.js');
    const args = existsSync(distEntry)
      ? [distEntry, '--demo']
      : ['--experimental-strip-types', resolve('src/index.ts'), '--demo'];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args,
      env: { PATH: process.env.PATH ?? '', LOG_LEVEL: 'error' },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'stdio-demo-test', version: '1.0.0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThanOrEqual(120);
      const whoami = parseToolJson(
        await client.callTool({ name: 'priority_get_current_user', arguments: {} }),
      );
      expect(whoami.serverConfig.demoMode).toBe(true);
      expect(whoami.priorityUser.company).toBe(DEMO_COMPANY);
    } finally {
      await client.close();
      await transport.close();
    }
  });
});
