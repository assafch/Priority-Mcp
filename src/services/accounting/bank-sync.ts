import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { type ExecuteAccountingDeps, executeAccounting } from '../../lib/accounting/execution.js';
import { entityLockClaim } from '../../lib/accounting/locks.js';
import { verifyBankPageEquation } from '../../lib/accounting/math/bank.js';
import {
  type DesiredStatementLine,
  type ExistingStatementLine,
  diffStatementLines,
} from '../../lib/accounting/math/vat-and-je.js';
import {
  centsToODataNumber,
  formatCents,
  parseDecimalToCents,
} from '../../lib/accounting/money.js';
import {
  extractIsoDate,
  fetchAllODataPages,
  fetchAllSubformPages,
  fieldCents,
} from '../../lib/accounting/odata-read.js';
import { checkAccountingPeriods } from '../../lib/accounting/period.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { type TextLimitPolicy, enforceFieldLimit } from '../../lib/accounting/text-limits.js';
import { escapeODataString } from '../../lib/sanitize.js';

/**
 * `acct_bank_statement_sync` — Tier 2 idempotent bank/credit-card statement synchronization.
 *
 * Enforces:
 *  - Exact-cent page equation (`OPENBAL + ΣCREDIT - ΣDEBIT == CLOSEBAL`).
 *  - Balance chain continuity (`OPENBAL(n) == CLOSEBAL(n-1)` for bank cashbooks).
 *  - Credit-card cycle rules (`OPENBAL == 0`, optional N:M `settlementGate` check).
 *  - Latest-page-only append (`NOT_LATEST_PAGE`), closed-month protection (`LATE_LINE_CLOSED_MONTH`),
 *    and strict immutability of existing / reconciled (`ERECONNUM > 0`) rows while allowing safe
 *    append of new lines on the latest open monthly page.
 *  - Single-attempt `POST`/`PATCH` (`retryMode: 'never'`) + uncached OData readback verification.
 */

export interface BankStatementLineInput {
  curDate: string;
  fncDate?: string;
  debit: string;
  credit: string;
  btCode?: string;
  ref?: string;
  details?: string;
}

export interface BankStatementSyncInput {
  cashName: string;
  bpYear: string;
  bpNumA: string;
  curDate: string;
  openBal: string;
  closeBal: string;
  currency?: string;
  lines: BankStatementLineInput[];
  isCreditCard?: boolean;
  settlementGate?: {
    bankSettlementTotal: string;
    bankDebitLinesCount?: number;
  };
  detailsPolicy?: TextLimitPolicy;
  dryRun?: boolean;
}

interface SyncPlan {
  action: 'create-page' | 'append-lines';
  cashName: string;
  cashId: number;
  bpYear: string;
  bpNum?: number;
  bpNumA: string;
  curDate: string;
  currency: string;
  openBalCents: bigint;
  closeBalCents: bigint;
  desiredLineCount: number;
  missingLines: DesiredStatementLine[];
  patchCloseBal: boolean;
}

const BANK_MONEY_FIELDS = new Set(['OPENBAL', 'CLOSEBAL', 'DEBIT', 'CREDIT']);

export async function runBankStatementSync(
  client: PriorityClient,
  config: Config,
  input: BankStatementSyncInput,
  deps: Pick<ExecuteAccountingDeps, 'stateDir' | 'companyScope' | 'now' | 'checkPeriods'>,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;
  const cashName = input.cashName.trim();
  const escapedCash = escapeODataString(cashName);

  return executeAccounting<BankStatementSyncInput & Record<string, unknown>, SyncPlan>(
    {
      input: input as BankStatementSyncInput & Record<string, unknown>,
      dryRun: input.dryRun,
    },
    {
      tool: 'acct_bank_statement_sync',
      tier: 2,
      subjectOf: (i) => `${i.cashName}:${i.bpYear}:${i.bpNumA}`,
      preflight: async (i) => {
        const warnings: string[] = [];

        // 1. Parse and check exact-cent amounts & text limits
        let openBalCents: bigint;
        let closeBalCents: bigint;
        const desiredLines: DesiredStatementLine[] = [];
        try {
          openBalCents = parseDecimalToCents(i.openBal);
          closeBalCents = parseDecimalToCents(i.closeBal);
          for (const line of i.lines) {
            const debitCents = parseDecimalToCents(line.debit);
            const creditCents = parseDecimalToCents(line.credit);
            if (debitCents < 0n || creditCents < 0n) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'NEGATIVE_LINE_AMOUNT',
                    detail: 'Bank line debit and credit amounts must be non-negative.',
                  },
                },
              };
            }
            if (debitCents === 0n && creditCents === 0n) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'EMPTY_LINE_AMOUNT',
                    detail: `Bank line on ${line.curDate} has zero debit and zero credit.`,
                  },
                },
              };
            }
            if (debitCents > 0n && creditCents > 0n) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'BOTH_SIDES_NONZERO',
                    detail: `Bank line on ${line.curDate} cannot have both debit and credit non-zero.`,
                  },
                },
              };
            }
            const checkedDetails = enforceFieldLimit(
              'BANKLINES_SUBFORM',
              'DETAILS',
              line.details ?? '',
              { policy: i.detailsPolicy ?? 'reject' },
            );
            if (checkedDetails.truncated) {
              warnings.push(
                `Truncated BANKLINES_SUBFORM.DETAILS on ${line.curDate} to ${checkedDetails.limit} chars.`,
              );
            }
            desiredLines.push({
              curDate: line.curDate,
              fncDate: line.fncDate ?? line.curDate,
              debitCents,
              creditCents,
              btCode: (line.btCode ?? '00').trim() || '00',
              ref: (line.ref ?? '').trim(),
              details: checkedDetails.value,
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

        // 2. Credit card invariants
        if (i.isCreditCard) {
          if (openBalCents !== 0n) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'CARD_OPENBAL_NONZERO',
                  detail: `Credit-card billing cycle must have OPENBAL=0.00 (got ${formatCents(openBalCents)}).`,
                },
              },
            };
          }
          if (i.settlementGate) {
            const gateCents = parseDecimalToCents(i.settlementGate.bankSettlementTotal);
            if (closeBalCents !== gateCents && -closeBalCents !== gateCents) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'SETTLEMENT_GATE_MISMATCH',
                    detail: `Credit-card cycle CLOSEBAL (${formatCents(closeBalCents)}) does not match bank settlement total (${formatCents(gateCents)}).`,
                  },
                },
              };
            }
          }
        }

        // 3. Exact-cent balance equation check
        const eq = verifyBankPageEquation({
          bpYear: i.bpYear,
          bpNum: 0,
          bpNumA: i.bpNumA,
          curDate: i.curDate,
          openBalCents,
          closeBalCents,
          lines: desiredLines,
        });
        if (!eq.balanced) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'PAGE_EQUATION_MISMATCH',
                detail: `OPENBAL (${eq.openBal}) + CREDIT (${eq.sumCredit}) - DEBIT (${eq.sumDebit}) = ${eq.expectedCloseBal}, differs from CLOSEBAL (${eq.closeBal}) by ${eq.diff}.`,
              },
            },
          };
        }

        // 4. Resolve cashbook internal CASH id
        const cbRes = await fetchAllODataPages<Record<string, unknown>>(client, 'CASH_BANKS', {
          filter: `CASHNAME eq '${escapedCash}'`,
          maxPages: 2,
          cache: false,
        });
        const cbRow = cbRes.rows[0];
        const cashId = cbRow ? Number(cbRow.CASH ?? Number.NaN) : Number.NaN;
        if (!cbRow || !Number.isFinite(cashId)) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'CASHBOOK_NOT_FOUND',
                detail: `Cashbook '${cashName}' was not found in CASH_BANKS or lacks internal CASH id.`,
              },
            },
          };
        }
        const currency =
          i.currency?.trim() ||
          (cbRow.CODE ? String(cbRow.CODE).trim() : '') ||
          config.accounting?.localCurrency ||
          'ILS';

        // 5. Read all existing pages for this cashbook (uncached)
        const pagesRes = await fetchAllODataPages<Record<string, unknown>>(client, 'BANKPAGES', {
          filter: `CASHNAME eq '${escapedCash}'`,
          orderBy: [
            { field: 'BPYEAR', dir: 'asc' },
            { field: 'BPNUM', dir: 'asc' },
          ],
          moneyFields: BANK_MONEY_FIELDS,
          maxPages: 30,
          cache: false,
        });
        if (!pagesRes.complete) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'PAGES_SCAN_INCOMPLETE',
                detail: `BANKPAGES scan for '${cashName}' was incomplete; refusing to mutate page chain.`,
              },
            },
          };
        }

        const sortedPages = [...pagesRes.rows].sort((a, b) => {
          const y = String(a.BPYEAR ?? '').localeCompare(String(b.BPYEAR ?? ''));
          return y !== 0 ? y : Number(a.BPNUM ?? 0) - Number(b.BPNUM ?? 0);
        });
        const latestPage = sortedPages[sortedPages.length - 1];
        const matchingIdx = sortedPages.findIndex(
          (p) =>
            String(p.BPYEAR ?? '').trim() === i.bpYear.trim() &&
            String(p.BPNUMA ?? '').trim() === i.bpNumA.trim(),
        );

        const allDates = [i.curDate, ...desiredLines.map((l) => l.curDate)];
        const scopeKey = `${company}:acct_bank_statement_sync:${cashName}:${i.bpYear}:${i.bpNumA}`;
        const lockClaims = [entityLockClaim('cashbook-chain', company, cashName)];

        // Case A: Existing page — append-only on the latest open page
        if (matchingIdx >= 0) {
          const existingPage = sortedPages[matchingIdx];
          if (matchingIdx !== sortedPages.length - 1) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'NOT_LATEST_PAGE',
                  detail: `Page ${i.bpYear}/${i.bpNumA} is not the latest page of '${cashName}' (latest is ${String(latestPage.BPYEAR)}/${String(latestPage.BPNUMA ?? latestPage.BPNUM)}); refusing to alter history.`,
                },
              },
            };
          }

          const existingOpenBal = fieldCents(existingPage.OPENBAL, warnings);
          const existingCloseBal = fieldCents(existingPage.CLOSEBAL, warnings);
          if (existingOpenBal !== openBalCents) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'OPENBAL_MISMATCH',
                  detail: `Existing page OPENBAL (${formatCents(existingOpenBal)}) differs from requested OPENBAL (${formatCents(openBalCents)}).`,
                },
              },
            };
          }

          const bpNum = Number(existingPage.BPNUM ?? 0);
          const existingLinesRes = await fetchAllSubformPages<Record<string, unknown>>(
            client,
            'BANKPAGES',
            { BPYEAR: i.bpYear, CASH: cashId, BPNUM: bpNum },
            'BANKLINES_SUBFORM',
            {
              orderBy: [{ field: 'KLINE', dir: 'asc' }],
              strictAscendingKey: 'KLINE',
              moneyFields: BANK_MONEY_FIELDS,
              maxPages: 30,
              cache: false,
            },
          );
          if (!existingLinesRes.complete) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'LINES_SCAN_INCOMPLETE',
                  detail: `Existing BANKLINES_SUBFORM scan on ${i.bpYear}/${bpNum} was incomplete.`,
                },
              },
            };
          }

          const existingLines: ExistingStatementLine[] = existingLinesRes.rows.map((r) => ({
            kline: Number(r.KLINE ?? 0),
            curDate: extractIsoDate(r.CURDATE) ?? '',
            debitCents: fieldCents(r.DEBIT, warnings),
            creditCents: fieldCents(r.CREDIT, warnings),
            ref: String(r.REF ?? '').trim(),
            ereconNum: Number(r.ERECONNUM ?? 0),
          }));

          const diff = diffStatementLines(existingLines, desiredLines);
          if (!diff.ok) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: diff.conflictCode ?? 'EXISTING_LINE_MUTATED',
                  detail:
                    diff.conflictDetail ?? 'Existing statement line differs from desired set.',
                },
              },
            };
          }

          const patchCloseBal = existingCloseBal !== closeBalCents;
          if (diff.missingLines.length === 0 && !patchCloseBal) {
            return {
              kind: 'already-done',
              previewSummary: {
                action: 'already-synced',
                cashName,
                bpYear: i.bpYear,
                bpNum,
                bpNumA: i.bpNumA,
                lineCount: existingLines.length,
                closeBal: formatCents(existingCloseBal),
              },
            };
          }

          // Check closed-month + reconciled guard explicitly (`LATE_LINE_CLOSED_MONTH`)
          const hasReconciled = existingLines.some((l) => l.ereconNum > 0);
          if (hasReconciled) {
            const periodCheck = deps.checkPeriods
              ? await deps.checkPeriods([i.curDate])
              : await checkAccountingPeriods(client, [i.curDate], deps.now?.());
            if (!periodCheck.allOpen) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'LATE_LINE_CLOSED_MONTH',
                    detail: `Page ${i.bpYear}/${i.bpNumA} is in a closed/non-open period and already has reconciled rows (ERECONNUM > 0); appending late lines is forbidden.`,
                  },
                },
              };
            }
          }

          return {
            kind: 'ready',
            plan: {
              action: 'append-lines',
              cashName,
              cashId,
              bpYear: i.bpYear,
              bpNum,
              bpNumA: i.bpNumA,
              curDate: i.curDate,
              currency,
              openBalCents,
              closeBalCents,
              desiredLineCount: desiredLines.length,
              missingLines: diff.missingLines,
              patchCloseBal,
            },
            dates: allDates,
            lockClaims,
            scopeKey,
            amounts: {
              openBal: formatCents(openBalCents),
              closeBal: formatCents(closeBalCents),
            },
            previewSummary: {
              action: 'append-lines',
              cashName,
              bpYear: i.bpYear,
              bpNum,
              bpNumA: i.bpNumA,
              existingLineCount: existingLines.length,
              reconciledExistingLines: existingLines.filter((l) => l.ereconNum > 0).length,
              missingLinesToAppend: diff.missingLines.length,
              willPatchCloseBal: patchCloseBal,
              openBal: formatCents(openBalCents),
              closeBal: formatCents(closeBalCents),
              ...(warnings.length ? { warnings } : {}),
            },
          };
        }

        // Case B: Create a brand-new page
        if (latestPage) {
          const latestDate = extractIsoDate(latestPage.CURDATE);
          if (latestDate && i.curDate < latestDate) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'LATE_LINE_CLOSED_MONTH',
                  detail: `New page date ${i.curDate} precedes latest existing page date ${latestDate}; inserting historical pages would break the balance chain.`,
                },
              },
            };
          }
          if (!i.isCreditCard) {
            const prevClose = fieldCents(latestPage.CLOSEBAL, warnings);
            if (openBalCents !== prevClose) {
              return {
                kind: 'refused',
                outcome: {
                  refusal: {
                    code: 'CHAIN_CONTINUITY_BROKEN',
                    detail: `New page OPENBAL (${formatCents(openBalCents)}) does not equal previous page CLOSEBAL (${formatCents(prevClose)}).`,
                  },
                },
              };
            }
          }
        }

        return {
          kind: 'ready',
          plan: {
            action: 'create-page',
            cashName,
            cashId,
            bpYear: i.bpYear,
            bpNumA: i.bpNumA,
            curDate: i.curDate,
            currency,
            openBalCents,
            closeBalCents,
            desiredLineCount: desiredLines.length,
            missingLines: desiredLines,
            patchCloseBal: false,
          },
          dates: allDates,
          lockClaims,
          scopeKey,
          amounts: {
            openBal: formatCents(openBalCents),
            closeBal: formatCents(closeBalCents),
          },
          previewSummary: {
            action: 'create-page',
            cashName,
            cashId,
            bpYear: i.bpYear,
            bpNumA: i.bpNumA,
            curDate: i.curDate,
            lineCount: desiredLines.length,
            openBal: formatCents(openBalCents),
            closeBal: formatCents(closeBalCents),
            ...(warnings.length ? { warnings } : {}),
          },
        };
      },

      dispatch: async (_i, plan) => {
        const formatLineBody = (l: DesiredStatementLine) => ({
          CURDATE: `${l.curDate}T00:00:00Z`,
          FNCDATE: `${l.fncDate ?? l.curDate}T00:00:00Z`,
          DEBIT: centsToODataNumber(l.debitCents),
          CREDIT: centsToODataNumber(l.creditCents),
          BTCODE: l.btCode,
          ...(l.ref ? { REF: l.ref } : {}),
          ...(l.details ? { DETAILS: l.details } : {}),
        });

        if (plan.action === 'create-page') {
          await client.create(
            'BANKPAGES',
            {
              CASHNAME: plan.cashName,
              BPYEAR: plan.bpYear,
              BPNUMA: plan.bpNumA,
              CURDATE: `${plan.curDate}T00:00:00Z`,
              OPENBAL: centsToODataNumber(plan.openBalCents),
              CLOSEBAL: centsToODataNumber(plan.closeBalCents),
              CODE: plan.currency,
              BANKLINES_SUBFORM: plan.missingLines.map(formatLineBody),
            },
            { retryMode: 'never' },
          );
          return { dispatched: true, detail: `Created BANKPAGES ${plan.bpYear}/${plan.bpNumA}.` };
        }

        const key = { BPYEAR: plan.bpYear, CASH: plan.cashId, BPNUM: plan.bpNum as number };
        for (const line of plan.missingLines) {
          await client.addLine('BANKPAGES', key, 'BANKLINES_SUBFORM', formatLineBody(line), {
            retryMode: 'never',
          });
        }
        if (plan.patchCloseBal) {
          await client.updateComposite(
            'BANKPAGES',
            key,
            { CLOSEBAL: centsToODataNumber(plan.closeBalCents) },
            { retryMode: 'never' },
          );
        }
        return {
          dispatched: true,
          detail: `Appended ${plan.missingLines.length} line(s) and updated CLOSEBAL on ${plan.bpYear}/${plan.bpNum}.`,
        };
      },

      verify: async (_i, plan) => {
        const pagesRes = await fetchAllODataPages<Record<string, unknown>>(client, 'BANKPAGES', {
          filter: `CASHNAME eq '${escapedCash}' and BPYEAR eq '${escapeODataString(plan.bpYear)}'`,
          moneyFields: BANK_MONEY_FIELDS,
          maxPages: 10,
          cache: false,
        });
        const page = pagesRes.rows.find((p) => String(p.BPNUMA ?? '').trim() === plan.bpNumA);
        if (!page) {
          return {
            verified: false,
            detail: `BANKPAGES ${plan.bpYear}/${plan.bpNumA} not visible in uncached readback.`,
          };
        }
        const bpNum = Number(page.BPNUM ?? 0);
        const obsOpen = fieldCents(page.OPENBAL);
        const obsClose = fieldCents(page.CLOSEBAL);
        const linesRes = await fetchAllSubformPages<Record<string, unknown>>(
          client,
          'BANKPAGES',
          { BPYEAR: plan.bpYear, CASH: plan.cashId, BPNUM: bpNum },
          'BANKLINES_SUBFORM',
          {
            orderBy: [{ field: 'KLINE', dir: 'asc' }],
            strictAscendingKey: 'KLINE',
            moneyFields: BANK_MONEY_FIELDS,
            maxPages: 30,
            cache: false,
          },
        );
        const eq = verifyBankPageEquation({
          bpYear: plan.bpYear,
          bpNum,
          bpNumA: plan.bpNumA,
          openBalCents: obsOpen,
          closeBalCents: obsClose,
          lines: linesRes.rows.map((l) => ({
            debitCents: fieldCents(l.DEBIT),
            creditCents: fieldCents(l.CREDIT),
          })),
        });
        if (
          !linesRes.complete ||
          !eq.balanced ||
          obsClose !== plan.closeBalCents ||
          linesRes.rows.length !== plan.desiredLineCount
        ) {
          return {
            verified: false,
            detail: `Readback mismatch on ${plan.bpYear}/${bpNum}: lines=${linesRes.rows.length}/${plan.desiredLineCount}, closeBal=${formatCents(obsClose)}/${formatCents(plan.closeBalCents)}, balanced=${eq.balanced}.`,
          };
        }
        return {
          verified: true,
          verifiedRef: `${plan.cashName}:${plan.bpYear}:${bpNum}`,
          detail: `Verified BANKPAGES ${plan.bpYear}/${bpNum} (${linesRes.rows.length} lines, CLOSEBAL ${formatCents(obsClose)}).`,
          data: {
            bpYear: plan.bpYear,
            bpNum,
            bpNumA: plan.bpNumA,
            lineCount: linesRes.rows.length,
            openBal: formatCents(obsOpen),
            closeBal: formatCents(obsClose),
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
