import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';

/**
 * Versioned signature envelopes for ANIMA-owned signed artifacts.
 *
 * Scope (inventory in docs/security/signature-envelope.md): issue-authority
 * receipts and other ANIMA-produced signatures. Ordinary checksums, UUIDs and
 * content hashes are NOT signatures and do not belong here. External wire
 * formats (GitHub App RS256 JWTs, Colony Mesh grants) stay behind their own
 * adapters: this module never reinterprets their bytes.
 *
 * A valid signature is never an authorization decision: every result carries
 * `authorization: 'unproven'` and `automaticMerge: false`.
 */

/* ------------------------------------------------------------------ */
/*  Strict canonical JSON                                             */
/* ------------------------------------------------------------------ */

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || proto === Object.prototype;
}

function canonicalStringify(value: unknown): string | null {
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const c = canonicalStringify(value[i]);
      if (c === null) return null;
      parts.push(c);
    }
    return '[' + parts.join(',') + ']';
  }
  if (isPlainObject(value)) {
    const parts: string[] = [];
    for (const key of Object.keys(value).sort()) {
      // Reject non-ASCII member names: JSON allows both literal and escaped spellings.
      if (!/^[\x20-\x7e]*$/.test(key)) return null;
      const c = canonicalStringify(value[key]);
      if (c === null) return null;
      parts.push(JSON.stringify(key) + ':' + c);
    }
    return '{' + parts.join(',') + '}';
  }
  if (typeof value === 'string') {
    // Reject non-ASCII: JSON allows both a literal code point and a \uXXXX escape,
    // so a string above 0x7f has more than one spelling.
    if (!/^[\x00-\x7f]*$/.test(value)) return null;
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) return null;
    // -0 has no distinct JSON spelling.
    if (value === 0 && Object.is(value, -0)) return null;
    if (!Number.isSafeInteger(value)) return null;
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean') return JSON.stringify(value);
  if (value === null) return 'null';
  return null;
}

/** Canonical JSON, or null when the value has more than one JSON spelling. */
export function canonicalizeJson(value: unknown): string | null {
  return canonicalStringify(value);
}

/* ------------------------------------------------------------------ */
/*  Typed signing/verification policy                                 */
/* ------------------------------------------------------------------ */

export const SCHEMA_VERSION = 'anima-envelope/v1';
export const SIGNING_DOMAIN = 'anima-signed-envelope/v1\n';

/** Algorithms this build can compile and verify. Anything else fails closed. */
export type SignatureAlgorithm = 'ed25519';
const KNOWN_ALGORITHMS: readonly SignatureAlgorithm[] = ['ed25519'];

/** Trusted key material and bindings. Never taken from an envelope or a model. */
export interface TrustedSigningKey {
  kid: string;
  alg: SignatureAlgorithm;
  purpose: string;
  issuer: string;
  /** Ed25519 raw public key, base64. */
  publicKey: string;
  notBefore: number;
  notAfter: number;
  /** Presence means revoked: the key never verifies again. */
  revokedAt?: number;
}

/** Explicit legacy read policy. The window is mandatory and bounded. */
export interface LegacyReadPolicy {
  /** Identifier reported as `schemaVersion` for a legacy artifact. */
  id: string;
  /** Epoch ms; from this instant legacy artifacts are refused, with no fallback. */
  until: number;
  read: (encoded: string) => boolean;
}

export interface SignaturePolicy {
  allowedAlgorithms: readonly SignatureAlgorithm[];
  keys: readonly TrustedSigningKey[];
  purpose: string;
  issuer: string;
  now: number;
  requireFreshness?: boolean;
  replayGuard?: (nonce: string) => boolean;
  maxAgeMs?: number;
  clockSkewMs?: number;
  legacy?: LegacyReadPolicy;
  maxEnvelopeBytes?: number;
}

/* ------------------------------------------------------------------ */
/*  Key helpers (no custom primitives: node:crypto only)              */
/* ------------------------------------------------------------------ */

function keyBytes(publicKey: unknown): Buffer | null {
  if (typeof publicKey !== 'string') return null;
  const decoded = Buffer.from(publicKey, 'base64');
  if (decoded.length !== 32 || decoded.toString('base64') !== publicKey) return null;
  return decoded;
}

// Ed25519 8-torsion y coordinates plus p/p+1 aliases; both sign bits are refused.
// Reference: libsodium 1.0.18 ed25519_ref10.c ge25519_has_small_order (not X25519).
const SMALL_ORDER_Y = new Set([
  '00'.repeat(32), '01' + '00'.repeat(31),
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  'ec' + 'ff'.repeat(30) + '7f', 'ed' + 'ff'.repeat(30) + '7f',
  'ee' + 'ff'.repeat(30) + '7f',
]);

function smallOrder(key: Buffer): boolean {
  const y = Buffer.from(key);
  y[31] = y[31]! & 0x7f;
  return SMALL_ORDER_Y.has(y.toString('hex'));
}

function makeSpki(alg: unknown, bytes: Buffer): Buffer | null {
  if (alg !== 'ed25519' || bytes.length !== 32) return null;
  return Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), bytes]);
}

const ED25519_SIGNATURE_BYTES = 64;
const ED25519_SIGNATURE_B64 = Math.ceil(ED25519_SIGNATURE_BYTES / 3) * 4;

function signatureBytes(input: unknown): Buffer | null {
  if (typeof input !== 'string' || input.length !== ED25519_SIGNATURE_B64) return null;
  const decoded = Buffer.from(input, 'base64');
  if (decoded.length !== ED25519_SIGNATURE_BYTES || decoded.toString('base64') !== input) return null;
  return decoded;
}

/* ------------------------------------------------------------------ */
/*  Inspection results                                                */
/* ------------------------------------------------------------------ */

export type RefusalReason =
  | 'format' | 'limit' | 'unsupported_version' | 'unsupported_algorithm'
  | 'policy_invalid' | 'unknown_key' | 'key_invalid' | 'key_alg_mismatch'
  | 'key_not_yet_valid' | 'key_expired' | 'key_revoked'
  | 'purpose_mismatch' | 'issuer_mismatch' | 'key_purpose_mismatch' | 'key_issuer_mismatch'
  | 'signature_invalid' | 'crypto_failed' | 'expired' | 'not_yet_valid'
  | 'replayed' | 'stale' | 'legacy_disabled' | 'legacy_invalid' | 'freshness_unsupported';

export type SignatureStatus = 'invalid' | 'valid';
export type AuthorizationStatus = 'unproven';

export interface NonAuthority {
  /** Signature validity never establishes authority. */
  authorization: AuthorizationStatus;
  automaticMerge: false;
}

export interface RefusedInspection extends NonAuthority {
  kind: 'refused';
  signature: SignatureStatus;
  reason: RefusalReason;
}

export interface VerifiedInspection extends NonAuthority {
  kind: 'verified';
  signature: SignatureStatus;
  schemaVersion: string;
  alg: string;
  kid: string;
  purpose: string;
  legacy: boolean;
  unproven: readonly string[];
  envelopeSha256: string;
  payloadSha256: string;
  publicKeySha256: string;
}

export type EnvelopeInspection = RefusedInspection | VerifiedInspection;

function refused(reason: RefusalReason): RefusedInspection {
  return { kind: 'refused', signature: 'invalid', reason, authorization: 'unproven', automaticMerge: false };
}

function verified(input: Omit<VerifiedInspection, 'kind' | 'signature' | 'authorization' | 'automaticMerge'>): VerifiedInspection {
  return { kind: 'verified', signature: 'valid', authorization: 'unproven', automaticMerge: false, ...input };
}

const sha256 = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');

/* ------------------------------------------------------------------ */
/*  Policy validation                                                 */
/* ------------------------------------------------------------------ */

const LIMIT_DEFAULT = 8192;

function validatePolicy(policy: unknown): SignaturePolicy | null {
  if (!isPlainObject(policy)) return null;
  const p = policy;
  if (!Array.isArray(p.allowedAlgorithms)) return null;
  if (new Set(p.allowedAlgorithms).size !== p.allowedAlgorithms.length) return null;
  if (p.allowedAlgorithms.some(a => typeof a !== 'string')) return null;
  if (!Array.isArray(p.keys) || p.keys.length === 0) return null;
  if (typeof p.purpose !== 'string' || p.purpose === '') return null;
  if (typeof p.issuer !== 'string' || p.issuer === '') return null;
  if (typeof p.now !== 'number' || !Number.isSafeInteger(p.now)) return null;
  if (p.requireFreshness !== undefined && typeof p.requireFreshness !== 'boolean') return null;
  if (p.requireFreshness === true && typeof p.replayGuard !== 'function') return null;
  if (p.replayGuard !== undefined && typeof p.replayGuard !== 'function') return null;
  if (p.maxAgeMs !== undefined && (typeof p.maxAgeMs !== 'number' || !Number.isSafeInteger(p.maxAgeMs) || p.maxAgeMs < 1)) return null;
  if (p.clockSkewMs !== undefined && (typeof p.clockSkewMs !== 'number' || !Number.isSafeInteger(p.clockSkewMs) || p.clockSkewMs < 0)) return null;
  if (p.maxEnvelopeBytes !== undefined && (typeof p.maxEnvelopeBytes !== 'number' || !Number.isSafeInteger(p.maxEnvelopeBytes) || p.maxEnvelopeBytes < 1)) return null;
  if (p.legacy !== undefined) {
    const l = p.legacy;
    if (!isPlainObject(l)) return null;
    if (typeof l.id !== 'string' || l.id === '') return null;
    if (typeof l.until !== 'number' || !Number.isSafeInteger(l.until)) return null;
    if (typeof l.read !== 'function') return null;
  }
  const kids = new Set<string>();
  for (const k of p.keys) {
    if (!isPlainObject(k)) return null;
    if (typeof k.kid !== 'string' || k.kid === '' || kids.has(k.kid)) return null;
    kids.add(k.kid);
    if (typeof k.alg !== 'string') return null;
    if (typeof k.purpose !== 'string' || k.purpose === '') return null;
    if (typeof k.issuer !== 'string' || k.issuer === '') return null;
    if (typeof k.publicKey !== 'string') return null;
    if (typeof k.notBefore !== 'number' || !Number.isSafeInteger(k.notBefore)) return null;
    if (typeof k.notAfter !== 'number' || !Number.isSafeInteger(k.notAfter)) return null;
    if (k.notBefore > k.notAfter) return null;
    if (k.revokedAt !== undefined && (typeof k.revokedAt !== 'number' || !Number.isSafeInteger(k.revokedAt))) return null;
  }
  return p as unknown as SignaturePolicy;
}

/* ------------------------------------------------------------------ */
/*  Signing                                                           */
/* ------------------------------------------------------------------ */

export interface EnvelopeInput {
  alg: SignatureAlgorithm;
  kid: string;
  purpose: string;
  issuer: string;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  payload: unknown;
}

/** Sign the canonical envelope, or null when the input has no single spelling. */
export function signEnvelope(input: EnvelopeInput, privateKey: KeyObject): string | null {
  const unsigned = {
    v: SCHEMA_VERSION,
    alg: input.alg,
    kid: input.kid,
    purpose: input.purpose,
    iss: input.issuer,
    iat: input.issuedAt,
    exp: input.expiresAt,
    nonce: input.nonce,
    payload: input.payload,
  };
  const canonical = canonicalizeJson(unsigned);
  if (canonical === null) return null;
  const signature = sign(null, Buffer.from(SIGNING_DOMAIN + canonical, 'utf8'), privateKey).toString('base64');
  return canonicalizeJson({ ...unsigned, sig: signature });
}

/* ------------------------------------------------------------------ */
/*  Inspection                                                        */
/* ------------------------------------------------------------------ */

const ENVELOPE_FIELDS = ['alg', 'exp', 'iat', 'iss', 'kid', 'nonce', 'payload', 'purpose', 'v'] as const;

/** Shape-only read of an envelope: no policy, no signature. */
function envelopeShape(e: Record<string, unknown>): RefusalReason | null {
  const fields = Object.keys(e).sort();
  const hasSig = fields.includes('sig');
  const expected = [...ENVELOPE_FIELDS, 'sig'].sort();
  if (fields.length !== expected.length || fields.some((f, i) => f !== expected[i])) return 'format';
  if (!hasSig) return 'format';
  return null;
}

export function inspectEnvelope(encoded: unknown, policy: unknown): EnvelopeInspection {
  const p = validatePolicy(policy);
  if (!p) return refused('policy_invalid');

  if (typeof encoded !== 'string') return refused('format');
  const limit = p.maxEnvelopeBytes ?? LIMIT_DEFAULT;
  if (encoded.length > limit || Buffer.byteLength(encoded, 'utf8') > limit) return refused('limit');
  if (!/^[\x00-\x7f]*$/.test(encoded)) return refused('format');

  // A broken JSON document is not an envelope and is never a legacy candidate.
  if (encoded === '') return refused('format');

  let parsed: unknown;
  let parsedOk = false;
  try { parsed = JSON.parse(encoded); parsedOk = true; } catch { parsedOk = false; }

  // A document that is not a JSON object cannot be an envelope. It is only ever
  // a legacy artifact when a legacy reader is explicitly configured; otherwise it
  // is a format refusal. Envelope-shaped objects never take this path.
  if (!parsedOk || !isPlainObject(parsed)) {
    if (p.legacy === undefined) return refused('format');
    return inspectLegacy(encoded, p);
  }
  if (JSON.stringify(parsed) !== encoded) return refused('format');

  const e = parsed;

  // Version gate: unknown or missing versions fail closed, never fall back.
  if (!('v' in e)) return refused('format');
  if (e.v !== SCHEMA_VERSION) return refused('unsupported_version');

  if (envelopeShape(e) !== null) return refused('format');

  if (typeof e.alg !== 'string' || !KNOWN_ALGORITHMS.includes(e.alg as SignatureAlgorithm)) {
    return refused('unsupported_algorithm');
  }
  if (!p.allowedAlgorithms.includes(e.alg as SignatureAlgorithm)) return refused('unsupported_algorithm');

  if (typeof e.kid !== 'string' || e.kid === '') return refused('unknown_key');
  if (typeof e.purpose !== 'string' || e.purpose === '') return refused('format');
  if (typeof e.iss !== 'string' || e.iss === '') return refused('format');
  if (typeof e.nonce !== 'string' || e.nonce === '') return refused('format');
  if (typeof e.iat !== 'number' || !Number.isSafeInteger(e.iat) || e.iat < 0) return refused('format');
  if (typeof e.exp !== 'number' || !Number.isSafeInteger(e.exp) || e.exp < 0) return refused('format');
  if (e.iat >= e.exp) return refused('format');

  const trusted = p.keys.find(k => k.kid === e.kid);
  if (!trusted) return refused('unknown_key');

  // Trusted policy binding: envelope metadata is checked against policy, not trusted from it.
  // Policy decides purpose and issuer; the key must then agree with both.
  if (p.purpose !== e.purpose) return refused('purpose_mismatch');
  if (p.issuer !== e.iss) return refused('issuer_mismatch');
  if (trusted.alg !== e.alg) return refused('key_alg_mismatch');
  if (trusted.purpose !== e.purpose) return refused('key_purpose_mismatch');
  if (trusted.issuer !== e.iss) return refused('key_issuer_mismatch');

  // Revocation is monotonic: a key marked revoked never verifies again.
  if (trusted.revokedAt !== undefined) return refused('key_revoked');

  const skew = p.clockSkewMs ?? 0;
  const now = p.now;
  if (now < trusted.notBefore - skew) return refused('key_not_yet_valid');
  // The trusted window is half-open: a key stops verifying at notAfter.
  if (now >= trusted.notAfter + skew) return refused('key_expired');
  if (now < e.iat - skew) return refused('not_yet_valid');
  if (now > e.exp + skew) return refused('expired');

  if (p.maxAgeMs !== undefined && now - e.iat > p.maxAgeMs) return refused('stale');
  if (p.requireFreshness === true) {
    if (p.replayGuard!(e.nonce)) return refused('replayed');
  }

  const bytes = keyBytes(trusted.publicKey);
  if (!bytes || smallOrder(bytes)) return refused('key_invalid');
  const spki = makeSpki(trusted.alg, bytes);
  if (!spki) return refused('key_alg_mismatch');

  const signature = signatureBytes(e.sig);
  if (!signature) return refused('signature_invalid');

  const unsigned: Record<string, unknown> = { ...e };
  delete unsigned['sig'];
  const canonical = canonicalizeJson(unsigned);
  if (canonical === null) return refused('format');

  try {
    const key = createPublicKey({ key: spki, type: 'spki', format: 'der' });
    if (!verify(null, Buffer.from(SIGNING_DOMAIN + canonical, 'utf8'), key, signature)) {
      return refused('signature_invalid');
    }
  } catch {
    return refused('crypto_failed');
  }

  return verified({
    schemaVersion: SCHEMA_VERSION,
    alg: e.alg,
    kid: e.kid,
    purpose: e.purpose,
    legacy: false,
    unproven: ['authorization', 'issuer', 'custody', 'revocation', 'replay'],
    envelopeSha256: sha256(encoded),
    payloadSha256: sha256(SIGNING_DOMAIN + canonical),
    publicKeySha256: sha256(bytes),
  });
}

/** Explicit legacy read path. Only reachable from policy, only inside its window. */
function inspectLegacy(encoded: string, p: SignaturePolicy): EnvelopeInspection {
  const legacy = p.legacy;
  if (!legacy) return refused('legacy_disabled');
  if (p.now >= legacy.until) return refused('legacy_disabled');

  // Revocation is monotonic and outranks the legacy window: a legacy artifact is
  // never accepted on the strength of keys the trusted policy has withdrawn.
  const usable = p.keys.filter(k => k.purpose === p.purpose && k.issuer === p.issuer);
  if (usable.length === 0) return refused('legacy_invalid');
  if (usable.every(k => k.revokedAt !== undefined)) return refused('key_revoked');
  const skew = p.clockSkewMs ?? 0;
  const live = usable.filter(k => k.revokedAt === undefined
    && p.now >= k.notBefore - skew && p.now < k.notAfter + skew);
  if (live.length === 0) return refused('key_expired');

  // A legacy artifact cannot prove freshness, so a freshness requirement cannot be met.
  if (p.requireFreshness === true) return refused('freshness_unsupported');

  let ok = false;
  try { ok = legacy.read(encoded) === true; } catch { return refused('legacy_invalid'); }
  if (!ok) return refused('legacy_invalid');

  return verified({
    schemaVersion: legacy.id,
    alg: 'ed25519',
    kid: 'legacy',
    purpose: p.purpose,
    legacy: true,
    unproven: ['authorization', 'issuer', 'custody', 'revocation', 'replay', 'freshness'],
    envelopeSha256: sha256(encoded),
    payloadSha256: sha256(encoded),
    publicKeySha256: sha256(''),
  });
}
