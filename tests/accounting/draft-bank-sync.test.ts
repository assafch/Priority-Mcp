import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PriorityClient } from '../../src/client/priority-client.js';
import type { Config } from '../../src/config.js';
import { loadConfig } from '../../src/config.js';
import { loadAccountingConfig } from '../../src/lib/accounting/config.js';
import { createLogger } from '../../src/logger.js';
import { runBankStatementSync } from '../../src/services/accounting/bank-sync.js';
import { SYNTHETIC_WORLD } from './world.js';

const tempDirs: string[] = [];
function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acct-p2-bank-'));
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
      },
      { demo: false, transport: 'stdio' },
    ),
  };
  const mutations: Array<{ method: string; url: string; body?: unknown }> = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
    const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    if (method !== 'GET') mutations.push({ method, url, body: parsedBody });
    return handler(method, url, parsedBody);
  });
  const client = new PriorityClient(config, createLogger(config), fetchMock);
  return { client, config, mutations };
}

describe('acct_bank_statement_sync (equation, chain, reconciled open-month append, closed-month block, cards)', () => {
  it('appends a new line to the latest OPEN monthly page even when an earlier line has ERECONNUM>0, and blocks modifying the reconciled line', async () => {
    const stateDir = makeStateDir();
    let closeBal = 1200.0;
    const lines = [
      {
        KLINE: 1,
        CURDATE: '2026-04-05T00:00:00Z',
        DEBIT: 0,
        CREDIT: 200.0,
        REF: 'R1',
        ERECONNUM: 77, // already reconciled!
      },
    ];

    const { client, config, mutations } = makeHarness(stateDir, (method, url, body) => {
      if (url.includes('/ACCDATES?')) {
        return jsonResp({
          value: [{ FROMDATE: '2026-04-01', TODATE: '2026-04-30', OPENFLAG: 'Y' }],
        });
      }
      if (url.includes('/CASH_BANKS?')) {
        return jsonResp({
          value: [{ CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA, CASH: 11, CODE: 'ILS' }],
        });
      }
      if (method === 'GET' && url.includes('/BANKLINES_SUBFORM')) {
        return jsonResp({ value: lines });
      }
      if (method === 'GET' && url.includes('/BANKPAGES?')) {
        return jsonResp({
          value: [
            {
              BPYEAR: '2026',
              CASH: 11,
              BPNUM: 4,
              BPNUMA: '260430',
              CURDATE: '2026-04-30T00:00:00Z',
              OPENBAL: 1000.0,
              CLOSEBAL: closeBal,
            },
          ],
        });
      }
      if (method === 'POST' && url.includes('/BANKLINES_SUBFORM')) {
        const b = body as Record<string, unknown>;
        lines.push({
          KLINE: lines.length + 1,
          CURDATE: String(b.CURDATE),
          DEBIT: Number(b.DEBIT ?? 0),
          CREDIT: Number(b.CREDIT ?? 0),
          REF: String(b.REF ?? ''),
          ERECONNUM: 0,
        });
        return jsonResp(lines[lines.length - 1], 201);
      }
      if (method === 'PATCH' && url.includes('/BANKPAGES(')) {
        closeBal = Number((body as { CLOSEBAL: number }).CLOSEBAL);
        return jsonResp({ CLOSEBAL: closeBal });
      }
      return jsonResp({ value: [] });
    });

    try {
      // 1. Altering the reconciled row -> REFUSED (RECONCILED_LINE_PROTECTED)
      const altered = await runBankStatementSync(
        client,
        config,
        {
          cashName: SYNTHETIC_WORLD.cashbooks.bankA,
          bpYear: '2026',
          bpNumA: '260430',
          curDate: '2026-04-30',
          openBal: '1000.00',
          closeBal: '1300.00',
          lines: [{ curDate: '2026-04-05', debit: '0.00', credit: '300.00', ref: 'R1' }],
          dryRun: false,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(altered.status).toBe('refused');
      expect(altered.refusal?.code).toBe('RECONCILED_LINE_PROTECTED');
      expect(mutations).toHaveLength(0);

      // 2. Preserving the reconciled row verbatim + appending new line on open monthly page -> DONE!
      const appended = await runBankStatementSync(
        client,
        config,
        {
          cashName: SYNTHETIC_WORLD.cashbooks.bankA,
          bpYear: '2026',
          bpNumA: '260430',
          curDate: '2026-04-30',
          openBal: '1000.00',
          closeBal: '1150.00',
          lines: [
            { curDate: '2026-04-05', debit: '0.00', credit: '200.00', ref: 'R1' },
            {
              curDate: '2026-04-12',
              debit: '50.00',
              credit: '0.00',
              ref: 'R2',
              details: 'Bank fee',
            },
          ],
          dryRun: false,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(appended.status).toBe('done');
      expect(appended.verified).toBe(true);
      expect(mutations.map((m) => m.method)).toEqual(['POST', 'PATCH']);

      // 3. Repeat returns already-done with 0 additional mutations
      const repeat = await runBankStatementSync(
        client,
        config,
        {
          cashName: SYNTHETIC_WORLD.cashbooks.bankA,
          bpYear: '2026',
          bpNumA: '260430',
          curDate: '2026-04-30',
          openBal: '1000.00',
          closeBal: '1150.00',
          lines: [
            { curDate: '2026-04-05', debit: '0.00', credit: '200.00', ref: 'R1' },
            {
              curDate: '2026-04-12',
              debit: '50.00',
              credit: '0.00',
              ref: 'R2',
              details: 'Bank fee',
            },
          ],
          dryRun: false,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(repeat.status).toBe('already-done');
      expect(mutations).toHaveLength(2);
    } finally {
      client.close();
    }
  });

  it('blocks LATE_LINE_CLOSED_MONTH on closed reconciled pages, NOT_LATEST_PAGE, CHAIN_CONTINUITY_BROKEN, and card settlementGate mismatches', async () => {
    const stateDir = makeStateDir();
    const { client, config } = makeHarness(stateDir, (_m, url) => {
      if (url.includes('/ACCDATES?')) {
        return jsonResp({
          value: [
            { FROMDATE: '2026-03-01', TODATE: '2026-03-31', CLOSED: 'Y' },
            { FROMDATE: '2026-04-01', TODATE: '2026-04-30', OPENFLAG: 'Y' },
          ],
        });
      }
      if (url.includes('/CASH_BANKS?')) {
        return jsonResp({
          value: [
            { CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA, CASH: 11, CODE: 'ILS' },
            { CASHNAME: SYNTHETIC_WORLD.cashbooks.cardA, CASH: 12, CODE: 'ILS' },
          ],
        });
      }
      if (url.includes('/BANKLINES_SUBFORM')) {
        return jsonResp({
          value: [
            { KLINE: 1, CURDATE: '2026-03-10T00:00:00Z', DEBIT: 0, CREDIT: 100.0, ERECONNUM: 5 },
          ],
        });
      }
      if (url.includes('/BANKPAGES?') && url.includes(SYNTHETIC_WORLD.cashbooks.bankA)) {
        return jsonResp({
          value: [
            {
              BPYEAR: '2026',
              CASH: 11,
              BPNUM: 3,
              BPNUMA: '260331',
              CURDATE: '2026-03-31T00:00:00Z',
              OPENBAL: 0.0,
              CLOSEBAL: 100.0,
            },
          ],
        });
      }
      return jsonResp({ value: [] });
    });

    try {
      // Closed month + reconciled row -> LATE_LINE_CLOSED_MONTH
      const late = await runBankStatementSync(
        client,
        config,
        {
          cashName: SYNTHETIC_WORLD.cashbooks.bankA,
          bpYear: '2026',
          bpNumA: '260331',
          curDate: '2026-03-31',
          openBal: '0.00',
          closeBal: '150.00',
          lines: [
            { curDate: '2026-03-10', debit: '0.00', credit: '100.00' },
            { curDate: '2026-03-29', debit: '0.00', credit: '50.00' },
          ],
          dryRun: true,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(late.status).toBe('refused');
      expect(late.refusal?.code).toBe('LATE_LINE_CLOSED_MONTH');

      // New bank page breaking balance chain (OPENBAL 99 != prev CLOSEBAL 100) -> CHAIN_CONTINUITY_BROKEN
      const brokenChain = await runBankStatementSync(
        client,
        config,
        {
          cashName: SYNTHETIC_WORLD.cashbooks.bankA,
          bpYear: '2026',
          bpNumA: '260430',
          curDate: '2026-04-30',
          openBal: '99.00',
          closeBal: '199.00',
          lines: [{ curDate: '2026-04-02', debit: '0.00', credit: '100.00' }],
          dryRun: true,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(brokenChain.status).toBe('refused');
      expect(brokenChain.refusal?.code).toBe('CHAIN_CONTINUITY_BROKEN');

      // Credit card non-zero openBal -> CARD_OPENBAL_NONZERO
      const cardOpen = await runBankStatementSync(
        client,
        config,
        {
          cashName: SYNTHETIC_WORLD.cashbooks.cardA,
          bpYear: '2026',
          bpNumA: '260410',
          curDate: '2026-04-10',
          openBal: '10.00',
          closeBal: '-90.00',
          isCreditCard: true,
          lines: [{ curDate: '2026-04-02', debit: '100.00', credit: '0.00' }],
          dryRun: true,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(cardOpen.status).toBe('refused');
      expect(cardOpen.refusal?.code).toBe('CARD_OPENBAL_NONZERO');

      // Credit card settlementGate mismatch -> SETTLEMENT_GATE_MISMATCH
      const gateBad = await runBankStatementSync(
        client,
        config,
        {
          cashName: SYNTHETIC_WORLD.cashbooks.cardA,
          bpYear: '2026',
          bpNumA: '260410',
          curDate: '2026-04-10',
          openBal: '0.00',
          closeBal: '-250.00',
          isCreditCard: true,
          settlementGate: { bankSettlementTotal: '260.00', bankDebitLinesCount: 2 },
          lines: [{ curDate: '2026-04-02', debit: '250.00', credit: '0.00' }],
          dryRun: true,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(gateBad.status).toBe('refused');
      expect(gateBad.refusal?.code).toBe('SETTLEMENT_GATE_MISMATCH');
    } finally {
      client.close();
    }
  });
});
