import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { ensurePrivateDir } from './locks.js';

/**
 * Durable single-attempt ledger & quarantine store for accounting mutations.
 *
 * Guarantees:
 *  - Every mutating attempt writes and `fsync`s an `in_flight` record BEFORE dispatch.
 *  - Any `in_flight`, `unverified`, or `unknown` scope enters durable quarantine with a minimum
 *    180-second cooldown (`QUARANTINE_COOLDOWN_MS`).
 *  - Cooldown expiry (`now >= cooldownUntil`) permits read-only verification recovery ONLY —
 *    it NEVER automatically permits a second write dispatch!
 *  - Quarantine clears ONLY via explicit `resolveQuarantine(...)` once Priority readback or
 *    operator recovery establishes the exact ERP outcome.
 */

export const QUARANTINE_COOLDOWN_MS = 180_000;

export type AttemptStatus =
  | 'in_flight'
  | 'done'
  | 'already-done'
  | 'failed'
  | 'cancelled'
  | 'unverified'
  | 'unknown';

export interface AttemptLedgerEntry {
  attemptId: string;
  scopeKey: string;
  tool: string;
  subject: string;
  status: AttemptStatus;
  dispatched: boolean;
  timestamp: string;
  timestampMs: number;
  cooldownUntil?: string;
  cooldownUntilMs?: number;
  detail?: string;
  verifiedRef?: string;
}

export interface QuarantineRecord {
  scopeKey: string;
  attemptId: string;
  tool: string;
  subject: string;
  status: 'in_flight' | 'unverified' | 'unknown';
  createdAt: string;
  cooldownUntil: string;
  cooldownUntilMs: number;
  detail?: string;
}

export type QuarantineCheckResult =
  | { blocked: false }
  | {
      blocked: true;
      reason: 'cooldown' | 'quarantined-needs-recovery';
      canVerifyRead: boolean;
      canRedispatch: false;
      record: QuarantineRecord;
    };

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

function ledgerPath(stateDir: string): string {
  return join(stateDir, 'accounting-attempts.jsonl');
}

function quarantinePath(stateDir: string, scopeKey: string): string {
  const hash = createHash('sha256').update(scopeKey).digest('hex');
  return join(stateDir, 'quarantine', `${hash}.json`);
}

function atomicWrite(path: string, data: string): void {
  const dir = dirname(path);
  ensurePrivateDir(dir);
  const tmp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  fsyncDirBestEffort(dir);
}

/** Append one durable JSONL record and fsync immediately. */
export function appendAttemptLedger(stateDir: string, entry: AttemptLedgerEntry): void {
  ensurePrivateDir(stateDir);
  const path = ledgerPath(stateDir);
  const fd = openSync(path, 'a', 0o600);
  try {
    writeSync(fd, `${JSON.stringify(entry)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Persist write intent (`in_flight`) AND place durable quarantine BEFORE dispatching to Priority.
 * If this fails, the caller MUST NOT dispatch.
 */
export function recordWriteIntent(
  stateDir: string,
  params: {
    attemptId?: string;
    scopeKey: string;
    tool: string;
    subject: string;
    now?: number;
  },
): AttemptLedgerEntry {
  const now = params.now ?? Date.now();
  const attemptId = params.attemptId ?? randomUUID();
  const cooldownUntilMs = now + QUARANTINE_COOLDOWN_MS;
  const entry: AttemptLedgerEntry = {
    attemptId,
    scopeKey: params.scopeKey,
    tool: params.tool,
    subject: params.subject,
    status: 'in_flight',
    dispatched: false,
    timestamp: new Date(now).toISOString(),
    timestampMs: now,
    cooldownUntil: new Date(cooldownUntilMs).toISOString(),
    cooldownUntilMs,
  };
  appendAttemptLedger(stateDir, entry);
  const q: QuarantineRecord = {
    scopeKey: params.scopeKey,
    attemptId,
    tool: params.tool,
    subject: params.subject,
    status: 'in_flight',
    createdAt: entry.timestamp,
    cooldownUntil: entry.cooldownUntil as string,
    cooldownUntilMs,
    detail: 'Write intent recorded; outcome not yet established.',
  };
  atomicWrite(quarantinePath(stateDir, params.scopeKey), JSON.stringify(q));
  return entry;
}

/**
 * Record the final outcome of an attempt.
 *  - `done` / `already-done` / pre-dispatch `failed` (when `dispatched === false`): clears quarantine.
 *  - `unverified` / `unknown` (or any failure when `dispatched === true`): updates durable quarantine
 *    with a fresh 180s cooldown and keeps writes blocked until explicitly resolved.
 */
export function recordAttemptOutcome(
  stateDir: string,
  params: {
    attemptId: string;
    scopeKey: string;
    tool: string;
    subject: string;
    status: Exclude<AttemptStatus, 'in_flight'>;
    dispatched: boolean;
    detail?: string;
    verifiedRef?: string;
    now?: number;
  },
): AttemptLedgerEntry {
  const now = params.now ?? Date.now();
  const uncertain =
    params.status === 'unverified' ||
    params.status === 'unknown' ||
    (params.dispatched && params.status !== 'done' && params.status !== 'already-done');

  const cooldownUntilMs = uncertain ? now + QUARANTINE_COOLDOWN_MS : undefined;
  const entry: AttemptLedgerEntry = {
    attemptId: params.attemptId,
    scopeKey: params.scopeKey,
    tool: params.tool,
    subject: params.subject,
    status: params.status,
    dispatched: params.dispatched,
    timestamp: new Date(now).toISOString(),
    timestampMs: now,
    ...(cooldownUntilMs !== undefined
      ? { cooldownUntil: new Date(cooldownUntilMs).toISOString(), cooldownUntilMs }
      : {}),
    ...(params.detail ? { detail: params.detail } : {}),
    ...(params.verifiedRef ? { verifiedRef: params.verifiedRef } : {}),
  };

  appendAttemptLedger(stateDir, entry);

  const qPath = quarantinePath(stateDir, params.scopeKey);
  if (uncertain) {
    const qStatus = params.status === 'unverified' ? 'unverified' : 'unknown';
    const q: QuarantineRecord = {
      scopeKey: params.scopeKey,
      attemptId: params.attemptId,
      tool: params.tool,
      subject: params.subject,
      status: qStatus,
      createdAt: entry.timestamp,
      cooldownUntil: entry.cooldownUntil as string,
      cooldownUntilMs: cooldownUntilMs as number,
      ...(params.detail ? { detail: params.detail } : {}),
    };
    atomicWrite(qPath, JSON.stringify(q));
  } else if (existsSync(qPath)) {
    try {
      const existing = JSON.parse(readFileSync(qPath, 'utf8')) as QuarantineRecord;
      if (existing.attemptId === params.attemptId) {
        unlinkSync(qPath);
        fsyncDirBestEffort(dirname(qPath));
      }
    } catch {
      // ignore
    }
  }

  return entry;
}

/**
 * Inspect whether `scopeKey` is quarantined.
 * Note: even after the 180s cooldown expires (`now >= cooldownUntilMs`), `blocked` remains `true`
 * and `canRedispatch` remains `false`; only `canVerifyRead` flips to `true`.
 */
export function checkScopeQuarantine(
  stateDir: string,
  scopeKey: string,
  now = Date.now(),
): QuarantineCheckResult {
  const path = quarantinePath(stateDir, scopeKey);
  if (!existsSync(path)) return { blocked: false };
  const record = JSON.parse(readFileSync(path, 'utf8')) as QuarantineRecord;
  if (now < record.cooldownUntilMs) {
    return {
      blocked: true,
      reason: 'cooldown',
      canVerifyRead: false,
      canRedispatch: false,
      record,
    };
  }
  return {
    blocked: true,
    reason: 'quarantined-needs-recovery',
    canVerifyRead: true,
    canRedispatch: false,
    record,
  };
}

/** Explicitly resolve a quarantine after verified Priority readback or operator recovery. */
export function resolveQuarantine(
  stateDir: string,
  params: {
    scopeKey: string;
    resolution: 'confirmed-committed' | 'confirmed-absent' | 'operator-cleared';
    detail: string;
    verifiedRef?: string;
    now?: number;
  },
): boolean {
  const path = quarantinePath(stateDir, params.scopeKey);
  if (!existsSync(path)) return false;
  const existing = JSON.parse(readFileSync(path, 'utf8')) as QuarantineRecord;
  const now = params.now ?? Date.now();
  appendAttemptLedger(stateDir, {
    attemptId: existing.attemptId,
    scopeKey: existing.scopeKey,
    tool: existing.tool,
    subject: existing.subject,
    status: params.resolution === 'confirmed-committed' ? 'done' : 'failed',
    dispatched: true,
    timestamp: new Date(now).toISOString(),
    timestampMs: now,
    detail: `quarantine resolved (${params.resolution}): ${params.detail}`,
    ...(params.verifiedRef ? { verifiedRef: params.verifiedRef } : {}),
  });
  unlinkSync(path);
  fsyncDirBestEffort(dirname(path));
  return true;
}

/** List all active quarantine records (exposed by `acct_readiness(section:'attempts')`). */
export function listActiveQuarantines(stateDir: string): QuarantineRecord[] {
  const dir = join(stateDir, 'quarantine');
  if (!existsSync(dir)) return [];
  const results: QuarantineRecord[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      results.push(JSON.parse(readFileSync(join(dir, name), 'utf8')) as QuarantineRecord);
    } catch {
      // skip corrupt temp entries
    }
  }
  return results.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Read recent entries from the append-only attempt ledger. */
export function readRecentAttempts(stateDir: string, limit = 50): AttemptLedgerEntry[] {
  const path = ledgerPath(stateDir);
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean);
  const tail = lines.slice(-limit);
  const parsed: AttemptLedgerEntry[] = [];
  for (const line of tail) {
    try {
      parsed.push(JSON.parse(line) as AttemptLedgerEntry);
    } catch {
      // ignore incomplete trailing line
    }
  }
  return parsed;
}
