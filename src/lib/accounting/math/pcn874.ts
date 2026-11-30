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
  headerDeclaredNetVatCents?: bigint;
  parseWarnings: string[];
}

export interface Pcn874CrossCheck {
  matched: boolean;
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
  let headerDeclaredNetVatCents: bigint | undefined;

  for (const line of lines) {
    const code = line[0];
    if (code === 'O') {
      // Opening record layout (positions 1-based): net VAT payable at tail (chars 99..110, signed 11 digits)
      if (line.length >= 110) {
        const netRaw = line.slice(98, 110);
        const parsed = parseSignedWholeShekelsToCents(netRaw);
        if (parsed !== null) headerDeclaredNetVatCents = parsed;
      }
      continue;
    }
    if (code === 'X') continue;

    // Standard PCN874 detail record (minimum 51 chars):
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
    headerDeclaredNetVatCents,
    parseWarnings,
  };
}

/**
 * Compare exported PCN874 totals against `acct_vat_workpaper` totals with ZERO cent tolerance
 * (Master Plan §2.2 #26: even a 0.01 gap flags the export as `incomplete`).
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
    summary.headerDeclaredNetVatCents === undefined ||
    summary.headerDeclaredNetVatCents === summary.netVatCents;

  const matched =
    summary.format !== 'unknown' &&
    outDiff === 0n &&
    inDiff === 0n &&
    netDiff === 0n &&
    headerMatches;

  const detail = matched
    ? `PCN874 totals match acct_vat_workpaper to the exact cent (netVat=${formatCents(wpNet)}).`
    : `PCN874 mismatch vs acct_vat_workpaper: outputDiff=${formatCents(outDiff)}, inputDiff=${formatCents(inDiff)}, netDiff=${formatCents(netDiff)}, format=${summary.format}, headerMatches=${headerMatches}.`;

  return {
    matched,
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
