import { inspectSignedIssueReceipt } from '../review-loop/issue-signature';
import type { LegacyReadPolicy } from './signature-envelope';

/**
 * Explicit legacy read policy for the pre-envelope issue-authority receipt
 * (`anima-issue-authority/v1`, a two-element JSON array signed with Ed25519).
 *
 * This is a read-only adapter: it does not re-sign, migrate or rewrite any
 * existing receipt, and it does not turn a signature match into authority. It
 * exists so an old receipt keeps verifying while the versioned envelope is
 * adopted, and it stops accepting anything once its window closes.
 *
 * It never captures key material of its own: the adapter names the trusted
 * registry entry (`kid`) it is bound to, and the legacy verifier is handed the
 * public key of that very entry, so the key whose validity and revocation were
 * checked is always the key that verifies.
 */
export interface IssueReceiptLegacyOptions {
  /** Identifier reported as the schema version of a legacy artifact. */
  id?: string;
  /** Epoch ms; from this instant legacy receipts are refused with no fallback. */
  until: number;
  /** Trusted registry entry (key id) that must exist, be live and unrevoked. */
  kid: string;
  /** The exact subject the caller expects; the receipt must match it field by field. */
  subject: unknown;
}

export const ISSUE_RECEIPT_LEGACY_ID = 'anima-issue-authority/v1';

/**
 * The only historical algorithm this artifact kind ever used. It is still
 * checked against the compiled algorithms and the caller's `allowedAlgorithms`,
 * so retiring it from either allowlist retires the whole legacy path.
 */
const ISSUE_RECEIPT_LEGACY_ALG = 'ed25519' as const;

/** Build a bounded legacy reader over the existing receipt verifier. */
export function issueReceiptLegacyPolicy(options: IssueReceiptLegacyOptions): LegacyReadPolicy {
  if (typeof options.until !== 'number' || !Number.isSafeInteger(options.until)) {
    throw new Error('legacy window must be a bounded epoch-ms instant');
  }
  // Reject an empty id at construction instead of deferring it to validatePolicy.
  if (options.id !== undefined && (typeof options.id !== 'string' || options.id === '')) {
    throw new Error('legacy reader id must be a non-empty string');
  }
  if (typeof options.kid !== 'string' || options.kid === '') {
    throw new Error('legacy reader requires a trusted key id');
  }
  const id = options.id === undefined ? ISSUE_RECEIPT_LEGACY_ID : options.id;
  return {
    id,
    until: options.until,
    kid: options.kid,
    alg: ISSUE_RECEIPT_LEGACY_ALG,
    read: (encoded: string, trustedPublicKey: string): boolean =>
      inspectSignedIssueReceipt(encoded, options.subject, trustedPublicKey).kind === 'signature_matches',
  };
}
