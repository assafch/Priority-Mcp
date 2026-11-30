import { describe, expect, it } from 'vitest';
import {
  bankLineReferenceCandidates,
  encodeBooknum,
  encodeFncRef,
  validateExplicitFncRef,
} from '../../src/lib/accounting/keys.js';
import {
  MoneyError,
  centsToODataNumber,
  formatCents,
  fromCanonicalCentsForSdk,
  parseDecimalToCents,
  parseODataJsonWithDecimals,
  parseSdkAmount,
  toCanonicalCents,
} from '../../src/lib/accounting/money.js';
import {
  FieldLimitError,
  enforceFieldLimit,
  unicodeCodePoints,
} from '../../src/lib/accounting/text-limits.js';
import { SYNTHETIC_WORLD } from './world.js';

describe('Exact integer-cent money, lexical JSON reviver, and sign table', () => {
  it('parses exact decimals and formats canonical strings without floating-point drift', () => {
    expect(parseDecimalToCents('1234.56')).toBe(123456n);
    expect(parseDecimalToCents('-0.05')).toBe(-5n);
    expect(parseDecimalToCents('0')).toBe(0n);
    expect(parseDecimalToCents('-0.00')).toBe(0n);
    expect(parseDecimalToCents('999999999999.99')).toBe(99999999999999n);
    expect(formatCents(123456n)).toBe('1234.56');
    expect(formatCents(-5n)).toBe('-0.05');
    expect(formatCents(0n)).toBe('0.00');
    expect(centsToODataNumber(123456n)).toBe(1234.56);
  });

  it('refuses sub-cent precision (MONEY_SCALE) and invalid numbers fail-closed', () => {
    expect(() => parseDecimalToCents('12.345')).toThrow(MoneyError);
    try {
      parseDecimalToCents('12.345');
    } catch (err) {
      expect((err as MoneyError).code).toBe('MONEY_SCALE');
    }
    expect(() => parseDecimalToCents('NaN')).toThrow(MoneyError);
    expect(() => parseDecimalToCents(Number.POSITIVE_INFINITY)).toThrow(MoneyError);
    expect(() => parseDecimalToCents('')).toThrow(MoneyError);
  });

  it('uses JSON.parse reviver context.source to parse OData decimals lexically and normalizes <1e-6 float residue with warnings', () => {
    const raw =
      '{"value":[{"ID":1,"TOTPRICE":1234.5600000000002,"VAT":222.21999999999997,"DEBIT":100.50,"NOTE":"ok"}]}';
    const { data, warnings } = parseODataJsonWithDecimals<{
      value: Array<{ ID: number; TOTPRICE: bigint; VAT: bigint; DEBIT: bigint; NOTE: string }>;
    }>(raw, new Set(['TOTPRICE', 'VAT', 'DEBIT']));

    expect(data.value[0].TOTPRICE).toBe(123456n);
    expect(data.value[0].VAT).toBe(22222n);
    expect(data.value[0].DEBIT).toBe(10050n);
    expect(data.value[0].ID).toBe(1);
    expect(warnings).toHaveLength(2);
  });

  it('refuses genuine sub-cent values inside OData JSON payloads', () => {
    const raw = '{"TOTPRICE":10.125}';
    expect(() => parseODataJsonWithDecimals(raw, new Set(['TOTPRICE']))).toThrow(MoneyError);
  });

  it('parses Priority SDK formatted amounts fail-closed across negative notations', () => {
    expect(parseSdkAmount('1,234.56')).toBe(123456n);
    expect(parseSdkAmount('-1,234.56')).toBe(-123456n);
    expect(parseSdkAmount('1,234.56-')).toBe(-123456n);
    expect(parseSdkAmount('(1,234.56)')).toBe(-123456n);
    expect(parseSdkAmount('0.00')).toBe(0n);
    expect(() => parseSdkAmount('')).toThrow(MoneyError);
    expect(() => parseSdkAmount(null)).toThrow(MoneyError);
    expect(() => parseSdkAmount(undefined)).toThrow(MoneyError);
    expect(() => parseSdkAmount('abc')).toThrow(MoneyError);
    expect(() => parseSdkAmount('-(10.00)')).toThrow(MoneyError);
  });

  it('applies verified SDK sign inversion for BANKRECONSP and fails closed on unknown forms', () => {
    expect(toCanonicalCents('BANKRECONSP', 'sdk', 50000n)).toBe(-50000n);
    expect(fromCanonicalCentsForSdk('BANKRECONSP', -50000n)).toBe(50000n);
    expect(toCanonicalCents('BANKRECONSP', 'odata', -50000n)).toBe(-50000n);
    expect(toCanonicalCents('ACCRECON', 'sdk', 50000n)).toBe(50000n);
    expect(() => toCanonicalCents('UNKNOWN_FORM', 'sdk', 100n)).toThrow(MoneyError);
  });
});

describe('Field length limits and deterministic 16-char FNCREF / 48-char BOOKNUM encoders', () => {
  it('enforces Priority limits using NFC Unicode code points and never truncates ID fields', () => {
    const hebrew24 = 'תשלום ספק חודש ינואר 26!';
    expect(unicodeCodePoints(hebrew24).length).toBe(24);
    expect(enforceFieldLimit('FNCTRANS', 'DETAILS', hebrew24).truncated).toBe(false);

    const hebrew30 = 'תשלום ספק עבור שירותי תמיכה 2026';
    expect(() => enforceFieldLimit('FNCTRANS', 'DETAILS', hebrew30)).toThrow(FieldLimitError);
    const truncated = enforceFieldLimit('FNCTRANS', 'DETAILS', hebrew30, {
      policy: 'truncate-head',
    });
    expect(truncated.truncated).toBe(true);
    expect(truncated.length).toBe(24);

    // ID fields ALWAYS refuse overflow even when truncate-head is passed!
    expect(() =>
      enforceFieldLimit('FNCTRANS', 'FNCREF', 'BL:CASH01:2601:0007', { policy: 'truncate-head' }),
    ).toThrow(FieldLimitError);

    // Metadata override supersedes fallback limit
    expect(() =>
      enforceFieldLimit('BANKLINESA', 'DETAILS', 'x'.repeat(35), { metadataMaxLength: 30 }),
    ).toThrow(FieldLimitError);
  });

  it('encodes deterministic 16-char FNCREF and readable <=48-char BOOKNUM with dual-format legacy lookup', () => {
    const ref1 = encodeFncRef('BL', [SYNTHETIC_WORLD.cashbooks.bankA, '2601', 7]);
    const ref2 = encodeFncRef('BL', [SYNTHETIC_WORLD.cashbooks.bankA, '2601', 7]);
    const refDiff = encodeFncRef('BL', [SYNTHETIC_WORLD.cashbooks.bankA, '2601', 8]);
    expect(ref1).toBe(ref2);
    expect(ref1).not.toBe(refDiff);
    expect(ref1).toHaveLength(16);
    expect(ref1.startsWith('BL')).toBe(true);

    const booknum = encodeBooknum('BL', [SYNTHETIC_WORLD.cashbooks.bankA, '2601', 7]);
    expect(booknum).toBe('mcp1:BL:CASH01:2601:7');
    expect(booknum.length).toBeLessThanOrEqual(48);

    const longBooknum = encodeBooknum('XF', [
      'CASH01',
      '2026-04-15',
      'VERY_LONG_SEGMENT_ALPHA_BETA_GAMMA_DELTA_EPSILON',
    ]);
    expect(longBooknum.startsWith('mcp1:XF:')).toBe(true);
    expect(longBooknum.length).toBeLessThanOrEqual(48);

    // Explicit short keys <=16 pass; >16 refuse
    expect(validateExplicitFncRef('PAY:202604')).toBe('PAY:202604');
    expect(() => validateExplicitFncRef('BL:CASH01:2601:0007')).toThrow(FieldLimitError);

    // Dual-format lookup includes legacy BL:<shortCash>:<yymmdd>:<kline> when opted in
    const dual = bankLineReferenceCandidates({
      cashName: SYNTHETIC_WORLD.cashbooks.bankA,
      bankPage: '2601',
      kline: 7,
      valueDate: '2026-04-15',
      legacyShortCash: 'C01',
      includeLegacy: true,
    });
    expect(dual.fncRef).toHaveLength(16);
    expect(dual.lookupRefs).toContain(dual.fncRef);
    expect(dual.lookupRefs).toContain('BL:C01:260415:7');
  });
});
