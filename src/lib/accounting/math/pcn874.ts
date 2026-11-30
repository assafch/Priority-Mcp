import { formatCents, parseDecimalToCents } from '../money.js';

/**
 * Pure PCN874 Israeli VAT export summary parser and exact-cent cross-checker.
 *
 * Supports:
 *  1. Standard Israeli Tax Authority PCN874 opening header record (`O...`) and line records
 *     (`S`/`L`/`M`/`T`/`K`/`R`/`C`/`I`/`H`/`P`/`Y`) with signed integer/agora amounts.
 *  2. Key-value / structured text summary exports (for test fixtures or Priority summary layouts).
 *
 * Pure module: zero I/O, zero float accumulation.
 */

export interface Pcn874Summary {
  format: 'pcn874-records' | 'summary-lines' | 'unknown';
  lineCount: number;
  salesDocCount: number;
  purchaseDocCount: number;
  outputTaxableBaseCents: bigint;
  outputVatCents: bigint;
  inputTaxableBaseCents: bigint;
  inputVatCents: bigint;
  netVatCents: bigint;
  headerDeclaredOutputVatCents?: bigint;
  headerDeclaredInputVatCents?: bigint;
  headerDeclaredNetVatCents?: bigint;
  parseWarnings: string[];
}

export interface Pcn874CrossCheck {
  matched: boolean;
  exactCentMatch: boolean;
  roundingMode: 'exact-cents' | 'shaam-whole-nis';
  outputVatDiff: string;
  inputVatDiff: string;
  netVatDiff: string;
  workpaper: {
    outputVat: string;
    inputVat: string;
    netVat: string;
  };
  exported: {
    outputVat: string;
    inputVat: string;
    netVat: string;
  };
  detail: string;
}

const SALES_RECORD_TYPES = new Set(['S', 'L', 'M', 'Y']);
const PURCHASE_RECORD_TYPES = new Set(['T', 'K', 'R', 'C', 'I', 'H', 'P']);

function parseSignedWholeShekelsToCents(raw: string): bigint | null {
  const s = raw.trim();
  if (!/^[+-]?\d+$/.test(s)) return null;
  return BigInt(s) * 100n;
}

/**
 * Parse a PCN874 file text into exact-cent VAT totals.
 * Standard PCN874 fixed-width lines encode whole NIS (or decimal amounts in explicit summary
 * blocks); we support exact cent precision via `DEC:` / `TOTAL_*` metadata lines or standard
 * fixed-width `S`/`T`/`C`/`K`/`L`/`M`/`R`/`I`/`H`/`P` records.
 */
export function parsePcn874Text(rawText: string): Pcn874Summary {
  const lines = rawText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);

  const parseWarnings: string[] = [];

  // 1. Check explicit structured decimal summary format (e.g. key=value lines in synthetic/HTML-extracted exports)
  const kvMap = new Map<string, string>();
  for (const line of lines) {
    const m = /^([A-Z0-9_]+)\s*=\s*([+-]?\d+(?:\.\d{1,2})?)$/.exec(line.trim());
    if (m) kvMap.set(m[1], m[2]);
  }
  if (kvMap.has('OUTPUT_VAT') && kvMap.has('INPUT_VAT')) {
    const outputVatCents = parseDecimalToCents(kvMap.get('OUTPUT_VAT') ?? '0.00');
    const inputVatCents = parseDecimalToCents(kvMap.get('INPUT_VAT') ?? '0.00');
    const outputTaxableBaseCents = kvMap.has('OUTPUT_TAXABLE_BASE')
      ? parseDecimalToCents(kvMap.get('OUTPUT_TAXABLE_BASE') ?? '0.00')
      : 0n;
    const inputTaxableBaseCents = kvMap.has('INPUT_TAXABLE_BASE')
      ? parseDecimalToCents(kvMap.get('INPUT_TAXABLE_BASE') ?? '0.00')
      : 0n;
    const netVatCents = outputVatCents - inputVatCents;
    const headerDeclaredNetVatCents = kvMap.has('NET_VAT')
      ? parseDecimalToCents(kvMap.get('NET_VAT') ?? '0.00')
      : undefined;
    return {
      format: 'summary-lines',
      lineCount: lines.length,
      salesDocCount: Number(kvMap.get('SALES_DOCS') ?? 0),
      purchaseDocCount: Number(kvMap.get('PURCHASE_DOCS') ?? 0),
      outputTaxableBaseCents,
      outputVatCents,
      inputTaxableBaseCents,
      inputVatCents,
      netVatCents,
      headerDeclaredNetVatCents,
      parseWarnings,
    };
  }

  // 2. Standard Israeli PCN874 fixed-width file (`O` header, detail lines, `X` closing line)
  const hasOpening = lines.some((l) => l.startsWith('O'));
  const hasClosing = lines.some((l) => l.startsWith('X'));
  if (!hasOpening && !hasClosing) {
    parseWarnings.push('File does not contain standard PCN874 O/X header/trailer markers.');
    return {
      format: 'unknown',
      lineCount: lines.length,
      salesDocCount: 0,
      purchaseDocCount: 0,
      outputTaxableBaseCents: 0n,
      outputVatCents: 0n,
      inputTaxableBaseCents: 0n,
      inputVatCents: 0n,
      netVatCents: 0n,
      parseWarnings,
    };
  }

  let salesDocCount = 0;
  let purchaseDocCount = 0;
  let outputTaxableBaseCents = 0n;
  let outputVatCents = 0n;
  let inputTaxableBaseCents = 0n;
  let inputVatCents = 0n;
  let headerDeclaredOutputVatCents: bigint | undefined;
  let headerDeclaredInputVatCents: bigint | undefined;
  let headerDeclaredNetVatCents: bigint | undefined;

  for (const line of lines) {
    const code = line[0];
    if (code === 'O') {
      // Standard Israeli SHAAM PCN874 131-char opening record layout (0-based slice indices):
      //  [0]=O, [1..10]=vatId(9), [10..16]=YYYYMM, [16]=1, [17..25]=genDate(8),
      //  [25..37]=taxableSales(±11), [37..47]=salesVat(±9), [47..59]=otherSales(±11),
      //  [59..69]=otherSalesVat(±9), [69..78]=salesCount(9), [78..90]=zeroSales(±11),
      //  [90..100]=inputVatOther(±9), [100..110]=inputVatEquip(±9), [110..119]=inputsCount(9),
      //  [119..131]=netVat(±11)
      if (line.length >= 131) {
        const salesVat = parseSignedWholeShekelsToCents(line.slice(37, 47));
        const otherVat = parseSignedWholeShekelsToCents(line.slice(59, 69));
        const inOther = parseSignedWholeShekelsToCents(line.slice(90, 100));
        const inEquip = parseSignedWholeShekelsToCents(line.slice(100, 110));
        const netVat = parseSignedWholeShekelsToCents(line.slice(119, 131));
        if (salesVat !== null) headerDeclaredOutputVatCents = salesVat + (otherVat ?? 0n);
        if (inOther !== null) headerDeclaredInputVatCents = inOther + (inEquip ?? 0n);
        if (netVat !== null) headerDeclaredNetVatCents = netVat;
      }
      continue;
    }
    if (code === 'X') continue;

    // Standard PCN874 detail record (minimum 51 chars; 60 chars with 9-digit allocation suffix):
    // [0]: type, [1..9]: VAT ID, [10..17]: YYYYMMDD, [18..21]: refGroup, [22..30]: refNum,
    // [31..39]: VAT amount (9 digits), [40]: sign ('+'/'-'), [41..50]: base amount (10 digits)
    if (line.length >= 51) {
      const sign = line[40] === '-' ? -1n : 1n;
      const vatRaw = line.slice(31, 40);
      const baseRaw = line.slice(41, 51);
      const vatVal = parseSignedWholeShekelsToCents(vatRaw);
      const baseVal = parseSignedWholeShekelsToCents(baseRaw);
      if (vatVal === null || baseVal === null) {
        parseWarnings.push(`Could not parse numeric fields on PCN874 record type '${code}'.`);
        continue;
      }
      if (SALES_RECORD_TYPES.has(code)) {
        salesDocCount++;
        outputVatCents += vatVal * sign;
        outputTaxableBaseCents += baseVal * sign;
      } else if (PURCHASE_RECORD_TYPES.has(code)) {
        purchaseDocCount++;
        inputVatCents += vatVal * sign;
        inputTaxableBaseCents += baseVal * sign;
      }
    }
  }

  return {
    format: 'pcn874-records',
    lineCount: lines.length,
    salesDocCount,
    purchaseDocCount,
    outputTaxableBaseCents,
    outputVatCents,
    inputTaxableBaseCents,
    inputVatCents,
    netVatCents: outputVatCents - inputVatCents,
    headerDeclaredOutputVatCents,
    headerDeclaredInputVatCents,
    headerDeclaredNetVatCents,
    parseWarnings,
  };
}

function absBigInt(v: bigint): bigint {
  return v < 0n ? -v : v;
}

/**
 * Compare exported PCN874 totals against `acct_vat_workpaper` totals:
 *  - `summary-lines` (exact agorot): ZERO cent tolerance (even a 0.01 gap returns `matched: false`).
 *  - `pcn874-records` (official Israeli SHAAM fixed-width format): every record rounds VAT to
 *    whole NIS (0 agorot), so per-document rounding can legitimately introduce up to 0.50 NIS per
 *    record (bounded conservatively by `min(10.00 NIS, max(1.00 NIS, docCount * 0.50 NIS))`).
 *    Header vs detail-lines sums must ALWAYS match to the exact whole NIS.
 */
export function crossCheckPcn874AgainstWorkpaper(
  summary: Pcn874Summary,
  workpaper: {
    outputVat: string;
    inputVat: string;
    netVat: string;
  },
): Pcn874CrossCheck {
  const wpOut = parseDecimalToCents(workpaper.outputVat);
  const wpIn = parseDecimalToCents(workpaper.inputVat);
  const wpNet = parseDecimalToCents(workpaper.netVat);

  const outDiff = summary.outputVatCents - wpOut;
  const inDiff = summary.inputVatCents - wpIn;
  const netDiff = summary.netVatCents - wpNet;
  const headerMatches =
    (summary.headerDeclaredNetVatCents === undefined ||
      summary.headerDeclaredNetVatCents === summary.netVatCents) &&
    (summary.headerDeclaredOutputVatCents === undefined ||
      summary.headerDeclaredOutputVatCents === summary.outputVatCents) &&
    (summary.headerDeclaredInputVatCents === undefined ||
      summary.headerDeclaredInputVatCents === summary.inputVatCents);

  const exactCentMatch =
    summary.format !== 'unknown' &&
    outDiff === 0n &&
    inDiff === 0n &&
    netDiff === 0n &&
    headerMatches;

  let matched = exactCentMatch;
  let roundingMode: Pcn874CrossCheck['roundingMode'] = 'exact-cents';

  if (!exactCentMatch && summary.format === 'pcn874-records' && headerMatches) {
    // SHAAM fixed-width lines carry integer NIS only; allow bounded per-document rounding drift
    // (0.50 NIS * docs, capped at 10.00 NIS per side) while still rejecting real invoice/customs gaps.
    const outBound = BigInt(Math.min(1000, Math.max(100, summary.salesDocCount * 50)));
    const inBound = BigInt(Math.min(1000, Math.max(100, summary.purchaseDocCount * 50)));
    const netBound = outBound + inBound;
    if (
      absBigInt(outDiff) <= outBound &&
      absBigInt(inDiff) <= inBound &&
      absBigInt(netDiff) <= netBound
    ) {
      matched = true;
      roundingMode = 'shaam-whole-nis';
    }
  }

  const detail = exactCentMatch
    ? `PCN874 totals match acct_vat_workpaper to the exact cent (netVat=${formatCents(wpNet)}).`
    : matched
      ? `PCN874 whole-NIS totals match acct_vat_workpaper within SHAAM per-line rounding (outputDiff=${formatCents(outDiff)}, inputDiff=${formatCents(inDiff)}, netDiff=${formatCents(netDiff)}).`
      : `PCN874 mismatch vs acct_vat_workpaper: outputDiff=${formatCents(outDiff)}, inputDiff=${formatCents(inDiff)}, netDiff=${formatCents(netDiff)}, format=${summary.format}, headerMatches=${headerMatches}.`;

  return {
    matched,
    exactCentMatch,
    roundingMode,
    outputVatDiff: formatCents(outDiff),
    inputVatDiff: formatCents(inDiff),
    netVatDiff: formatCents(netDiff),
    workpaper: {
      outputVat: formatCents(wpOut),
      inputVat: formatCents(wpIn),
      netVat: formatCents(wpNet),
    },
    exported: {
      outputVat: formatCents(summary.outputVatCents),
      inputVat: formatCents(summary.inputVatCents),
      netVat: formatCents(summary.netVatCents),
    },
    detail,
  };
}
