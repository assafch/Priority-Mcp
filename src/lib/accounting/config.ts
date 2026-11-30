import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';

export type AccountingMode = 'off' | 'read' | 'write';
export type ApprovalDeliveryMode = 'elicit' | 'outofband' | 'issuer' | 'inline';
export type VatRoundingMode = 'line' | 'document';

export interface VatAccountsConfig {
  sales?: string;
  inputs?: string;
  fixedAssets?: string;
  clearing?: string;
}

export interface AccountingConfig {
  mode: AccountingMode;
  enabledTools?: string[];
  pilotTool?: string;
  stateDir?: string;
  exportDir?: string;
  stateKey?: string;
  writerId: string;
  approvalDelivery: ApprovalDeliveryMode;
  expectedReconUser?: string;
  localCurrency: string;
  jeDefaultPattern?: string;
  jeReservedPatterns: string[];
  programs: Record<string, string>;
  fxRoundingAccount?: string;
  vatRate?: string;
  vatPartialRatio?: string;
  vatAccounts?: VatAccountsConfig;
  vatRounding: VatRoundingMode;
  jeBatchMax: number;
  docBatchMax: number;
  genericExemptForms: string[];
  legacyBankRefFormat: boolean;
  /** Deterministic SHA-256 of non-secret accounting configuration parameters (bound into Tier 3 approvals). */
  configRevision: string;
}

const EXACT_ACCT_TOOL_RE = /^acct_[a-z0-9_]+$/;
const SAFE_FORM_RE = /^[A-Z][A-Z0-9_]{1,40}$/;

const fileConfigSchema = z
  .object({
    enabledTools: z.array(z.string().regex(EXACT_ACCT_TOOL_RE)).optional(),
    pilotTool: z.string().regex(EXACT_ACCT_TOOL_RE).optional(),
    stateDir: z.string().min(1).optional(),
    exportDir: z.string().min(1).optional(),
    writerId: z.string().min(1).max(64).optional(),
    approvalDelivery: z.enum(['elicit', 'outofband', 'issuer', 'inline']).optional(),
    expectedReconUser: z.string().min(1).max(64).optional(),
    localCurrency: z.string().min(1).max(16).optional(),
    jeDefaultPattern: z.string().min(1).max(32).optional(),
    jeReservedPatterns: z.array(z.string().min(1).max(32)).optional(),
    programs: z.record(z.string().min(1), z.string().min(1)).optional(),
    fxRoundingAccount: z.string().min(1).max(32).optional(),
    vatRate: z
      .string()
      .regex(/^\d+(?:\.\d{1,6})?$/)
      .optional(),
    vatPartialRatio: z
      .string()
      .regex(/^0(?:\.\d{1,6})?$|^1(?:\.0{1,6})?$/)
      .optional(),
    vatAccounts: z
      .object({
        sales: z.string().min(1).max(32).optional(),
        inputs: z.string().min(1).max(32).optional(),
        fixedAssets: z.string().min(1).max(32).optional(),
        clearing: z.string().min(1).max(32).optional(),
      })
      .strict()
      .optional(),
    vatRounding: z.enum(['line', 'document']).optional(),
    jeBatchMax: z.number().int().min(1).max(15).optional(),
    docBatchMax: z.number().int().min(1).max(5).optional(),
    genericExemptForms: z.array(z.string().regex(SAFE_FORM_RE)).optional(),
    legacyBankRefFormat: z.boolean().optional(),
  })
  .strict();

export class AccountingConfigError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AccountingConfigError';
    this.code = code;
  }
}

/**
 * Determine whether `targetPath` sits inside a Git worktree (walking ancestors for `.git`).
 * Resolves symlinks on the deepest existing ancestor so symlink escapes cannot mask a repo path.
 */
export function isInsideGitWorktree(targetPath: string): boolean {
  let current = resolve(targetPath);
  let probe = current;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    current = existsSync(probe) ? realpathSync(probe) : current;
  } catch {
    // keep resolved path
  }

  let dir = current;
  while (true) {
    if (existsSync(resolve(dir, '.git'))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function parseExactList(
  raw: string | undefined,
  pattern: RegExp,
  envName: string,
): string[] | undefined {
  if (!raw?.trim()) return undefined;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) return undefined;
  for (const item of items) {
    if (item.includes('*') || item.includes('?') || !pattern.test(item)) {
      throw new AccountingConfigError(
        'CONFIG_INVALID_LIST',
        `${envName} must list exact identifiers (no wildcards).`,
      );
    }
  }
  return [...new Set(items)];
}

function parseOptionalJsonRecord<T>(raw: string | undefined, envName: string): T | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed as T;
  } catch {
    throw new AccountingConfigError(
      'CONFIG_INVALID_JSON',
      `${envName} must be a valid JSON object.`,
    );
  }
}

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  envName: string,
): number {
  if (!raw?.trim()) return fallback;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new AccountingConfigError(
      'CONFIG_OUT_OF_RANGE',
      `${envName} must be an integer between ${min} and ${max}.`,
    );
  }
  return n;
}

function parseAccountingMode(raw: string | undefined): AccountingMode {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v || v === 'off') return 'off';
  if (v === 'read' || v === 'write') return v;
  throw new AccountingConfigError(
    'CONFIG_INVALID_MODE',
    'PRIORITY_ACCOUNTING_MODE must be one of: off, read, write.',
  );
}

function loadExternalConfigFile(filePath: string): z.infer<typeof fileConfigSchema> {
  if (!isAbsolute(filePath)) {
    throw new AccountingConfigError(
      'CONFIG_FILE_NOT_ABSOLUTE',
      'PRIORITY_ACCOUNTING_CONFIG_FILE must be an absolute path.',
    );
  }
  if (!existsSync(filePath)) {
    throw new AccountingConfigError(
      'CONFIG_FILE_MISSING',
      'PRIORITY_ACCOUNTING_CONFIG_FILE does not exist.',
    );
  }
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new AccountingConfigError(
      'CONFIG_FILE_UNSAFE',
      'PRIORITY_ACCOUNTING_CONFIG_FILE must be a regular file (symlinks are rejected).',
    );
  }
  if (isInsideGitWorktree(filePath)) {
    throw new AccountingConfigError(
      'CONFIG_FILE_IN_GIT',
      'PRIORITY_ACCOUNTING_CONFIG_FILE must reside outside any Git worktree.',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    throw new AccountingConfigError(
      'CONFIG_FILE_INVALID_JSON',
      'PRIORITY_ACCOUNTING_CONFIG_FILE is not valid JSON.',
    );
  }
  const validated = fileConfigSchema.safeParse(parsed);
  if (!validated.success) {
    throw new AccountingConfigError(
      'CONFIG_FILE_SCHEMA_ERROR',
      `PRIORITY_ACCOUNTING_CONFIG_FILE failed schema validation (${validated.error.issues.map((i) => i.path.join('.') || i.code).join(', ')}).`,
    );
  }
  return validated.data;
}

function assertSafeRuntimeDir(dir: string, envName: string): void {
  if (!isAbsolute(dir)) {
    throw new AccountingConfigError(
      'CONFIG_DIR_NOT_ABSOLUTE',
      `${envName} must be an absolute path outside any Git worktree.`,
    );
  }
  if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) {
    throw new AccountingConfigError('CONFIG_DIR_SYMLINK', `${envName} cannot be a symbolic link.`);
  }
  if (isInsideGitWorktree(dir)) {
    throw new AccountingConfigError(
      'CONFIG_DIR_IN_GIT',
      `${envName} must reside outside any Git worktree.`,
    );
  }
}

export interface LoadAccountingConfigContext {
  demo: boolean;
  transport: 'stdio' | 'http';
}

/**
 * Parse accounting configuration.
 *
 * Non-regression guarantee: when `PRIORITY_ACCOUNTING_MODE` is unset or `'off'`, returns a clean
 * `mode: 'off'` config without reading external files or breaking legacy startup.
 */
export function loadAccountingConfig(
  env: NodeJS.ProcessEnv,
  ctx: LoadAccountingConfigContext,
): AccountingConfig {
  const mode = parseAccountingMode(env.PRIORITY_ACCOUNTING_MODE);

  if (mode === 'off') {
    const rev = createHash('sha256')
      .update(JSON.stringify({ mode: 'off' }))
      .digest('hex');
    return {
      mode: 'off',
      writerId: 'local',
      approvalDelivery: ctx.demo ? 'inline' : 'outofband',
      localCurrency: 'ILS',
      jeReservedPatterns: [],
      programs: {},
      vatRounding: 'line',
      jeBatchMax: 1,
      docBatchMax: 1,
      genericExemptForms: [],
      legacyBankRefFormat: false,
      configRevision: rev,
    };
  }

  const fileCfg = env.PRIORITY_ACCOUNTING_CONFIG_FILE?.trim()
    ? loadExternalConfigFile(env.PRIORITY_ACCOUNTING_CONFIG_FILE.trim())
    : {};

  const enabledTools =
    parseExactList(
      env.PRIORITY_ACCOUNTING_ENABLED_TOOLS,
      EXACT_ACCT_TOOL_RE,
      'PRIORITY_ACCOUNTING_ENABLED_TOOLS',
    ) ?? fileCfg.enabledTools;

  const pilotToolRaw = env.PRIORITY_ACCOUNTING_PILOT?.trim() || fileCfg.pilotTool;
  if (pilotToolRaw && !EXACT_ACCT_TOOL_RE.test(pilotToolRaw)) {
    throw new AccountingConfigError(
      'CONFIG_INVALID_PILOT',
      'PRIORITY_ACCOUNTING_PILOT must be a single exact acct_* tool name.',
    );
  }

  const stateDir = env.PRIORITY_ACCOUNTING_STATE_DIR?.trim() || fileCfg.stateDir;
  const exportDir = env.PRIORITY_ACCOUNTING_EXPORT_DIR?.trim() || fileCfg.exportDir;

  if (stateDir) assertSafeRuntimeDir(stateDir, 'PRIORITY_ACCOUNTING_STATE_DIR');
  if (exportDir) assertSafeRuntimeDir(exportDir, 'PRIORITY_ACCOUNTING_EXPORT_DIR');
  if (mode === 'write' && !ctx.demo && !stateDir) {
    throw new AccountingConfigError(
      'CONFIG_STATE_DIR_REQUIRED',
      'PRIORITY_ACCOUNTING_STATE_DIR is required when PRIORITY_ACCOUNTING_MODE=write.',
    );
  }

  const rawDelivery = (env.PRIORITY_APPROVAL_DELIVERY?.trim().toLowerCase() ||
    fileCfg.approvalDelivery ||
    (ctx.demo
      ? 'inline'
      : ctx.transport === 'http'
        ? 'issuer'
        : 'outofband')) as ApprovalDeliveryMode;

  if (!['elicit', 'outofband', 'issuer', 'inline'].includes(rawDelivery)) {
    throw new AccountingConfigError(
      'CONFIG_INVALID_APPROVAL_DELIVERY',
      'PRIORITY_APPROVAL_DELIVERY must be one of: elicit, outofband, issuer, inline.',
    );
  }
  if (rawDelivery === 'inline' && !ctx.demo) {
    throw new AccountingConfigError(
      'CONFIG_INLINE_APPROVAL_FORBIDDEN',
      'PRIORITY_APPROVAL_DELIVERY=inline is allowed only in --demo sandbox mode.',
    );
  }
  if (mode === 'write' && ctx.transport === 'http' && rawDelivery !== 'issuer') {
    throw new AccountingConfigError(
      'CONFIG_HTTP_REQUIRES_ISSUER',
      'HTTP deployments with PRIORITY_ACCOUNTING_MODE=write require PRIORITY_APPROVAL_DELIVERY=issuer.',
    );
  }

  const programs = {
    ...(fileCfg.programs ?? {}),
    ...(parseOptionalJsonRecord<Record<string, string>>(
      env.PRIORITY_PROGRAMS,
      'PRIORITY_PROGRAMS',
    ) ?? {}),
  };

  const vatAccounts =
    parseOptionalJsonRecord<VatAccountsConfig>(
      env.PRIORITY_VAT_ACCOUNTS,
      'PRIORITY_VAT_ACCOUNTS',
    ) ?? fileCfg.vatAccounts;

  const vatRoundingRaw = (env.PRIORITY_VAT_ROUNDING?.trim().toLowerCase() ||
    fileCfg.vatRounding ||
    'line') as VatRoundingMode;
  if (vatRoundingRaw !== 'line' && vatRoundingRaw !== 'document') {
    throw new AccountingConfigError(
      'CONFIG_INVALID_VAT_ROUNDING',
      'PRIORITY_VAT_ROUNDING must be "line" or "document".',
    );
  }

  const jeReservedPatterns = env.PRIORITY_JE_RESERVED_PATTERNS?.trim()
    ? env.PRIORITY_JE_RESERVED_PATTERNS.split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : (fileCfg.jeReservedPatterns ?? []);

  const genericExemptForms =
    parseExactList(
      env.PRIORITY_ACCOUNTING_GENERIC_EXEMPT,
      SAFE_FORM_RE,
      'PRIORITY_ACCOUNTING_GENERIC_EXEMPT',
    ) ??
    fileCfg.genericExemptForms ??
    [];

  const jeBatchMax = parseBoundedInt(
    env.PRIORITY_ACCOUNTING_JE_BATCH_MAX,
    fileCfg.jeBatchMax ?? 1,
    1,
    15,
    'PRIORITY_ACCOUNTING_JE_BATCH_MAX',
  );
  const docBatchMax = parseBoundedInt(
    env.PRIORITY_ACCOUNTING_DOC_BATCH_MAX,
    fileCfg.docBatchMax ?? 1,
    1,
    5,
    'PRIORITY_ACCOUNTING_DOC_BATCH_MAX',
  );

  const legacyBankRefRaw = env.PRIORITY_ACCOUNTING_LEGACY_BANK_REF?.trim().toLowerCase();
  const legacyBankRefFormat =
    legacyBankRefRaw !== undefined
      ? ['1', 'true', 'yes', 'on'].includes(legacyBankRefRaw)
      : (fileCfg.legacyBankRefFormat ?? false);

  const writerId = env.PRIORITY_ACCOUNTING_WRITER_ID?.trim() || fileCfg.writerId || 'local';
  const expectedReconUser =
    env.PRIORITY_EXPECTED_RECON_USER?.trim() || fileCfg.expectedReconUser || undefined;
  const localCurrency = env.PRIORITY_LOCAL_CURRENCY?.trim() || fileCfg.localCurrency || 'ILS';
  const jeDefaultPattern =
    env.PRIORITY_JE_DEFAULT_PATTERN?.trim() || fileCfg.jeDefaultPattern || undefined;
  const fxRoundingAccount =
    env.PRIORITY_FX_ROUNDING_ACCOUNT?.trim() || fileCfg.fxRoundingAccount || undefined;
  const vatRate = env.PRIORITY_VAT_RATE?.trim() || fileCfg.vatRate || undefined;
  const vatPartialRatio =
    env.PRIORITY_VAT_PARTIAL_RATIO?.trim() || fileCfg.vatPartialRatio || undefined;
  const stateKey = env.PRIORITY_ACCOUNTING_STATE_KEY?.trim() || undefined;

  // Hash non-secret config fields so Tier 3 approvals bind to the exact accounting settings.
  const configRevision = createHash('sha256')
    .update(
      JSON.stringify({
        mode,
        writerId,
        approvalDelivery: rawDelivery,
        expectedReconUser: expectedReconUser ?? null,
        localCurrency,
        jeDefaultPattern: jeDefaultPattern ?? null,
        jeReservedPatterns,
        programs,
        fxRoundingAccount: fxRoundingAccount ?? null,
        vatRate: vatRate ?? null,
        vatPartialRatio: vatPartialRatio ?? null,
        vatAccounts: vatAccounts ?? null,
        vatRounding: vatRoundingRaw,
        jeBatchMax,
        docBatchMax,
        legacyBankRefFormat,
      }),
    )
    .digest('hex');

  return {
    mode,
    enabledTools,
    pilotTool: pilotToolRaw,
    stateDir,
    exportDir,
    stateKey,
    writerId,
    approvalDelivery: rawDelivery,
    expectedReconUser,
    localCurrency,
    jeDefaultPattern,
    jeReservedPatterns,
    programs,
    fxRoundingAccount,
    vatRate,
    vatPartialRatio,
    vatAccounts,
    vatRounding: vatRoundingRaw,
    jeBatchMax,
    docBatchMax,
    genericExemptForms,
    legacyBankRefFormat,
    configRevision,
  };
}

/** Check whether a specific `acct_*` tool is enabled by mode, allowlist, and pilot gate. */
export function isAccountingToolEnabled(
  cfg: AccountingConfig | undefined,
  toolName: string,
  tier: 1 | 2 | 3,
): boolean {
  if (!cfg || cfg.mode === 'off') return false;
  if (cfg.mode === 'read' && tier > 1) return false;
  if (cfg.pilotTool && cfg.pilotTool !== toolName) return false;
  if (cfg.enabledTools && !cfg.enabledTools.includes(toolName)) return false;
  return true;
}
