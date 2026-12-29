import { MAX_STORABLE_DELEGATION_TOKEN_ID } from '@/delegation-row';
import {
  ChainDelegation,
  ChainIdentity
} from '@/chain-gateway/chain-gateway.types';
import { USE_CASE_AIRDROPS, USE_CASE_ALL, USE_CASE_MINTING } from '@/constants';
import { CHAIN_BLOCK_BASE, NEVER_EXPIRES } from './identity-plan';

/**
 * The use cases (all, minting, airdrops) an identity with an AccountPolicy
 * answers from its own identity records alone (CHAIN-SPEC 1.14).
 */
export const IDENTITY_RECORDS_ONLY_USE_CASES: ReadonlySet<number> = new Set([
  USE_CASE_ALL,
  USE_CASE_MINTING,
  USE_CASE_AIRDROPS
]);

/**
 * Whether a delegation record counts for 6529.io's readers, as the chain
 * answers them (CHAIN-SPEC 1.14): while the identity a wallet is bound to
 * holds an AccountPolicy record (in force or pending) at the read's
 * height, that wallet's own records (set or imported) of use case 1, 2 or
 * 3 don't count; its identity's records do. `holderIdentity`: the identity
 * a wallet-held record's wallet is bound to at the read (null: unbound).
 * Identity-held records, other use cases, and wallets whose identity has no
 * policy (or a gateway without the field) count as before.
 */
export function countsForReaders(
  record: ChainDelegation,
  holderIdentity: ChainIdentity | null | undefined
): boolean {
  if (record.scope !== 'wallet') return true;
  if (!IDENTITY_RECORDS_ONLY_USE_CASES.has(Number(record.useCase))) return true;
  return holderIdentity?.hasPolicy !== true;
}

/** A row of 6529.io's delegations table, as the chain's records give it. */
export interface DelegationRowWrite {
  readonly block: number;
  readonly from_address: string;
  readonly to_address: string;
  readonly collection: string;
  readonly use_case: number;
  readonly expiry: number;
  readonly all_tokens: boolean;
  readonly token_id: number;
}

/**
 * A chain delegation record as the delegations row of one wallet: imported
 * records keep their Ethereum block, records set on the chain sit above
 * CHAIN_BLOCK_BASE; "never" (0) expires at 6529.io's never date. Null for a
 * token id the column can't hold.
 */
export function toDelegationRow(
  wallet: string,
  record: ChainDelegation
): DelegationRowWrite | null {
  let tokenId = 0;
  if (!record.allTokens) {
    try {
      const big = BigInt(record.tokenId);
      if (big > MAX_STORABLE_DELEGATION_TOKEN_ID) return null;
      tokenId = Number(big);
    } catch {
      return null;
    }
  }
  // Expiry 0 means never, as on NFTDelegation.
  let expiry = NEVER_EXPIRES;
  try {
    const big = BigInt(record.expiry);
    expiry =
      big > BigInt(0) && big < BigInt(NEVER_EXPIRES)
        ? Number(big)
        : NEVER_EXPIRES;
  } catch {
    expiry = NEVER_EXPIRES;
  }
  const block =
    record.source === 'imported' && record.ethBlock
      ? Number(record.ethBlock)
      : CHAIN_BLOCK_BASE + Number(record.setHeight);
  return {
    block,
    from_address: wallet.toLowerCase(),
    to_address: record.delegate.toLowerCase(),
    collection: record.collection.toLowerCase(),
    use_case: Number(record.useCase),
    expiry,
    all_tokens: !!record.allTokens,
    token_id: tokenId
  };
}
