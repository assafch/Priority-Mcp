import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createLogger } from '../../src/logger.js';
import { createServer } from '../../src/server.js';

const SNAPSHOT_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  'baseline-golden.snapshot.json',
);

interface ToolFingerprint {
  name: string;
  annotations: Record<string, unknown> | null;
  inputSchemaHash: string;
  outputSchemaHash: string | null;
}

interface ProfileSnapshot {
  toolCount: number;
  tools: ToolFingerprint[];
  promptNames: string[];
  resourceUris: string[];
}

interface GoldenSnapshot {
  fullReadOnly: ProfileSnapshot;
  fullWritable: ProfileSnapshot;
  operationsReadOnly: ProfileSnapshot;
  demoSandbox: ProfileSnapshot;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

function sha256(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
}

async function captureSurface(
  env: NodeJS.ProcessEnv,
  argv: readonly string[] = ['node', 'index.js'],
): Promise<ProfileSnapshot> {
  const config = loadConfig(
    {
      PRIORITY_SERVICE_ROOT: 'https://example.invalid/odata/Priority/tabula.ini/democo',
      PRIORITY_PAT: 'synthetic-baseline-token',
      LOG_LEVEL: 'error',
      ...env,
    },
    argv,
  );
  const logger = createLogger(config);
  const server = createServer(config, logger);
  const client = new Client({ name: 'golden-baseline', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const [{ tools }, { prompts }, { resources }] = await Promise.all([
      client.listTools(),
      client.listPrompts(),
      client.listResources(),
    ]);
    const sortedTools: ToolFingerprint[] = [...tools]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((tool) => ({
        name: tool.name,
        annotations: (tool.annotations as Record<string, unknown> | undefined) ?? null,
        inputSchemaHash: sha256(tool.inputSchema ?? null),
        outputSchemaHash: tool.outputSchema ? sha256(tool.outputSchema) : null,
      }));
    return {
      toolCount: sortedTools.length,
      tools: sortedTools,
      promptNames: prompts.map((p) => p.name).sort(),
      resourceUris: resources.map((r) => r.uri).sort(),
    };
  } finally {
    await client.close();
    await server.close();
  }
}

async function captureMatrix(extraEnv: NodeJS.ProcessEnv = {}): Promise<GoldenSnapshot> {
  return {
    fullReadOnly: await captureSurface({
      PRIORITY_TOOL_PROFILE: 'full',
      PRIORITY_READ_ONLY: 'true',
      ...extraEnv,
    }),
    fullWritable: await captureSurface({
      PRIORITY_TOOL_PROFILE: 'full',
      PRIORITY_READ_ONLY: 'false',
      ...extraEnv,
    }),
    operationsReadOnly: await captureSurface({
      PRIORITY_TOOL_PROFILE: 'operations',
      PRIORITY_READ_ONLY: 'true',
      ...extraEnv,
    }),
    demoSandbox: await captureSurface(extraEnv, ['node', 'index.js', '--demo']),
  };
}

describe('Golden baseline surface (zero drift when PRIORITY_ACCOUNTING_MODE is off)', () => {
  it('matches the committed origin/main baseline across full, operations, read-only, writable, and --demo', async () => {
    const actual = await captureMatrix();

    if (process.env.UPDATE_GOLDEN_BASELINE === '1') {
      writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(actual, null, 2)}\n`, 'utf8');
    }

    const expected = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8')) as GoldenSnapshot;
    expect(actual.fullReadOnly.toolCount).toBe(128);
    expect(actual).toEqual(expected);
  });

  it('produces an identical tool surface when PRIORITY_ACCOUNTING_MODE=off is set explicitly', async () => {
    const expected = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8')) as GoldenSnapshot;
    const explicitOff = await captureMatrix({ PRIORITY_ACCOUNTING_MODE: 'off' });
    expect(explicitOff).toEqual(expected);
  });
});
