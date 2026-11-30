// Explicit catalog: a registered handler is not proof of tenant support.
export interface ToolDefinition {
  name: string;
  domain: string;
  mode: 'read' | 'write' | 'guide';
  implementation: 'implemented' | 'unavailable';
  requiredForms: string[];
}
const rows: Array<
  [string, string, ToolDefinition['mode'], ToolDefinition['implementation'], string[]]
> = [
  ['priority_create_activity', 'activities', 'write', 'unavailable', []],
  ['priority_get_customer_activities', 'activities', 'read', 'unavailable', []],
  ['priority_get_open_tasks', 'activities', 'read', 'unavailable', []],
  ['priority_list_activities', 'activities', 'read', 'unavailable', []],
  ['priority_schedule_followup', 'activities', 'write', 'unavailable', []],
  ['priority_create_customer', 'customers', 'write', 'implemented', ['CUSTOMERS']],
  ['priority_get_customer', 'customers', 'read', 'implemented', ['CUSTOMERS']],
  ['priority_get_customer_aging', 'customers', 'read', 'unavailable', ['CUST_AGED_BALANCES']],
  ['priority_get_customer_balance', 'customers', 'read', 'implemented', ['OBLIGO']],
  ['priority_get_customer_contacts', 'customers', 'read', 'implemented', ['CUSTOMERS']],
  ['priority_get_customer_documents', 'customers', 'read', 'implemented', ['ORDERS', 'AINVOICES']],
  ['priority_get_customer_price_list', 'customers', 'read', 'implemented', ['CUSTOMERS']],
  ['priority_list_customers', 'customers', 'read', 'implemented', ['CUSTOMERS']],
  ['priority_search_customers', 'customers', 'read', 'implemented', ['CUSTOMERS']],
  ['priority_update_customer', 'customers', 'write', 'implemented', ['CUSTOMERS']],
  ['priority_ar_open_items', 'debts', 'read', 'implemented', ['OBLIGO']],
  ['priority_customer_receipts_cheques', 'debts', 'read', 'implemented', ['TINVOICES']],
  ['priority_get_aging_report', 'debts', 'read', 'unavailable', ['AGED_BALANCES']],
  ['priority_get_open_debts', 'debts', 'read', 'implemented', ['OBLIGO']],
  ['priority_get_overdue_invoices', 'debts', 'read', 'unavailable', ['OPENDEBT']],
  ['priority_get_payment_history', 'debts', 'read', 'unavailable', ['PAYMENTHIST']],
  ['priority_get_top_debtors', 'debts', 'read', 'implemented', ['OBLIGO']],
  ['priority_mark_invoice_disputed', 'debts', 'write', 'unavailable', []],
  ['priority_record_payment_promise', 'debts', 'write', 'unavailable', []],
  ['priority_get_attachment_url', 'documents', 'read', 'implemented', []],
  ['priority_list_attachments', 'documents', 'read', 'implemented', []],
  ['priority_upload_attachment', 'documents', 'write', 'implemented', []],
  ['priority_get_ap_aging_summary', 'finance', 'read', 'unavailable', ['SUP_AGED_BALANCES']],
  ['priority_get_ar_aging_summary', 'finance', 'read', 'unavailable', ['AGED_BALANCES']],
  ['priority_get_bank_balances', 'finance', 'read', 'implemented', ['ACCOUNTS']],
  ['priority_get_cash_position', 'finance', 'read', 'implemented', ['ACCOUNTS']],
  [
    'priority_get_cashflow_projection',
    'finance',
    'read',
    'unavailable',
    ['OPENDEBT', 'SUP_OPENDEBT'],
  ],
  ['priority_get_revenue_by_period', 'finance', 'read', 'implemented', ['AINVOICES']],
  ['priority_get_top_customers', 'finance', 'read', 'implemented', ['AINVOICES']],
  ['priority_get_top_products', 'finance', 'read', 'unavailable', ['SALESINVOICEITEMS']],
  ['priority_add_line', 'generic', 'write', 'implemented', []],
  ['priority_create_record', 'generic', 'write', 'implemented', []],
  ['priority_describe_form', 'generic', 'read', 'implemented', []],
  ['priority_get_entity_metadata', 'generic', 'read', 'implemented', []],
  ['priority_get_record', 'generic', 'read', 'implemented', []],
  ['priority_list_forms', 'generic', 'read', 'implemented', []],
  ['priority_query', 'generic', 'read', 'implemented', []],
  ['priority_update_record', 'generic', 'write', 'implemented', []],
  ['impfile_close', 'impfiles', 'guide', 'implemented', ['IMPFILES']],
  [
    'impfile_cost_report',
    'impfiles',
    'read',
    'implemented',
    ['IMPFILES', 'DOCUMENTS_J', 'LOGPART', 'COSTINGLOG'],
  ],
  [
    'impfile_costing_readiness',
    'impfiles',
    'read',
    'implemented',
    ['IMPFILES', 'DOCUMENTS_J', 'COSTINGLOG'],
  ],
  ['impfile_expected_costs', 'impfiles', 'write', 'implemented', ['IMPFILES']],
  ['impfile_get', 'impfiles', 'read', 'implemented', ['IMPFILES']],
  ['impfile_landed_cost', 'impfiles', 'read', 'implemented', ['IMPFILES']],
  [
    'impfile_link_invoice',
    'impfiles',
    'write',
    'implemented',
    ['IMPFILES', 'PINVOICES', 'IMPFILEIV', 'PIVDETAILS'],
  ],
  ['impfile_manual_alloc', 'impfiles', 'write', 'implemented', ['IMPFILES']],
  ['impfile_open', 'impfiles', 'write', 'implemented', ['IMPFILES']],
  ['impfile_preflight', 'impfiles', 'read', 'implemented', ['IMPFILES']],
  ['impfile_reopen', 'impfiles', 'guide', 'implemented', ['IMPFILES']],
  ['impfile_run_calc_guide', 'impfiles', 'guide', 'implemented', ['IMPFILES']],
  ['impfile_search', 'impfiles', 'read', 'implemented', ['IMPFILES']],
  ['impfile_update', 'impfiles', 'write', 'implemented', ['IMPFILES']],
  ['pinvoice_create', 'impfiles', 'write', 'implemented', ['PINVOICES', 'IMPFILES']],
  ['pinvoice_set_declaration', 'impfiles', 'write', 'implemented', ['IMPFILES', 'PINVOICES']],
  ['po_close_lines', 'impfiles', 'write', 'implemented', ['PORDERS', 'IMPFILES']],
  ['po_match', 'impfiles', 'read', 'implemented', ['PORDERS']],
  ['bonded_fill_detail_guide', 'impfiles-bonded', 'guide', 'implemented', ['IMPFILES']],
  ['bonded_line_costs_guide', 'impfiles-bonded', 'guide', 'implemented', ['IMPFILES']],
  ['bonded_receipt', 'impfiles', 'write', 'implemented', ['IMPFILES', 'PINVOICES', 'DOCUMENTS_P']],
  ['bonded_receipt_finalize', 'impfiles', 'write', 'implemented', ['IMPFILES', 'DOCUMENTS_P']],
  ['bonded_receipt_guide', 'impfiles-bonded', 'guide', 'implemented', ['IMPFILES']],
  ['bonded_release_draft', 'impfiles', 'write', 'implemented', ['IMPFILES', 'DOCUMENTS_J']],
  ['bonded_release_finalize', 'impfiles', 'write', 'implemented', ['IMPFILES', 'DOCUMENTS_J']],
  ['bonded_release_guide', 'impfiles-bonded', 'guide', 'implemented', ['IMPFILES']],
  ['bonded_status', 'impfiles-bonded', 'read', 'implemented', ['WAREHOUSES']],
  ['priority_create_credit_memo', 'invoices', 'write', 'implemented', ['AINVOICES']],
  // Web SDK procedure, not an OData write: its own domain keeps the per-form evidence probes of 'invoices' unchanged.
  [
    'priority_close_invoice',
    'procedures',
    'write',
    'implemented',
    ['EINVOICES', 'AINVOICES', 'PINVOICES'],
  ],
  // Import-file programs run the same way (direct activation through the Web SDK).
  ['bonded_fill_detail', 'procedures', 'write', 'implemented', ['IMPFILES']],
  ['bonded_line_costs', 'procedures', 'write', 'implemented', ['IMPFILES', 'DOCUMENTS_J']],
  ['impfile_run_calc', 'procedures', 'write', 'implemented', ['IMPFILES']],
  ['impfile_close_run', 'procedures', 'write', 'implemented', ['IMPFILES']],
  // Company-wide costing program; DOCUMENTS_J is what its readiness check reads.
  ['costing_run', 'procedures', 'write', 'implemented', ['IMPFILES', 'DOCUMENTS_J']],
  // Same Web SDK as close, but display-mode only. ORDERS and AINVOICES are the probed forms;
  // EINVOICES and the other print forms are accepted without making the tool look unavailable
  // when one of them is not exposed.
  ['priority_print_document', 'procedures', 'read', 'implemented', ['ORDERS', 'AINVOICES']],
  // Web SDK form read of ACCOUNTS_RECEIVABLE (not OData-enabled here); CUSTOMERS is the probed form.
  ['priority_customer_ledger', 'procedures', 'read', 'implemented', ['CUSTOMERS']],
  ['priority_create_invoice', 'invoices', 'write', 'implemented', ['AINVOICES']],
  ['priority_get_invoice', 'invoices', 'read', 'implemented', ['AINVOICES']],
  ['priority_get_unpaid_invoices_for_customer', 'invoices', 'read', 'implemented', ['AINVOICES']],
  ['priority_list_invoices', 'invoices', 'read', 'implemented', ['AINVOICES']],
  ['priority_void_invoice', 'invoices', 'write', 'unavailable', []],
  ['priority_execute_odata_query', 'meta', 'read', 'implemented', []],
  ['priority_get_current_user', 'meta', 'read', 'implemented', []],
  ['priority_get_entity_schema', 'meta', 'read', 'implemented', []],
  ['priority_list_companies', 'meta', 'read', 'implemented', ['COMPANIES']],
  ['priority_list_entities', 'meta', 'read', 'implemented', []],
  ['priority_cancel_order', 'orders', 'write', 'implemented', ['ORDERS']],
  ['priority_confirm_order', 'orders', 'write', 'unavailable', []],
  ['priority_create_order', 'orders', 'write', 'implemented', ['ORDERS']],
  ['priority_get_backorder_report', 'orders', 'read', 'implemented', ['ORDERSBKMN']],
  ['priority_get_order', 'orders', 'read', 'implemented', ['ORDERS']],
  [
    'priority_get_order_shipment_status',
    'orders',
    'read',
    'implemented',
    ['ORDERS', 'DOCUMENTS_D'],
  ],
  ['priority_get_pending_orders', 'orders', 'read', 'implemented', ['ORDERS']],
  ['priority_list_orders', 'orders', 'read', 'implemented', ['ORDERS']],
  ['priority_update_order', 'orders', 'write', 'implemented', ['ORDERS']],
  ['priority_adjust_stock', 'products', 'write', 'unavailable', []],
  ['priority_get_low_stock_alerts', 'products', 'read', 'unavailable', []],
  ['priority_get_out_of_stock', 'products', 'read', 'unavailable', []],
  ['priority_get_product', 'products', 'read', 'implemented', ['LOGPART']],
  ['priority_get_product_price', 'products', 'read', 'implemented', ['LOGPART']],
  ['priority_get_product_sales_history', 'products', 'read', 'unavailable', []],
  ['priority_get_stock_levels', 'products', 'read', 'implemented', ['LOGPART']],
  ['priority_list_products', 'products', 'read', 'implemented', ['LOGPART']],
  ['priority_search_products', 'products', 'read', 'implemented', ['LOGPART']],
  ['priority_transfer_stock', 'products', 'write', 'unavailable', []],
  ['priority_update_product_price', 'products', 'write', 'unavailable', []],
  ['priority_create_purchase_order', 'purchase-orders', 'write', 'implemented', ['PORDERS']],
  ['priority_get_incoming_shipments', 'purchase-orders', 'read', 'implemented', ['PORDERS']],
  ['priority_get_purchase_order', 'purchase-orders', 'read', 'implemented', ['PORDERS']],
  ['priority_list_purchase_orders', 'purchase-orders', 'read', 'implemented', ['PORDERS']],
  [
    'priority_product_sales_by_period',
    'sales-report',
    'read',
    'implemented',
    ['AINVOICES', 'DOCUMENTS_D'],
  ],
  ['priority_get_supplier', 'suppliers', 'read', 'implemented', ['SUPPLIERS']],
  ['priority_get_supplier_balance', 'suppliers', 'read', 'unavailable', []],
  ['priority_list_suppliers', 'suppliers', 'read', 'implemented', ['SUPPLIERS']],
  ['priority_search_suppliers', 'suppliers', 'read', 'implemented', ['SUPPLIERS']],
  ['priority_list_warehouses', 'warehouses', 'read', 'implemented', ['WAREHOUSES']],
  ['priority_update_line', 'generic', 'write', 'implemented', []],
  ['priority_delete_line', 'generic', 'write', 'implemented', []],
  ['priority_get_capabilities', 'meta', 'read', 'implemented', []],
  ['priority_healthcheck', 'meta', 'read', 'implemented', []],
  ['priority_prepare_query', 'generic', 'read', 'implemented', []],
  ['priority_resolve_entity', 'generic', 'read', 'implemented', []],
  [
    'priority_customer_snapshot',
    'workflows',
    'read',
    'implemented',
    ['CUSTOMERS', 'ORDERS', 'AINVOICES', 'OBLIGO'],
  ],
  ['priority_order_diagnosis', 'workflows', 'read', 'implemented', ['ORDERS']],
  ['priority_import_diagnosis', 'workflows', 'read', 'implemented', ['IMPFILES']],
];
export const TOOL_DEFINITIONS: ToolDefinition[] = rows.map(
  ([name, domain, mode, implementation, requiredForms]) => ({
    name,
    domain,
    mode,
    implementation,
    requiredForms,
  }),
);

/**
 * Opt-in accounting connectivity tool definitions (kept separate from `TOOL_DEFINITIONS` so
 * legacy capability lists and profiles stay byte-identical when `PRIORITY_ACCOUNTING_MODE=off`).
 */
const accountingRows: Array<
  [string, string, ToolDefinition['mode'], ToolDefinition['implementation'], string[]]
> = [
  ['acct_readiness', 'accounting', 'read', 'implemented', []],
  ['acct_period_status', 'accounting', 'read', 'implemented', ['ACCDATES']],
  ['acct_reference_data', 'accounting', 'read', 'implemented', ['ACCOUNTS', 'CASH_BANKS']],
  [
    'acct_bank_snapshot',
    'accounting',
    'read',
    'implemented',
    ['CASH_BANKS', 'BANKPAGES', 'BANKLINESA', 'ACCOUNTS'],
  ],
  ['acct_ledger', 'accounting', 'read', 'implemented', ['ACCOUNTS']],
  ['acct_je_find', 'accounting', 'read', 'implemented', ['FNCTRANS']],
  ['acct_recon_workspace', 'accounting', 'read', 'implemented', ['BANKRECONSP']],
  ['acct_trial_balance', 'accounting', 'read', 'implemented', ['ACCOUNTS']],
  [
    'acct_vat_workpaper',
    'accounting',
    'read',
    'implemented',
    ['AINVOICES', 'EINVOICES', 'CINVOICES', 'PINVOICES', 'FNCTRANS'],
  ],
  // Phase 2 — Tier 2 reversible draft writes & bank statement sync (write mode only)
  [
    'acct_bank_statement_sync',
    'accounting',
    'write',
    'implemented',
    ['CASH_BANKS', 'BANKPAGES', 'BANKLINESA', 'ACCDATES'],
  ],
  ['acct_je_draft', 'accounting', 'write', 'implemented', ['FNCTRANS', 'ACCOUNTS', 'ACCDATES']],
  ['acct_je_discard', 'accounting', 'write', 'implemented', ['FNCTRANS']],
  [
    'acct_ap_invoice_draft',
    'accounting',
    'write',
    'implemented',
    ['PINVOICES', 'SUPPLIERS', 'ACCOUNTS', 'ACCDATES'],
  ],
  [
    'acct_ar_receipt_draft',
    'accounting',
    'write',
    'implemented',
    ['TINVOICES', 'CUSTOMERS', 'CASH_BANKS', 'ACCDATES'],
  ],
  ['acct_master_data_create', 'accounting', 'write', 'implemented', ['SUPPLIERS', 'ACCOUNTS']],
  // Phase 3 — First irreversible closers (Tier 3), AP payments, and FX rounding (write mode only)
  ['acct_je_round', 'accounting', 'write', 'implemented', ['FNCTRANS']],
  ['acct_je_post', 'accounting', 'write', 'implemented', ['FNCTRANS', 'ACCDATES']],
  ['acct_ar_receipt_close', 'accounting', 'write', 'implemented', ['TINVOICES', 'ACCDATES']],
  [
    'acct_ap_payment_draft',
    'accounting',
    'write',
    'implemented',
    ['QINVOICES', 'SUPPLIERS', 'ACCOUNTS', 'ACCDATES'],
  ],
  ['acct_ap_payment_close', 'accounting', 'write', 'implemented', ['QINVOICES', 'ACCDATES']],
  // Phase 4 — Bank & account reconciliations and native journal storno (write mode only)
  ['acct_bank_recon', 'accounting', 'write', 'implemented', ['BANKRECONSP', 'BANKLINESA']],
  [
    'acct_bank_recon_approve',
    'accounting',
    'write',
    'implemented',
    ['BANKRECONSP', 'BANKLINESA', 'FNCTRANS'],
  ],
  ['acct_account_recon', 'accounting', 'write', 'implemented', ['ACCRECON', 'ACCOUNTS']],
  ['acct_account_recon_approve', 'accounting', 'write', 'implemented', ['ACCRECON', 'ACCOUNTS']],
  ['acct_je_reverse', 'accounting', 'write', 'implemented', ['FNCTRANS', 'BANKLINESA', 'ACCDATES']],
  // Phase 5 — Official PCN874 VAT export (Tier 3, write mode only; completes all 26 core acct_* tools)
  [
    'acct_vat_export',
    'accounting',
    'write',
    'implemented',
    ['AINVOICES', 'EINVOICES', 'CINVOICES', 'PINVOICES', 'FNCTRANS'],
  ],
];

export const ACCOUNTING_TOOL_DEFINITIONS: ToolDefinition[] = accountingRows.map(
  ([name, domain, mode, implementation, requiredForms]) => ({
    name,
    domain,
    mode,
    implementation,
    requiredForms,
  }),
);

export const definitionFor = (name: string): ToolDefinition => {
  const definition =
    TOOL_DEFINITIONS.find((tool) => tool.name === name) ??
    ACCOUNTING_TOOL_DEFINITIONS.find((tool) => tool.name === name);
  if (!definition) throw new Error(`Missing capability definition: ${name}`);
  return definition;
};
