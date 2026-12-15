import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PriorityClient } from '../src/client/priority-client.js';
import { loadConfig, parseActorLimits, parseActorTokens } from '../src/config.js';
import { startHttpServer } from '../src/http.js';
import { ActorUsageTracker } from '../src/lib/actor-quota.js';
import { checkDuplicateBeforeCreate } from '../src/lib/duplicate-guard.js';
import { authenticateBearer, hasHttpAuth } from '../src/lib/http-auth.js';
import { verifyRecordCreate } from '../src/lib/write-verification.js';
import { createLogger } from '../src/logger.js';

const sink = new Writable({
  write(_c, _e, cb) {
    cb();
  },
});
const makeLogger = (cfg: ReturnType<typeof loadConfig>) => createLogger(cfg, sink);

describe('parseActorTokens & authenticateBearer', () => {
  it('parses comma-separated actor=token pairs and JSON objects', () => {
    expect(parseActorTokens('chief-of-staff=tokA, collections=tokB')).toEqual({
      'chief-of-staff': 'tokA',
      collections: 'tokB',
    });
    expect(parseActorTokens('{"operations":"tokOp","import":"tokImp"}')).toEqual({
      operations: 'tokOp',
      import: 'tokImp',
    });
  });

  it('rejects duplicate tokens or malformed entries', () => {
    expect(() => parseActorTokens('a=same,b=same')).toThrow(/multiple actors/);
    expect(() => parseActorTokens('badpair')).toThrow(/actor=token/);
  });

  it('resolves verified actor identity from per-actor Bearer tokens', () => {
    const opts = {
      singleToken: 'fallback-tok',
      actorTokens: { 'chief-of-staff': 'tok-cos', collections: 'tok-col' },
      defaultActor: 'admin',
    };
    expect(hasHttpAuth(opts)).toBe(true);
    expect(authenticateBearer('Bearer tok-cos', opts)).toEqual({
      authorized: true,
      actor: 'chief-of-staff',
    });
    expect(authenticateBearer('Bearer tok-col', opts)).toEqual({
      authorized: true,
      actor: 'collections',
    });
    expect(authenticateBearer('Bearer fallback-tok', opts)).toEqual({
      authorized: true,
      actor: 'admin',
    });
    expect(authenticateBearer('Bearer wrong', opts)).toEqual({ authorized: false });
    expect(authenticateBearer(undefined, opts)).toEqual({ authorized: false });
  });
});

describe('ActorUsageTracker & parseActorLimits', () => {
  it('tracks reads, writes, dryRuns, duplicateBlocks, and enforces per-actor quotas', () => {
    const limits = parseActorLimits('{"collections":{"reads":2,"writes":1}}');
    expect(limits).toEqual({ collections: { reads: 2, writes: 1 } });

    let now = Date.UTC(2026, 11, 15, 10, 0, 0);
    const tracker = new ActorUsageTracker(() => now);
    const cfg = loadConfig(
      {
        PRIORITY_DEMO: 'true',
        PRIORITY_ACTOR_LIMITS: '{"collections":{"reads":2,"writes":1}}',
      },
      [],
    );

    expect(tracker.checkQuota('collections', false, false, cfg)).toEqual({ allowed: true });
    tracker.record('collections', 'priority_query', {
      isWrite: false,
      dryRun: false,
      outcome: 'ok',
    });
    tracker.record('collections', 'priority_create_invoice', {
      isWrite: true,
      dryRun: true,
      outcome: 'ok',
    });
    // 1 read + 1 dryRun = 2 reads -> next read blocked
    expect(tracker.checkQuota('collections', false, false, cfg)).toEqual({
      allowed: false,
      kind: 'read',
      limit: 2,
      current: 2,
    });

    // Live write still allowed once
    expect(tracker.checkQuota('collections', true, false, cfg)).toEqual({ allowed: true });
    tracker.record('collections', 'priority_create_invoice', {
      isWrite: true,
      dryRun: false,
      outcome: 'ok',
    });
    expect(tracker.checkQuota('collections', true, false, cfg)).toEqual({
      allowed: false,
      kind: 'write',
      limit: 1,
      current: 1,
    });

    const snap = tracker.snapshot();
    expect(snap.day).toBe('2026-12-15');
    expect(snap.actors.collections.reads).toBe(1);
    expect(snap.actors.collections.dryRuns).toBe(1);
    expect(snap.actors.collections.writes).toBe(1);

    // Day rollover resets counters
    now = Date.UTC(2026, 11, 16, 0, 1, 0);
    expect(tracker.checkQuota('collections', true, false, cfg)).toEqual({ allowed: true });
    expect(tracker.snapshot().day).toBe('2026-12-16');
  });
});

describe('checkDuplicateBeforeCreate & verifyRecordCreate', () => {
  it('blocks BOOKNUM duplicates on PINVOICES without calling create()', async () => {
    const create = vi.fn();
    const list = vi.fn().mockResolvedValue({
      value: [
        {
          IVNUM: 'T559',
          SUPNAME: 'SUP-100',
          IVDATE: '2026-12-15T00:00:00Z',
          BOOKNUM: 'REF-50840',
          TOTPRICE: 450,
          STATDES: 'טיוטא',
        },
      ],
    });
    const fakeClient = { list, create } as unknown as PriorityClient;

    const outcome = await verifyRecordCreate(fakeClient, 'PINVOICES', {
      SUPNAME: 'SUP-100',
      BOOKNUM: 'REF-50840',
      IVDATE: '2026-12-15',
      TOTPRICE: 450,
    });

    expect(create).not.toHaveBeenCalled();
    expect(outcome.status).toBe('failed');
    expect(outcome.acknowledged).toBe(false);
    expect(outcome.duplicateDetected).toBe(true);
    expect(outcome.duplicateMatchType).toBe('booknum');
    expect(outcome.duplicates?.[0].docKey).toBe('T559');
  });

  it('blocks same-day counterparty + amount duplicates on AINVOICES', async () => {
    const list = vi.fn().mockResolvedValue({
      value: [
        {
          IVNUM: 'IN26000999',
          CUSTNAME: 'C1001',
          IVDATE: '2026-12-15T00:00:00Z',
          BOOKNUM: '',
          TOTPRICE: 1200,
          STATDES: 'סופית',
        },
      ],
    });
    const fakeClient = { list } as unknown as PriorityClient;

    const dup = await checkDuplicateBeforeCreate(fakeClient, 'AINVOICES', {
      CUSTNAME: 'C1001',
      IVDATE: '2026-12-15',
      AINVOICEITEMS_SUBFORM: [{ PARTNAME: 'P1', TQUANT: 10, PRICE: 120 }],
    });

    expect(dup.duplicate).toBe(true);
    expect(dup.matchType).toBe('counterparty_date_amount');
    expect(dup.matches?.[0].docKey).toBe('IN26000999');
  });

  it('ignores cancelled documents when checking duplicates', async () => {
    const list = vi.fn().mockResolvedValue({
      value: [
        {
          ORDNAME: 'SO2600001',
          CUSTNAME: 'C1001',
          CURDATE: '2026-12-15T00:00:00Z',
          BOOKNUM: 'PO-77',
          TOTPRICE: 500,
          ORDSTATUSDES: 'מבוטלת',
        },
      ],
    });
    const fakeClient = { list } as unknown as PriorityClient;

    const dup = await checkDuplicateBeforeCreate(fakeClient, 'ORDERS', {
      CUSTNAME: 'C1001',
      BOOKNUM: 'PO-77',
    });
    expect(dup.duplicate).toBe(false);
  });
});

describe('HTTP write gateway: actor tokens, writes.jsonl, session binding, /usage', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length) {
      const d = dirs.pop();
      if (d) await rm(d, { recursive: true, force: true });
    }
  });

  it('binds actor per token, logs writes.jsonl with X-Request-Id, blocks cross-actor session reuse, and serves /usage', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'priority-gateway-'));
    dirs.push(tmp);
    const auditPath = join(tmp, 'writes.jsonl');

    const config = {
      ...loadConfig(
        {
          PRIORITY_DEMO: 'true',
          PRIORITY_READ_ONLY: 'false',
          MCP_TRANSPORT: 'http',
          MCP_HTTP_PORT: '3000',
          MCP_HTTP_HOST: '127.0.0.1',
          MCP_HTTP_ACTOR_TOKENS: 'chief-of-staff=tok-cos,collections=tok-col',
          PRIORITY_WRITE_AUDIT_LOG: auditPath,
        },
        [],
      ),
      mcpHttpPort: 0,
    };

    const srv = await startHttpServer(config, makeLogger(config));
    try {
      const mcpHeaders = (token: string, sid?: string, reqId?: string) => ({
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
        ...(sid ? { 'mcp-session-id': sid } : {}),
        ...(reqId ? { 'x-request-id': reqId } : {}),
      });

      // 1. Initialize session as chief-of-staff
      const initRes = await fetch(`${srv.url}/mcp`, {
        method: 'POST',
        headers: mcpHeaders('tok-cos'),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'cos-bot', version: '1.0' },
          },
        }),
      });
      expect(initRes.status).toBe(200);
      const sid = initRes.headers.get('mcp-session-id');
      expect(sid).toBeTruthy();
      if (!sid) throw new Error('missing mcp-session-id');

      // 2. Another actor (collections) cannot hijack chief-of-staff's session
      const hijackRes = await fetch(`${srv.url}/mcp`, {
        method: 'POST',
        headers: mcpHeaders('tok-col', sid),
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      expect(hijackRes.status).toBe(403);

      // 3. chief-of-staff invokes a dry-run write tool with X-Request-Id
      const callRes = await fetch(`${srv.url}/mcp`, {
        method: 'POST',
        headers: mcpHeaders('tok-cos', sid, 'req-cos-123'),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'priority_create_order',
            arguments: {
              customerId: 'C1001',
              items: [{ productId: 'P100', quantity: 2, price: 50 }],
              dryRun: true,
            },
          },
        }),
      });
      expect(callRes.status).toBe(200);

      // 4. Verify writes.jsonl captured actor + requestId + metadata
      const rawLog = await readFile(auditPath, 'utf8');
      const entries = rawLog
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        actor: 'chief-of-staff',
        requestId: 'req-cos-123',
        tool: 'priority_create_order',
        form: 'ORDERS',
        dryRun: true,
        counterparty: 'C1001',
        amount: 100,
      });

      // 5. GET /usage requires auth and returns per-actor counts
      const unauthUsage = await fetch(`${srv.url}/usage`);
      expect(unauthUsage.status).toBe(401);

      const usageRes = await fetch(`${srv.url}/usage`, {
        headers: { Authorization: 'Bearer tok-cos' },
      });
      expect(usageRes.status).toBe(200);
      const usageJson = (await usageRes.json()) as {
        actors: Record<string, { dryRuns: number }>;
      };
      expect(usageJson.actors['chief-of-staff'].dryRuns).toBe(1);
    } finally {
      await srv.close();
    }
  });
});
