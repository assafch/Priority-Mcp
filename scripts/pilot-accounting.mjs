#!/usr/bin/env node
/**
 * Operator-only Priority accounting pilot CLI (`npm run pilot:accounting`).
 *
 * Replaces any MCP `acct_program_probe` tool (Master Plan §0 #11 & §6).
 * Default mode is strictly read-only (`--mode=dry-run`): inspects the live environment's
 * readiness against the 12 pilot gates (lexical `context.source` decimal support, `FORMLIMITED`
 * flags, `$metadata` field `maxLength` checks for `FNCTRANS.BOOKNUM`/`BOOKNUM2`/`FNCREF`/`DETAILS`,
 * `ACCDATES` period visibility, and configured `PRIORITY_PROGRAMS` overrides).
 *
 * NEVER prints credentials, cookies, URLs, or tenant data rows.
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = resolve(root, '.env');
if (existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envFile);
}

const args = new Set(process.argv.slice(2));
const allowLiveHelp = args.has('--help') || args.has('-h');
if (allowLiveHelp) {
  console.log(
    JSON.stringify(
      {
        usage: 'npm run pilot:accounting [-- --metadata --no-network]',
        description:
          'Operator-only pilot verification helper for the 12 accounting pilot gates. Always enforces read-only probes unless run manually by the owner with dedicated pilot procedures.',
        gates: [
          '1. Node >=22.13 JSON.parse reviver context.source lexical decimal support',
          '2. BANKPAGES deep-insert / PATCH CLOSEBAL readiness (FORMLIMITED)',
          '3. FNCTRANS BOOKNUM/BOOKNUM2/FNCREF/DETAILS $metadata maxLength check',
          '4. PINVOICES VAT rounding mode & FORMLIMITED check',
          '5. CLOSEFNC single-field dialog contract check (program config)',
          '6. QINVOICES / HFNCITEMS2 / HFNCITEMS availability',
          '7. BANKRECONSP / PREPBANKRECON / CLOSEBANKRECONISP availability',
          '8. ACCRECON / PREPACCRECON / CLOSEACCRECONI availability',
          '9. BANKLINESA & FNCITEMS_SUBFORM readback check',
          '10. STORNOFNC native storno program override check',
          '11. NVATINTERFACE program & PRIORITY_ACCOUNTING_EXPORT_DIR check',
          '12. Deposit program check (physical cheques remain blocked until piloted)',
        ],
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

const { parseODataJsonWithDecimals, formatCents } = await import(
  resolve(root, 'dist/lib/accounting/money.js')
);

// Gate 1 (always local): verify Node JSON.parse reviver `context.source` exactness
const lexicalCheck = parseODataJsonWithDecimals(
  '{"DEBIT1":1234.56,"CREDIT1":0.03}',
  new Set(['DEBIT1', 'CREDIT1']),
);
const gate1Passed =
  formatCents(lexicalCheck.data.DEBIT1) === '1234.56' &&
  formatCents(lexicalCheck.data.CREDIT1) === '0.03';

if (args.has('--no-network')) {
  console.log(
    JSON.stringify(
      {
        mode: 'offline-self-check',
        nodeVersion: process.version,
        gate1LexicalDecimals: gate1Passed,
      },
      null,
      2,
    ),
  );
  if (!gate1Passed) process.exitCode = 1;
  process.exit();
}

// Live read-only pilot pre-checks (always enforces PRIORITY_READ_ONLY=true)
const pilotEnv = {
  ...process.env,
  PRIORITY_READ_ONLY: 'true',
  PRIORITY_ACCOUNTING_MODE: 'read',
  LOG_LEVEL: process.env.LOG_LEVEL || 'error',
};

const { loadConfig } = await import(resolve(root, 'dist/config.js'));
const { createLogger } = await import(resolve(root, 'dist/logger.js'));
const { PriorityClient } = await import(resolve(root, 'dist/client/priority-client.js'));
const { runAccountingReadiness } = await import(
  resolve(root, 'dist/services/accounting/readiness.js')
);

const config = loadConfig(pilotEnv, process.argv);
const logger = createLogger(config);
const client = new PriorityClient(config, logger);

try {
  const sections = ['forms', 'config', 'attempts'];
  if (args.has('--metadata')) sections.push('metadata');
  const readiness = await runAccountingReadiness(client, config, { sections });

  console.log(
    JSON.stringify(
      {
        mode: 'live-read-only-pilot-check',
        readOnlyEnforced: config.priorityReadOnly,
        nodeVersion: process.version,
        gate1LexicalDecimals: gate1Passed,
        readinessStatus: readiness.status,
        counts: readiness.counts,
        configuredPrograms: Object.keys(config.accounting?.programs ?? {}).sort(),
        forms: readiness.forms,
        ...(args.has('--metadata') ? { metadata: readiness.metadata } : {}),
        warnings: readiness.warnings ?? [],
      },
      null,
      2,
    ),
  );
  if (!gate1Passed || readiness.status !== 'done') process.exitCode = 1;
} finally {
  client.close();
}
