import { describe, test, expect } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { acceptEnvelope, inspectEnvelope, type SignaturePolicy } from '../../src/security/signature-envelope';
import { issueReceiptLegacyPolicy, ISSUE_RECEIPT_LEGACY_ID } from '../../src/security/issue-receipt-legacy';

/**
 * Compatibility fixture: the pre-envelope issue-authority receipt keeps
 * verifying through an explicit legacy read policy, inside a bounded window,
 * and always reports authorization as unproven.
 */

const pair = generateKeyPairSync('ed25519');
const publicKey = (pair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).subarray(-32).toString('base64');
const other = generateKeyPairSync('ed25519');
const otherKey = (other.publicKey.export({ type: 'spki', format: 'der' }) as Buffer).subarray(-32).toString('base64');
const NOW = 1_700_000_000_000;
const fields = ['repoId', 'issueId', 'repo', 'number', 'bodySha256', 'issueType', 'decision', 'issuerId', 'keyId', 'policyEpoch'] as const;

function subject() {
  return { repoId: '123', issueId: '456', repo: 'rfcclub/anima', number: 45, bodySha256: 'a'.repeat(64),
    issueType: 'enhancement', decision: 'approve-enhancement', issuerId: 'operator-1', keyId: 'key-1', policyEpoch: 1 };
}
function payload(): unknown[] {
  return ['anima-issue-authority/v1', ...fields.map(f => subject()[f]), 'receipt-1', 1000, 2000];
}
function receipt(p: unknown[] = payload()): string {
  return JSON.stringify([p, sign(null, Buffer.from(JSON.stringify(p)), pair.privateKey).toString('base64')]);
}
const good = receipt();

function policy(over: Partial<SignaturePolicy> = {}): SignaturePolicy {
  return { allowedAlgorithms: ['ed25519'], keys: [{ kid: 'key-1', alg: 'ed25519', purpose: 'issue-authority',
      issuer: 'operator-1', publicKey, notBefore: NOW - 86_400_000, notAfter: NOW + 86_400_000 }],
    purpose: 'issue-authority', issuer: 'operator-1', now: NOW, requireFreshness: false,
    legacy: issueReceiptLegacyPolicy({ until: NOW + 86_400_000, kid: 'key-1', subject: subject() }), ...over };
}

describe('IL-1 compatibility fixture for existing artifacts', () => {
  test('an existing receipt verifies through the legacy adapter and is marked legacy', () => {
    const v = inspectEnvelope(good, policy());
    expect(v.kind).toBe('verified');
    expect(v.signature).toBe('valid');
    expect(v.legacy).toBe(true);
    expect(v.schemaVersion).toBe(ISSUE_RECEIPT_LEGACY_ID);
    // Signature validity never becomes authority or a merge permit.
    expect(v.authorization).toBe('unproven');
    expect(v.automaticMerge).toBe(false);
    expect(v.unproven).toContain('replay');
  });
  test('the legacy adapter does not rewrite the artifact or mint a new one', () => {
    expect(receipt()).toBe(good);
    expect(ISSUE_RECEIPT_LEGACY_ID).toBe('anima-issue-authority/v1');
  });
  test('a receipt signed by an untrusted key is refused', () => {
    const forged = JSON.stringify([payload(), sign(null, Buffer.from(JSON.stringify(payload())), other.privateKey).toString('base64')]);
    expect(inspectEnvelope(forged, policy()).kind).toBe('refused');
  });
  test('a receipt for a different subject is refused by the adapter', () => {
    const mismatched = policy({ legacy: issueReceiptLegacyPolicy({ until: NOW + 1000, kid: 'key-1',
      subject: { ...subject(), number: 46 } }) });
    expect(inspectEnvelope(good, mismatched).kind).toBe('refused');
  });
});

describe('IL-2 migration window and no silent downgrade', () => {
  test('the receipt is refused once the window closes', () => {
    const closed = policy({ now: NOW + 86_400_001 });
    const v = inspectEnvelope(good, closed);
    expect(v.kind).toBe('refused');
    expect((v as { reason: string }).reason).toBe('legacy_disabled');
  });
  test('no legacy policy means the receipt is not silently accepted', () => {
    const v = inspectEnvelope(good, policy({ legacy: undefined } as never));
    expect(v.kind).toBe('refused');
  });
  test('freshness cannot be claimed for a legacy receipt', () => {
    const v = inspectEnvelope(good, policy({ requireFreshness: true, claimNonce: () => true }));
    expect(v.kind).toBe('refused');
    expect((v as { reason: string }).reason).toBe('freshness_unsupported');
  });
  test('a tampered receipt does not become a new-envelope verification', () => {
    const tampered = good.replace('approve-enhancement', 'classify-bug');
    const v = inspectEnvelope(tampered, policy());
    expect(v.kind).toBe('refused');
    expect(v.legacy === false || v.kind === 'refused').toBe(true);
  });
  test('a revoked key refuses both new and legacy artifacts', () => {
    const revoked = policy({ keys: [{ kid: 'key-1', alg: 'ed25519', purpose: 'issue-authority', issuer: 'operator-1',
      publicKey, notBefore: NOW - 86_400_000, notAfter: NOW + 86_400_000, revokedAt: NOW }] });
    expect(inspectEnvelope(good, revoked).kind).toBe('refused');
  });
  test('an unbounded legacy window is rejected at construction, not silently dropped', () => {
    expect(() => issueReceiptLegacyPolicy({ until: undefined as never, kid: 'key-1', subject: subject() })).toThrow();
    expect(() => issueReceiptLegacyPolicy({ until: NOW, kid: '', subject: subject() })).toThrow();
    // An empty id is rejected at construction, not deferred to validatePolicy.
    expect(() => issueReceiptLegacyPolicy({ until: NOW, kid: 'key-1', subject: subject(), id: '' })).toThrow();
    expect(() => issueReceiptLegacyPolicy({ until: NOW, kid: 'key-1', subject: subject() })).not.toThrow();
  });
});

describe('IL-3 the legacy reader is bound to the exact trusted registry entry', () => {
  // Two trusted keys for the same purpose/issuer: only the one the adapter names
  // may verify. A live sibling must never launder a receipt signed by the other.
  const liveSibling = { kid: 'key-2', alg: 'ed25519' as const, purpose: 'issue-authority', issuer: 'operator-1',
    publicKey: otherKey, notBefore: NOW - 86_400_000, notAfter: NOW + 86_400_000 };

  test('a revoked key refuses even when a live key of the same purpose exists', () => {
    const live = { kid: 'key-1', alg: 'ed25519' as const, purpose: 'issue-authority', issuer: 'operator-1',
      publicKey, notBefore: NOW - 86_400_000, notAfter: NOW + 86_400_000 };
    const p = policy({ keys: [liveSibling, { ...live, revokedAt: NOW }] });
    const v = inspectEnvelope(good, p);
    expect(v.kind).toBe('refused');
    expect((v as { reason: string }).reason).toBe('key_revoked');
  });

  test('the reader verifies with the registry key, so key substitution refuses', () => {
    // The policy entry claims key-1 but holds a different public key. The receipt
    // was signed by the real key-1, so verification must fail rather than succeed
    // against whatever material the adapter was handed at construction.
    const swapped = policy({ keys: [{ kid: 'key-1', alg: 'ed25519', purpose: 'issue-authority', issuer: 'operator-1',
      publicKey: otherKey, notBefore: NOW - 86_400_000, notAfter: NOW + 86_400_000 }] });
    expect(inspectEnvelope(good, swapped).kind).toBe('refused');
  });

  test('a kid that is absent from the trusted registry refuses', () => {
    const missing = policy({ legacy: issueReceiptLegacyPolicy({ until: NOW + 1000, kid: 'key-9', subject: subject() }) });
    const v = inspectEnvelope(good, missing);
    expect(v.kind).toBe('refused');
    expect((v as { reason: string }).reason).toBe('unknown_key');
  });

  test('an expired or not-yet-valid bound key refuses', () => {
    for (const [window, reason] of [
      [{ notBefore: NOW + 1, notAfter: NOW + 86_400_000 }, 'key_not_yet_valid'],
      [{ notBefore: NOW - 86_400_000, notAfter: NOW }, 'key_expired'],
    ] as const) {
      const p = policy({ keys: [{ kid: 'key-1', alg: 'ed25519', purpose: 'issue-authority', issuer: 'operator-1',
        publicKey, ...window }] });
      const v = inspectEnvelope(good, p);
      expect(v.kind).toBe('refused');
      expect((v as { reason: string }).reason).toBe(reason);
    }
  });

  test('the historical algorithm is checked against the live allowlist', () => {
    const removed = policy({ allowedAlgorithms: [] });
    const v = inspectEnvelope(good, removed);
    expect(v.kind).toBe('refused');
    expect((v as { reason: string }).reason).toBe('unsupported_algorithm');
  });

  test('a legacy alg that does not match the bound key refuses', () => {
    const mismatched = policy({ legacy: { ...(policy().legacy!), kid: 'key-1',
      alg: 'ed25519', id: ISSUE_RECEIPT_LEGACY_ID },
      keys: [{ kid: 'key-1', alg: 'rsa' as never, purpose: 'issue-authority', issuer: 'operator-1',
        publicKey, notBefore: NOW - 86_400_000, notAfter: NOW + 86_400_000 }] });
    const v = inspectEnvelope(good, mismatched);
    expect(v.kind).toBe('refused');
  });
});

describe('IL-4 a verified receipt is an inspection, not a refusal', () => {
  test('a verified receipt carries no refusal reason and keeps its own variant', () => {
    const v = inspectEnvelope(good, policy());
    // A refusal-shaped result would carry a `reason`; a verified inspection carries
    // the signed material instead and must never be routed through the refusal field.
    expect(v.kind).toBe('verified');
    expect('reason' in v).toBe(false);
    expect(v.signature).toBe('valid');
    expect(v.kind === 'verified' && v.envelopeSha256).toBeTruthy();
    expect(v.kind === 'verified' && v.publicKeySha256).toBeTruthy();
  });
  test('a refused legacy input is refused by the legacy predicate, not by envelope shape', () => {
    const tampered = good.replace('approve-enhancement', 'classify-bug');
    const v = inspectEnvelope(tampered, policy());
    expect(v.kind).toBe('refused');
    expect((v as { reason: string }).reason).toBe('legacy_invalid');
  });
  test('acceptance never turns a legacy receipt into a claimed envelope', () => {
    // Acceptance cannot claim a nonce a receipt does not bind, so it must return the
    // same legacy inspection without ever reporting the artifact as fresh.
    let claimed = 0;
    const p = policy({ requireFreshness: false, claimNonce: () => { claimed += 1; return true; } });
    const v = acceptEnvelope(good, p);
    expect(v.kind).toBe('verified');
    if (v.kind !== 'verified') throw Error('fixture');
    expect(v.legacy).toBe(true);
    expect(v.unproven).toContain('replay');
    expect(v.authorization).toBe('unproven');
    expect(v.automaticMerge).toBe(false);
    expect(claimed).toBe(0);
  });
});
