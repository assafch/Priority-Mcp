import type { VatRoundingMode } from '../config.js';
import { MoneyError, formatCents } from '../money.js';

/**
 * Pure accounting math helpers for Phase 2 draft writes:
 *  - Exact integer-cent VAT deductibility split (100% / partial ratio / 0% blocked)
 *  - Bank statement multiset line diff preserving every existing / reconciled row
 *  - Party-name normalization for vendor duplicate collision detection
 */

export type VatDeductibilityMode = 'full' | 'partial' | 'none';

export interface VatSplitInput {
  mode: VatDeductibilityMode;
  netCents: bigint;
  vatCents: bigint;
  grossCents: bigint;
  /** Decimal ratio in (0, 1), e.g. `"0.6667"` for 2/3 deductible vehicle expense. */
  partialRatio?: string;
  vatRounding?: VatRoundingMode;
}

export interface VatSplitLine {
  vatFlag: 'Y' | 'N';
  /** Line net/base price to post to Priority (equals gross on non-deductible `VATFLAG='N'` line). */
  priceCents: bigint;
  /** Expected VAT portion on this line (0n on `VATFLAG='N'`). */
  expectedVatCents: bigint;
  label: 'deductible' | 'non-deductible' | 'blocked';
}

export interface VatSplitResult {
  lines: VatSplitLine[];
  deductibleNetCents: bigint;
  deductibleVatCents: bigint;
  nonDeductibleGrossCents: bigint;
  totalGrossCents: bigint;
}

function parseRatioScaled(raw: string): { num: bigint; den: bigint } {
  const trimmed = raw.trim();
  if (!/^0\.\d{1,6}$/.test(trimmed)) {
    throw new MoneyError(
      'MONEY_INVALID',
      `VAT partial ratio must be a decimal strictly between 0 and 1 (e.g. "0.6667"), got "${raw}".`,
    );
  }
  const frac = trimmed.slice(2);
  const num = BigInt(frac);
  const den = 10n ** BigInt(frac.length);
  if (num <= 0n || num >= den) {
    throw new MoneyError(
      'MONEY_INVALID',
      `VAT partial ratio "${raw}" must be strictly between 0 and 1.`,
    );
  }
  return { num, den };
}

/**
 * Compute exact integer-cent invoice lines for VAT deductibility modes:
 *  - `full`:    1 line (`VATFLAG='Y'`, `netCents` + `vatCents` == `grossCents`).
 *  - `none`:    1 line (`VATFLAG='N'`, `grossCents`, 0 deductible VAT).
 *  - `partial`: 2 lines (`VATFLAG='Y'` deductible portion + `VATFLAG='N'` non-deductible remainder).
 *               Any odd-agora rounding remainder is ALWAYS placed on the non-deductible line so
 *               deductible VAT is never overstated and line totals sum to `grossCents` exactly.
 */
export function computeVatSplitLines(input: VatSplitInput): VatSplitResult {
  if (input.netCents < 0n || input.vatCents < 0n || input.grossCents <= 0n) {
    throw new MoneyError(
      'MONEY_INVALID',
      'VAT split requires positive grossAmount and non-negative netAmount/vatAmount.',
    );
  }
  if (input.netCents + input.vatCents !== input.grossCents) {
    throw new MoneyError(
      'MONEY_INVALID',
      `VAT arithmetic mismatch: net (${formatCents(input.netCents)}) + vat (${formatCents(input.vatCents)}) != gross (${formatCents(input.grossCents)}).`,
    );
  }

  if (input.mode === 'full') {
    return {
      lines: [
        {
          vatFlag: 'Y',
          priceCents: input.netCents,
          expectedVatCents: input.vatCents,
          label: 'deductible',
        },
      ],
      deductibleNetCents: input.netCents,
      deductibleVatCents: input.vatCents,
      nonDeductibleGrossCents: 0n,
      totalGrossCents: input.grossCents,
    };
  }

  if (input.mode === 'none') {
    return {
      lines: [
        {
          vatFlag: 'N',
          priceCents: input.grossCents,
          expectedVatCents: 0n,
          label: 'blocked',
        },
      ],
      deductibleNetCents: 0n,
      deductibleVatCents: 0n,
      nonDeductibleGrossCents: input.grossCents,
      totalGrossCents: input.grossCents,
    };
  }

  // Partial deductibility (e.g. 2/3): floor deductible portion so odd agora stays non-deductible.
  const { num, den } = parseRatioScaled(input.partialRatio ?? '0.6667');
  const deductibleNetCents = (input.netCents * num) / den;
  const deductibleVatCents = (input.vatCents * num) / den;
  const nonDeductibleGrossCents = input.grossCents - deductibleNetCents - deductibleVatCents;

  const lines: VatSplitLine[] = [];
  if (deductibleNetCents > 0n) {
    lines.push({
      vatFlag: 'Y',
      priceCents: deductibleNetCents,
      expectedVatCents: deductibleVatCents,
      label: 'deductible',
    });
  }
  if (nonDeductibleGrossCents > 0n) {
    lines.push({
      vatFlag: 'N',
      priceCents: nonDeductibleGrossCents,
      expectedVatCents: 0n,
      label: 'non-deductible',
    });
  }

  return {
    lines,
    deductibleNetCents,
    deductibleVatCents,
    nonDeductibleGrossCents,
    totalGrossCents: input.grossCents,
  };
}

// ------------------------------------------------------------ Bank Statement Multiset Diff ---

export interface ExistingStatementLine {
  kline: number;
  curDate: string;
  debitCents: bigint;
  creditCents: bigint;
  ref: string;
  ereconNum: number;
}

export interface DesiredStatementLine {
  curDate: string;
  fncDate?: string;
  debitCents: bigint;
  creditCents: bigint;
  btCode: string;
  ref: string;
  details: string;
}

export interface StatementDiffResult {
  ok: boolean;
  conflictCode?: 'RECONCILED_LINE_PROTECTED' | 'EXISTING_LINE_MUTATED';
  conflictDetail?: string;
  missingLines: DesiredStatementLine[];
  matchedExistingCount: number;
}

function lineMultisetKey(line: {
  curDate: string;
  debitCents: bigint;
  creditCents: bigint;
}): string {
  return `${line.curDate}|${line.debitCents.toString()}|${line.creditCents.toString()}`;
}

/**
 * Compute append-only multiset diff between existing Priority bank-page lines and desired lines.
 * Every existing line MUST be matched by a desired line — if any existing line is missing or
 * altered, refuses immediately (protecting `ERECONNUM > 0` lines explicitly).
 */
export function diffStatementLines(
  existing: readonly ExistingStatementLine[],
  desired: readonly DesiredStatementLine[],
): StatementDiffResult {
  const pool = new Map<string, DesiredStatementLine[]>();
  for (const d of desired) {
    const k = lineMultisetKey(d);
    const bucket = pool.get(k);
    if (bucket) bucket.push(d);
    else pool.set(k, [d]);
  }

  let matchedExistingCount = 0;
  for (const ex of existing) {
    const k = lineMultisetKey(ex);
    const bucket = pool.get(k);
    if (!bucket || bucket.length === 0) {
      const reconciled = ex.ereconNum > 0;
      return {
        ok: false,
        conflictCode: reconciled ? 'RECONCILED_LINE_PROTECTED' : 'EXISTING_LINE_MUTATED',
        conflictDetail: reconciled
          ? `Existing reconciled line KLINE=${ex.kline} (ERECONNUM=${ex.ereconNum}, ${ex.curDate}, D=${formatCents(ex.debitCents)}, C=${formatCents(ex.creditCents)}) is missing or altered in desired statement.`
          : `Existing bank line KLINE=${ex.kline} (${ex.curDate}, D=${formatCents(ex.debitCents)}, C=${formatCents(ex.creditCents)}) is missing or altered in desired statement.`,
        missingLines: [],
        matchedExistingCount,
      };
    }
    // Prefer matching an entry with the same REF when duplicates share date+amount
    const refIdx = ex.ref
      ? bucket.findIndex((candidate) => candidate.ref.trim() === ex.ref.trim())
      : -1;
    bucket.splice(refIdx >= 0 ? refIdx : 0, 1);
    matchedExistingCount++;
  }

  const missingLines: DesiredStatementLine[] = [];
  for (const bucket of pool.values()) {
    missingLines.push(...bucket);
  }

  return {
    ok: true,
    missingLines,
    matchedExistingCount,
  };
}

// ------------------------------------------------------------ Party Name Normalization ---

const LEGAL_SUFFIXES =
  /\b(?:ltd\.?|limited|inc\.?|llc|corp\.?|co\.?|gmbh|s\.a\.|b\.v\.|בע"מ|בע״מ|בעמ)\b/giu;

/** Normalize a supplier/customer name for conservative duplicate-collision detection. */
export function normalizePartyName(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/["'״׳`.,\-_/\\()[\]]+/g, ' ')
    .replace(LEGAL_SUFFIXES, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}
