import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Who the listener authenticated the request as, if anyone.
 *
 * This is deliberately not request metadata: `admit` decides it from a credential the caller
 * presents, and the runtime refuses a service admission that has no authenticated service caller.
 */
export type TenantCaller =
  | { authenticated: true; kind: "service"; principalId: string }
  | { authenticated: false };

export const unauthenticatedTenantCaller: TenantCaller = { authenticated: false };

/** Admission boundary for the public shared identity-runtime listener. */
export interface TenantRuntimeSecurity {
  admit(request: Request): boolean | Promise<boolean>;
  /**
   * The authenticated principal, when the boundary can establish one. Absent means the boundary
   * authenticates nobody (the private-network default), so every request is unauthenticated.
   */
  caller?(request: Request): TenantCaller | Promise<TenantCaller>;
  /**
   * True when this boundary authenticates a bearer credential. Such a boundary must not serve it
   * in plaintext over a network: a captured credential is the identity. Absent means it does not.
   */
  readonly requiresConfidentialTransport?: boolean;
}

/** The deployment default for a listener already restricted to a private network. */
export const privateTenantRuntimeSecurity: TenantRuntimeSecurity = {
  admit: () => true,
};

/** Optional bearer admission seam retained from the per-agent runtime wrappers. */
export function uuidBearerTenantSecurity(token: string): TenantRuntimeSecurity {
  return {
    admit: (request) => request.headers.get("authorization") === "Bearer " + token,
    // It authenticates a bearer credential, so it is bound by the same transport rule as a
    // service principal: the credential must not cross a network in plaintext.
    requiresConfidentialTransport: true,
  };
}

/** A configured service principal: its own credential, never shared with a model agent. */
export interface ServicePrincipal {
  principalId: string;
}

export interface ServicePrincipalTenantSecurityOptions {
  /**
   * Explicit principal/token configuration. A principal without a token is refused here, so a
   * service tenant can never be reachable through a boundary that does not authenticate it.
   */
  requiredPrincipals?: readonly ServicePrincipal[];
}

/**
 * Bearer admission that establishes a *service principal*.
 *
 * The token is the principal; the request body is not. A caller that presents a configured token is
 * reported as an authenticated service caller, which the runtime binds to the service tenant's own
 * admission before any lease, session or Mesh enrollment exists. A caller that presents no token, or
 * a token that belongs to another principal, is reported as unauthenticated and therefore can never
 * join a service tenant.
 */
export function servicePrincipalTenantSecurity(
  tokens: ReadonlyMap<string, string>,
  options: ServicePrincipalTenantSecurityOptions = {},
): TenantRuntimeSecurity {
  for (const principal of options.requiredPrincipals ?? []) {
    if (!tokens.get(principal.principalId)) {
      throw new Error("service principal is not configured: " + principal.principalId);
    }
  }
  // Precompute per-principal digests once at construction so requests never re-hash configured tokens.
  const expectedDigests: Array<readonly [principalId: string, tokenDigest: Buffer]> = [];
  const seenTokens = new Set<string>();
  for (const [principalId, token] of tokens) {
    if (!principalId || !token) throw new Error("service principal and token are required");
    if (seenTokens.has(token)) throw new Error("service principal token must be unique per principal");
    seenTokens.add(token);
    expectedDigests.push([principalId, digest(token)]);
  }
  const principalFor = (request: Request): string | undefined => {
    const header = request.headers.get("authorization");
    if (!header?.startsWith("Bearer ")) return undefined;
    const presented = header.slice("Bearer ".length);
    const presentedDigest = digest(presented);
    // Compare against every configured principal so neither the timing nor the result depends on
    // how many principals exist (or on their order).
    let match: string | undefined;
    for (const [principalId, expectedDigest] of expectedDigests) {
      if (timingSafeEqual(expectedDigest, presentedDigest) && match === undefined) match = principalId;
    }
    return match;
  };
  return {
    // A bearer credential is only confidential over TLS or loopback; the listener enforces that
    // before it binds. No configured principal means no bearer is authenticated here.
    requiresConfidentialTransport: expectedDigests.length > 0,
    // The listener's network placement is unchanged: it still admits agent traffic as before.
    // What changes is that a service join now needs a principal this boundary can name, and the
    // runtime refuses it otherwise. Rejecting every request here would silently break agent
    // admission, which is not this finding's scope.
    admit: () => true,
    caller: (request) => {
      const principalId = principalFor(request);
      return principalId ? { authenticated: true, kind: "service", principalId } : unauthenticatedTenantCaller;
    },
  };
}

/**
 * Operator configuration for service principals: `[{"principalId":"...","token":"..."}]`.
 *
 * A malformed value, duplicate principal, or duplicate token is a startup failure rather than a
 * silently broken or shadowed set, because an operator must learn at boot if a principal cannot
 * authenticate. Tokens are returned only; they are never logged.
 */
export function parseServicePrincipals(value: string | undefined): Map<string, string> {
  const tokens = new Map<string, string>();
  const seenTokens = new Set<string>();
  if (!value || !value.trim()) return tokens;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("IDENTITY_RUNTIME_SERVICE_PRINCIPALS must be a JSON array of service principals");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("IDENTITY_RUNTIME_SERVICE_PRINCIPALS must be a JSON array of service principals");
  }
  for (const entry of parsed) {
    const record = entry as { principalId?: unknown; token?: unknown } | null;
    if (typeof record?.principalId !== "string" || !record.principalId
      || typeof record.token !== "string" || !record.token) {
      throw new Error("IDENTITY_RUNTIME_SERVICE_PRINCIPALS entries need principalId and token");
    }
    if (tokens.has(record.principalId)) {
      throw new Error("IDENTITY_RUNTIME_SERVICE_PRINCIPALS repeats a principal");
    }
    if (seenTokens.has(record.token)) {
      throw new Error("IDENTITY_RUNTIME_SERVICE_PRINCIPALS repeats a token");
    }
    seenTokens.add(record.token);
    tokens.set(record.principalId, record.token);
  }
  return tokens;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}
