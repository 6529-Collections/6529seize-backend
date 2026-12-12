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
      if (hasCode)
        throw e2eeErrors.pqConflict(
          'independent_proof_required',
          'Use an independent wallet or existing device'
        );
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
