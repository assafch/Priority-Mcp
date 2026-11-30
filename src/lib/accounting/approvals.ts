import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { ApprovalDeliveryMode } from './config.js';
import { ensurePrivateDir } from './locks.js';

/**
 * Accounting Approvals v2 (strictly separate from legacy `src/lib/approval-codes.ts`).
 *
 * Security invariants:
 *  - Full 64-hex SHA-256 fingerprint over canonical JSON binding:
 *    schemaVersion, companyScope, tool, subject, inputs, sorted row identities,
 *    canonical decimal amount strings, dates, periodProof, configRevision.
 *  - 10-minute TTL (`ACCOUNTING_APPROVAL_TTL_MS`).
 *  - Atomic single-use spend via `renameSync` + directory `fsync` immediately before dispatch.
 *  - NEVER echoes the submitted or expected approval code in ANY error/refusal message.
 *  - Supports 4 delivery policies: `elicit`, `outofband` (code withheld from tool output),
 *    `issuer` (externally signed HMAC token, required for HTTP), and `inline` (demo-only).
 */

export const ACCOUNTING_APPROVAL_SCHEMA_VERSION = 2;
export const ACCOUNTING_APPROVAL_TTL_MS = 600_000;

/** Unambiguous human-typeable base32 alphabet (no 0/O, 1/I). */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_FORMAT = /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/;

export interface AccountingApprovalBinding {
  companyScope: string;
  tool: string;
  subject: string;
  inputs: Record<string, unknown>;
  /** Sorted row/document identities covered by this irreversible action. */
  rowIdentities: string[];
  /** Canonical decimal strings (e.g. `"1234.56"`) keyed by label. */
  amounts: Record<string, string>;
  /** ISO YYYY-MM-DD dates covered by this action. */
  dates: string[];
  /** Fresh uncached period verification proof from `ACCDATES`. */
  periodProof: unknown;
  /** SHA-256 config revision from `AccountingConfig.configRevision`. */
  configRevision: string;
}

interface StoredApprovalRecord {
  approvalId: string;
  schemaVersion: number;
  companyScope: string;
  tool: string;
  subject: string;
  fingerprint: string;
  codeHash: string;
  delivery: ApprovalDeliveryMode;
  issuedAt: string;
  expiresAt: string;
  expiresAtMs: number;
}

export interface IssuedApprovalPreview {
  approvalId: string;
  delivery: ApprovalDeliveryMode;
  fingerprint: string;
  issuedAt: string;
  expiresAt: string;
  /** Included ONLY in `--demo` `inline` mode; omitted in `outofband`, `elicit`, and `issuer`. */
  approvalCode?: string;
  /** File path where out-of-band code was written (mode 0o600), outside MCP tool text value. */
  outOfBandChannel?: string;
  hint: string;
}

export type ApprovalVerifyResult =
  | { ok: true; approvalId: string; fingerprint: string }
  | { ok: false; code: string; reason: string };

export interface ApprovalDeliveryDeps {
  delivery: ApprovalDeliveryMode;
  isDemo: boolean;
  stateDir: string;
  /** Required for `issuer` mode (HMAC-SHA256 verification of externally issued tokens). */
  issuerSecret?: string;
  /** Optional private out-of-band notifier (e.g., stderr or local owner CLI notification). */
  notifyOutOfBand?: (notice: {
    approvalId: string;
    tool: string;
    subject: string;
    code: string;
    filePath: string;
    expiresAt: string;
  }) => void;
  /** Optional MCP `elicitation/create` bridge for `elicit` mode. */
  elicitApproval?: (request: {
    tool: string;
    subject: string;
    fingerprint: string;
    summary: string;
  }) => Promise<{ approved: boolean }>;
  now?: () => number;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** Compute the full 64-hex SHA-256 fingerprint over the canonicalized approval binding. */
export function accountingApprovalFingerprint(binding: AccountingApprovalBinding): string {
  const payload = {
    schemaVersion: ACCOUNTING_APPROVAL_SCHEMA_VERSION,
    companyScope: binding.companyScope,
    tool: binding.tool,
    subject: binding.subject,
    inputs: binding.inputs,
    rowIdentities: [...binding.rowIdentities].sort(),
    amounts: binding.amounts,
    dates: [...binding.dates].sort(),
    periodProof: binding.periodProof,
    configRevision: binding.configRevision,
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical(payload)))
    .digest('hex');
}

function generateApprovalCode(): string {
  const bytes = randomBytes(12);
  const chars = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]);
  return `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8, 12).join('')}`;
}

function hashCode(code: string): string {
  return createHash('sha256').update(code.trim().toUpperCase()).digest('hex');
}

function fsyncDirBestEffort(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch {
    // best-effort
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function approvalsDir(stateDir: string): string {
  return join(stateDir, 'approvals');
}

function activeRecordPath(stateDir: string, codeHash: string): string {
  return join(approvalsDir(stateDir), `${codeHash}.active.json`);
}

function spentRecordPath(stateDir: string, codeHash: string): string {
  return join(approvalsDir(stateDir), `${codeHash}.spent.json`);
}

function outOfBandPath(stateDir: string, approvalId: string): string {
  return join(stateDir, 'approvals-outofband', `${approvalId}.txt`);
}

function writeExclusivePrivate(path: string, content: string): void {
  const dir = dirname(path);
  ensurePrivateDir(dir);
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  fsyncDirBestEffort(dir);
}

/**
 * Issue a preview-bound approval token for a Tier 3 accounting action.
 * Enforces delivery policy:
 *  - `inline`: ONLY in `--demo` mode (throws otherwise).
 *  - `outofband`: writes code to a private 0o600 file + private notifier, NEVER includes code in preview!
 *  - `elicit`: returns fingerprint/metadata; actual approval happens interactively via MCP elicitation.
 *  - `issuer`: returns fingerprint/metadata for external issuer signing.
 */
export function issueAccountingApproval(
  binding: AccountingApprovalBinding,
  deps: ApprovalDeliveryDeps,
): IssuedApprovalPreview {
  const now = deps.now ? deps.now() : Date.now();
  const fingerprint = accountingApprovalFingerprint(binding);
  const approvalId = randomUUID();
  const issuedAt = new Date(now).toISOString();
  const expiresAtMs = now + ACCOUNTING_APPROVAL_TTL_MS;
  const expiresAt = new Date(expiresAtMs).toISOString();

  if (deps.delivery === 'inline' && !deps.isDemo) {
    throw new Error(
      'INLINE_APPROVAL_FORBIDDEN: inline approval delivery is allowed only in --demo mode.',
    );
  }

  if (deps.delivery === 'elicit') {
    return {
      approvalId,
      delivery: 'elicit',
      fingerprint,
      issuedAt,
      expiresAt,
      hint: 'Re-run with dryRun=false to request direct interactive user confirmation via MCP elicitation.',
    };
  }

  if (deps.delivery === 'issuer') {
    return {
      approvalId,
      delivery: 'issuer',
      fingerprint,
      issuedAt,
      expiresAt,
      hint: 'Obtain a signed single-use approval token for this fingerprint from the external approval issuer.',
    };
  }

  // `outofband` or demo `inline`: persist single-use active record keyed by SHA-256(code).
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateApprovalCode();
    const codeHash = hashCode(code);
    const stored: StoredApprovalRecord = {
      approvalId,
      schemaVersion: ACCOUNTING_APPROVAL_SCHEMA_VERSION,
      companyScope: binding.companyScope,
      tool: binding.tool,
      subject: binding.subject,
      fingerprint,
      codeHash,
      delivery: deps.delivery,
      issuedAt,
      expiresAt,
      expiresAtMs,
    };
    try {
      writeExclusivePrivate(activeRecordPath(deps.stateDir, codeHash), JSON.stringify(stored));
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
      throw err;
    }

    if (deps.delivery === 'outofband') {
      const oobFile = outOfBandPath(deps.stateDir, approvalId);
      writeExclusivePrivate(
        oobFile,
        `approvalId=${approvalId}\ntool=${binding.tool}\nsubject=${binding.subject}\nfingerprint=${fingerprint}\nexpiresAt=${expiresAt}\ncode=${code}\n`,
      );
      deps.notifyOutOfBand?.({
        approvalId,
        tool: binding.tool,
        subject: binding.subject,
        code,
        filePath: oobFile,
        expiresAt,
      });
      return {
        approvalId,
        delivery: 'outofband',
        fingerprint,
        issuedAt,
        expiresAt,
        outOfBandChannel: oobFile,
        hint: 'Approval code was delivered out-of-band (withheld from tool output). Owner must read the private out-of-band channel and supply the code explicitly.',
      };
    }

    // Demo-only inline mode
    return {
      approvalId,
      delivery: 'inline',
      fingerprint,
      issuedAt,
      expiresAt,
      approvalCode: code,
      hint: 'Demo sandbox inline approval code. Re-run with dryRun=false and approvalCode.',
    };
  }

  throw new Error('Could not generate a unique accounting approval code.');
}

/**
 * Create a signed external-issuer approval token (`v2.<base64url-payload>.<hex-hmac>`).
 * Used by external HTTP approval issuers and unit tests.
 */
export function signIssuerApprovalToken(
  params: {
    approvalId?: string;
    binding: AccountingApprovalBinding;
    expiresAtMs: number;
  },
  secret: string,
): string {
  const payloadObj = {
    v: ACCOUNTING_APPROVAL_SCHEMA_VERSION,
    id: params.approvalId ?? randomUUID(),
    tool: params.binding.tool,
    subject: params.binding.subject,
    companyScope: params.binding.companyScope,
    fp: accountingApprovalFingerprint(params.binding),
    exp: params.expiresAtMs,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(payloadB64).digest('hex');
  return `v2.${payloadB64}.${sig}`;
}

function checkBindingMatch(
  stored: Pick<
    StoredApprovalRecord,
    'tool' | 'subject' | 'companyScope' | 'fingerprint' | 'expiresAtMs'
  >,
  binding: AccountingApprovalBinding,
  expectedFingerprint: string,
  now: number,
): ApprovalVerifyResult {
  if (now > stored.expiresAtMs) {
    return {
      ok: false,
      code: 'APPROVAL_EXPIRED',
      reason: 'Approval has expired; run a fresh preview (dryRun=true).',
    };
  }
  if (stored.companyScope !== binding.companyScope) {
    return {
      ok: false,
      code: 'APPROVAL_SCOPE_MISMATCH',
      reason: 'Approval belongs to a different company/environment scope; run a fresh preview.',
    };
  }
  if (stored.tool !== binding.tool) {
    return {
      ok: false,
      code: 'APPROVAL_TOOL_MISMATCH',
      reason: 'Approval was issued for a different tool; run a fresh preview.',
    };
  }
  if (stored.subject !== binding.subject) {
    return {
      ok: false,
      code: 'APPROVAL_SUBJECT_MISMATCH',
      reason: 'Approval was issued for a different document/subject; run a fresh preview.',
    };
  }
  if (stored.fingerprint !== expectedFingerprint) {
    return {
      ok: false,
      code: 'APPROVAL_STATE_CHANGED',
      reason: 'Live ERP state or parameters changed since preview; run a fresh preview.',
    };
  }
  return { ok: true, approvalId: '', fingerprint: expectedFingerprint };
}

/**
 * Verify and atomically spend a Tier 3 accounting approval right before dispatch.
 * NEVER echoes the submitted code/token in any error message.
 */
export async function verifyAndSpendAccountingApproval(
  binding: AccountingApprovalBinding,
  submittedCode: string | undefined,
  deps: ApprovalDeliveryDeps,
): Promise<ApprovalVerifyResult> {
  const now = deps.now ? deps.now() : Date.now();
  const expectedFingerprint = accountingApprovalFingerprint(binding);

  if (deps.delivery === 'inline' && !deps.isDemo) {
    return {
      ok: false,
      code: 'INLINE_APPROVAL_FORBIDDEN',
      reason: 'Inline approval delivery is permitted only in --demo sandbox mode.',
    };
  }

  // 1. Interactive MCP elicitation
  if (deps.delivery === 'elicit') {
    if (!deps.elicitApproval) {
      return {
        ok: false,
        code: 'ELICIT_UNSUPPORTED',
        reason: 'MCP client does not support elicitation; configure outofband or issuer delivery.',
      };
    }
    const resp = await deps.elicitApproval({
      tool: binding.tool,
      subject: binding.subject,
      fingerprint: expectedFingerprint,
      summary: `${binding.tool} on ${binding.subject} (${binding.rowIdentities.length} item(s))`,
    });
    if (!resp.approved) {
      return {
        ok: false,
        code: 'APPROVAL_DECLINED',
        reason: 'User declined confirmation via MCP elicitation; nothing was dispatched.',
      };
    }
    return { ok: true, approvalId: randomUUID(), fingerprint: expectedFingerprint };
  }

  if (!submittedCode?.trim()) {
    return {
      ok: false,
      code: 'APPROVAL_REQUIRED',
      reason: 'Irreversible Tier 3 action requires a valid approval code from a fresh preview.',
    };
  }

  // 2. External signed issuer token (HTTP / multi-user)
  if (deps.delivery === 'issuer') {
    if (!deps.issuerSecret) {
      return {
        ok: false,
        code: 'ISSUER_NOT_CONFIGURED',
        reason: 'PRIORITY_ACCOUNTING_STATE_KEY is required to verify issuer approval tokens.',
      };
    }
    const parts = submittedCode.trim().split('.');
    if (parts.length !== 3 || parts[0] !== 'v2') {
      return {
        ok: false,
        code: 'APPROVAL_INVALID',
        reason: 'Submitted approval token format is invalid.',
      };
    }
    const [, payloadB64, sigHex] = parts;
    const expectedSig = createHmac('sha256', deps.issuerSecret).update(payloadB64).digest('hex');
    if (
      sigHex.length !== expectedSig.length ||
      !/^[0-9a-f]+$/i.test(sigHex) ||
      !timingSafeEqual(Buffer.from(sigHex.toLowerCase(), 'hex'), Buffer.from(expectedSig, 'hex'))
    ) {
      return {
        ok: false,
        code: 'APPROVAL_INVALID_SIGNATURE',
        reason: 'Submitted approval token signature could not be verified.',
      };
    }
    let decoded: {
      v: number;
      id: string;
      tool: string;
      subject: string;
      companyScope: string;
      fp: string;
      exp: number;
    };
    try {
      decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      return {
        ok: false,
        code: 'APPROVAL_INVALID',
        reason: 'Submitted approval token payload is malformed.',
      };
    }
    const checked = checkBindingMatch(
      {
        tool: decoded.tool,
        subject: decoded.subject,
        companyScope: decoded.companyScope,
        fingerprint: decoded.fp,
        expiresAtMs: decoded.exp,
      },
      binding,
      expectedFingerprint,
      now,
    );
    if (!checked.ok) return checked;

    // Enforce single-use atomically via `open('wx')` on the spent marker.
    const tokenHash = createHash('sha256').update(decoded.id).digest('hex');
    try {
      writeExclusivePrivate(
        spentRecordPath(deps.stateDir, tokenHash),
        JSON.stringify({ approvalId: decoded.id, spentAt: new Date(now).toISOString() }),
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        return {
          ok: false,
          code: 'APPROVAL_ALREADY_USED',
          reason: 'This approval token has already been used; run a fresh preview.',
        };
      }
      throw err;
    }
    return { ok: true, approvalId: decoded.id, fingerprint: expectedFingerprint };
  }

  // 3. `outofband` or demo `inline` code
  const normalized = submittedCode.trim().toUpperCase();
  if (!CODE_FORMAT.test(normalized)) {
    return {
      ok: false,
      code: 'APPROVAL_INVALID',
      reason: 'Submitted approval code is not valid.',
    };
  }
  const codeHash = hashCode(normalized);
  const active = activeRecordPath(deps.stateDir, codeHash);
  const spent = spentRecordPath(deps.stateDir, codeHash);

  if (!existsSync(active)) {
    if (existsSync(spent)) {
      return {
        ok: false,
        code: 'APPROVAL_ALREADY_USED',
        reason: 'Approval has already been spent; run a fresh preview.',
      };
    }
    return {
      ok: false,
      code: 'APPROVAL_UNKNOWN',
      reason: 'Approval is unknown or expired; run a fresh preview.',
    };
  }

  const stored = JSON.parse(readFileSync(active, 'utf8')) as StoredApprovalRecord;
  const checked = checkBindingMatch(stored, binding, expectedFingerprint, now);
  if (!checked.ok) return checked;

  // Atomic single-use spend via renameSync + dir fsync: only one caller can ever win.
  try {
    renameSync(active, spent);
    fsyncDirBestEffort(approvalsDir(deps.stateDir));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        ok: false,
        code: 'APPROVAL_ALREADY_USED',
        reason: 'Approval was already spent concurrently; run a fresh preview.',
      };
    }
    throw err;
  }

  return { ok: true, approvalId: stored.approvalId, fingerprint: expectedFingerprint };
}
