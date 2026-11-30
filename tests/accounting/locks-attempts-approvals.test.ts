import { fork } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACCOUNTING_APPROVAL_TTL_MS,
  type AccountingApprovalBinding,
  accountingApprovalFingerprint,
  issueAccountingApproval,
  signIssuerApprovalToken,
  verifyAndSpendAccountingApproval,
} from '../../src/lib/accounting/approvals.js';
import {
  QUARANTINE_COOLDOWN_MS,
  checkScopeQuarantine,
  listActiveQuarantines,
  readRecentAttempts,
  recordAttemptOutcome,
  recordWriteIntent,
  resolveQuarantine,
} from '../../src/lib/accounting/attempts.js';
import {
  ADVISORY_RESERVATION_TTL_MS,
  LockContentionError,
  acquireLocks,
  canonicalizeLockClaims,
  entityLockClaim,
  readWorkspaceReservation,
  reconWorkspaceLockClaim,
  releaseWorkspaceReservation,
  reserveWorkspace,
} from '../../src/lib/accounting/locks.js';
import { SYNTHETIC_WORLD } from './world.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTENDER_SCRIPT = resolve(HERE, 'fixtures/lock-contender.mjs');

const tempDirs: string[] = [];
function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acct-state-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Cross-process locks, canonical ordering, and advisory reservations', () => {
  it('enforces global canonical acquisition order (recon-ws first, then lexicographical entity claims)', () => {
    const ordered = canonicalizeLockClaims([
      entityLockClaim('event', SYNTHETIC_WORLD.company, 'z-key'),
      entityLockClaim('event', SYNTHETIC_WORLD.company, 'a-key'),
      reconWorkspaceLockClaim('local', SYNTHETIC_WORLD.company, 'recon-bot'),
    ]);
    expect(ordered.map((c) => c.rank)).toEqual(['recon-ws', 'entity', 'entity']);
    expect(ordered.map((c) => c.key)).toEqual([
      `recon-ws:local:${SYNTHETIC_WORLD.company}:recon-bot`,
      `event:${SYNTHETIC_WORLD.company}:a-key`,
      `event:${SYNTHETIC_WORLD.company}:z-key`,
    ]);
  });

  it('rolls back partial locks on contention and NEVER steals a lock based on file age', () => {
    const stateDir = makeStateDir();
    const claimA = entityLockClaim('event', SYNTHETIC_WORLD.company, 'a-item');
    const claimB = entityLockClaim('event', SYNTHETIC_WORLD.company, 'b-item');

    const heldB = acquireLocks(stateDir, [claimB], { tool: 'holder-b' });
    // Even if heldB's lock file looks 48 hours old, acquireLocks MUST NOT take it over!
    const oldTime = new Date(Date.now() - 48 * 3600_000);
    const lockDir = join(stateDir, 'locks');
    for (const claim of heldB.claims) {
      expect(claim.key).toBe(claimB.key);
    }
    // Contending for [A, B] must fail on B AND roll back A cleanly so A can be acquired afterwards.
    expect(() => acquireLocks(stateDir, [claimA, claimB], { tool: 'contender' })).toThrow(
      LockContentionError,
    );

    const acquiredA = acquireLocks(stateDir, [claimA], { tool: 'after-rollback' });
    acquiredA.release();

    // Touch directory mtime far in the past and ensure B STILL blocks (no age-based takeover)
    utimesSync(lockDir, oldTime, oldTime);
    expect(() => acquireLocks(stateDir, [claimB], { tool: 'no-takeover' })).toThrow(
      LockContentionError,
    );
    heldB.release();

    // After release, B is cleanly acquirable
    const reacquiredB = acquireLocks(stateDir, [claimB], { tool: 'clean-reacquire' });
    reacquiredB.release();
  });

  it('prevents double acquisition across TWO separate OS processes simultaneously', async () => {
    const stateDir = makeStateDir();
    const key = `event:${SYNTHETIC_WORLD.company}:shared-transfer`;

    const spawnContender = () =>
      new Promise<{ acquired: boolean; code?: string; pid: number }>((resolveP, rejectP) => {
        const child = fork(CONTENDER_SCRIPT, [], {
          execArgv: ['--experimental-strip-types'],
          env: {
            ...process.env,
            TEST_LOCK_STATE_DIR: stateDir,
            TEST_LOCK_KEY: key,
            TEST_LOCK_HOLD_MS: '250',
          },
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        });
        let result: { acquired: boolean; code?: string; pid: number } | undefined;
        child.on('message', (m) => {
          result = m as { acquired: boolean; code?: string; pid: number };
        });
        child.once('exit', () => {
          if (result) resolveP(result);
          else rejectP(new Error('Contender exited without IPC result'));
        });
        child.once('error', rejectP);
      });

    const [r1, r2] = await Promise.all([spawnContender(), spawnContender()]);
    const winners = [r1, r2].filter((r) => r.acquired);
    const losers = [r1, r2].filter((r) => !r.acquired);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0].code).toBe('LOCK_CONTENTION');
  });

  it('manages 15-minute advisory workspace reservations with explicit replaceWorkspace override', () => {
    const stateDir = makeStateDir();
    const wsKey = `recon-ws:local:${SYNTHETIC_WORLD.company}:recon-bot`;
    const t0 = Date.parse('2026-11-30T10:00:00Z');

    const first = reserveWorkspace(stateDir, {
      workspaceKey: wsKey,
      holderId: 'agent-1',
      cashOrAccount: SYNTHETIC_WORLD.cashbooks.bankA,
      now: t0,
    });
    expect(first.ok).toBe(true);

    // Another holder blocked while unexpired
    const blocked = reserveWorkspace(stateDir, {
      workspaceKey: wsKey,
      holderId: 'agent-2',
      cashOrAccount: SYNTHETIC_WORLD.cashbooks.bankB,
      now: t0 + 60_000,
    });
    expect(blocked.ok).toBe(false);

    // Explicit replaceWorkspace overrides advisory reservation
    const replaced = reserveWorkspace(stateDir, {
      workspaceKey: wsKey,
      holderId: 'agent-2',
      cashOrAccount: SYNTHETIC_WORLD.cashbooks.bankB,
      replaceWorkspace: true,
      now: t0 + 60_000,
    });
    expect(replaced.ok).toBe(true);
    expect(readWorkspaceReservation(stateDir, wsKey, t0 + 61_000)?.holderId).toBe('agent-2');

    // Expires cleanly after 15 minutes
    expect(
      readWorkspaceReservation(stateDir, wsKey, t0 + 60_000 + ADVISORY_RESERVATION_TTL_MS + 1),
    ).toBeNull();
    releaseWorkspaceReservation(stateDir, wsKey, 'agent-2');
  });
});

describe('Single-attempt ledger & durable 180s quarantine (never auto-redispatches after cooldown)', () => {
  it('stays blocked at 179s (cooldown) AND at 181s (quarantined-needs-recovery) until explicitly resolved', () => {
    const stateDir = makeStateDir();
    const scopeKey = `${SYNTHETIC_WORLD.company}:acct_je_post:${SYNTHETIC_WORLD.drafts.je1}`;
    const t0 = Date.parse('2026-11-30T10:00:00Z');

    const intent = recordWriteIntent(stateDir, {
      scopeKey,
      tool: 'acct_je_post',
      subject: SYNTHETIC_WORLD.drafts.je1,
      now: t0,
    });
    recordAttemptOutcome(stateDir, {
      attemptId: intent.attemptId,
      scopeKey,
      tool: 'acct_je_post',
      subject: SYNTHETIC_WORLD.drafts.je1,
      status: 'unknown',
      dispatched: true,
      detail: 'Worker timed out after dispatch',
      now: t0 + 1_000,
    });

    // At 179s: still inside 180s cooldown
    const at179 = checkScopeQuarantine(
      stateDir,
      scopeKey,
      t0 + 1_000 + QUARANTINE_COOLDOWN_MS - 1_000,
    );
    expect(at179.blocked).toBe(true);
    if (at179.blocked) {
      expect(at179.reason).toBe('cooldown');
      expect(at179.canVerifyRead).toBe(false);
      expect(at179.canRedispatch).toBe(false);
    }

    // At 181s: cooldown elapsed -> read recovery allowed, WRITE STILL BLOCKED!
    const at181 = checkScopeQuarantine(
      stateDir,
      scopeKey,
      t0 + 1_000 + QUARANTINE_COOLDOWN_MS + 1_000,
    );
    expect(at181.blocked).toBe(true);
    if (at181.blocked) {
      expect(at181.reason).toBe('quarantined-needs-recovery');
      expect(at181.canVerifyRead).toBe(true);
      expect(at181.canRedispatch).toBe(false);
    }

    expect(listActiveQuarantines(stateDir)).toHaveLength(1);
    expect(readRecentAttempts(stateDir, 10)).toHaveLength(2);

    // Explicit resolution after verified readback clears quarantine
    const cleared = resolveQuarantine(stateDir, {
      scopeKey,
      resolution: 'confirmed-committed',
      detail: 'OData verified final journal 2600001',
      verifiedRef: '2600001',
      now: t0 + 200_000,
    });
    expect(cleared).toBe(true);
    expect(checkScopeQuarantine(stateDir, scopeKey, t0 + 200_001).blocked).toBe(false);
  });
});

describe('Accounting Approvals v2 (SHA-256 binding, atomic single-use, delivery modes, never echoes code)', () => {
  const baseBinding: AccountingApprovalBinding = {
    companyScope: SYNTHETIC_WORLD.company,
    tool: 'acct_je_post',
    subject: SYNTHETIC_WORLD.drafts.je1,
    inputs: { items: [SYNTHETIC_WORLD.drafts.je1] },
    rowIdentities: [SYNTHETIC_WORLD.drafts.je1],
    amounts: { totalDebit: '1234.56', totalCredit: '1234.56' },
    dates: ['2026-04-15'],
    periodProof: { allOpen: true, dates: [{ date: '2026-04-15', status: 'open' }] },
    configRevision: 'a'.repeat(64),
  };

  it('computes full 64-hex SHA-256 fingerprint independent of key/row ordering', () => {
    const fp1 = accountingApprovalFingerprint({
      ...baseBinding,
      rowIdentities: ['T10002', 'T10001'],
      amounts: { b: '2.00', a: '1.00' },
    });
    const fp2 = accountingApprovalFingerprint({
      ...baseBinding,
      rowIdentities: ['T10001', 'T10002'],
      amounts: { a: '1.00', b: '2.00' },
    });
    expect(fp1).toMatch(/^[0-9a-f]{64}$/);
    expect(fp1).toBe(fp2);
  });

  it('outofband delivery withholds code from preview, writes 0600 channel, enforces single-use, and NEVER echoes code in errors', async () => {
    const stateDir = makeStateDir();
    let clock = Date.parse('2026-11-30T10:00:00Z');
    let capturedCode = '';

    const deps = {
      delivery: 'outofband' as const,
      isDemo: false,
      stateDir,
      now: () => clock,
      notifyOutOfBand: (n: { code: string; filePath: string }) => {
        capturedCode = n.code;
      },
    };

    const preview = issueAccountingApproval(baseBinding, deps);
    // Code MUST NOT appear in the preview returned to the LLM tool output!
    expect(preview.approvalCode).toBeUndefined();
    expect(JSON.stringify(preview)).not.toContain(capturedCode);
    expect(capturedCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(readFileSync(preview.outOfBandChannel as string, 'utf8')).toContain(capturedCode);

    // Wrong code refused without echoing submitted code
    const wrongCode = 'AAAA-BBBB-CCCC';
    const badRes = await verifyAndSpendAccountingApproval(baseBinding, wrongCode, deps);
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.reason).not.toContain(wrongCode);
      expect(badRes.reason).not.toContain(capturedCode);
    }

    // Changed ERP state (amount drifted by 1 cent) refuses WITHOUT spending code
    const drifted = await verifyAndSpendAccountingApproval(
      { ...baseBinding, amounts: { totalDebit: '1234.57', totalCredit: '1234.57' } },
      capturedCode,
      deps,
    );
    expect(drifted.ok).toBe(false);
    if (!drifted.ok) {
      expect(drifted.code).toBe('APPROVAL_STATE_CHANGED');
      expect(drifted.reason).not.toContain(capturedCode);
    }

    // Matching state spends atomically ONCE
    const spent = await verifyAndSpendAccountingApproval(baseBinding, capturedCode, deps);
    expect(spent.ok).toBe(true);

    // Replay MUST fail as already used
    const replay = await verifyAndSpendAccountingApproval(baseBinding, capturedCode, deps);
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(replay.code).toBe('APPROVAL_ALREADY_USED');
      expect(replay.reason).not.toContain(capturedCode);
    }

    // Expired approval fails after 10 minutes
    const preview2 = issueAccountingApproval(baseBinding, deps);
    expect(preview2.approvalId).toBeTruthy();
    clock += ACCOUNTING_APPROVAL_TTL_MS + 1;
    const expired = await verifyAndSpendAccountingApproval(baseBinding, capturedCode, deps);
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.code).toBe('APPROVAL_EXPIRED');
  });

  it('supports issuer HMAC tokens (single-use), elicit mode (fail-closed when unsupported), and demo-only inline', async () => {
    const stateDir = makeStateDir();
    const secret = 'unit-test-issuer-key-32-bytes-minimum';
    const now = Date.parse('2026-11-30T10:00:00Z');

    // Issuer mode
    const token = signIssuerApprovalToken(
      { binding: baseBinding, expiresAtMs: now + 60_000 },
      secret,
    );
    const issuerDeps = {
      delivery: 'issuer' as const,
      isDemo: false,
      stateDir,
      issuerSecret: secret,
      now: () => now,
    };
    expect((await verifyAndSpendAccountingApproval(baseBinding, token, issuerDeps)).ok).toBe(true);
    // Single-use replay blocked
    const replay = await verifyAndSpendAccountingApproval(baseBinding, token, issuerDeps);
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.code).toBe('APPROVAL_ALREADY_USED');

    // Elicit mode fails closed if client lacks elicitation callback
    const elicitNoClient = await verifyAndSpendAccountingApproval(baseBinding, undefined, {
      delivery: 'elicit',
      isDemo: false,
      stateDir,
      now: () => now,
    });
    expect(elicitNoClient.ok).toBe(false);
    if (!elicitNoClient.ok) expect(elicitNoClient.code).toBe('ELICIT_UNSUPPORTED');

    const elicitApproved = await verifyAndSpendAccountingApproval(baseBinding, undefined, {
      delivery: 'elicit',
      isDemo: false,
      stateDir,
      now: () => now,
      elicitApproval: async () => ({ approved: true }),
    });
    expect(elicitApproved.ok).toBe(true);

    // Inline forbidden outside demo, allowed in demo
    expect(() =>
      issueAccountingApproval(baseBinding, {
        delivery: 'inline',
        isDemo: false,
        stateDir,
        now: () => now,
      }),
    ).toThrow(/INLINE_APPROVAL_FORBIDDEN/);
    const demoPreview = issueAccountingApproval(baseBinding, {
      delivery: 'inline',
      isDemo: true,
      stateDir,
      now: () => now,
    });
    expect(demoPreview.approvalCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  });
});
