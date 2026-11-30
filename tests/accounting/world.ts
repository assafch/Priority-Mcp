/**
 * Layer-2 Zero-PII fixture grammar enforcement for all accounting tests (`tests/accounting/*`).
 *
 * Every synthetic entity code used in accounting tests is validated against a strict placeholder
 * grammar so real tenant codes, supplier/customer IDs, bank accounts, or real document numbers
 * can never be pasted into tests.
 */

const PATTERNS = {
  cashbook: /^(?:CASH|CARD)\d{2}$/,
  account: /^\d{4}$/,
  supplier: /^SUP\d{2}$/,
  customer: /^CUST\d{2}$/,
  draft: /^T1\d{4}$/,
  finalDoc: /^(?:GI|OV|IN|RC|QP)26\d{4}$/,
  company: /^(?:demo|democo|testco)$/,
} as const;

function assertGrammar(kind: keyof typeof PATTERNS, value: string): string {
  if (!PATTERNS[kind].test(value)) {
    throw new Error(
      `Fixture grammar violation for ${kind}: "${value}" does not match ${PATTERNS[kind].source}. Use strict synthetic placeholders only.`,
    );
  }
  return value;
}

export const SYNTHETIC_WORLD = {
  serviceRoot: 'https://erp.example.com/odata/Priority/tabula.ini/democo',
  wcfUrl: 'https://erp.example.com/wcf/service.svc',
  company: assertGrammar('company', 'democo'),
  cashbooks: {
    bankA: assertGrammar('cashbook', 'CASH01'),
    bankB: assertGrammar('cashbook', 'CASH02'),
    cardA: assertGrammar('cashbook', 'CARD01'),
  },
  accounts: {
    bankA: assertGrammar('account', '1010'),
    bankB: assertGrammar('account', '1020'),
    clearing: assertGrammar('account', '1150'),
    vatInputs: assertGrammar('account', '2210'),
    vatSales: assertGrammar('account', '2220'),
    fxRounding: assertGrammar('account', '7990'),
    expense: assertGrammar('account', '6400'),
  },
  suppliers: {
    local: assertGrammar('supplier', 'SUP01'),
    foreign: assertGrammar('supplier', 'SUP02'),
  },
  customers: {
    primary: assertGrammar('customer', 'CUST01'),
  },
  drafts: {
    je1: assertGrammar('draft', 'T10001'),
    je2: assertGrammar('draft', 'T10002'),
    inv1: assertGrammar('draft', 'T10101'),
  },
  finals: {
    pinv1: assertGrammar('finalDoc', 'GI260001'),
    rcpt1: assertGrammar('finalDoc', 'RC260001'),
  },
} as const;

export function makeSyntheticCashbook(code: string): string {
  return assertGrammar('cashbook', code);
}

export function makeSyntheticAccount(code: string): string {
  return assertGrammar('account', code);
}

export function makeSyntheticDraft(code: string): string {
  return assertGrammar('draft', code);
}
