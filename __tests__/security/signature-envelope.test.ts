import { describe, test, expect } from 'bun:test';
import { generateKeyPairSync, sign, createHash, type KeyObject } from 'node:crypto';
import {
  SCHEMA_VERSION, SIGNING_DOMAIN, canonicalizeJson, signEnvelope,
  inspectEnvelope, type EnvelopeInspection, type SignaturePolicy, type TrustedSigningKey,
} from '../../src/security/signature-envelope';

const pair = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const rawKey = (p: KeyObject) => (p.export({ type: 'spki', format: 'der' }) as Buffer).subarray(-32);
const publicKey = rawKey(pair.publicKey).toString('base64');
const otherKey = rawKey(other.publicKey).toString('base64');
const digest = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const NOW = 1_700_000_000_000;
const PURPOSE = 'issue-authority';

function key(over: Partial<TrustedSigningKey> = {}): TrustedSigningKey {
  return { kid: 'key-1', alg: 'ed25519', purpose: PURPOSE, issuer: 'operator-1', publicKey,
    notBefore: NOW - 86_400_000, notAfter: NOW + 86_400_000, ...over };
}
function policy(over: Partial<SignaturePolicy> = {}): SignaturePolicy {
  return { allowedAlgorithms: ['ed25519'], keys: [key()], purpose: PURPOSE, issuer: 'operator-1',
    now: NOW, requireFreshness: false, ...over };
}
function input(over: Record<string, unknown> = {}) {
  return { alg: 'ed25519' as const, kid: 'key-1', purpose: PURPOSE, issuer: 'operator-1',
    issuedAt: NOW - 1000, expiresAt: NOW + 60_000, nonce: 'nonce-1',
    payload: { repoId: '123', issueId: '456', decision: 'approve-enhancement' }, ...over };
}
function signed(over: Record<string, unknown> = {}, k: KeyObject = pair.privateKey): string {
  return signEnvelope(input(over) as never, k);
}
function inspect(encoded: unknown, p: SignaturePolicy = policy()): EnvelopeInspection {
  return inspectEnvelope(encoded, p);
}
function refused(v: EnvelopeInspection, reason?: string) {
  expect(v.kind).toBe('refused');
  expect(v.signature).toBe('invalid');
  expect(v.authorization).toBe('unproven');
  expect(v.automaticMerge).toBe(false);
  if (reason) expect((v as { reason: string }).reason).toBe(reason);
}
function verified(v: EnvelopeInspection) {
  expect(v.kind).toBe('verified');
  expect(v.signature).toBe('valid');
  // A valid signature is never an authorization decision.
  expect(v.authorization).toBe('unproven');
  expect(v.automaticMerge).toBe(false);
}

describe('SE-1 deterministic canonicalization', () => {
  test('fixed test vector: object keys are ordered and separators are unambiguous', () => {
    expect(canonicalizeJson({ b: [2, 3], a: 1 })).toBe('{"a":1,"b":[2,3]}');
    expect(canonicalizeJson({ a: { z: null, y: true, x: 'q"\n' } })).toBe('{"a":{"x":"q\\"\\n","y":true,"z":null}}');
    expect(canonicalizeJson([-1, 0, 7])).toBe('[-1,0,7]');
  });
  test('canonicalization is order independent for equal payloads', () => {
    expect(canonicalizeJson({ x: 1, y: 2 })).toBe(canonicalizeJson({ y: 2, x: 1 }));
    expect(signed({ payload: { a: 1, b: 2 } })).toBe(signed({ payload: { b: 2, a: 1 } }));
  });
  test('rejects values that have more than one JSON spelling', () => {
    for (const value of [undefined, 1.5, Number.MAX_SAFE_INTEGER + 1, -0, 10n, Symbol('s'),
      () => 1, new Map(), new Date(0), NaN, Infinity, '\u00e9', 'r\u00e9ceipt']) {
      expect(canonicalizeJson(value as never)).toBeNull();
    }
    expect(canonicalizeJson(new (class X { a = 1; })())).toBeNull();
    expect(canonicalizeJson([1, undefined])).toBeNull();
    class WithProto { b = 1 }
    expect(canonicalizeJson(Object.assign(Object.create(WithProto.prototype), { a: 1 }))).toBeNull();
  });
  test('null-prototype objects canonicalize like plain objects', () => {
    expect(canonicalizeJson(Object.assign(Object.create(null), { b: 1, a: 2 }))).toBe('{"a":2,"b":1}');
  });
});

describe('SE-2 versioned envelope binds its metadata', () => {
  test('a signed envelope verifies with a trusted key but grants no authority', () => {
    const encoded = signed();
    const v = inspect(encoded);
    verified(v);
    if (v.kind !== 'verified') throw Error('fixture');
    expect(v.schemaVersion).toBe(SCHEMA_VERSION);
    expect(v.alg).toBe('ed25519');
    expect(v.kid).toBe('key-1');
    expect(v.purpose).toBe(PURPOSE);
    expect(v.legacy).toBe(false);
    expect(v.envelopeSha256).toBe(digest(encoded));
    expect(v.publicKeySha256).toBe(digest(rawKey(pair.publicKey)));
    expect(v.unproven).toEqual(['authorization', 'issuer', 'custody', 'revocation', 'replay']);
    expect(v.unproven.length).toBeGreaterThan(0);
  });
  test('the wire form is canonical JSON and the signing domain is separate from the payload', () => {
    const encoded = signed();
    expect(encoded).toBe(canonicalizeJson(JSON.parse(encoded))!);
    expect(JSON.parse(encoded).v).toBe(SCHEMA_VERSION);
    expect(SIGNING_DOMAIN).toBe('anima-signed-envelope/v1\n');
    expect(encoded).not.toContain(SIGNING_DOMAIN);
  });
  test('signed bytes are stable for the same input (fixture reproducibility)', () => {
    const first = JSON.parse(signed());
    const second = JSON.parse(signed());
    expect(second.sig).toBe(first.sig);
    const unsigned: Record<string, unknown> = { ...first };
    delete unsigned.sig;
    expect(first.sig).toBe(sign(null,
      Buffer.from(SIGNING_DOMAIN + canonicalizeJson(unsigned)!, 'utf8'), pair.privateKey).toString('base64'));
  });
  test('non-canonical and non-ASCII spellings are refused', () => {
    const good = signed();
    for (const encoded of [JSON.stringify(JSON.parse(good), null, 2), ` ${good}`, `${good}\n`,
      good.replace('anima-envelope', '\\u0061nima-envelope'), good.replace('nonce-1', 'n\u00f3nce-1'),
      good.replace('{"alg":', '{"alg":"ed25519","alg":')]) {
      refused(inspect(encoded), 'format');
    }
  });
  test('oversized input is refused before verification', () => {
    refused(inspect('x'.repeat(8193)), 'limit');
    refused(inspect(signed({ payload: { blob: 'a'.repeat(9000) } })), 'limit');
  });
  test('non-canonical payload values cannot be signed in the first place', () => {
    expect(signEnvelope(input({ payload: { ratio: 1.5 } }) as never, pair.privateKey)).toBeNull();
    expect(signEnvelope(input({ payload: { note: 'r\u00e9ceipt' } }) as never, pair.privateKey)).toBeNull();
  });
});

describe('SE-3 algorithm agility fails closed', () => {
  for (const alg of ['none', 'RS256', 'HS256', 'ed25519-v2', 'EdDSA']) {
    test(`unknown algorithm ${alg} is refused even if policy lists it`, () => {
      refused(inspect(signed({ alg }), policy({ allowedAlgorithms: [alg] })), 'unsupported_algorithm');
    });
  }
  test('a policy that omits the compiled algorithm refuses to verify', () => {
    refused(inspect(signed(), policy({ allowedAlgorithms: [] })), 'unsupported_algorithm');
  });
  test('algorithm confusion: key material of another algorithm cannot verify', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const der = rsa.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    refused(inspect(signed(), policy({ keys: [key({ publicKey: der.toString('base64') })] })), 'key_invalid');
    refused(inspect(signed(), policy({ keys: [key({ publicKey: otherKey, kid: 'key-1' })] })), 'signature_invalid');
  });
  test('key algorithm mismatch between envelope and trusted key is refused', () => {
    refused(inspect(signed(), policy({ keys: [key({ alg: 'rsa' as never })] })), 'key_alg_mismatch');
  });
});

describe('SE-4 key substitution', () => {
  test('unknown key id refuses', () => refused(inspect(signed({ kid: 'key-9' })), 'unknown_key'));
  test('signature made by an untrusted key of the same id refuses', () => {
    refused(inspect(signed({}, other.privateKey)), 'signature_invalid');
  });
  test('purpose and issuer binding are enforced from trusted policy', () => {
    refused(inspect(signed(), policy({ purpose: 'release' })), 'purpose_mismatch');
    refused(inspect(signed({ purpose: 'release' })), 'purpose_mismatch');
    refused(inspect(signed(), policy({ issuer: 'operator-2' })), 'issuer_mismatch');
    refused(inspect(signed(), policy({ keys: [key({ purpose: 'release' })] })), 'key_purpose_mismatch');
    refused(inspect(signed(), policy({ keys: [key({ issuer: 'operator-2' })] })), 'key_issuer_mismatch');
  });
  test('small-order and malformed public keys are refused', () => {
    for (const y of ['00'.repeat(32), '01' + '00'.repeat(31),
      '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05']) {
      refused(inspect(signed(), policy({ keys: [key({ publicKey: Buffer.from(y, 'hex').toString('base64') })] })), 'key_invalid');
    }
    refused(inspect(signed(), policy({ keys: [key({ publicKey: 'not-a-key' })] })), 'key_invalid');
  });
  test('duplicate trusted key ids refuse instead of picking one', () => {
    refused(inspect(signed(), policy({ keys: [key(), key()] })), 'policy_invalid');
  });
  test('tampered signature encoding is refused', () => {
    const envelope = JSON.parse(signed());
    // Flip one signature character deterministically, whatever the alphabet happens to be.
    const flipped = (envelope.sig[0] === 'A' ? 'B' : 'A') + envelope.sig.slice(1);
    for (const sig of [null, '', 'AA==', 'A'.repeat(88), envelope.sig.slice(0, -2), flipped]) {
      refused(inspect(JSON.stringify({ ...envelope, sig })), 'signature_invalid');
    }
  });
});

describe('SE-5 tampered metadata and payload', () => {
  const mutations: [string, (e: Record<string, unknown>) => void][] = [
    ['v', e => { e.v = 'anima-envelope/2'; }],
    ['kid', e => { e.kid = 'key-2'; }],
    ['purpose', e => { e.purpose = 'release'; }],
    ['iss', e => { e.iss = 'operator-2'; }],
    ['iat', e => { e.iat = Number(e.iat) + 1; }],
    ['exp', e => { e.exp = Number(e.exp) + 1; }],
    ['nonce', e => { e.nonce = 'nonce-2'; }],
    ['payload', e => { e.payload = { repoId: '123', issueId: '456', decision: 'classify-bug' }; }],
    ['extra', e => { e.extra = true; }],
  ];
  for (const [name, mutate] of mutations) {
    test(`tampering ${name} after signing refuses`, () => {
      const envelope = JSON.parse(signed());
      mutate(envelope);
      const v = inspect(JSON.stringify(envelope));
      refused(v);
      if (name !== 'v') expect((v as { reason: string }).reason).not.toBe('verified');
    });
  }
  test('moving a signed payload between envelopes refuses', () => {
    const a = JSON.parse(signed({ payload: { a: 1 } }));
    const b = JSON.parse(signed({ nonce: 'nonce-2', payload: { a: 2 } }));
    refused(inspect(JSON.stringify({ ...b, payload: a.payload })), 'signature_invalid');
  });
});

describe('SE-6 version policy and malformed input', () => {
  for (const v of ['anima-envelope/2', 'anima-envelope/0', 'anima-envelope/1 ', '', 1, null]) {
    test(`unknown schema version ${JSON.stringify(v)} refuses`, () => {
      const envelope = JSON.parse(signed());
      envelope.v = v;
      refused(inspect(JSON.stringify(envelope)), 'unsupported_version');
    });
  }
  for (const [name, encoded] of Object.entries({
    undefined: undefined, null: null, object: {}, array: [], number: 5, empty: '', json: '{',
    primitive: 'true', objectJSON: '{}', short: '[]', legacyArray: '[["x"],"sig"]',
  })) {
    test(`malformed envelope ${name} refuses`, () => refused(inspect(encoded as never), 'format'));
  }
  test('missing or extra envelope fields refuse', () => {
    for (const field of ['v', 'alg', 'kid', 'purpose', 'iss', 'iat', 'exp', 'nonce', 'payload', 'sig']) {
      const envelope = JSON.parse(signed());
      delete envelope[field];
      refused(inspect(JSON.stringify(envelope)), 'format');
    }
  });
  test('invalid policy is refused rather than ignored', () => {
    for (const p of [policy({ keys: [] }), policy({ purpose: '' }), policy({ now: 1.5 }),
      policy({ allowedAlgorithms: ['ed25519', 'ed25519'] }), policy({ maxEnvelopeBytes: 0 })]) {
      const v = inspect(signed(), p as SignaturePolicy);
      expect(v.kind).toBe('refused');
      expect((v as { reason: string }).reason).toBe('policy_invalid');
    }
  });
});

describe('SE-7 revocation, validity and freshness', () => {
  test('a revoked key refuses, including revocation in the past', () => {
    refused(inspect(signed(), policy({ keys: [key({ revokedAt: NOW })] })), 'key_revoked');
    refused(inspect(signed(), policy({ keys: [key({ revokedAt: NOW - 1 })] })), 'key_revoked');
    refused(inspect(signed(), policy({ keys: [key({ revokedAt: NOW + 1 })] })), 'key_revoked');
  });
  test('keys outside their trusted window refuse', () => {
    refused(inspect(signed(), policy({ keys: [key({ notBefore: NOW + 1 })] })), 'key_not_yet_valid');
    refused(inspect(signed(), policy({ keys: [key({ notAfter: NOW })] })), 'key_expired');
  });
  test('expired and future envelopes refuse', () => {
    refused(inspect(signed({ issuedAt: NOW - 120_000, expiresAt: NOW - 1000 })), 'expired');
    refused(inspect(signed({ issuedAt: NOW + 60_000, expiresAt: NOW + 120_000 })), 'not_yet_valid');
    refused(inspect(signed({ issuedAt: NOW, expiresAt: NOW })), 'format');
  });
  test('clock skew is bounded by policy', () => {
    verified(inspect(signed({ issuedAt: NOW + 1000, expiresAt: NOW + 60_000 }), policy({ clockSkewMs: 2000 })));
    refused(inspect(signed({ issuedAt: NOW + 1000, expiresAt: NOW + 60_000 })), 'not_yet_valid');
    expect(() => inspect(signed(), policy({ clockSkewMs: -1 }))).not.toThrow();
    refused(inspect(signed(), policy({ clockSkewMs: -1 })), 'policy_invalid');
  });
  test('freshness requires a replay guard and the guard refuses a replayed nonce', () => {
    const seen = new Set<string>();
    const guarded = (over: Partial<SignaturePolicy> = {}) => policy({
      requireFreshness: true, replayGuard: (nonce: string) => seen.has(nonce), ...over,
    });
    verified(inspect(signed(), guarded()));
    seen.add('nonce-1');
    refused(inspect(signed(), guarded()), 'replayed');
    refused(inspect(signed({ nonce: 'nonce-2' }), policy({ requireFreshness: true })), 'policy_invalid');
    refused(inspect(signed({ nonce: 'nonce-2', expiresAt: NOW + 3_600_000 }), guarded({ maxAgeMs: 500 })), 'stale');
    verified(inspect(signed({ nonce: 'nonce-4' }), guarded({ maxAgeMs: 5000 })));
    refused(inspect(signed({ nonce: 'nonce-3' }), guarded({ maxAgeMs: 0 })), 'policy_invalid');
  });
});

describe('SE-8 legacy read policy and migration window', () => {
  const legacy = (over: Record<string, unknown> = {}) => ({
    id: 'issue-receipt/v1', until: NOW + 86_400_000, read: (encoded: string) => encoded === 'LEGACY-OK', ...over,
  });
  const legacyPolicy = (over: Partial<SignaturePolicy> & { legacy?: unknown } = {}) =>
    policy({ legacy: legacy() as never, ...over } as never);

  test('an enabled legacy reader verifies inside the migration window and is marked legacy', () => {
    const v = inspect('LEGACY-OK', legacyPolicy());
    verified(v);
    if (v.kind !== 'verified') throw Error('fixture');
    expect(v.legacy).toBe(true);
    expect(v.schemaVersion).toBe('issue-receipt/v1');
    expect(v.authorization).toBe('unproven');
    expect(v.unproven).toContain('replay');
  });
  test('legacy artifacts refuse once the window closed', () => {
    refused(inspect('LEGACY-OK', legacyPolicy({ now: NOW + 86_400_001 })), 'legacy_disabled');
  });
  test('legacy artifacts refuse when no legacy reader is configured', () => {
    // Without an explicit legacy policy a non-envelope document is a format refusal.
    refused(inspect('LEGACY-OK'), 'format');
  });
  test('a refused legacy artifact stays refused when the reader rejects it', () => {
    refused(inspect('LEGACY-BAD', legacyPolicy()), 'legacy_invalid');
  });
  test('freshness cannot be established from a legacy artifact', () => {
    refused(inspect('LEGACY-OK', legacyPolicy({ requireFreshness: true, replayGuard: () => false })), 'freshness_unsupported');
  });
  test('no silent downgrade: a malformed envelope is never handed to the legacy reader', () => {
    let calls = 0;
    const p = legacyPolicy({ legacy: legacy({ read: () => { calls++; return true; } }) });
    refused(inspect(JSON.stringify({ ...JSON.parse(signed()), sig: 'AA==' })), 'signature_invalid');
    refused(inspect(signed(), policy({ keys: [key({ revokedAt: NOW })] })), 'key_revoked');
    const envelope = JSON.parse(signed());
    refused(inspect(JSON.stringify({ ...envelope, v: 'anima-envelope/2' }), p), 'unsupported_version');
    expect(calls).toBe(0);
  });
  test('policy cannot enable legacy without a bounded window', () => {
    refused(inspect('LEGACY-OK', policy({ legacy: legacy({ until: undefined }) as never })), 'policy_invalid');
    refused(inspect('LEGACY-OK', policy({ legacy: legacy({ id: '' }) as never })), 'policy_invalid');
  });
});

describe('SE-9 signature validity is not authorization', () => {
  test('a verified envelope exposes no authority, merge or role claim', () => {
    const v = inspect(signed());
    verified(v);
    expect(Object.keys(v).sort()).toEqual(['kind', 'alg', 'authorization', 'automaticMerge', 'envelopeSha256',
      'kid', 'legacy', 'payloadSha256', 'publicKeySha256', 'purpose', 'schemaVersion',
      'signature', 'unproven'].sort());
    expect(JSON.stringify(v)).not.toContain('approve');
  });
  test('refusals expose only fixed fields and never echo input', () => {
    const v = inspect('{"SECRET-TEXT":1}');
    refused(v, 'format');
    expect(Object.keys(v).sort()).toEqual(['authorization', 'automaticMerge', 'kind', 'reason', 'signature'].sort());
    expect(JSON.stringify(v)).not.toContain('SECRET');
  });
  test('a verified payload is data, not a decision the caller may act on', () => {
    const v = inspect(signed({ payload: { decision: 'approve-enhancement' } }));
    verified(v);
    expect(v).not.toHaveProperty('decision');
    expect(v).not.toHaveProperty('approved');
  });
  test('result objects are fresh per call', () => {
    const a = inspect(signed());
    if (a.kind !== 'verified') throw Error('fixture');
    a.unproven.pop();
    const b = inspect(signed());
    if (b.kind !== 'verified') throw Error('fixture');
    expect(b.unproven).toContain('authorization');
  });
});
