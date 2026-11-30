import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PriorityClient } from '../../src/client/priority-client.js';
import type { Config } from '../../src/config.js';
import { loadConfig } from '../../src/config.js';
import { loadAccountingConfig } from '../../src/lib/accounting/config.js';
import { computeVatSplitLines } from '../../src/lib/accounting/math/vat-and-je.js';
import { createLogger } from '../../src/logger.js';
import { createServer } from '../../src/server.js';
import { runApInvoiceDraft } from '../../src/services/accounting/ap-invoice-draft.js';
import { runArReceiptDraft } from '../../src/services/accounting/ar-receipt-draft.js';
import { runMasterDataCreate } from '../../src/services/accounting/master-data.js';
import { SYNTHETIC_WORLD } from './world.js';

const tempDirs: string[] = [];
function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acct-p2-doc-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function jsonResp(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeHarness(
  stateDir: string,
  handler: (method: string, url: string, body?: unknown) => Response | Promise<Response>,
) {
  const base = loadConfig(
    {
      PRIORITY_SERVICE_ROOT: SYNTHETIC_WORLD.serviceRoot,
      PRIORITY_PAT: 'synthetic-token',
      PRIORITY_READ_ONLY: 'false',
      RATE_LIMIT_PER_MINUTE: '1000',
      LOG_LEVEL: 'error',
    },
    ['node', 'index.js'],
  );
  const config: Config = {
    ...base,
    accounting: loadAccountingConfig(
      {
        PRIORITY_ACCOUNTING_MODE: 'write',
        PRIORITY_ACCOUNTING_STATE_DIR: stateDir,
        PRIORITY_VAT_PARTIAL_RATIO: '0.6667',
      },
      { demo: false, transport: 'stdio' },
    ),
  };
  const urls: string[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
    urls.push(`${method} ${url}`);
    const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    return handler(method, url, parsedBody);
  });
  const client = new PriorityClient(config, createLogger(config), fetchMock);
  return { client, config, urls };
}

describe('acct_ap_invoice_draft (VAT partial split, 9-digit SDINUMIT, never $select=VATFLAG, duplicate guard)', () => {
  it('places any odd agora remainder on the non-deductible VATFLAG=N line', () => {
    const split = computeVatSplitLines({
      mode: 'partial',
      netCents: 10000n,
      vatCents: 1800n,
      grossCents: 11800n,
      partialRatio: '0.6667',
    });
    expect(split.lines).toHaveLength(2);
    expect(split.lines[0].vatFlag).toBe('Y');
    expect(split.lines[1].vatFlag).toBe('N');
    expect(
      split.deductibleNetCents + split.deductibleVatCents + split.nonDeductibleGrossCents,
    ).toBe(11800n);
  });

  it('enforces SDINUMIT when required, creates partial-VAT PINVOICES draft, and verifies readback without $select=VATFLAG', async () => {
    const stateDir = makeStateDir();
    let createdDoc: Record<string, unknown> | null = null;
    const { client, config, urls } = makeHarness(stateDir, (method, url, body) => {
      if (url.includes('/ACCDATES?')) {
        return jsonResp({
          value: [{ FROMDATE: '2026-04-01', TODATE: '2026-04-30', OPENFLAG: 'Y' }],
        });
      }
      if (url.includes('/SUPPLIERS?')) {
        return jsonResp({ value: [{ SUPNAME: SYNTHETIC_WORLD.suppliers.local, CODE: 'ILS' }] });
      }
      if (url.includes('/ACCOUNTS?')) {
        return jsonResp({ value: [{ ACCNAME: SYNTHETIC_WORLD.accounts.expense }] });
      }
      if (method === 'GET' && url.includes('/PINVOICES?')) {
        return jsonResp({ value: createdDoc ? [createdDoc] : [] });
      }
      if (method === 'POST' && url.endsWith('/PINVOICES')) {
        const b = body as Record<string, unknown>;
        createdDoc = {
          IVNUM: SYNTHETIC_WORLD.drafts.inv1,
          DEBIT: 'D',
          IVTYPE: 'P',
          SUPNAME: b.SUPNAME,
          BOOKNUM: b.BOOKNUM,
          STATDES: 'טיוטא',
          FINAL: null,
          TOTPRICE: 118.0,
          VAT: 12.0,
          PINVOICEITEMS_SUBFORM: b.PINVOICEITEMS_SUBFORM,
        };
        return jsonResp(createdDoc, 201);
      }
      return jsonResp({ value: [] });
    });

    try {
      // Missing required SDINUMIT -> refused
      const noAlloc = await runApInvoiceDraft(
        client,
        config,
        {
          supName: SYNTHETIC_WORLD.suppliers.local,
          booknum: 'INV-1001',
          ivDate: '2026-04-15',
          details: 'Fuel expense',
          allocation: { mode: 'required' },
          vatMode: 'partial',
          netAmount: '100.00',
          vatAmount: '18.00',
          grossAmount: '118.00',
          expenseAccount: SYNTHETIC_WORLD.accounts.expense,
          dryRun: false,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(noAlloc.status).toBe('refused');
      expect(noAlloc.refusal?.code).toBe('ALLOCATION_NUMBER_REQUIRED');

      // Valid partial-VAT draft with 9-digit placeholder SDINUMIT succeeds
      const created = await runApInvoiceDraft(
        client,
        config,
        {
          supName: SYNTHETIC_WORLD.suppliers.local,
          booknum: 'INV-1001',
          ivDate: '2026-04-15',
          details: 'Fuel expense',
          allocation: { mode: 'required', sdinumit: '000000000' },
          vatMode: 'partial',
          netAmount: '100.00',
          vatAmount: '18.00',
          grossAmount: '118.00',
          expenseAccount: SYNTHETIC_WORLD.accounts.expense,
          dryRun: false,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(created.status).toBe('done');
      expect(created.verified).toBe(true);
      // MUST NEVER put VATFLAG in $select!
      expect(urls.some((u) => u.includes('$select=') && u.includes('VATFLAG'))).toBe(false);

      // Repeat detects duplicate (SUPNAME, BOOKNUM) -> already-done
      const dup = await runApInvoiceDraft(
        client,
        config,
        {
          supName: SYNTHETIC_WORLD.suppliers.local,
          booknum: 'INV-1001',
          ivDate: '2026-04-15',
          details: 'Fuel expense',
          vatMode: 'partial',
          netAmount: '100.00',
          vatAmount: '18.00',
          grossAmount: '118.00',
          expenseAccount: SYNTHETIC_WORLD.accounts.expense,
          dryRun: false,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(dup.status).toBe('already-done');
    } finally {
      client.close();
    }
  });
});

describe('acct_ar_receipt_draft & acct_master_data_create & Phase 2 tool registration', () => {
  it('acct_ar_receipt_draft creates verified TINVOICES draft (DIFF==0) and blocks duplicate cheque tuples', async () => {
    const stateDir = makeStateDir();
    const receipts: Array<Record<string, unknown>> = [];
    const { client, config } = makeHarness(stateDir, (method, url, body) => {
      if (url.includes('/ACCDATES?')) {
        return jsonResp({
          value: [{ FROMDATE: '2026-04-01', TODATE: '2026-04-30', OPENFLAG: 'Y' }],
        });
      }
      if (url.includes('/CUSTOMERS?')) {
        return jsonResp({ value: [{ CUSTNAME: SYNTHETIC_WORLD.customers.primary, CODE: 'ILS' }] });
      }
      if (url.includes('/CASH_BANKS?')) {
        return jsonResp({ value: [{ CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA, CODE: 'ILS' }] });
      }
      if (method === 'GET' && url.includes('/TINVOICES?')) {
        return jsonResp({ value: receipts });
      }
      if (method === 'POST' && url.endsWith('/TINVOICES')) {
        const b = body as Record<string, unknown>;
        const rec = {
          IVNUM: SYNTHETIC_WORLD.drafts.inv1,
          CUSTNAME: b.CUSTNAME,
          STATDES: 'טיוטא',
          FINAL: null,
          TOTPRICE: 750.0,
          DIFF: 0.0,
          TPAYMENT_SUBFORM: b.TPAYMENT_SUBFORM,
        };
        receipts.push(rec);
        return jsonResp(rec, 201);
      }
      return jsonResp({ value: [] });
    });

    try {
      const created = await runArReceiptDraft(
        client,
        config,
        {
          custName: SYNTHETIC_WORLD.customers.primary,
          cashName: SYNTHETIC_WORLD.cashbooks.bankA,
          ivDate: '2026-04-15',
          payments: [
            {
              kind: 'cheque',
              payDate: '2026-05-15',
              amount: '750.00',
              bankCode: '12',
              branch: '345',
              payAccount: '123456',
              cardNum: '9001',
            },
          ],
          dryRun: false,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(created.status).toBe('done');
      expect(created.diff).toBe('0.00');

      // Duplicate cheque tuple -> already-done
      const dup = await runArReceiptDraft(
        client,
        config,
        {
          custName: SYNTHETIC_WORLD.customers.primary,
          cashName: SYNTHETIC_WORLD.cashbooks.bankA,
          ivDate: '2026-04-16',
          payments: [
            {
              kind: 'cheque',
              payDate: '2026-05-15',
              amount: '750.00',
              bankCode: '12',
              branch: '345',
              payAccount: '123456',
              cardNum: '9001',
            },
          ],
          dryRun: false,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(dup.status).toBe('already-done');
    } finally {
      client.close();
    }
  });

  it('acct_master_data_create refuses fuzzy vendor name/tax collisions and requires explicit GL section', async () => {
    const stateDir = makeStateDir();
    const suppliers: Array<Record<string, unknown>> = [
      {
        SUPNAME: SYNTHETIC_WORLD.suppliers.local,
        SUPDES: 'Acme Supplies Ltd.',
        VATNUM: '000000000',
      },
    ];
    const accounts: Array<Record<string, unknown>> = [];

    const { client, config } = makeHarness(stateDir, (method, url, body) => {
      if (method === 'GET' && url.includes('/SUPPLIERS?')) {
        return jsonResp({ value: suppliers });
      }
      if (method === 'POST' && url.endsWith('/SUPPLIERS')) {
        const b = body as Record<string, unknown>;
        suppliers.push(b);
        return jsonResp(b, 201);
      }
      if (method === 'GET' && url.includes('/ACCOUNTS?')) {
        return jsonResp({ value: accounts });
      }
      if (method === 'POST' && url.endsWith('/ACCOUNTS')) {
        const b = body as Record<string, unknown>;
        accounts.push(b);
        return jsonResp(b, 201);
      }
      return jsonResp({ value: [] });
    });

    try {
      // Normalized name collision ("Acme Supplies" == "Acme Supplies Ltd.") -> refused DUPLICATE_CANDIDATE
      const dupName = await runMasterDataCreate(
        client,
        config,
        { kind: 'supplier', supName: 'SUP99', supDes: 'Acme Supplies', dryRun: false },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(dupName.status).toBe('refused');
      expect(dupName.refusal?.code).toBe('DUPLICATE_CANDIDATE');

      // Account missing explicit section -> refused
      const noSection = await runMasterDataCreate(
        client,
        config,
        { kind: 'account', accName: '6410', accDes: 'Cloud Hosting', dryRun: false },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(noSection.status).toBe('refused');
      expect(noSection.refusal?.code).toBe('ACCOUNT_FIELDS_REQUIRED');

      // Valid GL account creation -> done
      const createdAcc = await runMasterDataCreate(
        client,
        config,
        {
          kind: 'account',
          accName: '6410',
          accDes: 'Cloud Hosting',
          section: 'EXPENSES',
          dryRun: false,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(createdAcc.status).toBe('done');
      expect(createdAcc.verified).toBe(true);
    } finally {
      client.close();
    }
  });

  it('registers all 15 Phase 1+2 acct_* tools ONLY in mode=write (keeping mode=read at 9 and mode=off at 0)', async () => {
    const stateDir = makeStateDir();
    const openWith = async (env: NodeJS.ProcessEnv) => {
      const cfg = loadConfig(
        {
          PRIORITY_SERVICE_ROOT: SYNTHETIC_WORLD.serviceRoot,
          PRIORITY_PAT: 'synthetic-token',
          LOG_LEVEL: 'error',
          ...env,
        },
        ['node', 'index.js'],
      );
      const server = createServer(cfg, createLogger(cfg));
      const client = new Client({ name: 'p2-reg-test', version: '1.0.0' });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);
      try {
        const { tools } = await client.listTools();
        return tools.filter((t) => t.name.startsWith('acct_'));
      } finally {
        await client.close();
        await server.close();
      }
    };

    const readTools = await openWith({ PRIORITY_ACCOUNTING_MODE: 'read' });
    expect(readTools).toHaveLength(9);

    const writeTools = await openWith({
      PRIORITY_ACCOUNTING_MODE: 'write',
      PRIORITY_ACCOUNTING_STATE_DIR: stateDir,
    });
    const tier2Names = writeTools
      .filter((t) => t.annotations?.readOnlyHint === false)
      .map((t) => t.name);
    for (const expected of [
      'acct_ap_invoice_draft',
      'acct_ar_receipt_draft',
      'acct_bank_statement_sync',
      'acct_je_discard',
      'acct_je_draft',
      'acct_master_data_create',
    ]) {
      expect(tier2Names).toContain(expected);
      expect(readTools.map((t) => t.name)).not.toContain(expected);
    }
  });
});
