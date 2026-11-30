import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Atomic cross-process coordination primitives for single-host accounting deployments.
 *
 * Guarantees:
 *  - Exclusive lock creation via `open('wx', 0o600)` + file `fsync` + parent-dir `fsync`.
 *  - Global canonical acquisition order prevents deadlocks across processes:
 *      Rank 0: `recon-ws:<writerId>:<company>:<effectiveUser>` (reconciliation workspace mutex)
 *      Rank 1: `cashbook-chain:...` / `draft-id:...` / `event:...` (sorted lexicographically)
 *  - ZERO wall-clock age or PID takeover on active mutation locks (an in-flight ERP action must
 *    never be duplicated by a second process guessing that the first died).
 *  - Separate advisory workspace reservations (15-min TTL) prevent agent livelock without ever
 *    authorizing dispatch.
 */

export type LockRank = 'recon-ws' | 'entity';

export interface LockClaimSpec {
  rank: LockRank;
  key: string;
}

export interface LockRecord {
  key: string;
  rank: LockRank;
  ownerToken: string;
  incarnation: string;
  pid: number;
  tool: string;
  acquiredAt: string;
}

export interface AcquiredLocks {
  ownerToken: string;
  claims: LockClaimSpec[];
  release: () => void;
}

export class LockContentionError extends Error {
  readonly code = 'LOCK_CONTENTION';
  readonly key: string;
  readonly holder?: Pick<LockRecord, 'tool' | 'acquiredAt' | 'pid'>;

  constructor(key: string, holder?: LockRecord) {
    super(
      holder
        ? `Lock "${key}" is held by ${holder.tool} (pid ${holder.pid}, since ${holder.acquiredAt}).`
        : `Lock "${key}" is already held by another process.`,
    );
    this.name = 'LockContentionError';
    this.key = key;
    if (holder) {
      this.holder = { tool: holder.tool, acquiredAt: holder.acquiredAt, pid: holder.pid };
    }
  }
}

export const PROCESS_INCARNATION = randomUUID();
export const ADVISORY_RESERVATION_TTL_MS = 15 * 60_000;

function fsyncDirBestEffort(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch {
    // Some filesystems do not allow fsync on directory descriptors.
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

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function lockFilePath(stateDir: string, key: string): string {
  const hash = createHash('sha256').update(key).digest('hex');
  return join(stateDir, 'locks', `${hash}.lock.json`);
}

/** Build the canonical reconciliation workspace mutex claim (shared by bank & account recon). */
export function reconWorkspaceLockClaim(
  writerId: string,
  company: string,
  effectiveUser: string,
): LockClaimSpec {
  return {
    rank: 'recon-ws',
    key: `recon-ws:${writerId}:${company}:${effectiveUser}`,
  };
}

/** Build a financial event / object claim (user-independent so two PATs cannot double-post). */
export function entityLockClaim(
  kind: 'event' | 'cashbook-chain' | 'draft-id',
  company: string,
  identifier: string,
): LockClaimSpec {
  return {
    rank: 'entity',
    key: `${kind}:${company}:${identifier}`,
  };
}

/** Deduplicate and sort claims in strict global deadlock-free acquisition order. */
export function canonicalizeLockClaims(claims: readonly LockClaimSpec[]): LockClaimSpec[] {
  const byKey = new Map<string, LockClaimSpec>();
  for (const claim of claims) {
    const existing = byKey.get(claim.key);
    if (!existing || (claim.rank === 'recon-ws' && existing.rank !== 'recon-ws')) {
      byKey.set(claim.key, claim);
    }
  }
  return [...byKey.values()].sort((a, b) => {
    const rankOrder = (r: LockRank) => (r === 'recon-ws' ? 0 : 1);
    const diff = rankOrder(a.rank) - rankOrder(b.rank);
    return diff !== 0 ? diff : a.key.localeCompare(b.key);
  });
}

function readExistingLock(path: string): LockRecord | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as LockRecord;
  } catch {
    return undefined;
  }
}

/**
 * Atomically acquire all `claims` in canonical order.
 * If any claim is already held, immediately rolls back all previously acquired claims and throws
 * `LockContentionError`. Never steals or breaks an existing lock by age or PID.
 */
export function acquireLocks(
  stateDir: string,
  claims: readonly LockClaimSpec[],
  options: { tool: string; now?: () => number },
): AcquiredLocks {
  const ordered = canonicalizeLockClaims(claims);
  const locksDir = join(stateDir, 'locks');
  ensurePrivateDir(stateDir);
  ensurePrivateDir(locksDir);

  const ownerToken = randomUUID();
  const acquiredPaths: string[] = [];
  const nowIso = new Date(options.now ? options.now() : Date.now()).toISOString();

  const rollback = () => {
    for (const p of [...acquiredPaths].reverse()) {
      try {
        const current = readExistingLock(p);
        if (current?.ownerToken === ownerToken) {
          unlinkSync(p);
        }
      } catch {
        // best-effort cleanup
      }
    }
    fsyncDirBestEffort(locksDir);
  };

  for (const claim of ordered) {
    const path = lockFilePath(stateDir, claim.key);
    const record: LockRecord = {
      key: claim.key,
      rank: claim.rank,
      ownerToken,
      incarnation: PROCESS_INCARNATION,
      pid: process.pid,
      tool: options.tool,
      acquiredAt: nowIso,
    };
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o600);
    } catch (err) {
      const holder = readExistingLock(path);
      rollback();
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        throw new LockContentionError(claim.key, holder);
      }
      throw err;
    }
    try {
      writeSync(fd, JSON.stringify(record));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    acquiredPaths.push(path);
  }
  fsyncDirBestEffort(locksDir);

  let released = false;
  return {
    ownerToken,
    claims: ordered,
    release: () => {
      if (released) return;
      released = true;
      rollback();
    },
  };
}

// ------------------------------------------------------------ Advisory Workspace Reservations ---

export interface WorkspaceReservation {
  workspaceKey: string;
  holderId: string;
  cashOrAccount: string;
  reservedAt: string;
  expiresAt: string;
  expiresAtMs: number;
}

function reservationPath(stateDir: string, workspaceKey: string): string {
  const hash = createHash('sha256').update(workspaceKey).digest('hex');
  return join(stateDir, 'reservations', `${hash}.json`);
}

function atomicWriteJson(path: string, payload: unknown): void {
  const dir = dirname(path);
  ensurePrivateDir(dir);
  const tmp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, JSON.stringify(payload));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  fsyncDirBestEffort(dir);
}

/** Read an active (non-expired) advisory workspace reservation, if any. */
export function readWorkspaceReservation(
  stateDir: string,
  workspaceKey: string,
  now = Date.now(),
): WorkspaceReservation | null {
  const path = reservationPath(stateDir, workspaceKey);
  if (!existsSync(path)) return null;
  try {
    const rec = JSON.parse(readFileSync(path, 'utf8')) as WorkspaceReservation;
    if (rec.expiresAtMs <= now) return null;
    return rec;
  } catch {
    return null;
  }
}

/**
 * Create or replace a 15-minute advisory workspace reservation.
 * Refuses with `{ ok: false, existing }` if another holder owns an unexpired reservation unless
 * `replaceWorkspace: true` is passed. Advisory only — never authorizes ERP dispatch.
 */
export function reserveWorkspace(
  stateDir: string,
  params: {
    workspaceKey: string;
    holderId: string;
    cashOrAccount: string;
    replaceWorkspace?: boolean;
    ttlMs?: number;
    now?: number;
  },
): { ok: true; reservation: WorkspaceReservation } | { ok: false; existing: WorkspaceReservation } {
  const now = params.now ?? Date.now();
  const existing = readWorkspaceReservation(stateDir, params.workspaceKey, now);
  if (existing && existing.holderId !== params.holderId && !params.replaceWorkspace) {
    return { ok: false, existing };
  }
  const expiresAtMs = now + (params.ttlMs ?? ADVISORY_RESERVATION_TTL_MS);
  const reservation: WorkspaceReservation = {
    workspaceKey: params.workspaceKey,
    holderId: params.holderId,
    cashOrAccount: params.cashOrAccount,
    reservedAt: new Date(now).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    expiresAtMs,
  };
  atomicWriteJson(reservationPath(stateDir, params.workspaceKey), reservation);
  return { ok: true, reservation };
}

export function releaseWorkspaceReservation(
  stateDir: string,
  workspaceKey: string,
  holderId?: string,
): void {
  const path = reservationPath(stateDir, workspaceKey);
  if (!existsSync(path)) return;
  try {
    if (holderId) {
      const existing = JSON.parse(readFileSync(path, 'utf8')) as WorkspaceReservation;
      if (existing.holderId !== holderId) return;
    }
    unlinkSync(path);
    fsyncDirBestEffort(dirname(path));
  } catch {
    // ignore
  }
}
