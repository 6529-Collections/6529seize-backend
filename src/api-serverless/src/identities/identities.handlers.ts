import { displayIdentityScores } from './display-identity-scores';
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
  MuteIdentityRequest,
  MuteIdentityResponse,
  SearchIdentitiesRequest,
  SearchIdentitiesResponse,
  SubscribeToIdentityActionsRequest,
  SubscribeToIdentityActionsResponse,
  UnmuteIdentityRequest,
  UnmuteIdentityResponse,
  UnsubscribeFromIdentityActionsRequest,
  UnsubscribeFromIdentityActionsResponse
} from '@/api/generated/routes/operations';
import { ApiIdentitySubscriptionActions } from '@/api/generated/models/ApiIdentitySubscriptionActions';
import { ApiIdentitySubscriptionTargetAction } from '@/api/generated/models/ApiIdentitySubscriptionTargetAction';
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
  search?: string;
  only_profile_owners?: boolean;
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

const IDENTITY_SEARCH_MIN_LENGTH = 3;
const IDENTITY_SEARCH_MAX_LENGTH = 100;

/**
 * The text the request searches by: `search` (handle, ENS name or wallet
 * address) or the older `handle` (handles only), never both.
 */
function getIdentitySearchText(query: SearchIdentitiesRawQuery): {
  handle: string | null;
  search: string | null;
} {
  const handle = query.handle?.trim() ?? null;
  if (handle !== null && handle.length < IDENTITY_SEARCH_MIN_LENGTH) {
    throw new BadRequestException(`Handle must be at least 3 characters.`);
  }
  const search = query.search?.trim() ?? null;
  if (search === null) {
    return { handle, search };
  }
  if (handle !== null) {
    throw new BadRequestException(`Send search or handle, not both.`);
  }
  if (
    search.length < IDENTITY_SEARCH_MIN_LENGTH ||
    search.length > IDENTITY_SEARCH_MAX_LENGTH
  ) {
    throw new BadRequestException(
      `Search must be between 3 and 100 characters.`
    );
  }
  return { handle, search };
}

export async function handleSearchIdentities(
  req: SearchIdentitiesRequest
): Promise<SearchIdentitiesResponse> {
  const query = req.query as unknown as SearchIdentitiesRawQuery;
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req);
  const { handle, search } = getIdentitySearchText(query);
  // The spec types the flag as a boolean; the raw query value is a string.
  const only_profile_owners = String(query.only_profile_owners) === 'true';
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
      search,
      only_profile_owners,
      limit,
      wave_id,
      group_id,
      classification: classification ?? null,
      subclassification: subclassification ?? null
    },
    { authenticationContext, timer }
  );
  // A caller without a profile has none to leave out. Comparing ids anyway
  // would drop every wallet that has no profile: its id is null too.
  const callerProfileId = authenticationContext.authenticatedProfileId;
  if (!query.ignore_authenticated_user || !callerProfileId) {
    return profiles;
  }
  return profiles.filter((it) => it.id !== callerProfileId);
}

export async function handleGetIdentityByKey(
  req: GetIdentityByKeyRequest
): Promise<GetIdentityByKeyResponse> {
  const identityKey = req.params.identity_key.toLowerCase();
  const timer = Timer.getFromRequest(req);
  const identity =
    await identityFetcher.getIdentityAndConsolidationsByIdentityKey(
      { identityKey },
      { timer, profileDisplay: true }
    );
  if (!identity) {
    throw new NotFoundException(`Identity ${identityKey} not found`);
  }
  const visible = await displayIdentityScores(identity);
  req.res?.setHeader(
    'X-6529-Display',
    visible === identity ? 'finalized' : 'completed'
  );
  return visible;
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
      { timer: Timer.getFromRequest(req), profileDisplay: true }
    );
  if (!identity) {
    throw new NotFoundException(`Identity ${wallet} not found`);
  }
  const visible = await displayIdentityScores(identity);
  req.res?.setHeader(
    'X-6529-Display',
    visible === identity ? 'finalized' : 'completed'
  );
  return visible;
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

export async function handleMuteIdentity(
  req: MuteIdentityRequest
): Promise<MuteIdentityResponse> {
  const authenticationContext = await getAuthenticationContext(req);
  const timer = Timer.getFromRequest(req);
  return identityMutesApiService.muteIdentity(req.params.id, {
    authenticationContext,
    timer
  });
}

export async function handleUnmuteIdentity(
  req: UnmuteIdentityRequest
): Promise<UnmuteIdentityResponse> {
  const authenticationContext = await getAuthenticationContext(req);
  const timer = Timer.getFromRequest(req);
  return identityMutesApiService.unmuteIdentity(req.params.id, {
    authenticationContext,
    timer
  });
}

const IdentitySubscriptionActionsSchema =
  Joi.object<ApiIdentitySubscriptionActions>({
    actions: Joi.array()
      .items(
        Joi.string().valid(
          ...Object.values(ApiIdentitySubscriptionTargetAction)
        )
      )
      .required()
  });

/**
 * The caller's profile id, the validated actions and the target's primary
 * wallet: what subscribing and unsubscribing both start with.
 */
async function prepareIdentitySubscriptionChange(
  req: SubscribeToIdentityActionsRequest | UnsubscribeFromIdentityActionsRequest
): Promise<{
  subscriber: string;
  actions: ApiIdentitySubscriptionTargetAction[];
  identityAddress: string;
}> {
  const authenticationContext = await getAuthenticationContext(req);
  const timer = Timer.getFromRequest(req);
  const subscriber = authenticationContext.getActingAsId();
  if (!subscriber) {
    throw new ForbiddenException(`Please create a profile first`);
  }
  rejectProxySession(
    authenticationContext,
    `Proxies cannot manage identity subscriptions`
  );
  const request = getValidatedByJoiOrThrow(
    req.body as unknown,
    IdentitySubscriptionActionsSchema
  );
  const identityKey = req.params.id;
  const identityAddress = await identityFetcher
    .getIdentityAndConsolidationsByIdentityKey(
      { identityKey },
      { timer, authenticationContext }
    )
    .then((it) => it?.primary_wallet);
  if (!identityAddress) {
    throw new NotFoundException(`Identity ${identityKey} not found`);
  }
  return { subscriber, actions: request.actions, identityAddress };
}

export async function handleSubscribeToIdentityActions(
  req: SubscribeToIdentityActionsRequest
): Promise<SubscribeToIdentityActionsResponse> {
  const { subscriber, actions, identityAddress } =
    await prepareIdentitySubscriptionChange(req);
  const activeActions = await identitiesService.addIdentitySubscriptionActions({
    identityAddress,
    subscriber,
    actions
  });
  return { actions: activeActions };
}

export async function handleUnsubscribeFromIdentityActions(
  req: UnsubscribeFromIdentityActionsRequest
): Promise<UnsubscribeFromIdentityActionsResponse> {
  const { subscriber, actions, identityAddress } =
    await prepareIdentitySubscriptionChange(req);
  const activeActions =
    await identitiesService.removeIdentitySubscriptionActions({
      identityAddress,
      subscriber,
      actions: actions.filter(
        (it) => it !== ApiIdentitySubscriptionTargetAction.DropVoted
      )
    });
  return { actions: activeActions };
}
