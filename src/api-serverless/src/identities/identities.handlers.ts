import { getAuthenticationContext } from '@/api/auth/auth';
import type {
  GetIdentityActivityRequest,
  GetIdentityActivityResponse,
  GetIdentityByKeyRequest,
  GetIdentityByKeyResponse,
  GetIdentityByWalletRequest,
  GetIdentityByWalletResponse,
  GetIdentityMuteStateRequest,
  GetIdentityMuteStateResponse,
  GetIdentitySubscriptionsRequest,
  GetIdentitySubscriptionsResponse,
  SearchIdentitiesRequest,
  SearchIdentitiesResponse
} from '@/api/generated/routes/operations';
import { identitiesActivityApiService } from '@/api/identities/identities.activity.api.service';
import { identitiesService } from '@/api/identities/identities.service';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { identitySubscriptionsDb } from '@/api/identity-subscriptions/identity-subscriptions.db';
import { identityMutesApiService } from '@/api/identity-mutes/identity-mutes.api.service';
import { rejectProxySession } from '@/api/proxy-session-guard';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { WALLET_REGEX } from '@/constants';
import { ActivityEventTargetType } from '@/entities/IActivityEvent';
import { ProfileClassification } from '@/entities/IProfile';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import { numbers } from '@/numbers';
import { Timer } from '@/time';
import * as Joi from 'joi';

/** The search query as Express parsed it: validation works on a copy. */
interface SearchIdentitiesRawQuery {
  handle?: string;
  limit?: string;
  wave_id?: string;
  group_id?: string;
  ignore_authenticated_user?: boolean;
  classification?: ProfileClassification;
  subclassification?: string;
}

interface IdentitySearchFilters {
  classification?: ProfileClassification;
  subclassification?: string;
}

const IdentitySearchFiltersSchema = Joi.object<IdentitySearchFilters>({
  classification: Joi.string()
    .valid(...Object.values(ProfileClassification))
    .optional(),
  subclassification: Joi.string().trim().min(1).max(255).optional()
});

export async function handleSearchIdentities(
  req: SearchIdentitiesRequest
): Promise<SearchIdentitiesResponse> {
  const query = req.query as unknown as SearchIdentitiesRawQuery;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req);
  const handle = query.handle?.trim() ?? null;
  if (handle !== null && handle.length < 3) {
    throw new BadRequestException(`Handle must be at least 3 characters.`);
  }
  const limit = numbers.parseIntOrNull(query.limit) ?? 20;
  if (limit < 1 || limit > 100) {
    throw new BadRequestException(`Limit must be between 1 and 100.`);
  }
  const wave_id = query.wave_id ?? null;
  const group_id = query.group_id ?? null;
  const { classification, subclassification } = getValidatedByJoiOrThrow(
    {
      classification: query.classification,
      subclassification: query.subclassification
    },
    IdentitySearchFiltersSchema
  );
  const profiles = await identitiesService.searchIdentities(
    {
      handle,
      limit,
      wave_id,
      group_id,
      classification: classification ?? null,
      subclassification: subclassification ?? null
    },
    { authenticationContext, timer }
  );
  if (!query.ignore_authenticated_user) {
    return profiles;
  }
  return profiles.filter(
    (it) => it.id !== authenticationContext.authenticatedProfileId
  );
}

export async function handleGetIdentityByKey(
  req: GetIdentityByKeyRequest
): Promise<GetIdentityByKeyResponse> {
  const identityKey = req.params.identity_key.toLowerCase();
  const timer = Timer.getFromRequest(req);
  const identity =
    await identityFetcher.getIdentityAndConsolidationsByIdentityKey(
      { identityKey },
      { timer }
    );
  if (!identity) {
    throw new NotFoundException(`Identity ${identityKey} not found`);
  }
  return identity;
}

export async function handleGetIdentityByWallet(
  req: GetIdentityByWalletRequest
): Promise<GetIdentityByWalletResponse> {
  const wallet = req.params.wallet.toLowerCase();
  if (!WALLET_REGEX.test(wallet)) {
    throw new BadRequestException(`Invalid wallet ${wallet}`);
  }
  const identity =
    await identityFetcher.getIdentityAndConsolidationsByIdentityKey(
      { identityKey: wallet },
      { timer: Timer.getFromRequest(req) }
    );
  if (!identity) {
    throw new NotFoundException(`Identity ${wallet} not found`);
  }
  return identity;
}

export async function handleGetIdentityActivity(
  req: GetIdentityActivityRequest
): Promise<GetIdentityActivityResponse> {
  const timer = Timer.getFromRequest(req);
  return identitiesActivityApiService.getIdentityActivity(
    { identity: req.params.id },
    { timer }
  );
}

export async function handleGetIdentityMuteState(
  req: GetIdentityMuteStateRequest
): Promise<GetIdentityMuteStateResponse> {
  const authenticationContext = await getAuthenticationContext(req);
  const timer = Timer.getFromRequest(req);
  return identityMutesApiService.getIdentityMuteState(req.params.id, {
    authenticationContext,
    timer
  });
}

export async function handleGetIdentitySubscriptions(
  req: GetIdentitySubscriptionsRequest
): Promise<GetIdentitySubscriptionsResponse> {
  const authenticationContext = await getAuthenticationContext(req);
  const timer = Timer.getFromRequest(req);
  const authenticatedProfileId = authenticationContext.getActingAsId();
  if (!authenticatedProfileId) {
    throw new ForbiddenException(`Please create a profile first`);
  }
  rejectProxySession(
    authenticationContext,
    `Proxies cannot manage identity subscriptions`
  );
  const profileId = await identityFetcher.getProfileIdByIdentityKey(
    { identityKey: req.params.id },
    { authenticationContext, timer }
  );
  if (!profileId) {
    return { actions: [], follows_viewer: false };
  }
  const [overviews, reverseActions] = await Promise.all([
    identityFetcher.getOverviewsByIds([profileId], {
      authenticationContext,
      timer
    }),
    profileId === authenticatedProfileId
      ? []
      : identitySubscriptionsDb.findIdentitySubscriptionActionsOfTarget({
          subscriber_id: profileId,
          target_id: authenticatedProfileId,
          target_type: ActivityEventTargetType.IDENTITY
        })
  ]);
  return {
    actions: overviews[profileId]?.subscribed_actions ?? [],
    follows_viewer: reverseActions.length > 0
  };
}
