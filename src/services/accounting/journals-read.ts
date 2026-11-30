import type { PriorityClient } from '../../client/priority-client.js';
import { formatCents } from '../../lib/accounting/money.js';
import {
  classifyODataError,
  extractIsoDate,
  fetchAllODataPages,
  fetchAllSubformPages,
  fieldCents,
  odataDateLiteral,
} from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { escapeODataString } from '../../lib/sanitize.js';

/**
 * `acct_je_find` — search Priority journal entries (`FNCTRANS` + optional `FNCITEMS_SUBFORM`)
 * across ALL years (drafts `T*` AND final entries — never applies an implicit date cutoff).
 */

export interface JournalFindInput {
  fncnum?: string;
  fncRef?: string;
  /** Additional FNCREF values to match in the same lookup (e.g. dual-format legacy `BL:` keys). */
  altFncRefs?: string[];
  booknum?: string;
  fromDate?: string;
  toDate?: string;
  pattern?: string;
  draftsOnly?: boolean;
  finalOnly?: boolean;
  includeLines?: boolean;
  maxPages?: number;
}

const JE_MONEY_FIELDS = new Set([
  'SUMDEBIT',
  'SUMCREDIT',
  'DEBIT1',
  'CREDIT1',
  'DEBIT5',
  'CREDIT5',
  'DEBIT',
  'CREDIT',
]);

const TEMP_JE_RE = /^T\d+$/;

export async function runJournalFind(
  client: PriorityClient,
  input: JournalFindInput,
  now = Date.now(),
): Promise<AccountingOutcome> {
  const filters: string[] = [];
  const exactLookup = Boolean(
    input.fncnum || input.fncRef || input.altFncRefs?.length || input.booknum,
  );

  if (!exactLookup && !input.fromDate && !input.toDate && !input.pattern) {
    return {
      status: 'refused',
      step: 'acct_je_find',
      verified: false,
      nextAction: 'human-decision',
      refusal: {
        code: 'FILTER_REQUIRED',
        detail:
          'Supply at least one filter (fncnum, fncRef, booknum, pattern, or fromDate/toDate) to avoid an unbounded full-table FNCTRANS scan.',
      },
    };
  }

  if (input.fncnum) {
    filters.push(`FNCNUM eq '${escapeODataString(input.fncnum.trim())}'`);
  }
  const refs = [
    ...(input.fncRef ? [input.fncRef.trim()] : []),
    ...(input.altFncRefs ?? []).map((r) => r.trim()),
  ].filter(Boolean);
  if (refs.length === 1) {
    filters.push(`FNCREF eq '${escapeODataString(refs[0])}'`);
  } else if (refs.length > 1) {
    const clauses = [...new Set(refs)].map((r) => `FNCREF eq '${escapeODataString(r)}'`);
    filters.push(`(${clauses.join(' or ')})`);
  }
  if (input.booknum) {
    const bn = escapeODataString(input.booknum.trim());
    filters.push(`(BOOKNUM eq '${bn}' or BOOKNUM2 eq '${bn}')`);
  }
  if (input.pattern) {
    filters.push(`FNCPATNAME eq '${escapeODataString(input.pattern.trim())}'`);
  }
  if (input.fromDate) {
    filters.push(`BALDATE ge ${odataDateLiteral(input.fromDate)}`);
  }
  if (input.toDate) {
    filters.push(`BALDATE le ${odataDateLiteral(input.toDate)}`);
  }
  if (input.finalOnly) {
    filters.push("FINAL eq 'Y'");
  } else if (input.draftsOnly) {
    filters.push("FINAL ne 'Y'");
  }

  const includeLines = input.includeLines ?? exactLookup;

  try {
    const res = await fetchAllODataPages<Record<string, unknown>>(client, 'FNCTRANS', {
      filter: filters.join(' and '),
      select: [
        'FNCNUM',
        'FNCREF',
        'BOOKNUM',
        'BOOKNUM2',
        'FNCPATNAME',
        'CURDATE',
        'BALDATE',
        'VATDATE',
        'DETAILS',
        'FINAL',
        'STORNOFLAG',
        'STOFNCNUM',
        'CODE3',
        'SUMDEBIT',
        'SUMCREDIT',
      ],
      moneyFields: JE_MONEY_FIELDS,
      maxPages: input.maxPages ?? 30,
      cache: false,
    });

    const warnings = [...res.warnings];
    let complete = res.complete;
    let totalDebit = 0n;
    let totalCredit = 0n;
    let draftCount = 0;
    let finalCount = 0;
    let halfStateCount = 0;

    const entries: Array<Record<string, unknown>> = [];

    for (const row of res.rows) {
      const fncnum = String(row.FNCNUM ?? '').trim();
      const isDraft = TEMP_JE_RE.test(fncnum);
      const isFinal =
        String(row.FINAL ?? '')
          .trim()
          .toUpperCase() === 'Y';
      const halfState = isDraft && isFinal;

      if (input.draftsOnly && !isDraft) continue;
      if (input.finalOnly && (isDraft || !isFinal)) continue;

      if (isDraft) draftCount++;
      if (!isDraft && isFinal) finalCount++;
      if (halfState) {
        halfStateCount++;
        warnings.push(`Half-state temporary journal detected: ${fncnum} has FINAL='Y'.`);
      }

      let headerDebit = fieldCents(row.SUMDEBIT, warnings);
      let headerCredit = fieldCents(row.SUMCREDIT, warnings);
      let linesOut: Array<Record<string, unknown>> | undefined;

      if (includeLines && fncnum) {
        try {
          const lineRes = await fetchAllSubformPages<Record<string, unknown>>(
            client,
            'FNCTRANS',
            fncnum,
            'FNCITEMS_SUBFORM',
            {
              moneyFields: JE_MONEY_FIELDS,
              maxPages: 10,
              cache: false,
            },
          );
          warnings.push(...lineRes.warnings);
          if (!lineRes.complete) complete = false;
          let lineDebit = 0n;
          let lineCredit = 0n;
          linesOut = lineRes.rows.map((l) => {
            const d = fieldCents(l.DEBIT1 ?? l.DEBIT, warnings);
            const c = fieldCents(l.CREDIT1 ?? l.CREDIT, warnings);
            lineDebit += d;
            lineCredit += c;
            return {
              kline: l.KLINE ?? null,
              accName: l.ACCNAME ?? null,
              debit: formatCents(d),
              credit: formatCents(c),
              fxDebit: formatCents(fieldCents(l.DEBIT5, warnings)),
              fxCredit: formatCents(fieldCents(l.CREDIT5, warnings)),
              fncIRef1: l.FNCIREF1 ?? null,
              details: l.DETAILS ?? null,
              reconNum: l.RECONNUM ?? null,
              ereconNum: l.ERECONNUM ?? null,
            };
          });
          if (headerDebit === 0n && lineDebit > 0n) headerDebit = lineDebit;
          if (headerCredit === 0n && lineCredit > 0n) headerCredit = lineCredit;
        } catch (err) {
          complete = false;
          warnings.push(
            `Could not read FNCITEMS_SUBFORM for ${fncnum}: ${classifyODataError('FNCITEMS_SUBFORM', err).detail}`,
          );
        }
      }

      totalDebit += headerDebit;
      totalCredit += headerCredit;

      entries.push({
        fncnum,
        fncRef: row.FNCREF ?? null,
        booknum: row.BOOKNUM ?? null,
        booknum2: row.BOOKNUM2 ?? null,
        pattern: row.FNCPATNAME ?? null,
        curDate: extractIsoDate(row.CURDATE),
        balDate: extractIsoDate(row.BALDATE),
        vatDate: extractIsoDate(row.VATDATE),
        details: row.DETAILS ?? null,
        final: isFinal,
        isDraft,
        halfState,
        stornoFlag: row.STORNOFLAG ?? null,
        stornoFncnum: row.STOFNCNUM ?? null,
        fxCurrency: row.CODE3 ?? null,
        sumDebit: formatCents(headerDebit),
        sumCredit: formatCents(headerCredit),
        balanced: headerDebit === headerCredit,
        ...(linesOut !== undefined ? { lines: linesOut } : {}),
      });
    }

    return {
      status: complete ? 'done' : 'incomplete',
      step: 'acct_je_find',
      verified: complete,
      totals: {
        totalDebit: formatCents(totalDebit),
        totalCredit: formatCents(totalCredit),
        diff: formatCents(totalDebit - totalCredit),
      },
      counts: {
        matched: entries.length,
        drafts: draftCount,
        finals: finalCount,
        halfStates: halfStateCount,
      },
      completeness: {
        complete,
        source: includeLines ? 'FNCTRANS + FNCITEMS_SUBFORM' : 'FNCTRANS',
        observedAt: res.observedAt,
      },
      nextAction: complete ? 'none' : 'retry-read',
      ...(warnings.length ? { warnings } : {}),
      entries,
    };
  } catch (err) {
    const c = classifyODataError('FNCTRANS', err);
    return {
      status: 'incomplete',
      step: 'acct_je_find',
      verified: false,
      completeness: {
        complete: false,
        source: 'FNCTRANS',
        observedAt: new Date(now).toISOString(),
      },
      nextAction: c.kind === 'api-flag-off' ? 'admin-config' : 'retry-read',
      refusal: {
        code: c.kind === 'api-flag-off' ? 'API_FLAG_OFF' : 'FNCTRANS_READ_FAILED',
        detail: c.detail,
      },
    };
  }
}
