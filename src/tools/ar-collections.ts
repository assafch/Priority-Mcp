import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { toMcpError } from '../client/errors.js';
import { ODataBuilder } from '../client/odata-builder.js';
import type { PriorityClient } from '../client/priority-client.js';
import type { Config } from '../config.js';
import {
  type ArCustomerSummary,
  OBLIGO_AR_SELECT,
  OBLIGO_ITEMS_EXPAND,
  OPENINVOICES_SELECT,
  OPEN_ORDERS_SELECT,
  type OpenReturnsAndOrders,
  TINVOICES_RECEIPTS_SELECT,
  aggregateArSummary,
  analyzeReceiptsAndCheques,
  assertCompositeKeySelected,
  assertObligoKeySelected,
  emptyBranchSummary,
  normalizeObligoCustomer,
  normalizeOpenReturnsAndOrders,
  resolveAsOfDate,
  strOrNull,
  subtractUtcDays,
} from '../lib/ar-collections.js';
import { dateFrom } from '../lib/dates.js';
import { sanitizeODataValue } from '../lib/sanitize.js';
import { textResult } from '../lib/write-guard.js';

const MAX_CONCURRENCY = 4;
const MAX_BRANCHES = 200;
const MAX_LIST_SCAN_ROWS = 500;
const MAX_RECEIPTS_SCAN_ROWS = 500;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function fetchBoundedPages(
  client: PriorityClient,
  form: string,
  buildQuery: (skip: number, top: number) => string,
  opts: {
    pageSize: number;
    maxRows: number;
    stopWhen?: (rows: Array<Record<string, unknown>>) => boolean;
  },
): Promise<{
  rows: Array<Record<string, unknown>>;
  pages: number;
  complete: boolean;
  hasMore: boolean;
}> {
  const rows: Array<Record<string, unknown>> = [];
  const seenLinks = new Set<string>();
  let skip = 0;
  let pages = 0;
  let nextLink: string | undefined;

  for (;;) {
    const remaining = opts.maxRows - rows.length;
    if (remaining <= 0) {
      return { rows, pages, complete: false, hasMore: true };
    }
    const pageTop = Math.min(opts.pageSize, remaining);
    let response: { value: Array<Record<string, unknown>>; '@odata.nextLink'?: string };
    if (nextLink) {
      if (seenLinks.has(nextLink)) {
        return { rows, pages, complete: false, hasMore: true };
      }
      seenLinks.add(nextLink);
      response = await client.listNext<Record<string, unknown>>(nextLink);
    } else {
      response = await client.list<Record<string, unknown>>(form, buildQuery(skip, pageTop));
    }
    pages++;
    const page = Array.isArray(response.value) ? response.value : [];
    const link = response['@odata.nextLink'];
    const taken = page.slice(0, remaining);
    rows.push(...taken);
    skip += taken.length;

    if (opts.stopWhen?.(rows)) {
      const hasMore = Boolean(link) || page.length > remaining || page.length === pageTop;
      return { rows, pages, complete: !hasMore, hasMore };
    }

    if (page.length > remaining) {
      return { rows, pages, complete: false, hasMore: true };
    }
    if (!link && (page.length === 0 || page.length < pageTop)) {
      return { rows, pages, complete: true, hasMore: false };
    }
    if (rows.length >= opts.maxRows) {
      return { rows, pages, complete: false, hasMore: true };
    }
    nextLink = link;
  }
}

async function fetchOpenReturnsAndOrders(
  client: PriorityClient,
  custname: string,
): Promise<OpenReturnsAndOrders> {
  const warnings: string[] = [];
  const [openInvoicesRows, openOrdersRows] = await Promise.all([
    client
      .list<Record<string, unknown>>(
        'OPENINVOICES',
        new ODataBuilder()
          .eq('CUSTNAME', custname)
          .select(...OPENINVOICES_SELECT)
          .orderBy('CURDATE', 'desc')
          .top(100)
          .build(),
      )
      .then((res) => (Array.isArray(res.value) ? res.value : []))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Could not read OPENINVOICES for ${custname}: ${msg}`);
        return [] as Array<Record<string, unknown>>;
      }),
    client
      .list<Record<string, unknown>>(
        'ORDERS',
        new ODataBuilder()
          .eq('CUSTNAME', custname)
          .filter("BOOLCLOSED ne 'Y'")
          .select(...OPEN_ORDERS_SELECT)
          .orderBy('CURDATE', 'desc')
          .top(100)
          .build(),
      )
      .then((res) => (Array.isArray(res.value) ? res.value : []))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Could not read open ORDERS for ${custname}: ${msg}`);
        return [] as Array<Record<string, unknown>>;
      }),
  ]);
  return normalizeOpenReturnsAndOrders(openInvoicesRows, openOrdersRows, warnings);
}

async function fetchSingleCustomerObligo(
  client: PriorityClient,
  custname: string,
): Promise<Record<string, unknown> | null> {
  const result = await client.list<Record<string, unknown>>(
    'OBLIGO',
    new ODataBuilder()
      .eq('CUSTNAME', custname)
      .select(...OBLIGO_AR_SELECT)
      .expand(OBLIGO_ITEMS_EXPAND)
      .top(1)
      .build(),
  );
  return result.value?.[0] ?? null;
}

export function registerArCollectionsTools(
  server: McpServer,
  client: PriorityClient,
  _config: Config,
) {
  server.tool(
    'priority_ar_open_items',
    `Read live Accounts Receivable (AR) open items, true GL balance (ACC_DEBIT), post-dated cheques (CHEQUE_DEBIT), aging buckets, and net collectible overdue from OBLIGO + OBLIGO_FNCITEMS_SUBFORM.

Single-customer mode (pass custname):
- Returns full OBLIGO financial breakdown, all open journal lines (invoices, consolidated invoices, credit memos with negative SUM1, and unallocated receipt lines), reconciliation against ACC_DEBIT, aging buckets, and credit-netted overdue (netOverdue = max(0, min(accDebit, overdueGross))).
- Set includeBranches=true to also inspect child branches (CUSTOMERS where PCUSTNAME eq custname); each branch is returned separately under branches[] and NEVER merged into the parent balance.
- By default checks OPENINVOICES (un-invoiced returns/delivery notes) and open ORDERS (BOOLCLOSED ne 'Y').

List mode (omit custname):
- Returns customers with OBLIGO.ACC_DEBIT >= minAccDebit (default 0.01), sorted by ACC_DEBIT descending, with company-level aging summary. Pass overdueOnly=true to keep only customers with netOverdue > 0.`,
    {
      custname: z
        .string()
        .min(1)
        .optional()
        .describe('Exact customer ID (CUSTNAME) for single-customer mode; omit for list mode'),
      includeBranches: z
        .boolean()
        .default(false)
        .describe(
          'Single-customer mode: also query CUSTOMERS?$filter=PCUSTNAME eq custname and return each branch OBLIGO separately (never merged)',
        ),
      minAccDebit: z
        .number()
        .default(0.01)
        .describe('List mode: minimum OBLIGO.ACC_DEBIT filter (default 0.01)'),
      overdueOnly: z
        .boolean()
        .default(false)
        .describe('List mode: filter results to customers with netOverdue > 0'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .default(50)
        .describe('List mode: maximum number of customers to return (default 50, max 200)'),
      asOfDate: z
        .string()
        .optional()
        .describe(
          'Reference date YYYY-MM-DD for aging buckets and daysOverdue (default today UTC)',
        ),
      includeOpenReturnsAndOrders: z
        .boolean()
        .optional()
        .describe(
          'Also check OPENINVOICES (un-invoiced returns/delivery notes) and open ORDERS (BOOLCLOSED ne Y). Defaults to true in single-customer mode, false in list mode.',
        ),
    },
    async (params) => {
      try {
        // CRITICAL Priority 23 OData guard: OBLIGO's entity key is CUST (not CUSTNAME).
        // Omitting CUST from $select when expanding OBLIGO_FNCITEMS_SUBFORM causes Priority 23
        // to truncate the HTTP 200 JSON response mid-stream right before the expanded items.
        assertObligoKeySelected(OBLIGO_AR_SELECT);

        const asOf = resolveAsOfDate(params.asOfDate);

        if (params.custname) {
          const custname = sanitizeODataValue(params.custname.trim());
          const includeOpenReturnsAndOrders = params.includeOpenReturnsAndOrders ?? true;
          const warnings: string[] = [];

          const [obligoRow, openReturnsAndOrders] = await Promise.all([
            fetchSingleCustomerObligo(client, custname),
            includeOpenReturnsAndOrders
              ? fetchOpenReturnsAndOrders(client, custname)
              : Promise.resolve(undefined),
          ]);

          const customer: ArCustomerSummary | null = obligoRow
            ? normalizeObligoCustomer(obligoRow, asOf, openReturnsAndOrders)
            : null;

          let branches: ArCustomerSummary[] | undefined;
          if (params.includeBranches) {
            const branchScan = await fetchBoundedPages(
              client,
              'CUSTOMERS',
              (skip, top) =>
                new ODataBuilder()
                  .eq('PCUSTNAME', custname)
                  .select('CUSTNAME', 'CUSTDES', 'PCUSTNAME', 'STATDES')
                  .orderBy('CUSTNAME', 'asc')
                  .top(top)
                  .skip(skip)
                  .build(),
              { pageSize: 100, maxRows: MAX_BRANCHES },
            );
            if (!branchScan.complete) {
              warnings.push(
                `Branch lookup for PCUSTNAME='${custname}' hit the ${MAX_BRANCHES}-branch cap; additional branches may exist.`,
              );
            }

            const seenBranches = new Set<string>([custname]);
            const uniqueBranches: Array<{ custname: string; custdes: string | null }> = [];
            for (const row of branchScan.rows) {
              const branchId = strOrNull(row.CUSTNAME);
              if (!branchId || seenBranches.has(branchId)) continue;
              seenBranches.add(branchId);
              uniqueBranches.push({ custname: branchId, custdes: strOrNull(row.CUSTDES) });
            }

            branches = await mapWithConcurrency(uniqueBranches, MAX_CONCURRENCY, async (branch) => {
              const branchId = sanitizeODataValue(branch.custname);
              const [branchObligo, branchReturnsOrders] = await Promise.all([
                fetchSingleCustomerObligo(client, branchId),
                includeOpenReturnsAndOrders
                  ? fetchOpenReturnsAndOrders(client, branchId)
                  : Promise.resolve(undefined),
              ]);
              return branchObligo
                ? normalizeObligoCustomer(branchObligo, asOf, branchReturnsOrders)
                : emptyBranchSummary(branch.custname, branch.custdes, branchReturnsOrders);
            });
          }

          return textResult({
            mode: 'single',
            custname,
            asOfDate: asOf.isoDate,
            found: customer !== null,
            customer,
            ...(!customer && openReturnsAndOrders ? { openReturnsAndOrders } : {}),
            ...(branches !== undefined
              ? {
                  branches,
                  branchesCount: branches.length,
                  note: 'Parent and branch balances are reported separately and never merged into one bucket.',
                }
              : {}),
            ...(warnings.length ? { warnings } : {}),
          });
        }

        // List mode
        const includeOpenReturnsAndOrders = params.includeOpenReturnsAndOrders ?? false;
        const warnings: string[] = [];

        let rawRows: Array<Record<string, unknown>>;
        let complete: boolean;
        let hasMore: boolean;

        if (!params.overdueOnly) {
          const res = await client.list<Record<string, unknown>>(
            'OBLIGO',
            new ODataBuilder()
              .ge('ACC_DEBIT', params.minAccDebit)
              .select(...OBLIGO_AR_SELECT)
              .expand(OBLIGO_ITEMS_EXPAND)
              .orderBy('ACC_DEBIT', 'desc')
              .orderBy('CUSTNAME', 'asc')
              .top(params.limit)
              .build(),
          );
          rawRows = Array.isArray(res.value) ? res.value : [];
          hasMore = Boolean(res['@odata.nextLink']) || rawRows.length >= params.limit;
          complete = !hasMore;
        } else {
          const pageSize = Math.min(200, Math.max(params.limit, 100));
          const scan = await fetchBoundedPages(
            client,
            'OBLIGO',
            (skip, top) =>
              new ODataBuilder()
                .ge('ACC_DEBIT', params.minAccDebit)
                .select(...OBLIGO_AR_SELECT)
                .expand(OBLIGO_ITEMS_EXPAND)
                .orderBy('ACC_DEBIT', 'desc')
                .orderBy('CUSTNAME', 'asc')
                .top(top)
                .skip(skip)
                .build(),
            {
              pageSize,
              maxRows: MAX_LIST_SCAN_ROWS,
              stopWhen: (acc) =>
                acc.filter((r) => normalizeObligoCustomer(r, asOf).netOverdue > 0).length >=
                params.limit,
            },
          );
          rawRows = scan.rows;
          complete = scan.complete;
          hasMore = scan.hasMore;
          if (!complete && rawRows.length >= MAX_LIST_SCAN_ROWS) {
            warnings.push(
              `Scanned ${MAX_LIST_SCAN_ROWS} OBLIGO records for overdueOnly=true; additional overdue customers may exist beyond this window.`,
            );
          }
        }

        let customers = rawRows.map((row) => normalizeObligoCustomer(row, asOf));
        if (params.overdueOnly) {
          customers = customers.filter((c) => c.netOverdue > 0);
        }
        if (customers.length > params.limit) {
          customers = customers.slice(0, params.limit);
          hasMore = true;
          complete = false;
        }

        if (includeOpenReturnsAndOrders && customers.length > 0) {
          customers = await mapWithConcurrency(customers, MAX_CONCURRENCY, async (c) => {
            const extra = await fetchOpenReturnsAndOrders(client, sanitizeODataValue(c.custname));
            return { ...c, openReturnsAndOrders: extra };
          });
        }

        return textResult({
          mode: 'list',
          asOfDate: asOf.isoDate,
          filters: {
            minAccDebit: params.minAccDebit,
            overdueOnly: params.overdueOnly,
            limit: params.limit,
          },
          summary: aggregateArSummary(customers),
          customers,
          pagination: {
            returned: customers.length,
            scanned: rawRows.length,
            complete,
            hasMore,
          },
          ...(warnings.length ? { warnings } : {}),
        });
      } catch (err) {
        throw toMcpError(err);
      }
    },
  );

  server.tool(
    'priority_customer_receipts_cheques',
    `Inspect a customer's recent receipts (TINVOICES), draft receipts (pre-dunning hold signal), post-dated cheques in hand, bounced/storno cheques (TPAYMENT_SUBFORM), and historical payment-timing behavior.

Always projects the TINVOICES composite key (IVNUM, DEBIT, IVTYPE) whenever expanding TPAYMENT_SUBFORM to prevent Priority OData OOM errors.
Computes paymentBehavior (median & mean days late = AVRGDATE - PAYDATE) over finalized receipts that have both dates.`,
    {
      custname: z.string().min(1).describe('Exact customer ID (CUSTNAME)'),
      sinceDays: z
        .number()
        .int()
        .min(1)
        .max(730)
        .default(90)
        .describe('Lookback window in days for receipts by IVDATE (default 90, max 730)'),
      includeDrafts: z
        .boolean()
        .default(true)
        .describe(
          'Include unfinalized/draft receipts (FINAL ne Y) — vital pre-dunning hold signal',
        ),
      includePostDatedCheques: z
        .boolean()
        .default(true)
        .describe('Expand TPAYMENT_SUBFORM to include post-dated and bounced/storno cheques'),
      asOfDate: z
        .string()
        .optional()
        .describe(
          'Reference date YYYY-MM-DD for post-dated cheque cutoff (PAYDATE >= asOfDate) and sinceDays lookback (default today UTC)',
        ),
    },
    async (params) => {
      try {
        const custname = sanitizeODataValue(params.custname.trim());
        const asOf = resolveAsOfDate(params.asOfDate);
        const sinceDate = subtractUtcDays(asOf.isoDate, params.sinceDays);

        // CRITICAL Priority OData OOM guard: always project composite key (IVNUM, DEBIT, IVTYPE)
        // when expanding TPAYMENT_SUBFORM / TPAYMENT2_SUBFORM on TINVOICES.
        assertCompositeKeySelected(TINVOICES_RECEIPTS_SELECT);

        const scan = await fetchBoundedPages(
          client,
          'TINVOICES',
          (skip, top) => {
            const qb = new ODataBuilder()
              .eq('CUSTNAME', custname)
              .ge('IVDATE', dateFrom(sinceDate))
              .select(...TINVOICES_RECEIPTS_SELECT)
              .orderBy('IVDATE', 'desc')
              .orderBy('IVNUM', 'desc')
              .orderBy('DEBIT', 'desc')
              .orderBy('IVTYPE', 'desc')
              .top(top)
              .skip(skip);
            if (params.includePostDatedCheques) {
              qb.expand('TPAYMENT_SUBFORM');
            }
            return qb.build();
          },
          { pageSize: 100, maxRows: MAX_RECEIPTS_SCAN_ROWS },
        );

        const analysis = analyzeReceiptsAndCheques(scan.rows, {
          asOf,
          includeDrafts: params.includeDrafts,
          includePostDatedCheques: params.includePostDatedCheques,
        });

        const warnings = [...analysis.warnings];
        if (!scan.complete) {
          warnings.push(
            `TINVOICES scan reached the ${MAX_RECEIPTS_SCAN_ROWS}-receipt cap; narrow sinceDays if older receipts are not needed.`,
          );
        }

        return textResult({
          custname,
          asOfDate: asOf.isoDate,
          window: { sinceDays: params.sinceDays, sinceDate },
          draftReceipts: analysis.draftReceipts,
          hasDraftReceipts: analysis.hasDraftReceipts,
          recentReceipts: analysis.recentReceipts,
          postDatedCheques: analysis.postDatedCheques,
          postDatedChequesTotal: analysis.postDatedChequesTotal,
          bouncedOrStornoCheques: analysis.bouncedOrStornoCheques,
          bouncedOrStornoChequesTotal: analysis.bouncedOrStornoChequesTotal,
          paymentBehavior: analysis.paymentBehavior,
          counts: {
            receiptsScanned: scan.rows.length,
            draftReceipts: analysis.draftReceipts.length,
            recentReceipts: analysis.recentReceipts.length,
            postDatedCheques: analysis.postDatedCheques.length,
            bouncedOrStornoCheques: analysis.bouncedOrStornoCheques.length,
          },
          complete: scan.complete,
          ...(warnings.length ? { warnings } : {}),
        });
      } catch (err) {
        throw toMcpError(err);
      }
    },
  );
}
