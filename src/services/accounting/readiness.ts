import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import { listActiveQuarantines, readRecentAttempts } from '../../lib/accounting/attempts.js';
import { readWorkspaceReservation, reconWorkspaceLockClaim } from '../../lib/accounting/locks.js';
import { classifyODataError } from '../../lib/accounting/odata-read.js';
import type { AccountingOutcome } from '../../lib/accounting/serializer.js';
import { DEFAULT_FIELD_LIMITS } from '../../lib/accounting/text-limits.js';
import type { SdkJobResult, SdkWorkerJob } from '../../lib/sdk/types.js';

/**
 * `acct_readiness` — live, strictly read-only readiness and diagnostic probe.
 * NEVER runs `procStart` or mutates Priority.
 */

export const ACCOUNTING_PROBE_FORMS = [
  'ACCOUNTS',
  'CASH_BANKS',
  'BANKPAGES',
  'BANKLINESA',
  'BANKRECONSP',
  'BANKRECONQ',
  'FNCTRANS',
  'ACCDATES',
  'PINVOICES',
  'TINVOICES',
  'QINVOICES',
  'AINVOICES',
  'EINVOICES',
  'CINVOICES',
  'TRIALBAL',
  'FNCPATTERNS',
  'BANKTRANSTYPES',
  'RECONMETHODS',
  'RECONTYPES',
  'ACCRECON',
] as const;

const METADATA_PROBE_FORMS = [
  'FNCTRANS',
  'BANKPAGES',
  'BANKLINESA',
  'PINVOICES',
  'TINVOICES',
  'QINVOICES',
] as const;

export type ReadinessSection = 'forms' | 'metadata' | 'config' | 'sdk' | 'attempts';

export interface ReadinessInput {
  sections?: ReadinessSection[];
  forms?: string[];
  attemptLimit?: number;
}

export interface ReadinessDeps {
  runSdkJob?: (job: SdkWorkerJob) => Promise<SdkJobResult>;
  now?: () => number;
}

interface FormAvailabilityReport {
  form: string;
  status: 'available' | 'api-flag-off' | 'absent' | 'permission-denied' | 'error';
  detail?: string;
}

interface FieldLimitLiveEntry {
  form: string;
  field: string;
  fallbackLimit: number | null;
  liveMaxLength: number | null;
}

function extractMaxLengthFromCsdlXml(
  form: string,
  xml: string,
  targetFields: readonly string[],
): FieldLimitLiveEntry[] {
  const entries: FieldLimitLiveEntry[] = [];
  const escapedForm = form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const entityRe = new RegExp(
    `<EntityType\\b[^>]*\\bName=["']${escapedForm}["'][^>]*>([\\s\\S]*?)<\\/EntityType>`,
    'i',
  );
  const scope = entityRe.exec(xml)?.[1] ?? xml;
  const seen = new Set<string>();
  const propRe = /<Property\b([^>]*?)\/?>/gi;

  for (const match of scope.matchAll(propRe)) {
    const attrs = match[1] ?? '';
    const nameMatch = /\bName=["']([^"']+)["']/i.exec(attrs);
    if (!nameMatch) continue;
    const name = nameMatch[1].trim().toUpperCase();
    if (!targetFields.includes(name) || seen.has(name)) continue;
    seen.add(name);
    const maxLenMatch = /\bMaxLength=["'](\d+)["']/i.exec(attrs);
    const parsed = maxLenMatch ? Number.parseInt(maxLenMatch[1], 10) : Number.NaN;
    const liveMaxLength = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
    const key = `${form}.${name}`;
    entries.push({
      form,
      field: name,
      fallbackLimit: DEFAULT_FIELD_LIMITS[key] ?? null,
      liveMaxLength,
    });
  }
  return entries;
}

function extractMaxLengthFields(form: string, meta: unknown): FieldLimitLiveEntry[] {
  const targetFields = ['DETAILS', 'FNCREF', 'FNCIREF1', 'BOOKNUM', 'BOOKNUM2', 'SDINUMIT'];
  if (typeof meta === 'string') {
    return extractMaxLengthFromCsdlXml(form, meta, targetFields);
  }
  const entries: FieldLimitLiveEntry[] = [];
  if (!meta || typeof meta !== 'object') return entries;

  const raw = meta as Record<string, unknown>;
  const columns =
    (Array.isArray(raw.columns) ? raw.columns : null) ??
    (Array.isArray(raw.fields) ? raw.fields : null) ??
    (Array.isArray(raw.value) ? raw.value : null);

  if (columns) {
    for (const col of columns) {
      if (!col || typeof col !== 'object') continue;
      const c = col as Record<string, unknown>;
      const name = String(c.name ?? c.Name ?? c.COLUMNNAME ?? '').toUpperCase();
      if (!targetFields.includes(name)) continue;
      const maxLenRaw = c.maxLength ?? c.MaxLength ?? c.WIDTH ?? c.LENGTH;
      const liveMaxLength =
        typeof maxLenRaw === 'number' && Number.isInteger(maxLenRaw) && maxLenRaw > 0
          ? maxLenRaw
          : null;
      const key = `${form}.${name}`;
      entries.push({
        form,
        field: name,
        fallbackLimit: DEFAULT_FIELD_LIMITS[key] ?? null,
        liveMaxLength,
      });
    }
  }
  return entries;
}

export async function runAccountingReadiness(
  client: PriorityClient,
  config: Config,
  input: ReadinessInput = {},
  deps: ReadinessDeps = {},
): Promise<AccountingOutcome> {
  const now = deps.now ? deps.now() : Date.now();
  const sections = new Set<ReadinessSection>(
    input.sections?.length ? input.sections : ['forms', 'config', 'attempts'],
  );
  const warnings: string[] = [];
  const data: Record<string, unknown> = {};
  const counts: Record<string, number> = {};

  // 1. Live form availability probe ($top=1, uncached, never retries)
  if (sections.has('forms')) {
    const targetForms = input.forms?.length
      ? input.forms.map((f) => f.trim().toUpperCase()).filter(Boolean)
      : [...ACCOUNTING_PROBE_FORMS];
    const reports: FormAvailabilityReport[] = [];

    for (const form of targetForms) {
      try {
        await client.list(form, '?$top=1', { cache: false, retryMode: 'never' });
        reports.push({ form, status: 'available' });
      } catch (err) {
        const classified = classifyODataError(form, err);
        reports.push({
          form,
          status: classified.kind,
          detail: classified.detail,
        });
      }
    }

    const available = reports.filter((r) => r.status === 'available').length;
    const flagOff = reports.filter((r) => r.status === 'api-flag-off').map((r) => r.form);
    const unavailable = reports.filter((r) => r.status !== 'available').length;
    counts.formsProbed = reports.length;
    counts.formsAvailable = available;
    counts.formsApiFlagOff = flagOff.length;
    counts.formsUnavailable = unavailable;
    if (flagOff.length > 0) {
      warnings.push(
        `FORMLIMITED API flag is OFF on ${flagOff.length} form(s): ${flagOff.join(', ')}.`,
      );
    }
    data.forms = reports;
  }

  // 2. Live $metadata / GetMetadataFor maxLength check
  if (sections.has('metadata')) {
    const fieldLimits: FieldLimitLiveEntry[] = [];
    const metadataErrors: Array<{ form: string; detail: string }> = [];
    for (const form of METADATA_PROBE_FORMS) {
      try {
        const meta = await client.getMetadataFor(form, { cache: false, retryMode: 'never' });
        fieldLimits.push(...extractMaxLengthFields(form, meta));
      } catch (err) {
        metadataErrors.push({
          form,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
    data.metadata = {
      fieldLimits,
      fallbackDefaults: DEFAULT_FIELD_LIMITS,
      ...(metadataErrors.length ? { errors: metadataErrors } : {}),
    };
    counts.metadataLimitsDiscovered = fieldLimits.length;
  }

  // 3. Sanitized accounting config & lexical JSON decimal check
  if (sections.has('config')) {
    const acct = config.accounting;
    // Verify Node JSON.parse reviver `context.source` availability at runtime
    let lexicalDecimalSupported = false;
    try {
      (
        JSON.parse as (
          text: string,
          reviver?: (k: string, v: unknown, ctx?: { source?: string }) => unknown,
        ) => unknown
      )('{"a":1.20}', (_k, v, ctx) => {
        if (ctx?.source === '1.20') lexicalDecimalSupported = true;
        return v;
      });
    } catch {
      lexicalDecimalSupported = false;
    }
    if (!lexicalDecimalSupported) {
      warnings.push(
        'Node runtime does not expose JSON.parse reviver context.source; upgrade to Node >=22.13.',
      );
    }

    data.config = {
      mode: acct?.mode ?? 'off',
      readOnly: config.priorityReadOnly,
      demoMode: config.priorityDemo,
      transport: config.mcpTransport,
      writerId: acct?.writerId ?? 'local',
      approvalDelivery: acct?.approvalDelivery ?? 'outofband',
      localCurrency: acct?.localCurrency ?? 'ILS',
      vatRounding: acct?.vatRounding ?? 'line',
      jeBatchMax: acct?.jeBatchMax ?? 1,
      docBatchMax: acct?.docBatchMax ?? 1,
      legacyBankRefFormat: acct?.legacyBankRefFormat ?? false,
      hasStateDir: Boolean(acct?.stateDir),
      hasExportDir: Boolean(acct?.exportDir),
      hasVatAccounts: Boolean(acct?.vatAccounts),
      hasFxRoundingAccount: Boolean(acct?.fxRoundingAccount),
      expectedReconUserConfigured: Boolean(acct?.expectedReconUser),
      configRevision: acct?.configRevision ?? null,
      nodeVersion: process.version,
      lexicalDecimalSupported,
    };
  }

  // 4. Local attempts, quarantines & advisory workspace reservations (never touches ERP)
  if (sections.has('attempts')) {
    const stateDir = config.accounting?.stateDir;
    if (!stateDir) {
      data.attempts = {
        stateDirConfigured: false,
        activeQuarantines: [],
        recentAttempts: [],
        workspaceReservation: null,
      };
      counts.activeQuarantines = 0;
    } else {
      const quarantines = listActiveQuarantines(stateDir);
      const recent = readRecentAttempts(stateDir, input.attemptLimit ?? 25);
      const wsClaim = reconWorkspaceLockClaim(
        config.accounting?.writerId ?? 'local',
        config.priorityCompany ?? 'default',
        config.accounting?.expectedReconUser ?? 'default',
      );
      const reservation = readWorkspaceReservation(stateDir, wsClaim.key, now);
      data.attempts = {
        stateDirConfigured: true,
        activeQuarantines: quarantines,
        recentAttempts: recent,
        workspaceReservation: reservation,
      };
      counts.activeQuarantines = quarantines.length;
      counts.recentAttempts = recent.length;
      if (quarantines.length > 0) {
        warnings.push(
          `${quarantines.length} scope(s) are currently quarantined; verify Priority state before retrying.`,
        );
      }
    }
  }

  // 5. Optional read-only Web SDK connectivity probe (login only — NEVER procStart!)
  if (sections.has('sdk')) {
    if (!deps.runSdkJob) {
      data.sdk = {
        probed: false,
        status: 'not-configured',
        detail: 'No Web SDK runner was attached to this read request.',
      };
    } else {
      const probe = await deps.runSdkJob({
        kind: 'probe',
        contract: {},
      });
      data.sdk = {
        probed: true,
        ok: probe.ok,
        ...(probe.error ? { error: probe.error } : {}),
        ...(probe.errorCode ? { errorCode: probe.errorCode } : {}),
      };
      if (!probe.ok) {
        warnings.push(`Web SDK read-only probe failed: ${probe.error ?? 'unknown error'}.`);
      }
    }
  }

  return {
    status: 'done',
    step: 'acct_readiness',
    verified: true,
    counts,
    completeness: {
      complete: true,
      source: 'Priority OData + local state',
      observedAt: new Date(now).toISOString(),
    },
    nextAction: warnings.length > 0 ? 'admin-config' : 'none',
    ...(warnings.length ? { warnings } : {}),
    ...data,
  };
}
