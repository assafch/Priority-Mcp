import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Config } from '../../config.js';

/**
 * Zero-PII accounting workflow SOP resources (`priority://accounting/<flow>`).
 *
 * Registered ONLY when `PRIORITY_ACCOUNTING_MODE !== 'off'` so baseline `off` mode stays
 * byte-identical. Keeps concise tool descriptions while giving automated bookkeeping agents
 * exact step-by-step operating procedures on demand (Master Plan §2.1).
 */

interface AccountingResourceDoc {
  name: string;
  uri: string;
  description: string;
  body: string;
}

const ACCOUNTING_SOP_RESOURCES: readonly AccountingResourceDoc[] = [
  {
    name: 'acct-sop-bank-cycle',
    uri: 'priority://accounting/bank-cycle',
    description: 'End-to-end daily bank and credit-card statement & reconciliation workflow',
    body: `# Daily Bank & Credit-Card Bookkeeping Cycle (SOP)

1. Verify environment health: \`acct_readiness\` + \`acct_period_status(dates=[...])\`.
2. Inspect one cashbook: \`acct_bank_snapshot(cashName="CASH01")\`. Check page chain continuity and unreconciled lines (\`ERECONNUM=0\`).
3. Sync new statement page/lines: \`acct_bank_statement_sync\` (\`dryRun=true\` -> \`dryRun=false\`).
   - Bank pages enforce exact \`OPENBAL + SUM(CREDIT) - SUM(DEBIT) == CLOSEBAL\` and chain continuity.
   - Credit-card cycles enforce \`OPENBAL=0\` and optional N:M \`settlementGate\`.
   - Never modify existing or reconciled (\`ERECONNUM>0\`) lines; late lines in closed months refuse with \`LATE_LINE_CLOSED_MONTH\`.
4. Draft journal entries for unclassified unreconciled lines: \`acct_je_draft\` (\`local\` | \`vatSplit\` | \`fx\` | \`transfer\`).
   - Inter-bank transfers use \`mode="transfer"\` with BOTH bank legs (ONE journal, ZERO P&L lines); if one leg is missing, wait (\`wait-for-counterpart\`).
   - For FX drafts with a 0.01–0.05 local rounding gap (and NO explicit local DEBIT1/CREDIT1), run \`acct_je_round\`.
5. Post drafts permanently (Tier 3): \`acct_je_post\` (\`dryRun=true\` -> owner approval -> \`dryRun=false\`).
6. Reconcile workspace: \`acct_bank_recon(action="prepare")\` -> \`acct_recon_workspace(kind="bank")\` -> \`acct_bank_recon(action="auto"|"stage")\` -> \`acct_bank_recon_approve\` (Tier 3, verifies \`BANKLINESA.ERECONNUM > 0\`).
7. Re-run \`acct_bank_snapshot\` to verify zero remaining unreconciled lines.`,
  },
  {
    name: 'acct-sop-vat-close',
    uri: 'priority://accounting/vat-close',
    description:
      'Monthly/bi-monthly VAT reconciliation, closing checklist, and PCN874 export workflow',
    body: `# Monthly VAT Close & PCN874 Export (SOP)

1. Run \`acct_period_status(checklist=true, fromDate="YYYY-MM-01", toDate="YYYY-MM-DD")\` to verify zero open T* drafts, zero unreconciled bank lines, balanced trial balance, and complete VAT workpaper.
2. Run \`acct_vat_workpaper(fromDate, toDate)\` and \`acct_trial_balance(fromDate, toDate)\`.
   - If \`completeness.complete === false\`, STOP — never file on partial data.
3. Export official PCN874 file (Tier 3): \`acct_vat_export(fromDate, toDate)\` (\`dryRun=true\` -> owner approval -> \`dryRun=false\`).
   - Exported files are saved privately under \`PRIORITY_ACCOUNTING_EXPORT_DIR\` (outside Git).
   - Automatic exact-cent cross-check against \`acct_vat_workpaper\`: any 0.01 gap returns \`status="incomplete"\`.
   - Never submits automatically to the Tax Authority; human owner reviews and files.`,
  },
  {
    name: 'acct-sop-ap-workflow',
    uri: 'priority://accounting/ap-workflow',
    description:
      'Accounts Payable supplier invoice, partial/full payment, and sub-ledger reconciliation workflow',
    body: `# Accounts Payable (AP) Workflow (SOP)

1. Create missing supplier or GL account idempotently: \`acct_master_data_create\`.
2. Draft supplier expense invoice/credit memo: \`acct_ap_invoice_draft\` (checks \`(SUPNAME, BOOKNUM)\`, 9-digit \`SDINUMIT\` when required, exact-cent VAT split \`full|partial|none\`).
3. Finalize invoice draft via existing \`priority_close_invoice\` (\`CLOSEANINVOICE\`).
4. Draft supplier payment/transfer: \`acct_ap_payment_draft\` (checks \`IVBALANCE >= paySum\`, marks \`HFNCITEMS2.PAYFLAG='Y'\` then edits \`HFNCITEMS.DEBIT\` for partial payments, supports advances without writing \`ACCNAME\`).
5. Finalize payment (Tier 3): \`acct_ap_payment_close\` (\`CLOSEQIV\`; refuses if any partial line is still at full balance).
6. Reconcile supplier card: \`acct_account_recon(action="prepare", category="supplier")\` -> \`acct_recon_workspace(kind="account")\` -> \`acct_account_recon(action="stage")\` -> \`acct_account_recon_approve\` (verifies \`ARFNCITEMS4_SUBFORM\` + absence from \`ARFNCITEMS3_SUBFORM\`).`,
  },
  {
    name: 'acct-sop-ar-workflow',
    uri: 'priority://accounting/ar-workflow',
    description:
      'Accounts Receivable customer receipt, printing, clearing deposits, and reconciliation workflow',
    body: `# Accounts Receivable (AR) Workflow (SOP)

1. Inspect open customer balances and cheques via existing \`priority_ar_open_items\` and \`priority_customer_receipts_cheques\`.
2. Draft customer receipt: \`acct_ar_receipt_draft\` (live cheque-tuple and transfer duplicate guard; verifies \`DIFF == 0\` and exact \`TOTPRICE\`).
3. Finalize receipt (Tier 3): \`acct_ar_receipt_close\` (\`CLOSETIV\`, locates by \`CUSTNAME + STATDES='טיוטא'\`).
4. Print official receipt PDF via existing \`priority_print_document\` (\`TINVOICES -> WWWSHOWTIV\`).
5. Non-cheque clearing transfers use \`acct_je_draft(mode="deposit")\`. Physical cheque deposits remain blocked (\`DEPOSIT_PROGRAM_UNKNOWN\`) until native deposit procedure is piloted.
6. Reconcile customer card via \`acct_account_recon\` + \`acct_account_recon_approve\`.`,
  },
  {
    name: 'acct-sop-reversals-and-recovery',
    uri: 'priority://accounting/reversals-and-recovery',
    description:
      'Storno reversals, draft discard, payroll/opening JEs, and quarantine recovery workflow',
    body: `# Reversals, Special Journals & Quarantine Recovery (SOP)

1. Unposted temporary draft (\`^T\\d+$\`): delete cleanly via \`acct_je_discard\`.
2. Posted final journal (\`FINAL='Y'\`): reverse via Tier 3 \`acct_je_reverse\` (native Priority storno preserving \`STORNOFLAG='Y'\` / \`STOFNCNUM\`; explicit \`vatDate\` required for VAT entries; refuses \`bankLineLocked=true\` when linked bank line has \`ERECONNUM > 0\`). Explicit fallback: \`acct_je_draft(mode="swapReversal")\`.
3. Payroll (\`mode="payroll"\` -> \`PAY:YYYYMM\`), recurring (\`mode="recurring"\`), and opening balances (\`mode="opening"\` -> \`OPEN:YYYY\`, never copying bank statement lines).
4. Unknown/unverified outcomes enter a mandatory 180s cooldown + persistent quarantine. NEVER blindly re-dispatch! Inspect \`acct_readiness(sections=["attempts"])\` and re-read Priority live (\`acct_je_find\` / \`acct_bank_snapshot\`) before taking human recovery action.`,
  },
];

export function registerAccountingResources(server: McpServer, config: Config): void {
  if (!config.accounting || config.accounting.mode === 'off') return;

  for (const doc of ACCOUNTING_SOP_RESOURCES) {
    server.resource(
      doc.name,
      doc.uri,
      { description: doc.description, mimeType: 'text/markdown' },
      async () => ({
        contents: [{ uri: doc.uri, mimeType: 'text/markdown', text: doc.body }],
      }),
    );
  }
}
