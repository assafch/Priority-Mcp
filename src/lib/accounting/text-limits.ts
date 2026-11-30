/**
 * Priority ERP field length limits and NFC Unicode code-point enforcement.
 *
 * Fallback limits match verified Priority 25.1 `$metadata` `maxLength` values and can be
 * overridden at runtime by live `$metadata` readings from `acct_readiness`.
 */

export class FieldLimitError extends Error {
  readonly code = 'FIELD_TOO_LONG';
  readonly form: string;
  readonly field: string;
  readonly length: number;
  readonly limit: number;

  constructor(form: string, field: string, length: number, limit: number, detail?: string) {
    super(
      detail ??
        `${form}.${field} is ${length} code point(s), exceeding Priority maxLength ${limit}.`,
    );
    this.name = 'FieldLimitError';
    this.form = form;
    this.field = field;
    this.length = length;
    this.limit = limit;
  }
}

export const DEFAULT_FIELD_LIMITS: Readonly<Record<string, number>> = {
  'FNCTRANS.DETAILS': 24,
  'FNCTRANS.FNCREF': 16,
  'FNCTRANS.BOOKNUM': 48,
  'FNCTRANS.BOOKNUM2': 48,
  'FNCITEMS.FNCIREF1': 16,
  'FNCITEMS.DETAILS': 24,
  'BANKLINESA.DETAILS': 40,
  'BANKLINES.DETAILS': 48,
  'BANKLINES_SUBFORM.DETAILS': 48,
  'PINVOICES.DETAILS': 24,
  'PINVOICES.BOOKNUM': 16,
  'PINVOICES.SDINUMIT': 9,
  'TINVOICES.DETAILS': 24,
  'QINVOICES.DETAILS': 24,
  'QINVOICES.BOOKNUM': 16,
};

/**
 * Identifier/reference fields that MUST NEVER be silently truncated (truncating an idempotency
 * key or reference causes silent collisions in Priority, e.g. Priority silently keeping only the
 * trailing 16 chars of `FNCREF`).
 */
export const NON_TRUNCATABLE_FIELDS: ReadonlySet<string> = new Set([
  'FNCREF',
  'FNCIREF1',
  'BOOKNUM',
  'BOOKNUM2',
  'ACCNAME',
  'SUPNAME',
  'CUSTNAME',
  'CASHNAME',
  'SDINUMIT',
  'IVNUM',
  'FNCNUM',
  'CARDNUM',
]);

export type TextLimitPolicy = 'reject' | 'truncate-head';

export interface FieldLimitOptions {
  /** Override from live `$metadata` `maxLength` when available. */
  metadataMaxLength?: number;
  /** Default `'reject'`. Ignored (always `'reject'`) for identifier fields. */
  policy?: TextLimitPolicy;
}

export interface CheckedFieldText {
  value: string;
  length: number;
  limit: number | null;
  truncated: boolean;
  originalLength: number;
}

/** Count Unicode code points after NFC normalization (matches Priority character counts for Hebrew). */
export function unicodeCodePoints(text: string): string[] {
  return [...text.normalize('NFC')];
}

export function resolveFieldLimit(
  form: string,
  field: string,
  metadataMaxLength?: number,
): number | null {
  if (
    typeof metadataMaxLength === 'number' &&
    Number.isInteger(metadataMaxLength) &&
    metadataMaxLength > 0
  ) {
    return metadataMaxLength;
  }
  const key = `${form.toUpperCase()}.${field.toUpperCase()}`;
  return DEFAULT_FIELD_LIMITS[key] ?? null;
}

export function enforceFieldLimit(
  form: string,
  field: string,
  rawValue: string,
  options: FieldLimitOptions = {},
): CheckedFieldText {
  if (/\p{Cc}/u.test(rawValue)) {
    throw new FieldLimitError(
      form,
      field,
      rawValue.length,
      0,
      `${form}.${field} contains control characters, which are rejected.`,
    );
  }
  const normalized = rawValue.normalize('NFC');
  const chars = [...normalized];
  const limit = resolveFieldLimit(form, field, options.metadataMaxLength);

  if (limit === null || chars.length <= limit) {
    return {
      value: normalized,
      length: chars.length,
      limit,
      truncated: false,
      originalLength: chars.length,
    };
  }

  const upperField = field.toUpperCase();
  const effectivePolicy: TextLimitPolicy = NON_TRUNCATABLE_FIELDS.has(upperField)
    ? 'reject'
    : (options.policy ?? 'reject');

  if (effectivePolicy === 'reject') {
    throw new FieldLimitError(form, field, chars.length, limit);
  }

  const truncatedValue = chars.slice(0, limit).join('');
  return {
    value: truncatedValue,
    length: limit,
    limit,
    truncated: true,
    originalLength: chars.length,
  };
}
