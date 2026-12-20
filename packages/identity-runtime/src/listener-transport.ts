import { readFileSync } from "node:fs";

/**
 * TLS material for the identity-runtime listener.
 *
 * The listener itself does not decide confidentiality; the deployment does, by giving it a
 * certificate and key. Absent material means plaintext, which is only acceptable where the
 * network already is the boundary and no bearer credential crosses it.
 */
export interface ListenerTls {
  cert: string;
  key: string;
}

/**
 * Whether a bind address stays on this machine.
 *
 * A loopback listener never puts a bearer credential on a wire, so it does not need TLS. Anything
 * else — including `0.0.0.0` and `::`, which listen on every interface — does.
 */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (host === "localhost") return true;
  if (host === "::1") return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const octets = ipv4.slice(1).map(Number);
  // An out-of-range octet is not a loopback address, it is not an address at all.
  if (octets.some((octet) => octet > 255)) return false;
  return octets[0] === 127;
}

/**
 * Refuses a listener that would carry service bearer credentials in plaintext over a network.
 *
 * Bearer admission makes the credential the identity, so a network observer who captures one can
 * replay it and receive that service's session. In-process Request tests cannot prove transport
 * confidentiality: only the transport itself can. A listener that authenticates service principals
 * therefore either terminates TLS itself or stays on loopback.
 */
export function assertConfidentialServiceTransport(input: {
  hostname: string;
  /** True when the listener's security policy authenticates service bearer credentials. */
  bearerServiceAdmission: boolean;
  tls?: ListenerTls;
}): void {
  if (!input.bearerServiceAdmission || input.tls) return;
  if (isLoopbackHostname(input.hostname)) return;
  throw new Error(
    "service admission requires a confidential transport: configure "
      + "IDENTITY_RUNTIME_TLS_CERT_FILE and IDENTITY_RUNTIME_TLS_KEY_FILE, or bind the listener to loopback",
  );
}

/**
 * Operator TLS configuration.
 *
 * Both files or neither: a half-configured pair would silently fall back to plaintext, which is
 * exactly the failure this guard exists to prevent. Material that cannot be read or is empty is a
 * startup failure for the same reason — never a quiet downgrade.
 */
export function resolveListenerTls(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): ListenerTls | undefined {
  const certFile = env.IDENTITY_RUNTIME_TLS_CERT_FILE;
  const keyFile = env.IDENTITY_RUNTIME_TLS_KEY_FILE;
  if (!certFile && !keyFile) return undefined;
  if (!certFile || !keyFile) {
    throw new Error("IDENTITY_RUNTIME_TLS_CERT_FILE and IDENTITY_RUNTIME_TLS_KEY_FILE must be set together");
  }
  const read = (path: string): string => {
    try {
      return readFile(path);
    } catch {
      // The path is operator configuration, not a secret; the contents never reach the error.
      throw new Error("identity runtime TLS material could not be read: " + path);
    }
  };
  const cert = read(certFile);
  const key = read(keyFile);
  if (!cert.trim()) throw new Error("identity runtime TLS material is empty: " + certFile);
  if (!key.trim()) throw new Error("identity runtime TLS material is empty: " + keyFile);
  return { cert, key };
}

/** The scheme the listener actually serves, for logs and clients. */
export function listenerScheme(tls: ListenerTls | undefined): "http" | "https" {
  return tls ? "https" : "http";
}

/**
 * The bind address when the operator did not choose one.
 *
 * A listener that authenticates bearer service credentials must not default to every interface
 * with plaintext: that is precisely the replayable-credential exposure the guard refuses. Such a
 * listener therefore defaults to loopback, and an operator who wants a routable address says so
 * (and configures TLS). A listener that authenticates no bearer keeps the historical `0.0.0.0`,
 * because its admission never depended on transport confidentiality.
 */
export function defaultListenerHost(security: { requiresConfidentialTransport?: boolean }): string {
  return security.requiresConfidentialTransport === true ? "127.0.0.1" : "0.0.0.0";
}
