import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PriorityClient } from '../../src/client/priority-client.js';
import type { Config } from '../../src/config.js';
import { loadConfig } from '../../src/config.js';
import { recordWriteIntent } from '../../src/lib/accounting/attempts.js';
import { loadAccountingConfig } from '../../src/lib/accounting/config.js';
import {
  MAX_ACCOUNTING_RESULT_CHARS,
  serializeAccountingOutcome,
} from '../../src/lib/accounting/serializer.js';
import { createLogger } from '../../src/logger.js';
import { runBankSnapshot } from '../../src/services/accounting/bank-snapshot.js';
import { runJournalFind } from '../../src/services/accounting/journals-read.js';
import { runAccountLedger } from '../../src/services/accounting/ledger.js';
import { runPeriodStatus } from '../../src/services/accounting/periods.js';
import { runAccountingReadiness } from '../../src/services/accounting/readiness.js';
import { runReferenceData } from '../../src/services/accounting/reference.js';
import { SYNTHETIC_WORLD } from './world.js';

const tempDirs: string[] = [];
function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acct-p1-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeClient(
  handler: (url: string) => Response | Promise<Response>,
  stateDir?: string,
): { client: PriorityClient; config: Config; urls: string[] } {
  const urls: string[] = [];
  const base = loadConfig(
    {
      PRIORITY_SERVICE_ROOT: SYNTHETIC_WORLD.serviceRoot,
      PRIORITY_PAT: 'synthetic-token',
      RATE_LIMIT_PER_MINUTE: '1000',
      LOG_LEVEL: 'error',
    },
    ['node', 'index.js'],
  );
  const config: Config = {
    ...base,
    accounting: loadAccountingConfig(
      {
        PRIORITY_ACCOUNTING_MODE: 'read',
        ...(stateDir ? { PRIORITY_ACCOUNTING_STATE_DIR: stateDir } : {}),
      },
      { demo: false, transport: 'stdio' },
    ),
  };
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') {
      throw new Error(`Read tool attempted mutating method ${init.method}`);
    }
    const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
    urls.push(url);
    return handler(url);
  });
  return {
    client: new PriorityClient(config, createLogger(config), fetchMock),
    config,
    urls,
  };
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('acct_readiness, acct_period_status, and acct_reference_data', () => {
  it('acct_readiness classifies FORMLIMITED off vs available vs absent, reads metadata maxLength, and lists active quarantines', async () => {
    const stateDir = makeStateDir();
    recordWriteIntent(stateDir, {
      scopeKey: `${SYNTHETIC_WORLD.company}:acct_je_post:${SYNTHETIC_WORLD.drafts.je1}`,
      tool: 'acct_je_post',
      subject: SYNTHETIC_WORLD.drafts.je1,
    });

    const { client, config } = makeClient((url) => {
      if (url.includes("GetMetadataFor(entity='FNCTRANS')")) {
        return jsonResp({
          columns: [
            { name: 'FNCREF', maxLength: 16 },
            { name: 'DETAILS', maxLength: 24 },
            { name: 'BOOKNUM', maxLength: 48 },
          ],
        });
      }
      if (url.includes('/TRIALBAL?')) {
        return jsonResp({ error: { message: 'לא ניתן להפעיל API למסך זה.' } }, 400);
      }
      if (url.includes('/UNKNOWNFORM?')) {
        return jsonResp({ error: { message: 'Not found' } }, 404);
      }
      return jsonResp({ value: [{ OK: 1 }] });
    }, stateDir);

    try {
      const out = await runAccountingReadiness(client, config, {
        sections: ['forms', 'metadata', 'config', 'attempts'],
        forms: ['ACCOUNTS', 'TRIALBAL', 'UNKNOWNFORM'],
      });
      expect(out.status).toBe('done');
      expect(out.counts?.formsAvailable).toBe(1);
      expect(out.counts?.formsApiFlagOff).toBe(1);
      expect(out.counts?.activeQuarantines).toBe(1);
      expect((out.config as { lexicalDecimalSupported: boolean }).lexicalDecimalSupported).toBe(
        true,
      );
      expect(
        (out.metadata as { fieldLimits: Array<{ field: string; liveMaxLength: number }> })
          .fieldLimits,
      ).toContainEqual({
        form: 'FNCTRANS',
        field: 'FNCREF',
        fallbackLimit: 16,
        liveMaxLength: 16,
      });
    } finally {
      client.close();
    }
  });

  it('acct_period_status classifies open/closed/unknown dates and fails closed on API flag off', async () => {
    const { client } = makeClient((url) => {
      if (url.includes('/ACCDATES?')) {
        return jsonResp({
          value: [
            { FROMDATE: '2026-03-01T00:00:00Z', TODATE: '2026-03-31T00:00:00Z', CLOSED: 'Y' },
            { FROMDATE: '2026-04-01T00:00:00Z', TODATE: '2026-04-30T00:00:00Z', OPENFLAG: 'Y' },
          ],
        });
      }
      return jsonResp({ value: [] });
    });
    try {
      const out = await runPeriodStatus(client, {
        dates: ['2026-03-15', '2026-04-15', '2026-05-15'],
        year: 2026,
      });
      expect(out.status).toBe('done');
      expect(out.counts?.openDates).toBe(1);
      expect(out.counts?.closedDates).toBe(1);
      expect(out.counts?.unknownDates).toBe(1);
    } finally {
      client.close();
    }

    const { client: offClient } = makeClient(() =>
      jsonResp({ error: { message: 'לא ניתן להפעיל API למסך זה.' } }, 400),
    );
    try {
      const out = await runPeriodStatus(offClient, { dates: ['2026-04-15'] });
      expect(out.status).toBe('incomplete');
      expect(out.refusal?.code).toBe('API_FLAG_OFF');
    } finally {
      offClient.close();
    }
  });

  it('acct_reference_data enriches cashbooks and uses Web SDK fallback when FNCPATTERNS has FORMLIMITED off', async () => {
    const { client } = makeClient((url) => {
      if (url.includes('/CASH_BANKS?')) {
        return jsonResp({
          value: [
            {
              CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA,
              CASH: 11,
              CASHDES: 'Main Bank',
              CODE: 'ILS',
            },
            {
              CASHNAME: SYNTHETIC_WORLD.cashbooks.cardA,
              CASH: 12,
              CASHDES: 'Corporate Credit Card',
              CODE: 'ILS',
            },
          ],
        });
      }
      if (url.includes('/ACCOUNTS?')) {
        return jsonResp(
          `{"value":[{"ACCNAME":"${SYNTHETIC_WORLD.accounts.bankA}","CASHNAME":"${SYNTHETIC_WORLD.cashbooks.bankA}","ACCDES":"Bank GL","CODE":"ILS","BALANCE1":12345.670000000002}]}`,
        );
      }
      if (url.includes('/FNCPATTERNS?')) {
        return jsonResp({ error: { message: 'לא ניתן להפעיל API למסך זה.' } }, 400);
      }
      return jsonResp({ value: [] });
    });

    try {
      const cashbooks = await runReferenceData(client, { catalog: 'cashbooks' });
      expect(cashbooks.status).toBe('done');
      const items = cashbooks.items as Array<Record<string, unknown>>;
      expect(items[0]).toMatchObject({
        cashName: SYNTHETIC_WORLD.cashbooks.bankA,
        cashId: 11,
        accName: SYNTHETIC_WORLD.accounts.bankA,
        kind: 'bank',
        balance: '12345.67',
      });
      expect(items[1]).toMatchObject({
        cashName: SYNTHETIC_WORLD.cashbooks.cardA,
        kind: 'card',
      });

      const patterns = await runReferenceData(
        client,
        { catalog: 'patterns' },
        {
          runSdkJob: async (job) => {
            expect(job.kind).toBe('form-read');
            return {
              ok: true,
              dispatched: false,
              outcome: 'ok',
              steps: [],
              formMessages: [],
              rows: [{ FNCPATNAME: 'מ', FNCPATDES: 'General' }],
            };
          },
        },
      );
      expect(patterns.status).toBe('done');
      expect(patterns.completeness?.source).toBe('FNCPATTERNS (sdk)');
      expect(patterns.items).toEqual([{ FNCPATNAME: 'מ', FNCPATDES: 'General' }]);
    } finally {
      client.close();
    }
  });
});

describe('acct_bank_snapshot, acct_ledger, and acct_je_find', () => {
  it('acct_bank_snapshot verifies page equations, chain breaks, multi-year open books (never ACCFNCITEMS_SUBFORM), candidates, and survives 24KB trimming', async () => {
    const manyUnreconciled = Array.from({ length: 350 }, (_, i) => ({
      BPYEAR: '2026',
      BPNUM: 2,
      KLINE: i + 1,
      CURDATE: '2026-04-15T00:00:00Z',
      DEBIT: 0,
      CREDIT: 100.0,
      ERECONNUM: 0,
      REF: i === 0 ? 'REF-001' : `R-${i}`,
      DETAILS: `Synthetic bank movement description number ${i + 1} `.repeat(3),
    }));

    const { client, urls } = makeClient((url) => {
      if (url.includes('/CASH_BANKS?')) {
        return jsonResp({
          value: [
            {
              CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA,
              CASH: 11,
              ACCNAME: SYNTHETIC_WORLD.accounts.bankA,
              CODE: 'ILS',
            },
          ],
        });
      }
      if (url.includes('/ACCOUNTS?')) {
        return jsonResp({
          value: [
            {
              ACCNAME: SYNTHETIC_WORLD.accounts.bankA,
              CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA,
              CODE: 'ILS',
              BALANCE1: 5000.0,
            },
          ],
        });
      }
      if (url.includes('/BANKPAGES?')) {
        return jsonResp({
          value: [
            {
              BPYEAR: '2026',
              CASH: 11,
              BPNUM: 1,
              BPNUMA: '260331',
              CURDATE: '2026-03-31T00:00:00Z',
              OPENBAL: 1000.0,
              CLOSEBAL: 1200.0,
            },
            {
              // Intentional chain break: OPENBAL 1250 != prev CLOSEBAL 1200, and equation unbalanced!
              BPYEAR: '2026',
              CASH: 11,
              BPNUM: 2,
              BPNUMA: '260430',
              CURDATE: '2026-04-30T00:00:00Z',
              OPENBAL: 1250.0,
              CLOSEBAL: 1400.0,
            },
          ],
        });
      }
      if (url.includes('BPNUM=1)/BANKLINES_SUBFORM')) {
        return jsonResp({
          value: [
            { KLINE: 1, DEBIT: 50.0, CREDIT: 250.0 }, // 1000 + 250 - 50 = 1200 (balanced!)
          ],
        });
      }
      if (url.includes('BPNUM=2)/BANKLINES_SUBFORM')) {
        return jsonResp({
          value: [
            { KLINE: 1, DEBIT: 0, CREDIT: 100.0 }, // 1250 + 100 = 1350 != 1400 (diff +50)
          ],
        });
      }
      if (url.includes('/BANKLINESA?') && url.includes('ERECONNUM eq 0')) {
        return jsonResp({ value: manyUnreconciled });
      }
      if (url.includes('/BANKLINESA?') && url.includes('ERECONNUM gt 0')) {
        return jsonResp({
          value: [
            { BPYEAR: '2026', BPNUM: 1, KLINE: 1, DEBIT: 50.0, CREDIT: 250.0, ERECONNUM: 77 },
          ],
        });
      }
      if (url.includes(`/ACCOUNTS('${SYNTHETIC_WORLD.accounts.bankA}')/ARFNCITEMS3_SUBFORM`)) {
        return jsonResp({
          value: [
            {
              FNCNUM: '2600100',
              KLINE: 1,
              BALDATE: '2026-04-15T00:00:00Z',
              DEBIT1: 100.0,
              CREDIT1: 0,
              FNCIREF1: 'REF-001',
              RECONNUM: 0,
            },
          ],
        });
      }
      return jsonResp({ value: [] });
    });

    try {
      const outcome = await runBankSnapshot(client, {
        cashName: SYNTHETIC_WORLD.cashbooks.bankA,
        sections: ['pages', 'unreconciledBank', 'openBooks', 'reconciledSummary', 'candidates'],
      });
      expect(outcome.status).toBe('done');
      expect(outcome.counts?.unbalancedPages).toBe(1);
      expect(outcome.counts?.chainBreaks).toBe(1);
      expect(outcome.totals?.openBankCredit).toBe('35000.00');
      expect(outcome.totals?.openBooksDebit).toBe('100.00');
      expect(outcome.counts?.exactMatchCandidates).toBeGreaterThanOrEqual(1);
      // NEVER calls single-year ACCFNCITEMS_SUBFORM
      expect(urls.some((u) => u.includes('/ACCFNCITEMS_SUBFORM'))).toBe(false);

      // Serialize through core-protected 24KB serializer -> totals and completeness.complete survive!
      const serialized = serializeAccountingOutcome(outcome);
      const text = (serialized.content[0] as { text: string }).text;
      expect(text.length).toBeLessThanOrEqual(MAX_ACCOUNTING_RESULT_CHARS);
      const body = serialized.structuredContent as Record<string, unknown>;
      expect((body.totals as Record<string, unknown>).openBankCredit).toBe('35000.00');
      expect((body.completeness as Record<string, unknown>).complete).toBe(true);
      expect((body.completeness as Record<string, unknown>).displayTruncated).toBe(true);
    } finally {
      client.close();
    }
  });

  it('acct_ledger uses multi-year ACCFNCITEMS2_SUBFORM and computes exact local & FX totals', async () => {
    const { client, urls } = makeClient((url) => {
      if (url.includes(`/ACCOUNTS('${SYNTHETIC_WORLD.accounts.bankA}')/ACCFNCITEMS2_SUBFORM`)) {
        return jsonResp(
          '{"value":[{"FNCNUM":"2500001","KLINE":1,"BALDATE":"2025-12-31T00:00:00Z","DEBIT1":350.00,"CREDIT1":0,"CODE3":"USD","DEBIT5":100.00,"CREDIT5":0},{"FNCNUM":"2600002","KLINE":1,"BALDATE":"2026-04-10T00:00:00Z","DEBIT1":0,"CREDIT1":175.50,"CODE3":"USD","DEBIT5":0,"CREDIT5":50.00}]}',
        );
      }
      return jsonResp({ value: [] });
    });
    try {
      const out = await runAccountLedger(client, {
        accName: SYNTHETIC_WORLD.accounts.bankA,
        view: 'all',
        includeFx: true,
      });
      expect(out.status).toBe('done');
      expect(urls.some((u) => u.includes('ACCFNCITEMS2_SUBFORM'))).toBe(true);
      expect(urls.some((u) => u.includes('/ACCFNCITEMS_SUBFORM'))).toBe(false);
      expect(out.totals).toMatchObject({
        totalDebit: '350.00',
        totalCredit: '175.50',
        netDebitMinusCredit: '174.50',
        fxByCurrency: { USD: { debit: '100.00', credit: '50.00', net: '50.00' } },
      });
    } finally {
      client.close();
    }
  });

  it('acct_je_find supports dual-format FNCREF lookup across all years, detects half-state drafts, and refuses unfiltered scans', async () => {
    const { client, urls } = makeClient((url) => {
      if (url.includes('/FNCTRANS?')) {
        return jsonResp({
          value: [
            {
              FNCNUM: SYNTHETIC_WORLD.drafts.je1,
              FNCREF: 'BL:C01:260415:7',
              BOOKNUM: 'mcp1:BL:CASH01:2604:7',
              FINAL: 'Y', // half-state draft!
              BALDATE: '2026-04-15T00:00:00Z',
              SUMDEBIT: 250.0,
              SUMCREDIT: 250.0,
            },
          ],
        });
      }
      if (url.includes(`/FNCTRANS('${SYNTHETIC_WORLD.drafts.je1}')/FNCITEMS_SUBFORM`)) {
        return jsonResp({
          value: [
            { KLINE: 1, ACCNAME: SYNTHETIC_WORLD.accounts.expense, DEBIT1: 250.0, CREDIT1: 0 },
            { KLINE: 2, ACCNAME: SYNTHETIC_WORLD.accounts.bankA, DEBIT1: 0, CREDIT1: 250.0 },
          ],
        });
      }
      return jsonResp({ value: [] });
    });

    try {
      const refused = await runJournalFind(client, {});
      expect(refused.status).toBe('refused');
      expect(refused.refusal?.code).toBe('FILTER_REQUIRED');

      const found = await runJournalFind(client, {
        fncRef: 'BLABCDEFGHIJKLMN',
        altFncRefs: ['BL:C01:260415:7'],
      });
      expect(found.status).toBe('done');
      expect(found.counts?.halfStates).toBe(1);
      expect(urls[0]).toContain("FNCREF eq 'BLABCDEFGHIJKLMN' or FNCREF eq 'BL:C01:260415:7'");
      expect((found.entries as Array<{ halfState: boolean; lines: unknown[] }>)[0].halfState).toBe(
        true,
      );
      expect((found.entries as Array<{ lines: unknown[] }>)[0].lines).toHaveLength(2);
    } finally {
      client.close();
    }
  });
});
