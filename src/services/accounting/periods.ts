import type { PriorityClient } from '../../client/priority-client.js';
import {
  classifyODataError,
  extractIsoDate,
  fetchAllODataPages,
} from '../../lib/accounting/odata-read.js';
import { type AccDatesRow, evaluatePeriodDates } from '../../lib/accounting/period.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';

/**
 * `acct_period_status` — uncached read of Priority accounting periods (`ACCDATES`).
 * Fails closed (`unknown`) whenever a requested date cannot be proven open.
 */

export interface PeriodStatusInput {
  dates?: string[];
  year?: number;
}

export async function runPeriodStatus(
  client: PriorityClient,
  input: PeriodStatusInput = {},
  now = Date.now(),
): Promise<AccountingOutcome> {
  try {
    const page = await fetchAllODataPages<AccDatesRow>(client, 'ACCDATES', {
      cache: false,
      pageSize: 500,
      maxPages: 10,
    });

    const allRows = page.rows;
    const filteredRows = input.year
      ? allRows.filter((row) => {
          const from = extractIsoDate(row.FROMDATE ?? row.STARTDATE ?? row.CURDATE);
          const to = extractIsoDate(row.TODATE ?? row.ENDDATE ?? row.CURDATE);
          const yr = String(input.year);
          return Boolean(from?.startsWith(yr) || to?.startsWith(yr));
        })
      : allRows;

    const periods = filteredRows.map((row) => ({
      fromDate: extractIsoDate(row.FROMDATE ?? row.STARTDATE ?? row.CURDATE),
      toDate: extractIsoDate(row.TODATE ?? row.ENDDATE ?? row.CURDATE),
      openFlag: row.OPENFLAG ?? null,
      closedFlag: row.CLOSED ?? row.CLOSEFLAG ?? null,
      statusDesc: row.STATDES ?? null,
    }));

    const dateChecks = input.dates?.length
      ? evaluatePeriodDates(input.dates, allRows, now)
      : undefined;

    const complete = page.complete && allRows.length > 0;
    const warnings = [...page.warnings];
    if (allRows.length === 0) {
      warnings.push('ACCDATES returned 0 rows; period open status cannot be proven.');
    }

    return {
      status: complete ? 'done' : 'incomplete',
      step: 'acct_period_status',
      verified: complete,
      counts: {
        totalPeriods: allRows.length,
        returnedPeriods: periods.length,
        ...(dateChecks
          ? {
              checkedDates: dateChecks.dates.length,
              openDates: dateChecks.dates.filter((d) => d.status === 'open').length,
              closedDates: dateChecks.dates.filter((d) => d.status === 'closed').length,
              unknownDates: dateChecks.dates.filter((d) => d.status === 'unknown').length,
            }
          : {}),
      },
      completeness: {
        complete,
        source: 'ACCDATES',
        observedAt: page.observedAt,
      },
      nextAction: complete ? 'none' : 'admin-config',
      ...(warnings.length ? { warnings } : {}),
      ...(dateChecks ? { dateChecks } : {}),
      periods,
    };
  } catch (err) {
    const classified = classifyODataError('ACCDATES', err);
    return {
      status: 'incomplete',
      step: 'acct_period_status',
      verified: false,
      completeness: {
        complete: false,
        source: 'ACCDATES',
        observedAt: new Date(now).toISOString(),
      },
      nextAction: classified.kind === 'api-flag-off' ? 'admin-config' : 'retry-read',
      refusal: {
        code: classified.kind === 'api-flag-off' ? 'API_FLAG_OFF' : 'ACCDATES_UNREADABLE',
        detail: classified.detail,
      },
      ...(input.dates?.length
        ? {
            dateChecks: {
              checkedAt: new Date(now).toISOString(),
              source: 'ACCDATES',
              allOpen: false,
              dates: [...new Set(input.dates)].sort().map((date) => ({
                date,
                status: 'unknown',
                detail: classified.detail,
              })),
            },
          }
        : {}),
    };
  }
}
