import { PriorityError } from '../../client/errors.js';
import { ODataBuilder } from '../../client/odata-builder.js';
import type { PriorityClient } from '../../client/priority-client.js';
import { isApiFlagOffError } from '../forms.js';
import type { RecordKey } from '../record-key.js';
import { parseDecimalToCents, parseODataJsonWithDecimals } from './money.js';

/**
 * Strict, decimal-exact OData pagination & error-classification helpers for accounting reads.
 *
 * Key invariants:
 *  - Defaults to `cache: false` so accounting snapshots never read stale balances.
 *  - When `moneyFields` is supplied, reads `rawText: true` and runs `parseODataJsonWithDecimals`
 *    (JSON.parse reviver `context.source`) so monetary values become exact `bigint` cents without
 *    ever passing through IEEE-754 float accumulation.
 *  - Never guesses completeness: hitting `maxPages` or seeing a non-monotonic key sets
 *    `complete: false` explicitly.
 */

export interface PaginatedODataOptions {
  filter?: string;
  select?: string[];
  expand?: string[];
  orderBy?: Array<{ field: string; dir?: 'asc' | 'desc' }>;
  pageSize?: number;
  maxPages?: number;
  /** Field names to parse lexically into exact `bigint` minor units (agorot/cents). */
  moneyFields?: ReadonlySet<string>;
  /** Verify strictly ascending numeric values on this column across pages (e.g. `KLINE`). */
  strictAscendingKey?: string;
  /** Default false for accounting accuracy. */
  cache?: boolean;
}

export interface PaginatedODataResult<T> {
  rows: T[];
  complete: boolean;
  pagesRead: number;
  stopReason: 'exhausted' | 'max-pages' | 'non-monotonic-key';
  warnings: string[];
  observedAt: string;
}

export type ClassifiedReadFailure =
  | { kind: 'api-flag-off'; form: string; detail: string }
  | { kind: 'absent'; form: string; detail: string }
  | { kind: 'permission-denied'; form: string; detail: string }
  | { kind: 'error'; form: string; detail: string };

export function classifyODataError(form: string, err: unknown): ClassifiedReadFailure {
  if (isApiFlagOffError(err)) {
    return {
      kind: 'api-flag-off',
      form,
      detail: `Form '${form}' exists in Priority but its "Available for API" (FORMLIMITED) flag is OFF.`,
    };
  }
  if (err instanceof PriorityError && err.statusCode === 404) {
    return {
      kind: 'absent',
      form,
      detail: `Form '${form}' returned 404 (not exposed as an OData entity set).`,
    };
  }
  if (err instanceof PriorityError && (err.statusCode === 401 || err.statusCode === 403)) {
    return {
      kind: 'permission-denied',
      form,
      detail: `Form '${form}' denied read access (HTTP ${err.statusCode}).`,
    };
  }
  return {
    kind: 'error',
    form,
    detail: err instanceof Error ? err.message : String(err),
  };
}

interface RawODataPage<T> {
  value?: T[];
  '@odata.nextLink'?: string;
}

function buildQuery(options: PaginatedODataOptions, skip: number, top: number): string {
  const qb = new ODataBuilder();
  if (options.filter) qb.filter(options.filter);
  if (options.select?.length) qb.select(...options.select);
  if (options.expand?.length) qb.expand(...options.expand);
  for (const ord of options.orderBy ?? []) {
    qb.orderBy(ord.field, ord.dir ?? 'asc');
  }
  qb.top(top);
  if (skip > 0) qb.skip(skip);
  return qb.build();
}

function parsePagePayload<T>(
  raw: string | RawODataPage<T>,
  moneyFields: ReadonlySet<string> | undefined,
  warnings: string[],
): RawODataPage<T> {
  if (typeof raw === 'string') {
    if (moneyFields && moneyFields.size > 0) {
      const parsed = parseODataJsonWithDecimals<RawODataPage<T>>(raw, moneyFields, {
        allowFloatResidue: true,
        warnings,
      });
      return parsed.data ?? { value: [] };
    }
    return (JSON.parse(raw) as RawODataPage<T>) ?? { value: [] };
  }
  return raw ?? { value: [] };
}

function checkMonotonicKey<T>(
  rows: T[],
  keyField: string,
  prevMax: number | undefined,
): { ok: boolean; nextMax: number | undefined; detail?: string } {
  let max = prevMax;
  for (const row of rows) {
    const val = (row as Record<string, unknown>)[keyField];
    const num = typeof val === 'number' ? val : Number(val);
    if (!Number.isFinite(num)) {
      return {
        ok: false,
        nextMax: max,
        detail: `Row has non-numeric ${keyField} (${String(val)}).`,
      };
    }
    if (max !== undefined && num <= max) {
      return {
        ok: false,
        nextMax: max,
        detail: `Non-monotonic ${keyField}: observed ${num} after ${max}.`,
      };
    }
    max = num;
  }
  return { ok: true, nextMax: max };
}

/**
 * Paginate an OData entity collection cleanly with optional lexical decimal parsing and
 * strict completeness accounting.
 */
export async function fetchAllODataPages<T = Record<string, unknown>>(
  client: PriorityClient,
  form: string,
  options: PaginatedODataOptions = {},
): Promise<PaginatedODataResult<T>> {
  const pageSize = Math.max(1, Math.min(1000, options.pageSize ?? 500));
  const maxPages = Math.max(1, options.maxPages ?? 40);
  const useRaw = Boolean(options.moneyFields && options.moneyFields.size > 0);
  const cache = options.cache ?? false;

  const rows: T[] = [];
  const warnings: string[] = [];
  let pagesRead = 0;
  let nextLink: string | undefined;
  let skip = 0;
  let lastKeyValue: number | undefined;

  while (pagesRead < maxPages) {
    let rawPage: string | RawODataPage<T>;
    if (nextLink) {
      rawPage = (await client.listNext<T>(nextLink, {
        rawText: useRaw,
      })) as unknown as string | RawODataPage<T>;
    } else {
      const query = buildQuery(options, skip, pageSize);
      rawPage = await client.request<string | RawODataPage<T>>(form, undefined, query, {
        cache,
        rawText: useRaw,
      });
    }
    pagesRead++;

    const page = parsePagePayload<T>(rawPage, options.moneyFields, warnings);
    const batch = Array.isArray(page.value) ? page.value : [];

    if (options.strictAscendingKey && batch.length > 0) {
      const check = checkMonotonicKey(batch, options.strictAscendingKey, lastKeyValue);
      if (!check.ok) {
        warnings.push(check.detail ?? `Non-monotonic ${options.strictAscendingKey}`);
        rows.push(...batch);
        return {
          rows,
          complete: false,
          pagesRead,
          stopReason: 'non-monotonic-key',
          warnings,
          observedAt: new Date().toISOString(),
        };
      }
      lastKeyValue = check.nextMax;
    }

    rows.push(...batch);

    if (typeof page['@odata.nextLink'] === 'string' && page['@odata.nextLink'].length > 0) {
      nextLink = page['@odata.nextLink'];
      continue;
    }

    nextLink = undefined;
    if (batch.length < pageSize) {
      return {
        rows,
        complete: true,
        pagesRead,
        stopReason: 'exhausted',
        warnings,
        observedAt: new Date().toISOString(),
      };
    }
    skip += batch.length;
  }

  warnings.push(
    `Pagination on ${form} reached maxPages=${maxPages} (${rows.length} rows); additional rows may exist.`,
  );
  return {
    rows,
    complete: false,
    pagesRead,
    stopReason: 'max-pages',
    warnings,
    observedAt: new Date().toISOString(),
  };
}

/**
 * Paginate a Priority OData subform (e.g. `ACCOUNTS('1010')/ACCFNCITEMS2_SUBFORM` or
 * `BANKPAGES(...)/BANKLINES_SUBFORM`) with exact lexical decimals and completeness tracking.
 */
export async function fetchAllSubformPages<T = Record<string, unknown>>(
  client: PriorityClient,
  form: string,
  key: RecordKey,
  subform: string,
  options: PaginatedODataOptions = {},
): Promise<PaginatedODataResult<T>> {
  const pageSize = Math.max(1, Math.min(1000, options.pageSize ?? 500));
  const maxPages = Math.max(1, options.maxPages ?? 40);
  const useRaw = Boolean(options.moneyFields && options.moneyFields.size > 0);
  const cache = options.cache ?? false;

  const rows: T[] = [];
  const warnings: string[] = [];
  let pagesRead = 0;
  let nextLink: string | undefined;
  let skip = 0;
  let lastKeyValue: number | undefined;

  while (pagesRead < maxPages) {
    let rawPage: string | RawODataPage<T>;
    if (nextLink) {
      rawPage = (await client.listNext<T>(nextLink, {
        rawText: useRaw,
      })) as unknown as string | RawODataPage<T>;
    } else {
      const query = buildQuery(options, skip, pageSize);
      rawPage = (await client.listSubform<T>(form, key, subform, query, {
        cache,
        rawText: useRaw,
      })) as unknown as string | RawODataPage<T>;
    }
    pagesRead++;

    const page = parsePagePayload<T>(rawPage, options.moneyFields, warnings);
    const batch = Array.isArray(page.value) ? page.value : [];

    if (options.strictAscendingKey && batch.length > 0) {
      const check = checkMonotonicKey(batch, options.strictAscendingKey, lastKeyValue);
      if (!check.ok) {
        warnings.push(check.detail ?? `Non-monotonic ${options.strictAscendingKey}`);
        rows.push(...batch);
        return {
          rows,
          complete: false,
          pagesRead,
          stopReason: 'non-monotonic-key',
          warnings,
          observedAt: new Date().toISOString(),
        };
      }
      lastKeyValue = check.nextMax;
    }

    rows.push(...batch);

    if (typeof page['@odata.nextLink'] === 'string' && page['@odata.nextLink'].length > 0) {
      nextLink = page['@odata.nextLink'];
      continue;
    }

    nextLink = undefined;
    if (batch.length < pageSize) {
      return {
        rows,
        complete: true,
        pagesRead,
        stopReason: 'exhausted',
        warnings,
        observedAt: new Date().toISOString(),
      };
    }
    skip += batch.length;
  }

  warnings.push(
    `Subform pagination on ${form}/${subform} reached maxPages=${maxPages} (${rows.length} rows); additional rows may exist.`,
  );
  return {
    rows,
    complete: false,
    pagesRead,
    stopReason: 'max-pages',
    warnings,
    observedAt: new Date().toISOString(),
  };
}

/** Extract an exact bigint cent value from a parsed OData field, returning 0n for null/empty. */
export function fieldCents(value: unknown, warnings?: string[]): bigint {
  if (typeof value === 'bigint') return value;
  if (value === null || value === undefined || value === '') return 0n;
  if (typeof value === 'number' || typeof value === 'string') {
    return parseDecimalToCents(value, { allowFloatResidue: true, warnings });
  }
  return 0n;
}

/** Extract YYYY-MM-DD from a Priority ISO timestamp string, or null. */
export function extractIsoDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null;
}

/** Format a Priority OData date boundary literal (ISO UTC midnight). */
export function odataDateLiteral(isoDate: string): string {
  return `${isoDate}T00:00:00Z`;
}
