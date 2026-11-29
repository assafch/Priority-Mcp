/**
 * In-memory Priority OData v4 engine backing `--demo` / `PRIORITY_DEMO=1` sandbox mode.
 *
 * Implements Priority's OData semantics faithfully without any network traffic:
 *  - Service document (`/`), full `$metadata`, `GetMetadataFor(entity='X')` (CSDL XML),
 *    `GetTenantDetails()`, and `GetLoginName()`
 *  - `$filter` (and/or/not, parentheses, eq/ne/gt/ge/lt/le, contains/startswith/endswith,
 *    ISO datetimeoffset comparisons, numbers, strings, null)
 *  - `$select`, `$orderby`, `$top`, `$skip`
 *  - `$expand` with nested `$select`, `$filter`, `$orderby`, `$top`, and nested `$expand`
 *  - Single-key, composite-key, and subform-row GET / POST / PATCH / DELETE mutations
 */

import {
  DEMO_COMPANY,
  DEMO_ENVIRONMENT,
  DEMO_SERVICE_ROOT,
  type DemoDataset,
  type DemoEntityDef,
  type DemoRow,
  createDemoDataset,
} from './demo-data.js';

// ------------------------------------------------------------------ CSDL XML ---

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderEntityTypeXml(def: DemoEntityDef): string {
  const keyXml = def.key.length
    ? `<Key>${def.key.map((k) => `<PropertyRef Name="${xmlEscape(k)}"/>`).join('')}</Key>`
    : '';
  const titleXml = def.title
    ? `<Annotation Term="Priority.OData.Description" String="${xmlEscape(def.title)}"/>`
    : '';
  const propsXml = def.fields
    .map((f) => {
      const anns: string[] = [];
      if (f.title) {
        anns.push(`<Annotation Term="Priority.OData.Description" String="${xmlEscape(f.title)}"/>`);
      }
      if (f.mandatory) {
        anns.push('<Annotation Term="Priority.OData.Mandatory" Bool="true"/>');
      }
      if (!anns.length) {
        return `<Property Name="${xmlEscape(f.name)}" Type="${xmlEscape(f.type)}"/>`;
      }
      return `<Property Name="${xmlEscape(f.name)}" Type="${xmlEscape(f.type)}">${anns.join('')}</Property>`;
    })
    .join('');
  const navsXml = (def.subforms ?? [])
    .map(
      (s) =>
        `<NavigationProperty Name="${xmlEscape(s.name)}" Type="Collection(Priority.OData.${xmlEscape(s.targetType)})"/>`,
    )
    .join('');
  return `<EntityType Name="${xmlEscape(def.name)}">${titleXml}${keyXml}${propsXml}${navsXml}</EntityType>`;
}

function renderCsdlXml(entities: DemoEntityDef[]): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">',
    '<edmx:DataServices>',
    '<Schema Namespace="Priority.OData" xmlns="http://docs.oasis-open.org/odata/ns/edm">',
    entities.map(renderEntityTypeXml).join(''),
    '</Schema>',
    '</edmx:DataServices>',
    '</edmx:Edmx>',
  ].join('');
}

// ------------------------------------------------------------ OData $filter ---

type TokenKind = 'ident' | 'string' | 'number' | 'date' | 'lparen' | 'rparen' | 'comma';
interface Token {
  kind: TokenKind;
  value: string;
}

const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/;

function tokenizeFilter(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen', value: '(' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', value: ')' });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', value: ',' });
      i++;
      continue;
    }
    if (ch === "'") {
      i++;
      let out = '';
      while (i < input.length) {
        if (input[i] === "'") {
          if (input[i + 1] === "'") {
            out += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        out += input[i++];
      }
      tokens.push({ kind: 'string', value: out });
      continue;
    }
    const dateMatch = ISO_DATE_RE.exec(input.slice(i));
    if (dateMatch && (i === 0 || /[\s,(]/.test(input[i - 1]))) {
      const after = input[i + dateMatch[0].length];
      if (!after || /[\s,)]/.test(after)) {
        tokens.push({ kind: 'date', value: dateMatch[0] });
        i += dateMatch[0].length;
        continue;
      }
    }
    const numMatch = /^-?\d+(?:\.\d+)?/.exec(input.slice(i));
    if (numMatch) {
      tokens.push({ kind: 'number', value: numMatch[0] });
      i += numMatch[0].length;
      continue;
    }
    const identMatch = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(input.slice(i));
    if (identMatch) {
      tokens.push({ kind: 'ident', value: identMatch[0] });
      i += identMatch[0].length;
      continue;
    }
    // Skip unexpected punctuation gracefully
    i++;
  }
  return tokens;
}

type FilterPred = (row: DemoRow) => boolean;

function parseDateMs(val: unknown): number | null {
  if (typeof val !== 'string') return null;
  const t = val.trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(t)) return null;
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(t) ? `${t}T00:00:00Z` : t;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

function compareValues(left: unknown, right: unknown, op: string): boolean {
  const normNull = (v: unknown) => (v === undefined || v === '' ? null : v);
  const a = normNull(left);
  const b = normNull(right);

  if (op === 'eq') {
    if (a === null && b === null) return true;
    if (a === null || b === null) return false;
    const da = parseDateMs(a);
    const db = parseDateMs(b);
    if (da !== null && db !== null) return da === db;
    if (typeof a === 'number' && typeof b === 'number') return a === b;
    return String(a) === String(b);
  }
  if (op === 'ne') return !compareValues(left, right, 'eq');

  if (a === null || b === null) return false;
  const da = parseDateMs(a);
  const db = parseDateMs(b);
  let cmp: number;
  if (da !== null && db !== null) {
    cmp = da - db;
  } else if (typeof a === 'number' && typeof b === 'number') {
    cmp = a - b;
  } else if (
    typeof a === 'string' &&
    typeof b === 'string' &&
    !Number.isNaN(Number(a)) &&
    !Number.isNaN(Number(b)) &&
    a.trim() !== '' &&
    b.trim() !== ''
  ) {
    cmp = Number(a) - Number(b);
  } else {
    cmp = String(a).localeCompare(String(b));
  }
  if (op === 'gt') return cmp > 0;
  if (op === 'ge') return cmp >= 0;
  if (op === 'lt') return cmp < 0;
  if (op === 'le') return cmp <= 0;
  return false;
}

function compileFilter(expr: string): FilterPred {
  const tokens = tokenizeFilter(expr);
  if (!tokens.length) return () => true;
  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseValue(row: DemoRow): unknown {
    const tok = consume();
    if (!tok) return null;
    if (tok.kind === 'string') return tok.value;
    if (tok.kind === 'number') return Number(tok.value);
    if (tok.kind === 'date') return tok.value;
    if (tok.kind === 'ident') {
      const low = tok.value.toLowerCase();
      if (low === 'null') return null;
      if (low === 'true') return true;
      if (low === 'false') return false;
      if (low === 'tolower' && peek()?.kind === 'lparen') {
        consume();
        const inner = parseValue(row);
        if (peek()?.kind === 'rparen') consume();
        return inner == null ? '' : String(inner).toLowerCase();
      }
      return row[tok.value];
    }
    return null;
  }

  function parseValueExpr(): (row: DemoRow) => unknown {
    const start = pos;
    const tok = consume();
    if (!tok) return () => null;
    if (tok.kind === 'string') return () => tok.value;
    if (tok.kind === 'number') {
      const n = Number(tok.value);
      return () => n;
    }
    if (tok.kind === 'date') return () => tok.value;
    if (tok.kind === 'ident') {
      const low = tok.value.toLowerCase();
      if (low === 'null') return () => null;
      if (low === 'true') return () => true;
      if (low === 'false') return () => false;
      if (low === 'tolower' && peek()?.kind === 'lparen') {
        consume();
        const inner = parseValueExpr();
        if (peek()?.kind === 'rparen') consume();
        return (row) => {
          const v = inner(row);
          return v == null ? '' : String(v).toLowerCase();
        };
      }
      const field = tok.value;
      return (row) => row[field];
    }
    pos = start + 1;
    return (row) => parseValue(row);
  }

  function parsePrimary(): FilterPred {
    const tok = peek();
    if (!tok) return () => true;
    if (tok.kind === 'lparen') {
      consume();
      const inner = parseOr();
      if (peek()?.kind === 'rparen') consume();
      return inner;
    }
    if (tok.kind === 'ident' && tok.value.toLowerCase() === 'not') {
      consume();
      const inner = parsePrimary();
      return (row) => !inner(row);
    }
    if (
      tok.kind === 'ident' &&
      ['contains', 'startswith', 'endswith'].includes(tok.value.toLowerCase()) &&
      tokens[pos + 1]?.kind === 'lparen'
    ) {
      const fn = consume().value.toLowerCase();
      consume(); // '('
      const leftExpr = parseValueExpr();
      if (peek()?.kind === 'comma') consume();
      const rightExpr = parseValueExpr();
      if (peek()?.kind === 'rparen') consume();
      return (row) => {
        const hay = leftExpr(row);
        const needle = rightExpr(row);
        if (hay == null || needle == null) return false;
        const h = String(hay).toLowerCase();
        const n = String(needle).toLowerCase();
        if (fn === 'contains') return h.includes(n);
        if (fn === 'startswith') return h.startsWith(n);
        return h.endsWith(n);
      };
    }

    const leftExpr = parseValueExpr();
    const opTok = peek();
    if (
      opTok &&
      opTok.kind === 'ident' &&
      ['eq', 'ne', 'gt', 'ge', 'lt', 'le'].includes(opTok.value.toLowerCase())
    ) {
      const op = consume().value.toLowerCase();
      const rightExpr = parseValueExpr();
      return (row) => compareValues(leftExpr(row), rightExpr(row), op);
    }
    return (row) => Boolean(leftExpr(row));
  }

  function parseAnd(): FilterPred {
    let left = parsePrimary();
    while (peek()?.kind === 'ident' && peek()?.value.toLowerCase() === 'and') {
      consume();
      const right = parsePrimary();
      const prev = left;
      left = (row) => prev(row) && right(row);
    }
    return left;
  }

  function parseOr(): FilterPred {
    let left = parseAnd();
    while (peek()?.kind === 'ident' && peek()?.value.toLowerCase() === 'or') {
      consume();
      const right = parseAnd();
      const prev = left;
      left = (row) => prev(row) || right(row);
    }
    return left;
  }

  return parseOr();
}

// ------------------------------------------------------------ OData $expand ---

interface ExpandSpec {
  name: string;
  select?: string[];
  filter?: string;
  orderby?: string;
  top?: number;
  skip?: number;
  expand?: ExpandSpec[];
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inQuote = false;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "'") {
      if (inQuote && input[i + 1] === "'") {
        i++;
        continue;
      }
      inQuote = !inQuote;
      continue;
    }
    if (inQuote) continue;
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === delimiter && depth === 0) {
      const chunk = input.slice(start, i).trim();
      if (chunk) parts.push(chunk);
      start = i + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseExpandParam(raw: string): ExpandSpec[] {
  const specs: ExpandSpec[] = [];
  for (const item of splitTopLevel(raw, ',')) {
    const open = item.indexOf('(');
    if (open === -1) {
      specs.push({ name: item.trim() });
      continue;
    }
    const name = item.slice(0, open).trim();
    const inner = item.endsWith(')') ? item.slice(open + 1, -1) : item.slice(open + 1);
    const spec: ExpandSpec = { name };
    for (const clause of splitTopLevel(inner, ';')) {
      const eq = clause.indexOf('=');
      if (eq === -1) continue;
      const k = clause.slice(0, eq).trim().toLowerCase();
      const v = clause.slice(eq + 1).trim();
      if (k === '$select') {
        spec.select = v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      } else if (k === '$filter') {
        spec.filter = v;
      } else if (k === '$orderby') {
        spec.orderby = v;
      } else if (k === '$top') {
        const n = Number(v);
        if (Number.isFinite(n) && n >= 0) spec.top = n;
      } else if (k === '$skip') {
        const n = Number(v);
        if (Number.isFinite(n) && n >= 0) spec.skip = n;
      } else if (k === '$expand') {
        spec.expand = parseExpandParam(v);
      }
    }
    specs.push(spec);
  }
  return specs;
}

// -------------------------------------------------- Query projection helpers ---

function applyOrderBy(rows: DemoRow[], orderby: string): DemoRow[] {
  const clauses = orderby
    .split(',')
    .map((part) => {
      const [field, dir] = part.trim().split(/\s+/);
      return field ? { field, desc: dir?.toLowerCase() === 'desc' } : null;
    })
    .filter((c): c is { field: string; desc: boolean } => c !== null);
  if (!clauses.length) return rows;

  return [...rows].sort((a, b) => {
    for (const { field, desc } of clauses) {
      const va = a[field];
      const vb = b[field];
      if (va == null && vb == null) continue;
      if (va == null) return desc ? 1 : -1;
      if (vb == null) return desc ? -1 : 1;
      let cmp = 0;
      const da = parseDateMs(va);
      const db = parseDateMs(vb);
      if (da !== null && db !== null) cmp = da - db;
      else if (typeof va === 'number' && typeof vb === 'number') cmp = va - vb;
      else cmp = String(va).localeCompare(String(vb));
      if (cmp !== 0) return desc ? -cmp : cmp;
    }
    return 0;
  });
}

function projectRow(row: DemoRow, select?: string[], expands?: ExpandSpec[]): DemoRow {
  const expandMap = new Map((expands ?? []).map((spec) => [spec.name, spec]));
  const out: DemoRow = {};

  if (select?.length) {
    for (const field of select) {
      if (field in row) out[field] = structuredClone(row[field]);
    }
  } else {
    for (const [k, v] of Object.entries(row)) {
      if (k.endsWith('_SUBFORM')) continue;
      out[k] = structuredClone(v);
    }
  }

  for (const [subName, spec] of expandMap) {
    const rawSub = row[subName];
    if (Array.isArray(rawSub)) {
      let subRows = rawSub.map((item) => structuredClone(item) as DemoRow);
      if (spec.filter) subRows = subRows.filter(compileFilter(spec.filter));
      if (spec.orderby) subRows = applyOrderBy(subRows, spec.orderby);
      if (spec.skip !== undefined) subRows = subRows.slice(spec.skip);
      if (spec.top !== undefined) subRows = subRows.slice(0, spec.top);
      out[subName] = subRows.map((sub) => projectRow(sub, spec.select, spec.expand));
    } else if (rawSub && typeof rawSub === 'object') {
      out[subName] = projectRow(rawSub as DemoRow, spec.select, spec.expand);
    } else {
      out[subName] = [];
    }
  }

  return out;
}

function queryCollection(rows: DemoRow[], params: URLSearchParams): DemoRow[] {
  let result = rows;
  const filter = params.get('$filter');
  if (filter) result = result.filter(compileFilter(filter));
  const orderby = params.get('$orderby');
  if (orderby) result = applyOrderBy(result, orderby);
  const skipRaw = params.get('$skip');
  if (skipRaw !== null) {
    const skip = Number(skipRaw);
    if (Number.isFinite(skip) && skip > 0) result = result.slice(skip);
  }
  const topRaw = params.get('$top');
  if (topRaw !== null) {
    const top = Number(topRaw);
    if (Number.isFinite(top) && top >= 0) result = result.slice(0, top);
  }
  const selectRaw = params.get('$select');
  const select = selectRaw
    ? selectRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const expandRaw = params.get('$expand');
  const expands = expandRaw ? parseExpandParam(expandRaw) : undefined;
  return result.map((row) => projectRow(row, select, expands));
}

// ------------------------------------------------------------ Key predicates ---

type ParsedKey =
  | { kind: 'positional'; value: string | number }
  | { kind: 'named'; fields: Record<string, string | number> };

function parseKeyLiteral(raw: string): string | number {
  const trimmed = raw.trim();
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return decodeURIComponent(trimmed.slice(1, -1)).replace(/''/g, "'");
  }
  const num = Number(trimmed);
  if (trimmed !== '' && Number.isFinite(num)) return num;
  return decodeURIComponent(trimmed);
}

function parseKeyPredicate(rawInner: string): ParsedKey {
  const parts = splitTopLevel(rawInner, ',');
  if (parts.length === 1 && !parts[0].includes('=')) {
    return { kind: 'positional', value: parseKeyLiteral(parts[0]) };
  }
  const fields: Record<string, string | number> = {};
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = parseKeyLiteral(part.slice(eq + 1));
    fields[k] = v;
  }
  return { kind: 'named', fields };
}

function findRowIndex(
  rows: DemoRow[],
  keyFields: string[],
  predicate: ParsedKey,
): { index: number; arityMismatch?: boolean } {
  if (predicate.kind === 'positional') {
    if (keyFields.length > 1) return { index: -1, arityMismatch: true };
    const keyField = keyFields[0];
    if (!keyField) return { index: -1 };
    const idx = rows.findIndex((r) => String(r[keyField] ?? '') === String(predicate.value));
    return { index: idx };
  }
  const idx = rows.findIndex((r) =>
    Object.entries(predicate.fields).every(([k, v]) => String(r[k] ?? '') === String(v)),
  );
  return { index: idx };
}

interface ParsedSegment {
  name: string;
  key?: ParsedKey;
}

function parseSegment(raw: string): ParsedSegment {
  const open = raw.indexOf('(');
  if (open === -1 || !raw.endsWith(')')) return { name: raw };
  return {
    name: raw.slice(0, open),
    key: parseKeyPredicate(raw.slice(open + 1, -1)),
  };
}

// ------------------------------------------------------ Synthetic write keys ---

function assignGeneratedKey(dataset: DemoDataset, form: string, body: DemoRow): void {
  const next = () => {
    const n = (dataset.counters[form] ?? 10000) + 1;
    dataset.counters[form] = n;
    return n;
  };
  if (form === 'ORDERS' && !body.ORDNAME) body.ORDNAME = `SO${next()}`;
  else if (form === 'CUSTOMERS' && !body.CUSTNAME) body.CUSTNAME = `C${next()}`;
  else if (form === 'OBLIGO' && body.CUST === undefined) body.CUST = next();
  else if (form === 'IMPFILES' && !body.IMPFNUM) body.IMPFNUM = `IM${next()}`;
  else if (form === 'PORDERS' && !body.ORDNAME) body.ORDNAME = `PO${next()}`;
  else if (form === 'PINVOICES') {
    if (!body.IVNUM) body.IVNUM = `T${next()}`;
    if (!body.DEBIT) body.DEBIT = 'D';
    if (!body.IVTYPE) body.IVTYPE = 'P';
  } else if (form === 'AINVOICES') {
    if (!body.IVNUM) body.IVNUM = `T${next()}`;
    if (!body.DEBIT) body.DEBIT = 'D';
    if (!body.IVTYPE) body.IVTYPE = 'A';
  } else if (form === 'DOCUMENTS_P') {
    if (!body.DOCNO) body.DOCNO = `GR${next()}`;
    if (!body.TYPE) body.TYPE = 'P';
    if (!body.STATDES) body.STATDES = 'טיוטא';
  } else if (form === 'DOCUMENTS_J') {
    if (!body.DOCNO) body.DOCNO = `BD${next()}`;
    if (!body.TYPE) body.TYPE = 'J';
    if (!body.STATDES) body.STATDES = 'טיוטא';
  }
}

// ------------------------------------------------------------ HTTP responses ---

function jsonRes(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: status === 204 ? {} : { 'content-type': 'application/json; charset=utf-8' },
  });
}

function xmlRes(xml: string, status = 200): Response {
  return new Response(xml, {
    status,
    headers: { 'content-type': 'application/xml; charset=utf-8' },
  });
}

function emptyRes(status: number): Response {
  return new Response(null, { status });
}

function notFoundEntity(): Response {
  return jsonRes({ error: { message: 'The specified entity was not found' } }, 404);
}

// ------------------------------------------------------ Demo fetch factory ---

/**
 * Create a self-contained, stateful `fetch` implementation backed by an in-memory Priority
 * demo dataset. Never performs network I/O.
 */
export function createDemoFetch(dataset: DemoDataset = createDemoDataset()): typeof fetch {
  const rootPrefix = `${DEMO_SERVICE_ROOT.replace(/\/+$/, '')}/`;

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();

    if (!rawUrl.startsWith(rootPrefix) && rawUrl !== DEMO_SERVICE_ROOT) {
      return jsonRes(
        {
          error: {
            message: `Demo sandbox refused external URL: ${rawUrl}`,
          },
        },
        403,
      );
    }

    const url = new URL(rawUrl);
    const relative = rawUrl.startsWith(rootPrefix)
      ? rawUrl.slice(rootPrefix.length).split('?')[0]
      : '';

    // 1. Service document (GET /)
    if (!relative) {
      return jsonRes({
        '@odata.context': `${rootPrefix}$metadata`,
        value: Object.keys(dataset.forms).map((name) => ({
          name,
          kind: 'EntitySet',
          url: name,
        })),
      });
    }

    // 2. Full $metadata
    if (relative === '$metadata') {
      return xmlRes(renderCsdlXml(Object.values(dataset.schemas)));
    }

    // 3. OData metadata/identity functions
    const metaFor = /^GetMetadataFor\(entity='([^']+)'\)$/.exec(relative);
    if (metaFor) {
      const entityName = decodeURIComponent(metaFor[1]).replace(/''/g, "'");
      const def = dataset.schemas[entityName];
      if (!def) return emptyRes(404);
      const included: DemoEntityDef[] = [def];
      const seen = new Set<string>([def.name]);
      const queue = [...(def.subforms ?? [])];
      while (queue.length) {
        const sub = queue.shift();
        if (!sub || seen.has(sub.targetType)) continue;
        seen.add(sub.targetType);
        const subDef = dataset.schemas[sub.targetType];
        if (subDef) {
          included.push(subDef);
          queue.push(...(subDef.subforms ?? []));
        }
      }
      return xmlRes(renderCsdlXml(included));
    }

    if (relative === 'GetTenantDetails()') {
      return jsonRes({
        userName: 'demo-user',
        company: DEMO_COMPANY,
        tabini: DEMO_ENVIRONMENT,
        tenantID: 'priority-mcp-demo-sandbox',
        hosting: 'sandbox-in-memory',
      });
    }

    if (relative === 'GetLoginName()') {
      return jsonRes({ value: 'demo-user' });
    }

    // Parse request JSON body for writes
    let bodyObj: DemoRow | undefined;
    if (init?.body !== undefined && init.body !== null) {
      try {
        bodyObj = JSON.parse(String(init.body)) as DemoRow;
      } catch {
        return jsonRes({ error: { message: 'Invalid JSON request body' } }, 400);
      }
    }

    // 4. Entity / subform paths
    const segments = relative.split('/').filter(Boolean).map(parseSegment);
    const parentSeg = segments[0];
    const formName = parentSeg.name;
    const collection = dataset.forms[formName];
    if (!collection) {
      // Exact Priority behavior: unknown form returns 404 with empty body.
      return emptyRes(404);
    }

    const schema = dataset.schemas[formName];
    const keyFields = schema?.key ?? [];

    // 4a. Collection-level operation: /<FORM>
    if (segments.length === 1 && !parentSeg.key) {
      if (method === 'GET') {
        const rows = queryCollection(collection, url.searchParams);
        return jsonRes({
          '@odata.context': `${rootPrefix}$metadata#${formName}`,
          value: rows,
        });
      }
      if (method === 'POST') {
        const created: DemoRow = structuredClone(bodyObj ?? {});
        assignGeneratedKey(dataset, formName, created);
        collection.push(created);
        return jsonRes(structuredClone(created), 201);
      }
      return emptyRes(405);
    }

    // Locate parent record by key
    if (!parentSeg.key) return emptyRes(400);
    const found = findRowIndex(collection, keyFields, parentSeg.key);
    if (found.arityMismatch) return emptyRes(404);
    if (found.index === -1) return notFoundEntity();
    const parentRow = collection[found.index];

    // 4b. Single-entity operation: /<FORM>(<key>)
    if (segments.length === 1) {
      if (method === 'GET') {
        const selectRaw = url.searchParams.get('$select');
        const select = selectRaw
          ? selectRaw
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const expandRaw = url.searchParams.get('$expand');
        const expands = expandRaw ? parseExpandParam(expandRaw) : undefined;
        return jsonRes(projectRow(parentRow, select, expands));
      }
      if (method === 'PATCH') {
        Object.assign(parentRow, structuredClone(bodyObj ?? {}));
        return jsonRes(structuredClone(parentRow), 200);
      }
      if (method === 'DELETE') {
        collection.splice(found.index, 1);
        return emptyRes(204);
      }
      return emptyRes(405);
    }

    // 4c. Subform operation: /<FORM>(<key>)/<SUBFORM>[ (<subKey>) ]
    const subSeg = segments[1];
    const subName = subSeg.name;
    const subVal = parentRow[subName];
    if (subVal !== undefined && !Array.isArray(subVal)) {
      if (method === 'GET') return jsonRes(structuredClone(subVal));
      if (method === 'PATCH' && typeof subVal === 'object' && subVal !== null) {
        Object.assign(subVal as DemoRow, structuredClone(bodyObj ?? {}));
        return jsonRes(structuredClone(subVal));
      }
      return emptyRes(405);
    }
    const subRows: DemoRow[] = Array.isArray(subVal) ? (subVal as DemoRow[]) : [];
    if (!Array.isArray(subVal)) parentRow[subName] = subRows;
    const subSchema = dataset.schemas[subName];
    const subKeyFields = subSchema?.key ?? ['KLINE'];

    if (!subSeg.key) {
      if (method === 'GET') {
        return jsonRes({
          '@odata.context': `${rootPrefix}$metadata#${formName}/${subName}`,
          value: queryCollection(subRows, url.searchParams),
        });
      }
      if (method === 'POST') {
        const created: DemoRow = structuredClone(bodyObj ?? {});
        if (created.KLINE === undefined) {
          const maxLine = subRows.reduce((m, r) => Math.max(m, Number(r.KLINE) || 0), 0);
          created.KLINE = maxLine + 1;
        }
        subRows.push(created);
        return jsonRes(structuredClone(created), 201);
      }
      return emptyRes(405);
    }

    const subFound = findRowIndex(subRows, subKeyFields, subSeg.key);
    if (subFound.index === -1) return notFoundEntity();
    if (method === 'GET') {
      return jsonRes(structuredClone(subRows[subFound.index]));
    }
    if (method === 'PATCH') {
      Object.assign(subRows[subFound.index], structuredClone(bodyObj ?? {}));
      return jsonRes(structuredClone(subRows[subFound.index]));
    }
    if (method === 'DELETE') {
      subRows.splice(subFound.index, 1);
      return emptyRes(204);
    }
    return emptyRes(405);
  }) as typeof fetch;
}
