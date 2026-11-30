import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createLogger } from '../../src/logger.js';
import { createServer } from '../../src/server.js';
import { SYNTHETIC_WORLD } from './world.js';

const ALL_PHASE1_TOOLS = [
  'acct_bank_snapshot',
  'acct_je_find',
  'acct_ledger',
  'acct_period_status',
  'acct_readiness',
  'acct_recon_workspace',
  'acct_reference_data',
  'acct_trial_balance',
  'acct_vat_workpaper',
];

async function openServer(env: NodeJS.ProcessEnv, argv: readonly string[] = ['node', 'index.js']) {
  const config = loadConfig(
    {
      PRIORITY_SERVICE_ROOT: SYNTHETIC_WORLD.serviceRoot,
      PRIORITY_PAT: 'synthetic-token',
      LOG_LEVEL: 'error',
      ...env,
    },
    argv,
  );
  const server = createServer(config, createLogger(config));
  const client = new Client({ name: 'phase1-reg-test', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe('Phase 1 MCP read tool registration, profiles, and read-only probe CLI', () => {
  it('hides all 9 acct_* tools completely when PRIORITY_ACCOUNTING_MODE=off (default)', async () => {
    const s = await openServer({});
    try {
      const { tools } = await s.client.listTools();
      expect(tools.length).toBe(128);
      expect(tools.filter((t) => t.name.startsWith('acct_'))).toEqual([]);

      const caps = await s.client.callTool({
        name: 'priority_get_capabilities',
        arguments: { domain: 'accounting', top: 50 },
      });
      const parsed = caps.structuredContent as { capabilities: unknown[] };
      expect(parsed.capabilities).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it('registers all 9 read-only acct_* tools with readOnlyHint=true when PRIORITY_ACCOUNTING_MODE=read', async () => {
    const s = await openServer({ PRIORITY_ACCOUNTING_MODE: 'read' });
    try {
      const { tools } = await s.client.listTools();
      const acctTools = tools
        .filter((t) => t.name.startsWith('acct_'))
        .sort((a, b) => a.name.localeCompare(b.name));
      expect(acctTools.map((t) => t.name)).toEqual(ALL_PHASE1_TOOLS);
      for (const tool of acctTools) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.annotations?.destructiveHint).toBe(false);
      }

      const caps = await s.client.callTool({
        name: 'priority_get_capabilities',
        arguments: { domain: 'accounting', top: 50 },
      });
      const parsed = caps.structuredContent as { capabilities: Array<{ name: string }> };
      expect(parsed.capabilities.map((c) => c.name).sort()).toEqual(ALL_PHASE1_TOOLS);
    } finally {
      await s.close();
    }
  });

  it('enforces PRIORITY_ACCOUNTING_ENABLED_TOOLS, PRIORITY_ACCOUNTING_PILOT, and accounting profile without generic writes', async () => {
    const s1 = await openServer({
      PRIORITY_ACCOUNTING_MODE: 'read',
      PRIORITY_ACCOUNTING_ENABLED_TOOLS: 'acct_readiness,acct_vat_workpaper',
    });
    try {
      const { tools } = await s1.client.listTools();
      expect(
        tools
          .filter((t) => t.name.startsWith('acct_'))
          .map((t) => t.name)
          .sort(),
      ).toEqual(['acct_readiness', 'acct_vat_workpaper']);
    } finally {
      await s1.close();
    }

    const s2 = await openServer({
      PRIORITY_ACCOUNTING_MODE: 'read',
      PRIORITY_ACCOUNTING_PILOT: 'acct_period_status',
    });
    try {
      const { tools } = await s2.client.listTools();
      expect(tools.filter((t) => t.name.startsWith('acct_')).map((t) => t.name)).toEqual([
        'acct_period_status',
      ]);
    } finally {
      await s2.close();
    }

    const s3 = await openServer({
      PRIORITY_ACCOUNTING_MODE: 'read',
      PRIORITY_TOOL_PROFILE: 'accounting',
    });
    try {
      const { tools } = await s3.client.listTools();
      const names = new Set(tools.map((t) => t.name));
      for (const name of ALL_PHASE1_TOOLS) expect(names.has(name)).toBe(true);
      expect(names.has('priority_ar_open_items')).toBe(true);
      expect(names.has('priority_customer_receipts_cheques')).toBe(true);
      expect(names.has('priority_close_invoice')).toBe(true);
      expect(names.has('priority_print_document')).toBe(true);
      expect(names.has('priority_create_record')).toBe(false);
      expect(names.has('priority_update_record')).toBe(false);
    } finally {
      await s3.close();
    }
  });

  it('runs scripts/probe-accounting-readonly.mjs safely offline against --demo with PRIORITY_READ_ONLY enforced', () => {
    const out = execFileSync(
      process.execPath,
      [resolve(process.cwd(), 'scripts/probe-accounting-readonly.mjs'), '--demo', '--no-periods'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          // Deliberately try to pass false; the probe CLI MUST override to read-only true!
          PRIORITY_READ_ONLY: 'false',
        },
      },
    );
    const parsed = JSON.parse(out) as {
      probeMode: string;
      readOnlyEnforced: boolean;
      readiness: {
        status: string;
        config: { readOnly: boolean; lexicalDecimalSupported: boolean };
      };
    };
    expect(parsed.probeMode).toBe('read-only');
    expect(parsed.readOnlyEnforced).toBe(true);
    expect(parsed.readiness.status).toBe('done');
    expect(parsed.readiness.config.readOnly).toBe(true);
    expect(parsed.readiness.config.lexicalDecimalSupported).toBe(true);
  });
});
