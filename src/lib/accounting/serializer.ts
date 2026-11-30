import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

/**
 * Core-Protected 24KB Accounting Serializer.
 *
 * Unlike `boundedPayload` in `src/lib/tool-result.ts` (which can delete large top-level fields
 * including totals), this serializer:
 *  1. Locks core financial/control fields (`status`, `step`, `attemptId`, `disposition`,
 *     `verified`, `totals`, `counts`, `completeness`, `nextAction`, `refusal`, `approval`, `warnings`)
 *     so they are NEVER dropped or altered.
 *  2. Trims/pages ONLY optional detail arrays (`rows`, `items`, `lines`, `exceptions`, `candidates`,
 *     `entries`, `documents`, `groups`) to fit within `maxChars` (default 24,000).
 *  3. Keeps `completeness.complete` (Priority ERP data coverage) strictly separate from
 *     `completeness.displayTruncated` (MCP display trimming).
 *  4. Refuses to truncate Tier 3 approval payloads (returns `refused / APPROVAL_PAYLOAD_TOO_LARGE`
 *     so an owner is NEVER asked to approve a partially hidden batch).
 *  5. Sets `isError: false` ONLY for `preview`, `done`, and `already-done`; `true` for all others.
 */

export const MAX_ACCOUNTING_RESULT_CHARS = 24_000;

export type AccountingStatus =
  | 'preview'
  | 'already-done'
  | 'done'
  | 'refused'
  | 'blocked'
  | 'failed'
  | 'incomplete'
  | 'unverified'
  | 'unknown'
  | 'cancelled';

export type NextActionKind =
  | 'none'
  | 'preview'
  | 'needs-approval'
  | 'retry-read'
  | 'human-decision'
  | 'admin-config'
  | 'wait-for-counterpart'
  | 'stop';

export interface AccountingCompleteness {
  /** Authoritative Priority source coverage (NEVER flipped by display truncation). */
  complete: boolean;
  /** True only when detail arrays were trimmed/paged to stay within 24KB. */
  displayTruncated?: boolean;
  nextCursor?: string | null;
  omittedCounts?: Record<string, number>;
  source?: string;
  observedAt?: string;
}

export interface AccountingRefusal {
  code: string;
  detail: string;
  [key: string]: unknown;
}

export interface AccountingOutcome {
  status: AccountingStatus;
  step: string;
  attemptId?: string;
  disposition?: string;
  verified: boolean;
  totals?: Record<string, unknown>;
  counts?: Record<string, number>;
  completeness?: AccountingCompleteness;
  nextAction: NextActionKind;
  refusal?: AccountingRefusal;
  approval?: Record<string, unknown>;
  warnings?: string[];
  [key: string]: unknown;
}

const OK_STATUSES: ReadonlySet<AccountingStatus> = new Set(['preview', 'done', 'already-done']);

const PROTECTED_CORE_KEYS: ReadonlySet<string> = new Set([
  'status',
  'step',
  'attemptId',
  'disposition',
  'verified',
  'totals',
  'counts',
  'completeness',
  'nextAction',
  'refusal',
  'approval',
  'warnings',
]);

export function isAccountingErrorStatus(status: AccountingStatus): boolean {
  return !OK_STATUSES.has(status);
}

export interface SerializeAccountingOptions {
  maxChars?: number;
  /**
   * When true, refusing to truncate is mandatory: if the approval preview exceeds `maxChars`,
   * returns a `refused / APPROVAL_PAYLOAD_TOO_LARGE` result instead of hiding approved items.
   */
  isTier3Approval?: boolean;
}

function deepCloneJson<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
  ) as T;
}

function serializedLength(obj: unknown): number {
  return JSON.stringify(obj, null, 2).length;
}

function findLargestTrimmableArray(obj: Record<string, unknown>): {
  parent: Record<string, unknown>;
  key: string;
  path: string;
  arr: unknown[];
  size: number;
} | null {
  let best: {
    parent: Record<string, unknown>;
    key: string;
    path: string;
    arr: unknown[];
    size: number;
  } | null = null;

  const visit = (node: Record<string, unknown>, prefix: string, depth: number) => {
    if (depth > 8) return;
    for (const [key, val] of Object.entries(node)) {
      if (depth === 0 && PROTECTED_CORE_KEYS.has(key)) continue;
      const path = prefix ? `${prefix}.${key}` : key;
      if (Array.isArray(val) && val.length > 0) {
        const size = JSON.stringify(val).length;
        if (!best || size > best.size) {
          best = { parent: node, key, path, arr: val, size };
        }
      } else if (val && typeof val === 'object' && !Array.isArray(val)) {
        visit(val as Record<string, unknown>, path, depth + 1);
      }
    }
  };

  visit(obj, '', 0);
  return best;
}

export function serializeAccountingOutcome(
  outcome: AccountingOutcome,
  options: SerializeAccountingOptions = {},
): CallToolResult {
  const maxChars = options.maxChars ?? MAX_ACCOUNTING_RESULT_CHARS;
  const payload = deepCloneJson(outcome) as AccountingOutcome;

  if (serializedLength(payload) <= maxChars) {
    const text = JSON.stringify(payload, null, 2);
    return {
      content: [{ type: 'text', text }],
      structuredContent: payload,
      ...(isAccountingErrorStatus(payload.status) ? { isError: true as const } : {}),
    };
  }

  // Tier 3 approval lists MUST NEVER be truncated — refuse and ask for a smaller batch.
  if (options.isTier3Approval) {
    const refused: AccountingOutcome = {
      status: 'refused',
      step: payload.step,
      ...(payload.attemptId ? { attemptId: payload.attemptId } : {}),
      verified: false,
      ...(payload.totals ? { totals: payload.totals } : {}),
      ...(payload.counts ? { counts: payload.counts } : {}),
      completeness: {
        complete: payload.completeness?.complete ?? true,
        displayTruncated: false,
      },
      nextAction: 'human-decision',
      refusal: {
        code: 'APPROVAL_PAYLOAD_TOO_LARGE',
        detail: `Tier 3 approval preview exceeds ${maxChars} characters and cannot be truncated. Reduce the batch size and run a fresh preview.`,
      },
    };
    const text = JSON.stringify(refused, null, 2);
    return {
      content: [{ type: 'text', text }],
      structuredContent: refused,
      isError: true,
    };
  }

  const originalLengths = new Map<string, number>();
  const omittedCounts: Record<string, number> = {
    ...(payload.completeness?.omittedCounts ?? {}),
  };

  // Preserve original source completeness — NEVER flip `complete` to false because of display trim.
  payload.completeness = {
    complete: payload.completeness?.complete ?? true,
    ...payload.completeness,
    displayTruncated: true,
  };

  for (let iter = 0; iter < 200 && serializedLength(payload) > maxChars; iter++) {
    const target = findLargestTrimmableArray(payload);
    if (!target) break;
    if (!originalLengths.has(target.path)) {
      originalLengths.set(target.path, target.arr.length);
    }
    const nextLen = target.arr.length <= 1 ? 0 : Math.floor(target.arr.length / 2);
    target.parent[target.key] = target.arr.slice(0, nextLen);
    omittedCounts[target.path] = (originalLengths.get(target.path) ?? target.arr.length) - nextLen;
  }

  if (Object.keys(omittedCounts).length > 0) {
    payload.completeness.omittedCounts = omittedCounts;
  }

  // If still over budget after emptying detail arrays, remove non-core optional detail objects
  // while keeping EVERY protected core field intact.
  while (serializedLength(payload) > maxChars) {
    const removable = Object.entries(payload)
      .filter(([k]) => !PROTECTED_CORE_KEYS.has(k))
      .sort((a, b) => JSON.stringify(b[1]).length - JSON.stringify(a[1]).length);
    if (removable.length === 0) break;
    const [key] = removable[0];
    delete payload[key];
    omittedCounts[key] = 1;
    payload.completeness.omittedCounts = omittedCounts;
  }

  const text = JSON.stringify(payload, null, 2);
  return {
    content: [{ type: 'text', text }],
    structuredContent: payload,
    ...(isAccountingErrorStatus(payload.status) ? { isError: true as const } : {}),
  };
}
