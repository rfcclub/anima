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
 */
export interface IssueReceiptLegacyOptions {
  /** Identifier reported as the schema version of a legacy artifact. */
  id?: string;
  /** Epoch ms; from this instant legacy receipts are refused with no fallback. */
  until: number;
  /** Trusted public key (base64 raw Ed25519) for the receipt's key id. */
  publicKey: string;
  /** The exact subject the caller expects; the receipt must match it field by field. */
  subject: unknown;
}

export const ISSUE_RECEIPT_LEGACY_ID = 'anima-issue-authority/v1';

/** Build a bounded legacy reader over the existing receipt verifier. */
export function issueReceiptLegacyPolicy(options: IssueReceiptLegacyOptions): LegacyReadPolicy {
  if (typeof options.until !== 'number' || !Number.isSafeInteger(options.until)) {
    throw new Error('legacy window must be a bounded epoch-ms instant');
  }
  if (typeof options.publicKey !== 'string' || options.publicKey === '') {
    throw new Error('legacy reader requires a trusted public key');
  }
  const id = options.id ?? ISSUE_RECEIPT_LEGACY_ID;
  return {
    id,
    until: options.until,
    read: (encoded: string): boolean =>
      inspectSignedIssueReceipt(encoded, options.subject, options.publicKey).kind === 'signature_matches',
  };
}
