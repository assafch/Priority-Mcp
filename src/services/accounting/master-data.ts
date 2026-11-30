import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { type ExecuteAccountingDeps, executeAccounting } from '../../lib/accounting/execution.js';
import { entityLockClaim } from '../../lib/accounting/locks.js';
import { normalizePartyName } from '../../lib/accounting/math/vat-and-je.js';
import { fetchAllODataPages } from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { escapeODataString } from '../../lib/sanitize.js';

/**
 * `acct_master_data_create` — Tier 2 idempotent master-data creation for:
 *  - `kind: 'supplier'` -> `SUPPLIERS` (exact SUPNAME check + live tax-ID & normalized-name
 *                          collision scan -> refuses `DUPLICATE_CANDIDATE`, never auto-merges)
 *  - `kind: 'account'`  -> `ACCOUNTS`  (exact ACCNAME & OLDNAME check; explicit `section` required)
 */

export interface MasterDataCreateInput {
  kind: 'supplier' | 'account';
  // Supplier fields
  supName?: string;
  supDes?: string;
  vatNum?: string;
  countryName?: string;
  // Account fields
  accName?: string;
  accDes?: string;
  section?: string;
  oldName?: string;
  cashName?: string;
  // Shared
  currency?: string;
  dryRun?: boolean;
}

type MasterDataPlan =
  | {
      kind: 'supplier';
      supName: string;
      supDes: string;
      vatNum?: string;
      currency: string;
      countryName?: string;
    }
  | {
      kind: 'account';
      accName: string;
      accDes: string;
      section: string;
      oldName?: string;
      currency: string;
      cashName?: string;
    };

export async function runMasterDataCreate(
  client: PriorityClient,
  config: Config,
  input: MasterDataCreateInput,
  deps: Pick<ExecuteAccountingDeps, 'stateDir' | 'companyScope' | 'now' | 'checkPeriods'>,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;

  return executeAccounting<MasterDataCreateInput & Record<string, unknown>, MasterDataPlan>(
    {
      input: input as MasterDataCreateInput & Record<string, unknown>,
      dryRun: input.dryRun,
    },
    {
      tool: 'acct_master_data_create',
      tier: 2,
      subjectOf: (i) =>
        i.kind === 'supplier'
          ? `supplier:${(i.supName ?? '').trim()}`
          : `account:${(i.accName ?? '').trim()}`,

      preflight: async (i) => {
        const defaultCurrency = config.accounting?.localCurrency ?? 'ILS';

        if (i.kind === 'supplier') {
          const supName = (i.supName ?? '').trim();
          const supDes = (i.supDes ?? '').trim();
          const vatNum = i.vatNum?.trim() || undefined;
          if (!supName || !supDes) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'SUPPLIER_FIELDS_REQUIRED',
                  detail: 'kind="supplier" requires both supName and supDes.',
                },
              },
            };
          }

          // Live uncached scan of SUPPLIERS to catch exact SUPNAME, tax ID, and normalized name collisions
          const supRes = await fetchAllODataPages<Record<string, unknown>>(client, 'SUPPLIERS', {
            select: ['SUPNAME', 'SUPDES', 'VATNUM', 'WTAXNUM', 'CODE'],
            maxPages: 30,
            cache: false,
          });
          if (!supRes.complete) {
            return {
              kind: 'refused',
              outcome: {
                refusal: {
                  code: 'DUPLICATE_CHECK_INCOMPLETE',
                  detail:
                    'SUPPLIERS scan was incomplete; refusing to create without full duplicate verification.',
                },
              },
            };
          }

          const exact = supRes.rows.find(
            (r) =>
              String(r.SUPNAME ?? '')
                .trim()
                .toUpperCase() === supName.toUpperCase(),
          );
          if (exact) {
            return {
              kind: 'already-done',
              previewSummary: {
                kind: 'supplier',
                supName: exact.SUPNAME,
                supDes: exact.SUPDES ?? null,
                vatNum: exact.VATNUM ?? null,
              },
            };
          }

          const targetNorm = normalizePartyName(supDes);
          const cleanVat = vatNum ? vatNum.replace(/\D/g, '') : undefined;
          const conflicts: Array<Record<string, unknown>> = [];

          for (const row of supRes.rows) {
            const reasons: string[] = [];
            const rowVat = String(row.VATNUM ?? row.WTAXNUM ?? '').replace(/\D/g, '');
            if (cleanVat && rowVat && cleanVat === rowVat) {
              reasons.push('tax-id-match');
            }
            const rowNorm = normalizePartyName(String(row.SUPDES ?? ''));
            if (targetNorm && rowNorm && targetNorm === rowNorm) {
              reasons.push('normalized-name-match');
            }
            if (reasons.length > 0) {
              conflicts.push({
                supName: row.SUPNAME,
                supDes: row.SUPDES,
                vatNum: row.VATNUM ?? null,
                reasons,
              });
            }
          }

          if (conflicts.length > 0) {
            return {
              kind: 'refused',
              outcome: {
                nextAction: 'human-decision',
                candidates: conflicts,
                refusal: {
                  code: 'DUPLICATE_CANDIDATE',
                  detail: `Found ${conflicts.length} existing supplier candidate(s) matching tax ID or normalized name; refusing to auto-merge or create a duplicate.`,
                },
              },
            };
          }

          const currency = i.currency?.trim() || defaultCurrency;
          return {
            kind: 'ready',
            plan: {
              kind: 'supplier',
              supName,
              supDes,
              vatNum,
              currency,
              countryName: i.countryName?.trim() || undefined,
            },
            dates: [],
            lockClaims: [entityLockClaim('event', company, `SUPPLIER:${supName}`)],
            scopeKey: `${company}:acct_master_data_create:supplier:${supName}`,
            previewSummary: {
              kind: 'supplier',
              supName,
              supDes,
              ...(vatNum ? { vatNum } : {}),
              currency,
              ...(i.countryName ? { countryName: i.countryName.trim() } : {}),
            },
          };
        }

        // kind === 'account'
        const accName = (i.accName ?? '').trim();
        const accDes = (i.accDes ?? '').trim();
        const section = (i.section ?? '').trim();
        const oldName = i.oldName?.trim() || undefined;

        if (!accName || !accDes || !section) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'ACCOUNT_FIELDS_REQUIRED',
                detail:
                  'kind="account" requires explicit accName, accDes, and section (never guesses GL sections).',
              },
            },
          };
        }

        const filterClauses = [`ACCNAME eq '${escapeODataString(accName)}'`];
        if (oldName) filterClauses.push(`OLDNAME eq '${escapeODataString(oldName)}'`);
        const accRes = await fetchAllODataPages<Record<string, unknown>>(client, 'ACCOUNTS', {
          filter: filterClauses.join(' or '),
          select: ['ACCNAME', 'ACCDES', 'OLDNAME', 'SECTION', 'CODE'],
          maxPages: 5,
          cache: false,
        });

        const exactAcc = accRes.rows.find(
          (r) =>
            String(r.ACCNAME ?? '')
              .trim()
              .toUpperCase() === accName.toUpperCase(),
        );
        if (exactAcc) {
          return {
            kind: 'already-done',
            previewSummary: {
              kind: 'account',
              accName: exactAcc.ACCNAME,
              accDes: exactAcc.ACCDES ?? null,
              section: exactAcc.SECTION ?? null,
            },
          };
        }

        if (oldName) {
          const oldCollision = accRes.rows.find(
            (r) =>
              String(r.OLDNAME ?? '')
                .trim()
                .toUpperCase() === oldName.toUpperCase(),
          );
          if (oldCollision) {
            return {
              kind: 'refused',
              outcome: {
                nextAction: 'human-decision',
                refusal: {
                  code: 'DUPLICATE_OLDNAME',
                  detail: `OLDNAME '${oldName}' is already assigned to existing account '${String(oldCollision.ACCNAME)}'.`,
                },
              },
            };
          }
        }

        const currency = i.currency?.trim() || defaultCurrency;
        return {
          kind: 'ready',
          plan: {
            kind: 'account',
            accName,
            accDes,
            section,
            oldName,
            currency,
            cashName: i.cashName?.trim() || undefined,
          },
          dates: [],
          lockClaims: [entityLockClaim('event', company, `ACCOUNT:${accName}`)],
          scopeKey: `${company}:acct_master_data_create:account:${accName}`,
          previewSummary: {
            kind: 'account',
            accName,
            accDes,
            section,
            ...(oldName ? { oldName } : {}),
            currency,
            ...(i.cashName ? { cashName: i.cashName.trim() } : {}),
          },
        };
      },

      dispatch: async (_i, plan) => {
        if (plan.kind === 'supplier') {
          await client.create(
            'SUPPLIERS',
            {
              SUPNAME: plan.supName,
              SUPDES: plan.supDes,
              CODE: plan.currency,
              ...(plan.vatNum ? { VATNUM: plan.vatNum } : {}),
              ...(plan.countryName ? { COUNTRYNAME: plan.countryName } : {}),
            },
            { retryMode: 'never' },
          );
          return { dispatched: true, detail: `Created supplier '${plan.supName}'.` };
        }
        await client.create(
          'ACCOUNTS',
          {
            ACCNAME: plan.accName,
            ACCDES: plan.accDes,
            SECTION: plan.section,
            CODE: plan.currency,
            ...(plan.oldName ? { OLDNAME: plan.oldName } : {}),
            ...(plan.cashName ? { CASHNAME: plan.cashName } : {}),
          },
          { retryMode: 'never' },
        );
        return { dispatched: true, detail: `Created GL account '${plan.accName}'.` };
      },

      verify: async (_i, plan) => {
        if (plan.kind === 'supplier') {
          const res = await fetchAllODataPages<Record<string, unknown>>(client, 'SUPPLIERS', {
            filter: `SUPNAME eq '${escapeODataString(plan.supName)}'`,
            select: ['SUPNAME', 'SUPDES', 'VATNUM', 'CODE'],
            maxPages: 2,
            cache: false,
          });
          const row = res.rows[0];
          if (!row || String(row.SUPNAME ?? '').trim() !== plan.supName) {
            return {
              verified: false,
              detail: `Created supplier '${plan.supName}' not visible in uncached SUPPLIERS readback.`,
            };
          }
          return {
            verified: true,
            verifiedRef: plan.supName,
            detail: `Verified supplier '${plan.supName}' (${String(row.SUPDES ?? '')}).`,
            data: { kind: 'supplier', supName: row.SUPNAME, supDes: row.SUPDES },
          };
        }

        const res = await fetchAllODataPages<Record<string, unknown>>(client, 'ACCOUNTS', {
          filter: `ACCNAME eq '${escapeODataString(plan.accName)}'`,
          select: ['ACCNAME', 'ACCDES', 'SECTION', 'OLDNAME', 'CODE'],
          maxPages: 2,
          cache: false,
        });
        const row = res.rows[0];
        if (!row || String(row.ACCNAME ?? '').trim() !== plan.accName) {
          return {
            verified: false,
            detail: `Created GL account '${plan.accName}' not visible in uncached ACCOUNTS readback.`,
          };
        }
        return {
          verified: true,
          verifiedRef: plan.accName,
          detail: `Verified GL account '${plan.accName}' (SECTION=${String(row.SECTION ?? '')}).`,
          data: {
            kind: 'account',
            accName: row.ACCNAME,
            accDes: row.ACCDES,
            section: row.SECTION,
          },
        };
      },
    },
    {
      client,
      config,
      companyScope: company,
      stateDir: deps.stateDir,
      now: deps.now,
      checkPeriods: deps.checkPeriods,
    },
  );
}
