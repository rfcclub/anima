/**
 * Signature-scheme port for the post-quantum readiness experiment (anima #771).
 *
 * The experiment never implements a primitive. A scheme is a thin adapter over a maintained
 * implementation (`node:crypto`, i.e. OpenSSL on Node, BoringSSL on Bun), and it reports whether
 * the runtime actually has the algorithm instead of assuming it. Keys and signatures cross the
 * port boundary as DER bytes so persistence and size are measured, not implied.
 *
 * This module is an experiment: nothing in the runtime imports it.
 */

import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as nodeSign,
  verify as nodeVerify,
  type KeyObject,
} from "node:crypto";

export type SignatureRole = "classical" | "post-quantum";

export interface SchemeKeyPair {
  /** SPKI DER of the public key. */
  readonly publicKey: Uint8Array;
  /** PKCS#8 DER of the private key. */
  readonly privateKey: Uint8Array;
}

export interface SignatureScheme {
  /** Stable algorithm label bound into the envelope; never inferred at verification time. */
  readonly id: string;
  readonly role: SignatureRole;
  /** SPKI DER length of a generated public key, in bytes, as this runtime persists it. */
  readonly publicKeyBytes: number;
  /** Raw public-key length from the standard; the DER length above must be exactly this plus the header. */
  readonly rawPublicKeyBytes: number;
  /** Raw signature length, in bytes. */
  readonly signatureBytes: number;
  /**
   * True only when this runtime can actually perform the algorithm. The probe generates a key, so
   * implementations memoize it: measurement loops must not pay for a capability question.
   */
  available(): boolean;
  generate(): SchemeKeyPair;
  sign(privateKey: Uint8Array, message: Uint8Array): Uint8Array;
  verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;
  /**
   * Deterministic key material from a 32-byte seed, for reproducible fixtures: the private key is
   * the standard "seed" CHOICE of the algorithm encoded as PKCS#8. Absent when the algorithm has
   * no such encoding in this runtime.
   */
  fromSeed?(seed: Uint8Array): SchemeKeyPair;
}

const der = (bytes: Uint8Array): Buffer => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/**
 * Adapters this module built for the real platform provider. A test double that copies a label is
 * structurally identical, so identity is tracked here instead of being inferred from the id:
 * `isPlatformScheme()` is what lets a verdict mean "the standard implementation ran", not
 * "something claimed to be it".
 */
const PLATFORM_SCHEMES = new WeakSet<SignatureScheme>();

/** True only for an adapter `ed25519Scheme()`/`mlDsaScheme()` returned: the real provider port. */
export function isPlatformScheme(scheme: SignatureScheme): boolean {
  return PLATFORM_SCHEMES.has(scheme);
}

/** Probe once per adapter: the capability answer cannot change inside one process. */
function memoizeProbe(probe: () => boolean): () => boolean {
  let cached: boolean | null = null;
  return () => (cached ??= probe());
}

/**
 * Refuse key material whose size is not the one the labelled parameter set publishes: a wrong
 * OID prefix or a provider returning another set must fail here, not produce a mislabelled key.
 */
function checkedKeyPair(
  privateKey: KeyObject,
  publicKey: KeyObject,
  parameters: { publicKeyBytes: number } | null,
): SchemeKeyPair {
  const pair = derKeyPair(privateKey, publicKey);
  if (parameters && pair.publicKey.length !== parameters.publicKeyBytes) {
    throw new RangeError(`public key is ${pair.publicKey.length} bytes, expected ${parameters.publicKeyBytes}`);
  }
  return pair;
}

function derKeyPair(privateKey: KeyObject, publicKey: KeyObject): SchemeKeyPair {
  return {
    publicKey: new Uint8Array(publicKey.export({ type: "spki", format: "der" })),
    privateKey: new Uint8Array(privateKey.export({ type: "pkcs8", format: "der" })),
  };
}

/** Raw Ed25519 signature/key handling through node:crypto; present on Bun and Node alike. */
export function ed25519Scheme(): SignatureScheme {
  const privateFrom = (bytes: Uint8Array): KeyObject =>
    createPrivateKey({ key: der(bytes), type: "pkcs8", format: "der" });
  const publicFrom = (bytes: Uint8Array): KeyObject =>
    createPublicKey({ key: der(bytes), type: "spki", format: "der" });
  // RFC 8410: PKCS#8 prefix followed by the 32-byte seed.
  const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
  const scheme: SignatureScheme = {
    id: "ed25519",
    role: "classical",
    publicKeyBytes: 44,
    rawPublicKeyBytes: 32,
    signatureBytes: 64,
    available: memoizeProbe(() => {
      try {
        generateKeyPairSync("ed25519");
        return true;
      } catch {
        return false;
      }
    }),
    generate: () => {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      return derKeyPair(privateKey, publicKey);
    },
    sign: (privateKey, message) => new Uint8Array(nodeSign(null, der(message), privateFrom(privateKey))),
    verify: (publicKey, message, signature) => nodeVerify(null, der(message), publicFrom(publicKey), der(signature)),
    fromSeed: (seed) => {
      if (seed.length !== 32) throw new RangeError("ed25519 seed must be 32 bytes");
      const privateKey = privateFrom(Buffer.concat([PKCS8_PREFIX, der(seed)]));
      return derKeyPair(privateKey, createPublicKey(privateKey));
    },
  };
  PLATFORM_SCHEMES.add(scheme);
  return scheme;
}

/** The parameter sets FIPS 204 standardizes, and the only PQ labels the experiment may claim. */
export type MlDsaName = "ml-dsa-44" | "ml-dsa-65" | "ml-dsa-87";

/** FIPS 204 ML-DSA parameter sets, with the sizes published in the standard. */
const ML_DSA_PARAMETERS: Record<
  MlDsaName,
  { oid: number; publicKeyBytes: number; rawPublicKeyBytes: number; signatureBytes: number }
> = {
  // Sizes are FIPS 204 Table 2; the SPKI DER length is the raw key plus a 22-byte AlgorithmIdentifier.
  "ml-dsa-44": { oid: 0x11, publicKeyBytes: 1334, rawPublicKeyBytes: 1312, signatureBytes: 2420 },
  "ml-dsa-65": { oid: 0x12, publicKeyBytes: 1974, rawPublicKeyBytes: 1952, signatureBytes: 3309 },
  "ml-dsa-87": { oid: 0x13, publicKeyBytes: 2614, rawPublicKeyBytes: 2592, signatureBytes: 4627 },
};

/**
 * The PKCS#8 tail that wraps a 32-byte ML-DSA seed, exactly as OpenSSL 3.6 emits it: a
 * context-specific [0] tag (`80`) around the nested OCTET STRING (`04 20` + 32 seed bytes).
 * Pinned here as a named constant so a test can assert the bytes against a provider-generated key
 * instead of the encoding being re-derived (or "fixed") from first principles.
 */
export const ML_DSA_SEED_PKCS8_TAIL = "04228020";

/** The standardized FIPS 204 parameter set names this experiment recognises. */
export const ML_DSA_NAMES: ReadonlySet<string> = new Set(Object.keys(ML_DSA_PARAMETERS) as MlDsaName[]);

/**
 * `generateKeyPairSync` narrowed to the FIPS 204 labels. The pinned `@types/node` (22.x) predates
 * ML-DSA, so its overloads reject these names even though the provider accepts them at runtime
 * (OpenSSL 3.5+, which is what `available()` probes for). The cast stays at the call sites inside
 * `mlDsaScheme` rather than on the import, so the calls still read as `generateKeyPairSync` uses in
 * the crypto inventory.
 */
type MlDsaKeyPairGenerator = (type: MlDsaName) => { publicKey: KeyObject; privateKey: KeyObject };

/** FIPS 204 ML-DSA through the platform provider; `available()` is false before OpenSSL 3.5. */
export function mlDsaScheme(name: MlDsaName = "ml-dsa-65"): SignatureScheme {
  const parameters = ML_DSA_PARAMETERS[name]!;
  const privateFrom = (bytes: Uint8Array): KeyObject =>
    createPrivateKey({ key: der(bytes), type: "pkcs8", format: "der" });
  const publicFrom = (bytes: Uint8Array): KeyObject =>
    createPublicKey({ key: der(bytes), type: "spki", format: "der" });
  const scheme: SignatureScheme = {
    id: name,
    role: "post-quantum",
    publicKeyBytes: parameters.publicKeyBytes,
    rawPublicKeyBytes: parameters.rawPublicKeyBytes,
    signatureBytes: parameters.signatureBytes,
    available: memoizeProbe(() => {
      try {
        (generateKeyPairSync as unknown as MlDsaKeyPairGenerator)(name);
        return true;
      } catch {
        return false;
      }
    }),
    generate: () => {
      const { publicKey, privateKey } = (generateKeyPairSync as unknown as MlDsaKeyPairGenerator)(name);
      return checkedKeyPair(privateKey, publicKey, parameters);
    },
    sign: (privateKey, message) => new Uint8Array(nodeSign(null, der(message), privateFrom(privateKey))),
    verify: (publicKey, message, signature) => nodeVerify(null, der(message), publicFrom(publicKey), der(signature)),
    fromSeed: (seed) => {
      if (seed.length !== 32) throw new RangeError("ml-dsa seed must be 32 bytes");
      // PKCS#8 for ML-DSA, as the platform provider itself emits it: the AlgorithmIdentifier
      // (2.16.840.1.101.3.4.3.<oid>) wraps a context-specific [0] tag (`80`) that carries the
      // nested OCTET STRING (`04 20` + 32-byte seed), i.e. the `80 20` prefix below. This is what
      // OpenSSL 3.6 parses; a plain `04 20` there is rejected as an unsupported decoder input.
      // The OID must be exactly two hex digits: a short one silently selects a different
      // parameter set, which checkedKeyPair() below refuses.
      const prefix = Buffer.concat([
        Buffer.from("3034020100300b06096086480165030403" + parameters.oid.toString(16).padStart(2, "0"), "hex"),
        Buffer.from(ML_DSA_SEED_PKCS8_TAIL, "hex"),
      ]);
      const privateKey = privateFrom(Buffer.concat([prefix, der(seed)]));
      return checkedKeyPair(privateKey, createPublicKey(privateKey), parameters);
    },
  };
  PLATFORM_SCHEMES.add(scheme);
  return scheme;
}

/**
 * The one scheme table the process uses. Availability is a per-process fact, so the table is
 * built once: a fresh adapter per call would also be a fresh probe per call, which is exactly
 * the key generation this experiment must not charge to a verification path.
 */
let defaultTable: Record<string, SignatureScheme> | null = null;

/** The schemes the experiment knows about, keyed by the label bound into an envelope. */
export function defaultSchemes(): Record<string, SignatureScheme> {
  if (defaultTable) return defaultTable;
  const schemes: Record<string, SignatureScheme> = { ed25519: ed25519Scheme() };
  for (const name of Object.keys(ML_DSA_PARAMETERS) as MlDsaName[]) schemes[name] = mlDsaScheme(name);
  defaultTable = schemes;
  return schemes;
}

/**
 * Mechanics-only stand-in for the PQ half: Ed25519 under a distinct label, so a test that
 * exercises the envelope's rules on a runtime without ML-DSA is visibly not a PQ result.
 * Every report produced with it is INCONCLUSIVE by construction.
 */
export function ed25519SurrogateScheme(): SignatureScheme {
  const base = ed25519Scheme();
  return { ...base, id: "ed25519-surrogate-not-pq", role: "post-quantum" };
}
