import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  assertConfidentialServiceTransport,
  defaultListenerHost,
  isLoopbackHostname,
  listenerScheme,
  resolveListenerTls,
} from "../src/listener-transport.ts";
import { startTenantIdentityRuntimeHttp } from "../src/tenant-http.ts";
import {
  privateTenantRuntimeSecurity,
  servicePrincipalTenantSecurity,
  uuidBearerTenantSecurity,
} from "../src/tenant-security.ts";
import type { TenantIdentityRuntime } from "../src/tenant-runtime.ts";

const material = { cert: "fixture-cert", key: "fixture-key" };
/** A bearer service boundary authenticates a credential, so it needs a confidential transport. */
const bearer = servicePrincipalTenantSecurity(new Map([["poller-principal", "poller-token"]]));
const runtime = {} as unknown as TenantIdentityRuntime;

describe("listener transport confidentiality", () => {
  test("LT-01 loopback hosts are recognised and routable ones are not", () => {
    for (const host of ["127.0.0.1", "127.10.0.4", "::1", "[::1]", "localhost", "LOCALHOST"]) {
      expect(isLoopbackHostname(host)).toBe(true);
    }
    for (const host of ["0.0.0.0", "192.0.2.10", "::", "identity.example", "127.0.0.256"]) {
      expect(isLoopbackHostname(host)).toBe(false);
    }
  });

  test("LT-02 a bearer service boundary on a routable address needs TLS", () => {
    expect(() => assertConfidentialServiceTransport({
      hostname: "0.0.0.0",
      bearerServiceAdmission: true,
    })).toThrow("service admission requires a confidential transport");
    expect(() => assertConfidentialServiceTransport({
      hostname: "192.0.2.10",
      bearerServiceAdmission: true,
    })).toThrow("service admission requires a confidential transport");
  });

  test("LT-03 TLS or a loopback listener satisfies the requirement", () => {
    expect(() => assertConfidentialServiceTransport({
      hostname: "0.0.0.0",
      bearerServiceAdmission: true,
      tls: material,
    })).not.toThrow();
    expect(() => assertConfidentialServiceTransport({
      hostname: "127.0.0.1",
      bearerServiceAdmission: true,
    })).not.toThrow();
  });

  test("LT-04 a boundary that authenticates no bearer is unchanged", () => {
    expect(() => assertConfidentialServiceTransport({
      hostname: "0.0.0.0",
      bearerServiceAdmission: false,
    })).not.toThrow();
    expect(() => assertConfidentialServiceTransport({
      hostname: "192.0.2.10",
      bearerServiceAdmission: false,
    })).not.toThrow();
  });

  test("LT-05 the bearer service boundary declares that it needs one", () => {
    expect(bearer.requiresConfidentialTransport).toBe(true);
    expect(privateTenantRuntimeSecurity.requiresConfidentialTransport).toBeFalsy();
    expect(servicePrincipalTenantSecurity(new Map()).requiresConfidentialTransport).toBeFalsy();
    // The retained per-agent bearer seam authenticates a credential too.
    expect(uuidBearerTenantSecurity("token").requiresConfidentialTransport).toBe(true);
  });

  test("LT-06 the real listener refuses before it binds a plaintext routable address", () => {
    // The refusal happens before Bun.serve(), so no socket is required to observe it.
    expect(() => startTenantIdentityRuntimeHttp(runtime, "0.0.0.0", 0, bearer))
      .toThrow("service admission requires a confidential transport");
    expect(() => startTenantIdentityRuntimeHttp(runtime, "192.0.2.10", 0, bearer))
      .toThrow("service admission requires a confidential transport");
  });
});

describe("listener TLS configuration", () => {
  test("LT-07 absent file settings mean plaintext", () => {
    expect(resolveListenerTls({})).toBeUndefined();
    expect(listenerScheme(undefined)).toBe("http");
  });

  test("LT-08 a half-configured TLS pair is a startup failure", () => {
    expect(() => resolveListenerTls({ IDENTITY_RUNTIME_TLS_CERT_FILE: "/tls/cert.pem" }))
      .toThrow("IDENTITY_RUNTIME_TLS_CERT_FILE and IDENTITY_RUNTIME_TLS_KEY_FILE");
    expect(() => resolveListenerTls({ IDENTITY_RUNTIME_TLS_KEY_FILE: "/tls/key.pem" }))
      .toThrow("IDENTITY_RUNTIME_TLS_CERT_FILE and IDENTITY_RUNTIME_TLS_KEY_FILE");
  });

  test("LT-09 both settings load the material and select https", () => {
    const read: string[] = [];
    const tls = resolveListenerTls(
      { IDENTITY_RUNTIME_TLS_CERT_FILE: "/tls/cert.pem", IDENTITY_RUNTIME_TLS_KEY_FILE: "/tls/key.pem" },
      (path) => { read.push(path); return path.endsWith("cert.pem") ? material.cert : material.key; },
    );
    expect(read).toEqual(["/tls/cert.pem", "/tls/key.pem"]);
    expect(tls).toEqual(material);
    expect(listenerScheme(tls)).toBe("https");
  });

  test("LT-10 unreadable or empty material is a startup failure", () => {
    const env = { IDENTITY_RUNTIME_TLS_CERT_FILE: "/tls/cert.pem", IDENTITY_RUNTIME_TLS_KEY_FILE: "/tls/key.pem" };
    expect(() => resolveListenerTls(env, () => { throw new Error("ENOENT"); }))
      .toThrow("identity runtime TLS material could not be read");
    expect(() => resolveListenerTls(env, (path) => (path.endsWith("cert.pem") ? material.cert : "  ")))
      .toThrow("identity runtime TLS material is empty");
  });
});

describe("default bind address", () => {
  test("LT-11 a bearer service listener defaults to loopback, others keep the historical host", () => {
    expect(defaultListenerHost({ requiresConfidentialTransport: true })).toBe("127.0.0.1");
    expect(defaultListenerHost({ requiresConfidentialTransport: false })).toBe("0.0.0.0");
    expect(defaultListenerHost({})).toBe("0.0.0.0");
    expect(defaultListenerHost(privateTenantRuntimeSecurity)).toBe("0.0.0.0");
    expect(defaultListenerHost(bearer)).toBe("127.0.0.1");
  });
});

describe("listener hands TLS to the server", () => {
  test("LT-12 a bearer listener with TLS material serves it, and plaintext agent traffic is unchanged", () => {
    const realServe = Bun.serve;
    const seen: Array<Record<string, unknown>> = [];
    // This environment cannot bind a socket, so the assertion is the options Bun.serve receives:
    // the same call production makes, with the material that decides http vs https.
    Bun.serve = ((options: Record<string, unknown>) => {
      seen.push(options);
      return { hostname: "127.0.0.1", port: 1, stop: () => Promise.resolve() } as never;
    }) as typeof Bun.serve;
    try {
      startTenantIdentityRuntimeHttp(runtime, "0.0.0.0", 1, bearer, material);
      startTenantIdentityRuntimeHttp(runtime, "0.0.0.0", 1, privateTenantRuntimeSecurity);
    } finally {
      Bun.serve = realServe;
    }
    expect(seen).toHaveLength(2);
    expect(seen[0]!.tls).toEqual({ cert: material.cert, key: material.key });
    expect(seen[1]!.tls).toBeUndefined();
  });
});

describe("standalone entrypoint", () => {
  test("LT-13 main binds a bearer service listener to loopback and logs the served scheme", () => {
    // Source audit only: it pins the entrypoint's use of the guard, not live admission.
    const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
    expect(main).toContain("IDENTITY_RUNTIME_HOST ?? defaultListenerHost(serviceSecurity)");
    expect(main).toContain("resolveListenerTls(Bun.env)");
    expect(main).toContain("listenerScheme(listenerTls)");
    expect(main).not.toContain("listening on http://");
  });
});
