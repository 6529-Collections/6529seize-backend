import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { identitiesDb } from '@/identities/identities.db';
import {
  chainIdentityReads,
  identityReadsFromChain
} from '@/identity-chain-mirror/chain-identity-reads';
import type { RequestContext } from '@/request.context';
import { wavesChainMirrorDb } from '@/waves-chain-mirror/waves-chain-mirror.db';
import { profileProxyApiService } from '@/api/proxies/proxy.api.service';
import { word } from '@/api/waves/wave-completed-display';

// Only a verified acting account can receive a personal display projection.
// Cached role claims alone cannot establish that the delegation still exists.
export async function voteViewer(
  ctx: RequestContext,
  remainingMs: () => number
) {
  const auth = ctx.authenticationContext;
  const action = ProfileProxyActionType.READ_WAVE;
  try {
    if (
      !auth?.authenticatedWallet ||
      !auth.authenticatedProfileId ||
      !auth.hasRightsTo(action)
    )
      return null;
    const voter = auth.getActingAsId();
    const actor = auth.authenticatedProfileId;
    if (!voter) return null;
    remainingMs();
    const current = identityReadsFromChain()
      ? (
          await chainIdentityReads.byWallet(
            auth.authenticatedWallet.toLowerCase()
          )
        )?.profile_id
      : await identitiesDb.getProfileIdByWallet(
          auth.authenticatedWallet,
          ctx.timer
        );
    remainingMs();
    if (current !== actor) return null;
    if (
      actor !== voter &&
      !(await profileProxyApiService.hasActiveProxyAction({
        granted_by_profile_id: voter,
        granted_to_profile_id: actor,
        action
      }))
    )
      return null;
    remainingMs();
    const ids = await chainIdResolver.toChainIds('identity', [voter], ctx);
    const principal = ids.get(voter);
    if (!word(principal)) return null;
    remainingMs();
    const verified = await wavesChainMirrorDb.profilesOfPrincipals([principal]);
    if (
      verified.get(principal) !== voter ||
      ctx.authenticationContext !== auth ||
      auth.getActingAsId() !== voter ||
      !auth.hasRightsTo(action)
    )
      return null;
    return { voter, principal };
  } catch {
    return null;
  }
}
