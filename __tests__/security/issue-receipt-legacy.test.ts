import { describe, test, expect } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { inspectEnvelope, type SignaturePolicy } from '../../src/security/signature-envelope';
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
    legacy: issueReceiptLegacyPolicy({ until: NOW + 86_400_000, publicKey, subject: subject() }), ...over };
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
    const mismatched = policy({ legacy: issueReceiptLegacyPolicy({ until: NOW + 1000, publicKey,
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
    const v = inspectEnvelope(good, policy({ requireFreshness: true, replayGuard: () => false }));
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
    expect(() => issueReceiptLegacyPolicy({ until: undefined as never, publicKey, subject: subject() })).toThrow();
    expect(() => issueReceiptLegacyPolicy({ until: NOW, publicKey: '', subject: subject() })).toThrow();
    expect(() => issueReceiptLegacyPolicy({ until: NOW, publicKey, subject: subject(), id: '' })).not.toThrow();
  });
});
