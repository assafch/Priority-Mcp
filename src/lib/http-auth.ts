import { timingSafeEqual } from 'node:crypto';

/**
 * HTTP-transport access controls. These back the /mcp endpoint's defenses against the audit's
 * critical finding (an unauthenticated ERP proxy bound to all interfaces):
 *  - loopback-by-default binding + a fail-safe refusal to bind a public interface without a token,
 *  - a constant-time bearer-token check,
 *  - an Origin allowlist so a browser (DNS-rebinding) can't drive the endpoint.
 */

/** True for loopback hosts — the only interfaces safe to bind without an auth token. */
export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

/**
 * Constant-time equality between two UTF-8 strings (guards length first).
 */
function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Constant-time bearer-token check. When no token is configured (`expected` empty) the server
 * is loopback-only and every request is allowed. Otherwise the Authorization header must be
 * exactly `Bearer <token>`.
 */
export function isAuthorized(
  authHeader: string | undefined,
  expected: string | undefined,
): boolean {
  if (!expected) return true;
  const prefix = 'Bearer ';
  if (!authHeader || !authHeader.startsWith(prefix)) return false;
  return constantTimeEqual(authHeader.slice(prefix.length), expected);
}

export interface BearerAuthOptions {
  singleToken?: string;
  actorTokens?: Readonly<Record<string, string>>;
  defaultActor?: string;
}

export type BearerAuthResult = { authorized: true; actor: string } | { authorized: false };

/** True when any HTTP bearer authentication token (single or per-actor) is configured. */
export function hasHttpAuth(opts: BearerAuthOptions): boolean {
  return Boolean(
    opts.singleToken || (opts.actorTokens && Object.keys(opts.actorTokens).length > 0),
  );
}

/**
 * Authenticate a Bearer token and resolve its verified actor identity.
 * Iterates all configured actor tokens without short-circuiting to avoid timing leaks.
 */
export function authenticateBearer(
  authHeader: string | undefined,
  opts: BearerAuthOptions,
): BearerAuthResult {
  const fallbackActor = opts.defaultActor?.trim() || 'local';
  const actorEntries = Object.entries(opts.actorTokens ?? {});
  const hasAny = Boolean(opts.singleToken) || actorEntries.length > 0;
  if (!hasAny) {
    return { authorized: true, actor: fallbackActor };
  }

  const prefix = 'Bearer ';
  if (!authHeader || !authHeader.startsWith(prefix)) {
    return { authorized: false };
  }
  const provided = authHeader.slice(prefix.length);

  let matchedActor: string | null = null;
  for (const [actor, token] of actorEntries) {
    if (constantTimeEqual(provided, token)) {
      matchedActor = actor;
    }
  }
  if (matchedActor) {
    return { authorized: true, actor: matchedActor };
  }
  if (opts.singleToken && constantTimeEqual(provided, opts.singleToken)) {
    return { authorized: true, actor: fallbackActor };
  }
  return { authorized: false };
}

/**
 * DNS-rebinding defense: a request with no Origin header (native MCP clients like Claude Desktop)
 * is allowed; a request carrying a browser Origin is allowed only if it is in the allowlist.
 */
export function isOriginAllowed(origin: string | undefined, allowed: ReadonlySet<string>): boolean {
  if (!origin) return true;
  return allowed.has(origin);
}
