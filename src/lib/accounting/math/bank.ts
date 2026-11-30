import { formatCents } from '../money.js';

/**
 * Pure integer-cent (agorot) math for bank/card statement verification and reconciliation hints.
 * Zero I/O, zero floating-point arithmetic.
 */

export interface BankLineAmount {
  debitCents: bigint;
  creditCents: bigint;
}

export interface BankPageBalanceInput {
  bpYear: string;
  bpNum: number;
  bpNumA?: string;
  curDate?: string | null;
  openBalCents: bigint;
  closeBalCents: bigint;
  lines: readonly BankLineAmount[];
}

export interface BankPageEquationResult {
  bpYear: string;
  bpNum: number;
  bpNumA?: string;
  curDate?: string | null;
  lineCount: number;
  openBal: string;
  closeBal: string;
  expectedCloseBal: string;
  sumDebit: string;
  sumCredit: string;
  diff: string;
  diffCents: bigint;
  balanced: boolean;
}

export interface BankPageChainBreak {
  prevPage: { bpYear: string; bpNum: number; closeBal: string };
  nextPage: { bpYear: string; bpNum: number; openBal: string };
  diff: string;
  diffCents: bigint;
}

/**
 * Verify Priority's exact bank-page equation in integer cents:
 *   `CLOSEBAL == OPENBAL + ΣCREDIT - ΣDEBIT`
 */
export function verifyBankPageEquation(page: BankPageBalanceInput): BankPageEquationResult {
  let sumDebitCents = 0n;
  let sumCreditCents = 0n;
  for (const line of page.lines) {
    sumDebitCents += line.debitCents;
    sumCreditCents += line.creditCents;
  }
  const expectedCloseBalCents = page.openBalCents + sumCreditCents - sumDebitCents;
  const diffCents = page.closeBalCents - expectedCloseBalCents;
  return {
    bpYear: page.bpYear,
    bpNum: page.bpNum,
    ...(page.bpNumA ? { bpNumA: page.bpNumA } : {}),
    ...(page.curDate !== undefined ? { curDate: page.curDate } : {}),
    lineCount: page.lines.length,
    openBal: formatCents(page.openBalCents),
    closeBal: formatCents(page.closeBalCents),
    expectedCloseBal: formatCents(expectedCloseBalCents),
    sumDebit: formatCents(sumDebitCents),
    sumCredit: formatCents(sumCreditCents),
    diff: formatCents(diffCents),
    diffCents,
    balanced: diffCents === 0n,
  };
}

/**
 * Verify consecutive page continuity: `OPENBAL(page_n) == CLOSEBAL(page_{n-1})`.
 * Expects pages sorted chronologically by `(bpYear, bpNum)`.
 */
export function verifyBankPageChain(
  pages: readonly Pick<
    BankPageBalanceInput,
    'bpYear' | 'bpNum' | 'openBalCents' | 'closeBalCents'
  >[],
): { intact: boolean; breaks: BankPageChainBreak[] } {
  const sorted = [...pages].sort((a, b) => {
    const y = a.bpYear.localeCompare(b.bpYear);
    return y !== 0 ? y : a.bpNum - b.bpNum;
  });

  const breaks: BankPageChainBreak[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const next = sorted[i];
    const diffCents = next.openBalCents - prev.closeBalCents;
    if (diffCents !== 0n) {
      breaks.push({
        prevPage: {
          bpYear: prev.bpYear,
          bpNum: prev.bpNum,
          closeBal: formatCents(prev.closeBalCents),
        },
        nextPage: {
          bpYear: next.bpYear,
          bpNum: next.bpNum,
          openBal: formatCents(next.openBalCents),
        },
        diff: formatCents(diffCents),
        diffCents,
      });
    }
  }
  return { intact: breaks.length === 0, breaks };
}

export interface OpenBankItemForMatch {
  id: string;
  date: string | null;
  /** Signed canonical amount: credit - debit (positive = inflow/credit on statement). */
  signedCents: bigint;
  ref?: string | null;
  details?: string | null;
}

export interface OpenBookItemForMatch {
  id: string;
  fncnum: string;
  date: string | null;
  /** Signed canonical amount: debit - credit on the bank GL account (positive = inflow/debit). */
  signedCents: bigint;
  ref?: string | null;
  details?: string | null;
}

export interface ExactMatchCandidate {
  bankLineId: string;
  bookLineId: string;
  fncnum: string;
  amount: string;
  dateGapDays: number | null;
  refMatch: boolean;
}

function dayDiff(a: string | null, b: string | null): number | null {
  if (!a || !b) return null;
  const ta = Date.parse(`${a}T00:00:00Z`);
  const tb = Date.parse(`${b}T00:00:00Z`);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return null;
  return Math.round(Math.abs(ta - tb) / 86_400_000);
}

/**
 * Pure read-only candidate detector: pairs open bank lines with open book lines sharing the exact
 * integer-cent magnitude within `maxDateGapDays` (default 14 days). Advisory hints only.
 */
export function findExactMatchCandidates(
  bankLines: readonly OpenBankItemForMatch[],
  bookLines: readonly OpenBookItemForMatch[],
  maxDateGapDays = 14,
): ExactMatchCandidate[] {
  const candidates: ExactMatchCandidate[] = [];
  for (const bank of bankLines) {
    if (bank.signedCents === 0n) continue;
    for (const book of bookLines) {
      if (book.signedCents !== bank.signedCents) continue;
      const gap = dayDiff(bank.date, book.date);
      if (gap !== null && gap > maxDateGapDays) continue;
      const refMatch = Boolean(
        bank.ref && book.ref && bank.ref.trim() !== '' && bank.ref.trim() === book.ref.trim(),
      );
      candidates.push({
        bankLineId: bank.id,
        bookLineId: book.id,
        fncnum: book.fncnum,
        amount: formatCents(bank.signedCents),
        dateGapDays: gap,
        refMatch,
      });
    }
  }
  return candidates.sort((a, b) => {
    if (a.refMatch !== b.refMatch) return a.refMatch ? -1 : 1;
    return (a.dateGapDays ?? 999) - (b.dateGapDays ?? 999);
  });
}
