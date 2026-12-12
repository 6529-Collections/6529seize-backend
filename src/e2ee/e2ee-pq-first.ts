import { TypedDataEncoder, recoverAddress } from 'ethers';
import { E2EE_PQ_DOMAIN } from '@/e2ee/e2ee-pq';
import { E2eeContractWalletVerifier } from '@/e2ee/e2ee-grant';
import { verifyE2eeEd25519 } from '@/e2ee/e2ee-digests';
import { e2eeErrors } from '@/e2ee/e2ee-errors';

const HOUR = 60 * 60 * 1000;
export const PQ_FIRST_WAIT_MS = 48 * HOUR;
export const PQ_FIRST_EXPIRY_MS = 7 * 24 * HOUR;
export const PQ_FIRST_RETRY_MS = 24 * HOUR;
export const PQ_FIRST_PERIOD_MS = 30 * PQ_FIRST_RETRY_MS;
export const PQ_FIRST_MAX_REQUESTS = 3;
export const PQ_FIRST_LIMITS = {
  read: { scope: 'pf-get', limit: 240, windowMs: HOUR },
  signed: { scope: 'pf-write', limit: 120, windowMs: HOUR },
  cancel: { scope: 'pf-cancel', limit: 120, windowMs: HOUR },
  rpc: { scope: 'pf-rpc', limit: 120, windowMs: HOUR }
} as const;
// Developer diagnostics. The web maps the machine code and reason to local text.
export const PQ_FIRST_CONFLICT_MESSAGES = {
  acknowledgement_too_late:
    'The confirmation wait would reach or exceed request expiry',
  actor_not_eligible: 'The actor cannot cancel this request',
  backup_changed: 'The active backup differs from the proposed backup',
  confirmation_too_early:
    'The confirmation wait has not elapsed or the confirmation challenge is unavailable',
  enrolled: 'The profile already has a different post-quantum enrolment',
  enrolment_disabled: 'Post-quantum enrolment is currently disabled',
  first_enrolment_required: 'Use a reviewed first enrolment request',
  independent_proof_required:
    'The request requires an eligible independent wallet or device',
  notice_already_received: 'An actor has already acknowledged the notice',
  notice_not_received: 'The confirming actor has not acknowledged this notice',
  notice_unavailable: 'The stored notice is unavailable',
  primary_too_recent:
    'The primary wallet lacks 48 hours of verified continuity',
  primary_wallet_required: 'The proposal must use the current primary wallet',
  request_changed: 'The request or its identity snapshot has changed',
  request_limit: 'The first enrolment request limit has been reached',
  request_not_pending: 'The specified request is no longer pending',
  request_not_ready: 'The request is outside its confirmation window',
  request_pending: 'A different first enrolment request is pending',
  request_used: 'The request identifier has already been used',
  stale_challenge: 'The signed challenge does not match the current action'
} as const;

export function firstEnrolmentConflict(
  reason: keyof typeof PQ_FIRST_CONFLICT_MESSAGES
) {
  return e2eeErrors.pqConflict(reason, PQ_FIRST_CONFLICT_MESSAGES[reason]);
}

export type PqFirstAction = 'request' | 'acknowledge' | 'confirm' | 'cancel';

interface FirstIntent {
  request_id: string;
  device_key: string;
  root_key_hash: string;
  primary_wallet: string;
  expected_backup_id: string;
  challenge: string;
}

/** Separate, action-bound authorization. The ordinary enrolment signature
 * authenticates the stored proposal but cannot acknowledge or activate it. */
export function buildE2eePqFirstIntent(
  action: PqFirstAction,
  profile: string,
  notice: FirstIntent,
  actor: string
) {
  return {
    domain: E2EE_PQ_DOMAIN,
    primaryType: 'PqFirstEnrolmentIntent',
    types: {
      PqFirstEnrolmentIntent: [
        { name: 'action', type: 'string' },
        { name: 'profile', type: 'string' },
        { name: 'requestId', type: 'bytes32' },
        { name: 'deviceKey', type: 'bytes32' },
        { name: 'rootKeyHash', type: 'bytes32' },
        { name: 'primaryWallet', type: 'address' },
        { name: 'backupId', type: 'string' },
        { name: 'actor', type: 'string' },
        { name: 'challenge', type: 'bytes32' }
      ]
    },
    message: {
      action,
      profile,
      requestId: notice.request_id,
      deviceKey: notice.device_key,
      rootKeyHash: notice.root_key_hash,
      primaryWallet: notice.primary_wallet,
      backupId: notice.expected_backup_id,
      actor,
      challenge: notice.challenge
    }
  };
}

export async function verifyE2eePqFirstIntent(
  profile: string,
  notice: FirstIntent,
  proof: { action: PqFirstAction; actor: string; signature: string },
  verifier: E2eeContractWalletVerifier
): Promise<void> {
  const { action, actor, signature } = proof;
  const data = buildE2eePqFirstIntent(action, profile, notice, actor);
  const digest = TypedDataEncoder.hash(data.domain, data.types, data.message);
  if (/^0x[0-9a-f]{64}$/.test(actor)) {
    const bytes = Buffer.from(signature, 'base64');
    if (
      bytes.length === 64 &&
      bytes.toString('base64') === signature &&
      verifyE2eeEd25519(actor, digest, '0x' + bytes.toString('hex'))
    )
      return;
  } else if (
    /^0x[0-9a-f]{40}$/.test(actor) &&
    /^0x(?:[0-9a-fA-F]{2})+$/.test(signature)
  ) {
    let ownKey = false;
    try {
      ownKey = recoverAddress(digest, signature).toLowerCase() === actor;
    } catch {
      // Contract-wallet signatures can have a different encoding.
    }
    // Independent proofs require a direct EOA signature. A Safe may share
    // control with the primary even if both have long membership histories.
    if (action === 'acknowledge' || action === 'confirm') {
      if (!ownKey) throw e2eeErrors.badPqEnrolment('signer_mismatch');
      let hasCode;
      try {
        hasCode = await verifier.hasCode(actor);
      } catch {
        throw e2eeErrors.badPqEnrolment('contract_wallet_unavailable');
      }
      if (hasCode) throw firstEnrolmentConflict('independent_proof_required');
      return;
    }
    if (ownKey) return;
    try {
      if (
        (await verifier.hasCode(actor)) &&
        (await verifier.isValidSignature(actor, digest, signature))
      )
        return;
    } catch {
      throw e2eeErrors.badPqEnrolment('contract_wallet_unavailable');
    }
  }
  throw e2eeErrors.badPqEnrolment('signer_mismatch');
}
