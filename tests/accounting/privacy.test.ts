import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isValidIban,
  isValidIsraeliId,
  isValidLuhn,
  runPrivacyCheck,
  scanContent,
} from '../../scripts/check-privacy.mjs';

describe('zero-PII privacy scanner (scripts/check-privacy.mjs)', () => {
  it('passes cleanly on the entire tracked repository tree', () => {
    const result = runPrivacyCheck({ staged: false, hmacDenylist: null });
    expect(result.filesScanned).toBeGreaterThan(50);
    expect(result.findings).toEqual([]);
  });

  it('allows standard placeholder values', () => {
    const clean = [
      'url = https://erp.example.com/odata/Priority/tabula.ini/democo',
      'wcf = https://priority.example.com/wcf/service.svc',
      'email = finance@acme.example.com',
      'placeholderId = 000000000',
      'pkg = priority-web-sdk@3.0.39',
      'odata = OBLIGO_FNCITEMS_SUBFORM@odata.nextLink',
    ].join('\n');
    expect(scanContent('synthetic.ts', clean)).toEqual([]);
  });

  it('catches every structural leak category without ever including the matched value', () => {
    // Construct synthetic leak strings dynamically so this test file itself stays clean.
    const synthUser = ['al', 'ice'].join('');
    const homePath = `/${['Use', 'rs'].join('')}/${synthUser}/finance/books`;
    const synthEmail = `${['ap', 'team'].join('-')}@${['acme', 'corp'].join('')}.${['co', 'il'].join('.')}`;
    // Synthetic check-digit-valid 9-digit number constructed dynamically (not a real entity)
    const idPrefix = ['51', '23', '45', '67'].join('');
    let sum = 0;
    for (let i = 0; i < 8; i++) {
      let n = Number(idPrefix[i]) * ((i % 2) + 1);
      if (n > 9) n -= 9;
      sum += n;
    }
    const synthId = `${idPrefix}${(10 - (sum % 10)) % 10}`;
    expect(isValidIsraeliId(synthId)).toBe(true);
    // Synthetic MOD-97-valid IBAN constructed dynamically
    const synthIban = ['DE', '89', '3704', '0044', '0532', '0130', '00'].join('');
    expect(isValidIban(synthIban)).toBe(true);
    // Synthetic Luhn-valid Visa-prefix 16-digit sequence constructed dynamically
    const synthCard = ['4111', '1111', '1111', '1111'].join('-');
    expect(isValidLuhn(synthCard.replace(/-/g, ''))).toBe(true);
    const synthIni = `${['my', 'tenant'].join('')}.ini`;
    const synthUrl = `https://${['live', 'erp'].join('-')}.${['acme', 'host'].join('')}.${['net'].join('')}/odata/Priority/tabula.ini/co1`;
    const synthCookie = `PriUserV2=${['A', 'B', 'C', 'D', '1', '2', '3', '4', '5', '6', '7', '8', '9', '0', 'Z', 'Y', 'X'].join('')}`;

    const payload = [
      homePath,
      synthEmail,
      `taxId = "${synthId}"`,
      `iban = "${synthIban}"`,
      `card = "${synthCard}"`,
      `ini = "${synthIni}"`,
      `url = "${synthUrl}"`,
      `cookie = "${synthCookie}"`,
    ].join('\n');

    const findings = scanContent('fixture.txt', payload);
    const rules = new Set(findings.map((f) => f.ruleId));
    expect(rules).toEqual(
      new Set([
        'PRIVATE_HOME_PATH',
        'NON_EXAMPLE_EMAIL',
        'ISRAELI_TAX_OR_ID',
        'IBAN_NUMBER',
        'LUHN_CARD_NUMBER',
        'NON_PLACEHOLDER_INI',
        'NON_PLACEHOLDER_PRIORITY_URL',
        'PRIVATE_CREDENTIAL_OR_COOKIE',
      ]),
    );

    const serialized = JSON.stringify(findings);
    for (const secret of [
      synthUser,
      synthEmail,
      synthId,
      synthIban,
      synthCard,
      synthIni,
      synthUrl,
      synthCookie,
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('supports optional out-of-repo HMAC denylist and rejects denylist files inside the repo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'privacy-hmac-'));
    try {
      const key = 'unit-test-hmac-key';
      const token = ['sec', 'ret', 'code', '99'].join('');
      const digest = createHmac('sha256', key).update(token).digest('hex');
      const denyFile = join(dir, 'denylist.hmac');
      writeFileSync(denyFile, `${digest}\n`, 'utf8');

      const hits = scanContent('note.txt', `value=${token}`, {
        hmacDenylist: { key, hashes: new Set([digest]) },
      });
      expect(hits).toEqual([{ ruleId: 'EXTERNAL_HMAC_DENYLIST', file: 'note.txt', line: 1 }]);
      expect(JSON.stringify(hits)).not.toContain(token);

      // Must refuse if PRIVACY_DENYLIST_FILE points inside the git repository.
      expect(() =>
        runPrivacyCheck({
          staged: false,
          env: {
            PRIVACY_HMAC_KEY: key,
            PRIVACY_DENYLIST_FILE: join(process.cwd(), 'package.json'),
          },
        }),
      ).toThrow(/outside the Git repository/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
