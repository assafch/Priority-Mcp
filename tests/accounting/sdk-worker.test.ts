import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { WebSdkSupervisor } from '../../src/client/web-sdk-supervisor.js';
import {
  type WebSdkLoginConfig,
  type WebSdkModule,
  WebSdkSession,
} from '../../src/client/web-sdk.js';
import {
  buildStrictInputFieldsPayload,
  formatSdkDate,
  resolveInputOptionChoice,
} from '../../src/lib/sdk/dialog.js';
import { SdkBusyError, SdkContractError } from '../../src/lib/sdk/errors.js';
import { WebSdkGateway } from '../../src/lib/sdk/gateway.js';
import { downloadNetfile, driveProcedure } from '../../src/lib/sdk/procedure.js';
import type { SdkProcStep } from '../../src/lib/sdk/types.js';
import { SYNTHETIC_WORLD } from './world.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_WORKER_SCRIPT = resolve(HERE, 'fixtures/fake-sdk-worker.mjs');

const TEST_LOGIN: WebSdkLoginConfig = {
  url: SYNTHETIC_WORLD.wcfUrl,
  tabulaini: 'tabula.ini',
  language: 1,
  profile: { company: SYNTHETIC_WORLD.company },
  appname: 'priority-mcp-test',
  devicename: 'priority-mcp-test',
  appid: 'test',
  appkey: '',
  username: 'synthetic-token',
  password: 'PAT',
};

describe('Strict SDK dialog contracts (CLOSEFNC wildcard replacement, date codes, cancel on drift)', () => {
  it('formats Date8/Date10/Date14 strictly and refuses unknown date codes', () => {
    expect(formatSdkDate('2026-04-09', 'Date8')).toBe('09/04/26');
    expect(formatSdkDate('2026-04-09', 'Date10')).toBe('09/04/2026');
    expect(formatSdkDate('2026-04-09', 'Date14')).toBe('09/04/2026 00:00');
    expect(() => formatSdkDate('2026-04-09', 'DateUnknown')).toThrow(SdkContractError);
  });

  it('replaces CLOSEFNC server wildcard default (*) with a fresh exact ^T\\d+$ op=0 payload', () => {
    const closeFncStep: SdkProcStep = {
      type: 'inputFields',
      input: {
        EditFields: [
          {
            field: 1,
            formName: 'FNCTRANS',
            fieldName: 'FNCNUM',
            value: '*',
            value2: '*',
            op: 0,
            readonly: 0,
          },
        ],
      },
    };

    const payload = buildStrictInputFieldsPayload(closeFncStep, {
      exactEditableFields: [{ formName: 'FNCTRANS', fieldName: 'FNCNUM' }],
      assignments: [
        {
          formName: 'FNCTRANS',
          fieldName: 'FNCNUM',
          value: SYNTHETIC_WORLD.drafts.je1,
          valuePattern: '^T\\d+$',
        },
      ],
    });
    expect(payload.EditFields).toEqual([
      {
        field: 1,
        formName: 'FNCTRANS',
        fieldName: 'FNCNUM',
        op: 0,
        value: SYNTHETIC_WORLD.drafts.je1,
        value2: '',
      },
    ]);
  });

  it('refuses CLOSEFNC dialog if an extra editable field appears or a range operator/wildcard is supplied', () => {
    const driftedStep: SdkProcStep = {
      type: 'inputFields',
      input: {
        EditFields: [
          { field: 1, formName: 'FNCTRANS', fieldName: 'FNCNUM', value: '*', readonly: 0 },
          { field: 2, formName: 'FNCTRANS', fieldName: 'CURDATE', value: '*', readonly: 0 },
        ],
      },
    };
    expect(() =>
      buildStrictInputFieldsPayload(driftedStep, {
        exactEditableFields: [{ formName: 'FNCTRANS', fieldName: 'FNCNUM' }],
        assignments: [
          { formName: 'FNCTRANS', fieldName: 'FNCNUM', value: SYNTHETIC_WORLD.drafts.je1 },
        ],
      }),
    ).toThrow(/DIALOG_SHAPE_MISMATCH|Expected 1 editable/);

    const singleField: SdkProcStep = {
      type: 'inputFields',
      input: {
        EditFields: [
          { field: 1, formName: 'FNCTRANS', fieldName: 'FNCNUM', value: '*', readonly: 0 },
        ],
      },
    };
    // Range operator forbidden
    expect(() =>
      buildStrictInputFieldsPayload(singleField, {
        assignments: [
          {
            formName: 'FNCTRANS',
            fieldName: 'FNCNUM',
            value: SYNTHETIC_WORLD.drafts.je1,
            value2: 'T19999',
            op: 1,
          },
        ],
      }),
    ).toThrow(/Range operators/);

    // Wildcard value forbidden
    expect(() =>
      buildStrictInputFieldsPayload(singleField, {
        assignments: [{ formName: 'FNCTRANS', fieldName: 'FNCNUM', value: 'T100*' }],
      }),
    ).toThrow(/Wildcard/);
  });

  it('cancels procedure cleanly via driveProcedure when an inputFields dialog drifts', async () => {
    const cancelMock = vi.fn(async () => ({}));
    const inputFieldsMock = vi.fn();
    const fakeModule: WebSdkModule = {
      login: vi.fn(async () => ({})),
      formStart: vi.fn(),
      procStart: vi.fn(async () => ({
        type: 'inputFields',
        input: {
          EditFields: [
            { field: 1, formName: 'FNCTRANS', fieldName: 'FNCNUM', value: '*', readonly: 0 },
            { field: 2, formName: 'FNCTRANS', fieldName: 'EXTRA', value: '*', readonly: 0 },
          ],
        },
        proc: {
          message: vi.fn(),
          cancel: cancelMock,
          inputFields: inputFieldsMock,
        },
      })),
    };
    const session = new WebSdkSession(fakeModule, TEST_LOGIN);
    const res = await driveProcedure(session, {
      kind: 'standalone',
      name: 'CLOSEFNC',
      inputDialogs: [
        {
          exactEditableFields: [{ formName: 'FNCTRANS', fieldName: 'FNCNUM' }],
          assignments: [
            { formName: 'FNCTRANS', fieldName: 'FNCNUM', value: SYNTHETIC_WORLD.drafts.je1 },
          ],
        },
      ],
    });
    expect(res.ok).toBe(false);
    expect(res.outcome).toBe('cancelled');
    expect(res.cancelConfirmed).toBe(true);
    expect(cancelMock).toHaveBeenCalledTimes(1);
    expect(inputFieldsMock).not.toHaveBeenCalled();
  });

  it('resolves inputOptions uniquely by HE/EN title', () => {
    const step: SdkProcStep = {
      type: 'inputOptions',
      input: {
        RadioButtons: [
          { index: 1, title: 'ספקים' },
          { index: 2, title: 'לקוחות' },
        ],
      },
    };
    expect(resolveInputOptionChoice(step, { matchTitles: ['Suppliers', 'ספקים'] })).toBe(1);
    expect(() => resolveInputOptionChoice(step, { matchTitles: ['Missing'] })).toThrow(
      SdkContractError,
    );
  });
});

describe('Phase 0a FIFO WebSdkGateway', () => {
  it('serializes concurrent SDK jobs FIFO and rejects queue timeouts pre-dispatch with SDK_BUSY', async () => {
    const gw = new WebSdkGateway();
    const order: string[] = [];

    const first = gw.run('job-1', async () => {
      order.push('start-1');
      await new Promise((r) => setTimeout(r, 80));
      order.push('end-1');
      return 1;
    });

    const second = gw.run('job-2', async () => {
      order.push('start-2');
      order.push('end-2');
      return 2;
    });

    const busy = gw.run('job-3', async () => 3, { queueTimeoutMs: 15 });
    await expect(busy).rejects.toThrow(SdkBusyError);

    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
  });
});

describe('Phase 0b Supervised Child Process WebSdkSupervisor (real fork, hang -> SIGKILL -> fresh worker)', () => {
  it('reuses a healthy child worker across clean jobs, kills a hung SIGTERM-ignoring worker via SIGKILL, and recovers on a fresh PID', async () => {
    const supervisor = new WebSdkSupervisor(TEST_LOGIN, {
      workerScript: FAKE_WORKER_SCRIPT,
      execArgv: [],
      workerEnv: { ...process.env, FAKE_WORKER_IGNORE_SIGTERM: '1' },
      jobTimeoutMs: 150,
      killGraceMs: 80,
      startupTimeoutMs: 5_000,
    });

    try {
      // 1. Two clean jobs share the SAME healthy worker PID
      const ok1 = await supervisor.runJob({
        kind: 'procedure',
        contract: { kind: 'standalone', name: 'CLEAN_1' },
      });
      const pid1 = supervisor.activeWorkerPid;
      expect(ok1.ok).toBe(true);
      expect(pid1).toBeTypeOf('number');

      const ok2 = await supervisor.runJob({
        kind: 'procedure',
        contract: { kind: 'standalone', name: 'CLEAN_2' },
      });
      expect(ok2.ok).toBe(true);
      expect(supervisor.activeWorkerPid).toBe(pid1);
      expect(supervisor.spawnCount).toBe(1);

      // 2. Job hangs inside activateEnd AFTER dispatch (and ignores SIGTERM!) -> escalated to SIGKILL
      const hung = await supervisor.runJob({
        kind: 'procedure',
        contract: { kind: 'standalone', name: 'HANG_AFTER_DISPATCH' },
      });
      expect(hung.ok).toBe(false);
      expect(hung.dispatched).toBe(true);
      expect(hung.poisoned).toBe(true);
      expect(hung.errorCode).toBe('SDK_WORKER_TIMEOUT_AFTER_DISPATCH');
      expect(supervisor.killCount).toBe(1);
      expect(supervisor.activeWorkerPid).toBeUndefined();

      // 3. Next safe job spawns a brand-new worker with a different PID
      const recovered = await supervisor.runJob({
        kind: 'procedure',
        contract: { kind: 'standalone', name: 'CLEAN_AFTER_KILL' },
      });
      const pid2 = supervisor.activeWorkerPid;
      expect(recovered.ok).toBe(true);
      expect(pid2).toBeTypeOf('number');
      expect(pid2).not.toBe(pid1);
      expect(supervisor.spawnCount).toBe(2);

      // 4. Worker crash after dispatch is reported accurately and recovered
      const crashed = await supervisor.runJob({
        kind: 'procedure',
        contract: { kind: 'standalone', name: 'CRASH_AFTER_DISPATCH' },
      });
      expect(crashed.ok).toBe(false);
      expect(crashed.dispatched).toBe(true);
      expect(crashed.errorCode).toBe('SDK_WORKER_CRASHED_AFTER_DISPATCH');

      const afterCrash = await supervisor.runJob({
        kind: 'procedure',
        contract: { kind: 'standalone', name: 'CLEAN_AFTER_CRASH' },
      });
      expect(afterCrash.ok).toBe(true);
      expect(supervisor.spawnCount).toBe(3);

      // 5. Teardown timeout (poisoned result) kills worker before next job
      const poisoned = await supervisor.runJob({
        kind: 'procedure',
        contract: { kind: 'standalone', name: 'POISON_TEARDOWN' },
      });
      expect(poisoned.poisoned).toBe(true);
      expect(supervisor.activeWorkerPid).toBeUndefined();
    } finally {
      await supervisor.close();
    }
  });
});

describe('In-worker Netfile download security', () => {
  it('enforces same-origin HTTPS, attaches session cookies, detects login HTML, and returns SHA-256', async () => {
    const session = new WebSdkSession({ login: vi.fn(), formStart: vi.fn() }, TEST_LOGIN);

    // Foreign host refused
    await expect(
      downloadNetfile('https://evil.example.net/netfiles/report.txt', session, {
        fetchImpl: vi.fn(),
      }),
    ).rejects.toThrow(/NETFILE_ORIGIN_MISMATCH|foreign host/);

    // Insecure HTTP refused
    await expect(
      downloadNetfile('http://erp.example.com/netfiles/report.txt', session, {
        fetchImpl: vi.fn(),
      }),
    ).rejects.toThrow(/non-HTTPS/);

    // Login HTML fallback detected
    await expect(
      downloadNetfile('/netfiles/pcn874.txt', session, {
        fetchImpl: vi.fn(
          async () =>
            new Response('<html><body><input type="password" name="pwd"></body></html>', {
              status: 200,
              headers: { 'content-type': 'text/html' },
            }),
        ),
      }),
    ).rejects.toThrow(/login HTML/);

    // Valid same-origin download passes with cookie header and SHA-256
    let sentCookie: string | null = null;
    const ok = await downloadNetfile('/netfiles/pcn874.txt', session, {
      readCookie: (n) => (n === 'PriUserV2' ? 'synthetic-cookie-val' : undefined),
      fetchImpl: vi.fn(async (_url, init) => {
        sentCookie = (init?.headers as Record<string, string> | undefined)?.Cookie ?? null;
        return new Response('O000000000202604', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      }),
    });
    expect(sentCookie).toBe('PriUserV2=synthetic-cookie-val');
    expect(ok.byteLength).toBe(16);
    expect(ok.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
