/**
 * Versioned dual-signature envelope for the post-quantum readiness experiment (anima #771).
 *
 * The envelope binds, in one canonical byte string, the artifact payload hash, the artifact
 * context and the signing policy, then carries one classical half and one post-quantum half.
 * Under `hybrid-required` both halves must verify against independently trusted keys over the
 * same bound bytes: a missing, revoked, substituted or broken half refuses the whole envelope.
 * There is no fallback path — a single half never stands in for the other.
 *
 * This module is an experiment. Nothing in the ANIMA runtime imports it, it holds no keys and
 * it makes no network call. Its verdict is always `authority: 'unproven'`: a verified envelope
 * proves that two keys signed the same bytes, not who controls them, when they signed, or that
 * they are still trusted.
 */

import { createHash } from "node:crypto";

import { defaultSchemes, type SignatureScheme, type SignatureRole } from "./schemes";

export const ENVELOPE_VERSION = "anima-pq-envelope/v1";

export type EnvelopeMode = "classical-only" | "pq-only" | "hybrid-required";

export interface ArtifactContext {
  /** Owned-artifact domain, for example `anima-artifact-signature/v1`; separates purposes. */
  readonly domain: string;
  /** Identifier of the synthetic artifact this envelope covers. */
  readonly artifactId: string;
}

export interface EnvelopePolicy {
  readonly mode: EnvelopeMode;
  readonly classicalAlg: string;
  readonly pqAlg: string;
  /** Increases when keys or rules change; a stale envelope must not verify under a newer epoch. */
  readonly policyEpoch: number;
  readonly maxEnvelopeBytes: number;
}

/** One entry of the relying party's key registry; trust comes from here, never from the envelope. */
export interface TrustedKey {
  readonly keyId: string;
  readonly alg: string;
  readonly role: SignatureRole;
  readonly publicKey: Uint8Array;
  readonly revoked: boolean;
}

export interface EnvelopeSigner {
  readonly scheme: SignatureScheme;
  readonly keyId: string;
  /** PKCS#8 DER. */
  readonly privateKey: Uint8Array;
}

export interface BuildEnvelopeInput {
  readonly context: ArtifactContext;
  readonly payload: Uint8Array;
  readonly policy: EnvelopePolicy;
  /** Required by every mode but `pq-only`; ignored in `pq-only`. */
  readonly classical?: EnvelopeSigner;
  /** Required by every mode but `classical-only`; ignored in `classical-only`. */
  readonly pq?: EnvelopeSigner;
}

export interface InspectEnvelopeInput {
  readonly encoded: unknown;
  readonly payload: Uint8Array;
  readonly context: ArtifactContext;
  readonly policy: EnvelopePolicy;
  readonly trustedKeys: readonly TrustedKey[];
  /** Algorithms this runtime offers; defaults to every scheme the experiment knows. */
  readonly schemes?: Record<string, SignatureScheme>;
}

export type RefusalReason =
  | "format" | "limit" | "version" | "algorithm_mismatch" | "policy_mismatch"
  | "payload_mismatch" | "context_mismatch" | "missing_half" | "key_unknown"
  | "key_role_mismatch" | "key_revoked" | "signature_invalid" | "unsupported_algorithm";

type NonAuthority = { readonly authority: "unproven" };
export interface HalfResult {
  readonly role: SignatureRole;
  readonly keyId: string;
  readonly alg: string;
  readonly signatureBytes: number;
}
export type EnvelopeInspection = NonAuthority & (
  | { readonly kind: "refused"; readonly reason: RefusalReason }
  | {
      readonly kind: "verified";
      readonly mode: EnvelopeMode;
      readonly payloadSha256: string;
      readonly classical: HalfResult | null;
      readonly pq: HalfResult | null;
      readonly envelopeBytes: number;
      readonly unproven: readonly string[];
    }
);

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ALG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const DOMAIN_RE = /^[a-z0-9][a-z0-9./_-]{0,63}$/;
const HEX64_RE = /^[a-f0-9]{64}$/;
const TOP_KEYS = ["v", "ctx", "payloadSha256", "classical", "pq"];
const CTX_KEYS = ["domain", "artifactId", "mode", "policyEpoch", "classicalAlg", "pqAlg"];
const HALF_KEYS = ["keyId", "alg", "signature"];
const MODES: readonly string[] = ["classical-only", "pq-only", "hybrid-required"];

/**
 * The unproven dimensions. Fixed and frozen: a caller cannot edit the list into a claim of
 * authority, and a refusal exposes nothing that could leak the input.
 */
const UNPROVEN = Object.freeze([
  "issuer", "custody", "clock", "lifetime", "revocation", "policy",
]) as readonly string[];

const refuse = (reason: RefusalReason): EnvelopeInspection =>
  Object.freeze({ kind: "refused" as const, reason, authority: "unproven" as const });

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** The exact bytes a half signs: context, policy, payload hash and the half's own identity. */
function signingInput(
  ctx: EnvelopeCtx,
  payloadSha256: string,
  role: SignatureRole,
  keyId: string,
  alg: string,
): Uint8Array {
  return utf8(JSON.stringify({ v: ENVELOPE_VERSION, ctx, payloadSha256, role, keyId, alg }));
}

/** Canonical form of the artifact context and the policy it is signed under. */
export function canonicalContext(context: ArtifactContext, policy: EnvelopePolicy): string {
  return JSON.stringify(toCtx(context, policy));
}

interface EnvelopeCtx {
  readonly domain: string;
  readonly artifactId: string;
  readonly mode: EnvelopeMode;
  readonly policyEpoch: number;
  readonly classicalAlg: string;
  readonly pqAlg: string;
}

function toCtx(context: ArtifactContext, policy: EnvelopePolicy): EnvelopeCtx {
  return {
    domain: context.domain,
    artifactId: context.artifactId,
    mode: policy.mode,
    policyEpoch: policy.policyEpoch,
    classicalAlg: policy.classicalAlg,
    pqAlg: policy.pqAlg,
  };
}

function assertPolicy(policy: EnvelopePolicy): void {
  if (!MODES.includes(policy.mode)) throw new RangeError(`unknown envelope mode: ${String(policy.mode)}`);
  if (!ALG_RE.test(policy.classicalAlg) || !ALG_RE.test(policy.pqAlg)) throw new RangeError("invalid algorithm label");
  if (!Number.isSafeInteger(policy.policyEpoch) || policy.policyEpoch < 1) throw new RangeError("invalid policy epoch");
  if (!Number.isSafeInteger(policy.maxEnvelopeBytes) || policy.maxEnvelopeBytes < 1024) throw new RangeError("invalid envelope limit");
}

function half(
  signer: EnvelopeSigner | undefined,
  role: SignatureRole,
  ctx: EnvelopeCtx,
  payloadSha256: string,
): { keyId: string; alg: string; signature: string } {
  if (!signer) throw new RangeError(`the ${role} half needs a signer`);
  if (!ID_RE.test(signer.keyId)) throw new RangeError(`invalid key id for the ${role} half`);
  if (signer.scheme.role !== role) throw new RangeError(`scheme ${signer.scheme.id} is not a ${role} scheme`);
  if (!signer.scheme.available()) throw new RangeError(`scheme ${signer.scheme.id} is unavailable on this runtime`);
  const input = signingInput(ctx, payloadSha256, role, signer.keyId, signer.scheme.id);
  const signature = signer.scheme.sign(signer.privateKey, input);
  if (signature.length !== signer.scheme.signatureBytes) throw new RangeError(`unexpected signature size from ${signer.scheme.id}`);
  return { keyId: signer.keyId, alg: signer.scheme.id, signature: Buffer.from(signature).toString("base64") };
}

/**
 * Build the canonical envelope. Only the halves the policy requires are emitted, so a
 * `hybrid-required` verifier sees a `classical-only` envelope as `missing_half` rather than
 * silently accepting the half it was handed.
 */
export function buildEnvelope(input: BuildEnvelopeInput): string {
  assertPolicy(input.policy);
  if (!ID_RE.test(input.context.artifactId) || !DOMAIN_RE.test(input.context.domain)) {
    throw new RangeError("invalid artifact context");
  }
  const ctx = toCtx(input.context, input.policy);
  const payloadSha256 = sha256(input.payload);
  const envelope: Record<string, unknown> = { v: ENVELOPE_VERSION, ctx, payloadSha256 };
  if (input.policy.mode !== "pq-only") envelope.classical = half(input.classical, "classical", ctx, payloadSha256);
  if (input.policy.mode !== "classical-only") envelope.pq = half(input.pq, "post-quantum", ctx, payloadSha256);
  const encoded = JSON.stringify(envelope);
  if (utf8(encoded).length > input.policy.maxEnvelopeBytes) throw new RangeError("envelope exceeds the policy limit");
  return encoded;
}

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const keysAre = (value: Record<string, unknown>, allowed: readonly string[], exact = true): boolean => {
  const keys = Object.keys(value);
  if (exact) return keys.length === allowed.length && keys.every((key) => allowed.includes(key));
  return keys.every((key) => allowed.includes(key));
};
const text = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const base64 = (value: unknown, expectedBytes: number): Buffer | null => {
  if (typeof value !== "string" || value.length !== Math.ceil(expectedBytes / 3) * 4) return null;
  const decoded = Buffer.from(value, "base64");
  return decoded.length === expectedBytes && decoded.toString("base64") === value ? decoded : null;
};

/** Decode the encoded envelope without ever coercing a hostile object to a string. */
function decode(encoded: unknown, max: number): { text: string } | { reason: RefusalReason } {
  let text: string;
  if (typeof encoded === "string") text = encoded;
  else if (encoded instanceof Uint8Array) {
    if (encoded.byteLength > max) return { reason: "limit" };
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(encoded); } catch { return { reason: "format" }; }
  } else return { reason: "format" };
  if (utf8(text).length > max) return { reason: "limit" };
  if (!/^[\x20-\x7e]*$/.test(text)) return { reason: "format" };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { reason: "format" }; }
  if (JSON.stringify(parsed) !== text) return { reason: "format" };
  return { text };
}

function parseCtx(value: unknown): EnvelopeCtx | null {
  if (!isPlain(value) || !keysAre(value, CTX_KEYS)) return null;
  const { domain, artifactId, mode, policyEpoch, classicalAlg, pqAlg } = value;
  if (!text(domain, DOMAIN_RE) || !text(artifactId, ID_RE)) return null;
  if (typeof mode !== "string" || !MODES.includes(mode)) return null;
  if (typeof policyEpoch !== "number" || !Number.isSafeInteger(policyEpoch) || policyEpoch < 1) return null;
  if (!text(classicalAlg, ALG_RE) || !text(pqAlg, ALG_RE)) return null;
  return { domain, artifactId, mode: mode as EnvelopeMode, policyEpoch, classicalAlg, pqAlg };
}

function parseHalf(value: unknown): { keyId: string; alg: string } | null {
  if (!isPlain(value) || !keysAre(value, HALF_KEYS)) return null;
  const { keyId, alg, signature } = value;
  if (!text(keyId, ID_RE) || !text(alg, ALG_RE) || typeof signature !== "string") return null;
  return { keyId, alg };
}

/** Order-insensitive membership: the registry is data, not a lookup table the caller shapes. */
const findKey = (keys: readonly TrustedKey[], keyId: string): TrustedKey | undefined =>
  keys.find((key) => key.keyId === keyId);

/**
 * Inspect one encoded envelope. `verified` means both required halves matched trusted keys over
 * the same bound payload and context; it never means the signers are authorised.
 */
export function inspectEnvelope(input: InspectEnvelopeInput): EnvelopeInspection {
  const decoded = decode(input.encoded, input.policy.maxEnvelopeBytes);
  if ("reason" in decoded) return refuse(decoded.reason);
  const envelope: unknown = JSON.parse(decoded.text);
  if (!isPlain(envelope) || !keysAre(envelope, TOP_KEYS, false)) return refuse("format");
  if (envelope.v !== ENVELOPE_VERSION) return refuse("version");
  if (typeof envelope.payloadSha256 !== "string") return refuse("format");
  const ctx = parseCtx(envelope.ctx);
  if (!ctx) return refuse("format");
  if (!HEX64_RE.test(envelope.payloadSha256)) return refuse("format");

  // The envelope must be signed under the policy the relying party is evaluating it against.
  if (ctx.classicalAlg !== input.policy.classicalAlg || ctx.pqAlg !== input.policy.pqAlg) return refuse("algorithm_mismatch");
  const mode = input.policy.mode;
  const wantsClassical = mode !== "pq-only", wantsPq = mode !== "classical-only";
  if (ctx.mode !== mode || ctx.policyEpoch !== input.policy.policyEpoch) return refuse("policy_mismatch");
  if (ctx.domain !== input.context.domain || ctx.artifactId !== input.context.artifactId) return refuse("context_mismatch");

  // Only the halves this policy requires have to exist and be performable. A `classical-only`
  // envelope must verify on a runtime that has no ML-DSA at all: refusing it there would make the
  // baseline unmeasurable exactly where the PQ question matters most.
  const schemes = input.schemes ?? defaultSchemes();
  const classicalScheme = wantsClassical ? schemes[input.policy.classicalAlg] : null;
  const pqScheme = wantsPq ? schemes[input.policy.pqAlg] : null;
  if ((wantsClassical && !classicalScheme) || (wantsPq && !pqScheme)) return refuse("unsupported_algorithm");
  for (const scheme of [classicalScheme, pqScheme]) {
    if (scheme && !scheme.available()) return refuse("unsupported_algorithm");
  }

  const present = (name: string): unknown => Object.hasOwn(envelope, name) ? envelope[name] : undefined;
  const classicalRaw = present("classical"), pqRaw = present("pq");
  // A missing required half is a downgrade attempt; a present-but-null half is malformed.
  if ((wantsClassical && classicalRaw === undefined) || (wantsPq && pqRaw === undefined)) return refuse("missing_half");
  const classicalHalf = wantsClassical ? parseHalf(classicalRaw) : null;
  const pqHalf = wantsPq ? parseHalf(pqRaw) : null;
  if ((wantsClassical && !classicalHalf) || (wantsPq && !pqHalf)) return refuse("format");
  if (!wantsClassical && classicalRaw !== undefined) return refuse("policy_mismatch");
  if (!wantsPq && pqRaw !== undefined) return refuse("policy_mismatch");

  const payloadSha256 = sha256(input.payload);
  if (envelope.payloadSha256 !== payloadSha256) return refuse("payload_mismatch");

  const halves: Array<{ role: SignatureRole; keyId: string; alg: string; scheme: SignatureScheme; raw: unknown }> = [];
  if (classicalHalf && classicalScheme) halves.push({ role: "classical", ...classicalHalf, scheme: classicalScheme, raw: classicalRaw });
  if (pqHalf && pqScheme) halves.push({ role: "post-quantum", ...pqHalf, scheme: pqScheme, raw: pqRaw });

  // Both halves are checked against the registry before either signature is verified: a
  // revocation on the other half must not be hidden behind a crypto failure on this one.
  for (const half of halves) {
    if (half.alg !== half.scheme.id) return refuse("algorithm_mismatch");
    const trusted = findKey(input.trustedKeys, half.keyId);
    if (!trusted) return refuse("key_unknown");
    if (trusted.role !== half.role) return refuse("key_role_mismatch");
    if (trusted.alg !== half.alg) return refuse("algorithm_mismatch");
    if (trusted.revoked) return refuse("key_revoked");
  }

  const results: HalfResult[] = [];
  for (const half of halves) {
    const signature = base64((half.raw as { signature: string }).signature, half.scheme.signatureBytes);
    if (!signature) return refuse("signature_invalid");
    const trusted = findKey(input.trustedKeys, half.keyId)!;
    const message = signingInput(ctx, payloadSha256, half.role, half.keyId, half.alg);
    let valid = false;
    try { valid = half.scheme.verify(trusted.publicKey, message, new Uint8Array(signature)); } catch { return refuse("signature_invalid"); }
    if (!valid) return refuse("signature_invalid");
    results.push({ role: half.role, keyId: half.keyId, alg: half.alg, signatureBytes: signature.length });
  }

  const classical = results.find((half) => half.role === "classical") ?? null;
  const pq = results.find((half) => half.role === "post-quantum") ?? null;
  if ((wantsClassical && !classical) || (wantsPq && !pq)) return refuse("missing_half");
  return {
    kind: "verified", authority: "unproven", mode, payloadSha256,
    classical, pq, envelopeBytes: utf8(decoded.text).length, unproven: UNPROVEN,
  };
}
