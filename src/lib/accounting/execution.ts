import { randomUUID } from 'node:crypto';
import type { PriorityClient } from '../../client/priority-client.js';
import type { Config } from '../../config.js';
import {
  type AccountingApprovalBinding,
  type ApprovalDeliveryDeps,
  issueAccountingApproval,
  verifyAndSpendAccountingApproval,
} from './approvals.js';
import { checkScopeQuarantine, recordAttemptOutcome, recordWriteIntent } from './attempts.js';
import { isAccountingToolEnabled } from './config.js';
import { type LockClaimSpec, LockContentionError, acquireLocks } from './locks.js';
import { type PeriodProof, checkAccountingPeriods } from './period.js';
import type { AccountingOutcome } from './serializer.js';

/**
 * Unified Tier 1 / Tier 2 / Tier 3 accounting execution engine.
 *
 * Enforces the master safety pipeline for every accounting tool:
 *   Gate (mode/read-only/allowlist)
 *   → Preflight Read (uncached) + Period Check (ACCDATES)
 *   → Preview (`dryRun=true`: returns plan + Tier 3 approval binding, sends NOTHING)
 *   → Canonical Cross-Process Locks (recon-ws -> sorted entity claims)
 *   → Quarantine & 180s Cooldown Check (NEVER allows auto-redispatch after cooldown!)
 *   → Fresh Re-Check + Period Re-Check under lock
 *   → Tier 3 Approval Verify & Atomic Single-Use Spend (right before dispatch)
 *   → Durable Write Intent (`in_flight` + fsync)
 *   → Single-Attempt Dispatch (`retryMode:'never'` / supervised SDK worker)
 *   → Authoritative Readback (`done` / `unverified` / `unknown` / `failed` / `cancelled`)
 *   → Durable Outcome & Quarantine Update (never hides a dispatched result!)
 */

export type AccountingTier = 1 | 2 | 3;

export interface AccountingPreflightPlan<TPlan> {
  kind: 'ready' | 'already-done' | 'refused';
  plan?: TPlan;
  /** Exact sorted identities covered by this operation (for Tier 3 approval binding). */
  rowIdentities?: string[];
  /** Canonical decimal amounts (e.g. `{ total: "1234.56" }`) bound into Tier 3 approval. */
  amounts?: Record<string, string>;
  /** ISO YYYY-MM-DD dates requiring open periods in `ACCDATES`. */
  dates?: string[];
  /** Lock claims to acquire before mutating (canonicalized automatically). */
  lockClaims?: LockClaimSpec[];
  /** Scope key for single-attempt ledger & quarantine tracking. */
  scopeKey?: string;
  /** Summary payload merged into preview/done results. */
  previewSummary?: Record<string, unknown>;
  /** Populated when `kind === 'already-done'` or `'refused'`. */
  outcome?: Partial<AccountingOutcome>;
}

export interface AccountingDispatchResult {
  dispatched: boolean;
  /** Set when procedure was cancelled cleanly before committing. */
  cancelled?: boolean;
  /** Raw diagnostic details (never secrets). */
  detail?: string;
  /** Optional transport error code. */
  errorCode?: string;
}

export interface AccountingReadbackResult {
  verified: boolean;
  /** When verified=true, authoritative ERP reference (e.g. final FNCNUM / IVNUM / ERECONNUM). */
  verifiedRef?: string;
  detail: string;
  data?: Record<string, unknown>;
}

export interface AccountingRecipe<TInput, TPlan> {
  tool: string;
  tier: AccountingTier;
  /** Deterministic human-readable subject identifier (e.g. draft number or cashbook+page). */
  subjectOf: (input: TInput) => string;
  /** Uncached preflight read + domain rule checks. Called before preview AND again under lock. */
  preflight: (input: TInput) => Promise<AccountingPreflightPlan<TPlan>>;
  /** Single-attempt mutation (only called for Tier 2/3 when dryRun=false). */
  dispatch?: (input: TInput, plan: TPlan, attemptId: string) => Promise<AccountingDispatchResult>;
  /** Authoritative post-dispatch readback from Priority. */
  verify?: (
    input: TInput,
    plan: TPlan,
    dispatchResult: AccountingDispatchResult,
  ) => Promise<AccountingReadbackResult>;
}

export interface ExecuteAccountingRequest<TInput> {
  input: TInput;
  dryRun?: boolean;
  approvalCode?: string;
}

export interface ExecuteAccountingDeps {
  client: Pick<PriorityClient, 'list'>;
  config: Config;
  companyScope: string;
  stateDir: string;
  now?: () => number;
  notifyOutOfBand?: ApprovalDeliveryDeps['notifyOutOfBand'];
  elicitApproval?: ApprovalDeliveryDeps['elicitApproval'];
  /** Optional override for period checking in isolated unit tests. */
  checkPeriods?: (dates: readonly string[]) => Promise<PeriodProof>;
}

function buildApprovalBinding<TInput, TPlan>(
  recipe: AccountingRecipe<TInput, TPlan>,
  input: TInput,
  plan: AccountingPreflightPlan<TPlan>,
  periodProof: PeriodProof,
  deps: ExecuteAccountingDeps,
): AccountingApprovalBinding {
  // Strip execution-control flags (`dryRun`, `approvalCode`) and volatile `checkedAt` timestamp so
  // the preview fingerprint matches the real execution fingerprint unless actual ERP state or
  // business parameters changed.
  const sanitizedInputs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (k === 'dryRun' || k === 'approvalCode' || v === undefined) continue;
    sanitizedInputs[k] = v;
  }
  const stablePeriodProof = {
    source: periodProof.source,
    allOpen: periodProof.allOpen,
    dates: periodProof.dates,
  };
  return {
    companyScope: deps.companyScope,
    tool: recipe.tool,
    subject: recipe.subjectOf(input),
    inputs: sanitizedInputs,
    rowIdentities: plan.rowIdentities ?? [recipe.subjectOf(input)],
    amounts: plan.amounts ?? {},
    dates: plan.dates ?? [],
    periodProof: stablePeriodProof,
    configRevision: deps.config.accounting?.configRevision ?? 'off',
  };
}

export async function executeAccounting<TInput extends Record<string, unknown>, TPlan>(
  req: ExecuteAccountingRequest<TInput>,
  recipe: AccountingRecipe<TInput, TPlan>,
  deps: ExecuteAccountingDeps,
): Promise<AccountingOutcome> {
  const nowFn = deps.now ?? (() => Date.now());
  const acctCfg = deps.config.accounting;
  const subject = recipe.subjectOf(req.input);

  // 1. Mode / tool enablement gate
  if (!isAccountingToolEnabled(acctCfg, recipe.tool, recipe.tier)) {
    return {
      status: 'blocked',
      step: recipe.tool,
      verified: false,
      nextAction: 'admin-config',
      refusal: {
        code: 'ACCOUNTING_TOOL_DISABLED',
        detail: `Tool ${recipe.tool} (tier ${recipe.tier}) is disabled under current PRIORITY_ACCOUNTING_MODE / allowlist configuration.`,
      },
    };
  }

  // Tier 1 reads bypass mutation pipeline.
  if (recipe.tier === 1) {
    const pre = await recipe.preflight(req.input);
    if (pre.kind === 'refused') {
      return {
        status: 'refused',
        step: recipe.tool,
        verified: false,
        nextAction: 'human-decision',
        ...pre.outcome,
      };
    }
    return {
      status: 'done',
      step: recipe.tool,
      verified: true,
      nextAction: 'none',
      ...pre.previewSummary,
      ...pre.outcome,
    };
  }

  const dryRun = req.dryRun !== false; // Always defaults to true!

  const checkPeriodsFn =
    deps.checkPeriods ??
    ((dates: readonly string[]) => checkAccountingPeriods(deps.client, dates, nowFn()));

  // 2. Preview path (`dryRun=true`) — works even in PRIORITY_READ_ONLY=true, sends NOTHING.
  if (dryRun) {
    const pre = await recipe.preflight(req.input);
    if (pre.kind === 'already-done') {
      return {
        status: 'already-done',
        step: recipe.tool,
        verified: true,
        nextAction: 'none',
        ...pre.previewSummary,
        ...pre.outcome,
      };
    }
    if (pre.kind === 'refused') {
      return {
        status: 'refused',
        step: recipe.tool,
        verified: false,
        nextAction: 'human-decision',
        ...pre.outcome,
      };
    }

    const dates = pre.dates ?? [];
    const periodProof = await checkPeriodsFn(dates);
    if (!periodProof.allOpen) {
      const closed = periodProof.dates.find((d) => d.status === 'closed');
      return {
        status: 'refused',
        step: recipe.tool,
        verified: false,
        nextAction: 'human-decision',
        periodProof,
        refusal: {
          code: closed ? 'PERIOD_CLOSED' : 'PERIOD_UNKNOWN',
          detail: periodProof.dates
            .filter((d) => d.status !== 'open')
            .map((d) => d.detail)
            .join(' '),
        },
      };
    }

    const approvalDeps: ApprovalDeliveryDeps = {
      delivery: acctCfg?.approvalDelivery ?? (deps.config.priorityDemo ? 'inline' : 'outofband'),
      isDemo: deps.config.priorityDemo,
      stateDir: deps.stateDir,
      issuerSecret: acctCfg?.stateKey,
      notifyOutOfBand: deps.notifyOutOfBand,
      elicitApproval: deps.elicitApproval,
      now: nowFn,
    };

    const approval =
      recipe.tier === 3
        ? issueAccountingApproval(
            buildApprovalBinding(recipe, req.input, pre, periodProof, deps),
            approvalDeps,
          )
        : undefined;

    return {
      status: 'preview',
      step: recipe.tool,
      verified: false,
      nextAction: recipe.tier === 3 ? 'needs-approval' : 'preview',
      periodProof,
      ...(approval ? { approval: approval as unknown as Record<string, unknown> } : {}),
      ...pre.previewSummary,
      ...pre.outcome,
    };
  }

  // 3. Real write path (`dryRun=false`): enforce PRIORITY_READ_ONLY fail-safe
  if (deps.config.priorityReadOnly) {
    return {
      status: 'blocked',
      step: recipe.tool,
      verified: false,
      nextAction: 'admin-config',
      refusal: {
        code: 'READ_ONLY_MODE',
        detail: 'Server is in read-only mode (PRIORITY_READ_ONLY=true); nothing was dispatched.',
      },
    };
  }

  if (!recipe.dispatch || !recipe.verify) {
    throw new Error(`Accounting recipe ${recipe.tool} is missing dispatch/verify handlers.`);
  }

  // Initial lightweight preflight to determine lock claims & scopeKey.
  const initialPre = await recipe.preflight(req.input);
  if (initialPre.kind === 'already-done') {
    return {
      status: 'already-done',
      step: recipe.tool,
      verified: true,
      nextAction: 'none',
      ...initialPre.previewSummary,
      ...initialPre.outcome,
    };
  }
  if (initialPre.kind === 'refused') {
    return {
      status: 'refused',
      step: recipe.tool,
      verified: false,
      nextAction: 'human-decision',
      ...initialPre.outcome,
    };
  }

  const scopeKey = initialPre.scopeKey ?? `${deps.companyScope}:${recipe.tool}:${subject}`;
  const claims: LockClaimSpec[] = initialPre.lockClaims ?? [
    { rank: 'entity', key: `event:${scopeKey}` },
  ];

  // 4. Acquire canonical cross-process locks
  let locks: ReturnType<typeof acquireLocks>;
  try {
    locks = acquireLocks(deps.stateDir, claims, { tool: recipe.tool, now: nowFn });
  } catch (err) {
    if (err instanceof LockContentionError) {
      return {
        status: 'blocked',
        step: recipe.tool,
        verified: false,
        nextAction: 'retry-read',
        refusal: {
          code: 'LOCK_CONTENTION',
          detail: err.message,
          key: err.key,
          ...(err.holder ? { holder: err.holder } : {}),
        },
      };
    }
    throw err;
  }

  try {
    // 5. Quarantine & 180s cooldown check under lock (BEFORE spending approval or dispatching!)
    const q = checkScopeQuarantine(deps.stateDir, scopeKey, nowFn());
    if (q.blocked) {
      return {
        status: 'blocked',
        step: recipe.tool,
        attemptId: q.record.attemptId,
        verified: false,
        nextAction: q.canVerifyRead ? 'retry-read' : 'stop',
        refusal: {
          code: q.reason === 'cooldown' ? 'ATTEMPT_COOLDOWN' : 'SCOPE_QUARANTINED',
          detail:
            q.reason === 'cooldown'
              ? `An earlier attempt (${q.record.attemptId}, status ${q.record.status}) is in 180s cooldown until ${q.record.cooldownUntil}. Do not resend; wait and verify in Priority.`
              : `Earlier attempt (${q.record.attemptId}, status ${q.record.status}) remains quarantined after cooldown. Re-read Priority and resolve explicitly before any new write.`,
          cooldownUntil: q.record.cooldownUntil,
          canVerifyRead: q.canVerifyRead,
          canRedispatch: false,
        },
      };
    }

    // 6. Fresh live preflight + fresh ACCDATES check under lock
    const livePre = await recipe.preflight(req.input);
    if (livePre.kind === 'already-done') {
      return {
        status: 'already-done',
        step: recipe.tool,
        verified: true,
        nextAction: 'none',
        ...livePre.previewSummary,
        ...livePre.outcome,
      };
    }
    if (livePre.kind === 'refused' || livePre.plan === undefined) {
      return {
        status: 'refused',
        step: recipe.tool,
        verified: false,
        nextAction: 'human-decision',
        ...livePre.outcome,
      };
    }

    const periodProof = await checkPeriodsFn(livePre.dates ?? []);
    if (!periodProof.allOpen) {
      const closed = periodProof.dates.find((d) => d.status === 'closed');
      return {
        status: 'refused',
        step: recipe.tool,
        verified: false,
        nextAction: 'human-decision',
        periodProof,
        refusal: {
          code: closed ? 'PERIOD_CLOSED' : 'PERIOD_UNKNOWN',
          detail: periodProof.dates
            .filter((d) => d.status !== 'open')
            .map((d) => d.detail)
            .join(' '),
        },
      };
    }

    // 7. Tier 3: Verify & atomically spend approval immediately before write intent & dispatch
    if (recipe.tier === 3) {
      const approvalDeps: ApprovalDeliveryDeps = {
        delivery: acctCfg?.approvalDelivery ?? (deps.config.priorityDemo ? 'inline' : 'outofband'),
        isDemo: deps.config.priorityDemo,
        stateDir: deps.stateDir,
        issuerSecret: acctCfg?.stateKey,
        notifyOutOfBand: deps.notifyOutOfBand,
        elicitApproval: deps.elicitApproval,
        now: nowFn,
      };
      const verified = await verifyAndSpendAccountingApproval(
        buildApprovalBinding(recipe, req.input, livePre, periodProof, deps),
        req.approvalCode,
        approvalDeps,
      );
      if (!verified.ok) {
        return {
          status: 'refused',
          step: recipe.tool,
          verified: false,
          nextAction: 'preview',
          refusal: {
            code: verified.code,
            detail: verified.reason,
          },
        };
      }
    }

    // 8. Persist durable write intent (`in_flight` + fsync) BEFORE dispatching!
    const attemptId = randomUUID();
    try {
      recordWriteIntent(deps.stateDir, {
        attemptId,
        scopeKey,
        tool: recipe.tool,
        subject,
        now: nowFn(),
      });
    } catch (err) {
      return {
        status: 'blocked',
        step: recipe.tool,
        verified: false,
        nextAction: 'admin-config',
        refusal: {
          code: 'LEDGER_UNWRITABLE',
          detail: `Could not persist pre-dispatch write intent (${err instanceof Error ? err.message : String(err)}); nothing was dispatched.`,
        },
      };
    }

    // 9. Single-attempt dispatch
    let dispatchRes: AccountingDispatchResult;
    try {
      dispatchRes = await recipe.dispatch(req.input, livePre.plan, attemptId);
    } catch (err) {
      // Conservative: if dispatch threw unexpectedly after we entered the dispatch step,
      // treat `dispatched` as unknown/true unless explicitly marked false on the error.
      const maybeFlag = (err as { dispatched?: boolean } | null)?.dispatched;
      dispatchRes = {
        dispatched: maybeFlag !== false,
        detail: err instanceof Error ? err.message : String(err),
        errorCode: (err as { code?: string } | null)?.code,
      };
    }

    // Pre-dispatch clean failure -> clear quarantine and report failed (nothing left the host).
    if (!dispatchRes.dispatched) {
      const ledgerWarnings: string[] = [];
      try {
        recordAttemptOutcome(deps.stateDir, {
          attemptId,
          scopeKey,
          tool: recipe.tool,
          subject,
          status: dispatchRes.cancelled ? 'cancelled' : 'failed',
          dispatched: false,
          detail: dispatchRes.detail,
          now: nowFn(),
        });
      } catch (err) {
        ledgerWarnings.push(
          `Post-attempt ledger update failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return {
        status: dispatchRes.cancelled ? 'cancelled' : 'failed',
        step: recipe.tool,
        attemptId,
        verified: false,
        nextAction: dispatchRes.errorCode === 'RATE_LIMITED' ? 'retry-read' : 'human-decision',
        ...(ledgerWarnings.length ? { warnings: ledgerWarnings } : {}),
        refusal: {
          code: dispatchRes.errorCode ?? (dispatchRes.cancelled ? 'CANCELLED' : 'DISPATCH_FAILED'),
          detail: dispatchRes.detail ?? 'Action failed before dispatch; nothing was modified.',
        },
      };
    }

    // 10. Authoritative readback verification
    let readback: AccountingReadbackResult | undefined;
    let readbackError: string | undefined;
    try {
      readback = await recipe.verify(req.input, livePre.plan, dispatchRes);
    } catch (err) {
      readbackError = err instanceof Error ? err.message : String(err);
    }

    const finalStatus: AccountingOutcome['status'] = readback?.verified
      ? 'done'
      : dispatchRes.cancelled
        ? 'cancelled'
        : readback
          ? 'unverified'
          : 'unknown';

    const ledgerWarnings: string[] = [];
    try {
      recordAttemptOutcome(deps.stateDir, {
        attemptId,
        scopeKey,
        tool: recipe.tool,
        subject,
        status: finalStatus,
        dispatched: true,
        detail: readback?.detail ?? readbackError ?? dispatchRes.detail,
        verifiedRef: readback?.verifiedRef,
        now: nowFn(),
      });
    } catch (err) {
      // NEVER let a post-dispatch ledger error hide the real ERP outcome!
      ledgerWarnings.push(
        `Post-dispatch ledger update failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (finalStatus === 'done') {
      return {
        status: 'done',
        step: recipe.tool,
        attemptId,
        verified: true,
        nextAction: 'none',
        ...(ledgerWarnings.length ? { warnings: ledgerWarnings } : {}),
        ...(readback?.verifiedRef ? { verifiedRef: readback.verifiedRef } : {}),
        ...(readback?.data ?? {}),
      };
    }

    return {
      ...(readback?.data ?? {}),
      status: finalStatus,
      step: recipe.tool,
      attemptId,
      verified: false,
      nextAction: finalStatus === 'cancelled' ? 'human-decision' : 'retry-read',
      ...(ledgerWarnings.length ? { warnings: ledgerWarnings } : {}),
      refusal: {
        code:
          finalStatus === 'unverified'
            ? 'READBACK_UNVERIFIED'
            : finalStatus === 'cancelled'
              ? 'PROCEDURE_CANCELLED'
              : 'OUTCOME_UNKNOWN',
        detail:
          readback?.detail ??
          readbackError ??
          dispatchRes.detail ??
          'Dispatched mutation could not be verified; scope is quarantined (180s minimum cooldown).',
      },
    };
  } finally {
    locks.release();
  }
}
