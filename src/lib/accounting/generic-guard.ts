import type { Config } from '../../config.js';

/**
 * Generic-write accounting guard.
 *
 * Non-regression guarantee:
 *  - When `PRIORITY_ACCOUNTING_MODE` is `'off'` or `'read'`, this guard is a total NO-OP (`null`),
 *    keeping `priority_create_record`, `priority_update_record`, `priority_add_line`,
 *    `priority_update_line`, and `priority_delete_line` byte-for-byte identical to baseline.
 *  - Only when `PRIORITY_ACCOUNTING_MODE === 'write'` does it block raw generic writes to
 *    accounting-managed forms (unless explicitly listed in `PRIORITY_ACCOUNTING_GENERIC_EXEMPT`),
 *    directing callers to the dedicated `acct_*` tool that enforces balance, duplicate, period,
 *    and lock invariants.
 */

export const PROTECTED_ACCOUNTING_FORMS: Readonly<Record<string, string>> = {
  FNCTRANS: 'acct_je_draft / acct_je_post / acct_je_discard / acct_je_reverse',
  FNCITEMS: 'acct_je_draft / acct_je_round',
  FNCITEMS_SUBFORM: 'acct_je_draft / acct_je_round',
  BANKPAGES: 'acct_bank_statement_sync',
  BANKLINES_SUBFORM: 'acct_bank_statement_sync',
  BANKLINESA: 'acct_bank_statement_sync',
  TINVOICES: 'acct_ar_receipt_draft / acct_ar_receipt_close',
  TPAYMENT_SUBFORM: 'acct_ar_receipt_draft',
  TFNCITEMS_SUBFORM: 'acct_ar_receipt_draft',
  QINVOICES: 'acct_ap_payment_draft / acct_ap_payment_close',
  HFNCITEMS: 'acct_ap_payment_draft',
  HFNCITEMS2: 'acct_ap_payment_draft',
  BANKRECONSP: 'acct_bank_recon / acct_bank_recon_approve',
  ACCRECON: 'acct_account_recon / acct_account_recon_approve',
};

export function blockGenericAccountingWrite(
  config: Config,
  method: string,
  form: string,
  subform?: string,
) {
  if (config.accounting?.mode !== 'write') return null;

  const exempt = new Set((config.accounting.genericExemptForms ?? []).map((f) => f.toUpperCase()));
  const candidates = [form.toUpperCase(), ...(subform ? [subform.toUpperCase()] : [])];

  for (const target of candidates) {
    if (exempt.has(target)) continue;
    const replacement = PROTECTED_ACCOUNTING_FORMS[target];
    if (!replacement) continue;

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            status: 'blocked',
            acknowledged: false,
            verified: false,
            verification: {
              reason:
                'Direct generic write to an accounting-managed form is blocked while PRIORITY_ACCOUNTING_MODE=write.',
            },
            form: target,
            recommendedTool: replacement,
            error: `Blocked: ${method} ${target} is managed by the accounting safety layer while PRIORITY_ACCOUNTING_MODE=write. Use ${replacement} instead (or temporarily exempt via PRIORITY_ACCOUNTING_GENERIC_EXEMPT).`,
          }),
        },
      ],
      isError: true as const,
    };
  }

  return null;
}
