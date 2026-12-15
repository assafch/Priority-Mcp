import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import {
  type IncomingMessage,
  type ServerResponse,
  createServer as createHttpServer,
} from 'node:http';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { PriorityClient } from './client/priority-client.js';
import type { Config } from './config.js';
import { ActorUsageTracker } from './lib/actor-quota.js';
import {
  authenticateBearer,
  hasHttpAuth,
  isLoopbackHost,
  isOriginAllowed,
} from './lib/http-auth.js';
import type { ToolRegistryGovernance } from './lib/tool-registry.js';
import type { Logger } from './logger.js';
import { createServer } from './server.js';

const httpRequestId = new AsyncLocalStorage<string | undefined>();

export const SESSION_TTL_MS = 30 * 60_000;
export const MAX_SESSIONS = 100;
const backendPool = new Map<string, { client: PriorityClient; references: number }>();
function acquireBackend(config: Config, logger: Logger) {
  // Only backend configuration belongs in the identity; listening ports and HTTP tokens do not.
  // Hash credentials so pool keys cannot expose them in diagnostics.
  const backend = Object.fromEntries(
    Object.entries(config)
      .filter(([key]) => !key.startsWith('mcp') && key !== 'logLevel')
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  const key = createHash('sha256').update(JSON.stringify(backend)).digest('hex');
  let shared = backendPool.get(key);
  if (!shared) {
    shared = { client: new PriorityClient(config, logger), references: 0 };
    backendPool.set(key, shared);
  }
  shared.references++;
  let released = false;
  return {
    client: shared.client,
    release: () => {
      if (released) return;
      released = true;
      if (--shared.references === 0) {
        backendPool.delete(key);
        shared.client.close();
      }
    },
  };
}
export interface HttpOptions {
  client?: PriorityClient;
  now?: () => number;
  usage?: ActorUsageTracker;
  createMcpServer?: (
    config: Config,
    logger: Logger,
    client: PriorityClient,
    governance?: ToolRegistryGovernance,
  ) => McpServer;
}
interface Session {
  transport: StreamableHTTPServerTransport;
  server?: McpServer;
  actor: string;
  lastUsed: number;
  active: number;
  closing?: Promise<void>;
}
function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>,
) {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}
async function readJsonBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 4 * 1024 * 1024) throw new Error('Request body too large');
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : undefined;
}

/** Start a closeable, bounded HTTP runtime. No Priority request is made during startup. */
export async function startHttpServer(config: Config, logger: Logger, options: HttpOptions = {}) {
  const authOpts = {
    singleToken: config.mcpHttpAuthToken,
    actorTokens: config.mcpHttpActorTokens,
    defaultActor: config.priorityDefaultActor,
  };
  if (!isLoopbackHost(config.mcpHttpHost) && !hasHttpAuth(authOpts)) {
    throw new Error(
      'Non-loopback HTTP binding requires MCP_HTTP_AUTH_TOKEN or MCP_HTTP_ACTOR_TOKENS (bearer token).',
    );
  }
  const shared = options.client
    ? { client: options.client, release: () => {} }
    : acquireBackend(config, logger);
  const now = options.now ?? Date.now;
  const usage = options.usage ?? new ActorUsageTracker(now);
  const sessions = new Map<string, Session>();
  const records = new Set<Session>(); // Includes pending initializes so concurrent init cannot exceed the cap.
  const origins = new Set(config.mcpHttpAllowedOrigins ?? []);
  let stopping = false;
  function forget(record: Session) {
    records.delete(record);
    if (record.transport.sessionId) sessions.delete(record.transport.sessionId);
  }
  async function dispose(record: Session) {
    if (record.closing) return record.closing;
    forget(record);
    record.closing = (async () => {
      try {
        if (record.server) await record.server.close();
      } finally {
        await record.transport.close();
      }
    })();
    return record.closing;
  }
  async function cleanupSessions() {
    await Promise.all(
      [...records]
        .filter((record) => !record.active && now() - record.lastUsed >= SESSION_TTL_MS)
        .map(dispose),
    );
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (stopping) {
      sendJson(res, 503, { error: 'Server shutting down' });
      return;
    }
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      sendJson(res, 400, { error: 'Bad request URL' });
      return;
    }
    if (pathname === '/health') {
      sendJson(res, 200, { status: 'ok', server: 'priority-mcp-server' });
      return;
    }
    if (pathname !== '/mcp' && pathname !== '/usage') {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    if (!isOriginAllowed(req.headers.origin, origins)) {
      sendJson(res, 403, { error: 'Forbidden origin' });
      return;
    }
    const auth = authenticateBearer(req.headers.authorization, authOpts);
    if (!auth.authorized) {
      sendJson(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      return;
    }
    if (pathname === '/usage') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'GET' });
        return;
      }
      sendJson(res, 200, usage.snapshot());
      return;
    }
    const rawReqId = req.headers['x-request-id'];
    const reqId =
      typeof rawReqId === 'string' && rawReqId.trim() ? rawReqId.trim().slice(0, 128) : undefined;
    await cleanupSessions();
    const sid = req.headers['mcp-session-id'];
    const record = typeof sid === 'string' ? sessions.get(sid) : undefined;
    if (sid && !record) {
      sendJson(res, 404, { error: 'Unknown session id' });
      return;
    }
    if (record && record.actor !== auth.actor) {
      sendJson(res, 403, { error: 'Session actor mismatch' });
      return;
    }
    if (!['POST', 'GET', 'DELETE'].includes(req.method ?? '')) {
      sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST, GET, DELETE' });
      return;
    }
    let body: unknown;
    if (req.method === 'POST') {
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: 'Invalid or oversized JSON body' });
        return;
      }
    }
    if (record) {
      record.active++;
      record.lastUsed = now();
      try {
        await httpRequestId.run(reqId, () => record.transport.handleRequest(req, res, body));
      } finally {
        record.active--;
        record.lastUsed = now();
        if (req.method === 'DELETE') await dispose(record);
      }
      return;
    }
    if (req.method !== 'POST' || !isInitializeRequest(body)) {
      sendJson(res, 400, { error: 'Send an initialize request without a session id first.' });
      return;
    }
    if (records.size >= MAX_SESSIONS) {
      sendJson(res, 503, { error: 'Session limit reached' }, { 'Retry-After': '60' });
      return;
    }
    const fresh: Session = {
      transport: new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        enableJsonResponse: true,
        onsessioninitialized: (sid) => {
          sessions.set(sid, fresh);
        },
      }),
      actor: auth.actor,
      lastUsed: now(),
      active: 1,
    };
    records.add(fresh);
    try {
      const governance: ToolRegistryGovernance = {
        actor: auth.actor,
        usage,
        requestIdProvider: () => httpRequestId.getStore(),
      };
      fresh.server = (options.createMcpServer ?? createServer)(
        config,
        logger,
        shared.client,
        governance,
      );
      await fresh.server.connect(fresh.transport);
      if (stopping) {
        await dispose(fresh);
        sendJson(res, 503, { error: 'Server shutting down' });
        return;
      }
      // Protocol.connect installs its own close handler: preserve it when adding ownership cleanup.
      const protocolClose = fresh.transport.onclose;
      fresh.transport.onclose = () => {
        forget(fresh);
        protocolClose?.();
      };
      await httpRequestId.run(reqId, () => fresh.transport.handleRequest(req, res, body));
      if (!fresh.transport.sessionId || res.statusCode >= 400) await dispose(fresh);
    } catch (err) {
      await dispose(fresh);
      throw err;
    } finally {
      fresh.active--;
      fresh.lastUsed = now();
    }
  }
  const httpServer = createHttpServer((req, res) => {
    handle(req, res).catch(() => {
      // Deliberately exclude request/backend errors: their URLs or payloads may contain credentials.
      logger.error('Error handling HTTP request');
      sendJson(res, 500, { error: 'Internal server error' });
    });
  });
  const timer = setInterval(() => {
    cleanupSessions().catch(() => logger.error('Session cleanup failed'));
  }, 60_000);
  timer.unref();
  let closePromise: Promise<void> | undefined;
  function close() {
    if (closePromise) return closePromise;
    stopping = true;
    clearInterval(timer);
    closePromise = (async () => {
      try {
        await Promise.allSettled([...records].map(dispose));
        await new Promise<void>((resolve, reject) => {
          httpServer.close((err) => (err ? reject(err) : resolve()));
          httpServer.closeAllConnections();
        });
      } finally {
        shared.release();
      }
    })();
    return closePromise;
  }
  try {
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(config.mcpHttpPort, config.mcpHttpHost, () => {
        httpServer.off('error', reject);
        resolve();
      });
    });
  } catch (err) {
    clearInterval(timer);
    shared.release();
    throw err;
  }
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('HTTP listener has no TCP address');
  const host = address.address.includes(':') ? `[${address.address}]` : address.address;
  const url = `http://${host}:${address.port}`;
  logger.info(
    {
      host: config.mcpHttpHost,
      port: address.port,
      authRequired: hasHttpAuth(authOpts),
      actorTokensConfigured: Object.keys(config.mcpHttpActorTokens ?? {}).length,
    },
    'Priority MCP server running on HTTP',
  );
  return {
    httpServer,
    url,
    close,
    cleanupSessions,
    get sessionCount() {
      return records.size;
    },
    get usageSnapshot() {
      return usage.snapshot();
    },
  };
}
