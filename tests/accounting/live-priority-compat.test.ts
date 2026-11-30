import { describe, expect, it } from 'vitest';
import type { PriorityClient } from '../../src/client/priority-client.js';
import type { WebSdkModule, WebSdkSession } from '../../src/client/web-sdk.js';
import type { Config } from '../../src/config.js';
import { loadAccountingConfig } from '../../src/lib/accounting/config.js';
import {
  crossCheckPcn874AgainstWorkpaper,
  parsePcn874Text,
} from '../../src/lib/accounting/math/pcn874.js';
import { evaluatePeriodDates } from '../../src/lib/accounting/period.js';
import { driveProcedure, executeFormEdit } from '../../src/lib/sdk/procedure.js';
import type { SdkProcStep } from '../../src/lib/sdk/types.js';
import { runAccountingReadiness } from '../../src/services/accounting/readiness.js';
import { runVatWorkpaper } from '../../src/services/accounting/vat-workpaper.js';
import { SYNTHETIC_WORLD } from './world.js';

function makeFakeSession(sdk: Partial<WebSdkModule>): WebSdkSession {
  return {
    sdk: sdk as WebSdkModule,
    company: SYNTHETIC_WORLD.company,
    loginConfig: {
      url: 'https://erp.example.com/wcf/service.svc',
      tabulaini: 'tabula.ini',
      language: 1,
      profile: { company: SYNTHETIC_WORLD.company },
      appname: 'priority-mcp',
      devicename: 'priority-mcp',
      appid: 'priority-mcp',
      appkey: '',
    },
    ensureLogin: async () => undefined,
    reset: () => undefined,
  } as unknown as WebSdkSession;
}

describe('Live Priority compatibility fixes (ACCDATES cutoff, XML metadata, SDK confirmations/downloads, 131-char PCN874, credit signs)', () => {
  it('evaluates Priority ACCDATES cutoff-date logs (CURDATE-only rows) accurately: <= max(CURDATE) closed, > max(CURDATE) open', () => {
    const cutoffRows = [
      { CURDATE: '2023-01-08T00:00:00Z', USERLOGIN: 'Admin', UDATE: '2023-01-09T10:00:00Z' },
      { CURDATE: '2020-03-31T00:00:00Z', USERLOGIN: 'Admin', UDATE: '2020-04-13T10:00:00Z' },
      { CURDATE: '2018-11-30T00:00:00Z', USERLOGIN: 'Admin', UDATE: '2019-01-07T10:00:00Z' },
    ];

    const openProof = evaluatePeriodDates(['2026-11-30'], cutoffRows);
    expect(openProof.allOpen).toBe(true);
    expect(openProof.dates[0].status).toBe('open');
    expect(openProof.dates[0].matchedFrom).toBe('2023-01-08');

    const closedProof = evaluatePeriodDates(['2023-01-08', '2022-05-01'], cutoffRows);
    expect(closedProof.allOpen).toBe(false);
    expect(closedProof.dates.every((d) => d.status === 'closed')).toBe(true);

    // Still fails closed when CURDATE is missing/unparseable
    const badProof = evaluatePeriodDates(['2026-11-30'], [{ USERLOGIN: 'Admin' }]);
    expect(badProof.allOpen).toBe(false);
    expect(badProof.dates[0].status).toBe('unknown');
  });

  it('parses CSDL XML returned by live GetMetadataFor(entity=...) in acct_readiness and scopes to parent EntityType', async () => {
    const csdlXml = `<?xml version="1.0" encoding="UTF-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="Priority.OData" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="FNCTRANS">
        <Property Name="FNCREF" Type="Edm.String" MaxLength="16" />
        <Property Name="DETAILS" Type="Edm.String" MaxLength="24" />
        <Property Name="BOOKNUM" Type="Edm.String" MaxLength="48" />
        <Property Name="BOOKNUM2" Type="Edm.String" MaxLength="16" />
      </EntityType>
      <EntityType Name="FNCITEMS_SUBFORM">
        <Property Name="DETAILS" Type="Edm.String" MaxLength="80" />
      </EntityType>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`;

    const fakeClient = {
      list: async () => ({ value: [] }),
      getMetadataFor: async (form: string) => (form === 'FNCTRANS' ? csdlXml : '<Schema />'),
    } as unknown as PriorityClient;

    const config = {
      priorityReadOnly: true,
      priorityDemo: false,
      accounting: loadAccountingConfig(
        { PRIORITY_ACCOUNTING_MODE: 'read' },
        { demo: false, transport: 'stdio' },
      ),
    } as Config;

    const out = await runAccountingReadiness(fakeClient, config, { sections: ['metadata'] });
    const meta = out.metadata as {
      fieldLimits: Array<{ form: string; field: string; liveMaxLength: number | null }>;
    };
    expect(out.counts?.metadataLimitsDiscovered).toBe(4);
    expect(meta.fieldLimits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ form: 'FNCTRANS', field: 'FNCREF', liveMaxLength: 16 }),
        expect.objectContaining({ form: 'FNCTRANS', field: 'DETAILS', liveMaxLength: 24 }),
        expect.objectContaining({ form: 'FNCTRANS', field: 'BOOKNUM', liveMaxLength: 48 }),
        expect.objectContaining({ form: 'FNCTRANS', field: 'BOOKNUM2', liveMaxLength: 16 }),
      ]),
    );
  });

  it('accepts allowlisted confirmation/question prompts in driveProcedure and form-edit activate, while still cancelling unexpected ones', async () => {
    const makeProc = (promptText: string, messagetype: string): Partial<WebSdkModule> => ({
      procStart: async () => ({
        type: 'message',
        messagetype,
        message: promptText,
        proc: {
          message: async (ok) =>
            ok === 1 ? { type: 'end' } : { type: 'end', messagetype: 'error' },
          cancel: async () => undefined,
        },
      }),
    });

    // 1. Accepted confirmation succeeds
    const okRes = await driveProcedure(
      makeFakeSession(makeProc('האם לסגור את החשבונית?', 'confirmation')),
      {
        kind: 'standalone',
        name: 'CLOSEANINVOICE',
        acceptConfirmations: ['סגור', 'סגירת'],
      },
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.outcome).toBe('end');

    // 2. Unexpected confirmation text cancels fail-closed
    const badRes = await driveProcedure(
      makeFakeSession(makeProc('האם למחוק את כל החברה?', 'confirmation')),
      {
        kind: 'standalone',
        name: 'CLOSEANINVOICE',
        acceptConfirmations: ['סגור', 'סגירת'],
      },
    );
    expect(badRes.ok).toBe(false);
    expect(badRes.outcome).toBe('cancelled');
    expect(badRes.errorCode).toBe('UNEXPECTED_PROC_MESSAGE');

    // 3. Form-edit activate (e.g. CLOSEBANKRECONISP) accepts allowlisted confirmation
    const formSession = makeFakeSession({
      formStart: async () =>
        ({
          activations: { 'CLOSEBANKRECONISP.P': { background: 0 } },
          activateStart: async () => ({
            type: 'message',
            messagetype: 'question',
            message: 'האם לבצע התאמה?',
            proc: {
              message: async () => ({ type: 'end' }),
              cancel: async () => undefined,
            },
          }),
          activateEnd: async () => undefined,
          endCurrentForm: async () => undefined,
        }) as unknown as Awaited<ReturnType<WebSdkModule['formStart']>>,
    });
    const editRes = await executeFormEdit(formSession, {
      form: 'BANKRECONSP',
      steps: [
        {
          action: 'activate',
          activationName: 'CLOSEBANKRECONISP',
          activationType: 'P',
          acceptConfirmations: ['התאמ', 'להמשיך'],
        },
      ],
    });
    expect(editRes.ok).toBe(true);
  });

  it('drives NVATINTERFACE reportOptions + download(datauri) + displayUrl(datauri) cleanly', async () => {
    const pcnPayload = 'OUTPUT_VAT=180.00\nINPUT_VAT=90.00\nNET_VAT=90.00\n';
    const htmlPayload = '<html><body><h1>VAT Report</h1></body></html>';

    const stepDisplayUrl: SdkProcStep = {
      type: 'displayUrl',
      Urls: [
        {
          datauri: `data:text/html;base64,${Buffer.from(htmlPayload, 'utf8').toString('base64')}`,
          filename: 'vat_summary.html',
        },
      ],
      proc: {
        message: async () => ({ type: 'end' }),
        cancel: async () => undefined,
        continueProc: async () => ({ type: 'end' }),
      },
    };

    const stepDownload: SdkProcStep = {
      type: 'download',
      filename: 'PCN874.TXT',
      datauri: `data:text/plain;base64,${Buffer.from(pcnPayload, 'utf8').toString('base64')}`,
      proc: {
        message: async () => ({ type: 'end' }),
        cancel: async () => undefined,
        continueProc: async () => stepDisplayUrl,
      },
    };

    const stepReportOptions: SdkProcStep = {
      type: 'reportOptions',
      formats: [{ id: 2, title: 'PCN874' }],
      proc: {
        message: async () => ({ type: 'end' }),
        cancel: async () => undefined,
        reportOptions: async (ok, fmt) => {
          expect(ok).toBe(1);
          expect(fmt).toBe(2);
          return stepDownload;
        },
      },
    };

    const session = makeFakeSession({
      procStart: async () => stepReportOptions,
    });

    const res = await driveProcedure(session, {
      kind: 'standalone',
      name: 'NVATINTERFACE',
      acceptReportOptions: true,
      downloadDisplayUrl: { maxBytes: 1024 * 1024 },
    });
    expect(res.ok).toBe(true);
    expect(res.downloads).toHaveLength(2);
    expect(Buffer.from(res.downloads?.[0]?.contentBase64 ?? '', 'base64').toString('utf8')).toBe(
      pcnPayload,
    );
    expect(Buffer.from(res.downloads?.[1]?.contentBase64 ?? '', 'base64').toString('utf8')).toBe(
      htmlPayload,
    );

    // Without acceptReportOptions, reportOptions cancels fail-closed!
    const refused = await driveProcedure(session, {
      kind: 'standalone',
      name: 'NVATINTERFACE',
    });
    expect(refused.ok).toBe(false);
    expect(refused.outcome).toBe('cancelled');
  });

  it('parses 131-char SHAAM PCN874 O-header ([119:131] netVat) and handles whole-NIS per-line rounding vs real discrepancies', () => {
    // Construct a standards-compliant 131-char SHAAM O-header:
    // salesVat=+000000180 (180 NIS), inputVatOther=+000000250 (250 NIS), netVat=-00000000070 (-70 NIS refund)
    const oHeader =
      'O' +
      '000000000' + // [1..10] vatId
      '202610' + // [10..16] YYYYMM
      '1' + // [16] type
      '20261115' + // [17..25] genDate
      '+00000001000' + // [25..37] taxableSales
      '+000000180' + // [37..47] salesVat
      '+00000000000' + // [47..59] otherSales
      '+000000000' + // [59..69] otherSalesVat
      '000000001' + // [69..78] salesCount
      '+00000000000' + // [78..90] zeroSales
      '+000000250' + // [90..100] inputVatOther
      '+000000000' + // [100..110] inputVatEquip
      '000000001' + // [110..119] inputsCount
      '-00000000070'; // [119..131] netVat (-70 NIS)
    expect(oHeader).toHaveLength(131);

    const lineS = 'S000000000202610060000264000345000000180+0000001000000000000';
    const lineR = 'R000000000202610060000000000000000000250+0000001389000000000';
    const summary = parsePcn874Text(`${oHeader}\n${lineS}\n${lineR}\nX000000000`);

    expect(summary.format).toBe('pcn874-records');
    expect(summary.headerDeclaredOutputVatCents).toBe(18000n);
    expect(summary.headerDeclaredInputVatCents).toBe(25000n);
    expect(summary.headerDeclaredNetVatCents).toBe(-7000n);
    expect(summary.netVatCents).toBe(-7000n);

    // Matches when workpaper has realistic agorot (180.34 vs 180.00, 250.21 vs 250.00)
    const roundedOk = crossCheckPcn874AgainstWorkpaper(summary, {
      outputVat: '180.34',
      inputVat: '250.21',
      netVat: '-69.87',
    });
    expect(roundedOk.matched).toBe(true);
    expect(roundedOk.exactCentMatch).toBe(false);
    expect(roundedOk.roundingMode).toBe('shaam-whole-nis');

    // Still rejects real missing-invoice / customs discrepancies (e.g. 150 NIS off)
    const realGap = crossCheckPcn874AgainstWorkpaper(summary, {
      outputVat: '180.00',
      inputVat: '100.00',
      netVat: '80.00',
    });
    expect(realGap.matched).toBe(false);
  });

  it('never double-negates credit memos that already carry negative VAT/TOTPRICE in Priority', async () => {
    const fakeClient = {
      request: async (
        form: string,
        _key?: unknown,
        _query?: unknown,
        opts?: { rawText?: boolean },
      ) => {
        let rows: Record<string, unknown>[] = [];
        if (form === 'EINVOICES') {
          rows = [
            // Positive sale
            {
              IVNUM: 'OV1',
              DEBIT: 'D',
              IVDATE: '2026-11-10T00:00:00Z',
              FINAL: 'Y',
              DISPRICE: 1000,
              VAT: 180,
              TOTPRICE: 1180,
            },
            // Live Priority style credit note: DEBIT='D' with negative numbers
            {
              IVNUM: 'ON1',
              DEBIT: 'D',
              IVDATE: '2026-11-12T00:00:00Z',
              FINAL: 'Y',
              DISPRICE: -100,
              VAT: -18,
              TOTPRICE: -118,
            },
            // Alternate credit note style: DEBIT='C' with ALREADY-negative numbers (must NOT flip to +18!)
            {
              IVNUM: 'ON2',
              DEBIT: 'C',
              IVDATE: '2026-11-13T00:00:00Z',
              FINAL: 'Y',
              DISPRICE: -50,
              VAT: -9,
              TOTPRICE: -59,
            },
            // Classic credit note style: DEBIT='C' with positive numbers (must negate to -9!)
            {
              IVNUM: 'ON3',
              DEBIT: 'C',
              IVDATE: '2026-11-14T00:00:00Z',
              FINAL: 'Y',
              DISPRICE: 50,
              VAT: 9,
              TOTPRICE: 59,
            },
          ];
        }
        const payload = { value: rows };
        return opts?.rawText ? JSON.stringify(payload) : payload;
      },
    } as unknown as PriorityClient;

    const config = {
      priorityReadOnly: true,
      priorityDemo: false,
      accounting: loadAccountingConfig(
        { PRIORITY_ACCOUNTING_MODE: 'read' },
        { demo: false, transport: 'stdio' },
      ),
    } as Config;

    const out = await runVatWorkpaper(fakeClient, config, {
      fromDate: '2026-11-01',
      toDate: '2026-11-30',
    });
    // 180 - 18 - 9 - 9 = 144.00; base 1000 - 100 - 50 - 50 = 800.00
    expect(out.status).toBe('done');
    expect(out.totals).toMatchObject({
      outputTaxableBase: '800.00',
      outputVatFromInvoices: '144.00',
      reportableNetVat: '144.00',
    });
  });
});
