import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import type { Config } from '../config.js';
import type { MetricsCollector } from '../runtime/metrics.js';
import { createOperation, withOperation } from '../runtime/operation-context.js';
import type { ActorUsageTracker } from './actor-quota.js';
import { definitionFor } from './capability-definitions.js';
import { outputSchemaFor } from './result-contracts.js';
import { policyScopeFor } from './result-handles.js';
import { rememberToolHelp } from './tool-help.js';
import {
  effectiveTools,
  operationBudgetMsForTool,
  operationsDescription,
  workClassForTool,
} from './tool-profiles.js';
import { textResult } from './tool-result.js';
import {
  appendWriteAudit,
  extractWriteAuditEntry,
  isDryRunCall,
  resolveWriteAuditPath,
} from './write-audit.js';

type Callback = (...args: unknown[]) => Promise<CallToolResult> | CallToolResult;

export interface ToolRegistryGovernance {
  actor?: string;
  usage?: ActorUsageTracker;
  requestIdProvider?: () => string | undefined;
}

/** Add protocol metadata centrally, retaining legacy names/arguments and policy behavior. */
export function toolRegistry(
  server: McpServer,
  config: Config,
  metrics?: MetricsCollector,
  governance: ToolRegistryGovernance = {},
): McpServer {
  const visible = new Set(effectiveTools(config.priorityToolProfile ?? 'full', config));
  const actor = governance.actor?.trim() || config.priorityDefaultActor || 'local';
  const auditPath = resolveWriteAuditPath(config);

  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === Symbol.for('priority.registry.server')) return target;
      if (prop !== 'tool') return Reflect.get(target, prop, receiver);
      return (
        name: string,
        description: string,
        inputSchema: z.ZodRawShape,
        callback: Callback,
      ) => {
        rememberToolHelp(target, name, description);
        const definition = definitionFor(name);
        const isWrite = definition.mode === 'write';
        const prefix =
          definition.implementation === 'unavailable'
            ? '[UNAVAILABLE: no validated implementation; returns explanation only] '
            : definition.mode === 'guide'
              ? '[GUIDE ONLY: does not execute a Priority procedure] '
              : '';
        const registered = target.registerTool(
          name,
          {
            description:
              prefix +
              (config.priorityToolProfile === 'operations'
                ? operationsDescription(name, description)
                : description),
            inputSchema,
            outputSchema: outputSchemaFor(name),
            annotations: {
              readOnlyHint: !isWrite,
              destructiveHint: isWrite,
              idempotentHint: !isWrite,
              openWorldHint: true,
            },
          },
          async (...args) => {
            const extra = args[1] as
              | { signal?: AbortSignal; requestId?: string | number }
              | undefined;
            const rawArgs = args[0];
            const dryRunCall = isWrite ? isDryRunCall(name, rawArgs) : false;
            const providedRequestId =
              governance.requestIdProvider?.() ??
              (extra?.requestId !== undefined ? String(extra.requestId) : undefined);

            const context = createOperation(name, {
              actor,
              metrics,
              policyScope: policyScopeFor(config),
              ...(extra?.signal ? { signal: extra.signal } : {}),
              ...(/report|revenue|sales_by_period/.test(name) &&
              typeof (rawArgs as { deadlineMs?: number })?.deadlineMs === 'number'
                ? {
                    deadlineAt:
                      Date.now() +
                      Math.min(
                        300000,
                        Math.max(1000, (rawArgs as { deadlineMs: number }).deadlineMs),
                      ),
                  }
                : {}),
              ...(operationBudgetMsForTool(name)
                ? { deadlineAt: Date.now() + (operationBudgetMsForTool(name) as number) }
                : {}),
              workClass: workClassForTool(name),
            });
            const requestId = providedRequestId || context.traceId;
            context.requestId = requestId;

            if (governance.usage) {
              const quota = governance.usage.checkQuota(actor, isWrite, dryRunCall, config);
              if (!quota.allowed) {
                governance.usage.record(actor, name, {
                  isWrite,
                  dryRun: dryRunCall,
                  outcome: 'blocked',
                  quotaBlocked: true,
                });
                const blockedPayload = {
                  status: 'quota_exceeded',
                  code: 'ACTOR_QUOTA_EXCEEDED',
                  actor,
                  requestId,
                  kind: quota.kind,
                  limit: quota.limit,
                  current: quota.current,
                  error: `Daily ${quota.kind} quota exceeded for actor "${actor}" (${quota.current}/${quota.limit}).`,
                };
                if (isWrite && auditPath) {
                  await appendWriteAudit(
                    auditPath,
                    extractWriteAuditEntry({
                      actor,
                      requestId,
                      traceId: context.traceId,
                      tool: name,
                      rawArgs,
                      payload: blockedPayload,
                      outcome: 'blocked',
                      durationMs: 0,
                    }),
                  );
                }
                return { ...textResult(blockedPayload), isError: true };
              }
            }

            return withOperation(context, async () => {
              const started = performance.now();
              let outcome: 'ok' | 'error' | 'cancelled' | 'incomplete' = 'ok';
              let payloadForAudit: unknown = undefined;
              let caughtError: unknown = undefined;
              try {
                const result = await callback(...args);
                if (result.isError) outcome = 'error';
                const serializationStarted = performance.now();
                let payload: unknown = result.structuredContent;
                if (payload === undefined) {
                  const content = result.content.find((c) => c.type === 'text');
                  try {
                    payload = content?.type === 'text' ? JSON.parse(content.text) : {};
                  } catch {
                    payload = { message: content?.type === 'text' ? content.text : '' };
                  }
                }
                payloadForAudit = payload;
                const evidence =
                  payload && typeof payload === 'object'
                    ? (payload as Record<string, unknown>)
                    : {};
                const contracts = [evidence.meta, evidence.search].filter(
                  (value): value is Record<string, unknown> =>
                    Boolean(value) && typeof value === 'object',
                );
                if (
                  context.signal.aborted ||
                  contracts.some(
                    (meta) => meta.stopReason === 'cancelled' || meta.stopReason === 'deadline',
                  )
                )
                  outcome = 'cancelled';
                else if (!result.isError && contracts.some((meta) => meta.complete === false))
                  outcome = 'incomplete';
                const normalized =
                  result.structuredContent !== undefined
                    ? result
                    : { ...result, ...textResult(payload) };
                metrics?.record({
                  phase: 'serialization',
                  durationMs: performance.now() - serializationStarted,
                  bytes: Buffer.byteLength(JSON.stringify(normalized)),
                });
                return normalized;
              } catch (error) {
                caughtError = error;
                outcome = context.signal.aborted ? 'cancelled' : 'error';
                throw error;
              } finally {
                const durationMs = performance.now() - started;
                metrics?.record({
                  phase: 'tool',
                  durationMs,
                  outcome,
                });
                const auditEntry = isWrite
                  ? extractWriteAuditEntry({
                      actor,
                      requestId,
                      traceId: context.traceId,
                      tool: name,
                      rawArgs,
                      payload: payloadForAudit,
                      outcome,
                      durationMs,
                      error: caughtError,
                    })
                  : null;
                governance.usage?.record(actor, name, {
                  isWrite,
                  dryRun: auditEntry ? auditEntry.dryRun : dryRunCall,
                  outcome: auditEntry ? auditEntry.outcome : outcome,
                  duplicateBlocked: auditEntry?.duplicateBlocked,
                });
                if (auditEntry && auditPath) {
                  await appendWriteAudit(auditPath, auditEntry);
                }
              }
            });
          },
        );
        if (!visible.has(name)) registered.disable();
        return registered;
      };
    },
  });
}
