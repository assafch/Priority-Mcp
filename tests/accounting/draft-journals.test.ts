import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PriorityClient } from '../../src/client/priority-client.js';
import type { Config } from '../../src/config.js';
import { loadConfig } from '../../src/config.js';
import { recordWriteIntent } from '../../src/lib/accounting/attempts.js';
import { loadAccountingConfig } from '../../src/lib/accounting/config.js';
import { createLogger } from '../../src/logger.js';
import { runJeDiscard } from '../../src/services/accounting/je-discard.js';
import { runJeDraft } from '../../src/services/accounting/je-draft.js';
import { SYNTHETIC_WORLD } from './world.js';

const tempDirs: string[] = [];
function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acct-p2-je-'));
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
  extraAcctEnv: NodeJS.ProcessEnv = {},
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
        ...extraAcctEnv,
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

describe('acct_je_draft & acct_je_discard (transfers, ERECONNUM lock, deposits, reversal, dual-format legacy, discard)', () => {
  it('enforces one transfer = one journal (0 P&L lines, wait-for-counterpart, opposite-leg already-done)', async () => {
    const stateDir = makeStateDir();
    const storedJes: Array<Record<string, unknown>> = [];

    const { client, config, mutations } = makeHarness(stateDir, (method, url, body) => {
      if (url.includes('/ACCDATES?')) {
        return jsonResp({
          value: [{ FROMDATE: '2026-04-01', TODATE: '2026-04-30', OPENFLAG: 'Y' }],
        });
      }
      if (url.includes('/BANKLINESA?')) {
        return jsonResp({ value: [{ CASHNAME: 'CASH01', BPNUM: 4, KLINE: 1, ERECONNUM: 0 }] });
      }
      if (url.includes('/ACCOUNTS?')) {
        return jsonResp({
          value: [
            { ACCNAME: SYNTHETIC_WORLD.accounts.bankA, CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA },
            { ACCNAME: SYNTHETIC_WORLD.accounts.bankB, CASHNAME: SYNTHETIC_WORLD.cashbooks.bankB },
            { ACCNAME: SYNTHETIC_WORLD.accounts.expense, CASHNAME: null },
          ],
        });
      }
      if (method === 'GET' && url.includes('/FNCITEMS_SUBFORM')) {
        const je = storedJes[0];
        return jsonResp({ value: (je?.FNCITEMS_SUBFORM as unknown[]) ?? [] });
      }
      if (method === 'GET' && url.includes('/FNCTRANS?')) {
        return jsonResp({ value: storedJes });
      }
      if (method === 'POST' && url.endsWith('/FNCTRANS')) {
        const b = body as Record<string, unknown>;
        const created = {
          ...b,
          FNCNUM: SYNTHETIC_WORLD.drafts.je1,
          FINAL: null,
          SUMDEBIT: 1000.0,
          SUMCREDIT: 1000.0,
        };
        storedJes.push(created);
        return jsonResp(created, 201);
      }
      return jsonResp({ value: [] });
    });

    try {
      // 1. One-sided transfer -> wait-for-counterpart
      const oneSided = await runJeDraft(
        client,
        config,
        {
          mode: 'transfer',
          balDate: '2026-04-15',
          details: 'Bank transfer',
          transfer: {
            fromLeg: { cashName: SYNTHETIC_WORLD.cashbooks.bankA, bankPage: '4', kline: 1 },
            counterpartMissing: true,
          },
          lines: [
            { accName: SYNTHETIC_WORLD.accounts.bankB, debit: '1000.00', credit: '0.00' },
            { accName: SYNTHETIC_WORLD.accounts.bankA, debit: '0.00', credit: '1000.00' },
          ],
          dryRun: false,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(oneSided.status).toBe('refused');
      expect(oneSided.nextAction).toBe('wait-for-counterpart');
      expect(oneSided.refusal?.code).toBe('COUNTERPART_MISSING');

      // 2. P&L account inside transfer -> refused TRANSFER_NON_CASH_ACCOUNT
      const pnlBad = await runJeDraft(
        client,
        config,
        {
          mode: 'transfer',
          balDate: '2026-04-15',
          details: 'Bank transfer',
          transfer: {
            fromLeg: { cashName: SYNTHETIC_WORLD.cashbooks.bankA, bankPage: '4', kline: 1 },
            toLeg: { cashName: SYNTHETIC_WORLD.cashbooks.bankB, bankPage: '4', kline: 2 },
          },
          lines: [
            { accName: SYNTHETIC_WORLD.accounts.expense, debit: '1000.00', credit: '0.00' },
            { accName: SYNTHETIC_WORLD.accounts.bankA, debit: '0.00', credit: '1000.00' },
          ],
          dryRun: false,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(pnlBad.status).toBe('refused');
      expect(pnlBad.refusal?.code).toBe('TRANSFER_NON_CASH_ACCOUNT');

      // 3. Valid inter-bank transfer creates ONE journal with XF 16-char FNCREF + BOOKNUM + BOOKNUM2
      const created = await runJeDraft(
        client,
        config,
        {
          mode: 'transfer',
          balDate: '2026-04-15',
          details: 'Bank transfer',
          transfer: {
            fromLeg: { cashName: SYNTHETIC_WORLD.cashbooks.bankA, bankPage: '4', kline: 1 },
            toLeg: { cashName: SYNTHETIC_WORLD.cashbooks.bankB, bankPage: '4', kline: 2 },
          },
          lines: [
            { accName: SYNTHETIC_WORLD.accounts.bankB, debit: '1000.00', credit: '0.00' },
            { accName: SYNTHETIC_WORLD.accounts.bankA, debit: '0.00', credit: '1000.00' },
          ],
          dryRun: false,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(created.status).toBe('done');
      expect(String(created.fncRef)).toMatch(/^XF[A-Z2-7]{14}$/);
      expect(mutations).toHaveLength(1);

      // 4. Calling from the OPPOSITE leg order (B -> A) finds the existing journal -> already-done!
      const opposite = await runJeDraft(
        client,
        config,
        {
          mode: 'transfer',
          balDate: '2026-04-15',
          details: 'Bank transfer',
          transfer: {
            fromLeg: { cashName: SYNTHETIC_WORLD.cashbooks.bankB, bankPage: '4', kline: 2 },
            toLeg: { cashName: SYNTHETIC_WORLD.cashbooks.bankA, bankPage: '4', kline: 1 },
          },
          lines: [
            { accName: SYNTHETIC_WORLD.accounts.bankB, debit: '1000.00', credit: '0.00' },
            { accName: SYNTHETIC_WORLD.accounts.bankA, debit: '0.00', credit: '1000.00' },
          ],
          dryRun: false,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(opposite.status).toBe('already-done');
      expect(mutations).toHaveLength(1);
    } finally {
      client.close();
    }
  });

  it('blocks ERECONNUM>0 bank lines, physical cheque deposits, reserved pattern העב, and recognizes legacy BL: duplicates', async () => {
    const stateDir = makeStateDir();
    const { client, config } = makeHarness(
      stateDir,
      (_m, url) => {
        if (url.includes('/ACCDATES?')) {
          return jsonResp({
            value: [{ FROMDATE: '2026-04-01', TODATE: '2026-04-30', OPENFLAG: 'Y' }],
          });
        }
        if (url.includes('/BANKLINESA?') && url.includes('KLINE eq 9')) {
          return jsonResp({ value: [{ CASHNAME: 'CASH01', BPNUM: 4, KLINE: 9, ERECONNUM: 88 }] });
        }
        if (url.includes('/BANKLINESA?')) {
          return jsonResp({ value: [{ CASHNAME: 'CASH01', BPNUM: 4, KLINE: 7, ERECONNUM: 0 }] });
        }
        if (url.includes('/FNCTRANS?') && url.includes('BL:C01:260415:7')) {
          return jsonResp({
            value: [
              {
                FNCNUM: '2600055',
                FNCREF: 'BL:C01:260415:7',
                FINAL: 'Y',
                SUMDEBIT: 120.0,
              },
            ],
          });
        }
        return jsonResp({ value: [] });
      },
      { PRIORITY_ACCOUNTING_LEGACY_BANK_REF: 'true' },
    );

    try {
      // ERECONNUM > 0 -> bankLineLocked
      const locked = await runJeDraft(
        client,
        config,
        {
          mode: 'local',
          balDate: '2026-04-15',
          details: 'Expense',
          bankLine: { cashName: SYNTHETIC_WORLD.cashbooks.bankA, bankPage: '4', kline: 9 },
          lines: [
            { accName: SYNTHETIC_WORLD.accounts.expense, debit: '100.00', credit: '0.00' },
            { accName: SYNTHETIC_WORLD.accounts.bankA, debit: '0.00', credit: '100.00' },
          ],
          dryRun: true,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(locked.status).toBe('refused');
      expect(locked.bankLineLocked).toBe(true);
      expect(locked.refusal?.code).toBe('BANK_LINE_RECONCILED');

      // Physical cheque deposit -> DEPOSIT_PROGRAM_UNKNOWN
      const chequeDep = await runJeDraft(
        client,
        config,
        {
          mode: 'deposit',
          balDate: '2026-04-15',
          details: 'Cheque deposit',
          deposit: {
            clearingCashName: SYNTHETIC_WORLD.cashbooks.bankB,
            targetBankCashName: SYNTHETIC_WORLD.cashbooks.bankA,
            settlementRef: 'DEP-1',
            isPhysicalCheque: true,
          },
          lines: [
            { accName: SYNTHETIC_WORLD.accounts.bankA, debit: '500.00', credit: '0.00' },
            { accName: SYNTHETIC_WORLD.accounts.clearing, debit: '0.00', credit: '500.00' },
          ],
          dryRun: true,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(chequeDep.status).toBe('refused');
      expect(chequeDep.refusal?.code).toBe('DEPOSIT_PROGRAM_UNKNOWN');

      // Reserved pattern העב -> RESERVED_PATTERN
      const reservedPat = await runJeDraft(
        client,
        config,
        {
          mode: 'local',
          balDate: '2026-04-15',
          pattern: 'העב',
          details: 'Test',
          explicitRef: 'REF01',
          lines: [
            { accName: SYNTHETIC_WORLD.accounts.expense, debit: '50.00', credit: '0.00' },
            { accName: SYNTHETIC_WORLD.accounts.bankA, debit: '0.00', credit: '50.00' },
          ],
          dryRun: true,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(reservedPat.status).toBe('refused');
      expect(reservedPat.refusal?.code).toBe('RESERVED_PATTERN');

      // Dual-format legacy BL:C01:260415:7 match -> already-done
      const legacyDup = await runJeDraft(
        client,
        config,
        {
          mode: 'local',
          balDate: '2026-04-15',
          details: 'Legacy dup test',
          bankLine: {
            cashName: SYNTHETIC_WORLD.cashbooks.bankA,
            bankPage: '4',
            kline: 7,
            valueDate: '2026-04-15',
            legacyShortCash: 'C01',
          },
          lines: [
            { accName: SYNTHETIC_WORLD.accounts.expense, debit: '120.00', credit: '0.00' },
            { accName: SYNTHETIC_WORLD.accounts.bankA, debit: '0.00', credit: '120.00' },
          ],
          dryRun: true,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(legacyDup.status).toBe('already-done');
      expect(legacyDup.existingFncnum).toBe('2600055');
    } finally {
      client.close();
    }
  });

  it('acct_je_discard refuses permanent entries and in-flight post quarantines, and deletes verified temporary drafts', async () => {
    const stateDir = makeStateDir();
    let draftExists = true;
    const { client, config } = makeHarness(stateDir, (method, url) => {
      if (method === 'GET' && url.includes('/FNCTRANS?')) {
        return jsonResp({
          value: draftExists
            ? [
                {
                  FNCNUM: SYNTHETIC_WORLD.drafts.je1,
                  FNCREF: 'REF001',
                  FINAL: null,
                  SUMDEBIT: 300.0,
                },
              ]
            : [],
        });
      }
      if (method === 'DELETE' && url.includes(`/FNCTRANS('${SYNTHETIC_WORLD.drafts.je1}')`)) {
        draftExists = false;
        return new Response(null, { status: 204 });
      }
      return jsonResp({ value: [] });
    });

    try {
      // Permanent JE refused
      const perm = await runJeDiscard(
        client,
        config,
        { fncnum: '2600123', expectedFncRef: 'REF001', expectedTotal: '300.00', dryRun: false },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(perm.status).toBe('refused');
      expect(perm.refusal?.code).toBe('PERMANENT_JE_CANNOT_DISCARD');

      // Active post quarantine blocks discard
      const stateDir2 = makeStateDir();
      recordWriteIntent(stateDir2, {
        scopeKey: `${SYNTHETIC_WORLD.company}:acct_je_post:${SYNTHETIC_WORLD.drafts.je1}`,
        tool: 'acct_je_post',
        subject: SYNTHETIC_WORLD.drafts.je1,
      });
      const inFlight = await runJeDiscard(
        client,
        config,
        {
          fncnum: SYNTHETIC_WORLD.drafts.je1,
          expectedFncRef: 'REF001',
          expectedTotal: '300.00',
          dryRun: false,
        },
        { stateDir: stateDir2, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(inFlight.status).toBe('refused');
      expect(inFlight.refusal?.code).toBe('POST_IN_FLIGHT');

      // Clean discard succeeds and verifies deletion
      const deleted = await runJeDiscard(
        client,
        config,
        {
          fncnum: SYNTHETIC_WORLD.drafts.je1,
          expectedFncRef: 'REF001',
          expectedTotal: '300.00',
          dryRun: false,
        },
        { stateDir, companyScope: SYNTHETIC_WORLD.company },
      );
      expect(deleted.status).toBe('done');
      expect(deleted.verified).toBe(true);
    } finally {
      client.close();
    }
  });
});
