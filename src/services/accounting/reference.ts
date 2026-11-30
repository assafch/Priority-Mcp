import type { PriorityClient } from '../../client/priority-client.js';
import { formatCents } from '../../lib/accounting/money.js';
import {
  classifyODataError,
  fetchAllODataPages,
  fieldCents,
} from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import type { SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';

/**
 * `acct_reference_data` — read-only accounting master catalogs with OData-first + SDK fallback.
 *
 * Catalogs:
 *  - `accounts`      -> ACCOUNTS (GL chart of accounts with exact-cent current balance)
 *  - `cashbooks`     -> CASH_BANKS enriched with ACCOUNTS (CASHNAME <-> internal CASH ID <-> ACCNAME)
 *  - `patterns`      -> FNCPATTERNS
 *  - `btcodes`       -> BANKTRANSTYPES
 *  - `reconMethods`  -> RECONMETHODS
 *  - `reconTypes`    -> RECONTYPES
 */

export type ReferenceCatalog =
  | 'accounts'
  | 'cashbooks'
  | 'patterns'
  | 'btcodes'
  | 'reconMethods'
  | 'reconTypes';

export interface ReferenceDataInput {
  catalog: ReferenceCatalog;
  prefix?: string;
  maxPages?: number;
}

export interface ReferenceDataDeps {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
  now?: () => number;
}

const CATALOG_FORMS: Record<ReferenceCatalog, string> = {
  accounts: 'ACCOUNTS',
  cashbooks: 'CASH_BANKS',
  patterns: 'FNCPATTERNS',
  btcodes: 'BANKTRANSTYPES',
  reconMethods: 'RECONMETHODS',
  reconTypes: 'RECONTYPES',
};

function classifyCashbookKind(row: Record<string, unknown>): 'bank' | 'card' | 'cash' | 'unknown' {
  const raw = `${String(row.CASHTYPE ?? row.TYPE ?? '')} ${String(row.CASHDES ?? row.ACCDES ?? '')}`
    .toLowerCase()
    .trim();
  if (/credit|card|אשראי|כרטיס|כ\.א/.test(raw)) return 'card';
  if (/bank|בנק|עו"ש|עוש/.test(raw)) return 'bank';
  if (/petty|cash|קופה/.test(raw)) return 'cash';
  return 'unknown';
}

async function readCatalogWithFallback(
  client: PriorityClient,
  form: string,
  options: {
    select?: string[];
    filter?: string;
    moneyFields?: ReadonlySet<string>;
    maxPages?: number;
    runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
  },
): Promise<
  | {
      ok: true;
      source: 'odata' | 'sdk';
      rows: Record<string, unknown>[];
      complete: boolean;
      warnings: string[];
      observedAt: string;
    }
  | {
      ok: false;
      code: string;
      detail: string;
      isApiFlagOff: boolean;
    }
> {
  try {
    const res = await fetchAllODataPages<Record<string, unknown>>(client, form, {
      select: options.select,
      filter: options.filter,
      moneyFields: options.moneyFields,
      maxPages: options.maxPages ?? 20,
      cache: false,
    });
    return {
      ok: true,
      source: 'odata',
      rows: res.rows,
      complete: res.complete,
      warnings: res.warnings,
      observedAt: res.observedAt,
    };
  } catch (err) {
    const classified = classifyODataError(form, err);
    if (classified.kind === 'api-flag-off' && options.runSdkJob) {
      const sdkRes = await options.runSdkJob({
        kind: 'form-read',
        contract: { form, autoRetrieve: 1, maxPages: options.maxPages ?? 20 },
      });
      if (sdkRes.ok) {
        return {
          ok: true,
          source: 'sdk',
          rows: sdkRes.rows ?? [],
          complete: true,
          warnings: [`OData FORMLIMITED is OFF for ${form}; read via Web SDK fallback.`],
          observedAt: new Date().toISOString(),
        };
      }
      return {
        ok: false,
        code: sdkRes.errorCode ?? 'SDK_FALLBACK_FAILED',
        detail: `${classified.detail} Web SDK fallback also failed: ${sdkRes.error ?? 'unknown'}.`,
        isApiFlagOff: true,
      };
    }
    return {
      ok: false,
      code: classified.kind === 'api-flag-off' ? 'API_FLAG_OFF' : 'CATALOG_READ_FAILED',
      detail: classified.detail,
      isApiFlagOff: classified.kind === 'api-flag-off',
    };
  }
}

export async function runReferenceData(
  client: PriorityClient,
  input: ReferenceDataInput,
  deps: ReferenceDataDeps = {},
): Promise<AccountingOutcome> {
  const now = deps.now ? deps.now() : Date.now();
  const form = CATALOG_FORMS[input.catalog];
  const prefix = input.prefix?.trim().toUpperCase();

  if (input.catalog === 'accounts') {
    const res = await readCatalogWithFallback(client, 'ACCOUNTS', {
      select: ['ACCNAME', 'ACCDES', 'CASHNAME', 'SECTION', 'CODE', 'BALANCE1', 'STATDES'],
      moneyFields: new Set(['BALANCE1']),
      maxPages: input.maxPages ?? 30,
      runSdkJob: deps.runSdkJob,
    });
    if (!res.ok) {
      return {
        status: 'incomplete',
        step: 'acct_reference_data',
        verified: false,
        completeness: {
          complete: false,
          source: 'ACCOUNTS',
          observedAt: new Date(now).toISOString(),
        },
        nextAction: res.isApiFlagOff ? 'admin-config' : 'retry-read',
        refusal: { code: res.code, detail: res.detail },
      };
    }
    const warnings = [...res.warnings];
    const items = res.rows
      .filter(
        (r) =>
          !prefix ||
          String(r.ACCNAME ?? '')
            .toUpperCase()
            .startsWith(prefix),
      )
      .map((r) => ({
        accName: String(r.ACCNAME ?? ''),
        description: String(r.ACCDES ?? ''),
        cashName: r.CASHNAME ? String(r.CASHNAME) : null,
        section: r.SECTION ?? null,
        currency: r.CODE ?? null,
        balance: formatCents(fieldCents(r.BALANCE1, warnings)),
        status: r.STATDES ?? null,
      }));
    return {
      status: res.complete ? 'done' : 'incomplete',
      step: 'acct_reference_data',
      verified: res.complete,
      counts: { total: res.rows.length, returned: items.length },
      completeness: {
        complete: res.complete,
        source: `ACCOUNTS (${res.source})`,
        observedAt: res.observedAt,
      },
      nextAction: res.complete ? 'none' : 'human-decision',
      ...(warnings.length ? { warnings } : {}),
      catalog: input.catalog,
      items,
    };
  }

  if (input.catalog === 'cashbooks') {
    const warnings: string[] = [];
    const cashBanks = await readCatalogWithFallback(client, 'CASH_BANKS', {
      maxPages: input.maxPages ?? 10,
      runSdkJob: deps.runSdkJob,
    });
    const accountsRes = await readCatalogWithFallback(client, 'ACCOUNTS', {
      filter: "CASHNAME ne ''",
      select: ['ACCNAME', 'ACCDES', 'CASHNAME', 'CODE', 'BALANCE1'],
      moneyFields: new Set(['BALANCE1']),
      maxPages: 10,
      runSdkJob: deps.runSdkJob,
    });

    if (!cashBanks.ok && !accountsRes.ok) {
      return {
        status: 'incomplete',
        step: 'acct_reference_data',
        verified: false,
        completeness: {
          complete: false,
          source: 'CASH_BANKS + ACCOUNTS',
          observedAt: new Date(now).toISOString(),
        },
        nextAction: cashBanks.isApiFlagOff ? 'admin-config' : 'retry-read',
        refusal: { code: cashBanks.code, detail: cashBanks.detail },
      };
    }

    const acctByCash = new Map<string, Record<string, unknown>>();
    if (accountsRes.ok) {
      warnings.push(...accountsRes.warnings);
      for (const a of accountsRes.rows) {
        const cn = String(a.CASHNAME ?? '').trim();
        if (cn) acctByCash.set(cn, a);
      }
    } else {
      warnings.push(`Could not enrich cashbooks from ACCOUNTS: ${accountsRes.detail}`);
    }

    const seen = new Set<string>();
    const items: Array<Record<string, unknown>> = [];

    if (cashBanks.ok) {
      warnings.push(...cashBanks.warnings);
      for (const cb of cashBanks.rows) {
        const cashName = String(cb.CASHNAME ?? '').trim();
        if (!cashName) continue;
        if (prefix && !cashName.toUpperCase().startsWith(prefix)) continue;
        seen.add(cashName);
        const acct = acctByCash.get(cashName);
        items.push({
          cashName,
          cashId: cb.CASH ?? null,
          description: String(cb.CASHDES ?? acct?.ACCDES ?? ''),
          accName: String(cb.ACCNAME ?? acct?.ACCNAME ?? '') || null,
          currency: cb.CODE ?? acct?.CODE ?? null,
          kind: classifyCashbookKind({ ...acct, ...cb }),
          balance: acct ? formatCents(fieldCents(acct.BALANCE1, warnings)) : null,
        });
      }
    } else {
      warnings.push(
        `CASH_BANKS unavailable (${cashBanks.detail}); listing cashbooks from ACCOUNTS only (internal CASH IDs missing).`,
      );
      for (const [cashName, acct] of acctByCash.entries()) {
        if (seen.has(cashName)) continue;
        if (prefix && !cashName.toUpperCase().startsWith(prefix)) continue;
        items.push({
          cashName,
          cashId: null,
          description: String(acct.ACCDES ?? ''),
          accName: String(acct.ACCNAME ?? '') || null,
          currency: acct.CODE ?? null,
          kind: classifyCashbookKind(acct),
          balance: formatCents(fieldCents(acct.BALANCE1, warnings)),
        });
      }
    }

    const complete =
      (cashBanks.ok ? cashBanks.complete : false) && (accountsRes.ok ? accountsRes.complete : true);
    return {
      status: complete ? 'done' : 'incomplete',
      step: 'acct_reference_data',
      verified: complete,
      counts: { returned: items.length },
      completeness: {
        complete,
        source: cashBanks.ok ? `CASH_BANKS (${cashBanks.source}) + ACCOUNTS` : 'ACCOUNTS (partial)',
        observedAt: new Date(now).toISOString(),
      },
      nextAction: complete ? 'none' : 'admin-config',
      ...(warnings.length ? { warnings } : {}),
      catalog: input.catalog,
      items,
    };
  }

  // Generic catalog: patterns, btcodes, reconMethods, reconTypes
  const res = await readCatalogWithFallback(client, form, {
    maxPages: input.maxPages ?? 10,
    runSdkJob: deps.runSdkJob,
  });
  if (!res.ok) {
    return {
      status: 'incomplete',
      step: 'acct_reference_data',
      verified: false,
      completeness: { complete: false, source: form, observedAt: new Date(now).toISOString() },
      nextAction: res.isApiFlagOff ? 'admin-config' : 'retry-read',
      refusal: { code: res.code, detail: res.detail },
    };
  }

  const items = prefix
    ? res.rows.filter((r) =>
        Object.values(r).some((v) =>
          String(v ?? '')
            .toUpperCase()
            .startsWith(prefix),
        ),
      )
    : res.rows;

  return {
    status: res.complete ? 'done' : 'incomplete',
    step: 'acct_reference_data',
    verified: res.complete,
    counts: { total: res.rows.length, returned: items.length },
    completeness: {
      complete: res.complete,
      source: `${form} (${res.source})`,
      observedAt: res.observedAt,
    },
    nextAction: res.complete ? 'none' : 'human-decision',
    ...(res.warnings.length ? { warnings: res.warnings } : {}),
    catalog: input.catalog,
    items,
  };
}
