import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { type ExecuteAccountingDeps, executeAccounting } from '../../lib/accounting/execution.js';
import {
  bankLineReferenceCandidates,
  encodeBooknum,
  encodeFncRef,
  validateExplicitFncRef,
} from '../../lib/accounting/keys.js';
import { entityLockClaim } from '../../lib/accounting/locks.js';
import {
  centsToODataNumber,
  formatCents,
  parseDecimalToCents,
} from '../../lib/accounting/money.js';
import {
  fetchAllODataPages,
  fetchAllSubformPages,
  fieldCents,
} from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { type TextLimitPolicy, enforceFieldLimit } from '../../lib/accounting/text-limits.js';
import { escapeODataString } from '../../lib/sanitize.js';

/**
 * `acct_je_draft` — Tier 2 reversible temporary journal entry creator (`FNCTRANS` + `FNCITEMS_SUBFORM`).
 *
 * Phase 2 modes: `local` | `vatSplit` | `transfer` | `deposit` | `lateMemo` | `swapReversal`.
 * Enforces:
 *  - Exact integer-cent double-entry balance (`ΣDEBIT == ΣCREDIT > 0`).
 *  - Reserved pattern guard (blocks `העב` + `PRIORITY_JE_RESERVED_PATTERNS`).
 *  - Priority field length limits (`FNCREF` 16, `FNCIREF1` 16, `DETAILS` 24 NFC code points).
 *  - Deterministic 16-char `FNCREF` + 48-char `BOOKNUM` (`mcp1:...`) + dual-format legacy `BL:` scan.
 *  - Bank-line lock guard (`ERECONNUM > 0` -> `bankLineLocked: true`, refuses).
 *  - Inter-bank transfers: ONE journal, ZERO P&L lines, canonicalized leg pair, `wait-for-counterpart`.
 *  - Deposits: blocks physical cheques (`DEPOSIT_PROGRAM_UNKNOWN`); allows non-cheque clearing only.
 *  - Single-attempt `POST FNCTRANS` (`retryMode: 'never'`) + uncached OData readback.
 */

export type JeDraftMode =
  | 'local'
  | 'vatSplit'
  | 'transfer'
  | 'deposit'
  | 'lateMemo'
  | 'swapReversal';

export interface JeLineInput {
  accName: string;
  debit: string;
  credit: string;
  fncIRef1?: string;
  details?: string;
}

export interface BankLineAnchor {
  cashName: string;
  bankPage: string;
  kline: number;
  valueDate?: string;
  legacyShortCash?: string;
}

export interface JeDraftInput {
  mode: JeDraftMode;
  balDate: string;
  curDate?: string;
  vatDate?: string;
  pattern?: string;
  details: string;
  detailsPolicy?: TextLimitPolicy;
  lines?: JeLineInput[];
  bankLine?: BankLineAnchor;
  transfer?: {
    fromLeg: BankLineAnchor;
    toLeg?: BankLineAnchor;
    counterpartMissing?: boolean;
  };
  deposit?: {
    clearingCashName: string;
    targetBankCashName: string;
    settlementRef: string;
    isPhysicalCheque?: boolean;
  };
  swapReversal?: {
    originalFncnum: string;
    linkedBankLine?: BankLineAnchor;
  };
  explicitRef?: string;
  allowReconciledMemo?: boolean;
  dryRun?: boolean;
}

interface CheckedJeLine {
  accName: string;
  debitCents: bigint;
  creditCents: bigint;
  fncIRef1?: string;
  details?: string;
}

interface JeDraftPlan {
  pattern: string;
  curDate: string;
  balDate: string;
  vatDate?: string;
  fncRef: string;
  booknum: string;
  booknum2?: string;
  details: string;
  lines: CheckedJeLine[];
  totalCents: bigint;
}

const JE_MONEY_FIELDS = new Set(['SUMDEBIT', 'SUMCREDIT', 'DEBIT1', 'CREDIT1', 'DEBIT', 'CREDIT']);
const TEMP_JE_RE = /^T\d+$/;
const ALWAYS_RESERVED_PATTERNS = new Set(['העב']);

async function checkBankLineReconciled(
  client: PriorityClient,
  anchor: BankLineAnchor,
): Promise<{ reconciled: boolean; ereconNum: number }> {
  const filters = [
    `CASHNAME eq '${escapeODataString(anchor.cashName)}'`,
    `KLINE eq ${anchor.kline}`,
  ];
  const res = await fetchAllODataPages<Record<string, unknown>>(client, 'BANKLINESA', {
    filter: filters.join(' and '),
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

export async function runJeDraft(
  client: PriorityClient,
  config: Config,
  input: JeDraftInput,
  deps: Pick<ExecuteAccountingDeps, 'stateDir' | 'companyScope' | 'now' | 'checkPeriods'>,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;
  let createdFncnum: string | undefined;

  return executeAccounting<JeDraftInput & Record<string, unknown>, JeDraftPlan>(
    {
      input: input as JeDraftInput & Record<string, unknown>,
      dryRun: input.dryRun,
    },
    {
      tool: 'acct_je_draft',
      tier: 2,
      subjectOf: (i) =>
        i.explicitRef ??
        (i.bankLine
          ? `${i.bankLine.cashName}:${i.bankLine.bankPage}:${i.bankLine.kline}`
          : i.swapReversal
            ? `rev:${i.swapReversal.originalFncnum}`
            : `${i.mode}:${i.balDate}`),

      preflight: async (i) => {
        const warnings: string[] = [];

        // 1. Pattern check
        const pattern = (i.pattern ?? config.accounting?.jeDefaultPattern ?? 'מ').trim();
        const reserved = new Set([
          ...ALWAYS_RESERVED_PATTERNS,
          ...(config.accounting?.jeReservedPatterns ?? []),
        ]);
        if (reserved.has(pattern)) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'RESERVED_PATTERN',
                detail: `Journal pattern '${pattern}' is reserved by Priority and cannot be used for OData journal drafts.`,
              },
            },
          };
        }

        // 2. Mode-specific pre-checks & deterministic key generation
        if (i.mode === 'vatSplit' && !i.vatDate) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'VATDATE_REQUIRED',
                detail: 'mode="vatSplit" requires an explicit vatDate (YYYY-MM-DD).',
              },
            },
          };
        }

        if (i.mode === 'deposit' && i.deposit?.isPhysicalCheque) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'human-decision',
              refusal: {
                code: 'DEPOSIT_PROGRAM_UNKNOWN',
                detail:
                  'Physical cheque deposits require Priority native deposit procedure so TPAYMENT_SUBFORM cheque status updates; creating a bare journal entry is refused.',
              },
            },
          };
        }

        if (i.mode === 'transfer') {
          if (!i.transfer || i.transfer.counterpartMissing || !i.transfer.toLeg) {
            return {
              kind: 'refused',
              outcome: {
                nextAction: 'wait-for-counterpart',
                refusal: {
                  code: 'COUNTERPART_MISSING',
                  detail:
                    'Inter-bank transfer requires both bank legs (fromLeg and toLeg) before creating one balanced transfer journal; wait for the counterpart bank line.',
                },
              },
            };
          }
        }

        let fncRef: string;
        let booknum: string;
        let booknum2: string | undefined;
        let lookupRefs: string[] = [];
        let rawLines: JeLineInput[] = i.lines ?? [];

        try {
          if (i.mode === 'transfer' && i.transfer?.toLeg) {
            const legs = [i.transfer.fromLeg, i.transfer.toLeg].sort((a, b) =>
              `${a.cashName}:${a.bankPage}:${a.kline}`.localeCompare(
                `${b.cashName}:${b.bankPage}:${b.kline}`,
              ),
            );
            const tuple = [
              legs[0].cashName,
              legs[0].bankPage,
              legs[0].kline,
              legs[1].cashName,
              legs[1].bankPage,
              legs[1].kline,
            ];
            fncRef = encodeFncRef('XF', tuple);
            booknum = encodeBooknum('XF', [legs[0].cashName, legs[0].bankPage, legs[0].kline]);
            booknum2 = encodeBooknum('XF', [legs[1].cashName, legs[1].bankPage, legs[1].kline]);
            lookupRefs = [fncRef];
          } else if (i.mode === 'deposit' && i.deposit) {
            const tuple = [
              i.deposit.clearingCashName,
              i.deposit.targetBankCashName,
              i.deposit.settlementRef,
            ];
            fncRef = encodeFncRef('DP', tuple);
            booknum = encodeBooknum('DP', tuple);
            lookupRefs = [fncRef];
          } else if (i.mode === 'swapReversal') {
            if (!i.swapReversal?.originalFncnum) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'ORIGINAL_FNCNUM_REQUIRED',
                    detail: 'mode="swapReversal" requires swapReversal.originalFncnum.',
                  },
                },
              };
            }
            const origId = i.swapReversal.originalFncnum.trim();
            if (TEMP_JE_RE.test(origId)) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'ORIGINAL_IS_DRAFT',
                    detail: `${origId} is a temporary draft; discard it with acct_je_discard instead of reversing.`,
                  },
                },
              };
            }
            const origRes = await fetchAllODataPages<Record<string, unknown>>(client, 'FNCTRANS', {
              filter: `FNCNUM eq '${escapeODataString(origId)}'`,
              maxPages: 2,
              cache: false,
            });
            const origRow = origRes.rows[0];
            if (!origRow || String(origRow.FINAL ?? '').toUpperCase() !== 'Y') {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'ORIGINAL_NOT_FOUND_OR_NOT_FINAL',
                    detail: `Original posted journal '${origId}' was not found or is not FINAL='Y'.`,
                  },
                },
              };
            }
            if (i.swapReversal.linkedBankLine) {
              const lockStatus = await checkBankLineReconciled(
                client,
                i.swapReversal.linkedBankLine,
              );
              if (lockStatus.reconciled) {
                return {
                  kind: 'refused',
                  outcome: {
                    nextAction: 'human-decision',
                    bankLineLocked: true,
                    ereconNum: lockStatus.ereconNum,
                    refusal: {
                      code: 'BANK_LINE_RECONCILED',
                      detail: `Bank line for ${origId} is already reconciled (ERECONNUM=${lockStatus.ereconNum}); human decision required before reversing.`,
                    },
                  },
                };
              }
            }
            if (rawLines.length === 0) {
              const origLines = await fetchAllSubformPages<Record<string, unknown>>(
                client,
                'FNCTRANS',
                origId,
                'FNCITEMS_SUBFORM',
                { moneyFields: JE_MONEY_FIELDS, maxPages: 10, cache: false },
              );
              if (!origLines.complete || origLines.rows.length < 2) {
                return {
                  kind: 'refused',
                  outcome: {
                    refusal: {
                      code: 'ORIGINAL_LINES_UNREADABLE',
                      detail: `Could not read complete FNCITEMS_SUBFORM lines for ${origId}.`,
                    },
                  },
                };
              }
              rawLines = origLines.rows.map((l) => ({
                accName: String(l.ACCNAME ?? '').trim(),
                // Swap debit <-> credit for reversal!
                debit: formatCents(fieldCents(l.CREDIT1 ?? l.CREDIT, warnings)),
                credit: formatCents(fieldCents(l.DEBIT1 ?? l.DEBIT, warnings)),
                ...(l.FNCIREF1 ? { fncIRef1: String(l.FNCIREF1).trim() } : {}),
                ...(l.DETAILS ? { details: String(l.DETAILS).trim() } : {}),
              }));
            }
            fncRef = encodeFncRef('RV', [origId]);
            booknum = encodeBooknum('RV', [origId]);
            lookupRefs = [fncRef];
          } else if (i.bankLine) {
            const cands = bankLineReferenceCandidates({
              cashName: i.bankLine.cashName,
              bankPage: i.bankLine.bankPage,
              kline: i.bankLine.kline,
              valueDate: i.bankLine.valueDate ?? i.balDate,
              legacyShortCash: i.bankLine.legacyShortCash,
              includeLegacy: config.accounting?.legacyBankRefFormat ?? false,
            });
            fncRef =
              i.mode === 'lateMemo'
                ? encodeFncRef('LT', [i.bankLine.cashName, i.bankLine.bankPage, i.bankLine.kline])
                : cands.fncRef;
            booknum =
              i.mode === 'lateMemo'
                ? encodeBooknum('LT', [i.bankLine.cashName, i.bankLine.bankPage, i.bankLine.kline])
                : cands.booknum;
            lookupRefs = i.mode === 'lateMemo' ? [fncRef] : cands.lookupRefs;
          } else if (i.explicitRef) {
            fncRef = validateExplicitFncRef(i.explicitRef);
            booknum = encodeBooknum('BL', [i.mode, fncRef]);
            lookupRefs = [fncRef];
          } else {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'IDEMPOTENCY_ANCHOR_REQUIRED',
                  detail:
                    'Supply bankLine, transfer, deposit, swapReversal, or explicitRef (<=16 chars) so idempotency can be enforced across all years.',
                },
              },
            };
          }
        } catch (err) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: (err as { code?: string })?.code ?? 'FIELD_TOO_LONG',
                detail: err instanceof Error ? err.message : String(err),
              },
            },
          };
        }

        // 3. Bank-line reconciled guard (`ERECONNUM > 0` is closed!)
        const anchorsToCheck: BankLineAnchor[] = [];
        if (i.bankLine) anchorsToCheck.push(i.bankLine);
        if (i.mode === 'transfer' && i.transfer?.fromLeg && i.transfer?.toLeg) {
          anchorsToCheck.push(i.transfer.fromLeg, i.transfer.toLeg);
        }
        for (const anchor of anchorsToCheck) {
          if (i.mode === 'lateMemo' && i.allowReconciledMemo === true) continue;
          const lockStatus = await checkBankLineReconciled(client, anchor);
          if (lockStatus.reconciled) {
            return {
              kind: 'refused',
              outcome: {
                nextAction: 'human-decision',
                bankLineLocked: true,
                ereconNum: lockStatus.ereconNum,
                refusal: {
                  code: 'BANK_LINE_RECONCILED',
                  detail: `Bank line ${anchor.cashName}/${anchor.bankPage}#${anchor.kline} already has ERECONNUM=${lockStatus.ereconNum}; closed lines cannot receive a new journal entry.`,
                },
              },
            };
          }
        }

        // 4. Validate header/line field lengths and exact-cent balance
        let checkedHeaderDetails: string;
        const checkedLines: CheckedJeLine[] = [];
        let sumDebit = 0n;
        let sumCredit = 0n;
        try {
          const hd = enforceFieldLimit('FNCTRANS', 'DETAILS', i.details, {
            policy: i.detailsPolicy ?? 'reject',
          });
          checkedHeaderDetails = hd.value;
          if (hd.truncated) {
            warnings.push(
              `Truncated FNCTRANS.DETAILS from ${hd.originalLength} to ${hd.limit} chars.`,
            );
          }
          if (rawLines.length < 2) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'JE_TOO_FEW_LINES',
                  detail: 'Journal entry requires at least 2 lines.',
                },
              },
            };
          }
          for (const line of rawLines) {
            const debitCents = parseDecimalToCents(line.debit);
            const creditCents = parseDecimalToCents(line.credit);
            if (debitCents < 0n || creditCents < 0n) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'NEGATIVE_LINE_AMOUNT',
                    detail: `Account ${line.accName} has a negative debit/credit amount.`,
                  },
                },
              };
            }
            if (
              (debitCents === 0n && creditCents === 0n) ||
              (debitCents > 0n && creditCents > 0n)
            ) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'INVALID_LINE_SIDES',
                    detail: `Line for ${line.accName} must have exactly one of debit or credit > 0.`,
                  },
                },
              };
            }
            const refChecked = line.fncIRef1
              ? enforceFieldLimit('FNCITEMS', 'FNCIREF1', line.fncIRef1, { policy: 'reject' }).value
              : undefined;
            const detChecked = line.details
              ? enforceFieldLimit('FNCITEMS', 'DETAILS', line.details, {
                  policy: i.detailsPolicy ?? 'reject',
                })
              : undefined;
            if (detChecked?.truncated) {
              warnings.push(
                `Truncated FNCITEMS.DETAILS on ${line.accName} to ${detChecked.limit} chars.`,
              );
            }
            sumDebit += debitCents;
            sumCredit += creditCents;
            checkedLines.push({
              accName: line.accName.trim(),
              debitCents,
              creditCents,
              ...(refChecked ? { fncIRef1: refChecked } : {}),
              ...(detChecked ? { details: detChecked.value } : {}),
            });
          }
        } catch (err) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: (err as { code?: string })?.code ?? 'INVALID_INPUT',
                detail: err instanceof Error ? err.message : String(err),
              },
            },
          };
        }

        if (sumDebit === 0n || sumDebit !== sumCredit) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: sumDebit === 0n ? 'JE_ZERO_TOTAL' : 'JE_UNBALANCED',
                detail: `Journal entry is unbalanced: sumDebit=${formatCents(sumDebit)} != sumCredit=${formatCents(sumCredit)}.`,
              },
            },
          };
        }

        // 5. All-years duplicate check on FNCTRANS (FNCREF + legacy candidates + BOOKNUM/BOOKNUM2)
        const refClauses = [...new Set(lookupRefs)].map(
          (r) => `FNCREF eq '${escapeODataString(r)}'`,
        );
        const bnClauses = [`BOOKNUM eq '${escapeODataString(booknum)}'`];
        if (booknum2) bnClauses.push(`BOOKNUM2 eq '${escapeODataString(booknum2)}'`);
        const dupRes = await fetchAllODataPages<Record<string, unknown>>(client, 'FNCTRANS', {
          filter: [...refClauses, ...bnClauses].join(' or '),
          select: [
            'FNCNUM',
            'FNCREF',
            'BOOKNUM',
            'BOOKNUM2',
            'FINAL',
            'BALDATE',
            'SUMDEBIT',
            'SUMCREDIT',
          ],
          moneyFields: JE_MONEY_FIELDS,
          maxPages: 10,
          cache: false,
        });
        if (!dupRes.complete) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'DUPLICATE_CHECK_INCOMPLETE',
                detail: 'All-years FNCTRANS duplicate scan was incomplete; refusing to write.',
              },
            },
          };
        }
        if (dupRes.rows.length > 0) {
          const existing = dupRes.rows[0];
          return {
            kind: 'already-done',
            previewSummary: {
              existingFncnum: existing.FNCNUM,
              existingFinal: existing.FINAL === 'Y',
              fncRef: existing.FNCREF ?? fncRef,
              booknum: existing.BOOKNUM ?? booknum,
              sumDebit: formatCents(fieldCents(existing.SUMDEBIT)),
            },
          };
        }

        // 6. Verify every ACCNAME exists (and for `transfer`, verify cash/bank accounts only — ZERO P&L lines!)
        const uniqueAccs = [...new Set(checkedLines.map((l) => l.accName))];
        const accFilter = uniqueAccs
          .map((a) => `ACCNAME eq '${escapeODataString(a)}'`)
          .join(' or ');
        const accRes = await fetchAllODataPages<Record<string, unknown>>(client, 'ACCOUNTS', {
          filter: accFilter,
          select: ['ACCNAME', 'ACCDES', 'CASHNAME', 'SECTION', 'STATDES'],
          maxPages: 5,
          cache: false,
        });
        const accMap = new Map<string, Record<string, unknown>>();
        for (const a of accRes.rows) {
          accMap.set(String(a.ACCNAME ?? '').trim(), a);
        }
        for (const acc of uniqueAccs) {
          if (!accMap.has(acc)) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'ACCOUNT_NOT_FOUND',
                  detail: `GL account '${acc}' does not exist in Priority ACCOUNTS.`,
                },
              },
            };
          }
          if (i.mode === 'transfer') {
            const meta = accMap.get(acc);
            if (!meta?.CASHNAME) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'TRANSFER_NON_CASH_ACCOUNT',
                    detail: `Inter-bank transfer line account '${acc}' has no CASHNAME (P&L/non-cash lines are forbidden in transfer mode).`,
                  },
                },
              };
            }
          }
        }

        const dates = [
          i.balDate,
          ...(i.curDate ? [i.curDate] : []),
          ...(i.vatDate ? [i.vatDate] : []),
        ];
        const scopeKey = `${company}:acct_je_draft:${fncRef}`;

        return {
          kind: 'ready',
          plan: {
            pattern,
            curDate: i.curDate ?? i.balDate,
            balDate: i.balDate,
            vatDate: i.vatDate,
            fncRef,
            booknum,
            booknum2,
            details: checkedHeaderDetails,
            lines: checkedLines,
            totalCents: sumDebit,
          },
          dates,
          lockClaims: [entityLockClaim('event', company, fncRef)],
          scopeKey,
          amounts: { totalDebit: formatCents(sumDebit), totalCredit: formatCents(sumCredit) },
          previewSummary: {
            mode: i.mode,
            pattern,
            balDate: i.balDate,
            curDate: i.curDate ?? i.balDate,
            ...(i.vatDate ? { vatDate: i.vatDate } : {}),
            fncRef,
            booknum,
            ...(booknum2 ? { booknum2 } : {}),
            details: checkedHeaderDetails,
            lineCount: checkedLines.length,
            total: formatCents(sumDebit),
            ...(warnings.length ? { warnings } : {}),
          },
        };
      },

      dispatch: async (_i, plan) => {
        const res = await client.create<Record<string, unknown>>(
          'FNCTRANS',
          {
            FNCPATNAME: plan.pattern,
            CURDATE: `${plan.curDate}T00:00:00Z`,
            BALDATE: `${plan.balDate}T00:00:00Z`,
            ...(plan.vatDate ? { VATDATE: `${plan.vatDate}T00:00:00Z` } : {}),
            FNCREF: plan.fncRef,
            BOOKNUM: plan.booknum,
            ...(plan.booknum2 ? { BOOKNUM2: plan.booknum2 } : {}),
            DETAILS: plan.details,
            FNCITEMS_SUBFORM: plan.lines.map((l) => ({
              ACCNAME: l.accName,
              DEBIT1: centsToODataNumber(l.debitCents),
              CREDIT1: centsToODataNumber(l.creditCents),
              ...(l.fncIRef1 ? { FNCIREF1: l.fncIRef1 } : {}),
              ...(l.details ? { DETAILS: l.details } : {}),
            })),
          },
          { retryMode: 'never' },
        );
        createdFncnum = res?.FNCNUM ? String(res.FNCNUM).trim() : undefined;
        return {
          dispatched: true,
          detail: createdFncnum
            ? `Created temporary JE draft ${createdFncnum}.`
            : 'Dispatched FNCTRANS POST.',
        };
      },

      verify: async (_i, plan) => {
        const res = await fetchAllODataPages<Record<string, unknown>>(client, 'FNCTRANS', {
          filter: createdFncnum
            ? `FNCNUM eq '${escapeODataString(createdFncnum)}'`
            : `FNCREF eq '${escapeODataString(plan.fncRef)}'`,
          select: ['FNCNUM', 'FNCREF', 'BOOKNUM', 'FINAL', 'SUMDEBIT', 'SUMCREDIT'],
          moneyFields: JE_MONEY_FIELDS,
          maxPages: 5,
          cache: false,
        });
        const row = res.rows[0];
        if (!row) {
          return {
            verified: false,
            detail: `Created JE draft (FNCREF=${plan.fncRef}) not visible in uncached FNCTRANS readback.`,
          };
        }
        const fncnum = String(row.FNCNUM ?? '').trim();
        const isDraft = TEMP_JE_RE.test(fncnum) && String(row.FINAL ?? '').toUpperCase() !== 'Y';
        const lineRes = await fetchAllSubformPages<Record<string, unknown>>(
          client,
          'FNCTRANS',
          fncnum,
          'FNCITEMS_SUBFORM',
          { moneyFields: JE_MONEY_FIELDS, maxPages: 10, cache: false },
        );
        let obsDebit = 0n;
        let obsCredit = 0n;
        for (const l of lineRes.rows) {
          obsDebit += fieldCents(l.DEBIT1 ?? l.DEBIT);
          obsCredit += fieldCents(l.CREDIT1 ?? l.CREDIT);
        }
        if (
          !isDraft ||
          !lineRes.complete ||
          lineRes.rows.length !== plan.lines.length ||
          obsDebit !== plan.totalCents ||
          obsCredit !== plan.totalCents
        ) {
          return {
            verified: false,
            detail: `JE draft readback mismatch on ${fncnum}: isDraft=${isDraft}, lines=${lineRes.rows.length}/${plan.lines.length}, debit=${formatCents(obsDebit)}, credit=${formatCents(obsCredit)}.`,
          };
        }
        return {
          verified: true,
          verifiedRef: fncnum,
          detail: `Verified temporary JE draft ${fncnum} (FNCREF=${plan.fncRef}, total=${formatCents(obsDebit)}).`,
          data: {
            fncnum,
            fncRef: plan.fncRef,
            booknum: plan.booknum,
            ...(plan.booknum2 ? { booknum2: plan.booknum2 } : {}),
            lineCount: lineRes.rows.length,
            totalDebit: formatCents(obsDebit),
            totalCredit: formatCents(obsCredit),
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
    },
  );
}
