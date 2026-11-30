#!/usr/bin/env node
/**
 * Generic structural zero-PII / zero-tenant-leak scanner for Git staged blobs or tracked files.
 *
 * Privacy guarantee:
 *  - Contains ZERO real tenant literals and ZERO hashes of low-entropy values.
 *  - Prints ONLY ruleId, file path, and line number — NEVER echoes matched secret/PII text.
 *  - Optional local/private HMAC denylist is loaded ONLY from an external file outside the repo
 *    via PRIVACY_HMAC_KEY + PRIVACY_DENYLIST_FILE.
 */
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.svg',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
]);

const SKIP_PATHS = new Set(['package-lock.json']);

const ALLOWED_EMAIL_DOMAINS = [
  '.example',
  '.example.com',
  '.example.org',
  '.example.net',
  '.example.invalid',
  '.invalid',
  '.test',
  '.local',
  '.localhost',
  'example.com',
  'example.org',
  'example.net',
  'example.invalid',
  'example.test',
  'users.noreply.github.com',
];

const ALLOWED_INI_NAMES = new Set([
  'tabula.ini',
  'example.ini',
  'demo.ini',
  'test.ini',
  'sample.ini',
  'your-env.ini',
  'myenv.ini',
  'env.ini',
  'custom.ini',
  'offline.ini',
  'placeholder.ini',
  'real.ini',
  'live.ini',
  'api.ini',
  'ignored.ini',
]);

const ALLOWED_PRIORITY_HOSTS = [
  'example.com',
  'example.org',
  'example.net',
  'example.invalid',
  'priority.example.com',
  'erp.example.com',
  'your-server.com',
  'your-priority-server.com',
  'fixture.invalid',
  'p.test',
  'srv',
  'localhost',
  '127.0.0.1',
];

const ALLOWED_PRIORITY_HOST_SUFFIXES = [
  '.example',
  '.example.com',
  '.example.org',
  '.example.net',
  '.example.invalid',
  '.invalid',
  '.test',
  '.fixture',
  '.local',
  '.localhost',
];

// Well-known synthetic / non-identifying 9-digit numbers allowed in docs and tests.
const ALLOWED_NINE_DIGIT_PLACEHOLDERS = new Set([
  '000000000',
  '111111111',
  '123456789',
  '999999999',
  '510000003',
  '510000011',
  '510000029',
]);

export function isValidIsraeliId(digits) {
  if (!/^\d{9}$/.test(digits)) return false;
  if (ALLOWED_NINE_DIGIT_PLACEHOLDERS.has(digits)) return false;
  // Exclude obvious synthetic sequences like 000000000 or repeated identical digits.
  if (/^(\d)\1{8}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    let n = Number(digits[i]) * ((i % 2) + 1);
    if (n > 9) n -= 9;
    sum += n;
  }
  return sum % 10 === 0;
}

export function isValidLuhn(digits) {
  if (!/^\d{13,19}$/.test(digits)) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  let doubleNext = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (doubleNext) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    doubleNext = !doubleNext;
  }
  return sum % 10 === 0;
}

function isKnownCardPrefix(digits) {
  // Visa (4), Mastercard (51-55, 2221-2720), Amex (34, 37), Diners (36, 38), Discover (6011, 65)
  if (
    digits.startsWith('4') &&
    (digits.length === 13 || digits.length === 16 || digits.length === 19)
  ) {
    return true;
  }
  const p2 = Number(digits.slice(0, 2));
  const p4 = Number(digits.slice(0, 4));
  if (digits.length === 16 && ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720))) return true;
  if (digits.length === 15 && (p2 === 34 || p2 === 37)) return true;
  if (digits.length === 14 && (p2 === 36 || p2 === 38)) return true;
  if (digits.length === 16 && (p4 === 6011 || p2 === 65)) return true;
  return false;
}

export function isValidIban(raw) {
  const iban = raw.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  // Require at least 8 digits so ordinary uppercase identifiers like "IL26ABC..." do not trigger.
  const digitCount = (iban.match(/\d/g) ?? []).length;
  if (digitCount < 8) return false;
  const rearranged = `${iban.slice(4)}${iban.slice(0, 4)}`;
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i++) {
    const code = rearranged.charCodeAt(i);
    const expanded = code >= 65 && code <= 90 ? String(code - 55) : rearranged[i];
    for (let j = 0; j < expanded.length; j++) {
      remainder = (remainder * 10 + Number(expanded[j])) % 97;
    }
  }
  return remainder === 1;
}

function isAllowedEmailDomain(domain) {
  const lower = domain.toLowerCase();
  return ALLOWED_EMAIL_DOMAINS.some((allowed) =>
    allowed.startsWith('.') ? lower.endsWith(allowed) : lower === allowed,
  );
}

function isAllowedPriorityHost(host) {
  const lower = host.toLowerCase().replace(/:\d+$/, '');
  if (lower.startsWith('<') || lower.startsWith('{') || lower.includes('${')) return true;
  if (ALLOWED_PRIORITY_HOSTS.includes(lower)) return true;
  return ALLOWED_PRIORITY_HOST_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function loadExternalHmacDenylist(env = process.env, repoRoot = REPO_ROOT) {
  const key = env.PRIVACY_HMAC_KEY?.trim();
  const file = env.PRIVACY_DENYLIST_FILE?.trim();
  if (!key && !file) return null;
  if (!key || !file) {
    throw new Error(
      'Both PRIVACY_HMAC_KEY and PRIVACY_DENYLIST_FILE must be set together for external HMAC denylist scanning.',
    );
  }
  const resolved = isAbsolute(file) ? file : resolve(file);
  if (!existsSync(resolved)) {
    throw new Error('PRIVACY_DENYLIST_FILE does not exist.');
  }
  const realFile = realpathSync(resolved);
  const realRoot = realpathSync(repoRoot);
  const rel = relative(realRoot, realFile);
  if (!rel.startsWith('..') && !isAbsolute(rel)) {
    throw new Error('PRIVACY_DENYLIST_FILE must reside outside the Git repository.');
  }
  const hashes = new Set(
    readFileSync(realFile, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter((line) => /^[0-9a-f]{64}$/.test(line)),
  );
  return { key, hashes };
}

/**
 * Scan one text payload and return findings without ever including the matched value.
 * @returns {Array<{ ruleId: string, file: string, line: number }>}
 */
export function scanContent(file, content, options = {}) {
  const findings = [];
  const seen = new Set();
  const add = (ruleId, line) => {
    const k = `${ruleId}:${line}`;
    if (!seen.has(k)) {
      seen.add(k);
      findings.push({ ruleId, file, line });
    }
  };

  const lines = content.split(/\r?\n/);
  const hmacDeny = options.hmacDenylist ?? null;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i];

    // 1. Private home directory paths (/Users/<name>, /home/<name>, C:\Users\<name>)
    const homeRegex = /(?:^|[\s'"`(=,:])(?:\/Users\/|\/home\/|C:\\Users\\)([A-Za-z0-9._-]+)/g;
    for (const match of line.matchAll(homeRegex)) {
      const user = match[1].toLowerCase();
      if (user !== 'example' && user !== 'placeholder' && user !== 'runner') {
        add('PRIVATE_HOME_PATH', lineNo);
      }
    }

    // 2. Non-placeholder emails (require alphabetic TLD >= 2 chars so npm versions like pkg@3.0.39 do not match)
    const emailRegex =
      /(?:^|[\s'"`(<,:;=])([A-Za-z0-9._%+-]{1,64})@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
    for (const match of line.matchAll(emailRegex)) {
      const domain = match[2];
      // Skip JS/OData annotation properties like "SUBFORM@odata.nextLink" or "field@Priority.OData.Description"
      if (/^odata\./i.test(domain) || /^priority\.odata\./i.test(domain)) continue;
      if (!isAllowedEmailDomain(domain)) {
        add('NON_EXAMPLE_EMAIL', lineNo);
      }
    }

    // 3. Israeli 9-digit check-digit IDs (ח.פ / ע.מ / ת״ז)
    // Require non-alphanumeric boundary so doc numbers like IN999227354 or timestamps do not trigger.
    const idRegex = /(?<![A-Za-z0-9_.-])(\d{9})(?![A-Za-z0-9_.-])/g;
    for (const match of line.matchAll(idRegex)) {
      const digits = match[1];
      if (/^[0235]/.test(digits) && isValidIsraeliId(digits)) {
        add('ISRAELI_TAX_OR_ID', lineNo);
      }
    }

    // 4. IBAN (ISO 13616 MOD-97 verified)
    const ibanRegex = /\b([A-Z]{2}\d{2}[A-Z0-9]{11,30})\b/g;
    for (const match of line.matchAll(ibanRegex)) {
      if (isValidIban(match[1])) {
        add('IBAN_NUMBER', lineNo);
      }
    }

    // 5. Payment card numbers (known IIN prefix + Luhn check)
    const cardRegex = /(?<![A-Za-z0-9])((?:\d{4}[ -]?){3,4}\d{1,4})(?![A-Za-z0-9])/g;
    for (const match of line.matchAll(cardRegex)) {
      const digits = match[1].replace(/[ -]/g, '');
      if (isKnownCardPrefix(digits) && isValidLuhn(digits)) {
        add('LUHN_CARD_NUMBER', lineNo);
      }
    }

    // 6. Non-placeholder Priority .ini segments
    const iniRegex = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{2,40}\.ini)(?![A-Za-z0-9_-])/gi;
    for (const match of line.matchAll(iniRegex)) {
      const ini = match[1].toLowerCase();
      if (!ALLOWED_INI_NAMES.has(ini)) {
        add('NON_PLACEHOLDER_INI', lineNo);
      }
    }

    // 7. Non-placeholder Priority ERP URLs (/odata/Priority/ or /wcf/service.svc)
    const priorityUrlRegex =
      /https?:\/\/([^/\s'"`<>)]+)\/(?:odata\/Priority\/|wcf\/service\.svc)/gi;
    for (const match of line.matchAll(priorityUrlRegex)) {
      if (!isAllowedPriorityHost(match[1])) {
        add('NON_PLACEHOLDER_PRIORITY_URL', lineNo);
      }
    }

    // 8. Real credentials / cookies / private keys
    if (
      /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/.test(line) ||
      /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16})\b/.test(line) ||
      /\bPriUserV2=(?!(?:demo|test|fake|synthetic|placeholder|example|cookie)[-_a-z0-9]*\b|<)[A-Za-z0-9%+/=._-]{16,}/i.test(
        line,
      )
    ) {
      add('PRIVATE_CREDENTIAL_OR_COOKIE', lineNo);
    }

    // 9. Optional out-of-repo HMAC denylist check (never stores real values or hashes in Git)
    if (hmacDeny && hmacDeny.hashes.size > 0) {
      const tokens = line.split(/[\s"'`<>()[\]{},;:=|\\/]+/).filter((t) => t.length >= 3);
      for (const token of tokens) {
        const digest = createHmac('sha256', hmacDeny.key)
          .update(token.normalize('NFC').toLowerCase())
          .digest('hex');
        if (hmacDeny.hashes.has(digest)) {
          add('EXTERNAL_HMAC_DENYLIST', lineNo);
        }
      }
    }
  }

  return findings;
}

function shouldScanPath(relPath) {
  const normalized = relPath.replace(/\\/g, '/');
  if (SKIP_PATHS.has(normalized)) return false;
  const lower = normalized.toLowerCase();
  for (const ext of BINARY_EXTENSIONS) {
    if (lower.endsWith(ext)) return false;
  }
  return true;
}

function getStagedFiles(cwd) {
  const out = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], {
    cwd,
    encoding: 'utf8',
  });
  return out.split('\0').filter(Boolean);
}

function getTrackedFiles(cwd) {
  const out = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd, encoding: 'utf8' },
  );
  return out.split('\0').filter(Boolean);
}

function readStagedBlob(cwd, relPath) {
  const buf = execFileSync('git', ['show', `:${relPath}`], { cwd, maxBuffer: 64 * 1024 * 1024 });
  if (buf.includes(0)) return null; // binary
  return buf.toString('utf8');
}

function readWorkingFile(cwd, relPath) {
  const full = resolve(cwd, relPath);
  if (!existsSync(full)) return null;
  const buf = readFileSync(full);
  if (buf.includes(0)) return null; // binary
  return buf.toString('utf8');
}

export function runPrivacyCheck(options = {}) {
  const cwd = options.cwd ?? REPO_ROOT;
  const staged = Boolean(options.staged);
  const hmacDenylist =
    options.hmacDenylist !== undefined
      ? options.hmacDenylist
      : loadExternalHmacDenylist(options.env ?? process.env, cwd);
  const files = (staged ? getStagedFiles(cwd) : getTrackedFiles(cwd)).filter(shouldScanPath);
  const findings = [];
  for (const file of files) {
    const content = staged ? readStagedBlob(cwd, file) : readWorkingFile(cwd, file);
    if (content === null) continue;
    findings.push(...scanContent(file, content, { hmacDenylist }));
  }
  return { filesScanned: files.length, findings };
}

function main() {
  const staged = process.argv.includes('--staged');
  const result = runPrivacyCheck({ staged });
  if (result.findings.length > 0) {
    console.error(
      `[privacy-check] FAILED: ${result.findings.length} finding(s) across ${result.filesScanned} file(s). Values are intentionally withheld:`,
    );
    for (const f of result.findings) {
      console.error(`  - ${f.ruleId} at ${f.file}:${f.line}`);
    }
    process.exit(1);
  }
  console.info(
    `[privacy-check] OK: scanned ${result.filesScanned} ${staged ? 'staged ' : ''}file(s), 0 findings.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
