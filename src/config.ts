import { z } from 'zod';
import {
  DEMO_BONDED_WAREHOUSE,
  DEMO_COMPANY,
  DEMO_ENVIRONMENT,
  DEMO_SERVICE_ROOT,
} from './demo/demo-data.js';
import {
  type AccountingConfig,
  AccountingConfigError,
  loadAccountingConfig,
} from './lib/accounting/config.js';

const DEMO_TRUTHY = new Set(['1', 'true', 'yes', 'on']);

/** True when `--demo` is passed on argv or `PRIORITY_DEMO` is set to a truthy flag. */
export function isDemoRequested(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): boolean {
  if (argv.includes('--demo')) return true;
  const raw = (env.PRIORITY_DEMO ?? '').trim().toLowerCase();
  return DEMO_TRUTHY.has(raw);
}

/**
 * Parse PRIORITY_READ_ONLY, failing SAFE. Writes are enabled ONLY when the value is an
 * explicit, recognized "off" token (false / 0 / no / off / disabled, case- and space-insensitive).
 * A typo, an unrecognized value, or an UNSET variable all leave the server READ-ONLY (writes
 * disabled) — so a misconfiguration can never silently expose writes to a live ERP. This is the
 * opposite of a naive `v === 'true'`, under which 'True'/'TRUE'/'1'/'yes' (values meant to ENABLE
 * protection) silently turned it OFF.
 */
export function parseReadOnly(raw: string | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  const WRITES_ENABLED = new Set(['false', '0', 'no', 'off', 'disabled']);
  const READ_ONLY = new Set(['true', '1', 'yes', 'on', 'enabled', '']); // '' = unset ⇒ safe default
  if (WRITES_ENABLED.has(v)) return false;
  if (READ_ONLY.has(v)) return true;
  // Unrecognized non-empty value: fail safe and make the misconfiguration visible on stderr
  // (stderr is safe for the stdio MCP transport; only stdout must stay clean).
  console.error(
    `[config] PRIORITY_READ_ONLY="${raw}" is not a recognized value; defaulting to READ-ONLY (writes disabled). Set PRIORITY_READ_ONLY=false to enable writes.`,
  );
  return true;
}

/** Parse a comma-separated tool list; an empty/whitespace-only value becomes undefined
 *  (NOT an empty array — an empty allowlist would otherwise de-register every tool). */
function parseToolList(v?: string): string[] | undefined {
  if (!v) return undefined;
  const list = v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? list : undefined;
}

/**
 * Parse MCP_HTTP_ACTOR_TOKENS from either JSON (`{"chief-of-staff":"tok1","collections":"tok2"}`)
 * or comma-separated `actor=token` pairs. Rejects empty actors/tokens and duplicate tokens.
 */
export function parseActorTokens(raw?: string): Record<string, string> | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const out: Record<string, string> = {};
  const seenTokens = new Set<string>();
  const add = (actor: string, token: string) => {
    const a = actor.trim();
    const t = token.trim();
    if (!a || !t)
      throw new Error('MCP_HTTP_ACTOR_TOKENS entries must have non-empty actor and token');
    if (seenTokens.has(t))
      throw new Error('MCP_HTTP_ACTOR_TOKENS cannot map the same token to multiple actors');
    seenTokens.add(t);
    out[a] = t;
  };
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(
        'MCP_HTTP_ACTOR_TOKENS JSON must be an object mapping actor names to bearer tokens',
      );
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== 'string') {
        throw new Error(`MCP_HTTP_ACTOR_TOKENS value for "${k}" must be a string`);
      }
      add(k, v);
    }
  } else {
    for (const pair of trimmed.split(',')) {
      const part = pair.trim();
      if (!part) continue;
      const eq = part.indexOf('=');
      if (eq <= 0 || eq === part.length - 1) {
        throw new Error('MCP_HTTP_ACTOR_TOKENS pairs must use "actor=token" syntax');
      }
      add(part.slice(0, eq), part.slice(eq + 1));
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export interface ActorQuotaLimit {
  reads?: number;
  writes?: number;
}

/** Parse PRIORITY_ACTOR_LIMITS JSON: `{"collections":{"reads":500,"writes":50}}`. */
export function parseActorLimits(raw?: string): Record<string, ActorQuotaLimit> | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const parsed = JSON.parse(trimmed) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('PRIORITY_ACTOR_LIMITS must be a JSON object');
  }
  const out: Record<string, ActorQuotaLimit> = {};
  for (const [actor, val] of Object.entries(parsed as Record<string, unknown>)) {
    const a = actor.trim();
    if (!a || !val || typeof val !== 'object' || Array.isArray(val)) {
      throw new Error(`PRIORITY_ACTOR_LIMITS entry for "${actor}" must be an object`);
    }
    const rec = val as Record<string, unknown>;
    const lim: ActorQuotaLimit = {};
    if (rec.reads !== undefined) {
      if (typeof rec.reads !== 'number' || !Number.isInteger(rec.reads) || rec.reads < 0) {
        throw new Error(`PRIORITY_ACTOR_LIMITS.${a}.reads must be a non-negative integer`);
      }
      lim.reads = rec.reads;
    }
    if (rec.writes !== undefined) {
      if (typeof rec.writes !== 'number' || !Number.isInteger(rec.writes) || rec.writes < 0) {
        throw new Error(`PRIORITY_ACTOR_LIMITS.${a}.writes must be a non-negative integer`);
      }
      lim.writes = rec.writes;
    }
    out[a] = lim;
  }
  return Object.keys(out).length ? out : undefined;
}

function connectionUrl(name: string) {
  return z
    .string()
    .url(`${name} must be a valid URL`)
    .refine((value) => {
      try {
        const url = new URL(value);
        return (
          ['http:', 'https:'].includes(url.protocol) &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash
        );
      } catch {
        return false;
      }
    }, `${name} must use HTTP(S) without credentials, query strings or fragments`);
}

const configSchema = z
  .object({
    // --- Priority connection ---
    // The OData service root is resolved with this precedence (see priority-client.ts):
    //   1. PRIORITY_SERVICE_ROOT (full root verbatim), else
    //   2. PRIORITY_BASE_URL + '/' + PRIORITY_COMPANY  (BASE_URL already includes the .ini), else
    //   3. PRIORITY_API_URL + '/' + PRIORITY_ENVIRONMENT + '/' + PRIORITY_COMPANY
    priorityServiceRoot: connectionUrl('PRIORITY_SERVICE_ROOT').optional(),
    // Base up to and INCLUDING the system .ini segment, e.g.
    //   https://priority.example.com/odata/Priority/tabula.ini
    priorityBaseUrl: connectionUrl('PRIORITY_BASE_URL').optional(),
    priorityApiUrl: connectionUrl('PRIORITY_API_URL').optional(),
    // The system-database / .ini segment between `/odata/Priority/` and the company, used
    // only with PRIORITY_API_URL. Often `tabula.ini`, but installation-specific (e.g.
    // `tabula.ini`). Prefer folding it into PRIORITY_BASE_URL.
    priorityEnvironment: z.string().min(1).default('tabula.ini'),
    priorityCompany: z.string().min(1).optional(),
    // Auth (HTTP Basic). Preferred: PRIORITY_PAT — a Personal Access Token sent as
    // base64(<PAT>:PAT). Alternative: PRIORITY_USERNAME + PRIORITY_PASSWORD (classic on-prem,
    // or the manual PAT form USERNAME=<token> PASSWORD=PAT).
    priorityPat: z.string().min(1).optional(),
    priorityUsername: z.string().min(1).optional(),
    priorityPassword: z.string().min(1).optional(),
    // Optional per-application licensing headers (Priority 18.3+).
    priorityAppId: z.string().optional(),
    priorityAppKey: z.string().optional(),
    priorityLanguage: z.enum(['EN', 'HE']).default('EN'),
    priorityCustomPrefix: z.string().optional(),
    priorityCustomEntities: z
      .string()
      .optional()
      .transform((v) => (v ? v.split(',').map((s) => s.trim()) : [])),
    priorityBondedWarehouse: z.string().trim().min(1).optional(),
    priorityDemo: z.boolean().default(false),
    priorityReadOnly: z.string().optional().transform(parseReadOnly),
    priorityCoalesceReads: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    priorityReportConcurrency: z.coerce.number().int().min(1).max(2).default(2),
    priorityToolProfile: z.enum(['full', 'operations', 'accounting']).default('full'),
    priorityAllowedTools: z.string().optional().transform(parseToolList),
    priorityBlockedTools: z.string().optional().transform(parseToolList),
    cacheTtlSeconds: z.coerce.number().int().positive().default(60),
    cacheMaxBytes: z.coerce
      .number()
      .int()
      .positive()
      .default(32 * 1024 * 1024),
    priorityRateScope: z.string().min(1).optional(),
    priorityMaxConcurrency: z.coerce.number().int().positive().default(4),
    priorityMaxPending: z.coerce.number().int().positive().default(100),
    priorityMaxReadBodyBytes: z.coerce
      .number()
      .int()
      .positive()
      .default(16 * 1024 * 1024),
    priorityMaxMetadataBodyBytes: z.coerce
      .number()
      .int()
      .positive()
      .default(32 * 1024 * 1024),
    rateLimitPerMinute: z.coerce.number().int().positive().default(90),
    // Per-request timeout (ms). Bounds a hung Priority endpoint (undici would otherwise wait
    // ~5 min per attempt). Generous by default so heavy $expand windows still complete.
    requestTimeoutMs: z.coerce.number().int().positive().default(120000),
    logLevel: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
    mcpTransport: z.enum(['stdio', 'http']).default('stdio'),
    mcpHttpPort: z.coerce.number().int().positive().default(3000),
    // HTTP transport hardening. Default host is loopback so the server is NOT exposed to the
    // network unless the operator opts in. A bearer token (if set) is required on every /mcp
    // request; browser Origins must be allowlisted (DNS-rebinding defense).
    mcpHttpHost: z.string().min(1).default('127.0.0.1'),
    mcpHttpAuthToken: z.string().min(1).optional(),
    mcpHttpActorTokens: z
      .string()
      .optional()
      .transform((v, ctx) => {
        try {
          return parseActorTokens(v);
        } catch (err) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: err instanceof Error ? err.message : String(err),
          });
          return z.NEVER;
        }
      }),
    mcpHttpAllowedOrigins: z.string().optional().transform(parseToolList),
    // Unified write-gateway governance: actor identity, writes.jsonl, pre-create dedup, per-actor quotas.
    priorityDefaultActor: z.string().trim().min(1).default('local'),
    priorityWriteAuditLog: z.string().trim().optional(),
    priorityDuplicateCheck: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    priorityActorDailyReadLimit: z.coerce.number().int().nonnegative().optional(),
    priorityActorDailyWriteLimit: z.coerce.number().int().nonnegative().optional(),
    priorityActorLimits: z
      .string()
      .optional()
      .transform((v, ctx) => {
        try {
          return parseActorLimits(v);
        } catch (err) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: err instanceof Error ? err.message : String(err),
          });
          return z.NEVER;
        }
      }),
  })
  .superRefine((cfg, ctx) => {
    // Need a way to build the service root.
    if (!cfg.priorityServiceRoot && !cfg.priorityBaseUrl && !cfg.priorityApiUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['priorityBaseUrl'],
        message:
          'Provide PRIORITY_BASE_URL (+ PRIORITY_COMPANY), or PRIORITY_API_URL (+ PRIORITY_COMPANY), or PRIORITY_SERVICE_ROOT',
      });
    }
    // Company is required unless the full service root is given explicitly.
    if (!cfg.priorityServiceRoot && !cfg.priorityCompany) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['priorityCompany'],
        message: 'PRIORITY_COMPANY is required unless PRIORITY_SERVICE_ROOT is set',
      });
    }
    // Need credentials: a PAT, or a username+password pair.
    if (!cfg.priorityPat && !(cfg.priorityUsername && cfg.priorityPassword)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['priorityPat'],
        message: 'Provide PRIORITY_PAT, or PRIORITY_USERNAME + PRIORITY_PASSWORD',
      });
    }
  });

export type Config = z.infer<typeof configSchema> & {
  accounting?: AccountingConfig;
};

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): Config {
  const demo = isDemoRequested(env, argv);
  const result = configSchema.safeParse({
    priorityServiceRoot: demo ? DEMO_SERVICE_ROOT : env.PRIORITY_SERVICE_ROOT,
    priorityBaseUrl: demo ? undefined : env.PRIORITY_BASE_URL,
    priorityApiUrl: demo ? undefined : env.PRIORITY_API_URL,
    priorityEnvironment: demo ? DEMO_ENVIRONMENT : env.PRIORITY_ENVIRONMENT,
    priorityCompany: demo ? DEMO_COMPANY : env.PRIORITY_COMPANY,
    priorityPat: demo ? 'demo-sandbox-token' : env.PRIORITY_PAT,
    priorityUsername: demo ? undefined : env.PRIORITY_USERNAME,
    priorityPassword: demo ? undefined : env.PRIORITY_PASSWORD,
    priorityAppId: demo ? undefined : env.PRIORITY_APP_ID,
    priorityAppKey: demo ? undefined : env.PRIORITY_APP_KEY,
    priorityLanguage: env.PRIORITY_LANGUAGE,
    priorityCustomPrefix: env.PRIORITY_CUSTOM_PREFIX,
    priorityCustomEntities: env.PRIORITY_CUSTOM_ENTITIES,
    priorityBondedWarehouse: demo
      ? env.PRIORITY_BONDED_WAREHOUSE || DEMO_BONDED_WAREHOUSE
      : env.PRIORITY_BONDED_WAREHOUSE,
    priorityDemo: demo,
    // In demo sandbox mode, enable in-memory writes by default (each write tool still defaults
    // to dryRun=true preview) unless the caller explicitly sets PRIORITY_READ_ONLY.
    priorityReadOnly:
      demo && !(env.PRIORITY_READ_ONLY ?? '').trim() ? 'false' : env.PRIORITY_READ_ONLY,
    priorityCoalesceReads: env.PRIORITY_COALESCE_READS,
    priorityReportConcurrency: env.PRIORITY_REPORT_CONCURRENCY,
    priorityToolProfile: env.PRIORITY_TOOL_PROFILE,
    priorityAllowedTools: env.PRIORITY_ALLOWED_TOOLS,
    priorityBlockedTools: env.PRIORITY_BLOCKED_TOOLS,
    cacheTtlSeconds: env.CACHE_TTL_SECONDS,
    cacheMaxBytes: env.CACHE_MAX_BYTES,
    priorityRateScope: env.PRIORITY_RATE_SCOPE,
    priorityMaxConcurrency: env.PRIORITY_MAX_CONCURRENCY,
    priorityMaxPending: env.PRIORITY_MAX_PENDING,
    priorityMaxReadBodyBytes: env.PRIORITY_MAX_READ_BODY_BYTES,
    priorityMaxMetadataBodyBytes: env.PRIORITY_MAX_METADATA_BODY_BYTES,
    rateLimitPerMinute: env.RATE_LIMIT_PER_MINUTE,
    requestTimeoutMs: env.REQUEST_TIMEOUT_MS,
    logLevel: env.LOG_LEVEL,
    mcpTransport: env.MCP_TRANSPORT,
    mcpHttpPort: env.MCP_HTTP_PORT,
    mcpHttpHost: env.MCP_HTTP_HOST,
    mcpHttpAuthToken: env.MCP_HTTP_AUTH_TOKEN,
    mcpHttpActorTokens: env.MCP_HTTP_ACTOR_TOKENS,
    mcpHttpAllowedOrigins: env.MCP_HTTP_ALLOWED_ORIGINS,
    priorityDefaultActor: env.PRIORITY_DEFAULT_ACTOR,
    priorityWriteAuditLog: env.PRIORITY_WRITE_AUDIT_LOG,
    priorityDuplicateCheck: env.PRIORITY_DUPLICATE_CHECK,
    priorityActorDailyReadLimit: env.PRIORITY_ACTOR_DAILY_READ_LIMIT,
    priorityActorDailyWriteLimit: env.PRIORITY_ACTOR_DAILY_WRITE_LIMIT,
    priorityActorLimits: env.PRIORITY_ACTOR_LIMITS,
  });

  if (!result.success) {
    const errors = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    console.error(`Configuration error:\n${errors.join('\n')}`);
    process.exit(1);
  }

  if (result.data.rateLimitPerMinute > 90)
    console.error(
      '[config] RATE_LIMIT_PER_MINUTE exceeds the conservative process-local default; confirm the account limit and budget other integrations separately.',
    );

  let accounting: AccountingConfig;
  try {
    accounting = loadAccountingConfig(env, {
      demo,
      transport: result.data.mcpTransport,
    });
  } catch (err) {
    const message =
      err instanceof AccountingConfigError
        ? `${err.code}: ${err.message}`
        : err instanceof Error
          ? err.message
          : String(err);
    console.error(`Accounting configuration error:\n  - ${message}`);
    process.exit(1);
  }

  return { ...result.data, accounting };
}
