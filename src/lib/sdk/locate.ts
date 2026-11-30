import { withTimeout } from '../../client/web-sdk.js';
import { parseDecimalToCents, parseSdkAmount } from '../accounting/money.js';
import { SdkContractError } from './errors.js';
import type { LocateMatchPredicate, LocateSpec, SdkFormHandle, WebSdkRow } from './types.js';

export const DEFAULT_MAX_SDK_PAGES = 50;

/** Extract numeric row indices sorted ascending from a Priority Web SDK `getRows` bag. */
export function numericRows(
  bag: Record<string, WebSdkRow> | undefined,
): Array<[number, WebSdkRow]> {
  return Object.entries(bag ?? {})
    .filter(([k]) => /^\d+$/.test(k))
    .map(([k, v]) => [Number(k), v] as [number, WebSdkRow])
    .sort((a, b) => a[0] - b[0]);
}

export interface ReadAllRowsOptions {
  stepTimeoutMs: number;
  maxPages?: number;
  failure?: () => Error | undefined;
}

/**
 * Paginate `form.getRows(fromRow)` until Priority returns no additional rows.
 * Refuses with `SEARCH_INCOMPLETE` if `maxPages` is reached while new rows are still arriving.
 */
export async function readAllFormRows(
  form: Pick<SdkFormHandle, 'getRows'>,
  formName: string,
  options: ReadAllRowsOptions,
): Promise<Array<[number, WebSdkRow]>> {
  const maxPages = Math.max(1, options.maxPages ?? DEFAULT_MAX_SDK_PAGES);
  const collected = new Map<number, WebSdkRow>();
  let fromRow = 1;
  let lastPageSize = 0;

  for (let page = 0; page < maxPages; page++) {
    const res = await withTimeout(
      form.getRows(fromRow),
      options.stepTimeoutMs,
      `getRows(${formName},${fromRow})`,
    );
    const err = options.failure?.();
    if (err) throw err;

    const batch = numericRows(res?.[formName]);
    if (batch.length === 0) {
      return [...collected.entries()].sort((a, b) => a[0] - b[0]);
    }

    let added = 0;
    let maxIdx = fromRow - 1;
    for (const [idx, row] of batch) {
      if (!collected.has(idx)) {
        collected.set(idx, row);
        added++;
      }
      if (idx > maxIdx) maxIdx = idx;
    }

    if (added === 0) {
      // Server repeated the same window; stop safely instead of looping forever.
      return [...collected.entries()].sort((a, b) => a[0] - b[0]);
    }

    // If a subsequent page is strictly shorter than the first full page, we have reached the end.
    // On page 0 we still probe once more unless we want to guarantee multi-page completeness;
    // however, Priority's standard page size can be small or large, so probing `maxIdx + 1` once
    // guarantees we never miss page 2 when page 1 happened to equal the page size.
    const prevPageSize = lastPageSize;
    lastPageSize = batch.length;
    fromRow = maxIdx + 1;

    if (page > 0 && batch.length < prevPageSize) {
      return [...collected.entries()].sort((a, b) => a[0] - b[0]);
    }
  }

  // Probe whether additional rows exist beyond `maxPages`.
  const probe = await withTimeout(
    form.getRows(fromRow),
    options.stepTimeoutMs,
    `getRows(${formName},${fromRow})`,
  );
  const err = options.failure?.();
  if (err) throw err;
  const extra = numericRows(probe?.[formName]).filter(([idx]) => !collected.has(idx));
  if (extra.length > 0) {
    throw new SdkContractError(
      'SEARCH_INCOMPLETE',
      `SDK pagination on ${formName} exceeded maxPages=${maxPages} (${collected.size} rows read); refusing to decide on partial rows.`,
    );
  }
  return [...collected.entries()].sort((a, b) => a[0] - b[0]);
}

export function matchesLocatePredicate(
  row: WebSdkRow,
  predicate: LocateMatchPredicate | undefined,
): boolean {
  if (!predicate) return true;

  if (predicate.equals) {
    for (const [col, expected] of Object.entries(predicate.equals)) {
      const actual = row[col];
      if (actual === undefined || actual === null) return false;
      if (String(actual).trim() !== String(expected).trim()) return false;
    }
  }

  if (predicate.amountFields) {
    for (const [col, expectedDecimal] of Object.entries(predicate.amountFields)) {
      const expectedCents = parseDecimalToCents(expectedDecimal);
      try {
        const actualCents = parseSdkAmount(row[col]);
        if (actualCents !== expectedCents) return false;
      } catch {
        return false;
      }
    }
  }

  if (predicate.emptyFields) {
    for (const col of predicate.emptyFields) {
      const v = row[col];
      if (v !== undefined && v !== null && String(v).trim() !== '') return false;
    }
  }

  if (predicate.regexFields) {
    for (const [col, pattern] of Object.entries(predicate.regexFields)) {
      const v = row[col];
      if (v === undefined || v === null) return false;
      if (!new RegExp(pattern).test(String(v))) return false;
    }
  }

  return true;
}

/**
 * Apply a declarative `LocateSpec` filter, read all pages, evaluate in-memory predicates, and
 * return matching rows (enforcing uniqueness when `requireUnique !== false`).
 */
export async function locateSdkRows(
  form: Pick<SdkFormHandle, 'setSearchFilter' | 'getRows'>,
  spec: LocateSpec,
  options: { stepTimeoutMs: number; failure?: () => Error | undefined },
): Promise<{ all: Array<[number, WebSdkRow]>; matches: Array<[number, WebSdkRow]> }> {
  if (spec.filter.length > 0) {
    await withTimeout(
      form.setSearchFilter({
        or: spec.or ?? 0,
        ignorecase: spec.ignorecase ?? 0,
        QueryValues: spec.filter.map((c) => ({
          field: c.field,
          fromval: c.fromval,
          ...(c.toval !== undefined ? { toval: c.toval } : {}),
          op: c.op ?? '=',
        })),
      }),
      options.stepTimeoutMs,
      `setSearchFilter(${spec.form})`,
    );
    const err = options.failure?.();
    if (err) throw err;
  }

  const all = await readAllFormRows(form, spec.form, {
    stepTimeoutMs: options.stepTimeoutMs,
    maxPages: spec.maxPages,
    failure: options.failure,
  });

  const matches = all.filter(([, row]) => matchesLocatePredicate(row, spec.match));
  if (spec.requireUnique !== false) {
    if (matches.length === 0) {
      throw new SdkContractError(
        'ROW_NOT_FOUND',
        `SDK locate on ${spec.form} matched 0 rows out of ${all.length} returned.`,
      );
    }
    if (matches.length > 1) {
      throw new SdkContractError(
        'ROW_NOT_UNIQUE',
        `SDK locate on ${spec.form} matched ${matches.length} rows; expected exactly 1.`,
      );
    }
  }

  return { all, matches };
}
