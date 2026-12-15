import type { Config } from '../config.js';

export interface ActorUsageCounts {
  reads: number;
  writes: number;
  dryRuns: number;
  errors: number;
  duplicateBlocks: number;
  quotaBlocks: number;
  lastSeenAt: string;
  byTool: Record<string, number>;
}

export interface ActorQuotaDecision {
  allowed: boolean;
  kind?: 'read' | 'write';
  limit?: number;
  current?: number;
}

export interface UsageSnapshot {
  day: string;
  actors: Record<string, ActorUsageCounts>;
  totals: {
    reads: number;
    writes: number;
    dryRuns: number;
    errors: number;
    duplicateBlocks: number;
    quotaBlocks: number;
  };
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export class ActorUsageTracker {
  private day: string;
  private readonly actors = new Map<string, ActorUsageCounts>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
    this.day = utcDay(this.now());
  }

  private ensureDay(): void {
    const today = utcDay(this.now());
    if (today !== this.day) {
      this.actors.clear();
      this.day = today;
    }
  }

  private getOrCreate(actor: string): ActorUsageCounts {
    this.ensureDay();
    let entry = this.actors.get(actor);
    if (!entry) {
      entry = {
        reads: 0,
        writes: 0,
        dryRuns: 0,
        errors: 0,
        duplicateBlocks: 0,
        quotaBlocks: 0,
        lastSeenAt: new Date(this.now()).toISOString(),
        byTool: {},
      };
      this.actors.set(actor, entry);
    }
    return entry;
  }

  checkQuota(
    actor: string,
    isWrite: boolean,
    isDryRun: boolean,
    config: Config,
  ): ActorQuotaDecision {
    this.ensureDay();
    const entry = this.actors.get(actor);
    const actorOverride = config.priorityActorLimits?.[actor];
    const effectiveWrite = isWrite && !isDryRun;

    if (effectiveWrite) {
      const limit = actorOverride?.writes ?? config.priorityActorDailyWriteLimit;
      const current = entry?.writes ?? 0;
      if (limit !== undefined && current >= limit) {
        return { allowed: false, kind: 'write', limit, current };
      }
    } else {
      const limit = actorOverride?.reads ?? config.priorityActorDailyReadLimit;
      const current = (entry?.reads ?? 0) + (entry?.dryRuns ?? 0);
      if (limit !== undefined && current >= limit) {
        return { allowed: false, kind: 'read', limit, current };
      }
    }
    return { allowed: true };
  }

  record(
    actor: string,
    toolName: string,
    opts: {
      isWrite: boolean;
      dryRun: boolean;
      outcome: 'ok' | 'error' | 'cancelled' | 'incomplete' | 'blocked';
      duplicateBlocked?: boolean;
      quotaBlocked?: boolean;
    },
  ): void {
    const entry = this.getOrCreate(actor);
    entry.lastSeenAt = new Date(this.now()).toISOString();
    entry.byTool[toolName] = (entry.byTool[toolName] ?? 0) + 1;

    if (opts.quotaBlocked) {
      entry.quotaBlocks++;
      return;
    }
    if (opts.duplicateBlocked) {
      entry.duplicateBlocks++;
      return;
    }
    if (opts.isWrite && opts.dryRun) {
      entry.dryRuns++;
    } else if (opts.isWrite) {
      entry.writes++;
    } else {
      entry.reads++;
    }
    if (opts.outcome === 'error') {
      entry.errors++;
    }
  }

  snapshot(): UsageSnapshot {
    this.ensureDay();
    const actors: Record<string, ActorUsageCounts> = {};
    const totals = {
      reads: 0,
      writes: 0,
      dryRuns: 0,
      errors: 0,
      duplicateBlocks: 0,
      quotaBlocks: 0,
    };
    for (const [actor, counts] of [...this.actors.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      actors[actor] = { ...counts, byTool: { ...counts.byTool } };
      totals.reads += counts.reads;
      totals.writes += counts.writes;
      totals.dryRuns += counts.dryRuns;
      totals.errors += counts.errors;
      totals.duplicateBlocks += counts.duplicateBlocks;
      totals.quotaBlocks += counts.quotaBlocks;
    }
    return { day: this.day, actors, totals };
  }
}
