import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { type ExecuteAccountingDeps, executeAccounting } from '../../lib/accounting/execution.js';
import { entityLockClaim } from '../../lib/accounting/locks.js';
import { formatCents } from '../../lib/accounting/money.js';
import {
  extractIsoDate,
  fetchAllODataPages,
  fetchAllSubformPages,
  fieldCents,
} from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { escapeODataString } from '../../lib/sanitize.js';
import type { SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';
import type { BankLineAnchor } from './je-draft.js';

/**
 * `acct_je_reverse` — Tier 3 IRREVERSIBLE native Priority storno reversal (`STORNOFLAG`/`STOFNCNUM`).
 *
 * Enforces Master Plan §0 #7 & §2.2 #21:
 *  - Reverses ONLY permanently posted journals (`FINAL='Y'`, `!^T\d+$`); refuses temporary drafts
 *    directing caller to `acct_je_discard`.
 *  - Returns `already-done` if original already has `STORNOFLAG='Y'` and `STOFNCNUM`.
 *  - Refuses with `bankLineLocked: true` (`nextAction: 'human-decision'`) if a linked bank line
 *    already has `ERECONNUM > 0` (the MCP never unreconciles a closed bank match).
 *  - Enforces open period (`ACCDATES`) on `reversalDate` (and `vatDate` when present).
 *  - Requires explicit `vatDate` whenever the original journal touched VAT (`VATDATE` or VAT GL).
 *  - Preserves native Priority `STORNOFLAG='Y'` & `STOFNCNUM` link (program `ename` overridable via
 *    `PRIORITY_PROGRAMS.STORNOFNC`; fallback draft available via `acct_je_draft(mode='swapReversal')`).
 */

export interface JeReverseInput {
  originalFncnum: string;
  reversalDate: string;
  vatDate?: string;
  linkedBankLine?: BankLineAnchor;
  dryRun?: boolean;
  approvalCode?: string;
}

export interface JeReverseDeps
  extends Pick<
    ExecuteAccountingDeps,
    'stateDir' | 'companyScope' | 'now' | 'checkPeriods' | 'notifyOutOfBand' | 'elicitApproval'
  > {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
}

interface JeReversePlan {
  originalFncnum: string;
  reversalDate: string;
  vatDate?: string;
  programName: string;
  originalTotalCents: bigint;
  originalFncRef: string;
}

const TEMP_JE_RE = /^T\d+$/;
const JE_MONEY_FIELDS = new Set(['SUMDEBIT', 'SUMCREDIT', 'DEBIT1', 'CREDIT1', 'DEBIT', 'CREDIT']);

async function checkBankLineErecon(
  client: PriorityClient,
  anchor: BankLineAnchor,
): Promise<{ reconciled: boolean; ereconNum: number }> {
  const res = await fetchAllODataPages<Record<string, unknown>>(client, 'BANKLINESA', {
    filter: `CASHNAME eq '${escapeODataString(anchor.cashName)}' and KLINE eq ${anchor.kline}`,
    select: ['CASHNAME', 'BPYEAR', 'BPNUM', 'BPNUMA', 'KLINE', 'ERECONNUM'],
    maxPages: 5,
    cache: false,
  });
  const matching = res.rows.filter(
    (r) =>
      String(r.BPNUM ?? '').trim() === anchor.bankPage.trim() ||
      String(r.BPNUMA ?? '').trim() === anchor.bankPage.trim() ||
      `${String(r.BPYEAR ?? '')}:${String(r.BPNUM ?? '')}` === anchor.bankPage.trim(),
  );
  const hit = matching[0] ?? (res.rows.length === 1 ? res.rows[0] : undefined);
  const erecon = hit ? Number(hit.ERECONNUM ?? 0) : 0;
  return { reconciled: erecon > 0, ereconNum: erecon };
}

export async function runJeReverse(
  client: PriorityClient,
  config: Config,
  input: JeReverseInput,
  deps: JeReverseDeps,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;

  return executeAccounting<JeReverseInput & Record<string, unknown>, JeReversePlan>(
    {
      input: input as JeReverseInput & Record<string, unknown>,
      dryRun: input.dryRun,
      approvalCode: input.approvalCode,
    },
    {
      tool: 'acct_je_reverse',
      tier: 3,
      subjectOf: (i) => `storno:${i.originalFncnum.trim()}`,

      preflight: async (i) => {
        const origId = i.originalFncnum.trim();
        if (TEMP_JE_RE.test(origId)) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'ORIGINAL_IS_DRAFT',
                detail: `Journal '${origId}' is an unposted temporary draft; delete it with acct_je_discard instead of reversing.`,
              },
            },
          };
        }
        if (!deps.runSdkJob) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'admin-config',
              refusal: {
                code: 'SDK_REQUIRED',
                detail:
                  'Supervised Web SDK worker is required for native storno reversal (or use acct_je_draft(mode="swapReversal") as an explicit fallback).',
              },
            },
          };
        }

        const res = await fetchAllODataPages<Record<string, unknown>>(client, 'FNCTRANS', {
          filter: `FNCNUM eq '${escapeODataString(origId)}'`,
          select: [
            'FNCNUM',
            'FNCREF',
            'FINAL',
            'BALDATE',
            'VATDATE',
            'SUMDEBIT',
            'SUMCREDIT',
            'STORNOFLAG',
            'STOFNCNUM',
          ],
          moneyFields: JE_MONEY_FIELDS,
          maxPages: 2,
          cache: false,
        });
        const hdr = res.rows[0];
        if (!hdr || String(hdr.FINAL ?? '').toUpperCase() !== 'Y') {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'ORIGINAL_NOT_FOUND_OR_NOT_FINAL',
                detail: `Posted journal '${origId}' was not found or is not FINAL='Y'.`,
              },
            },
          };
        }

        const existingStorno = String(hdr.STOFNCNUM ?? '').trim();
        if (String(hdr.STORNOFLAG ?? '').toUpperCase() === 'Y' && existingStorno) {
          return {
            kind: 'already-done',
            previewSummary: {
              originalFncnum: origId,
              stornoFncnum: existingStorno,
              stornoFlag: 'Y',
            },
          };
        }

        // Bank-line reconciled lock check (`ERECONNUM > 0` -> bankLineLocked: true!)
        if (i.linkedBankLine) {
          const lockStatus = await checkBankLineErecon(client, i.linkedBankLine);
          if (lockStatus.reconciled) {
            return {
              kind: 'refused',
              outcome: {
                nextAction: 'human-decision',
                bankLineLocked: true,
                ereconNum: lockStatus.ereconNum,
                refusal: {
                  code: 'BANK_LINE_RECONCILED',
                  detail: `Bank line for ${origId} is already reconciled (ERECONNUM=${lockStatus.ereconNum}); human decision required because MCP cannot unreconcile a closed bank match.`,
                },
              },
            };
          }
        }

        // Check whether original journal touches VAT -> requires explicit vatDate!
        const lineRes = await fetchAllSubformPages<Record<string, unknown>>(
          client,
          'FNCTRANS',
          origId,
          'FNCITEMS_SUBFORM',
          { moneyFields: JE_MONEY_FIELDS, maxPages: 10, cache: false },
        );
        const vatAccSet = new Set(
          [
            config.accounting?.vatAccounts?.sales,
            config.accounting?.vatAccounts?.inputs,
            config.accounting?.vatAccounts?.fixedAssets,
          ].filter((v): v is string => Boolean(v)),
        );
        const hasVatDate = Boolean(extractIsoDate(hdr.VATDATE));
        const hasVatAccountLine = lineRes.rows.some((l) =>
          vatAccSet.has(String(l.ACCNAME ?? '').trim()),
        );
        if ((hasVatDate || hasVatAccountLine) && !i.vatDate) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'VATDATE_REQUIRED',
                detail: `Original journal '${origId}' contains VAT entries; supply an explicit vatDate (YYYY-MM-DD) for the reversal.`,
              },
            },
          };
        }

        const totalCents = fieldCents(hdr.SUMDEBIT);
        const fncRef = String(hdr.FNCREF ?? '').trim();
        const programName = config.accounting?.programs.STORNOFNC ?? 'STORNOFNC';
        const dates = [i.reversalDate, ...(i.vatDate ? [i.vatDate] : [])];

        return {
          kind: 'ready',
          plan: {
            originalFncnum: origId,
            reversalDate: i.reversalDate,
            vatDate: i.vatDate,
            programName,
            originalTotalCents: totalCents,
            originalFncRef: fncRef,
          },
          rowIdentities: [`orig:${origId}:${formatCents(totalCents)}`],
          amounts: { originalTotal: formatCents(totalCents) },
          dates,
          lockClaims: [entityLockClaim('event', company, `storno:${origId}`)],
          scopeKey: `${company}:acct_je_reverse:${origId}`,
          previewSummary: {
            originalFncnum: origId,
            originalFncRef: fncRef,
            reversalDate: i.reversalDate,
            ...(i.vatDate ? { vatDate: i.vatDate } : {}),
            originalTotal: formatCents(totalCents),
            programName,
          },
        };
      },

      dispatch: async (_i, plan) => {
        if (!deps.runSdkJob) {
          return {
            dispatched: false,
            errorCode: 'SDK_REQUIRED',
            detail: 'Supervised Web SDK worker is not available.',
          };
        }
        const sdkRes = await deps.runSdkJob({
          kind: 'procedure',
          contract: {
            kind: 'activation',
            form: 'FNCTRANS',
            name: plan.programName,
            type: 'P',
            locate: {
              form: 'FNCTRANS',
              filter: [{ field: 'FNCNUM', fromval: plan.originalFncnum }],
              match: {
                equals: { FNCNUM: plan.originalFncnum, FINAL: 'Y' },
              },
              requireUnique: true,
            },
            inputDialogs: [
              {
                disallowExtraEditableFields: false,
                disallowRangeOperators: true,
                assignments: [
                  {
                    fieldName: 'BALDATE',
                    titles: ['תאריך מאזן', 'תאריך ערך', 'תאריך ביטול', 'Balance Date', 'Date'],
                    value: plan.reversalDate,
                    isDate: true,
                  },
                  ...(plan.vatDate
                    ? [
                        {
                          fieldName: 'VATDATE',
                          titles: ['תאריך מע"מ', 'תאריך מע״מ', 'VAT Date'],
                          value: plan.vatDate,
                          isDate: true,
                        },
                      ]
                    : []),
                ],
              },
            ],
            acceptConfirmations: ['סטורנו', 'ביטול', 'להמשיך', 'storno', 'reverse', 'continue'],
          },
        });
        return {
          dispatched: sdkRes.dispatched,
          cancelled: sdkRes.outcome === 'cancelled',
          errorCode: sdkRes.errorCode,
          detail: sdkRes.ok
            ? `Dispatched native storno (${plan.programName}) on ${plan.originalFncnum}.`
            : (sdkRes.error ?? `${plan.programName} issue; verifying STORNOFLAG/STOFNCNUM.`),
        };
      },

      verify: async (_i, plan) => {
        const res = await fetchAllODataPages<Record<string, unknown>>(client, 'FNCTRANS', {
          filter: `FNCNUM eq '${escapeODataString(plan.originalFncnum)}'`,
          select: ['FNCNUM', 'FINAL', 'STORNOFLAG', 'STOFNCNUM', 'SUMDEBIT'],
          moneyFields: JE_MONEY_FIELDS,
          maxPages: 2,
          cache: false,
        });
        const orig = res.rows[0];
        const stornoFlag = String(orig?.STORNOFLAG ?? '').toUpperCase();
        const stornoFncnum = String(orig?.STOFNCNUM ?? '').trim();
        if (stornoFlag !== 'Y' || !stornoFncnum) {
          return {
            verified: false,
            detail: `Native storno readback on ${plan.originalFncnum} did not confirm STORNOFLAG='Y' + STOFNCNUM (observed STORNOFLAG='${stornoFlag}', STOFNCNUM='${stornoFncnum}').`,
          };
        }

        // Also confirm the linked storno journal itself exists in FNCTRANS!
        const revRes = await fetchAllODataPages<Record<string, unknown>>(client, 'FNCTRANS', {
          filter: `FNCNUM eq '${escapeODataString(stornoFncnum)}'`,
          select: ['FNCNUM', 'FINAL', 'SUMDEBIT', 'SUMCREDIT'],
          moneyFields: JE_MONEY_FIELDS,
          maxPages: 2,
          cache: false,
        });
        const revRow = revRes.rows[0];
        if (!revRow) {
          return {
            verified: false,
            detail: `Linked storno journal '${stornoFncnum}' not found in FNCTRANS.`,
          };
        }
        return {
          verified: true,
          verifiedRef: stornoFncnum,
          detail: `Verified native storno of ${plan.originalFncnum} -> ${stornoFncnum} (STORNOFLAG='Y').`,
          data: {
            originalFncnum: plan.originalFncnum,
            stornoFncnum,
            stornoFlag: 'Y',
            stornoFinal: String(revRow.FINAL ?? '').toUpperCase() === 'Y',
            total: formatCents(fieldCents(revRow.SUMDEBIT)),
          },
        };
      },
    },
    {
      client,
      config,
      companyScope: company,
      stateDir: deps.stateDir,
      now: deps.now,
      checkPeriods: deps.checkPeriods,
      notifyOutOfBand: deps.notifyOutOfBand,
      elicitApproval: deps.elicitApproval,
    },
  );
}
