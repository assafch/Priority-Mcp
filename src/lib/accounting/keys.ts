import { createHash } from 'node:crypto';
import { FieldLimitError, enforceFieldLimit } from './text-limits.js';

/**
 * Deterministic idempotency key encoders respecting Priority's exact field limits:
 *  - `FNCTRANS.FNCREF` (16 chars max): 2-char kind prefix + 14-char RFC 4648 base32 SHA-256 = 16 ASCII chars.
 *  - `FNCTRANS.BOOKNUM` (48 chars max): human-readable `mcp1:<kind>:<tuple>` namespace.
 *  - Legacy `BL:` compatibility lookup generator for pre-existing bank-line journals.
 */

export type AccountingKeyKind =
  | 'BL' // Bank/card statement line journal
  | 'XF' // Inter-bank transfer (one journal, two bank lines)
  | 'DP' // Clearing / transit deposit (non-cheque)
  | 'RV' // Reversal / storno
  | 'LT' // Late memo in open period
  | 'PY' // Payroll journal
  | 'RC' // Recurring journal
  | 'OP'; // Opening balance journal

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const FNCREF_MAX = 16;
const BOOKNUM_MAX = 48;

function toBase32(bytes: Uint8Array, length: number): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < length) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (out.length >= length) break;
  }
  return out;
}

function normalizeTuple(parts: readonly (string | number)[]): string[] {
  return parts.map((p) => String(p).normalize('NFC').trim());
}

/**
 * Deterministically encode a 16-character ASCII `FNCREF` that NEVER overflows Priority's 16-char
 * limit (and therefore can never be silently suffix-truncated).
 */
export function encodeFncRef(
  kind: AccountingKeyKind,
  canonicalTuple: readonly (string | number)[],
): string {
  const normalized = normalizeTuple(canonicalTuple);
  if (normalized.length === 0 || normalized.some((p) => p.length === 0)) {
    throw new Error(`encodeFncRef(${kind}) requires non-empty tuple parts.`);
  }
  const digest = createHash('sha256')
    .update(JSON.stringify([kind, ...normalized]))
    .digest();
  const suffix = toBase32(digest, FNCREF_MAX - kind.length);
  const key = `${kind}${suffix}`;
  // Sanity assertion: always exact 16 ASCII chars
  enforceFieldLimit('FNCTRANS', 'FNCREF', key, { metadataMaxLength: FNCREF_MAX });
  return key;
}

/**
 * Validate a caller-supplied short reference (e.g. `PAY:202604`, `OPEN:2026`) for `FNCREF`.
 * Always refuses >16 chars (`FIELD_TOO_LONG`) instead of truncating.
 */
export function validateExplicitFncRef(rawRef: string): string {
  const trimmed = rawRef.trim();
  if (!trimmed) {
    throw new FieldLimitError('FNCTRANS', 'FNCREF', 0, FNCREF_MAX, 'FNCREF cannot be empty.');
  }
  const checked = enforceFieldLimit('FNCTRANS', 'FNCREF', trimmed, {
    metadataMaxLength: FNCREF_MAX,
    policy: 'reject',
  });
  return checked.value;
}

/**
 * Build a readable `FNCTRANS.BOOKNUM` (<= 48 chars) under the `mcp1:` namespace.
 * If the readable tuple exceeds 48 chars, appends a deterministic hash tail so it remains
 * unambiguous and strictly <= 48 chars.
 */
export function encodeBooknum(
  kind: AccountingKeyKind,
  canonicalTuple: readonly (string | number)[],
): string {
  const normalized = normalizeTuple(canonicalTuple).map((part) => part.replace(/[\s:]+/g, '_'));
  const readable = `mcp1:${kind}:${normalized.join(':')}`;
  if ([...readable].length <= BOOKNUM_MAX) {
    return readable;
  }
  const hash = toBase32(
    createHash('sha256')
      .update(JSON.stringify([kind, ...normalizeTuple(canonicalTuple)]))
      .digest(),
    10,
  );
  const prefix = `mcp1:${kind}:`;
  const budget = BOOKNUM_MAX - prefix.length - 1 - hash.length;
  const head = [...normalized.join(':')].slice(0, Math.max(0, budget)).join('');
  return `${prefix}${head}:${hash}`;
}

/**
 * Dual-format lookup candidates for bank-line idempotency when an existing Priority installation
 * already contains historical `BL:<cash>:<yymmdd>:<kline>` keys alongside new deterministic 16-char keys.
 */
export function bankLineReferenceCandidates(params: {
  cashName: string;
  bankPage: string | number;
  kline: number;
  valueDate?: string;
  legacyShortCash?: string;
  includeLegacy?: boolean;
}): { fncRef: string; booknum: string; lookupRefs: string[] } {
  const tuple = [params.cashName, String(params.bankPage), String(params.kline)];
  const fncRef = encodeFncRef('BL', tuple);
  const booknum = encodeBooknum('BL', tuple);
  const lookupRefs = [fncRef];

  if (params.includeLegacy && params.valueDate && /^\d{4}-\d{2}-\d{2}$/.test(params.valueDate)) {
    const yymmdd = `${params.valueDate.slice(2, 4)}${params.valueDate.slice(5, 7)}${params.valueDate.slice(8, 10)}`;
    const cashToken = (params.legacyShortCash ?? params.cashName).trim();
    const legacy = `BL:${cashToken}:${yymmdd}:${params.kline}`;
    if (legacy.length <= FNCREF_MAX && !lookupRefs.includes(legacy)) {
      lookupRefs.push(legacy);
    }
  }

  return { fncRef, booknum, lookupRefs };
}
