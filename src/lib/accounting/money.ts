/**
 * Exact integer-cent (agorot) monetary arithmetic, lexical OData decimal parsing,
 * fail-closed SDK string amount parsing, and canonical sign normalization.
 *
 * Pure module: zero I/O, zero floating-point accumulation.
 */

export class MoneyError extends Error {
  readonly code: 'MONEY_SCALE' | 'MONEY_INVALID' | 'MONEY_SIGN_UNKNOWN';

  constructor(code: 'MONEY_SCALE' | 'MONEY_INVALID' | 'MONEY_SIGN_UNKNOWN', message: string) {
    super(message);
    this.name = 'MoneyError';
    this.code = code;
  }
}

export interface DecimalParseOptions {
  /**
   * Tolerate floating-point residue smaller than 1e-6 (e.g. `1234.5600000000002` from
   * IEEE-754 serialization on older Priority builds) and record it in `warnings`.
   * Default: true for OData read payloads, false for strict caller input.
   */
  allowFloatResidue?: boolean;
  warnings?: string[];
}

const DECIMAL_RE = /^([+-])?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

/**
 * Expand scientific notation (if any) into a plain decimal string without going through float.
 */
function expandDecimalString(raw: string): {
  negative: boolean;
  intPart: string;
  fracPart: string;
} {
  const trimmed = raw.trim();
  const match = DECIMAL_RE.exec(trimmed);
  if (!match) {
    throw new MoneyError('MONEY_INVALID', `Invalid decimal representation: "${trimmed}"`);
  }
  const negative = match[1] === '-';
  const rawInt = match[2];
  const rawFrac = match[3] ?? '';
  const exp = match[4] ? Number.parseInt(match[4], 10) : 0;
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 30) {
    throw new MoneyError('MONEY_INVALID', `Exponent out of bounds in decimal: "${trimmed}"`);
  }

  const digits = `${rawInt}${rawFrac}`;
  const decimalPos = rawInt.length + exp;

  if (decimalPos <= 0) {
    return {
      negative,
      intPart: '0',
      fracPart: `${'0'.repeat(-decimalPos)}${digits}`,
    };
  }
  if (decimalPos >= digits.length) {
    return {
      negative,
      intPart: `${digits}${'0'.repeat(decimalPos - digits.length)}`,
      fracPart: '',
    };
  }
  return {
    negative,
    intPart: digits.slice(0, decimalPos),
    fracPart: digits.slice(decimalPos),
  };
}

/**
 * Parse a decimal string (or exact finite number) into exact integer minor units (cents/agorot).
 * Refuses sub-cent values (`MONEY_SCALE`) unless `allowFloatResidue` is true AND the remainder
 * is genuine IEEE-754 noise (< 1e-6 of a major unit, i.e. < 1e-4 cents).
 */
export function parseDecimalToCents(
  raw: string | number | bigint,
  options: DecimalParseOptions = {},
): bigint {
  if (typeof raw === 'bigint') return raw;
  let text: string;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw new MoneyError('MONEY_INVALID', 'Amount must be a finite number');
    }
    text = String(raw);
  } else if (typeof raw === 'string') {
    text = raw.trim();
    if (!text) throw new MoneyError('MONEY_INVALID', 'Amount string is empty');
  } else {
    throw new MoneyError('MONEY_INVALID', `Unsupported amount type: ${typeof raw}`);
  }

  const { negative, intPart, fracPart } = expandDecimalString(text);
  const padded = `${fracPart}00`;
  const twoDigits = padded.slice(0, 2);
  const extra = fracPart.length > 2 ? fracPart.slice(2).replace(/0+$/, '') : '';

  let absCents = BigInt(intPart) * 100n + BigInt(twoDigits);

  if (extra.length > 0) {
    // Check if the tail is tiny IEEE-754 noise (< 0.000001 major unit = 0.0001 cents).
    // e.g. ".5600000000002" has extra="00000000002" (4+ leading zeros after the 2nd decimal)
    // or ".5599999999999" has extra="99999999999" (4+ leading nines after the 2nd decimal).
    const allowResidue = options.allowFloatResidue === true;
    const isLowNoise = /^0{4,}\d*$/.test(extra);
    const isHighNoise = /^9{4,}\d*$/.test(extra);
    if (allowResidue && (isLowNoise || isHighNoise)) {
      if (isHighNoise) absCents += 1n;
      options.warnings?.push(`Normalized floating-point residue on decimal value (${text})`);
    } else {
      throw new MoneyError(
        'MONEY_SCALE',
        `Amount "${text}" has more than 2 decimal places (sub-cent precision is refused).`,
      );
    }
  }

  if (absCents === 0n) return 0n;
  return negative ? -absCents : absCents;
}

/**
 * Fail-closed parser for Priority Web SDK formatted amounts:
 * supports `"1,234.56"`, `"-1,234.56"`, `"1,234.56-"`, `"(1,234.56)"`, `"0"`, `1234.56`.
 * Never silently returns 0n on empty, null, or malformed input.
 */
export function parseSdkAmount(raw: unknown, options: DecimalParseOptions = {}): bigint {
  if (typeof raw === 'bigint') return raw;
  if (typeof raw === 'number') {
    return parseDecimalToCents(raw, options);
  }
  if (typeof raw !== 'string') {
    throw new MoneyError('MONEY_INVALID', `Expected SDK amount string/number, got ${typeof raw}`);
  }
  let s = raw.trim();
  if (!s) throw new MoneyError('MONEY_INVALID', 'SDK amount is empty');

  let negative = false;
  if (s.startsWith('(') && s.endsWith(')')) {
    negative = true;
    s = s.slice(1, -1).trim();
  }
  if (s.endsWith('-')) {
    if (negative) throw new MoneyError('MONEY_INVALID', `Ambiguous negative markers in "${raw}"`);
    negative = true;
    s = s.slice(0, -1).trim();
  } else if (s.startsWith('-')) {
    if (negative) throw new MoneyError('MONEY_INVALID', `Ambiguous negative markers in "${raw}"`);
    negative = true;
    s = s.slice(1).trim();
  } else if (s.startsWith('+')) {
    s = s.slice(1).trim();
  }

  // Strip thousands separators only when properly placed (or any comma between digits).
  const cleaned = s.replace(/,/g, '');
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) {
    throw new MoneyError('MONEY_INVALID', `Malformed SDK amount: "${raw}"`);
  }
  const cents = parseDecimalToCents(cleaned, options);
  if (cents === 0n) return 0n;
  return negative ? -cents : cents;
}

/** Format exact integer cents as a canonical 2-decimal string (e.g. `123456n` -> `"1234.56"`). */
export function formatCents(cents: bigint): string {
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  const major = abs / 100n;
  const minor = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${major.toString()}.${minor}`;
}

/** Convert exact cents to a JSON-safe 2-decimal number for Priority OData write bodies. */
export function centsToODataNumber(cents: bigint): number {
  const maxSafeCents = BigInt(Number.MAX_SAFE_INTEGER);
  if (cents > maxSafeCents || cents < -maxSafeCents) {
    throw new MoneyError('MONEY_INVALID', 'Cents value exceeds IEEE-754 safe integer range');
  }
  return Number(formatCents(cents));
}

/**
 * Parse raw OData JSON text while preserving exact lexical decimal text for named money fields
 * using ECMAScript `JSON.parse` reviver `context.source` (V8 >= 11.4, Node >= 22.13).
 *
 * Each field in `moneyFields` (when numeric or decimal string) is converted to exact `bigint` cents
 * (or stored alongside if requested). Missing/null fields remain as-is.
 */
export function parseODataJsonWithDecimals<T = unknown>(
  rawText: string,
  moneyFields: ReadonlySet<string>,
  options: DecimalParseOptions = { allowFloatResidue: true },
): { data: T; warnings: string[] } {
  const warnings = options.warnings ?? [];
  const parseOpts: DecimalParseOptions = {
    allowFloatResidue: options.allowFloatResidue ?? true,
    warnings,
  };
  const reviver = (key: string, value: unknown, context?: { source?: string }): unknown => {
    if (!key || !moneyFields.has(key) || value === null || value === undefined) {
      return value;
    }
    if (typeof value === 'number') {
      const lexical = context?.source ?? String(value);
      return parseDecimalToCents(lexical, parseOpts);
    }
    if (typeof value === 'string' && value.trim() !== '') {
      return parseDecimalToCents(value, parseOpts);
    }
    return value;
  };
  // TypeScript lib definitions may not yet declare the 3rd `context` argument on JSON.parse reviver.
  const data = (
    JSON.parse as (
      text: string,
      reviver?: (key: string, value: unknown, context?: { source?: string }) => unknown,
    ) => T
  )(rawText, reviver);
  return { data, warnings };
}

/**
 * Canonical sign table for Priority Web SDK forms relative to OData canonical sign.
 * Verified live: `BANKRECONSP` displays bank-side amounts inverted relative to `BANKLINESA`/`BANKLINES`.
 */
export const SDK_SIGN_TABLE: Readonly<Record<string, 1 | -1>> = {
  BANKRECONSP: -1,
  BANKLINESA: 1,
  BANKLINES: 1,
  ACCRECON: 1,
  FNCTRANS: 1,
  FNCITEMS: 1,
  PINVOICES: 1,
  EINVOICES: 1,
  AINVOICES: 1,
  TINVOICES: 1,
  QINVOICES: 1,
};

/**
 * Convert an amount observed on `form` via `source` (`'odata'` | `'sdk'`) into canonical OData sign.
 */
export function toCanonicalCents(form: string, source: 'odata' | 'sdk', cents: bigint): bigint {
  if (source === 'odata') return cents;
  const multiplier = SDK_SIGN_TABLE[form.toUpperCase()];
  if (multiplier === undefined) {
    throw new MoneyError(
      'MONEY_SIGN_UNKNOWN',
      `No verified SDK sign mapping exists for form "${form}".`,
    );
  }
  return cents === 0n ? 0n : cents * BigInt(multiplier);
}

/** Convert canonical OData cents into the sign expected when writing to `form` via Web SDK. */
export function fromCanonicalCentsForSdk(form: string, canonicalCents: bigint): bigint {
  return toCanonicalCents(form, 'sdk', canonicalCents);
}
