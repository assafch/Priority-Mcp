import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PriorityClient } from '../../src/client/priority-client.js';
import type { Config } from '../../src/config.js';
import { loadAccountingConfig } from '../../src/lib/accounting/config.js';
import type { SdkWorkerJob } from '../../src/lib/sdk/types.js';
import { runAccountReconApprove } from '../../src/services/accounting/account-recon-approve.js';
import { runAccountRecon } from '../../src/services/accounting/account-recon.js';
import { runBankReconApprove } from '../../src/services/accounting/bank-recon-approve.js';
import { runBankRecon } from '../../src/services/accounting/bank-recon.js';
import { runJeReverse } from '../../src/services/accounting/je-reverse.js';
import { SYNTHETIC_WORLD } from './world.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'priority-acct-p4-'));
  tempDirs.push(dir);
  return dir;
}

function makeWriteConfig(stateDir: string): Config {
  const accounting = loadAccountingConfig(
    {
      PRIORITY_ACCOUNTING_MODE: 'write',
      PRIORITY_ACCOUNTING_STATE_DIR: stateDir,
      PRIORITY_APPROVAL_DELIVERY: 'outofband',
      PRIORITY_EXPECTED_RECON_USER: 'reconbot',
      PRIORITY_VAT_ACCOUNTS: JSON.stringify({
        sales: SYNTHETIC_WORLD.accounts.vatSales,
        inputs: SYNTHETIC_WORLD.accounts.vatInputs,
      }),
    },
    { demo: false, transport: 'stdio' },
  );
  return {
    priorityUrl: SYNTHETIC_WORLD.serviceRoot,
    priorityCompany: SYNTHETIC_WORLD.company,
    priorityReadOnly: false,
    priorityDemo: false,
    accounting,
  } as Config;
}

function parseQuery(query: unknown): Record<string, unknown> {
  if (typeof query === 'string') {
    const clean = query.startsWith('?') ? query.slice(1) : query;
    const out: Record<string, unknown> = {};
    for (const [k, v] of new URLSearchParams(clean).entries()) out[k] = v;
    return out;
  }
  return (query as Record<string, unknown> | undefined) ?? {};
}

function makeFakeClient(
  listHandler: (
    path: string,
    params?: Record<string, unknown>,
  ) => Promise<{ value: Record<string, unknown>[] }>,
): PriorityClient {
  return {
    list: listHandler,
    request: async (
      form: string,
      _key?: unknown,
      query?: unknown,
      opts?: { rawText?: boolean },
    ) => {
      const page = await listHandler(form, parseQuery(query));
      return opts?.rawText ? JSON.stringify(page) : page;
    },
    listSubform: async (
      form: string,
      key: unknown,
      subform: string,
      query?: unknown,
      opts?: { rawText?: boolean },
    ) => {
      const page = await listHandler(`${form}('${String(key)}')/${subform}`, parseQuery(query));
      return opts?.rawText ? JSON.stringify(page) : page;
    },
  } as unknown as PriorityClient;
}

function extractOobCode(filePath: string): string {
  const txt = readFileSync(filePath, 'utf8');
  const m = /^code=([A-Z2-9-]+)$/m.exec(txt);
  if (!m) throw new Error('No code in out-of-band approval file');
  return m[1];
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 4: Bank recon, Account recon, and Native Storno (acct_je_reverse)', () => {
  it('enforces replaceWorkspace on occupied BANKRECONSP, exact zero-sum staging with SDK sign inversion, WORKSPACE_EXTRA_GROUPS refusal, and authoritative BANKLINESA.ERECONNUM proof', async () => {
    const stateDir = makeTempDir();
    const config = makeWriteConfig(stateDir);

    let wsRows: Array<Record<string, unknown>> = [
      {
        COND: 1,
        FRST_CASHNAME: SYNTHETIC_WORLD.cashbooks.bankB,
        FRST_SUM: 500,
        FRST_FNCNUM: 'GI260099',
        RECON: '',
        RECONNUM: 0,
      },
    ];
    let bankLineErecon = 0;
    let journalLineErecon = 0;

    const fakeClient = makeFakeClient(async (path) => {
      if (path === 'BANKRECONSP') return { value: wsRows };
      if (path === 'BANKLINESA') {
        return {
          value: [
            {
              CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA,
              BPYEAR: '2026',
              BPNUM: 1,
              BPNUMA: '260430',
              KLINE: 1,
              ERECONNUM: bankLineErecon,
            },
          ],
        };
      }
      if (path.includes('FNCITEMS_SUBFORM')) {
        return {
          value: [
            {
              ACCNAME: SYNTHETIC_WORLD.accounts.bankA,
              DEBIT1: 1200,
              CREDIT1: 0,
              ERECONNUM: journalLineErecon,
            },
          ],
        };
      }
      return { value: [] };
    });

    const sdkCalls: SdkWorkerJob[] = [];
    const runSdkJob = async (job: SdkWorkerJob) => {
      sdkCalls.push(job);
      if (job.kind === 'procedure' && job.contract.name === 'PREPBANKRECON') {
        wsRows = [
          {
            COND: 1,
            FRST_CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA,
            FRST_SUM: 1200,
            FRST_FNCNUM: SYNTHETIC_WORLD.finals.pinv1,
            RECON: '',
            RECONNUM: 0,
          },
          {
            COND: 2,
            FRST_CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA,
            FRST_SUM: -1200,
            SCND_BPNUMA: '260430',
            RECON: '',
            RECONNUM: 0,
          },
        ];
        return { ok: true, dispatched: true, outcome: 'end' as const, steps: [], formMessages: [] };
      }
      if (job.kind === 'form-edit' && job.contract.form === 'BANKRECONSP') {
        // Staging marks both rows with temp RECONNUM=10
        wsRows = wsRows.map((r) => ({ ...r, RECON: 'Y', RECONNUM: 10 }));
        return { ok: true, dispatched: true, outcome: 'ok' as const, steps: [], formMessages: [] };
      }
      if (job.kind === 'procedure' && job.contract.name === 'CLOSEBANKRECON') {
        bankLineErecon = 4201;
        journalLineErecon = 4201;
        wsRows = [];
        return { ok: true, dispatched: true, outcome: 'end' as const, steps: [], formMessages: [] };
      }
      throw new Error(`Unexpected SDK job: ${JSON.stringify(job)}`);
    };

    // 1. Refuse prepare on occupied workspace without replaceWorkspace=true
    const occupied = await runBankRecon(
      fakeClient,
      config,
      {
        action: 'prepare',
        cashName: SYNTHETIC_WORLD.cashbooks.bankA,
        untilDate: '2026-04-30',
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(occupied.status).toBe('refused');
    expect(occupied.refusal?.code).toBe('WORKSPACE_OCCUPIED');

    // 2. Prepare with replaceWorkspace=true succeeds and returns fingerprint
    const prepared = await runBankRecon(
      fakeClient,
      config,
      {
        action: 'prepare',
        cashName: SYNTHETIC_WORLD.cashbooks.bankA,
        untilDate: '2026-04-30',
        replaceWorkspace: true,
        dryRun: false,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(prepared.status).toBe('done');
    const prepFp = String(prepared.workspaceFingerprint);
    expect(prepFp).toHaveLength(64);

    // 3. Refuse non-zero-sum group in stage
    const badSum = await runBankRecon(
      fakeClient,
      config,
      {
        action: 'stage',
        cashName: SYNTHETIC_WORLD.cashbooks.bankA,
        expectedWorkspaceFingerprint: prepFp,
        groups: [
          {
            label: 'bad',
            rows: [
              { side: 'books', fncnum: SYNTHETIC_WORLD.finals.pinv1, amount: '1200.00' },
              { side: 'bank', bpNumA: '260430', amount: '-1199.99' },
            ],
          },
        ],
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(badSum.status).toBe('refused');

    // 4. Stage valid zero-sum group -> converts canonical OData amounts to inverted SDK sign for locate!
    const staged = await runBankRecon(
      fakeClient,
      config,
      {
        action: 'stage',
        cashName: SYNTHETIC_WORLD.cashbooks.bankA,
        expectedWorkspaceFingerprint: prepFp,
        groups: [
          {
            label: 'pair-1',
            rows: [
              { side: 'books', fncnum: SYNTHETIC_WORLD.finals.pinv1, amount: '1200.00' },
              { side: 'bank', bpNumA: '260430', amount: '-1200.00' },
            ],
          },
        ],
        dryRun: false,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(staged.status).toBe('done');
    const stageJob = sdkCalls.find((j) => j.kind === 'form-edit');
    expect(stageJob?.kind).toBe('form-edit');
    if (stageJob?.kind === 'form-edit') {
      // Canonical +1200.00 in OData MUST become -1200.00 in BANKRECONSP SDK locate!
      const locateSteps = stageJob.contract.steps.filter((s) => s.action === 'locate');
      expect(locateSteps[0].locate?.match?.amountFields?.FRST_SUM).toBe('-1200.00');
      expect(locateSteps[1].locate?.match?.amountFields?.FRST_SUM).toBe('1200.00');
      expect(
        stageJob.contract.steps.some(
          (s) => s.action === 'activate' && s.activationName === 'CLOSEBANKRECONISP',
        ),
      ).toBe(true);
    }

    const stagedFp = String(staged.workspaceFingerprint);

    // 5. Add an extra unapproved staged group #11 -> approve MUST refuse WORKSPACE_EXTRA_GROUPS!
    wsRows.push(
      {
        COND: 1,
        FRST_CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA,
        FRST_SUM: 50,
        FRST_FNCNUM: 'GI260002',
        RECON: 'Y',
        RECONNUM: 11,
      },
      {
        COND: 2,
        FRST_CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA,
        FRST_SUM: -50,
        SCND_BPNUMA: '260430',
        RECON: 'Y',
        RECONNUM: 11,
      },
    );
    const extraRefused = await runBankReconApprove(
      fakeClient,
      config,
      {
        cashName: SYNTHETIC_WORLD.cashbooks.bankA,
        expectedWorkspaceFingerprint: stagedFp,
        expectedStagedGroupNums: [10],
        expectedBankLines: [{ bankPage: '260430', kline: 1 }],
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(extraRefused.status).toBe('refused');
    expect(extraRefused.refusal?.code).toBe('WORKSPACE_EXTRA_GROUPS');

    // 6. Remove extra group -> Preview + Approval v2 + CLOSEBANKRECON -> proves BANKLINESA.ERECONNUM=4201!
    wsRows = wsRows.filter((r) => r.RECONNUM === 10);
    const approvePreview = await runBankReconApprove(
      fakeClient,
      config,
      {
        cashName: SYNTHETIC_WORLD.cashbooks.bankA,
        expectedWorkspaceFingerprint: stagedFp,
        expectedStagedGroupNums: [10],
        expectedBankLines: [{ bankPage: '260430', kline: 1 }],
        expectedJournalFncnums: [SYNTHETIC_WORLD.finals.pinv1],
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(approvePreview.status).toBe('preview');
    const code = extractOobCode(
      (approvePreview.approval as { outOfBandChannel: string }).outOfBandChannel,
    );

    const approved = await runBankReconApprove(
      fakeClient,
      config,
      {
        cashName: SYNTHETIC_WORLD.cashbooks.bankA,
        expectedWorkspaceFingerprint: stagedFp,
        expectedStagedGroupNums: [10],
        expectedBankLines: [{ bankPage: '260430', kline: 1 }],
        expectedJournalFncnums: [SYNTHETIC_WORLD.finals.pinv1],
        dryRun: false,
        approvalCode: code,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(approved.status).toBe('done');
    expect(approved.verified).toBe(true);
    expect(approved.proofSource).toBe('BANKLINESA.ERECONNUM');
    expect(approved.ereconNums).toEqual([4201]);
  });

  it('runs PREPACCRECON (HE/EN), stages ACCRECON with narrow intermediate warning window on row 1 only, and proves CLOSEACCRECONI via ARFNCITEMS4+ARFNCITEMS3', async () => {
    const stateDir = makeTempDir();
    const config = makeWriteConfig(stateDir);

    let accReconRows: Array<Record<string, unknown>> = [
      { FNCNUM: 'GI260001', IVNUM: 'GI260001', DEBIT3: 0, CREDIT3: 750, RECONNUM: 0 },
      { FNCNUM: 'QP260001', IVNUM: 'QP260001', DEBIT3: 750, CREDIT3: 0, RECONNUM: 0 },
    ];
    let openRows: Array<Record<string, unknown>> = [{ FNCNUM: 'GI260001' }, { FNCNUM: 'QP260001' }];
    let recRows: Array<Record<string, unknown>> = [];

    const fakeClient = makeFakeClient(async (path) => {
      if (path === 'ACCRECON') return { value: accReconRows };
      if (path.includes('ARFNCITEMS3_SUBFORM')) return { value: openRows };
      if (path.includes('ARFNCITEMS4_SUBFORM')) return { value: recRows };
      return { value: [] };
    });

    const jobs: SdkWorkerJob[] = [];
    const runSdkJob = async (job: SdkWorkerJob) => {
      jobs.push(job);
      if (job.kind === 'procedure' && job.contract.name === 'PREPACCRECON') {
        return { ok: true, dispatched: true, outcome: 'end' as const, steps: [], formMessages: [] };
      }
      if (job.kind === 'form-edit' && job.contract.form === 'ACCRECON') {
        accReconRows = accReconRows.map((r) => ({ ...r, RECONNUM: 7 }));
        return { ok: true, dispatched: true, outcome: 'ok' as const, steps: [], formMessages: [] };
      }
      if (job.kind === 'procedure' && job.contract.name === 'CLOSEACCRECONI') {
        openRows = [];
        recRows = [
          { FNCNUM: 'GI260001', RECONNUM: 9001 },
          { FNCNUM: 'QP260001', RECONNUM: 9001 },
        ];
        accReconRows = [];
        // Simulate CLOSEACCRECONI activateEnd hang -> authoritative ARFNCITEMS4 proves commit!
        return {
          ok: true,
          dispatched: true,
          outcome: 'end' as const,
          steps: [],
          formMessages: [],
          teardownTimedOut: true,
          poisoned: true,
        };
      }
      throw new Error('Unexpected job');
    };

    const prep = await runAccountRecon(
      fakeClient,
      config,
      {
        action: 'prepare',
        accName: SYNTHETIC_WORLD.suppliers.foreign,
        category: 'supplier',
        balDate: '2026-04-30',
        dryRun: false,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(prep.status).toBe('done');
    const prepFp = String(prep.workspaceFingerprint);

    const staged = await runAccountRecon(
      fakeClient,
      config,
      {
        action: 'stage',
        accName: SYNTHETIC_WORLD.suppliers.foreign,
        expectedWorkspaceFingerprint: prepFp,
        tempReconNum: 7,
        rows: [
          { fncnum: 'GI260001', ivnum: 'GI260001', debit: '0.00', credit: '750.00' },
          { fncnum: 'QP260001', ivnum: 'QP260001', debit: '750.00', credit: '0.00' },
        ],
        dryRun: false,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(staged.status).toBe('done');

    // Verify narrow intermediate unbalanced-warning allowlist exists ONLY on row 1 (not final balancing row 2!)
    const editJob = jobs.find((j) => j.kind === 'form-edit');
    expect(editJob?.kind).toBe('form-edit');
    if (editJob?.kind === 'form-edit') {
      const saveSteps = editJob.contract.steps.filter((s) => s.action === 'saveRow');
      expect(saveSteps[0].expectedIntermediateWarnings?.length).toBeGreaterThan(0);
      expect(saveSteps[1].expectedIntermediateWarnings).toBeUndefined();
    }

    const stagedFp = String(staged.workspaceFingerprint);
    const appPrev = await runAccountReconApprove(
      fakeClient,
      config,
      {
        accName: SYNTHETIC_WORLD.suppliers.foreign,
        expectedWorkspaceFingerprint: stagedFp,
        tempReconNum: 7,
        expectedRows: [
          { fncnum: 'GI260001', ivnum: 'GI260001', debit: '0.00', credit: '750.00' },
          { fncnum: 'QP260001', ivnum: 'QP260001', debit: '750.00', credit: '0.00' },
        ],
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(appPrev.status).toBe('preview');
    const code = extractOobCode(
      (appPrev.approval as { outOfBandChannel: string }).outOfBandChannel,
    );

    const approved = await runAccountReconApprove(
      fakeClient,
      config,
      {
        accName: SYNTHETIC_WORLD.suppliers.foreign,
        expectedWorkspaceFingerprint: stagedFp,
        tempReconNum: 7,
        expectedRows: [
          { fncnum: 'GI260001', ivnum: 'GI260001', debit: '0.00', credit: '750.00' },
          { fncnum: 'QP260001', ivnum: 'QP260001', debit: '750.00', credit: '0.00' },
        ],
        dryRun: false,
        approvalCode: code,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(approved.status).toBe('done');
    expect(approved.verified).toBe(true);
    expect(approved.permanentReconNums).toEqual([9001]);
  });

  it('acct_je_reverse blocks bankLineLocked (ERECONNUM > 0), requires explicit vatDate for VAT journals, and verifies native STORNOFLAG/STOFNCNUM', async () => {
    const stateDir = makeTempDir();
    const config = makeWriteConfig(stateDir);

    let bankErecon = 55;
    let stornoDone = false;

    const fakeClient = makeFakeClient(async (path, params) => {
      const filter = String(params?.$filter ?? '');
      if (path === 'ACCDATES') {
        return {
          value: [{ FROMDATE: '2026-04-01', TODATE: '2026-04-30', OPENFLAG: 'Y', CLOSED: 'N' }],
        };
      }
      if (path === 'BANKLINESA') {
        return {
          value: [
            {
              CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA,
              BPNUMA: '260430',
              KLINE: 3,
              ERECONNUM: bankErecon,
            },
          ],
        };
      }
      if (path === 'FNCTRANS') {
        if (filter.includes("FNCNUM eq 'GI260001'")) {
          return {
            value: [
              {
                FNCNUM: 'GI260001',
                FNCREF: 'BL00000000000099',
                FINAL: 'Y',
                BALDATE: '2026-04-10T00:00:00Z',
                VATDATE: '2026-04-10T00:00:00Z',
                SUMDEBIT: 118,
                SUMCREDIT: 118,
                STORNOFLAG: stornoDone ? 'Y' : '',
                STOFNCNUM: stornoDone ? 'GI260050' : '',
              },
            ],
          };
        }
        if (filter.includes("FNCNUM eq 'GI260050'")) {
          return {
            value: [{ FNCNUM: 'GI260050', FINAL: 'Y', SUMDEBIT: 118, SUMCREDIT: 118 }],
          };
        }
      }
      if (path.includes('FNCITEMS_SUBFORM')) {
        return {
          value: [
            { ACCNAME: SYNTHETIC_WORLD.accounts.expense, DEBIT1: 100, CREDIT1: 0 },
            { ACCNAME: SYNTHETIC_WORLD.accounts.vatInputs, DEBIT1: 18, CREDIT1: 0 },
            { ACCNAME: SYNTHETIC_WORLD.accounts.bankA, DEBIT1: 0, CREDIT1: 118 },
          ],
        };
      }
      return { value: [] };
    });

    const runSdkJob = async () => {
      stornoDone = true;
      return { ok: true, dispatched: true, outcome: 'end' as const, steps: [], formMessages: [] };
    };

    // 1. Linked reconciled bank line -> refused with bankLineLocked: true!
    const locked = await runJeReverse(
      fakeClient,
      config,
      {
        originalFncnum: 'GI260001',
        reversalDate: '2026-04-15',
        vatDate: '2026-04-15',
        linkedBankLine: {
          cashName: SYNTHETIC_WORLD.cashbooks.bankA,
          bankPage: '260430',
          kline: 3,
        },
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(locked.status).toBe('refused');
    expect(locked.bankLineLocked).toBe(true);
    expect(locked.refusal?.code).toBe('BANK_LINE_RECONCILED');

    // 2. Unreconciled bank line, missing vatDate on VAT journal -> VATDATE_REQUIRED!
    bankErecon = 0;
    const noVatDate = await runJeReverse(
      fakeClient,
      config,
      {
        originalFncnum: 'GI260001',
        reversalDate: '2026-04-15',
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(noVatDate.status).toBe('refused');
    expect(noVatDate.refusal?.code).toBe('VATDATE_REQUIRED');

    // 3. Explicit vatDate + Approval v2 -> native storno verifies STORNOFLAG='Y' & STOFNCNUM='GI260050'!
    const prev = await runJeReverse(
      fakeClient,
      config,
      {
        originalFncnum: 'GI260001',
        reversalDate: '2026-04-15',
        vatDate: '2026-04-15',
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(prev.status).toBe('preview');
    const code = extractOobCode((prev.approval as { outOfBandChannel: string }).outOfBandChannel);

    const done = await runJeReverse(
      fakeClient,
      config,
      {
        originalFncnum: 'GI260001',
        reversalDate: '2026-04-15',
        vatDate: '2026-04-15',
        dryRun: false,
        approvalCode: code,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(done.status).toBe('done');
    expect(done.verified).toBe(true);
    expect(done.stornoFncnum).toBe('GI260050');
    expect(done.stornoFlag).toBe('Y');
  });
});
