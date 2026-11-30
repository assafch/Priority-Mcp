import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PriorityClient } from '../../src/client/priority-client.js';
import type { Config } from '../../src/config.js';
import { loadConfig } from '../../src/config.js';
import { loadAccountingConfig } from '../../src/lib/accounting/config.js';
import { acquireLocks, reconWorkspaceLockClaim } from '../../src/lib/accounting/locks.js';
import { createLogger } from '../../src/logger.js';
import { runReconWorkspaceRead } from '../../src/services/accounting/recon-read.js';
import { runTrialBalance } from '../../src/services/accounting/trial-balance.js';
import { runVatWorkpaper } from '../../src/services/accounting/vat-workpaper.js';
import { SYNTHETIC_WORLD } from './world.js';

const tempDirs: string[] = [];
function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acct-p1b-'));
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
): { client: PriorityClient; config: Config } {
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
        PRIORITY_VAT_ACCOUNTS: JSON.stringify({
          sales: SYNTHETIC_WORLD.accounts.vatSales,
          inputs: SYNTHETIC_WORLD.accounts.vatInputs,
        }),
      },
      { demo: false, transport: 'stdio' },
    ),
  };
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
    return handler(url);
  });
  return {
    client: new PriorityClient(config, createLogger(config), fetchMock),
    config,
  };
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('acct_recon_workspace (BANKRECONSP SDK sign normalization, workspace mutex, ACCRECON filter)', () => {
  it('normalizes BANKRECONSP Web SDK inverted signs to canonical OData sign, computes 64-hex fingerprint, and honors mutex contention', async () => {
    const stateDir = makeStateDir();
    const { client, config } = makeClient(
      () => jsonResp({ error: { message: 'לא ניתן להפעיל API למסך זה.' } }, 400),
      stateDir,
    );

    try {
      // Simulate another process holding the workspace mutex -> blocked cleanly
      const claim = reconWorkspaceLockClaim(
        config.accounting?.writerId ?? 'local',
        config.priorityCompany ?? 'default',
        config.accounting?.expectedReconUser ?? 'default',
      );
      const held = acquireLocks(stateDir, [claim], { tool: 'other-recon-agent' });
      const blocked = await runReconWorkspaceRead(client, config, { kind: 'bank' });
      expect(blocked.status).toBe('blocked');
      expect(blocked.refusal?.code).toBe('LOCK_CONTENTION');
      held.release();

      // Now read via Web SDK fallback with inverted SDK strings
      const out = await runReconWorkspaceRead(
        client,
        config,
        { kind: 'bank' },
        {
          runSdkJob: async () => ({
            ok: true,
            dispatched: false,
            outcome: 'ok',
            steps: [],
            formMessages: [],
            rows: [
              {
                COND: 1,
                FRST_CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA,
                FRST_SUM: '1,250.50', // SDK positive -> canonical -1250.50
                FRST_FNCNUM: '2600001',
                RECONNUM: 1,
              },
              {
                COND: 2,
                FRST_CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA,
                FRST_SUM: '(1,250.50)', // SDK negative -> canonical +1250.50
                SCND_BPNUMA: '260430',
                RECONNUM: 1,
              },
            ],
          }),
        },
      );
      expect(out.status).toBe('done');
      expect(out.workspaceFingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(out.ownerCashNames).toEqual([SYNTHETIC_WORLD.cashbooks.bankA]);
      expect(out.totals).toMatchObject({
        booksSum: '-1250.50',
        bankSum: '1250.50',
        stagedGroupCount: 1,
        unbalancedStagedGroups: 0,
      });
    } finally {
      client.close();
    }
  });

  it('refuses kind="account" when accName is missing and enforces ACCNAME search filter on ACCRECON SDK fallback', async () => {
    const { client, config } = makeClient(() =>
      jsonResp({ error: { message: 'לא ניתן להפעיל API למסך זה.' } }, 400),
    );
    try {
      const refused = await runReconWorkspaceRead(client, config, { kind: 'account' });
      expect(refused.status).toBe('refused');
      expect(refused.refusal?.code).toBe('ACCNAME_REQUIRED');

      let capturedFilter: unknown;
      const ok = await runReconWorkspaceRead(
        client,
        config,
        { kind: 'account', accName: SYNTHETIC_WORLD.suppliers.foreign },
        {
          runSdkJob: async (job) => {
            if (job.kind === 'form-read') capturedFilter = job.contract.filter;
            return {
              ok: true,
              dispatched: false,
              outcome: 'ok',
              steps: [],
              formMessages: [],
              rows: [
                {
                  FNCNUM: '2600010',
                  IVNUM: SYNTHETIC_WORLD.finals.pinv1,
                  DEBIT3: '0.00',
                  CREDIT3: '500.00',
                  RECONNUM: 0,
                },
              ],
            };
          },
        },
      );
      expect(ok.status).toBe('done');
      expect(capturedFilter).toEqual([
        { field: 'ACCNAME', fromval: SYNTHETIC_WORLD.suppliers.foreign, op: '=' },
      ]);
      expect(ok.totals).toMatchObject({
        totalDebit: '0.00',
        totalCredit: '500.00',
        netDebitMinusCredit: '-500.00',
      });
    } finally {
      client.close();
    }
  });
});

describe('acct_trial_balance (official -> derived -> NEED_PERIOD_BALANCE refusal)', () => {
  it('reads native TRIALBAL over OData in exact cents and verifies zero out-of-balance diff', async () => {
    const { client } = makeClient((url) => {
      if (url.includes('/TRIALBAL?')) {
        return jsonResp({
          value: [
            {
              ACCNAME: SYNTHETIC_WORLD.accounts.bankA,
              ACCDES: 'Bank',
              DEBIT1: 1500.25,
              CREDIT1: 0,
            },
            {
              ACCNAME: SYNTHETIC_WORLD.accounts.expense,
              ACCDES: 'Equity',
              DEBIT1: 0,
              CREDIT1: 1500.25,
            },
          ],
        });
      }
      return jsonResp({ value: [] });
    });
    try {
      const out = await runTrialBalance(client, { fromDate: '2026-04-01', toDate: '2026-04-30' });
      expect(out.status).toBe('done');
      expect(out.mode).toBe('official-odata');
      expect(out.totals).toMatchObject({
        totalDebit: '1500.25',
        totalCredit: '1500.25',
        outOfBalanceDiff: '0.00',
        balanced: true,
      });
    } finally {
      client.close();
    }
  });

  it('falls back to derived FNCBAL period subforms explicitly tagged mode="derived"', async () => {
    const { client } = makeClient((url) => {
      if (url.includes('/TRIALBAL?')) {
        return jsonResp({ error: { message: 'לא ניתן להפעיל API למסך זה.' } }, 400);
      }
      if (url.includes('/ACCOUNTS?')) {
        return jsonResp({
          value: [
            { ACCNAME: SYNTHETIC_WORLD.accounts.bankA, ACCDES: 'Bank' },
            { ACCNAME: SYNTHETIC_WORLD.accounts.expense, ACCDES: 'Expense' },
          ],
        });
      }
      if (url.includes(`/ACCOUNTS('${SYNTHETIC_WORLD.accounts.bankA}')/FNCBAL_SUBFORM`)) {
        return jsonResp({
          value: [{ BALDATE: '2026-04-30T00:00:00Z', DEBIT1: 200.0, CREDIT1: 0 }],
        });
      }
      if (url.includes(`/ACCOUNTS('${SYNTHETIC_WORLD.accounts.expense}')/FNCBAL_SUBFORM`)) {
        return jsonResp({
          value: [{ BALDATE: '2026-04-30T00:00:00Z', DEBIT1: 0, CREDIT1: 200.0 }],
        });
      }
      return jsonResp({ value: [] });
    });
    try {
      const out = await runTrialBalance(client, { fromDate: '2026-04-01', toDate: '2026-04-30' });
      expect(out.status).toBe('done');
      expect(out.mode).toBe('derived');
      expect(out.totals?.balanced).toBe(true);
    } finally {
      client.close();
    }
  });

  it('refuses with NEED_PERIOD_BALANCE when TRIALBAL and FNCBAL are unavailable (never substitutes ACCOUNTS.BALANCE1)', async () => {
    const { client } = makeClient((url) => {
      if (url.includes('/ACCOUNTS?')) {
        return jsonResp({
          value: [{ ACCNAME: SYNTHETIC_WORLD.accounts.bankA, ACCDES: 'Bank', BALANCE1: 99999 }],
        });
      }
      return jsonResp({ error: { message: 'לא ניתן להפעיל API למסך זה.' } }, 400);
    });
    try {
      const out = await runTrialBalance(client, { fromDate: '2025-01-01', toDate: '2025-12-31' });
      expect(out.status).toBe('refused');
      expect(out.refusal?.code).toBe('NEED_PERIOD_BALANCE');
    } finally {
      client.close();
    }
  });
});

describe('acct_vat_workpaper (exact agorot, credit memos, GL cross-check, iron completeness rule)', () => {
  it('computes exact VAT net payable across sales, credit memos, purchases, and VAT GL cross-check', async () => {
    const { client, config } = makeClient((url) => {
      if (url.includes('/AINVOICES?')) {
        return jsonResp(
          '{"value":[{"IVNUM":"IN260001","DEBIT":"D","IVDATE":"2026-04-05T00:00:00Z","FINAL":"Y","DISPRICE":1000.00,"VAT":180.00000000000003,"TOTPRICE":1180.00},{"IVNUM":"IN260002","DEBIT":"C","IVDATE":"2026-04-06T00:00:00Z","FINAL":"Y","DISPRICE":100.00,"VAT":18.00,"TOTPRICE":118.00}]}',
        );
      }
      if (url.includes('/EINVOICES?')) {
        return jsonResp({
          value: [
            {
              IVNUM: 'OV260001',
              DEBIT: 'D',
              IVDATE: '2026-04-10T00:00:00Z',
              FINAL: 'Y',
              DISPRICE: 500.0,
              VAT: 0,
              TOTPRICE: 500.0,
            },
          ],
        });
      }
      if (url.includes('/CINVOICES?')) {
        return jsonResp({ value: [] });
      }
      if (url.includes('/PINVOICES?')) {
        return jsonResp({
          value: [
            {
              IVNUM: SYNTHETIC_WORLD.finals.pinv1,
              SUPNAME: SYNTHETIC_WORLD.suppliers.local,
              DEBIT: 'D',
              IVDATE: '2026-04-12T00:00:00Z',
              FINAL: 'Y',
              DISPRICE: 300.0,
              VAT: 54.0,
              TOTPRICE: 354.0,
            },
          ],
        });
      }
      if (url.includes(`/ACCOUNTS('${SYNTHETIC_WORLD.accounts.vatSales}')/ACCFNCITEMS2_SUBFORM`)) {
        return jsonResp({
          value: [{ BALDATE: '2026-04-05T00:00:00Z', DEBIT1: 18.0, CREDIT1: 180.0 }],
        });
      }
      if (url.includes(`/ACCOUNTS('${SYNTHETIC_WORLD.accounts.vatInputs}')/ACCFNCITEMS2_SUBFORM`)) {
        return jsonResp({
          value: [{ BALDATE: '2026-04-12T00:00:00Z', DEBIT1: 54.0, CREDIT1: 0 }],
        });
      }
      return jsonResp({ value: [] });
    });

    try {
      const out = await runVatWorkpaper(client, config, {
        fromDate: '2026-04-01',
        toDate: '2026-04-30',
      });
      expect(out.status).toBe('done');
      expect(out.completeness?.complete).toBe(true);
      expect(out.totals).toMatchObject({
        outputTaxableBase: '900.00',
        outputExemptBase: '500.00',
        outputVatFromInvoices: '162.00',
        inputTaxableBase: '300.00',
        inputVatFromInvoices: '54.00',
        reportableNetVat: '108.00',
        glOutputVatDiff: '0.00',
        glInputVatDiff: '0.00',
      });
    } finally {
      client.close();
    }
  });

  it('enforces the iron rule: returns status="incomplete" and reportableNetVat=null if ANY source fails', async () => {
    const { client, config } = makeClient((url) => {
      if (url.includes('/PINVOICES?')) {
        return jsonResp({ error: { message: 'Temporary server error' } }, 500);
      }
      return jsonResp({ value: [] });
    });

    try {
      const out = await runVatWorkpaper(client, config, {
        fromDate: '2026-04-01',
        toDate: '2026-04-30',
      });
      expect(out.status).toBe('incomplete');
      expect(out.verified).toBe(false);
      expect(out.completeness?.complete).toBe(false);
      expect(out.totals?.reportableNetVat).toBeNull();
      expect(out.refusal?.code).toBe('VAT_WORKPAPER_INCOMPLETE');
    } finally {
      client.close();
    }
  });
});
