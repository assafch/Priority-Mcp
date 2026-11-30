import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PriorityClient } from '../../src/client/priority-client.js';
import { WebSdkSession } from '../../src/client/web-sdk.js';
import type { Config } from '../../src/config.js';
import { loadAccountingConfig } from '../../src/lib/accounting/config.js';
import { executeSdkJob } from '../../src/lib/sdk/procedure.js';
import type { SdkProcStep, SdkWorkerJob, WebSdkModule } from '../../src/lib/sdk/types.js';
import { runJeDraft } from '../../src/services/accounting/je-draft.js';
import { runJePost } from '../../src/services/accounting/je-post.js';
import { runJeRound } from '../../src/services/accounting/je-round.js';
import { SYNTHETIC_WORLD } from './world.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'priority-acct-p3-fx-'));
  tempDirs.push(dir);
  return dir;
}

function makeWriteConfig(stateDir: string, extraEnv: Record<string, string> = {}): Config {
  const accounting = loadAccountingConfig(
    {
      PRIORITY_ACCOUNTING_MODE: 'write',
      PRIORITY_ACCOUNTING_STATE_DIR: stateDir,
      PRIORITY_APPROVAL_DELIVERY: 'outofband',
      PRIORITY_FX_ROUNDING_ACCOUNT: SYNTHETIC_WORLD.accounts.fxRounding,
      ...extraEnv,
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

describe('Phase 3: FX journal drafts (acct_je_draft fx), acct_je_round, and acct_je_post (CLOSEFNC)', () => {
  it('creates an FX draft via Web SDK, plugs a 0.03 local gap without moving FX, and refuses 0.06 or explicit-local plugs', async () => {
    const stateDir = makeTempDir();
    const config = makeWriteConfig(stateDir);
    const fxLines: Array<Record<string, unknown>> = [];
    let draftExists = false;

    const fakeClient = makeFakeClient(async (path, params) => {
      const filter = String(params?.$filter ?? '');
      if (path === 'ACCDATES') {
        return {
          value: [{ FROMDATE: '2026-04-01', TODATE: '2026-04-30', OPENFLAG: 'Y', CLOSED: 'N' }],
        };
      }
      if (path === 'ACCOUNTS') {
        return {
          value: [
            { ACCNAME: SYNTHETIC_WORLD.accounts.expense },
            {
              ACCNAME: SYNTHETIC_WORLD.accounts.bankA,
              CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA,
            },
            { ACCNAME: SYNTHETIC_WORLD.accounts.fxRounding },
          ],
        };
      }
      if (path === 'FNCTRANS') {
        if (!draftExists) return { value: [] };
        const sumD = fxLines.reduce((s, r) => s + Number(r.DEBIT1 ?? 0), 0);
        const sumC = fxLines.reduce((s, r) => s + Number(r.CREDIT1 ?? 0), 0);
        return {
          value: [
            {
              FNCNUM: SYNTHETIC_WORLD.drafts.je1,
              FNCREF: 'FX20260401',
              FINAL: '',
              BALDATE: '2026-04-15T00:00:00Z',
              CODE3: 'USD',
              SUMDEBIT: Number(sumD.toFixed(2)),
              SUMCREDIT: Number(sumC.toFixed(2)),
            },
          ],
        };
      }
      if (path.includes('FNCITEMS_SUBFORM')) {
        return { value: fxLines };
      }
      return { value: filter ? [] : [] };
    });

    const recordedSteps: SdkWorkerJob[] = [];
    const runSdkJob = async (job: SdkWorkerJob) => {
      recordedSteps.push(job);
      if (job.kind === 'form-edit' && job.contract.form === 'FNCTRANS') {
        const isNew = job.contract.steps.some((s) => s.action === 'newRow' && !draftExists);
        if (isNew) {
          draftExists = true;
          // Simulate Priority FX->local conversion creating a 0.03 local rounding gap (370.03 vs 370.00)
          fxLines.push(
            {
              ACCNAME: SYNTHETIC_WORLD.accounts.expense,
              DEBIT5: 100,
              CREDIT5: 0,
              DEBIT1: 370.03,
              CREDIT1: 0,
            },
            {
              ACCNAME: SYNTHETIC_WORLD.accounts.bankA,
              DEBIT5: 0,
              CREDIT5: 100,
              DEBIT1: 0,
              CREDIT1: 370.0,
            },
          );
        } else {
          // Rounding plug edit
          const accStep = job.contract.steps.find(
            (s) => s.action === 'fieldUpdate' && s.column === 'ACCNAME',
          );
          const dStep = job.contract.steps.find(
            (s) => s.action === 'fieldUpdate' && s.column === 'DEBIT1',
          );
          const cStep = job.contract.steps.find(
            (s) => s.action === 'fieldUpdate' && s.column === 'CREDIT1',
          );
          fxLines.push({
            ACCNAME: accStep?.value,
            DEBIT5: 0,
            CREDIT5: 0,
            DEBIT1: Number(dStep?.value ?? 0),
            CREDIT1: Number(cStep?.value ?? 0),
          });
        }
        return { ok: true, dispatched: true, outcome: 'ok' as const, steps: [], formMessages: [] };
      }
      throw new Error('Unexpected SDK job');
    };

    // 1. Create FX draft via Web SDK
    const created = await runJeDraft(
      fakeClient,
      config,
      {
        mode: 'fx',
        balDate: '2026-04-15',
        details: 'USD vendor charge',
        explicitRef: 'FX20260401',
        fx: { currency: 'USD' },
        lines: [
          {
            accName: SYNTHETIC_WORLD.accounts.expense,
            debit: '0.00',
            credit: '0.00',
            debitFx: '100.00',
            creditFx: '0.00',
          },
          {
            accName: SYNTHETIC_WORLD.accounts.bankA,
            debit: '0.00',
            credit: '0.00',
            debitFx: '0.00',
            creditFx: '100.00',
          },
        ],
        dryRun: false,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );

    expect(created.status).toBe('done');
    expect(created.verified).toBe(true);
    expect(created.localRoundingGap).toBe('0.03');
    expect(created.needsRoundingPlug).toBe(true);

    // 2. Refuse rounding plug when explicitLocalAmountsProvided=true
    const forbiddenPlug = await runJeRound(
      fakeClient,
      config,
      {
        fncnum: SYNTHETIC_WORLD.drafts.je1,
        expectedFncRef: 'FX20260401',
        explicitLocalAmountsProvided: true,
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(forbiddenPlug.status).toBe('refused');
    expect(forbiddenPlug.refusal?.code).toBe('FX_PLUG_FORBIDDEN_WITH_EXPLICIT_LOCAL');

    // 3. Apply 0.03 rounding plug -> local balances at 370.03 while FX remains 100.00 untouched!
    const rounded = await runJeRound(
      fakeClient,
      config,
      {
        fncnum: SYNTHETIC_WORLD.drafts.je1,
        expectedFncRef: 'FX20260401',
        dryRun: false,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(rounded.status).toBe('done');
    expect(rounded.verified).toBe(true);
    expect(rounded.plugSide).toBe('credit');
    expect(rounded.plugAmount).toBe('0.03');
    expect(rounded.totalDebitLocal).toBe('370.03');
    expect(rounded.totalCreditLocal).toBe('370.03');
    expect(rounded.totalDebitFx).toBe('100.00');
    expect(rounded.totalCreditFx).toBe('100.00');

    // 4. Simulate a 0.06 gap -> MUST refuse with FX_ROUNDING_EXCEEDS_CAP!
    fxLines[0].DEBIT1 = 370.09;
    const tooLarge = await runJeRound(
      fakeClient,
      config,
      {
        fncnum: SYNTHETIC_WORLD.drafts.je1,
        expectedFncRef: 'FX20260401',
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(tooLarge.status).toBe('refused');
    expect(tooLarge.refusal?.code).toBe('FX_ROUNDING_EXCEEDS_CAP');
  });

  it('replaces CLOSEFNC wildcard default with exact ^T\\d+$ + op:0, requires Approval v2, and cancels on extra editable field', async () => {
    const stateDir = makeTempDir();
    const config = makeWriteConfig(stateDir);
    let posted = false;

    const fakeClient = makeFakeClient(async (path, params) => {
      const filter = String(params?.$filter ?? '');
      if (path === 'ACCDATES') {
        return {
          value: [{ FROMDATE: '2026-04-01', TODATE: '2026-04-30', OPENFLAG: 'Y', CLOSED: 'N' }],
        };
      }
      if (path === 'FNCTRANS') {
        if (filter.includes(`FNCNUM eq '${SYNTHETIC_WORLD.drafts.je1}'`)) {
          if (posted) return { value: [] };
          return {
            value: [
              {
                FNCNUM: SYNTHETIC_WORLD.drafts.je1,
                FNCREF: 'BL00000000000001',
                FINAL: '',
                BALDATE: '2026-04-15T00:00:00Z',
                SUMDEBIT: 250,
                SUMCREDIT: 250,
              },
            ],
          };
        }
        if (filter.includes("FNCREF eq 'BL00000000000001'")) {
          return {
            value: posted
              ? [
                  {
                    FNCNUM: SYNTHETIC_WORLD.finals.pinv1,
                    FNCREF: 'BL00000000000001',
                    FINAL: 'Y',
                    SUMDEBIT: 250,
                    SUMCREDIT: 250,
                  },
                ]
              : [
                  {
                    FNCNUM: SYNTHETIC_WORLD.drafts.je1,
                    FNCREF: 'BL00000000000001',
                    FINAL: '',
                    SUMDEBIT: 250,
                    SUMCREDIT: 250,
                  },
                ],
          };
        }
      }
      if (path.includes('FNCITEMS_SUBFORM')) {
        return {
          value: [
            { ACCNAME: SYNTHETIC_WORLD.accounts.expense, DEBIT1: 250, CREDIT1: 0 },
            { ACCNAME: SYNTHETIC_WORLD.accounts.bankA, DEBIT1: 0, CREDIT1: 250 },
          ],
        };
      }
      return { value: [] };
    });

    let submittedPayload: { EditFields: Array<Record<string, unknown>> } | undefined;
    let extraDialogField = false;
    let cancelCalled = false;

    const fakeSdkModule: WebSdkModule = {
      login: async () => undefined,
      formStart: async () => {
        throw new Error('Unexpected formStart');
      },
      procStart: async (ename) => {
        expect(ename).toBe('CLOSEFNC');
        const step: SdkProcStep = {
          type: 'inputFields',
          input: {
            EditFields: [
              {
                field: 1,
                fieldName: 'FNCNUM',
                formName: 'FNCTRANS',
                value: 'T1000*', // Priority's live wide wildcard default!
                value2: '',
                op: 0,
              },
              ...(extraDialogField
                ? [{ field: 2, fieldName: 'BALDATE', formName: 'FNCTRANS', value: '' }]
                : []),
            ],
          },
          proc: {
            message: async () => ({ type: 'end' }),
            cancel: async () => {
              cancelCalled = true;
            },
            inputFields: async (ok, data) => {
              expect(ok).toBe(1);
              submittedPayload = data as { EditFields: Array<Record<string, unknown>> };
              posted = true;
              return { type: 'end' };
            },
          },
        };
        return step;
      },
    };

    const session = new WebSdkSession(fakeSdkModule, {
      url: SYNTHETIC_WORLD.wcfUrl,
      tabulaini: 'tabula.ini',
      language: 1,
      profile: { company: SYNTHETIC_WORLD.company },
      appname: 'test',
      appid: 'test',
    });

    const runSdkJob = (job: SdkWorkerJob) => executeSdkJob(session, job);

    // 1. Refuse wildcard input pre-dispatch
    const badWild = await runJePost(
      fakeClient,
      config,
      {
        items: [{ fncnum: 'T1000*', expectedFncRef: 'BL00000000000001', expectedTotal: '250.00' }],
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(badWild.status).toBe('refused');
    expect(badWild.refusal?.code).toBe('NOT_TEMPORARY_DRAFT');

    // 2. Refuse > jeBatchMax (default 1)
    const overCap = await runJePost(
      fakeClient,
      config,
      {
        items: [
          {
            fncnum: SYNTHETIC_WORLD.drafts.je1,
            expectedFncRef: 'BL00000000000001',
            expectedTotal: '250.00',
          },
          {
            fncnum: SYNTHETIC_WORLD.drafts.je2,
            expectedFncRef: 'BL00000000000002',
            expectedTotal: '100.00',
          },
        ],
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(overCap.status).toBe('refused');
    expect(overCap.refusal?.code).toBe('BATCH_LIMIT_EXCEEDED');

    // 3. Preview issues out-of-band Approval v2 (code withheld from preview!)
    const preview = await runJePost(
      fakeClient,
      config,
      {
        items: [
          {
            fncnum: SYNTHETIC_WORLD.drafts.je1,
            expectedFncRef: 'BL00000000000001',
            expectedTotal: '250.00',
          },
        ],
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(preview.status).toBe('preview');
    expect(preview.nextAction).toBe('needs-approval');
    const approval = preview.approval as { approvalCode?: string; outOfBandChannel: string };
    expect(approval.approvalCode).toBeUndefined();
    const oobCode = extractOobCode(approval.outOfBandChannel);

    // 4. First test dialog drift: extra editable field MUST cancel CLOSEFNC without posting!
    extraDialogField = true;
    const cancelledRes = await runJePost(
      fakeClient,
      config,
      {
        items: [
          {
            fncnum: SYNTHETIC_WORLD.drafts.je1,
            expectedFncRef: 'BL00000000000001',
            expectedTotal: '250.00',
          },
        ],
        dryRun: false,
        approvalCode: oobCode,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(cancelledRes.status).toBe('cancelled');
    expect(cancelCalled).toBe(true);
    expect(posted).toBe(false);

    // 5. Fresh stateDir + clean dialog -> replaces T1000* with exact T10001 & verifies FINAL='Y'!
    const stateDir2 = makeTempDir();
    const config2 = makeWriteConfig(stateDir2);
    extraDialogField = false;

    const preview2 = await runJePost(
      fakeClient,
      config2,
      {
        items: [
          {
            fncnum: SYNTHETIC_WORLD.drafts.je1,
            expectedFncRef: 'BL00000000000001',
            expectedTotal: '250.00',
          },
        ],
        dryRun: true,
      },
      { stateDir: stateDir2, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    const oobCode2 = extractOobCode(
      (preview2.approval as { outOfBandChannel: string }).outOfBandChannel,
    );

    const doneRes = await runJePost(
      fakeClient,
      config2,
      {
        items: [
          {
            fncnum: SYNTHETIC_WORLD.drafts.je1,
            expectedFncRef: 'BL00000000000001',
            expectedTotal: '250.00',
          },
        ],
        dryRun: false,
        approvalCode: oobCode2,
      },
      { stateDir: stateDir2, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );

    expect(doneRes.status).toBe('done');
    expect(doneRes.verified).toBe(true);
    expect(doneRes.finalFncnum).toBe(SYNTHETIC_WORLD.finals.pinv1);
    expect(submittedPayload?.EditFields).toHaveLength(1);
    expect(submittedPayload?.EditFields[0]).toMatchObject({
      fieldName: 'FNCNUM',
      formName: 'FNCTRANS',
      op: 0,
      value: SYNTHETIC_WORLD.drafts.je1,
      value2: '',
    });
  });
});
