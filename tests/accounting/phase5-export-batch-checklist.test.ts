import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { PriorityClient } from '../../src/client/priority-client.js';
import type { Config } from '../../src/config.js';
import { loadConfig } from '../../src/config.js';
import { loadAccountingConfig } from '../../src/lib/accounting/config.js';
import {
  crossCheckPcn874AgainstWorkpaper,
  parsePcn874Text,
} from '../../src/lib/accounting/math/pcn874.js';
import { serializeAccountingOutcome } from '../../src/lib/accounting/serializer.js';
import type { SdkWorkerJob } from '../../src/lib/sdk/types.js';
import { createLogger } from '../../src/logger.js';
import { createServer } from '../../src/server.js';
import { runJeDraft } from '../../src/services/accounting/je-draft.js';
import { runJePost } from '../../src/services/accounting/je-post.js';
import { runPeriodStatus } from '../../src/services/accounting/periods.js';
import { runVatExport } from '../../src/services/accounting/vat-export.js';
import { SYNTHETIC_WORLD } from './world.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeWriteConfig(
  stateDir: string,
  exportDir: string,
  extraEnv: Record<string, string> = {},
): Config {
  const accounting = loadAccountingConfig(
    {
      PRIORITY_ACCOUNTING_MODE: 'write',
      PRIORITY_ACCOUNTING_STATE_DIR: stateDir,
      PRIORITY_ACCOUNTING_EXPORT_DIR: exportDir,
      PRIORITY_APPROVAL_DELIVERY: 'outofband',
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
  createHandler?: (form: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>,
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
    create: createHandler ?? (async () => ({})),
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

describe('Phase 5: PCN874 export, bounded batching, payroll/recurring/opening, closing checklist & 26-tool surface', () => {
  it('parses PCN874 files, verifies exact-cent match against acct_vat_workpaper, saves private 0600 files, and returns incomplete on a 0.01 mismatch', async () => {
    const stateDir = makeTempDir('p5-state-');
    const exportDir = makeTempDir('p5-export-');
    const config = makeWriteConfig(stateDir, exportDir);

    const fakeClient = makeFakeClient(async (path) => {
      if (path === 'AINVOICES') {
        return {
          value: [
            {
              IVNUM: 'IN260001',
              DEBIT: 'D',
              IVDATE: '2026-04-10T00:00:00Z',
              FINAL: 'Y',
              DISPRICE: 1000,
              VAT: 180,
              TOTPRICE: 1180,
            },
          ],
        };
      }
      if (path === 'EINVOICES' || path === 'CINVOICES') return { value: [] };
      if (path === 'PINVOICES') {
        return {
          value: [
            {
              IVNUM: 'GI260001',
              SUPNAME: SYNTHETIC_WORLD.suppliers.local,
              DEBIT: 'D',
              IVDATE: '2026-04-12T00:00:00Z',
              FINAL: 'Y',
              DISPRICE: 500,
              VAT: 90,
              TOTPRICE: 590,
            },
          ],
        };
      }
      return { value: [] };
    });

    // 1. Refuse exportDir inside Git worktree!
    const inRepo = await runVatExport(
      fakeClient,
      config,
      { fromDate: '2026-04-01', toDate: '2026-04-30', dryRun: true },
      {
        stateDir,
        exportDir: resolve(process.cwd(), 'tmp-exports'),
        companyScope: SYNTHETIC_WORLD.company,
        runSdkJob: async () => ({
          ok: true,
          dispatched: false,
          outcome: 'end',
          steps: [],
          formMessages: [],
        }),
      },
    );
    expect(inRepo.status).toBe('refused');
    expect(inRepo.refusal?.code).toBe('EXPORT_DIR_IN_GIT');

    // 2. Exact match export -> done + saves private files + submittedToTaxAuthority=false
    const preview = await runVatExport(
      fakeClient,
      config,
      { fromDate: '2026-04-01', toDate: '2026-04-30', dryRun: true },
      {
        stateDir,
        exportDir,
        companyScope: SYNTHETIC_WORLD.company,
        runSdkJob: async () => ({
          ok: true,
          dispatched: false,
          outcome: 'end',
          steps: [],
          formMessages: [],
        }),
      },
    );
    expect(preview.status).toBe('preview');
    const code = extractOobCode(
      (preview.approval as { outOfBandChannel: string }).outOfBandChannel,
    );

    const exactPcnText =
      'OUTPUT_VAT=180.00\nINPUT_VAT=90.00\nNET_VAT=90.00\nSALES_DOCS=1\nPURCHASE_DOCS=1\n';
    const htmlSummary = '<html><body><h1>VAT Summary</h1></body></html>';

    const exported = await runVatExport(
      fakeClient,
      config,
      { fromDate: '2026-04-01', toDate: '2026-04-30', dryRun: false, approvalCode: code },
      {
        stateDir,
        exportDir,
        companyScope: SYNTHETIC_WORLD.company,
        runSdkJob: async () => ({
          ok: true,
          dispatched: true,
          outcome: 'end',
          steps: [],
          formMessages: [],
          downloads: [
            {
              url: 'https://erp.example.com/netfiles/pcn874.txt',
              contentType: 'text/plain',
              byteLength: Buffer.byteLength(exactPcnText),
              sha256: 'abc',
              contentBase64: Buffer.from(exactPcnText, 'utf8').toString('base64'),
            },
            {
              url: 'https://erp.example.com/netfiles/vat.html',
              contentType: 'text/html',
              byteLength: Buffer.byteLength(htmlSummary),
              sha256: 'def',
              contentBase64: Buffer.from(htmlSummary, 'utf8').toString('base64'),
            },
          ],
        }),
      },
    );

    expect(exported.status).toBe('done');
    expect(exported.verified).toBe(true);
    expect(exported.submittedToTaxAuthority).toBe(false);
    const artifacts = exported.artifacts as Array<{ relativePath: string; byteLength: number }>;
    expect(artifacts).toHaveLength(2);
    const savedPath = join(exportDir, artifacts[0].relativePath);
    expect(existsSync(savedPath)).toBe(true);
    expect(statSync(savedPath).mode & 0o777).toBe(0o600);

    // 3. 1-agora (0.01) mismatch MUST return status='incomplete'!
    const stateDir2 = makeTempDir('p5-state2-');
    const config2 = makeWriteConfig(stateDir2, exportDir);
    const prev2 = await runVatExport(
      fakeClient,
      config2,
      { fromDate: '2026-04-01', toDate: '2026-04-30', dryRun: true },
      {
        stateDir: stateDir2,
        exportDir,
        companyScope: SYNTHETIC_WORLD.company,
        runSdkJob: async () => ({
          ok: true,
          dispatched: false,
          outcome: 'end',
          steps: [],
          formMessages: [],
        }),
      },
    );
    const code2 = extractOobCode((prev2.approval as { outOfBandChannel: string }).outOfBandChannel);
    const offByOneAgora = 'OUTPUT_VAT=180.01\nINPUT_VAT=90.00\nNET_VAT=90.01\n';

    const mismatch = await runVatExport(
      fakeClient,
      config2,
      { fromDate: '2026-04-01', toDate: '2026-04-30', dryRun: false, approvalCode: code2 },
      {
        stateDir: stateDir2,
        exportDir,
        companyScope: SYNTHETIC_WORLD.company,
        runSdkJob: async () => ({
          ok: true,
          dispatched: true,
          outcome: 'end',
          steps: [],
          formMessages: [],
          downloads: [
            {
              url: 'https://erp.example.com/netfiles/pcn874.txt',
              contentType: 'text/plain',
              byteLength: Buffer.byteLength(offByOneAgora),
              sha256: 'bad',
              contentBase64: Buffer.from(offByOneAgora, 'utf8').toString('base64'),
            },
          ],
        }),
      },
    );
    expect(mismatch.status).toBe('incomplete');
    expect(mismatch.verified).toBe(false);
    expect(mismatch.refusal?.code).toBe('PCN874_WORKPAPER_MISMATCH');

    // Pure PCN874 fixed-width record parser unit check
    const fixedLineS = 'S000000000202604100000000000001000000180+0000001000';
    const fixedLineT = 'T000000000202604120000000000002000000090+0000000500';
    const parsedFixed = parsePcn874Text(`O000000000\n${fixedLineS}\n${fixedLineT}\nX000000000`);
    const chk = crossCheckPcn874AgainstWorkpaper(parsedFixed, {
      outputVat: '180.00',
      inputVat: '90.00',
      netVat: '90.00',
    });
    expect(chk.matched).toBe(true);
  });

  it('runs bounded sequential acct_je_post batches up to jeBatchMax, stops on first non-done without dispatching remaining items, and refuses >24KB Tier 3 approval payloads', async () => {
    const stateDir = makeTempDir('p5-batch-');
    const exportDir = makeTempDir('p5-exp-');
    const config = makeWriteConfig(stateDir, exportDir, {
      PRIORITY_ACCOUNTING_JE_BATCH_MAX: '5',
    });

    const posted = new Set<string>();
    const drafts: Record<string, { ref: string; total: number; finalId: string }> = {
      T10001: { ref: 'BL00000000000001', total: 100, finalId: 'GI260001' },
      T10002: { ref: 'BL00000000000002', total: 200, finalId: 'GI260002' },
      T10003: { ref: 'BL00000000000003', total: 300, finalId: 'GI260003' },
    };

    const fakeClient = makeFakeClient(async (path, params) => {
      const filter = String(params?.$filter ?? '');
      if (path === 'ACCDATES') {
        return {
          value: [{ FROMDATE: '2026-04-01', TODATE: '2026-04-30', OPENFLAG: 'Y', CLOSED: 'N' }],
        };
      }
      if (path === 'FNCTRANS') {
        for (const [id, info] of Object.entries(drafts)) {
          if (filter.includes(`FNCNUM eq '${id}'`)) {
            if (posted.has(id)) return { value: [] };
            return {
              value: [
                {
                  FNCNUM: id,
                  FNCREF: info.ref,
                  FINAL: '',
                  BALDATE: '2026-04-15T00:00:00Z',
                  SUMDEBIT: info.total,
                  SUMCREDIT: info.total,
                },
              ],
            };
          }
          if (filter.includes(`FNCREF eq '${info.ref}'`)) {
            return {
              value: posted.has(id)
                ? [
                    {
                      FNCNUM: info.finalId,
                      FNCREF: info.ref,
                      FINAL: 'Y',
                      SUMDEBIT: info.total,
                      SUMCREDIT: info.total,
                    },
                  ]
                : [
                    {
                      FNCNUM: id,
                      FNCREF: info.ref,
                      FINAL: '',
                      SUMDEBIT: info.total,
                      SUMCREDIT: info.total,
                    },
                  ],
            };
          }
        }
      }
      if (path.includes('FNCITEMS_SUBFORM')) {
        const key = Object.entries(drafts).find(
          ([id, info]) => path.includes(`'${id}'`) || path.includes(`'${info.finalId}'`),
        );
        const amt = key ? key[1].total : 0;
        return {
          value: [
            { ACCNAME: SYNTHETIC_WORLD.accounts.expense, DEBIT1: amt, CREDIT1: 0 },
            { ACCNAME: SYNTHETIC_WORLD.accounts.bankA, DEBIT1: 0, CREDIT1: amt },
          ],
        };
      }
      return { value: [] };
    });

    const dispatchedIds: string[] = [];
    const runSdkJob = async (job: SdkWorkerJob) => {
      if (job.kind === 'procedure') {
        const target = job.contract.inputDialogs?.[0]?.assignments?.[0]?.value ?? '';
        dispatchedIds.push(target);
        // Item #1 posts cleanly; Item #2 fails to appear in OData readback -> Item #3 MUST NOT BE DISPATCHED!
        if (target === 'T10001') posted.add('T10001');
        return { ok: true, dispatched: true, outcome: 'end' as const, steps: [], formMessages: [] };
      }
      throw new Error('Unexpected job');
    };

    const items = [
      { fncnum: 'T10001', expectedFncRef: 'BL00000000000001', expectedTotal: '100.00' },
      { fncnum: 'T10002', expectedFncRef: 'BL00000000000002', expectedTotal: '200.00' },
      { fncnum: 'T10003', expectedFncRef: 'BL00000000000003', expectedTotal: '300.00' },
    ];

    const preview = await runJePost(
      fakeClient,
      config,
      { items, dryRun: true },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );
    expect(preview.status).toBe('preview');
    const code = extractOobCode(
      (preview.approval as { outOfBandChannel: string }).outOfBandChannel,
    );

    const res = await runJePost(
      fakeClient,
      config,
      { items, dryRun: false, approvalCode: code },
      { stateDir, companyScope: SYNTHETIC_WORLD.company, runSdkJob },
    );

    expect(res.status).toBe('unverified');
    expect(dispatchedIds).toEqual(['T10001', 'T10002']); // T10003 NEVER dispatched!
    const results = res.results as Array<{ draftFncnum: string; status: string }>;
    expect(results.map((r) => [r.draftFncnum, r.status])).toEqual([
      ['T10001', 'done'],
      ['T10002', 'unverified'],
      ['T10003', 'skipped'],
    ]);

    // Tier 3 approval list > 24KB MUST refuse APPROVAL_PAYLOAD_TOO_LARGE (never truncate!)
    const oversized = serializeAccountingOutcome(
      {
        status: 'preview',
        step: 'acct_je_post',
        verified: false,
        nextAction: 'needs-approval',
        approval: { approvalId: 'a1' },
        items: Array.from({ length: 400 }, (_, i) => ({
          fncnum: `T1${String(i).padStart(4, '0')}`,
          detail: 'x'.repeat(80),
        })),
      },
      { isTier3Approval: true },
    );
    expect(oversized.isError).toBe(true);
    expect((oversized.structuredContent as { refusal?: { code?: string } }).refusal?.code).toBe(
      'APPROVAL_PAYLOAD_TOO_LARGE',
    );
  });

  it('supports payroll/recurring/opening JE modes (blocking opening bank lines) and read-only month-end closing checklist', async () => {
    const stateDir = makeTempDir('p5-misc-');
    const exportDir = makeTempDir('p5-misc-exp-');
    const config = makeWriteConfig(stateDir, exportDir);

    let openDrafts: Array<Record<string, unknown>> = [
      { FNCNUM: 'T10001', FINAL: '', BALDATE: '2026-04-15T00:00:00Z', SUMDEBIT: 100 },
    ];
    let unreconciledBank: Array<Record<string, unknown>> = [
      { CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA, KLINE: 1, ERECONNUM: 0 },
    ];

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
            { ACCNAME: SYNTHETIC_WORLD.accounts.bankA, CASHNAME: SYNTHETIC_WORLD.cashbooks.bankA },
          ],
        };
      }
      if (path === 'FNCTRANS') {
        if (filter.includes("FINAL ne 'Y'")) return { value: openDrafts };
        return { value: [] };
      }
      if (path === 'BANKLINESA') return { value: unreconciledBank };
      if (path === 'TRIALBAL') {
        return {
          value: [
            { ACCNAME: SYNTHETIC_WORLD.accounts.bankA, DEBIT: 1000, CREDIT: 0 },
            { ACCNAME: SYNTHETIC_WORLD.accounts.expense, DEBIT: 0, CREDIT: 1000 },
          ],
        };
      }
      if (['AINVOICES', 'EINVOICES', 'CINVOICES', 'PINVOICES'].includes(path)) {
        return { value: [] };
      }
      return { value: [] };
    });

    // 1. Opening mode refuses includesBankStatementLines=true
    const badOpening = await runJeDraft(
      fakeClient,
      config,
      {
        mode: 'opening',
        balDate: '2026-04-01',
        details: 'Opening 2026',
        opening: { fiscalYear: '2026', includesBankStatementLines: true },
        lines: [
          { accName: SYNTHETIC_WORLD.accounts.bankA, debit: '500.00', credit: '0.00' },
          { accName: SYNTHETIC_WORLD.accounts.expense, debit: '0.00', credit: '500.00' },
        ],
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company },
    );
    expect(badOpening.status).toBe('refused');
    expect(badOpening.refusal?.code).toBe('OPENING_BANK_LINES_FORBIDDEN');

    // 2. Payroll & recurring previews build exact deterministic keys (`PAY:202604`, `RC...`)
    const payPreview = await runJeDraft(
      fakeClient,
      config,
      {
        mode: 'payroll',
        balDate: '2026-04-30',
        details: 'April payroll',
        payroll: { yearMonth: '202604' },
        lines: [
          { accName: SYNTHETIC_WORLD.accounts.expense, debit: '10000.00', credit: '0.00' },
          { accName: SYNTHETIC_WORLD.accounts.bankA, debit: '0.00', credit: '10000.00' },
        ],
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company },
    );
    expect(payPreview.status).toBe('preview');
    expect(payPreview.fncRef).toBe('PAY:202604');

    const recPreview = await runJeDraft(
      fakeClient,
      config,
      {
        mode: 'recurring',
        balDate: '2026-04-30',
        details: 'Monthly rent',
        recurring: { scheduleId: 'RENT', periodKey: '202604' },
        lines: [
          { accName: SYNTHETIC_WORLD.accounts.expense, debit: '3000.00', credit: '0.00' },
          { accName: SYNTHETIC_WORLD.accounts.bankA, debit: '0.00', credit: '3000.00' },
        ],
        dryRun: true,
      },
      { stateDir, companyScope: SYNTHETIC_WORLD.company },
    );
    expect(recPreview.status).toBe('preview');
    expect(String(recPreview.fncRef)).toMatch(/^RC[A-Z2-7]{14}$/);

    // 3. Closing checklist with blockers -> readyToClose=false, blockers=2
    const blockedCheck = await runPeriodStatus(
      fakeClient,
      { checklist: true, fromDate: '2026-04-01', toDate: '2026-04-30' },
      { config },
    );
    expect(blockedCheck.status).toBe('done');
    expect((blockedCheck.closingChecklist as { readyToClose: boolean }).readyToClose).toBe(false);
    expect(blockedCheck.counts?.blockers).toBe(2);

    // 4. Clear blockers -> readyToClose=true, blockers=0
    openDrafts = [];
    unreconciledBank = [];
    const cleanCheck = await runPeriodStatus(
      fakeClient,
      { checklist: true, fromDate: '2026-04-01', toDate: '2026-04-30' },
      { config },
    );
    expect(cleanCheck.status).toBe('done');
    expect((cleanCheck.closingChecklist as { readyToClose: boolean }).readyToClose).toBe(true);
    expect(cleanCheck.counts?.blockers).toBe(0);
  });

  it('registers all 26 core acct_* tools + 5 SOP resources in write mode, 9 in read mode, 0 in off mode, and exposes accounting profile without generic writes', async () => {
    const stateDir = makeTempDir('p5-reg-');
    const exportDir = makeTempDir('p5-reg-exp-');

    const inspect = async (env: NodeJS.ProcessEnv) => {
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
      const client = new Client({ name: 'p5-reg-test', version: '1.0.0' });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);
      try {
        const [{ tools }, { resources }] = await Promise.all([
          client.listTools(),
          client.listResources(),
        ]);
        return {
          allTools: tools.map((t) => t.name),
          acctTools: tools
            .filter((t) => t.name.startsWith('acct_'))
            .map((t) => t.name)
            .sort(),
          acctResources: resources
            .filter((r) => r.uri.startsWith('priority://accounting/'))
            .map((r) => r.uri)
            .sort(),
        };
      } finally {
        await client.close();
        await server.close();
      }
    };

    const offMode = await inspect({});
    expect(offMode.allTools).toHaveLength(128);
    expect(offMode.acctTools).toHaveLength(0);
    expect(offMode.acctResources).toHaveLength(0);

    const readMode = await inspect({ PRIORITY_ACCOUNTING_MODE: 'read' });
    expect(readMode.acctTools).toHaveLength(9);
    expect(readMode.acctResources).toHaveLength(5);

    const writeMode = await inspect({
      PRIORITY_ACCOUNTING_MODE: 'write',
      PRIORITY_ACCOUNTING_STATE_DIR: stateDir,
      PRIORITY_ACCOUNTING_EXPORT_DIR: exportDir,
    });
    expect(writeMode.acctTools).toHaveLength(26);
    expect(writeMode.acctResources).toHaveLength(5);

    const accountingProfile = await inspect({
      PRIORITY_ACCOUNTING_MODE: 'write',
      PRIORITY_ACCOUNTING_STATE_DIR: stateDir,
      PRIORITY_ACCOUNTING_EXPORT_DIR: exportDir,
      PRIORITY_TOOL_PROFILE: 'accounting',
    });
    expect(accountingProfile.acctTools).toHaveLength(26);
    expect(accountingProfile.allTools).toContain('priority_close_invoice');
    expect(accountingProfile.allTools).toContain('priority_print_document');
    expect(accountingProfile.allTools).toContain('priority_ar_open_items');
    expect(accountingProfile.allTools).toContain('priority_customer_receipts_cheques');
    // Generic write tools are NEVER exposed in the accounting profile!
    expect(accountingProfile.allTools).not.toContain('priority_create_record');
    expect(accountingProfile.allTools).not.toContain('priority_update_record');
  });
});
