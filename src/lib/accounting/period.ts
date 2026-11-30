import type { PriorityClient } from '../../client/priority-client.js';

/**
 * Uncached Priority accounting period guard (`ACCDATES`).
 *
 * Every accounting write with a value/balance/VAT date checks `ACCDATES` before preview AND
 * again under lock immediately before dispatch. Fails CLOSED on `closed` OR `unknown`.
 */

export type PeriodDateStatus = 'open' | 'closed' | 'unknown';

export interface AccDatesRow {
  FROMDATE?: string | null;
  TODATE?: string | null;
  CURDATE?: string | null;
  STARTDATE?: string | null;
  ENDDATE?: string | null;
  OPENFLAG?: string | null;
  CLOSEFLAG?: string | null;
  CLOSED?: string | null;
  STATDES?: string | null;
  [key: string]: unknown;
}

export interface PeriodDateCheck {
  date: string;
  status: PeriodDateStatus;
  matchedFrom?: string;
  matchedTo?: string;
  detail: string;
}

export interface PeriodProof {
  checkedAt: string;
  source: 'ACCDATES';
  allOpen: boolean;
  dates: PeriodDateCheck[];
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function extractIsoDate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().slice(0, 10);
  return ISO_DATE_RE.test(m) ? m : null;
}

function classifyPeriodRowOpen(row: AccDatesRow): PeriodDateStatus {
  // Priority installations expose either OPENFLAG ('Y'/'N'), CLOSED ('Y'/'N'), or CLOSEFLAG ('Y'/'N').
  const closedFlag = String(row.CLOSED ?? row.CLOSEFLAG ?? '')
    .trim()
    .toUpperCase();
  const openFlag = String(row.OPENFLAG ?? '')
    .trim()
    .toUpperCase();
  if (closedFlag === 'Y') return 'closed';
  if (openFlag === 'N') return 'closed';
  if (openFlag === 'Y') return 'open';
  if (closedFlag === 'N') return 'open';
  const stat = String(row.STATDES ?? '').trim();
  if (/סגור|closed/i.test(stat)) return 'closed';
  if (/פתוח|open/i.test(stat)) return 'open';
  return 'unknown';
}

function isRangeOrFlagRow(row: AccDatesRow): boolean {
  return Boolean(
    extractIsoDate(row.FROMDATE) ||
      extractIsoDate(row.STARTDATE) ||
      extractIsoDate(row.TODATE) ||
      extractIsoDate(row.ENDDATE) ||
      String(row.OPENFLAG ?? '').trim() ||
      String(row.CLOSED ?? '').trim() ||
      String(row.CLOSEFLAG ?? '').trim() ||
      String(row.STATDES ?? '').trim(),
  );
}

export function evaluatePeriodDates(
  dates: readonly string[],
  rows: readonly AccDatesRow[],
  now = Date.now(),
): PeriodProof {
  const uniqueDates = [...new Set(dates)].sort();
  const checked: PeriodDateCheck[] = [];

  // Priority installations expose ACCDATES in one of two schemas:
  //  1. Accounting cutoff-date log ("תאריך חתך להנה״ח"): rows carry `CURDATE` (plus USERLOGIN/UDATE/COSTDATE)
  //     with NO FROMDATE/TODATE/OPENFLAG/CLOSED columns — dates <= max(CURDATE) are locked/closed,
  //     and dates > max(CURDATE) are open.
  //  2. Explicit period-range rows with FROMDATE/TODATE and OPENFLAG/CLOSED/CLOSEFLAG/STATDES.
  const hasRangeOrFlags = rows.some(isRangeOrFlagRow);
  const cutoffDates = !hasRangeOrFlags
    ? rows.map((r) => extractIsoDate(r.CURDATE)).filter((d): d is string => d !== null)
    : [];
  const maxCutoffDate =
    cutoffDates.length > 0 ? cutoffDates.reduce((a, b) => (a >= b ? a : b)) : null;

  for (const date of uniqueDates) {
    if (!ISO_DATE_RE.test(date)) {
      checked.push({
        date,
        status: 'unknown',
        detail: `Invalid ISO date "${date}"; failing closed.`,
      });
      continue;
    }

    if (!hasRangeOrFlags) {
      if (!maxCutoffDate) {
        checked.push({
          date,
          status: 'unknown',
          detail: 'ACCDATES contains no parseable CURDATE cutoff; failing closed.',
        });
        continue;
      }
      if (date <= maxCutoffDate) {
        checked.push({
          date,
          status: 'closed',
          matchedTo: maxCutoffDate,
          detail: `Accounting date ${date} is on or before ACCDATES cutoff ${maxCutoffDate} (locked).`,
        });
      } else {
        checked.push({
          date,
          status: 'open',
          matchedFrom: maxCutoffDate,
          detail: `Accounting date ${date} is after ACCDATES cutoff ${maxCutoffDate} (open).`,
        });
      }
      continue;
    }

    const covering = rows.filter((row) => {
      const from = extractIsoDate(row.FROMDATE ?? row.STARTDATE ?? row.CURDATE);
      const to = extractIsoDate(row.TODATE ?? row.ENDDATE ?? row.CURDATE);
      if (!from || !to) return false;
      return date >= from && date <= to;
    });

    if (covering.length === 0) {
      checked.push({
        date,
        status: 'unknown',
        detail: `No ACCDATES period covers ${date}; failing closed.`,
      });
      continue;
    }

    const statuses = covering.map(classifyPeriodRowOpen);
    const matchedFrom =
      extractIsoDate(covering[0].FROMDATE ?? covering[0].STARTDATE ?? covering[0].CURDATE) ??
      undefined;
    const matchedTo =
      extractIsoDate(covering[0].TODATE ?? covering[0].ENDDATE ?? covering[0].CURDATE) ?? undefined;

    if (statuses.includes('closed')) {
      checked.push({
        date,
        status: 'closed',
        matchedFrom,
        matchedTo,
        detail: `Accounting period covering ${date} is closed.`,
      });
    } else if (statuses.every((s) => s === 'open')) {
      checked.push({
        date,
        status: 'open',
        matchedFrom,
        matchedTo,
        detail: `Accounting period covering ${date} is open.`,
      });
    } else {
      checked.push({
        date,
        status: 'unknown',
        matchedFrom,
        matchedTo,
        detail: `Accounting period status for ${date} could not be proven open; failing closed.`,
      });
    }
  }

  return {
    checkedAt: new Date(now).toISOString(),
    source: 'ACCDATES',
    allOpen: checked.length > 0 && checked.every((d) => d.status === 'open'),
    dates: checked,
  };
}

/**
 * Perform a fresh, uncached `ACCDATES` read and classify every requested date.
 * Never throws on unreachable `ACCDATES` — instead fails closed with `status: 'unknown'`.
 */
export async function checkAccountingPeriods(
  client: Pick<PriorityClient, 'list'>,
  dates: readonly string[],
  now = Date.now(),
): Promise<PeriodProof> {
  if (dates.length === 0) {
    return {
      checkedAt: new Date(now).toISOString(),
      source: 'ACCDATES',
      allOpen: true,
      dates: [],
    };
  }
  try {
    const res = await client.list<AccDatesRow>('ACCDATES', '?$top=500', {
      cache: false,
      retryMode: 'never',
    });
    const rows = res.value ?? [];
    if (rows.length === 0) {
      return {
        checkedAt: new Date(now).toISOString(),
        source: 'ACCDATES',
        allOpen: false,
        dates: [...new Set(dates)].sort().map((date) => ({
          date,
          status: 'unknown',
          detail: 'ACCDATES returned 0 rows; failing closed.',
        })),
      };
    }
    return evaluatePeriodDates(dates, rows, now);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      checkedAt: new Date(now).toISOString(),
      source: 'ACCDATES',
      allOpen: false,
      dates: [...new Set(dates)].sort().map((date) => ({
        date,
        status: 'unknown',
        detail: `Unable to read ACCDATES (${msg}); failing closed.`,
      })),
    };
  }
}
