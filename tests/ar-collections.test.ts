import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { PriorityClient } from '../src/client/priority-client.js';
import type { Config } from '../src/config.js';
import {
  OBLIGO_AR_SELECT,
  analyzeReceiptsAndCheques,
  assertCompositeKeySelected,
  assertObligoKeySelected,
  normalizeObligoCustomer,
  parsePriorityDate,
  resolveAsOfDate,
} from '../src/lib/ar-collections.js';
import { TOOL_DEFINITIONS } from '../src/lib/capability-definitions.js';
import { createLogger } from '../src/logger.js';
import { createServer } from '../src/server.js';
import { registerArCollectionsTools } from '../src/tools/ar-collections.js';
import { registerCustomerTools } from '../src/tools/customers.js';

const baseConfig = {
  priorityBaseUrl: 'https://p.test/odata/Priority/tabula.ini',
  priorityCompany: 'demo',
  priorityPat: 'test-token',
  priorityReadOnly: false,
  cacheTtlSeconds: 0,
  rateLimitPerMinute: 10000,
  requestTimeoutMs: 5000,
  logLevel: 'error',
} as Config;

const logger = createLogger(baseConfig);

function respond(body: unknown, status = 200) {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function harness(
  register: (server: McpServer, client: PriorityClient, config: Config) => void,
  configOverrides: Partial<Config> = {},
) {
  const cfg = { ...baseConfig, ...configOverrides } as Config;
  const client = new PriorityClient(cfg, logger);
  type Handler = (p: unknown) => Promise<{ content: Array<{ type: string; text: string }> }>;
  const handlers = new Map<string, Handler>();
  const server = {
    tool: (name: string, _desc: string, schema: z.ZodRawShape, fn: Handler) =>
      handlers.set(name, (p) => fn(z.object(schema).parse(p))),
  } as unknown as McpServer;
  register(server, client, cfg);
  return {
    client,
    call: async (name: string, params: unknown) => {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`Tool missing: ${name}`);
      const res = await handler(params);
      return JSON.parse(res.content[0].text);
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('AR collections pure helpers', () => {
  it('parses ISO dates with offsets without UTC day-shift and parses dd/mm/yy dates', () => {
    expect(parsePriorityDate('2026-10-15T00:00:00+02:00')?.isoDate).toBe('2026-10-15');
    expect(parsePriorityDate('2026-10-15T23:30:00-05:00')?.isoDate).toBe('2026-10-15');
    expect(parsePriorityDate('2026-10-15')?.isoDate).toBe('2026-10-15');
    expect(parsePriorityDate('15/10/26')?.isoDate).toBe('2026-10-15');
    expect(parsePriorityDate('05/03/2026')?.isoDate).toBe('2026-03-05');
    expect(parsePriorityDate('31/02/26')).toBeNull();
    expect(parsePriorityDate('00/00/00')).toBeNull();
    expect(parsePriorityDate('')).toBeNull();
    expect(parsePriorityDate(null)).toBeNull();
  });

  it('validates asOfDate strictly', () => {
    expect(resolveAsOfDate('2026-11-29').isoDate).toBe('2026-11-29');
    expect(() => resolveAsOfDate('2026-02-30')).toThrow(/Invalid calendar date/);
    expect(() => resolveAsOfDate('29/11/2026')).toThrow(/expected YYYY-MM-DD/);
  });

  it('enforces the OBLIGO entity-key guard (CUST) for Priority 23 $expand compatibility', () => {
    expect(OBLIGO_AR_SELECT).toContain('CUST');
    expect(() => assertObligoKeySelected(OBLIGO_AR_SELECT)).not.toThrow();
    expect(() => assertObligoKeySelected(['CUSTNAME', 'ACC_DEBIT'])).toThrow(/CUST/);
  });

  it('enforces the TINVOICES composite-key OOM guard', () => {
    expect(() =>
      assertCompositeKeySelected(['IVNUM', 'DEBIT', 'IVTYPE', 'TOTPRICE']),
    ).not.toThrow();
    expect(() => assertCompositeKeySelected(['IVNUM', 'DEBIT'])).toThrow(/IVTYPE/);
    expect(() => assertCompositeKeySelected(['IVNUM', 'IVTYPE'])).toThrow(/DEBIT/);
    expect(() => assertCompositeKeySelected(['DEBIT', 'IVTYPE'])).toThrow(/IVNUM/);
  });

  it('computes all 6 aging buckets at exact boundaries and reconciles Σ SUM1 to ACC_DEBIT', () => {
    const asOf = resolveAsOfDate('2026-11-29');
    const summary = normalizeObligoCustomer(
      {
        CUSTNAME: 'C1001',
        CUSTDES: 'Alpha Retail Ltd',
        ACC_DEBIT: 3600.02,
        CHEQUE_DEBIT: 500,
        ORD_DEBIT: 200,
        DOC_DEBIT: 150,
        IV_DEBIT: 3600.02,
        CREDIT: 4100.02,
        OBLIGO: 4450.02,
        MAX_CREDIT: 10000,
        MAX_OBLIGO: 15000,
        CREDIT_REST: 5899.98,
        AGENTNAME: 'Rep One',
        CODE: 'USD',
        OBLIGO_FNCITEMS_SUBFORM: [
          {
            IVNUM: 'IV-FUT',
            FNCDATE: '2026-12-09T00:00:00+02:00',
            BALDATE: '2026-11-09T00:00:00+02:00',
            SUM1: 100,
            CODE: 'USD',
            FNCPATNAME: 'SI',
            DETAILS: 'Future due',
            ACCNAME: '1100',
          },
          {
            IVNUM: 'IV-DUE',
            FNCDATE: '2026-11-29T00:00:00+02:00',
            BALDATE: '2026-10-29T00:00:00+02:00',
            SUM1: 200,
            CODE: 'USD',
            FNCPATNAME: 'SI',
            DETAILS: 'Due today',
            ACCNAME: '1100',
          },
          {
            IVNUM: 'IV-NULL',
            FNCDATE: null,
            BALDATE: '2026-11-01T00:00:00Z',
            SUM1: 50,
            CODE: 'USD',
            FNCPATNAME: 'SI',
            DETAILS: 'No due date',
            ACCNAME: '1100',
          },
          {
            IVNUM: 'IV-1D',
            FNCDATE: '2026-11-28T00:00:00Z',
            BALDATE: '2026-10-28T00:00:00Z',
            SUM1: 150,
            CODE: 'USD',
            FNCPATNAME: 'SI',
            DETAILS: '1d overdue',
            ACCNAME: '1100',
          },
          {
            IVNUM: 'IV-15D',
            FNCDATE: '2026-11-14T00:00:00Z',
            BALDATE: '2026-10-14T00:00:00Z',
            SUM1: 250,
            CODE: 'USD',
            FNCPATNAME: 'SI',
            DETAILS: '15d overdue',
            ACCNAME: '1100',
          },
          {
            IVNUM: 'IV-16D',
            FNCDATE: '2026-11-13T00:00:00Z',
            BALDATE: '2026-10-13T00:00:00Z',
            SUM1: 300,
            CODE: 'USD',
            FNCPATNAME: 'SI',
            DETAILS: '16d overdue',
            ACCNAME: '1100',
          },
          {
            IVNUM: 'IV-30D',
            FNCDATE: '2026-10-30T00:00:00Z',
            BALDATE: '2026-09-30T00:00:00Z',
            SUM1: 400,
            CODE: 'USD',
            FNCPATNAME: 'CI',
            DETAILS: '30d overdue',
            ACCNAME: '1100',
          },
          {
            IVNUM: 'IV-31D',
            FNCDATE: '2026-10-29T00:00:00Z',
            BALDATE: '2026-09-29T00:00:00Z',
            SUM1: 450,
            CODE: 'USD',
            FNCPATNAME: 'SI',
            DETAILS: '31d overdue',
            ACCNAME: '1100',
          },
          {
            IVNUM: 'IV-60D',
            FNCDATE: '2026-09-30T00:00:00Z',
            BALDATE: '2026-08-31T00:00:00Z',
            SUM1: 500,
            CODE: 'USD',
            FNCPATNAME: 'SI',
            DETAILS: '60d overdue',
            ACCNAME: '1100',
          },
          {
            IVNUM: 'IV-61D',
            FNCDATE: '2026-09-29T00:00:00Z',
            BALDATE: '2026-08-29T00:00:00Z',
            SUM1: 550,
            CODE: 'USD',
            FNCPATNAME: 'SI',
            DETAILS: '61d overdue',
            ACCNAME: '1100',
          },
          {
            IVNUM: 'IV-90D',
            FNCDATE: '2026-08-31T00:00:00Z',
            BALDATE: '2026-07-31T00:00:00Z',
            SUM1: 350,
            CODE: 'USD',
            FNCPATNAME: 'SI',
            DETAILS: '90d overdue',
            ACCNAME: '1100',
          },
          {
            IVNUM: 'IV-91D',
            FNCDATE: '2026-08-30T00:00:00Z',
            BALDATE: '2026-07-30T00:00:00Z',
            SUM1: 300,
            CODE: 'USD',
            FNCPATNAME: 'SI',
            DETAILS: '91d overdue',
            ACCNAME: '1100',
          },
        ],
      },
      asOf,
    );

    expect(summary.itemsSum).toBe(3600);
    expect(summary.unallocatedCreditsSum).toBe(0);
    // 0.02 difference is within <= 0.05 tolerance
    expect(summary.reconcilesToAccDebit).toBe(true);
    expect(summary.reconciliationDiff).toBe(-0.02);
    expect(summary.agingBuckets).toEqual({
      notDue: 350, // 100 + 200 + 50
      d1_15: 400, // 150 + 250
      d16_30: 700, // 300 + 400
      d31_60: 950, // 450 + 500
      d61_90: 900, // 550 + 350
      d90Plus: 300, // 300
    });
    expect(summary.overdueGross).toBe(3250);
    expect(summary.netOverdue).toBe(3250);
    expect(summary.items.find((i) => i.ivnum === 'IV-FUT')?.daysOverdue).toBe(-10);
    expect(summary.items.find((i) => i.ivnum === 'IV-DUE')?.daysOverdue).toBe(0);
    expect(summary.items.find((i) => i.ivnum === 'IV-NULL')?.daysOverdue).toBeNull();
    expect(summary.items.find((i) => i.ivnum === 'IV-91D')?.daysOverdue).toBe(91);
  });

  it('nets unallocated credits/receipts so accDebit = 0 yields netOverdue = 0', () => {
    const asOf = resolveAsOfDate('2026-11-29');

    // Case 1: Fully offset by unallocated receipt → accDebit = 0 → netOverdue MUST be 0
    const fullyOffset = normalizeObligoCustomer(
      {
        CUSTNAME: 'C1002',
        CUSTDES: 'Offset Corp',
        ACC_DEBIT: 0,
        OBLIGO_FNCITEMS_SUBFORM: [
          {
            IVNUM: 'IV-1',
            FNCDATE: '2026-10-01T00:00:00Z',
            BALDATE: '2026-09-01T00:00:00Z',
            SUM1: 1000,
          },
          {
            IVNUM: 'RC-1',
            FNCDATE: '2026-10-15T00:00:00Z',
            BALDATE: '2026-10-15T00:00:00Z',
            SUM1: -1000,
          },
        ],
      },
      asOf,
    );
    expect(fullyOffset.itemsSum).toBe(0);
    expect(fullyOffset.unallocatedCreditsSum).toBe(-1000);
    expect(fullyOffset.reconcilesToAccDebit).toBe(true);
    expect(fullyOffset.overdueGross).toBe(1000);
    expect(fullyOffset.netOverdue).toBe(0);

    // Case 2: Partial unallocated credit memo reduces collectible overdue to accDebit
    const partialCredit = normalizeObligoCustomer(
      {
        CUSTNAME: 'C1003',
        CUSTDES: 'Partial Credit Corp',
        ACC_DEBIT: 700,
        OBLIGO_FNCITEMS_SUBFORM: [
          {
            IVNUM: 'IV-2',
            FNCDATE: '2026-09-01T00:00:00Z',
            BALDATE: '2026-08-01T00:00:00Z',
            SUM1: 1000,
          },
          {
            IVNUM: 'CM-1',
            FNCDATE: '2026-10-01T00:00:00Z',
            BALDATE: '2026-10-01T00:00:00Z',
            SUM1: -300,
          },
        ],
      },
      asOf,
    );
    expect(partialCredit.overdueGross).toBe(1000);
    expect(partialCredit.unallocatedCreditsSum).toBe(-300);
    expect(partialCredit.netOverdue).toBe(700);
    expect(partialCredit.reconcilesToAccDebit).toBe(true);

    // Case 3: Negative accDebit (credit balance) never produces negative netOverdue
    const creditBalance = normalizeObligoCustomer(
      {
        CUSTNAME: 'C1004',
        CUSTDES: 'Overpaid Corp',
        ACC_DEBIT: -250,
        OBLIGO_FNCITEMS_SUBFORM: [
          {
            IVNUM: 'IV-3',
            FNCDATE: '2026-09-01T00:00:00Z',
            BALDATE: '2026-08-01T00:00:00Z',
            SUM1: 100,
          },
          {
            IVNUM: 'RC-2',
            FNCDATE: '2026-09-10T00:00:00Z',
            BALDATE: '2026-09-10T00:00:00Z',
            SUM1: -350,
          },
        ],
      },
      asOf,
    );
    expect(creditBalance.netOverdue).toBe(0);
    expect(creditBalance.reconcilesToAccDebit).toBe(true);
  });

  it('flags unreconciled OBLIGO rows (> 0.05 diff) and subform truncation warnings', () => {
    const asOf = resolveAsOfDate('2026-11-29');
    const summary = normalizeObligoCustomer(
      {
        CUSTNAME: 'C1005',
        CUSTDES: 'Mismatch Corp',
        ACC_DEBIT: 500,
        OBLIGO_FNCITEMS_SUBFORM: [{ IVNUM: 'IV-1', FNCDATE: '2026-11-01T00:00:00Z', SUM1: 499.5 }],
        'OBLIGO_FNCITEMS_SUBFORM@odata.nextLink': 'https://p.test/next',
      },
      asOf,
    );
    expect(summary.reconcilesToAccDebit).toBe(false);
    expect(summary.reconciliationDiff).toBe(-0.5);
    expect(summary.itemsTruncated).toBe(true);
    expect(summary.warnings?.[0]).toMatch(/truncated/i);
  });

  it('computes paymentBehavior median and mean days late across dd/mm/yy and ISO dates', () => {
    const asOf = resolveAsOfDate('2026-11-29');
    const analysis = analyzeReceiptsAndCheques(
      [
        // Draft receipt must be excluded from paymentBehavior
        {
          IVNUM: 'T100',
          DEBIT: 'C',
          IVTYPE: 'T',
          FINAL: null,
          IVDATE: '2026-11-28T00:00:00Z',
          PAYDATE: '2026-10-01T00:00:00Z',
          AVRGDATE: '28/11/26',
          TOTPRICE: 500,
        },
        // Final: +10 days late (dd/mm/yy)
        {
          IVNUM: 'RC1',
          DEBIT: 'C',
          IVTYPE: 'T',
          FINAL: 'Y',
          IVDATE: '2026-10-20T00:00:00Z',
          PAYDATE: '2026-10-10T00:00:00+02:00',
          AVRGDATE: '20/10/26',
          TOTPRICE: 1000,
        },
        // Final: +20 days late (ISO)
        {
          IVNUM: 'RC2',
          DEBIT: 'C',
          IVTYPE: 'T',
          FINAL: 'Y',
          IVDATE: '2026-10-30T00:00:00Z',
          PAYDATE: '2026-10-10T00:00:00Z',
          AVRGDATE: '2026-10-30T00:00:00Z',
          TOTPRICE: 1200,
        },
        // Final: -2 days (paid early)
        {
          IVNUM: 'RC3',
          DEBIT: 'C',
          IVTYPE: 'T',
          FINAL: 'Y',
          IVDATE: '2026-11-01T00:00:00Z',
          PAYDATE: '2026-11-10T00:00:00Z',
          AVRGDATE: '08/11/26',
          TOTPRICE: 800,
        },
        // Final: +6 days late → sorted samples: [-2, 6, 10, 20] → median = 8, mean = 8.5
        {
          IVNUM: 'RC4',
          DEBIT: 'C',
          IVTYPE: 'T',
          FINAL: 'Y',
          IVDATE: '2026-11-16T00:00:00Z',
          PAYDATE: '2026-11-10T00:00:00Z',
          AVRGDATE: '16/11/26',
          TOTPRICE: 900,
        },
        // Final missing AVRGDATE → ignored in sample
        {
          IVNUM: 'RC5',
          DEBIT: 'C',
          IVTYPE: 'T',
          FINAL: 'Y',
          IVDATE: '2026-11-20T00:00:00Z',
          PAYDATE: '2026-11-20T00:00:00Z',
          AVRGDATE: null,
          TOTPRICE: 400,
        },
      ],
      { asOf, includeDrafts: true, includePostDatedCheques: false },
    );

    expect(analysis.draftReceipts).toHaveLength(1);
    expect(analysis.hasDraftReceipts).toBe(true);
    expect(analysis.recentReceipts).toHaveLength(5);
    expect(analysis.paymentBehavior).toEqual({
      sampleCount: 4,
      medianDaysLate: 8,
      meanDaysLate: 8.5,
      minDaysLate: -2,
      maxDaysLate: 20,
      basis: 'AVRGDATE - PAYDATE',
    });

    // Odd sample count: [0, 5, 25] → median = 5, mean = 10
    const oddAnalysis = analyzeReceiptsAndCheques(
      [
        {
          IVNUM: 'RC-A',
          DEBIT: 'C',
          IVTYPE: 'T',
          FINAL: 'Y',
          PAYDATE: '2026-10-01T00:00:00Z',
          AVRGDATE: '01/10/26',
          TOTPRICE: 100,
        },
        {
          IVNUM: 'RC-B',
          DEBIT: 'C',
          IVTYPE: 'T',
          FINAL: 'Y',
          PAYDATE: '2026-10-01T00:00:00Z',
          AVRGDATE: '06/10/26',
          TOTPRICE: 200,
        },
        {
          IVNUM: 'RC-C',
          DEBIT: 'C',
          IVTYPE: 'T',
          FINAL: 'Y',
          PAYDATE: '2026-10-01T00:00:00Z',
          AVRGDATE: '26/10/26',
          TOTPRICE: 300,
        },
      ],
      { asOf, includeDrafts: true, includePostDatedCheques: false },
    );
    expect(oddAnalysis.paymentBehavior).toEqual({
      sampleCount: 3,
      medianDaysLate: 5,
      meanDaysLate: 10,
      minDaysLate: 0,
      maxDaysLate: 25,
      basis: 'AVRGDATE - PAYDATE',
    });
  });
});

describe('priority_ar_open_items tool', () => {
  it('queries OBLIGO with OBLIGO_FNCITEMS_SUBFORM expand and includes open returns/orders by default in single mode', async () => {
    const h = harness(registerArCollectionsTools);
    const urls: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        const url = decodeURIComponent(String(rawUrl));
        urls.push(url);
        if (url.includes('/OBLIGO?')) {
          return respond({
            value: [
              {
                CUSTNAME: 'C2001',
                CUSTDES: 'Beta Distribution',
                ACC_DEBIT: 1500,
                CHEQUE_DEBIT: 400,
                ORD_DEBIT: 300,
                DOC_DEBIT: -100,
                IV_DEBIT: 1500,
                CREDIT: 1900,
                OBLIGO: 2100,
                MAX_CREDIT: 5000,
                MAX_OBLIGO: 8000,
                CREDIT_REST: 3100,
                CODE: 'USD',
                OBLIGO_FNCITEMS_SUBFORM: [
                  {
                    IVNUM: 'IV100',
                    FNCDATE: '2026-11-01T00:00:00Z',
                    BALDATE: '2026-10-01T00:00:00Z',
                    SUM1: 1500,
                    CODE: 'USD',
                    FNCPATNAME: 'SI',
                    DETAILS: 'Tax invoice',
                    ACCNAME: '1100',
                  },
                ],
              },
            ],
          });
        }
        if (url.includes('/OPENINVOICES?')) {
          return respond({
            value: [
              {
                DOCNO: 'RET-1',
                DOCCODE: 'RET',
                CURDATE: '2026-11-20T00:00:00Z',
                CUSTNAME: 'C2001',
                TOTPRICE: -120,
                VAT: -20,
                CODE: 'USD',
              },
              {
                DOCNO: 'DLV-1',
                DOCCODE: 'DLV',
                CURDATE: '2026-11-25T00:00:00Z',
                CUSTNAME: 'C2001',
                TOTPRICE: 300,
                VAT: 50,
                CODE: 'USD',
              },
            ],
          });
        }
        if (url.includes('/ORDERS?')) {
          return respond({
            value: [
              {
                ORDNAME: 'SO-500',
                CURDATE: '2026-11-27T00:00:00Z',
                CUSTNAME: 'C2001',
                ORDSTATUSDES: 'Open',
                TOTPRICE: 650,
                CODE: 'USD',
              },
            ],
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const res = await h.call('priority_ar_open_items', {
      custname: 'C2001',
      asOfDate: '2026-11-29',
    });

    expect(res.mode).toBe('single');
    expect(res.found).toBe(true);
    expect(res.customer).toMatchObject({
      custname: 'C2001',
      accDebit: 1500,
      chequeDebit: 400,
      ordDebit: 300,
      docDebit: -100,
      ivDebit: 1500,
      credit: 1900,
      obligo: 2100,
      maxCredit: 5000,
      maxObligo: 8000,
      reconcilesToAccDebit: true,
      netOverdue: 1500,
      agingBuckets: { notDue: 0, d1_15: 0, d16_30: 1500, d31_60: 0, d61_90: 0, d90Plus: 0 },
    });
    expect(res.customer.openReturnsAndOrders).toMatchObject({
      openDeliveryDocsCount: 2,
      openDeliveryDocsSum: 180,
      openReturnsCount: 1,
      openReturnsSum: -120,
      openOrdersCount: 1,
      openOrdersSum: 650,
    });

    const obligoUrl = urls.find((u) => u.includes('/OBLIGO?')) ?? '';
    const obligoSelect = new URL(obligoUrl).searchParams.get('$select')?.split(',') ?? [];
    expect(obligoSelect).toContain('CUST');
    expect(obligoUrl).toContain(
      '$expand=OBLIGO_FNCITEMS_SUBFORM($select=IVNUM,FNCDATE,BALDATE,SUM1,CODE,FNCPATNAME,DETAILS,ACCNAME)',
    );
    const ordersUrl = urls.find((u) => u.includes('/ORDERS?')) ?? '';
    expect(ordersUrl).toContain("BOOLCLOSED ne 'Y'");
  });

  it('keeps PCUSTNAME branch balances strictly separate and never merges them into parent', async () => {
    const h = harness(registerArCollectionsTools);
    const urls: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        const url = decodeURIComponent(String(rawUrl));
        urls.push(url);
        if (url.includes("/CUSTOMERS?$filter=PCUSTNAME eq 'HQ01'")) {
          return respond({
            value: [
              // Include self row to confirm deduplication
              { CUSTNAME: 'HQ01', CUSTDES: 'Chain HQ', PCUSTNAME: 'HQ01', STATDES: 'Active' },
              { CUSTNAME: 'BR01', CUSTDES: 'Branch North', PCUSTNAME: 'HQ01', STATDES: 'Active' },
              { CUSTNAME: 'BR02', CUSTDES: 'Branch South', PCUSTNAME: 'HQ01', STATDES: 'Active' },
            ],
          });
        }
        if (url.includes("/OBLIGO?$filter=CUSTNAME eq 'HQ01'")) {
          return respond({
            value: [
              {
                CUSTNAME: 'HQ01',
                CUSTDES: 'Chain HQ',
                ACC_DEBIT: 1000,
                CHEQUE_DEBIT: 200,
                OBLIGO_FNCITEMS_SUBFORM: [
                  { IVNUM: 'IV-HQ', FNCDATE: '2026-10-15T00:00:00Z', SUM1: 1000 },
                ],
              },
            ],
          });
        }
        if (url.includes("/OBLIGO?$filter=CUSTNAME eq 'BR01'")) {
          return respond({
            value: [
              {
                CUSTNAME: 'BR01',
                CUSTDES: 'Branch North',
                ACC_DEBIT: 450,
                CHEQUE_DEBIT: 0,
                OBLIGO_FNCITEMS_SUBFORM: [
                  { IVNUM: 'IV-BR1', FNCDATE: '2026-11-20T00:00:00Z', SUM1: 450 },
                ],
              },
            ],
          });
        }
        if (url.includes("/OBLIGO?$filter=CUSTNAME eq 'BR02'")) {
          // Branch with no OBLIGO row yet
          return respond({ value: [] });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const res = await h.call('priority_ar_open_items', {
      custname: 'HQ01',
      includeBranches: true,
      includeOpenReturnsAndOrders: false,
      asOfDate: '2026-11-29',
    });

    // Parent keeps ONLY its own 1000 balance (never merged with BR01's 450!)
    expect(res.customer.custname).toBe('HQ01');
    expect(res.customer.accDebit).toBe(1000);
    expect(res.customer.netOverdue).toBe(1000);
    expect(res.customer.items.map((i: { ivnum: string }) => i.ivnum)).toEqual(['IV-HQ']);

    // Branches returned separately, excluding self HQ01
    expect(res.branchesCount).toBe(2);
    expect(res.branches.map((b: { custname: string }) => b.custname)).toEqual(['BR01', 'BR02']);
    expect(res.branches[0]).toMatchObject({
      custname: 'BR01',
      foundInObligo: true,
      accDebit: 450,
      netOverdue: 450,
      agingBuckets: { d1_15: 450 },
    });
    expect(res.branches[1]).toMatchObject({
      custname: 'BR02',
      foundInObligo: false,
      accDebit: 0,
      netOverdue: 0,
      items: [],
    });
    expect(urls.some((u) => u.includes("PCUSTNAME eq 'HQ01'"))).toBe(true);
    expect(urls.some((u) => u.includes('/OPENINVOICES'))).toBe(false);
  });

  it('still returns populated branches when parent head-office has no OBLIGO row', async () => {
    const h = harness(registerArCollectionsTools);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        const url = decodeURIComponent(String(rawUrl));
        if (url.includes("/CUSTOMERS?$filter=PCUSTNAME eq 'HQ02'")) {
          return respond({
            value: [
              { CUSTNAME: 'BR10', CUSTDES: 'Store 10', PCUSTNAME: 'HQ02', STATDES: 'Active' },
            ],
          });
        }
        if (url.includes("/OBLIGO?$filter=CUSTNAME eq 'HQ02'")) {
          return respond({ value: [] });
        }
        if (url.includes("/OBLIGO?$filter=CUSTNAME eq 'BR10'")) {
          return respond({
            value: [
              {
                CUSTNAME: 'BR10',
                CUSTDES: 'Store 10',
                ACC_DEBIT: 900,
                OBLIGO_FNCITEMS_SUBFORM: [
                  { IVNUM: 'IV-BR10', FNCDATE: '2026-11-10T00:00:00Z', SUM1: 900 },
                ],
              },
            ],
          });
        }
        return respond({ value: [] });
      }),
    );

    const res = await h.call('priority_ar_open_items', {
      custname: 'HQ02',
      includeBranches: true,
      includeOpenReturnsAndOrders: false,
      asOfDate: '2026-11-29',
    });

    expect(res.found).toBe(false);
    expect(res.customer).toBeNull();
    expect(res.branchesCount).toBe(1);
    expect(res.branches[0]).toMatchObject({ custname: 'BR10', accDebit: 900, netOverdue: 900 });
  });

  it('supports list mode with minAccDebit and overdueOnly filtering out credit-netted zero overdue', async () => {
    const h = harness(registerArCollectionsTools);
    const urls: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        const url = decodeURIComponent(String(rawUrl));
        urls.push(url);
        return respond({
          value: [
            {
              CUSTNAME: 'C3001',
              CUSTDES: 'Overdue Co',
              ACC_DEBIT: 2000,
              CHEQUE_DEBIT: 300,
              OBLIGO_FNCITEMS_SUBFORM: [
                { IVNUM: 'IV-1', FNCDATE: '2026-10-01T00:00:00Z', SUM1: 2000 },
              ],
            },
            {
              CUSTNAME: 'C3002',
              CUSTDES: 'Not Yet Due Co',
              ACC_DEBIT: 1500,
              CHEQUE_DEBIT: 0,
              OBLIGO_FNCITEMS_SUBFORM: [
                { IVNUM: 'IV-2', FNCDATE: '2026-12-20T00:00:00Z', SUM1: 1500 },
              ],
            },
            {
              CUSTNAME: 'C3003',
              CUSTDES: 'Netted Zero Co',
              ACC_DEBIT: 0,
              CHEQUE_DEBIT: 0,
              OBLIGO_FNCITEMS_SUBFORM: [
                { IVNUM: 'IV-3', FNCDATE: '2026-09-01T00:00:00Z', SUM1: 800 },
                { IVNUM: 'RC-3', FNCDATE: '2026-09-10T00:00:00Z', SUM1: -800 },
              ],
            },
          ],
        });
      }),
    );

    const res = await h.call('priority_ar_open_items', {
      minAccDebit: 0.01,
      overdueOnly: true,
      limit: 50,
      asOfDate: '2026-11-29',
    });

    expect(res.mode).toBe('list');
    expect(res.customers).toHaveLength(1);
    expect(res.customers[0].custname).toBe('C3001');
    expect(res.summary).toMatchObject({
      customersReturned: 1,
      totalAccDebit: 2000,
      totalChequeDebit: 300,
      totalNetOverdue: 2000,
      unreconciledCount: 0,
    });
    expect(urls[0]).toContain('ACC_DEBIT ge 0.01');
    const listSelect = new URL(urls[0]).searchParams.get('$select')?.split(',') ?? [];
    expect(listSelect).toContain('CUST');
    expect(urls.some((u) => u.includes('/OPENINVOICES'))).toBe(false);
  });

  it('includes OBLIGO key field CUST in non-overdue list mode $select with $expand', async () => {
    const h = harness(registerArCollectionsTools);
    const urls: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        const url = decodeURIComponent(String(rawUrl));
        urls.push(url);
        return respond({
          value: [
            {
              CUST: 10042,
              CUSTNAME: 'C3010',
              CUSTDES: 'Alpha Co',
              ACC_DEBIT: 1200,
              OBLIGO_FNCITEMS_SUBFORM: [
                { IVNUM: 'IV-10', FNCDATE: '2026-11-15T00:00:00Z', SUM1: 1200 },
              ],
            },
          ],
        });
      }),
    );

    const res = await h.call('priority_ar_open_items', {
      minAccDebit: 0.01,
      overdueOnly: false,
      limit: 10,
      asOfDate: '2026-11-29',
    });

    expect(res.mode).toBe('list');
    expect(res.customers).toHaveLength(1);
    const selectFields = new URL(urls[0]).searchParams.get('$select')?.split(',') ?? [];
    expect(selectFields).toContain('CUST');
    expect(urls[0]).toContain('$expand=OBLIGO_FNCITEMS_SUBFORM');
  });

  it('degrades gracefully with warnings when OPENINVOICES or ORDERS fails', async () => {
    const h = harness(registerArCollectionsTools);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        const url = decodeURIComponent(String(rawUrl));
        if (url.includes('/OBLIGO?')) {
          return respond({
            value: [
              {
                CUSTNAME: 'C4001',
                CUSTDES: 'Resilient Co',
                ACC_DEBIT: 500,
                OBLIGO_FNCITEMS_SUBFORM: [
                  { IVNUM: 'IV-40', FNCDATE: '2026-11-01T00:00:00Z', SUM1: 500 },
                ],
              },
            ],
          });
        }
        if (url.includes('/OPENINVOICES?')) {
          return respond({ error: { message: 'API flag off' } }, 400);
        }
        return respond({ value: [] });
      }),
    );

    const res = await h.call('priority_ar_open_items', {
      custname: 'C4001',
      asOfDate: '2026-11-29',
    });

    expect(res.found).toBe(true);
    expect(res.customer.accDebit).toBe(500);
    expect(res.customer.openReturnsAndOrders.warnings).toHaveLength(1);
    expect(res.customer.openReturnsAndOrders.warnings[0]).toContain('OPENINVOICES');
  });
});

describe('priority_customer_receipts_cheques tool', () => {
  it('always selects TINVOICES composite keys (IVNUM,DEBIT,IVTYPE) with TPAYMENT_SUBFORM expand and classifies drafts, post-dated, and storno cheques', async () => {
    const h = harness(registerArCollectionsTools);
    const urls: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        const url = decodeURIComponent(String(rawUrl));
        urls.push(url);
        return respond({
          value: [
            {
              IVNUM: 'T9001',
              DEBIT: 'C',
              IVTYPE: 'T',
              CUSTNAME: 'C5001',
              IVDATE: '2026-11-28T00:00:00Z',
              PAYDATE: '2026-11-28T00:00:00Z',
              AVRGDATE: null,
              TOTPRICE: 750,
              CODE: 'USD',
              STATDES: 'Draft',
              FINAL: null,
              DETAILS: 'Pending cheque deposit',
              TPAYMENT_SUBFORM: [],
            },
            {
              IVNUM: 'RC2001',
              DEBIT: 'C',
              IVTYPE: 'T',
              CUSTNAME: 'C5001',
              IVDATE: '2026-11-15T00:00:00Z',
              PAYDATE: '2026-11-01T00:00:00+02:00',
              AVRGDATE: '16/11/26',
              TOTPRICE: 3000,
              CODE: 'USD',
              STATDES: 'Final',
              FINAL: 'Y',
              DETAILS: 'Cheque batch',
              TPAYMENT_SUBFORM: [
                // Cleared past cheque → neither post-dated nor storno
                {
                  CARDNUM: '100001',
                  BANKCODE: '12',
                  BRANCH: '405',
                  PAYACCOUNT: '555001',
                  PAYDATE: '2026-11-20T00:00:00Z',
                  QPRICE: 1000,
                  STORNOFLAG: '',
                  PAYMENTCODE: 'CHQ',
                  PAYMENTNAME: 'Cheque',
                },
                // Valid post-dated cheque (PAYDATE >= asOfDate and STORNOFLAG empty)
                {
                  CARDNUM: '100002',
                  BANKCODE: '12',
                  BRANCH: '405',
                  PAYACCOUNT: '555001',
                  PAYDATE: '2026-12-15T00:00:00Z',
                  QPRICE: 1200,
                  STORNOFLAG: null,
                  PAYMENTCODE: 'CHQ',
                  PAYMENTNAME: 'Cheque',
                },
                // Bounced/storno cheque WITH future PAYDATE → MUST go ONLY to bouncedOrStornoCheques
                {
                  CARDNUM: '100003',
                  BANKCODE: '12',
                  BRANCH: '405',
                  PAYACCOUNT: '555001',
                  PAYDATE: '2026-12-30T00:00:00Z',
                  QPRICE: 800,
                  STORNOFLAG: 'Y',
                  PAYMENTCODE: 'CHQ',
                  PAYMENTNAME: 'Cheque',
                },
              ],
            },
          ],
        });
      }),
    );

    const res = await h.call('priority_customer_receipts_cheques', {
      custname: 'C5001',
      sinceDays: 90,
      asOfDate: '2026-11-29',
    });

    // CRITICAL OOM guard verification: $select MUST include IVNUM, DEBIT, IVTYPE alongside $expand=TPAYMENT_SUBFORM
    expect(urls).toHaveLength(1);
    const selectMatch = /\$select=([^&]+)/.exec(urls[0]);
    const selectedFields = (selectMatch?.[1] ?? '').split(',');
    expect(selectedFields).toEqual(expect.arrayContaining(['IVNUM', 'DEBIT', 'IVTYPE']));
    expect(urls[0]).toContain('$expand=TPAYMENT_SUBFORM');
    expect(urls[0]).toContain("CUSTNAME eq 'C5001'");
    expect(urls[0]).toContain('IVDATE ge 2026-08-31T00:00:00Z');

    expect(res.hasDraftReceipts).toBe(true);
    expect(res.draftReceipts).toHaveLength(1);
    expect(res.draftReceipts[0]).toMatchObject({ ivnum: 'T9001', total: 750 });

    expect(res.recentReceipts).toHaveLength(1);
    expect(res.recentReceipts[0]).toMatchObject({
      ivnum: 'RC2001',
      payDate: '2026-11-01',
      avrgDate: '2026-11-16',
      daysLate: 15,
    });

    expect(res.postDatedCheques).toEqual([
      {
        chequeNum: '100002',
        bankCode: '12',
        branch: '405',
        account: '555001',
        payDate: '2026-12-15',
        amount: 1200,
        currency: 'USD',
        paymentCode: 'CHQ',
        paymentName: 'Cheque',
        receiptIvnum: 'RC2001',
        receiptDate: '2026-11-15',
        receiptFinal: true,
      },
    ]);
    expect(res.postDatedChequesTotal).toBe(1200);

    expect(res.bouncedOrStornoCheques).toHaveLength(1);
    expect(res.bouncedOrStornoCheques[0]).toMatchObject({
      chequeNum: '100003',
      amount: 800,
      stornoFlag: 'Y',
      receiptIvnum: 'RC2001',
    });
    expect(res.bouncedOrStornoChequesTotal).toBe(800);

    expect(res.paymentBehavior).toMatchObject({
      sampleCount: 1,
      medianDaysLate: 15,
      meanDaysLate: 15,
    });
  });

  it('omits TPAYMENT_SUBFORM expand when includePostDatedCheques=false and hides drafts when includeDrafts=false', async () => {
    const h = harness(registerArCollectionsTools);
    const urls: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        urls.push(decodeURIComponent(String(rawUrl)));
        return respond({
          value: [
            { IVNUM: 'T9002', DEBIT: 'C', IVTYPE: 'T', FINAL: '', TOTPRICE: 100 },
            { IVNUM: 'RC2002', DEBIT: 'C', IVTYPE: 'T', FINAL: 'Y', TOTPRICE: 250 },
          ],
        });
      }),
    );

    const res = await h.call('priority_customer_receipts_cheques', {
      custname: 'C5002',
      includeDrafts: false,
      includePostDatedCheques: false,
      asOfDate: '2026-11-29',
    });

    expect(urls[0]).not.toContain('$expand=');
    expect(urls[0]).toContain('IVNUM,DEBIT,IVTYPE');
    expect(res.draftReceipts).toEqual([]);
    expect(res.hasDraftReceipts).toBe(false);
    expect(res.recentReceipts).toHaveLength(1);
    expect(res.postDatedCheques).toEqual([]);
    expect(res.bouncedOrStornoCheques).toEqual([]);
  });
});

describe('customers.ts MAX_CREDIT fix and credit-profile enrichment', () => {
  it('priority_list_customers projects and exposes PCUSTNAME, PAYCODE, PAYDES, STATDES, MAX_CREDIT, MAX_OBLIGO, CTYPENAME, SPEC1', async () => {
    const h = harness(registerCustomerTools);
    const urls: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        urls.push(decodeURIComponent(String(rawUrl)));
        return respond({
          value: [
            {
              CUSTNAME: 'C6001',
              CUSTDES: 'Gamma Markets',
              STATDES: 'Active',
              PHONE: '555-0100',
              EMAIL: 'ap@gamma.test',
              AGENTNAME: 'Rep Two',
              PCUSTNAME: 'HQ6000',
              PAYCODE: 'N30',
              PAYDES: 'Net 30',
              MAX_CREDIT: 25000,
              MAX_OBLIGO: 40000,
              CTYPENAME: 'Wholesale',
              SPEC1: 'Tier-A',
            },
          ],
        });
      }),
    );

    const res = await h.call('priority_list_customers', { top: 10 });
    expect(urls[0]).not.toContain('CREDITLIMIT');
    for (const field of [
      'PCUSTNAME',
      'PAYCODE',
      'PAYDES',
      'STATDES',
      'MAX_CREDIT',
      'MAX_OBLIGO',
      'CTYPENAME',
      'SPEC1',
    ]) {
      expect(urls[0]).toContain(field);
    }

    expect(res.customers[0]).toMatchObject({
      id: 'C6001',
      name: 'Gamma Markets',
      status: 'Active',
      creditLimit: 25000,
      maxCredit: 25000,
      maxObligo: 40000,
      parentCustomerId: 'HQ6000',
      payCode: 'N30',
      payDes: 'Net 30',
      customerType: 'Wholesale',
      spec1: 'Tier-A',
      salesRep: 'Rep Two',
    });
  });

  it('priority_get_customer exposes all enriched credit-profile fields from Priority', async () => {
    const h = harness(registerCustomerTools);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        respond({
          CUSTNAME: 'C6002',
          CUSTDES: 'Delta Stores',
          PCUSTNAME: 'HQ6000',
          PAYCODE: 'N60',
          PAYDES: 'Net 60',
          STATDES: 'Active',
          MAX_CREDIT: 15000,
          MAX_OBLIGO: 25000,
          CTYPENAME: 'Retail',
          SPEC1: 'KeyAccount',
          CUSTREMARK: 'Hold shipments if overdue > 30d',
        }),
      ),
    );

    const res = await h.call('priority_get_customer', { customerId: 'C6002' });
    expect(res).toMatchObject({
      CUSTNAME: 'C6002',
      PCUSTNAME: 'HQ6000',
      PAYCODE: 'N60',
      PAYDES: 'Net 60',
      STATDES: 'Active',
      MAX_CREDIT: 15000,
      MAX_OBLIGO: 25000,
      CTYPENAME: 'Retail',
      SPEC1: 'KeyAccount',
      CUSTREMARK: 'Hold shipments if overdue > 30d',
    });
  });

  it('priority_get_customer_balance stays backward-compatible while adding accDebit, chequeDebit, ordDebit, docDebit, obligo, maxObligo', async () => {
    const h = harness(registerCustomerTools);
    const urls: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (rawUrl: string) => {
        urls.push(decodeURIComponent(String(rawUrl)));
        return respond({
          value: [
            {
              CUSTNAME: 'C6003',
              CUSTDES: 'Epsilon Logistics',
              ACC_DEBIT: 1200,
              CHEQUE_DEBIT: 800,
              ORD_DEBIT: 350,
              DOC_DEBIT: 150,
              IV_DEBIT: 1200,
              CREDIT: 2000,
              MAX_CREDIT: 10000,
              CREDIT_REST: 8000,
              OBLIGO: 2500,
              MAX_OBLIGO: 15000,
              CODE: 'USD',
            },
          ],
        });
      }),
    );

    const res = await h.call('priority_get_customer_balance', { customerId: 'C6003' });
    expect(res).toEqual({
      customerId: 'C6003',
      name: 'Epsilon Logistics',
      balance: 2000,
      creditLimit: 10000,
      availableCredit: 8000,
      accDebit: 1200,
      chequeDebit: 800,
      ordDebit: 350,
      docDebit: 150,
      ivDebit: 1200,
      obligo: 2500,
      maxObligo: 15000,
      currency: 'USD',
    });
    expect(urls[0]).toContain('ACC_DEBIT');
    expect(urls[0]).toContain('CHEQUE_DEBIT');
    expect(urls[0]).toContain('MAX_OBLIGO');
  });

  it('priority_create_customer and priority_update_customer use MAX_CREDIT (never CREDITLIMIT) and support MAX_OBLIGO, STATDES, PAYCODE, CUSTREMARK with dryRun=true default', async () => {
    const h = harness(registerCustomerTools);
    const sent: Array<{ method: string; body?: Record<string, unknown> }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : undefined;
        sent.push({ method, body });
        if (method === 'POST') return respond({ CUSTNAME: 'C7001', ...body });
        if (method === 'PATCH') return respond(null, 204);
        return respond({
          CUSTNAME: 'C7001',
          CUSTDES: 'Zeta Corp',
          MAX_CREDIT: 0,
          MAX_OBLIGO: 5000,
          STATDES: 'On Hold',
          PAYCODE: 'COD',
          CUSTREMARK: 'Collections review',
        });
      }),
    );

    // Create preview (default dryRun=true) sends nothing
    const createPreview = await h.call('priority_create_customer', {
      customerId: 'C7001',
      name: 'Zeta Corp',
      creditLimit: 5000,
      maxObligo: 10000,
      status: 'Active',
      payCode: 'N30',
      remark: 'New account',
      parentCustomerId: 'HQ7000',
    });
    expect(createPreview.dryRun).toBe(true);
    expect(createPreview.wouldSend).toEqual({
      CUSTNAME: 'C7001',
      CUSTDES: 'Zeta Corp',
      MAX_CREDIT: 5000,
      MAX_OBLIGO: 10000,
      STATDES: 'Active',
      PAYCODE: 'N30',
      CUSTREMARK: 'New account',
      PCUSTNAME: 'HQ7000',
    });
    expect(createPreview.wouldSend).not.toHaveProperty('CREDITLIMIT');
    expect(sent).toHaveLength(0);

    // Update preview (default dryRun=true) sends nothing and supports 0 credit limit
    const updatePreview = await h.call('priority_update_customer', {
      customerId: 'C7001',
      creditLimit: 0,
      maxObligo: 5000,
      status: 'On Hold',
      payCode: 'COD',
      remark: 'Collections review',
    });
    expect(updatePreview.dryRun).toBe(true);
    expect(updatePreview.wouldSend).toEqual({
      MAX_CREDIT: 0,
      MAX_OBLIGO: 5000,
      STATDES: 'On Hold',
      PAYCODE: 'COD',
      CUSTREMARK: 'Collections review',
    });
    expect(updatePreview.wouldSend).not.toHaveProperty('CREDITLIMIT');
    expect(sent).toHaveLength(0);

    // Update live (dryRun=false) sends MAX_CREDIT and verifies readback
    const updated = await h.call('priority_update_customer', {
      customerId: 'C7001',
      creditLimit: 0,
      maxObligo: 5000,
      status: 'On Hold',
      payCode: 'COD',
      remark: 'Collections review',
      dryRun: false,
    });
    expect(updated).toMatchObject({ updated: true, verified: true, status: 'verified' });
    const patchCall = sent.find((s) => s.method === 'PATCH');
    expect(patchCall?.body).toEqual({
      MAX_CREDIT: 0,
      MAX_OBLIGO: 5000,
      STATDES: 'On Hold',
      PAYCODE: 'COD',
      CUSTREMARK: 'Collections review',
    });
    expect(patchCall?.body).not.toHaveProperty('CREDITLIMIT');
  });
});

describe('MCP registration and capability definitions', () => {
  it('registers both new AR collections tools as read-only in server and TOOL_DEFINITIONS', async () => {
    const server = createServer(baseConfig, logger);
    const client = new Client({ name: 'ar-collections-test', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    try {
      const { tools } = await client.listTools();
      for (const name of ['priority_ar_open_items', 'priority_customer_receipts_cheques']) {
        const tool = tools.find((t) => t.name === name);
        expect(tool, `${name} should be registered`).toBeDefined();
        expect(tool?.annotations?.readOnlyHint).toBe(true);
        expect(tool?.annotations?.destructiveHint).toBe(false);
        const def = TOOL_DEFINITIONS.find((d) => d.name === name);
        expect(def).toMatchObject({
          name,
          domain: 'debts',
          mode: 'read',
          implementation: 'implemented',
        });
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});
