import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { isInsideGitWorktree } from '../../lib/accounting/config.js';
import { type ExecuteAccountingDeps, executeAccounting } from '../../lib/accounting/execution.js';
import { ensurePrivateDir, entityLockClaim } from '../../lib/accounting/locks.js';
import {
  crossCheckPcn874AgainstWorkpaper,
  parsePcn874Text,
} from '../../lib/accounting/math/pcn874.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import type { DownloadedNetfile, SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';
import { runVatWorkpaper } from './vat-workpaper.js';

/**
 * `acct_vat_export` — Tier 3 official PCN874 + HTML VAT report exporter (`NVATINTERFACE`).
 *
 * Security & correctness invariants (Master Plan §2.2 #26 & §4):
 *  - Runs `NVATINTERFACE` inside the isolated Web SDK worker, downloading `displayUrl` netfiles
 *    with active session cookies (`PriUserV2`/`PriUser`) and login-redirect detection.
 *  - Saves exported files privately (`0o600` in `0o700` dir) strictly inside
 *    `PRIORITY_ACCOUNTING_EXPORT_DIR` (refuses if unset or inside any Git worktree!).
 *  - Returns ONLY relative filenames, byte sizes, and SHA-256 digests (never absolute host paths).
 *  - Automatically cross-checks exported PCN874 totals against `acct_vat_workpaper`:
 *    a 0.01 (1 agora) discrepancy returns `status: 'incomplete'` (`verified: false`)!
 *  - Remains Tier 3 (requires Approval v2) until live pilot confirms `NVATINTERFACE` does not
 *    mark/lock documents as reported. NEVER submits to the Tax Authority.
 */

export interface VatExportInput {
  fromDate: string;
  toDate: string;
  exportDirOverride?: string;
  dryRun?: boolean;
  approvalCode?: string;
}

export interface VatExportDeps
  extends Pick<
    ExecuteAccountingDeps,
    'stateDir' | 'companyScope' | 'now' | 'checkPeriods' | 'notifyOutOfBand' | 'elicitApproval'
  > {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
  exportDir?: string;
}

interface VatExportPlan {
  fromDate: string;
  toDate: string;
  exportDir: string;
  programName: string;
  workpaperTotals: {
    outputVat: string;
    inputVat: string;
    netVat: string;
  };
}

interface SavedExportArtifact {
  kind: 'pcn874' | 'html' | 'other';
  relativePath: string;
  contentType: string;
  byteLength: number;
  sha256: string;
}

function writePrivateFile(fullPath: string, data: Buffer): void {
  const fd = openSync(fullPath, 'w', 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export async function runVatExport(
  client: PriorityClient,
  config: Config,
  input: VatExportInput,
  deps: VatExportDeps,
): Promise<AccountingOutcome> {
  const company = deps.companyScope;
  const nowFn = deps.now ?? (() => Date.now());
  let downloadedFiles: DownloadedNetfile[] = [];

  const outcome = await executeAccounting<VatExportInput & Record<string, unknown>, VatExportPlan>(
    {
      input: input as VatExportInput & Record<string, unknown>,
      dryRun: input.dryRun,
      approvalCode: input.approvalCode,
    },
    {
      tool: 'acct_vat_export',
      tier: 3,
      subjectOf: (i) => `pcn874:${i.fromDate}:${i.toDate}`,

      preflight: async (i) => {
        if (i.fromDate > i.toDate) {
          return {
            kind: 'refused',
            outcome: {
              refusal: {
                code: 'INVALID_DATE_RANGE',
                detail: `fromDate (${i.fromDate}) must be <= toDate (${i.toDate}).`,
              },
            },
          };
        }

        const exportDir = (
          deps.exportDir ??
          i.exportDirOverride ??
          config.accounting?.exportDir ??
          ''
        ).trim();
        if (!exportDir) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'admin-config',
              refusal: {
                code: 'EXPORT_DIR_REQUIRED',
                detail:
                  'PRIORITY_ACCOUNTING_EXPORT_DIR must be configured outside any Git worktree for PCN874 export.',
              },
            },
          };
        }
        if (!isAbsolute(exportDir) || isInsideGitWorktree(exportDir)) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'admin-config',
              refusal: {
                code: 'EXPORT_DIR_IN_GIT',
                detail:
                  'PRIORITY_ACCOUNTING_EXPORT_DIR must be an absolute path strictly outside any Git worktree.',
              },
            },
          };
        }

        if (!deps.runSdkJob) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'admin-config',
              refusal: {
                code: 'SDK_REQUIRED',
                detail: 'Supervised Web SDK worker is required to run NVATINTERFACE.',
              },
            },
          };
        }

        // Preflight exact-cent VAT workpaper so Approval v2 binds to the exact expected totals!
        const wp = await runVatWorkpaper(
          client,
          config,
          { fromDate: i.fromDate, toDate: i.toDate },
          nowFn(),
        );
        if (wp.status !== 'done' || !wp.completeness?.complete) {
          return {
            kind: 'refused',
            outcome: {
              nextAction: 'retry-read',
              refusal: {
                code: 'VAT_WORKPAPER_INCOMPLETE',
                detail:
                  wp.refusal?.detail ??
                  'acct_vat_workpaper is incomplete; cannot verify PCN874 export against partial VAT data.',
              },
            },
          };
        }

        const totals = (wp.totals ?? {}) as Record<string, unknown>;
        const outputVat = String(totals.outputVatFromInvoices ?? '0.00');
        const inputVat = String(totals.inputVatFromInvoices ?? '0.00');
        const netVat = String(totals.reportableNetVat ?? '0.00');
        const programName = config.accounting?.programs.NVATINTERFACE ?? 'NVATINTERFACE';

        return {
          kind: 'ready',
          plan: {
            fromDate: i.fromDate,
            toDate: i.toDate,
            exportDir,
            programName,
            workpaperTotals: { outputVat, inputVat, netVat },
          },
          rowIdentities: [`pcn874:${i.fromDate}:${i.toDate}:${netVat}`],
          amounts: { outputVat, inputVat, reportableNetVat: netVat },
          // Export may legitimately run after a month is locked; ACCDATES open check is not required here.
          dates: [],
          lockClaims: [entityLockClaim('event', company, `vat-export:${i.fromDate}:${i.toDate}`)],
          scopeKey: `${company}:acct_vat_export:${i.fromDate}:${i.toDate}`,
          previewSummary: {
            period: { fromDate: i.fromDate, toDate: i.toDate },
            programName,
            submittedToTaxAuthority: false,
            workpaperTotals: { outputVat, inputVat, reportableNetVat: netVat },
          },
        };
      },

      dispatch: async (_i, plan) => {
        downloadedFiles = [];
        if (!deps.runSdkJob) {
          return {
            dispatched: false,
            errorCode: 'SDK_REQUIRED',
            detail: 'Supervised Web SDK worker is not available.',
          };
        }
        const sdkRes = await deps.runSdkJob({
          kind: 'procedure',
          contract: {
            kind: 'standalone',
            name: plan.programName,
            type: 'P',
            inputDialogs: [
              {
                disallowExtraEditableFields: false,
                disallowRangeOperators: true,
                assignments: [
                  {
                    fieldName: 'FROMDATE',
                    titles: ['מתאריך', 'From Date', 'Start Date'],
                    value: plan.fromDate,
                    isDate: true,
                  },
                  {
                    fieldName: 'TODATE',
                    titles: ['עד תאריך', 'To Date', 'End Date'],
                    value: plan.toDate,
                    isDate: true,
                  },
                ],
              },
            ],
            acceptReportOptions: true,
            acceptConfirmations: ['מע"מ', 'מע״מ', 'דוח', 'להמשיך', 'vat', 'continue'],
            downloadDisplayUrl: {
              maxBytes: 25 * 1024 * 1024,
            },
          },
        });
        downloadedFiles = sdkRes.downloads ?? [];
        return {
          dispatched: sdkRes.dispatched,
          cancelled: sdkRes.outcome === 'cancelled',
          errorCode: sdkRes.errorCode,
          detail: sdkRes.ok
            ? `Executed ${plan.programName} and captured ${downloadedFiles.length} netfile(s).`
            : (sdkRes.error ?? `${plan.programName} failed.`),
        };
      },

      verify: async (_i, plan) => {
        if (downloadedFiles.length === 0) {
          return {
            verified: false,
            detail: `${plan.programName} completed without returning any PCN874/HTML displayUrl file.`,
          };
        }

        const subDirName = `pcn874-${plan.fromDate.replace(/-/g, '')}-${plan.toDate.replace(/-/g, '')}`;
        const outDir = join(plan.exportDir, subDirName);
        ensurePrivateDir(plan.exportDir);
        ensurePrivateDir(outDir);

        const artifacts: SavedExportArtifact[] = [];
        let pcnText: string | undefined;

        for (let idx = 0; idx < downloadedFiles.length; idx++) {
          const dl = downloadedFiles[idx];
          const buf = Buffer.from(dl.contentBase64, 'base64');
          const sha256 = createHash('sha256').update(buf).digest('hex');
          const isHtml = /html/i.test(dl.contentType) || /\.html?$/i.test(dl.url);
          const isTxt =
            /text\/plain/i.test(dl.contentType) ||
            /pcn874|\.txt$/i.test(dl.url) ||
            (!isHtml && pcnText === undefined);
          const kind: SavedExportArtifact['kind'] = isTxt ? 'pcn874' : isHtml ? 'html' : 'other';
          const fileName =
            kind === 'pcn874'
              ? `pcn874_${plan.fromDate}_${plan.toDate}.txt`
              : kind === 'html'
                ? `vat_report_${plan.fromDate}_${plan.toDate}_${idx + 1}.html`
                : `vat_export_${idx + 1}.bin`;
          const relativePath = join(subDirName, fileName);
          writePrivateFile(join(plan.exportDir, relativePath), buf);

          if (kind === 'pcn874' && pcnText === undefined) {
            pcnText = buf.toString('utf8');
          }

          artifacts.push({
            kind,
            relativePath,
            contentType: dl.contentType,
            byteLength: buf.byteLength,
            sha256,
          });
        }

        if (!pcnText) {
          return {
            verified: false,
            detail:
              'NVATINTERFACE returned files, but none could be identified as a PCN874 text export.',
            data: { artifacts, submittedToTaxAuthority: false },
          };
        }

        const summary = parsePcn874Text(pcnText);
        const crossCheck = crossCheckPcn874AgainstWorkpaper(summary, plan.workpaperTotals);

        if (!crossCheck.matched) {
          return {
            verified: false,
            detail: crossCheck.detail,
            data: {
              pcn874Mismatch: true,
              artifacts,
              crossCheck,
              parseWarnings: summary.parseWarnings,
              submittedToTaxAuthority: false,
            },
          };
        }

        const pcnArtifact = artifacts.find((a) => a.kind === 'pcn874');
        return {
          verified: true,
          verifiedRef: pcnArtifact?.sha256.slice(0, 16) ?? subDirName,
          detail: crossCheck.detail,
          data: {
            period: { fromDate: plan.fromDate, toDate: plan.toDate },
            submittedToTaxAuthority: false,
            artifacts,
            crossCheck,
            totals: {
              outputVat: crossCheck.exported.outputVat,
              inputVat: crossCheck.exported.inputVat,
              netVat: crossCheck.exported.netVat,
            },
            counts: {
              files: artifacts.length,
              salesDocs: summary.salesDocCount,
              purchaseDocs: summary.purchaseDocCount,
            },
          },
        };
      },
    },
    {
      client,
      config,
      companyScope: company,
      stateDir: deps.stateDir,
      now: nowFn,
      checkPeriods: deps.checkPeriods,
      notifyOutOfBand: deps.notifyOutOfBand,
      elicitApproval: deps.elicitApproval,
    },
  );

  // Master Plan §2.2 #26: a 0.01 discrepancy between PCN874 and acct_vat_workpaper MUST return `incomplete`!
  if (outcome.status === 'unverified' && outcome.pcn874Mismatch === true) {
    return {
      ...outcome,
      status: 'incomplete',
      nextAction: 'human-decision',
      refusal: {
        code: 'PCN874_WORKPAPER_MISMATCH',
        detail: outcome.refusal?.detail ?? 'PCN874 export totals disagree with acct_vat_workpaper.',
      },
    };
  }
  return outcome;
}
