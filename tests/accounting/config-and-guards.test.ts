import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PriorityClient } from '../../src/client/priority-client.js';
import type { Config } from '../../src/config.js';
import { loadConfig } from '../../src/config.js';
import {
  AccountingConfigError,
  isAccountingToolEnabled,
  isInsideGitWorktree,
  loadAccountingConfig,
} from '../../src/lib/accounting/config.js';
import { blockGenericAccountingWrite } from '../../src/lib/accounting/generic-guard.js';
import {
  effectiveTools,
  operationBudgetMsForTool,
  workClassForTool,
} from '../../src/lib/tool-profiles.js';
import { createLogger } from '../../src/logger.js';
import { SYNTHETIC_WORLD } from './world.js';

const tempDirs: string[] = [];
function makeOutOfRepoDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acct-cfg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Accounting config gate, profile hooks, and generic-write guard', () => {
  it('defaults to mode=off cleanly and never disrupts legacy config startup', () => {
    const cfg = loadConfig(
      {
        PRIORITY_SERVICE_ROOT: SYNTHETIC_WORLD.serviceRoot,
        PRIORITY_PAT: 'synthetic-token',
      },
      ['node', 'index.js'],
    );
    expect(cfg.accounting?.mode).toBe('off');
    expect(isAccountingToolEnabled(cfg.accounting, 'acct_readiness', 1)).toBe(false);
  });

  it('rejects state/export dirs inside a Git worktree, symlinks, wildcards, inline in prod, and HTTP without issuer', () => {
    expect(isInsideGitWorktree(process.cwd())).toBe(true);
    const outDir = makeOutOfRepoDir();
    expect(isInsideGitWorktree(outDir)).toBe(false);

    // State dir inside repo -> rejected
    expect(() =>
      loadAccountingConfig(
        {
          PRIORITY_ACCOUNTING_MODE: 'write',
          PRIORITY_ACCOUNTING_STATE_DIR: resolve(process.cwd(), 'output/accounting'),
        },
        { demo: false, transport: 'stdio' },
      ),
    ).toThrow(AccountingConfigError);

    // Missing state dir in write mode (non-demo) -> rejected
    expect(() =>
      loadAccountingConfig(
        { PRIORITY_ACCOUNTING_MODE: 'write' },
        { demo: false, transport: 'stdio' },
      ),
    ).toThrow(/PRIORITY_ACCOUNTING_STATE_DIR/);

    // Wildcards in enabled tools -> rejected
    expect(() =>
      loadAccountingConfig(
        {
          PRIORITY_ACCOUNTING_MODE: 'read',
          PRIORITY_ACCOUNTING_ENABLED_TOOLS: 'acct_*',
        },
        { demo: false, transport: 'stdio' },
      ),
    ).toThrow(/no wildcards/i);

    // Inline approval outside demo -> rejected
    expect(() =>
      loadAccountingConfig(
        {
          PRIORITY_ACCOUNTING_MODE: 'write',
          PRIORITY_ACCOUNTING_STATE_DIR: outDir,
          PRIORITY_APPROVAL_DELIVERY: 'inline',
        },
        { demo: false, transport: 'stdio' },
      ),
    ).toThrow(/--demo/);

    // HTTP + write requires issuer
    expect(() =>
      loadAccountingConfig(
        {
          PRIORITY_ACCOUNTING_MODE: 'write',
          PRIORITY_ACCOUNTING_STATE_DIR: outDir,
          PRIORITY_APPROVAL_DELIVERY: 'outofband',
        },
        { demo: false, transport: 'http' },
      ),
    ).toThrow(/issuer/);

    // Symlink config file -> rejected
    const targetCfg = join(outDir, 'real.json');
    const linkCfg = join(outDir, 'link.json');
    writeFileSync(targetCfg, JSON.stringify({ localCurrency: 'ILS' }), 'utf8');
    symlinkSync(targetCfg, linkCfg);
    expect(() =>
      loadAccountingConfig(
        {
          PRIORITY_ACCOUNTING_MODE: 'read',
          PRIORITY_ACCOUNTING_CONFIG_FILE: linkCfg,
        },
        { demo: false, transport: 'stdio' },
      ),
    ).toThrow(/symlink/i);

    // Unknown key in config file -> rejected
    const badCfg = join(outDir, 'bad.json');
    writeFileSync(badCfg, JSON.stringify({ unknownSecretKey: 'x' }), 'utf8');
    expect(() =>
      loadAccountingConfig(
        {
          PRIORITY_ACCOUNTING_MODE: 'read',
          PRIORITY_ACCOUNTING_CONFIG_FILE: badCfg,
        },
        { demo: false, transport: 'stdio' },
      ),
    ).toThrow(/schema/i);
  });

  it('loads valid external config file and enforces read vs write + pilot + allowlist gates', () => {
    const outDir = makeOutOfRepoDir();
    const cfgFile = join(outDir, 'accounting.json');
    writeFileSync(
      cfgFile,
      JSON.stringify({
        localCurrency: 'ILS',
        jeBatchMax: 1,
        vatRounding: 'line',
        programs: { closeJe: 'CLOSEFNC' },
      }),
      'utf8',
    );

    const readCfg = loadAccountingConfig(
      {
        PRIORITY_ACCOUNTING_MODE: 'read',
        PRIORITY_ACCOUNTING_CONFIG_FILE: cfgFile,
      },
      { demo: false, transport: 'stdio' },
    );
    expect(readCfg.configRevision).toMatch(/^[0-9a-f]{64}$/);
    expect(isAccountingToolEnabled(readCfg, 'acct_readiness', 1)).toBe(true);
    expect(isAccountingToolEnabled(readCfg, 'acct_je_draft', 2)).toBe(false);
    expect(isAccountingToolEnabled(readCfg, 'acct_je_post', 3)).toBe(false);

    const pilotCfg = loadAccountingConfig(
      {
        PRIORITY_ACCOUNTING_MODE: 'write',
        PRIORITY_ACCOUNTING_STATE_DIR: outDir,
        PRIORITY_ACCOUNTING_PILOT: 'acct_je_post',
      },
      { demo: false, transport: 'stdio' },
    );
    expect(isAccountingToolEnabled(pilotCfg, 'acct_je_post', 3)).toBe(true);
    expect(isAccountingToolEnabled(pilotCfg, 'acct_je_draft', 2)).toBe(false);
  });

  it('exposes accounting tool profile without generic writes and sets explicit workClass/budgets', () => {
    const cfg = loadConfig(
      {
        PRIORITY_SERVICE_ROOT: SYNTHETIC_WORLD.serviceRoot,
        PRIORITY_PAT: 'synthetic-token',
        PRIORITY_TOOL_PROFILE: 'accounting',
      },
      ['node', 'index.js'],
    );
    const tools = effectiveTools('accounting', cfg);
    expect(tools).toContain('priority_ar_open_items');
    expect(tools).toContain('priority_customer_receipts_cheques');
    expect(tools).toContain('priority_close_invoice');
    expect(tools).toContain('priority_print_document');
    expect(tools).not.toContain('priority_create_record');
    expect(tools).not.toContain('priority_update_record');

    expect(workClassForTool('acct_readiness')).toBe('discovery');
    expect(workClassForTool('acct_vat_workpaper')).toBe('report');
    expect(workClassForTool('acct_je_post')).toBe('interactive');
    expect(operationBudgetMsForTool('acct_je_post')).toBe(180_000);
  });

  it('generic-write guard is a total no-op in off/read mode and blocks protected forms in write mode', () => {
    const outDir = makeOutOfRepoDir();
    const base = loadConfig(
      {
        PRIORITY_SERVICE_ROOT: SYNTHETIC_WORLD.serviceRoot,
        PRIORITY_PAT: 'synthetic-token',
      },
      ['node', 'index.js'],
    );
    expect(blockGenericAccountingWrite(base, 'POST', 'FNCTRANS')).toBeNull();

    const readMode: Config = {
      ...base,
      accounting: loadAccountingConfig(
        { PRIORITY_ACCOUNTING_MODE: 'read' },
        { demo: false, transport: 'stdio' },
      ),
    };
    expect(blockGenericAccountingWrite(readMode, 'POST', 'FNCTRANS')).toBeNull();

    const writeMode: Config = {
      ...base,
      accounting: loadAccountingConfig(
        {
          PRIORITY_ACCOUNTING_MODE: 'write',
          PRIORITY_ACCOUNTING_STATE_DIR: outDir,
          PRIORITY_ACCOUNTING_GENERIC_EXEMPT: 'TINVOICES',
        },
        { demo: false, transport: 'stdio' },
      ),
    };
    const blocked = blockGenericAccountingWrite(writeMode, 'POST', 'FNCTRANS');
    expect(blocked?.isError).toBe(true);
    expect(blocked?.content[0].text).toContain('acct_je_draft');

    // Subform check also blocks protected subforms
    expect(
      blockGenericAccountingWrite(writeMode, 'POST', 'CUSTOM_PARENT', 'BANKLINES_SUBFORM')?.isError,
    ).toBe(true);
    // Exempt form passes
    expect(blockGenericAccountingWrite(writeMode, 'POST', 'TINVOICES')).toBeNull();
    // Non-accounting form passes
    expect(blockGenericAccountingWrite(writeMode, 'POST', 'CUSTOMERS')).toBeNull();
  });
});

describe('PriorityClient additive accounting options (retryMode: never & rawText)', () => {
  it('emits exactly ONE HTTP request on 429 and 500 when retryMode=never', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      return new Response(JSON.stringify({ message: 'Too Many Requests' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '0' },
      });
    });

    const cfg = loadConfig(
      {
        PRIORITY_SERVICE_ROOT: SYNTHETIC_WORLD.serviceRoot,
        PRIORITY_PAT: 'synthetic-token',
        PRIORITY_READ_ONLY: 'false',
        RATE_LIMIT_PER_MINUTE: '1000',
        LOG_LEVEL: 'error',
      },
      ['node', 'index.js'],
    );
    const client = new PriorityClient(cfg, createLogger(cfg), fetchMock);
    try {
      await expect(
        client.create('FNCTRANS', { DETAILS: 'test' }, { retryMode: 'never' }),
      ).rejects.toThrow(/Too Many Requests/);
      expect(calls).toBe(1);

      // GET with retryMode='never' on 500 also emits exactly 1 request.
      let getCalls = 0;
      const client500 = new PriorityClient(
        cfg,
        createLogger(cfg),
        vi.fn(async () => {
          getCalls++;
          return new Response('Internal error', { status: 500 });
        }),
      );
      try {
        await expect(
          client500.list('ACCDATES', undefined, { cache: false, retryMode: 'never' }),
        ).rejects.toThrow();
        expect(getCalls).toBe(1);
      } finally {
        client500.close();
      }
    } finally {
      client.close();
    }
  });

  it('returns raw unparsed UTF-8 JSON text when rawText=true without colliding with parsed cache', async () => {
    const rawBody = '{"value":[{"TOTPRICE":1234.5600000000002}]}';
    const fetchMock = vi.fn(
      async () =>
        new Response(rawBody, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const cfg = loadConfig(
      {
        PRIORITY_SERVICE_ROOT: SYNTHETIC_WORLD.serviceRoot,
        PRIORITY_PAT: 'synthetic-token',
        LOG_LEVEL: 'error',
      },
      ['node', 'index.js'],
    );
    const client = new PriorityClient(cfg, createLogger(cfg), fetchMock);
    try {
      const raw = await client.request<string>('FNCTRANS', undefined, '?$top=1', {
        rawText: true,
        cache: false,
      });
      expect(typeof raw).toBe('string');
      expect(raw).toBe(rawBody);
    } finally {
      client.close();
    }
  });
});
