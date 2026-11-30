import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PriorityClient } from '../../src/client/priority-client.js';
import type { Config } from '../../src/config.js';
import { loadConfig } from '../../src/config.js';
import { QUARANTINE_COOLDOWN_MS, resolveQuarantine } from '../../src/lib/accounting/attempts.js';
import { loadAccountingConfig } from '../../src/lib/accounting/config.js';
import { type AccountingRecipe, executeAccounting } from '../../src/lib/accounting/execution.js';
import { checkAccountingPeriods, evaluatePeriodDates } from '../../src/lib/accounting/period.js';
import {
  type AccountingOutcome,
  type AccountingStatus,
  MAX_ACCOUNTING_RESULT_CHARS,
  isAccountingErrorStatus,
  serializeAccountingOutcome,
} from '../../src/lib/accounting/serializer.js';
import { SYNTHETIC_WORLD } from './world.js';

const tempDirs: string[] = [];
function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acct-exec-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Core-protected 24KB Accounting Serializer', () => {
  it('preserves exact totals and completeness.complete while setting displayTruncated=true on >24KB payloads', () => {
    const hugeRows = Array.from({ length: 400 }, (_, i) => ({
      line: i + 1,
      cashbook: SYNTHETIC_WORLD.cashbooks.bankA,
      details: `Synthetic bank movement description number ${i + 1} padding `.repeat(3),
      amount: '100.00',
    }));
    const outcome: AccountingOutcome = {
      status: 'done',
      step: 'acct_bank_snapshot',
      verified: true,
      totals: {
        openBankCents: '40000.00',
        openBooksCents: '40000.00',
        diffCents: '0.00',
      },
      counts: { totalRows: 400, openLines: 400 },
      completeness: {
        complete: true,
        source: 'BANKLINESA',
        observedAt: '2026-11-30T10:00:00Z',
      },
      nextAction: 'none',
      rows: hugeRows,
    };

    const result = serializeAccountingOutcome(outcome);
    const text = (result.content[0] as { text: string }).text;
    expect(text.length).toBeLessThanOrEqual(MAX_ACCOUNTING_RESULT_CHARS);
    expect(result.isError).toBeUndefined();

    const parsed = result.structuredContent as AccountingOutcome;
    expect(parsed.status).toBe('done');
    expect(parsed.totals).toEqual(outcome.totals);
    expect(parsed.counts).toEqual(outcome.counts);
    // CRITICAL INVARIANT: source completeness stays true; displayTruncated flips separately!
    expect(parsed.completeness?.complete).toBe(true);
    expect(parsed.completeness?.displayTruncated).toBe(true);
    expect((parsed.rows as unknown[]).length).toBeLessThan(400);
    expect(parsed.completeness?.omittedCounts?.rows).toBeGreaterThan(0);
  });

  it('refuses to truncate Tier 3 approval previews exceeding 24KB (APPROVAL_PAYLOAD_TOO_LARGE)', () => {
    const hugeApproval: AccountingOutcome = {
      status: 'preview',
      step: 'acct_je_post',
      verified: false,
      totals: { count: 200 },
      nextAction: 'needs-approval',
      items: Array.from({ length: 200 }, (_, i) => ({
        fncnum: `T1${String(i).padStart(4, '0')}`,
        details: 'X'.repeat(160),
      })),
    };

    const result = serializeAccountingOutcome(hugeApproval, { isTier3Approval: true });
    expect(result.isError).toBe(true);
    const parsed = result.structuredContent as AccountingOutcome;
    expect(parsed.status).toBe('refused');
    expect(parsed.refusal?.code).toBe('APPROVAL_PAYLOAD_TOO_LARGE');
  });

  it('sets isError=false ONLY for preview/done/already-done and true for all non-success statuses', () => {
    const ok: AccountingStatus[] = ['preview', 'done', 'already-done'];
    const err: AccountingStatus[] = [
      'refused',
      'blocked',
      'failed',
      'incomplete',
      'unverified',
      'unknown',
      'cancelled',
    ];
    for (const s of ok) expect(isAccountingErrorStatus(s)).toBe(false);
    for (const s of err) expect(isAccountingErrorStatus(s)).toBe(true);
  });
});

describe('Uncached ACCDATES period guard', () => {
  it('fails closed on closed or unknown dates and reads ACCDATES uncached with retryMode=never', async () => {
    const proof = evaluatePeriodDates(
      ['2026-03-15', '2026-04-15', '2026-05-15'],
      [
        { FROMDATE: '2026-03-01T00:00:00Z', TODATE: '2026-03-31T00:00:00Z', CLOSED: 'Y' },
        { FROMDATE: '2026-04-01T00:00:00Z', TODATE: '2026-04-30T00:00:00Z', OPENFLAG: 'Y' },
      ],
    );
    expect(proof.allOpen).toBe(false);
    expect(proof.dates.map((d) => [d.date, d.status])).toEqual([
      ['2026-03-15', 'closed'],
      ['2026-04-15', 'open'],
      ['2026-05-15', 'unknown'],
    ]);

    const listMock = vi.fn(async () => ({
      value: [{ FROMDATE: '2026-04-01', TODATE: '2026-04-30', OPENFLAG: 'Y' }],
    }));
    const live = await checkAccountingPeriods(
      { list: listMock } as unknown as Pick<PriorityClient, 'list'>,
      ['2026-04-15'],
    );
    expect(live.allOpen).toBe(true);
    expect(listMock).toHaveBeenCalledWith('ACCDATES', '?$top=500', {
      cache: false,
      retryMode: 'never',
    });

    // Unreachable ACCDATES fails closed as unknown
    const unreachable = await checkAccountingPeriods(
      {
        list: vi.fn(async () => {
          throw new Error('400 API flag off');
        }),
      } as unknown as Pick<PriorityClient, 'list'>,
      ['2026-04-15'],
    );
    expect(unreachable.allOpen).toBe(false);
    expect(unreachable.dates[0].status).toBe('unknown');
  });
});

describe('executeAccounting Tier 2 & Tier 3 safety pipeline', () => {
  function makeConfig(stateDir: string, overrides: Partial<Config> = {}): Config {
    const base = loadConfig(
      {
        PRIORITY_SERVICE_ROOT: SYNTHETIC_WORLD.serviceRoot,
        PRIORITY_PAT: 'synthetic-token',
        PRIORITY_READ_ONLY: 'false',
        LOG_LEVEL: 'error',
      },
      ['node', 'index.js'],
    );
    return {
      ...base,
      accounting: loadAccountingConfig(
        {
          PRIORITY_ACCOUNTING_MODE: 'write',
          PRIORITY_ACCOUNTING_STATE_DIR: stateDir,
          PRIORITY_APPROVAL_DELIVERY: 'outofband',
        },
        { demo: false, transport: 'stdio' },
      ),
      ...overrides,
    };
  }

  it('runs Tier 3 preview -> outofband approval -> single dispatch -> verified readback -> already-done', async () => {
    const stateDir = makeStateDir();
    const cfg = makeConfig(stateDir);
    let posted = false;
    let dispatchCount = 0;
    let oobCode = '';
    const t0 = Date.parse('2026-11-30T10:00:00Z');

    const recipe: AccountingRecipe<{ fncnum: string }, { fncnum: string }> = {
      tool: 'acct_je_post',
      tier: 3,
      subjectOf: (i) => i.fncnum,
      preflight: async (i) =>
        posted
          ? { kind: 'already-done', outcome: { verifiedRef: '2600001' } }
          : {
              kind: 'ready',
              plan: { fncnum: i.fncnum },
              rowIdentities: [i.fncnum],
              amounts: { debit: '500.00', credit: '500.00' },
              dates: ['2026-04-15'],
            },
      dispatch: async () => {
        dispatchCount++;
        posted = true;
        return { dispatched: true };
      },
      verify: async () => ({
        verified: posted,
        verifiedRef: '2600001',
        detail: 'Final journal 2600001 verified in FNCTRANS.',
      }),
    };

    const deps = {
      client: {
        list: vi.fn(async () => ({
          value: [{ FROMDATE: '2026-04-01', TODATE: '2026-04-30', OPENFLAG: 'Y' }],
        })),
      } as unknown as Pick<PriorityClient, 'list'>,
      config: cfg,
      companyScope: SYNTHETIC_WORLD.company,
      stateDir,
      now: () => t0,
      notifyOutOfBand: (n: { code: string }) => {
        oobCode = n.code;
      },
    };

    // 1. Default dryRun=true issues out-of-band approval (withholding code from preview)
    const preview = await executeAccounting(
      { input: { fncnum: SYNTHETIC_WORLD.drafts.je1 } },
      recipe,
      deps,
    );
    expect(preview.status).toBe('preview');
    expect(preview.nextAction).toBe('needs-approval');
    expect(JSON.stringify(preview)).not.toContain(oobCode);
    expect(dispatchCount).toBe(0);

    // 2. Real run without approval code refused
    const noCode = await executeAccounting(
      { input: { fncnum: SYNTHETIC_WORLD.drafts.je1 }, dryRun: false },
      recipe,
      deps,
    );
    expect(noCode.status).toBe('refused');
    expect(noCode.refusal?.code).toBe('APPROVAL_REQUIRED');
    expect(dispatchCount).toBe(0);

    // 3. Real run with valid out-of-band code dispatches once and verifies
    const done = await executeAccounting(
      { input: { fncnum: SYNTHETIC_WORLD.drafts.je1 }, dryRun: false, approvalCode: oobCode },
      recipe,
      deps,
    );
    expect(done.status).toBe('done');
    expect(done.verified).toBe(true);
    expect(dispatchCount).toBe(1);

    // 4. Subsequent call returns already-done without dispatching
    const repeat = await executeAccounting(
      { input: { fncnum: SYNTHETIC_WORLD.drafts.je1 }, dryRun: false, approvalCode: oobCode },
      recipe,
      deps,
    );
    expect(repeat.status).toBe('already-done');
    expect(dispatchCount).toBe(1);
  });

  it('quarantines on unverified readback and blocks second dispatch even after 181 seconds until resolved', async () => {
    const stateDir = makeStateDir();
    const cfg = makeConfig(stateDir);
    let clock = Date.parse('2026-11-30T10:00:00Z');
    let dispatchCount = 0;

    const recipe: AccountingRecipe<{ id: string }, { id: string }> = {
      tool: 'acct_je_draft',
      tier: 2,
      subjectOf: (i) => i.id,
      preflight: async (i) => ({
        kind: 'ready',
        plan: { id: i.id },
        dates: ['2026-04-15'],
        scopeKey: `${SYNTHETIC_WORLD.company}:acct_je_draft:${i.id}`,
      }),
      dispatch: async () => {
        dispatchCount++;
        return { dispatched: true };
      },
      verify: async () => ({
        verified: false,
        detail: 'Draft not yet visible in FNCTRANS.',
      }),
    };

    const deps = {
      client: {
        list: vi.fn(async () => ({
          value: [{ FROMDATE: '2026-04-01', TODATE: '2026-04-30', OPENFLAG: 'Y' }],
        })),
      } as unknown as Pick<PriorityClient, 'list'>,
      config: cfg,
      companyScope: SYNTHETIC_WORLD.company,
      stateDir,
      now: () => clock,
    };

    const first = await executeAccounting({ input: { id: 'BL-1' }, dryRun: false }, recipe, deps);
    expect(first.status).toBe('unverified');
    expect(dispatchCount).toBe(1);

    // 10s later -> blocked by cooldown
    clock += 10_000;
    const second = await executeAccounting({ input: { id: 'BL-1' }, dryRun: false }, recipe, deps);
    expect(second.status).toBe('blocked');
    expect(second.refusal?.code).toBe('ATTEMPT_COOLDOWN');
    expect(dispatchCount).toBe(1);

    // 181s later -> STILL BLOCKED (quarantined-needs-recovery, never auto-redispatched!)
    clock += QUARANTINE_COOLDOWN_MS + 1_000;
    const third = await executeAccounting({ input: { id: 'BL-1' }, dryRun: false }, recipe, deps);
    expect(third.status).toBe('blocked');
    expect(third.refusal?.code).toBe('SCOPE_QUARANTINED');
    expect(dispatchCount).toBe(1);

    // After explicit operator recovery, new attempt is permitted
    resolveQuarantine(stateDir, {
      scopeKey: `${SYNTHETIC_WORLD.company}:acct_je_draft:BL-1`,
      resolution: 'confirmed-absent',
      detail: 'Verified absent in Priority',
      now: clock,
    });
    const fourth = await executeAccounting({ input: { id: 'BL-1' }, dryRun: false }, recipe, deps);
    expect(fourth.status).toBe('unverified');
    expect(dispatchCount).toBe(2);
  });

  it('blocks writes in PRIORITY_READ_ONLY=true and refuses closed ACCDATES periods', async () => {
    const stateDir = makeStateDir();
    const roCfg = makeConfig(stateDir, { priorityReadOnly: true });

    const recipe: AccountingRecipe<{ id: string }, { id: string }> = {
      tool: 'acct_je_draft',
      tier: 2,
      subjectOf: (i) => i.id,
      preflight: async (i) => ({ kind: 'ready', plan: { id: i.id }, dates: ['2026-03-15'] }),
      dispatch: async () => ({ dispatched: true }),
      verify: async () => ({ verified: true, detail: 'ok' }),
    };

    const closedClient = {
      list: vi.fn(async () => ({
        value: [{ FROMDATE: '2026-03-01', TODATE: '2026-03-31', CLOSED: 'Y' }],
      })),
    } as unknown as Pick<PriorityClient, 'list'>;

    // Preview detects closed period
    const preview = await executeAccounting({ input: { id: 'X' }, dryRun: true }, recipe, {
      client: closedClient,
      config: roCfg,
      companyScope: SYNTHETIC_WORLD.company,
      stateDir,
    });
    expect(preview.status).toBe('refused');
    expect(preview.refusal?.code).toBe('PERIOD_CLOSED');

    // Read-only blocks dryRun=false
    const blocked = await executeAccounting({ input: { id: 'X' }, dryRun: false }, recipe, {
      client: closedClient,
      config: roCfg,
      companyScope: SYNTHETIC_WORLD.company,
      stateDir,
    });
    expect(blocked.status).toBe('blocked');
    expect(blocked.refusal?.code).toBe('READ_ONLY_MODE');
  });
});
