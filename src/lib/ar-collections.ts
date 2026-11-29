/**
 * Pure, tenant-generic Accounts Receivable (AR) open-items, aging, and receipts/cheques logic.
 *
 * Key Priority ERP accounting invariants handled here:
 *  - OBLIGO.ACC_DEBIT is the true GL A/R balance; OBLIGO.CHEQUE_DEBIT holds post-dated cheques.
 *  - OBLIGO's OData entity key is CUST (Edm.Int64 internal ID, not CUSTNAME). CUST MUST be
 *    included in $select whenever expanding OBLIGO_FNCITEMS_SUBFORM: Priority 23 (and older
 *    OData runtimes) truncates the HTTP 200 JSON stream mid-response right before the expanded
 *    subform when the parent entity's key field is missing from $select.
 *  - OBLIGO_FNCITEMS_SUBFORM holds open journal items (invoices, consolidated invoices, credit
 *    memos with negative SUM1, and unallocated receipt lines). Its sum reconciles to ACC_DEBIT.
 *  - Aging buckets are computed strictly on positive open items, and collectible netOverdue is
 *    capped at max(0, min(accDebit, overdueGross)) so unallocated credits/receipts never inflate
 *    overdue amounts.
 *  - Multi-branch accounts linked via CUSTOMERS.PCUSTNAME are kept strictly separate per branch.
 *  - TINVOICES has composite key (IVNUM, DEBIT, IVTYPE); all three MUST be included in $select
 *    whenever expanding TPAYMENT_SUBFORM / TPAYMENT2_SUBFORM to prevent Priority OData OOM errors.
 */

const DAY_MS = 86_400_000;
const RECONCILIATION_TOLERANCE = 0.05;

export const OBLIGO_KEY = ['CUST'] as const;

export const OBLIGO_AR_SELECT = [
  ...OBLIGO_KEY,
  'CUSTNAME',
  'CUSTDES',
  'ACC_DEBIT',
  'CHEQUE_DEBIT',
  'ORD_DEBIT',
  'DOC_DEBIT',
  'IV_DEBIT',
  'CREDIT',
  'OBLIGO',
  'MAX_CREDIT',
  'MAX_OBLIGO',
  'CREDIT_REST',
  'AGENTNAME',
  'CODE',
] as const;

export const OBLIGO_ITEMS_EXPAND =
  'OBLIGO_FNCITEMS_SUBFORM($select=IVNUM,FNCDATE,BALDATE,SUM1,CODE,FNCPATNAME,DETAILS,ACCNAME)';

export const TINVOICES_COMPOSITE_KEY = ['IVNUM', 'DEBIT', 'IVTYPE'] as const;

export const TINVOICES_RECEIPTS_SELECT = [
  ...TINVOICES_COMPOSITE_KEY,
  'CUSTNAME',
  'IVDATE',
  'PAYDATE',
  'AVRGDATE',
  'TOTPRICE',
  'CODE',
  'STATDES',
  'FINAL',
  'DETAILS',
] as const;

export const OPENINVOICES_SELECT = [
  'DOCNO',
  'DOCCODE',
  'CURDATE',
  'CUSTNAME',
  'CUSTDES',
  'TOTPRICE',
  'VAT',
  'CODE',
] as const;

export const OPEN_ORDERS_SELECT = [
  'ORDNAME',
  'CURDATE',
  'CUSTNAME',
  'CDES',
  'ORDSTATUSDES',
  'QPRICE',
  'TOTPRICE',
  'CODE',
] as const;

export interface ParsedDay {
  isoDate: string;
  dayMs: number;
}

export interface ArOpenItem {
  ivnum: string | null;
  dueDate: string | null;
  docDate: string | null;
  amount: number;
  currency: string | null;
  pattern: string | null;
  details: string | null;
  accName: string | null;
  daysOverdue: number | null;
}

export interface ArAgingBuckets {
  notDue: number;
  d1_15: number;
  d16_30: number;
  d31_60: number;
  d61_90: number;
  d90Plus: number;
}

export interface OpenDeliveryDoc {
  docNo: string | null;
  docCode: string | null;
  date: string | null;
  amount: number;
  vat: number;
  currency: string | null;
}

export interface OpenSalesOrder {
  ordName: string | null;
  date: string | null;
  status: string | null;
  amount: number;
  currency: string | null;
}

export interface OpenReturnsAndOrders {
  openDeliveryDocs: OpenDeliveryDoc[];
  openDeliveryDocsCount: number;
  openDeliveryDocsSum: number;
  openReturnsCount: number;
  openReturnsSum: number;
  openOrders: OpenSalesOrder[];
  openOrdersCount: number;
  openOrdersSum: number;
  warnings?: string[];
}

export interface ArCustomerSummary {
  custname: string;
  custdes: string | null;
  foundInObligo: boolean;
  currency: string | null;
  salesRep: string | null;
  accDebit: number;
  chequeDebit: number;
  ordDebit: number;
  docDebit: number;
  ivDebit: number;
  credit: number;
  obligo: number;
  maxCredit: number;
  maxObligo: number;
  creditRest: number;
  items: ArOpenItem[];
  itemsCount: number;
  itemsSum: number;
  unallocatedCreditsSum: number;
  reconcilesToAccDebit: boolean;
  reconciliationDiff: number;
  agingBuckets: ArAgingBuckets;
  overdueGross: number;
  netOverdue: number;
  itemsTruncated?: boolean;
  openReturnsAndOrders?: OpenReturnsAndOrders;
  warnings?: string[];
}

export interface DraftReceipt {
  ivnum: string | null;
  debit: string | null;
  ivtype: string | null;
  ivDate: string | null;
  payDate: string | null;
  avrgDate: string | null;
  total: number;
  currency: string | null;
  status: string | null;
  final: string | null;
  details: string | null;
}

export interface RecentReceipt {
  ivnum: string | null;
  debit: string | null;
  ivtype: string | null;
  ivDate: string | null;
  payDate: string | null;
  avrgDate: string | null;
  daysLate: number | null;
  total: number;
  currency: string | null;
  status: string | null;
  details: string | null;
}

export interface PostDatedCheque {
  chequeNum: string | null;
  bankCode: string | null;
  branch: string | null;
  account: string | null;
  payDate: string | null;
  amount: number;
  currency: string | null;
  paymentCode: string | null;
  paymentName: string | null;
  receiptIvnum: string | null;
  receiptDate: string | null;
  receiptFinal: boolean;
}

export interface BouncedOrStornoCheque extends PostDatedCheque {
  stornoFlag: string;
}

export interface PaymentBehavior {
  sampleCount: number;
  medianDaysLate: number | null;
  meanDaysLate: number | null;
  minDaysLate: number | null;
  maxDaysLate: number | null;
  basis: 'AVRGDATE - PAYDATE';
}

export interface ReceiptsAndChequesAnalysis {
  draftReceipts: DraftReceipt[];
  hasDraftReceipts: boolean;
  recentReceipts: RecentReceipt[];
  postDatedCheques: PostDatedCheque[];
  postDatedChequesTotal: number;
  bouncedOrStornoCheques: BouncedOrStornoCheque[];
  bouncedOrStornoChequesTotal: number;
  paymentBehavior: PaymentBehavior;
  warnings: string[];
}

export function round2(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) || Math.abs(rounded) < 1e-12 ? 0 : rounded;
}

export function toNumber(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return 0;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

export function strOrNull(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  return s.length > 0 ? s : null;
}

/**
 * Priority stores boolean flags as 'Y' when set and null/blank when unset.
 * Treat non-empty strings other than 'N'/'false'/'0' (and boolean true) as truthy.
 */
export function isTruthyFlag(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0 && Number.isFinite(raw);
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toUpperCase();
  if (!normalized || normalized === 'N' || normalized === 'FALSE' || normalized === '0') {
    return false;
  }
  return true;
}

/**
 * Guard against Priority 23 OData JSON stream truncation on OBLIGO when expanding
 * OBLIGO_FNCITEMS_SUBFORM: the entity key field (CUST) must be present in $select.
 */
export function assertObligoKeySelected(selectFields: readonly string[]): void {
  const set = new Set(selectFields);
  const missing = OBLIGO_KEY.filter((key) => !set.has(key));
  if (missing.length > 0) {
    throw new Error(
      `OBLIGO $select must include key field (${OBLIGO_KEY.join(', ')}) when expanding OBLIGO_FNCITEMS_SUBFORM; missing: ${missing.join(', ')}`,
    );
  }
}

/**
 * Guard against Priority OData OOM on TINVOICES when expanding TPAYMENT_SUBFORM / TPAYMENT2_SUBFORM:
 * every composite key field (IVNUM, DEBIT, IVTYPE) must be present in $select.
 */
export function assertCompositeKeySelected(selectFields: readonly string[]): void {
  const set = new Set(selectFields);
  const missing = TINVOICES_COMPOSITE_KEY.filter((key) => !set.has(key));
  if (missing.length > 0) {
    throw new Error(
      `TINVOICES $select must include composite key fields (${TINVOICES_COMPOSITE_KEY.join(', ')}) when expanding payment subforms; missing: ${missing.join(', ')}`,
    );
  }
}

function makeValidatedDay(year: number, month: number, day: number): ParsedDay | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  const isoDate = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { isoDate, dayMs: ms };
}

/**
 * Parse a Priority date field into a UTC calendar day without timezone day-shift.
 * Supports:
 *  - ISO 8601 date or datetimeoffset ('YYYY-MM-DD', 'YYYY-MM-DDTHH:MM:SS+02:00', '...Z')
 *  - Slash dates ('dd/mm/yy' or 'dd/mm/yyyy', common on calculated fields like TINVOICES.AVRGDATE)
 */
export function parsePriorityDate(raw: unknown): ParsedDay | null {
  if (raw instanceof Date) {
    if (!Number.isFinite(raw.getTime())) return null;
    return makeValidatedDay(raw.getUTCFullYear(), raw.getUTCMonth() + 1, raw.getUTCDate());
  }
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/.exec(text);
  if (isoMatch) {
    return makeValidatedDay(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
  }

  const slashMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(text);
  if (slashMatch) {
    const day = Number(slashMatch[1]);
    const month = Number(slashMatch[2]);
    const rawYear = Number(slashMatch[3]);
    const year =
      slashMatch[3].length === 2 ? (rawYear >= 70 ? 1900 + rawYear : 2000 + rawYear) : rawYear;
    return makeValidatedDay(year, month, day);
  }

  return null;
}

export function resolveAsOfDate(asOfDate?: string): ParsedDay {
  if (asOfDate === undefined) {
    const todayIso = new Date().toISOString().slice(0, 10);
    const parsed = parsePriorityDate(todayIso);
    if (!parsed) throw new Error(`Failed to resolve current UTC date: ${todayIso}`);
    return parsed;
  }
  const trimmed = asOfDate.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw new Error(`Invalid asOfDate "${asOfDate}": expected YYYY-MM-DD`);
  }
  const parsed = parsePriorityDate(trimmed);
  if (!parsed) {
    throw new Error(`Invalid calendar date for asOfDate "${asOfDate}"`);
  }
  return parsed;
}

export function subtractUtcDays(isoDate: string, days: number): string {
  const base = resolveAsOfDate(isoDate);
  const shifted = new Date(base.dayMs - days * DAY_MS);
  return shifted.toISOString().slice(0, 10);
}

export function diffDaysUtc(laterDayMs: number, earlierDayMs: number): number {
  return Math.round((laterDayMs - earlierDayMs) / DAY_MS);
}

export function emptyAgingBuckets(): ArAgingBuckets {
  return {
    notDue: 0,
    d1_15: 0,
    d16_30: 0,
    d31_60: 0,
    d61_90: 0,
    d90Plus: 0,
  };
}

export function normalizeOpenReturnsAndOrders(
  openInvoicesRows: Array<Record<string, unknown>>,
  openOrdersRows: Array<Record<string, unknown>>,
  warnings: string[] = [],
): OpenReturnsAndOrders {
  const openDeliveryDocs: OpenDeliveryDoc[] = openInvoicesRows.map((row) => ({
    docNo: strOrNull(row.DOCNO),
    docCode: strOrNull(row.DOCCODE),
    date: parsePriorityDate(row.CURDATE)?.isoDate ?? null,
    amount: round2(toNumber(row.TOTPRICE)),
    vat: round2(toNumber(row.VAT)),
    currency: strOrNull(row.CODE),
  }));

  const openReturns = openDeliveryDocs.filter((doc) => doc.amount < 0);
  const openOrders: OpenSalesOrder[] = openOrdersRows.map((row) => ({
    ordName: strOrNull(row.ORDNAME),
    date: parsePriorityDate(row.CURDATE)?.isoDate ?? null,
    status: strOrNull(row.ORDSTATUSDES),
    amount: round2(toNumber(row.TOTPRICE)),
    currency: strOrNull(row.CODE),
  }));

  return {
    openDeliveryDocs,
    openDeliveryDocsCount: openDeliveryDocs.length,
    openDeliveryDocsSum: round2(openDeliveryDocs.reduce((sum, doc) => sum + doc.amount, 0)),
    openReturnsCount: openReturns.length,
    openReturnsSum: round2(openReturns.reduce((sum, doc) => sum + doc.amount, 0)),
    openOrders,
    openOrdersCount: openOrders.length,
    openOrdersSum: round2(openOrders.reduce((sum, ord) => sum + ord.amount, 0)),
    ...(warnings.length ? { warnings } : {}),
  };
}

export function normalizeObligoCustomer(
  row: Record<string, unknown>,
  asOf: ParsedDay,
  openReturnsAndOrders?: OpenReturnsAndOrders,
): ArCustomerSummary {
  const warnings: string[] = [];
  const custname = strOrNull(row.CUSTNAME) ?? '';
  const accDebit = round2(toNumber(row.ACC_DEBIT));
  const chequeDebit = round2(toNumber(row.CHEQUE_DEBIT));
  const ordDebit = round2(toNumber(row.ORD_DEBIT));
  const docDebit = round2(toNumber(row.DOC_DEBIT));
  const ivDebit = round2(toNumber(row.IV_DEBIT));
  const credit = round2(toNumber(row.CREDIT));
  const obligo = round2(toNumber(row.OBLIGO));
  const maxCredit = round2(toNumber(row.MAX_CREDIT));
  const maxObligo = round2(toNumber(row.MAX_OBLIGO));
  const creditRest = round2(toNumber(row.CREDIT_REST));

  const rawItems = Array.isArray(row.OBLIGO_FNCITEMS_SUBFORM)
    ? (row.OBLIGO_FNCITEMS_SUBFORM as Array<Record<string, unknown>>)
    : [];

  const itemsTruncated = typeof row['OBLIGO_FNCITEMS_SUBFORM@odata.nextLink'] === 'string';
  if (itemsTruncated) {
    warnings.push(
      'OBLIGO_FNCITEMS_SUBFORM was truncated by server pagination (@odata.nextLink present); aging and reconciliation may be incomplete.',
    );
  }

  const items: ArOpenItem[] = rawItems.map((item) => {
    const due = parsePriorityDate(item.FNCDATE);
    const doc = parsePriorityDate(item.BALDATE);
    const amount = round2(toNumber(item.SUM1));
    const daysOverdue = due ? diffDaysUtc(asOf.dayMs, due.dayMs) : null;
    return {
      ivnum: strOrNull(item.IVNUM),
      dueDate: due?.isoDate ?? null,
      docDate: doc?.isoDate ?? null,
      amount,
      currency: strOrNull(item.CODE),
      pattern: strOrNull(item.FNCPATNAME),
      details: strOrNull(item.DETAILS),
      accName: strOrNull(item.ACCNAME),
      daysOverdue,
    };
  });

  items.sort((a, b) => {
    if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) {
      return a.dueDate.localeCompare(b.dueDate);
    }
    if (a.dueDate && !b.dueDate) return -1;
    if (!a.dueDate && b.dueDate) return 1;
    return (a.ivnum ?? '').localeCompare(b.ivnum ?? '');
  });

  const itemsSum = round2(items.reduce((sum, item) => sum + item.amount, 0));
  const unallocatedCreditsSum = round2(
    items.reduce((sum, item) => (item.amount < 0 ? sum + item.amount : sum), 0),
  );
  const reconciliationDiff = round2(itemsSum - accDebit);
  const reconcilesToAccDebit = Math.abs(reconciliationDiff) <= RECONCILIATION_TOLERANCE;

  const agingBuckets = emptyAgingBuckets();
  for (const item of items) {
    if (item.amount <= 0) continue;
    const d = item.daysOverdue;
    if (d === null || d <= 0) {
      agingBuckets.notDue = round2(agingBuckets.notDue + item.amount);
    } else if (d <= 15) {
      agingBuckets.d1_15 = round2(agingBuckets.d1_15 + item.amount);
    } else if (d <= 30) {
      agingBuckets.d16_30 = round2(agingBuckets.d16_30 + item.amount);
    } else if (d <= 60) {
      agingBuckets.d31_60 = round2(agingBuckets.d31_60 + item.amount);
    } else if (d <= 90) {
      agingBuckets.d61_90 = round2(agingBuckets.d61_90 + item.amount);
    } else {
      agingBuckets.d90Plus = round2(agingBuckets.d90Plus + item.amount);
    }
  }

  const overdueGross = round2(
    agingBuckets.d1_15 +
      agingBuckets.d16_30 +
      agingBuckets.d31_60 +
      agingBuckets.d61_90 +
      agingBuckets.d90Plus,
  );
  const netOverdue = round2(Math.max(0, Math.min(accDebit, overdueGross)));

  return {
    custname,
    custdes: strOrNull(row.CUSTDES),
    foundInObligo: true,
    currency: strOrNull(row.CODE),
    salesRep: strOrNull(row.AGENTNAME),
    accDebit,
    chequeDebit,
    ordDebit,
    docDebit,
    ivDebit,
    credit,
    obligo,
    maxCredit,
    maxObligo,
    creditRest,
    items,
    itemsCount: items.length,
    itemsSum,
    unallocatedCreditsSum,
    reconcilesToAccDebit,
    reconciliationDiff,
    agingBuckets,
    overdueGross,
    netOverdue,
    ...(itemsTruncated ? { itemsTruncated: true } : {}),
    ...(openReturnsAndOrders ? { openReturnsAndOrders } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

export function emptyBranchSummary(
  custname: string,
  custdes: string | null,
  openReturnsAndOrders?: OpenReturnsAndOrders,
): ArCustomerSummary {
  return {
    custname,
    custdes,
    foundInObligo: false,
    currency: null,
    salesRep: null,
    accDebit: 0,
    chequeDebit: 0,
    ordDebit: 0,
    docDebit: 0,
    ivDebit: 0,
    credit: 0,
    obligo: 0,
    maxCredit: 0,
    maxObligo: 0,
    creditRest: 0,
    items: [],
    itemsCount: 0,
    itemsSum: 0,
    unallocatedCreditsSum: 0,
    reconcilesToAccDebit: true,
    reconciliationDiff: 0,
    agingBuckets: emptyAgingBuckets(),
    overdueGross: 0,
    netOverdue: 0,
    ...(openReturnsAndOrders ? { openReturnsAndOrders } : {}),
  };
}

export function aggregateArSummary(customers: readonly ArCustomerSummary[]) {
  const agingBuckets = emptyAgingBuckets();
  let totalAccDebit = 0;
  let totalChequeDebit = 0;
  let totalOverdueGross = 0;
  let totalNetOverdue = 0;
  let unreconciledCount = 0;

  for (const c of customers) {
    totalAccDebit += c.accDebit;
    totalChequeDebit += c.chequeDebit;
    totalOverdueGross += c.overdueGross;
    totalNetOverdue += c.netOverdue;
    if (!c.reconcilesToAccDebit) unreconciledCount++;
    agingBuckets.notDue += c.agingBuckets.notDue;
    agingBuckets.d1_15 += c.agingBuckets.d1_15;
    agingBuckets.d16_30 += c.agingBuckets.d16_30;
    agingBuckets.d31_60 += c.agingBuckets.d31_60;
    agingBuckets.d61_90 += c.agingBuckets.d61_90;
    agingBuckets.d90Plus += c.agingBuckets.d90Plus;
  }

  return {
    customersReturned: customers.length,
    totalAccDebit: round2(totalAccDebit),
    totalChequeDebit: round2(totalChequeDebit),
    totalOverdueGross: round2(totalOverdueGross),
    totalNetOverdue: round2(totalNetOverdue),
    agingBuckets: {
      notDue: round2(agingBuckets.notDue),
      d1_15: round2(agingBuckets.d1_15),
      d16_30: round2(agingBuckets.d16_30),
      d31_60: round2(agingBuckets.d31_60),
      d61_90: round2(agingBuckets.d61_90),
      d90Plus: round2(agingBuckets.d90Plus),
    },
    unreconciledCount,
  };
}

/**
 * Determine whether a TINVOICES row represents an unfinalized draft receipt.
 * Primary signal is FINAL !== 'Y'; falls back to draft status / temporary 'T' prefix only when
 * FINAL is omitted from the source row.
 */
export function isDraftReceipt(row: Record<string, unknown>): boolean {
  if (Object.hasOwn(row, 'FINAL') && row.FINAL !== undefined) {
    return (
      String(row.FINAL ?? '')
        .trim()
        .toUpperCase() !== 'Y'
    );
  }
  const status = String(row.STATDES ?? '').trim();
  if (/^draft$/i.test(status) || status === 'טיוטא') return true;
  const ivnum = String(row.IVNUM ?? '').trim();
  return ivnum.startsWith('T');
}

export function analyzeReceiptsAndCheques(
  rows: Array<Record<string, unknown>>,
  options: {
    asOf: ParsedDay;
    includeDrafts: boolean;
    includePostDatedCheques: boolean;
  },
): ReceiptsAndChequesAnalysis {
  const warnings: string[] = [];
  const draftReceipts: DraftReceipt[] = [];
  const recentReceipts: RecentReceipt[] = [];
  const postDatedCheques: PostDatedCheque[] = [];
  const bouncedOrStornoCheques: BouncedOrStornoCheque[] = [];
  const daysLateSamples: number[] = [];

  for (const row of rows) {
    const draft = isDraftReceipt(row);
    const ivnum = strOrNull(row.IVNUM);
    const debit = strOrNull(row.DEBIT);
    const ivtype = strOrNull(row.IVTYPE);
    const ivDate = parsePriorityDate(row.IVDATE)?.isoDate ?? null;
    const payParsed = parsePriorityDate(row.PAYDATE);
    const avrgParsed = parsePriorityDate(row.AVRGDATE);
    const total = round2(toNumber(row.TOTPRICE));
    const currency = strOrNull(row.CODE);
    const status = strOrNull(row.STATDES);
    const details = strOrNull(row.DETAILS);

    if (draft) {
      if (options.includeDrafts) {
        draftReceipts.push({
          ivnum,
          debit,
          ivtype,
          ivDate,
          payDate: payParsed?.isoDate ?? null,
          avrgDate: avrgParsed?.isoDate ?? null,
          total,
          currency,
          status,
          final: strOrNull(row.FINAL),
          details,
        });
      }
    } else {
      const daysLate =
        payParsed && avrgParsed ? diffDaysUtc(avrgParsed.dayMs, payParsed.dayMs) : null;
      if (daysLate !== null) daysLateSamples.push(daysLate);
      recentReceipts.push({
        ivnum,
        debit,
        ivtype,
        ivDate,
        payDate: payParsed?.isoDate ?? null,
        avrgDate: avrgParsed?.isoDate ?? null,
        daysLate,
        total,
        currency,
        status,
        details,
      });
    }

    if (options.includePostDatedCheques) {
      if (typeof row['TPAYMENT_SUBFORM@odata.nextLink'] === 'string') {
        warnings.push(
          `TPAYMENT_SUBFORM on receipt ${ivnum ?? '(unknown)'} was truncated by server pagination.`,
        );
      }
      const payments = Array.isArray(row.TPAYMENT_SUBFORM)
        ? (row.TPAYMENT_SUBFORM as Array<Record<string, unknown>>)
        : [];
      for (const payment of payments) {
        const payLineDate = parsePriorityDate(payment.PAYDATE);
        const amount = round2(
          toNumber(payment.QPRICE ?? payment.PRICE ?? payment.AMOUNT ?? payment.TOTPRICE),
        );
        const base: PostDatedCheque = {
          chequeNum: strOrNull(payment.CARDNUM ?? payment.PAYNUM ?? payment.CHEQUENUM),
          bankCode: strOrNull(payment.BANKCODE ?? payment.BANK),
          branch: strOrNull(payment.BRANCH ?? payment.BANKBRANCH ?? payment.BRANCHCODE),
          account: strOrNull(payment.PAYACCOUNT ?? payment.BANKACCOUNT ?? payment.ACCOUNT),
          payDate: payLineDate?.isoDate ?? null,
          amount,
          currency: strOrNull(payment.CODE) ?? currency,
          paymentCode: strOrNull(payment.PAYMENTCODE),
          paymentName: strOrNull(payment.PAYMENTNAME),
          receiptIvnum: ivnum,
          receiptDate: ivDate,
          receiptFinal: !draft,
        };

        if (isTruthyFlag(payment.STORNOFLAG)) {
          bouncedOrStornoCheques.push({
            ...base,
            stornoFlag: String(payment.STORNOFLAG).trim(),
          });
        } else if (payLineDate && payLineDate.dayMs >= options.asOf.dayMs) {
          postDatedCheques.push(base);
        }
      }
    }
  }

  postDatedCheques.sort((a, b) => {
    if (a.payDate && b.payDate && a.payDate !== b.payDate)
      return a.payDate.localeCompare(b.payDate);
    return (a.chequeNum ?? '').localeCompare(b.chequeNum ?? '');
  });

  bouncedOrStornoCheques.sort((a, b) => {
    if (a.payDate && b.payDate && a.payDate !== b.payDate)
      return b.payDate.localeCompare(a.payDate);
    return (a.chequeNum ?? '').localeCompare(b.chequeNum ?? '');
  });

  let paymentBehavior: PaymentBehavior;
  if (daysLateSamples.length === 0) {
    paymentBehavior = {
      sampleCount: 0,
      medianDaysLate: null,
      meanDaysLate: null,
      minDaysLate: null,
      maxDaysLate: null,
      basis: 'AVRGDATE - PAYDATE',
    };
  } else {
    const sorted = [...daysLateSamples].sort((a, b) => a - b);
    const n = sorted.length;
    const median =
      n % 2 === 1 ? sorted[(n - 1) / 2] : round2((sorted[n / 2 - 1] + sorted[n / 2]) / 2);
    const mean = round2(sorted.reduce((sum, v) => sum + v, 0) / n);
    paymentBehavior = {
      sampleCount: n,
      medianDaysLate: median,
      meanDaysLate: mean,
      minDaysLate: sorted[0],
      maxDaysLate: sorted[n - 1],
      basis: 'AVRGDATE - PAYDATE',
    };
  }

  return {
    draftReceipts,
    hasDraftReceipts: draftReceipts.length > 0,
    recentReceipts,
    postDatedCheques,
    postDatedChequesTotal: round2(postDatedCheques.reduce((sum, c) => sum + c.amount, 0)),
    bouncedOrStornoCheques,
    bouncedOrStornoChequesTotal: round2(
      bouncedOrStornoCheques.reduce((sum, c) => sum + c.amount, 0),
    ),
    paymentBehavior,
    warnings,
  };
}
