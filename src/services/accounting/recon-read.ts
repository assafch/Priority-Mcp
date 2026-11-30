import { createHash } from 'node:crypto';
import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import {
  LockContentionError,
  acquireLocks,
  reconWorkspaceLockClaim,
} from '../../lib/accounting/locks.js';
import { formatCents, parseSdkAmount, toCanonicalCents } from '../../lib/accounting/money.js';
import {
  classifyODataError,
  extractIsoDate,
  fetchAllODataPages,
  fieldCents,
} from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { escapeODataString } from '../../lib/sanitize.js';
import type { SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';

/**
 * `acct_recon_workspace` — read-only inspection of Priority's shared reconciliation workspace:
 *  - `kind: 'bank'`    -> `BANKRECONSP` (normalizes SDK sign inversion via `toCanonicalCents`!)
 *  - `kind: 'account'` -> `ACCRECON` (requires explicit `accName`, enforces `setSearchFilter`)
 *
 * Acquires the short cross-process workspace mutex (`recon-ws:...`) during the read when
 * `stateDir` is configured, and returns a deterministic 64-hex `workspaceFingerprint`.
 */

export interface ReconWorkspaceInput {
  kind: 'bank' | 'account';
  accName?: string;
  maxPages?: number;
}

export interface ReconWorkspaceDeps {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
  now?: () => number;
}

const BANK_RECON_MONEY_FIELDS = new Set(['FRST_SUM', 'SUM', 'DEBIT', 'CREDIT']);
const ACC_RECON_MONEY_FIELDS = new Set([
  'DEBIT3',
  'CREDIT3',
  'DEBIT1',
  'CREDIT1',
  'DEBIT',
  'CREDIT',
]);

function computeWorkspaceFingerprint(payload: unknown): string {
  const canonical = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canonical);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v as Record<string, unknown>)
          .sort()
          .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical(payload)))
    .digest('hex');
}

export async function runReconWorkspaceRead(
  client: PriorityClient,
  config: Config,
  input: ReconWorkspaceInput,
  deps: ReconWorkspaceDeps = {},
): Promise<AccountingOutcome> {
  const now = deps.now ? deps.now() : Date.now();

  if (input.kind === 'account' && !input.accName?.trim()) {
    return {
      status: 'refused',
      step: 'acct_recon_workspace',
      verified: false,
      nextAction: 'human-decision',
      refusal: {
        code: 'ACCNAME_REQUIRED',
        detail:
          'ACCRECON opens empty without an account filter; supply accName when kind="account".',
      },
    };
  }

  // Acquire short cross-process workspace mutex during the read when stateDir is configured.
  const stateDir = config.accounting?.stateDir;
  let lock: ReturnType<typeof acquireLocks> | undefined;
  if (stateDir) {
    const claim = reconWorkspaceLockClaim(
      config.accounting?.writerId ?? 'local',
      config.priorityCompany ?? 'default',
      config.accounting?.expectedReconUser ?? 'default',
    );
    try {
      lock = acquireLocks(stateDir, [claim], {
        tool: 'acct_recon_workspace',
        now: () => now,
      });
    } catch (err) {
      if (err instanceof LockContentionError) {
        return {
          status: 'blocked',
          step: 'acct_recon_workspace',
          verified: false,
          nextAction: 'retry-read',
          refusal: {
            code: 'LOCK_CONTENTION',
            detail: err.message,
            key: err.key,
          },
        };
      }
      throw err;
    }
  }

  try {
    const warnings: string[] = [];

    if (input.kind === 'bank') {
      let source: 'odata' | 'sdk' = 'odata';
      let rawRows: Record<string, unknown>[] = [];
      let complete = true;

      try {
        const res = await fetchAllODataPages<Record<string, unknown>>(client, 'BANKRECONSP', {
          moneyFields: BANK_RECON_MONEY_FIELDS,
          maxPages: input.maxPages ?? 30,
          cache: false,
        });
        rawRows = res.rows;
        complete = res.complete;
        warnings.push(...res.warnings);
      } catch (err) {
        const c = classifyODataError('BANKRECONSP', err);
        if (c.kind === 'api-flag-off' && deps.runSdkJob) {
          source = 'sdk';
          const sdkRes = await deps.runSdkJob({
            kind: 'form-read',
            contract: { form: 'BANKRECONSP', autoRetrieve: 1, maxPages: input.maxPages ?? 30 },
          });
          if (!sdkRes.ok) {
            return {
              status: 'incomplete',
              step: 'acct_recon_workspace',
              verified: false,
              completeness: {
                complete: false,
                source: 'BANKRECONSP (sdk)',
                observedAt: new Date(now).toISOString(),
              },
              nextAction: 'retry-read',
              refusal: {
                code: sdkRes.errorCode ?? 'SDK_READ_FAILED',
                detail: `${c.detail} SDK read failed: ${sdkRes.error ?? 'unknown'}.`,
              },
            };
          }
          rawRows = sdkRes.rows ?? [];
          warnings.push(
            'BANKRECONSP read via Web SDK fallback; amounts normalized from SDK inverted sign to canonical OData sign.',
          );
        } else {
          return {
            status: 'incomplete',
            step: 'acct_recon_workspace',
            verified: false,
            completeness: {
              complete: false,
              source: 'BANKRECONSP',
              observedAt: new Date(now).toISOString(),
            },
            nextAction: c.kind === 'api-flag-off' ? 'admin-config' : 'retry-read',
            refusal: {
              code: c.kind === 'api-flag-off' ? 'API_FLAG_OFF' : 'RECON_WORKSPACE_READ_FAILED',
              detail: c.detail,
            },
          };
        }
      }

      const owners = new Set<string>();
      const stagedGroups = new Map<number, bigint>();
      let bookSum = 0n;
      let bankSum = 0n;
      let bookCount = 0;
      let bankCount = 0;

      const rows = rawRows.map((r, idx) => {
        const cashOwner = String(r.FRST_CASHNAME ?? r.CASHNAME ?? '').trim();
        if (cashOwner) owners.add(cashOwner);

        const rawAmount = r.FRST_SUM ?? r.SUM;
        const parsedCents =
          source === 'sdk'
            ? rawAmount !== undefined && rawAmount !== null && String(rawAmount).trim() !== ''
              ? parseSdkAmount(rawAmount)
              : 0n
            : fieldCents(rawAmount, warnings);
        const canonicalCents = toCanonicalCents('BANKRECONSP', source, parsedCents);

        const cond = Number(r.COND ?? 0);
        const side = cond === 1 ? 'books' : cond === 2 ? 'bank' : 'other';
        if (side === 'books') {
          bookCount++;
          bookSum += canonicalCents;
        } else if (side === 'bank') {
          bankCount++;
          bankSum += canonicalCents;
        }

        const reconNum = Number(r.RECONNUM ?? 0);
        if (reconNum > 0) {
          stagedGroups.set(reconNum, (stagedGroups.get(reconNum) ?? 0n) + canonicalCents);
        }

        return {
          rowIndex: idx + 1,
          side,
          cond,
          cashName: cashOwner || null,
          amount: formatCents(canonicalCents),
          date: extractIsoDate(r.CURDATE ?? r.BALDATE ?? r.FNCDATE),
          fncnum: r.FRST_FNCNUM ? String(r.FRST_FNCNUM) : null,
          bpNumA: r.SCND_BPNUMA ? String(r.SCND_BPNUMA) : null,
          ivnum: r.SCND_IVNUM ? String(r.SCND_IVNUM) : null,
          details: r.SCND_DETAILS ?? r.DETAILS ?? null,
          flagged:
            String(r.RECON ?? '')
              .trim()
              .toUpperCase() === 'Y',
          tempReconNum: reconNum,
        };
      });

      const ownerList = [...owners].sort();
      if (ownerList.length > 1) {
        warnings.push(
          `BANKRECONSP contains rows from multiple cashbooks (${ownerList.join(', ')}); inspect before staging or approving.`,
        );
      }

      const groupsSummary = [...stagedGroups.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([reconNum, netCents]) => ({
          tempReconNum: reconNum,
          netSum: formatCents(netCents),
          balanced: netCents === 0n,
        }));

      const workspaceFingerprint = computeWorkspaceFingerprint({
        kind: 'bank',
        owners: ownerList,
        rows: [...rows].sort((a, b) =>
          `${a.side}:${a.fncnum ?? ''}:${a.bpNumA ?? ''}:${a.amount}:${a.tempReconNum}`.localeCompare(
            `${b.side}:${b.fncnum ?? ''}:${b.bpNumA ?? ''}:${b.amount}:${b.tempReconNum}`,
          ),
        ),
      });

      return {
        status: complete ? 'done' : 'incomplete',
        step: 'acct_recon_workspace',
        verified: complete,
        totals: {
          booksSum: formatCents(bookSum),
          bankSum: formatCents(bankSum),
          stagedGroupCount: groupsSummary.length,
          unbalancedStagedGroups: groupsSummary.filter((g) => !g.balanced).length,
        },
        counts: {
          totalRows: rows.length,
          bookRows: bookCount,
          bankRows: bankCount,
          stagedGroups: groupsSummary.length,
        },
        completeness: {
          complete,
          source: `BANKRECONSP (${source})`,
          observedAt: new Date(now).toISOString(),
        },
        nextAction: complete ? 'none' : 'retry-read',
        ...(warnings.length ? { warnings } : {}),
        kind: 'bank',
        ownerCashNames: ownerList,
        workspaceFingerprint,
        stagedGroups: groupsSummary,
        rows,
      };
    }

    // Account reconciliation workspace (`ACCRECON`)
    const accName = (input.accName as string).trim();
    let source: 'odata' | 'sdk' = 'odata';
    let rawRows: Record<string, unknown>[] = [];
    let complete = true;

    try {
      const res = await fetchAllODataPages<Record<string, unknown>>(client, 'ACCRECON', {
        filter: `ACCNAME eq '${escapeODataString(accName)}'`,
        moneyFields: ACC_RECON_MONEY_FIELDS,
        maxPages: input.maxPages ?? 30,
        cache: false,
      });
      rawRows = res.rows;
      complete = res.complete;
      warnings.push(...res.warnings);
    } catch (err) {
      const c = classifyODataError('ACCRECON', err);
      if (c.kind === 'api-flag-off' && deps.runSdkJob) {
        source = 'sdk';
        const sdkRes = await deps.runSdkJob({
          kind: 'form-read',
          contract: {
            form: 'ACCRECON',
            filter: [{ field: 'ACCNAME', fromval: accName, op: '=' }],
            autoRetrieve: 0,
            maxPages: input.maxPages ?? 30,
          },
        });
        if (!sdkRes.ok) {
          return {
            status: 'incomplete',
            step: 'acct_recon_workspace',
            verified: false,
            completeness: {
              complete: false,
              source: 'ACCRECON (sdk)',
              observedAt: new Date(now).toISOString(),
            },
            nextAction: 'retry-read',
            refusal: {
              code: sdkRes.errorCode ?? 'SDK_READ_FAILED',
              detail: `${c.detail} SDK read failed: ${sdkRes.error ?? 'unknown'}.`,
            },
          };
        }
        rawRows = sdkRes.rows ?? [];
      } else {
        return {
          status: 'incomplete',
          step: 'acct_recon_workspace',
          verified: false,
          completeness: {
            complete: false,
            source: 'ACCRECON',
            observedAt: new Date(now).toISOString(),
          },
          nextAction: c.kind === 'api-flag-off' ? 'admin-config' : 'retry-read',
          refusal: {
            code: c.kind === 'api-flag-off' ? 'API_FLAG_OFF' : 'ACCRECON_READ_FAILED',
            detail: c.detail,
          },
        };
      }
    }

    let totalDebit = 0n;
    let totalCredit = 0n;
    const stagedGroups = new Map<number, bigint>();

    const rows = rawRows.map((r, idx) => {
      const dRaw = r.DEBIT3 ?? r.DEBIT1 ?? r.DEBIT;
      const cRaw = r.CREDIT3 ?? r.CREDIT1 ?? r.CREDIT;
      const debitCents =
        source === 'sdk'
          ? dRaw !== undefined && dRaw !== null && String(dRaw).trim() !== ''
            ? parseSdkAmount(dRaw)
            : 0n
          : fieldCents(dRaw, warnings);
      const creditCents =
        source === 'sdk'
          ? cRaw !== undefined && cRaw !== null && String(cRaw).trim() !== ''
            ? parseSdkAmount(cRaw)
            : 0n
          : fieldCents(cRaw, warnings);
      totalDebit += debitCents;
      totalCredit += creditCents;
      const netCents = debitCents - creditCents;
      const reconNum = Number(r.RECONNUM ?? 0);
      if (reconNum > 0) {
        stagedGroups.set(reconNum, (stagedGroups.get(reconNum) ?? 0n) + netCents);
      }
      return {
        rowIndex: idx + 1,
        accName,
        fncnum: String(r.FNCNUM ?? ''),
        ivnum: r.IVNUM ? String(r.IVNUM) : null,
        booknum: r.BOOKNUM ? String(r.BOOKNUM) : null,
        fncDate: extractIsoDate(r.FNCDATE ?? r.BALDATE),
        debit: formatCents(debitCents),
        credit: formatCents(creditCents),
        currency: r.CODE3 ?? r.CODE ?? null,
        tempReconNum: reconNum,
        partialNum: r.PARTIALNUM ?? null,
        details: r.DETAILS ?? null,
      };
    });

    const groupsSummary = [...stagedGroups.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([reconNum, netCents]) => ({
        tempReconNum: reconNum,
        netSum: formatCents(netCents),
        balanced: netCents === 0n,
      }));

    const workspaceFingerprint = computeWorkspaceFingerprint({
      kind: 'account',
      accName,
      rows: [...rows].sort((a, b) =>
        `${a.fncnum}:${a.ivnum ?? ''}:${a.debit}:${a.credit}:${a.tempReconNum}`.localeCompare(
          `${b.fncnum}:${b.ivnum ?? ''}:${b.debit}:${b.credit}:${b.tempReconNum}`,
        ),
      ),
    });

    return {
      status: complete ? 'done' : 'incomplete',
      step: 'acct_recon_workspace',
      verified: complete,
      totals: {
        totalDebit: formatCents(totalDebit),
        totalCredit: formatCents(totalCredit),
        netDebitMinusCredit: formatCents(totalDebit - totalCredit),
        stagedGroupCount: groupsSummary.length,
      },
      counts: {
        totalRows: rows.length,
        stagedGroups: groupsSummary.length,
      },
      completeness: {
        complete,
        source: `ACCRECON (${source})`,
        observedAt: new Date(now).toISOString(),
      },
      nextAction: complete ? 'none' : 'retry-read',
      ...(warnings.length ? { warnings } : {}),
      kind: 'account',
      accName,
      workspaceFingerprint,
      stagedGroups: groupsSummary,
      rows,
    };
  } finally {
    lock?.release();
  }
}
