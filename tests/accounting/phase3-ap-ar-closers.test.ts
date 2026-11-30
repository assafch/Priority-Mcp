import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PriorityClient } from '../../src/client/priority-client.js';
import type { Config } from '../../src/config.js';
import { loadAccountingConfig } from '../../src/lib/accounting/config.js';
import type { SdkWorkerJob } from '../../src/lib/sdk/types.js';
import { runApPaymentClose } from '../../src/services/accounting/ap-payment-close.js';
import { runApPaymentDraft } from '../../src/services/accounting/ap-payment-draft.js';
import { runArReceiptClose } from '../../src/services/accounting/ar-receipt-close.js';
import { SYNTHETIC_WORLD } from './world.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'priority-acct-p3-apar-'));
  tempDirs.push(dir);
  return dir;
}

function makeWriteConfig(stateDir: string): Config {
  const accounting = loadAccountingConfig(
    {
      PRIORITY_ACCOUNTING_MODE: 'write',
      PRIORITY_ACCOUNTING_STATE_DIR: stateDir,
      PRIORITY_APPROVAL_DELIVERY: 'outofband',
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

function extractOobCode(filePath: string): string {
  const txt = readFileSync(filePath, 'utf8');
  const m = /^code=([A-Z2-9-]+)$/m.exec(txt);
  if (!m) throw new Error('No code in out-of-band approval file');
  return m[1];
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 3: CLOSETIV (acct_ar_receipt_close) & QINVOICES/CLOSEQIV (acct_ap_payment_draft/close)', () => {
  it('closes AR receipt via CLOSETIV using CUSTNAME+STATDES filter (never IVNUM=T...) and verifies OData even after teardown timeout', async () => {
    const stateDir = makeTempDir();
    const config = makeWriteConfig(stateDir);
    let closed = false;

    const fakeClient = makeFakeClient(async (path, params) => {
      const filter = String(params?.$filter ?? '');
      if (path === 'ACCDATES') {
        return {
          value: [{ FROMDATE: '2026-04-01', TODATE: '2026-04-30', OPENFLAG: 'Y', CLOSED: 'N' }],
        };
      }
      if (path === 'TINVOICES') {
        if (filter.includes(`IVNUM eq '${SYNTHETIC_WORLD.drafts.inv1}'`)) {
          if (closed) return { value: [] };
          return {
            value: [
              {
                IVNUM: SYNTHETIC_WORLD.drafts.inv1,
                CUSTNAME: SYNTHETIC_WORLD.customers.primary,
                IVDATE: '2026-04-12T00:00:00Z',
                FINAL: '',
                STATDES: 'טיוטא',
                TOTPRICE: 850,
                DIFF: 0,
              },
            ],
          };
        }
        if (filter.includes("FINAL eq 'Y'")) {
          return {
            value: closed
              ? [
                  {
                    IVNUM: SYNTHETIC_WORLD.finals.rcpt1,
                    CUSTNAME: SYNTHETIC_WORLD.customers.primary,
                    IVDATE: '2026-04-12T00:00:00Z',
                    FINAL: 'Y',
                    FNCNUM: SYNTHETIC_WORLD.finals.pinv1,
                    TOTPRICE: 850,
                    DIFF: 0,
                  },
                ]
              : [],
          };
        }
      }
      return { value: [] };
    });

    let observedJob: SdkWorkerJob | undefined;
    const runSdkJob = async (job: SdkWorkerJob) => {
      observedJob = job;
      closed = true;
      // Simulate CLOSETIV committing on Priority while activateEnd() hangs (teardownTimedOut=true)
      return {
        ok: true,
        dispatched: true,
        outcome: 'end' as const,
        steps: [],
        formMessages: [],
        teardownTimedOut: true,
        poisoned: true,
      };
    };

    const preview = await runArReceiptClose(
      fakeClient,
      config,
      {
        items: [
          {
            ivnum: SYNTHETIC_WORLD.drafts.inv1,
            custName: SYNTHETIC_WORLD.customers.primary,
            expectedTotal: '850.00',
          },
        ],
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(preview.status).toBe('preview');
    const code = extractOobCode(
      (preview.approval as { outOfBandChannel: string }).outOfBandChannel,
    );

    const res = await runArReceiptClose(
      fakeClient,
      config,
      {
        items: [
          {
            ivnum: SYNTHETIC_WORLD.drafts.inv1,
            custName: SYNTHETIC_WORLD.customers.primary,
            expectedTotal: '850.00',
          },
        ],
        dryRun: false,
        approvalCode: code,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );

    expect(res.status).toBe('done');
    expect(res.verified).toBe(true);
    expect(res.finalIvnum).toBe(SYNTHETIC_WORLD.finals.rcpt1);
    expect(res.fncnum).toBe(SYNTHETIC_WORLD.finals.pinv1);

    // Assert Priority 25.1+ bug workaround: locate filter uses CUSTNAME + STATDES='טיוטא', NOT IVNUM!
    expect(observedJob?.kind).toBe('procedure');
    if (observedJob?.kind === 'procedure') {
      expect(observedJob.contract.name).toBe('CLOSETIV');
      const filterFields = observedJob.contract.locate?.filter.map((f) => f.field);
      expect(filterFields).toEqual(['CUSTNAME', 'STATDES']);
      expect(filterFields).not.toContain('IVNUM');
    }
  });

  it('enforces OVERPAY refusal, two-step partial PAYFLAG->DEBIT edit, resume from flagged-needs-debit-edit, advance without ACCNAME, and CLOSEQIV guard', async () => {
    const stateDir = makeTempDir();
    const config = makeWriteConfig(stateDir);

    let draftExists = false;
    let paymentClosed = false;
    let hfncLines: Array<Record<string, unknown>> = [];

    const fakeClient = makeFakeClient(async (path, params) => {
      const filter = String(params?.$filter ?? '');
      if (path === 'ACCDATES') {
        return {
          value: [{ FROMDATE: '2026-04-01', TODATE: '2026-04-30', OPENFLAG: 'Y', CLOSED: 'N' }],
        };
      }
      if (path === 'PINVOICES') {
        return {
          value: [
            {
              IVNUM: SYNTHETIC_WORLD.finals.pinv1,
              SUPNAME: SYNTHETIC_WORLD.suppliers.local,
              TOTPRICE: 1000,
              IVBALANCE: 1000,
              FINAL: 'Y',
            },
          ],
        };
      }
      if (path === 'QINVOICES') {
        if (!draftExists && !paymentClosed) return { value: [] };
        const tot = hfncLines.reduce((s, r) => s + Number(r.DEBIT ?? 0), 0);
        if (paymentClosed) {
          return {
            value: [
              {
                IVNUM: 'QP260001',
                ACCNAME: SYNTHETIC_WORLD.suppliers.local,
                CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA,
                BOOKNUM: 'PAY-2026-001',
                IVDATE: '2026-04-20T00:00:00Z',
                PAYDATE: '2026-04-20T00:00:00Z',
                FINAL: 'Y',
                FNCNUM: 'OV260001',
                TOTPRICE: Number(tot.toFixed(2)),
              },
            ],
          };
        }
        return {
          value: [
            {
              IVNUM: SYNTHETIC_WORLD.drafts.inv1,
              ACCNAME: SYNTHETIC_WORLD.suppliers.local,
              CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA,
              BOOKNUM: 'PAY-2026-001',
              IVDATE: '2026-04-20T00:00:00Z',
              PAYDATE: '2026-04-20T00:00:00Z',
              FINAL: '',
              TOTPRICE: Number(tot.toFixed(2)),
            },
          ],
        };
      }
      if (path.includes('HFNCITEMS_SUBFORM')) {
        return { value: hfncLines };
      }
      return { value: filter ? [] : [] };
    });

    // 1. Refuse OVERPAY (1200 > 1000 balance)
    const overpay = await runApPaymentDraft(
      fakeClient,
      config,
      {
        accName: SYNTHETIC_WORLD.suppliers.local,
        cashName: SYNTHETIC_WORLD.cashbooks.bankA,
        booknum: 'PAY-2026-001',
        ivDate: '2026-04-20',
        payDate: '2026-04-20',
        details: 'Supplier transfer',
        marks: [{ ivnum: SYNTHETIC_WORLD.finals.pinv1, paySum: '1200.00' }],
        dryRun: true,
      },
      {
        stateDir,
        companyScope: SYNTHETIC_WORLD.company,
        runSdkJob: async () => ({
          ok: true,
          dispatched: false,
          outcome: 'ok',
          steps: [],
          formMessages: [],
        }),
      },
    );
    expect(overpay.status).toBe('refused');
    expect(overpay.refusal?.code).toBe('OVERPAY');

    // 2. Simulate partial interruption right after PAYFLAG='Y' (HFNCITEMS has full 1000.00 instead of 400.00)
    draftExists = true;
    hfncLines = [{ FNCIREF1: SYNTHETIC_WORLD.finals.pinv1, DEBIT: 1000 }];

    // 2a. acct_ap_payment_close MUST REFUSE with PARTIAL_PAYMENT_DEBIT_NOT_EDITED!
    const blockedClose = await runApPaymentClose(
      fakeClient,
      config,
      {
        items: [
          {
            ivnum: SYNTHETIC_WORLD.drafts.inv1,
            booknum: 'PAY-2026-001',
            accName: SYNTHETIC_WORLD.suppliers.local,
            expectedTotal: '1000.00',
            expectedMarks: [{ ivnum: SYNTHETIC_WORLD.finals.pinv1, paySum: '400.00' }],
          },
        ],
        dryRun: true,
      },
      {
        stateDir,
        companyScope: SYNTHETIC_WORLD.company,
        runSdkJob: async () => ({
          ok: true,
          dispatched: false,
          outcome: 'ok',
          steps: [],
          formMessages: [],
        }),
      },
    );
    expect(blockedClose.status).toBe('refused');
    expect(blockedClose.refusal?.code).toBe('PARTIAL_PAYMENT_DEBIT_NOT_EDITED');

    // 2b. Preview resume of acct_ap_payment_draft identifies stage='flagged-needs-debit-edit'
    const resumePreview = await runApPaymentDraft(
      fakeClient,
      config,
      {
        accName: SYNTHETIC_WORLD.suppliers.local,
        cashName: SYNTHETIC_WORLD.cashbooks.bankA,
        booknum: 'PAY-2026-001',
        ivDate: '2026-04-20',
        payDate: '2026-04-20',
        details: 'Partial + advance',
        marks: [{ ivnum: SYNTHETIC_WORLD.finals.pinv1, paySum: '400.00', isPartial: true }],
        advance: { amount: '150.00', details: 'Advance' },
        resumeDraftIvnum: SYNTHETIC_WORLD.drafts.inv1,
        dryRun: true,
      },
      {
        stateDir,
        companyScope: SYNTHETIC_WORLD.company,
        runSdkJob: async () => ({
          ok: true,
          dispatched: false,
          outcome: 'ok',
          steps: [],
          formMessages: [],
        }),
      },
    );
    expect(resumePreview.status).toBe('preview');
    expect(resumePreview.action).toBe('resume-draft');
    expect((resumePreview.stages as Array<{ stage: string }>)[0].stage).toBe(
      'flagged-needs-debit-edit',
    );

    // 3. Execute resume: MUST skip HFNCITEMS2, edit HFNCITEMS.DEBIT=400.00, add advance WITHOUT ACCNAME!
    let resumeJob: SdkWorkerJob | undefined;
    const resumed = await runApPaymentDraft(
      fakeClient,
      config,
      {
        accName: SYNTHETIC_WORLD.suppliers.local,
        cashName: SYNTHETIC_WORLD.cashbooks.bankA,
        booknum: 'PAY-2026-001',
        ivDate: '2026-04-20',
        payDate: '2026-04-20',
        details: 'Partial + advance',
        marks: [{ ivnum: SYNTHETIC_WORLD.finals.pinv1, paySum: '400.00', isPartial: true }],
        advance: { amount: '150.00', details: 'Advance' },
        resumeDraftIvnum: SYNTHETIC_WORLD.drafts.inv1,
        dryRun: false,
      },
      {
        stateDir,
        companyScope: SYNTHETIC_WORLD.company,
        runSdkJob: async (job) => {
          resumeJob = job;
          hfncLines = [
            { FNCIREF1: SYNTHETIC_WORLD.finals.pinv1, DEBIT: 400 },
            { DEBIT: 150, DETAILS: 'Advance' },
          ];
          return { ok: true, dispatched: true, outcome: 'ok', steps: [], formMessages: [] };
        },
      },
    );
    expect(resumed.status).toBe('done');
    expect(resumed.verified).toBe(true);
    expect(resumed.total).toBe('550.00');
    expect(resumeJob?.kind).toBe('form-edit');
    if (resumeJob?.kind === 'form-edit') {
      // Skipped HFNCITEMS2 since already flagged!
      expect(
        resumeJob.contract.steps.some(
          (s) => s.action === 'enterSubform' && s.subform === 'HFNCITEMS2',
        ),
      ).toBe(false);
      // Advance row MUST NEVER write ACCNAME!
      const newRowIdx = resumeJob.contract.steps.findIndex((s) => s.action === 'newRow');
      const advanceSteps = resumeJob.contract.steps.slice(newRowIdx);
      expect(advanceSteps.some((s) => s.column === 'ACCNAME')).toBe(false);
    }

    // 4. Now acct_ap_payment_close succeeds with Approval v2 and verifies permanent QP260001!
    const closePreview = await runApPaymentClose(
      fakeClient,
      config,
      {
        items: [
          {
            ivnum: SYNTHETIC_WORLD.drafts.inv1,
            booknum: 'PAY-2026-001',
            accName: SYNTHETIC_WORLD.suppliers.local,
            expectedTotal: '550.00',
            expectedMarks: [{ ivnum: SYNTHETIC_WORLD.finals.pinv1, paySum: '400.00' }],
            expectedAdvance: '150.00',
          },
        ],
        dryRun: true,
      },
      {
        stateDir,
        companyScope: SYNTHETIC_WORLD.company,
        runSdkJob: async () => ({
          ok: true,
          dispatched: false,
          outcome: 'ok',
          steps: [],
          formMessages: [],
        }),
      },
    );
    expect(closePreview.status).toBe('preview');
    const code = extractOobCode(
      (closePreview.approval as { outOfBandChannel: string }).outOfBandChannel,
    );

    const closedRes = await runApPaymentClose(
      fakeClient,
      config,
      {
        items: [
          {
            ivnum: SYNTHETIC_WORLD.drafts.inv1,
            booknum: 'PAY-2026-001',
            accName: SYNTHETIC_WORLD.suppliers.local,
            expectedTotal: '550.00',
            expectedMarks: [{ ivnum: SYNTHETIC_WORLD.finals.pinv1, paySum: '400.00' }],
            expectedAdvance: '150.00',
          },
        ],
        dryRun: false,
        approvalCode: code,
      },
      {
        stateDir,
        companyScope: SYNTHETIC_WORLD.company,
        runSdkJob: async (job) => {
          expect(job.kind).toBe('procedure');
          if (job.kind === 'procedure') {
            expect(job.contract.name).toBe('CLOSEQIV');
            expect(job.contract.locate?.filter[0].field).toBe('BOOKNUM');
          }
          paymentClosed = true;
          return { ok: true, dispatched: true, outcome: 'end', steps: [], formMessages: [] };
        },
      },
    );
    expect(closedRes.status).toBe('done');
    expect(closedRes.verified).toBe(true);
    expect(closedRes.finalIvnum).toBe('QP260001');
    expect(closedRes.fncnum).toBe('OV260001');
  });
});
