import type { ApiIdentity } from '@/api/generated/models/ApiIdentity';
import { identityReadsGatewayClient } from '@/chain-gateway/chain-gateway.client';
import { isIdentityOnChain } from '@/identity-freeze/identity-freeze';
import { identityChainMirrorDb } from '@/identity-chain-mirror/identity-chain-mirror.db';
import { isRatingInteger } from '@/identity-chain-mirror/completed-ratings';

/** The response copy only. Shared identity fetches also drive permissions. */
export async function displayIdentityScores(
  identity: ApiIdentity
): Promise<ApiIdentity> {
  if (!identity.id || identity.is_anonymous || !isIdentityOnChain())
    return identity;
  try {
    const [state, principal] = await Promise.all([
      identityChainMirrorDb.mirrorChainState(),
      identityChainMirrorDb.principalOfProfile(identity.id)
    ]);
    if (
      !state?.chainId ||
      !principal ||
      (identity.chain_id &&
        identity.chain_id.toLowerCase() !== principal.toLowerCase())
    )
      return identity;
    const head = await identityReadsGatewayClient.getIdentityByPrincipal(
      principal,
      { at: 'head', network: state.chainId }
    );
    if (
      !head ||
      head.mergedInto ||
      !isRatingInteger(head.rep?.total) ||
      !isRatingInteger(head.nic?.total)
    )
      return identity;
    return {
      ...identity,
      rep: Number(head.rep.total),
      cic: Number(head.nic.total),
      level:
        head.level && Number.isSafeInteger(head.level.level)
          ? head.level.level
          : identity.level
    };
  } catch {
    return identity;
  }
}
