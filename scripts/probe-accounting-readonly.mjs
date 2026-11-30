#!/usr/bin/env node
/**
 * Strictly read-only live accounting readiness probe CLI (`npm run probe:accounting`).
 *
 * Hard safety guarantees:
 *  - Forces `PRIORITY_READ_ONLY=true` and `PRIORITY_ACCOUNTING_MODE=read` regardless of `.env`.
 *  - NEVER calls POST/PATCH/DELETE and NEVER invokes `procStart`.
 *  - Outputs a sanitized JSON readiness report (no credentials, cookies, URLs, or tenant rows).
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = resolve(root, '.env');
if (existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envFile);
}

// Enforce strictly read-only accounting probe mode regardless of shell/.env values.
const probeEnv = {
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
const { runPeriodStatus } = await import(resolve(root, 'dist/services/accounting/periods.js'));

const includeMetadata = process.argv.includes('--metadata');
const includePeriods = !process.argv.includes('--no-periods');

const config = loadConfig(probeEnv, process.argv);
const logger = createLogger(config);
const client = new PriorityClient(config, logger);

try {
  const sections = ['forms', 'config', 'attempts'];
  if (includeMetadata) sections.push('metadata');

  const readiness = await runAccountingReadiness(client, config, { sections });
  const today = new Date().toISOString().slice(0, 10);
  const periods = includePeriods ? await runPeriodStatus(client, { dates: [today] }) : undefined;

  const summary = {
    probeMode: 'read-only',
    readOnlyEnforced: config.priorityReadOnly,
    readiness: {
      status: readiness.status,
      counts: readiness.counts,
      warnings: readiness.warnings ?? [],
      config: readiness.config,
      forms: readiness.forms,
      ...(includeMetadata ? { metadata: readiness.metadata } : {}),
    },
    ...(periods
      ? {
          periods: {
            status: periods.status,
            counts: periods.counts,
            todayCheck: periods.dateChecks,
            warnings: periods.warnings ?? [],
          },
        }
      : {}),
  };

  console.log(JSON.stringify(summary, null, 2));
  if (readiness.status !== 'done') process.exitCode = 1;
} finally {
  client.close();
}
