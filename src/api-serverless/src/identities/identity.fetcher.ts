import { isIdentityOnChain } from '@/identity-freeze/identity-freeze';
import { chainWalletTdhs } from '@/identity-chain-mirror/chain-tdh';
import { formatConsolidationDisplay } from '@/consolidation-display';
import {
  identitiesDb,
  IdentitiesDb,
  IdentityTextSearchFilters
} from '../../../identities/identities.db';
import { UUID_REGEX, WALLET_REGEX } from '@/constants';
import { cicDb, CicDb } from '@/cic/cic.db';
import { collections } from '@/collections';
import { ratingsDb, RatingsDb } from '@/rates/ratings.db';
import {
  EthereumRpcClient,
  getEthereumRpcClient
} from '@/ethereum-rpc/ethereum-rpc-client';
import { IdentityEntity } from '../../../entities/IIdentity';
import { RequestContext } from '../../../request.context';
import { ApiDropResolvedIdentityProfile } from '../generated/models/ApiDropResolvedIdentityProfile';
import { ApiDropResolvedIdentityProfileV2 } from '../generated/models/ApiDropResolvedIdentityProfileV2';
import { ApiIdentity } from '../generated/models/ApiIdentity';
import { getLevelFromScore } from '../../../profiles/profile-level';
import { ConnectionWrapper } from '../../../sql-executor';
import { ApiProfileMin } from '../generated/models/ApiProfileMin';
import { ApiProfileRepCategorySummary } from '../generated/models/ApiProfileRepCategorySummary';
import { ActivityEventTargetType } from '../../../entities/IActivityEvent';
import { ApiIdentitySubscriptionTargetAction } from '../generated/models/ApiIdentitySubscriptionTargetAction';
import {
  identitySubscriptionsDb,
  IdentitySubscriptionsDb
} from '../identity-subscriptions/identity-subscriptions.db';
import { ApiProfileClassification } from '../generated/models/ApiProfileClassification';
import { NotFoundException } from '../../../exceptions';
import { ApiCommunityMemberMinimal } from '../generated/models/ApiCommunityMemberMinimal';
import { enums } from '../../../enums';
import { profileWavesDb } from '@/profiles/profile-waves.db';
import { ApiIdentityOverview } from '@/api/generated/models/ApiIdentityOverview';
import { isError } from 'ethers';
import {
  chainIdentityReads,
  identityReadsFromChain
} from '@/identity-chain-mirror/chain-identity-reads';
import { identityReadsShadow } from '@/identity-chain-mirror/identity-reads-shadow';
import {
  chainIdResolver,
  ChainIdResolver
} from '@/chain-ids/chain-id.resolver';
import { chainIdOf } from '@/waves-chain-mirror/waves-chain-mirror.ids';
import {
  identityChainIdOf,
  identityChainIds,
  IdentityChainIds
} from '@/identities/identity-chain-ids';
import {
  ValidatorBadges,
  validatorBadges,
  validatorSinceOf
} from '@/validators/validator-badges';

export type CommunityMemberMinimalSearchSort = 'level';

const COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH = {
  exact: 300,
  prefix: 200,
  substring: 100,
  ensOrWallet: 50,
  none: 0
} as const;

const COMMUNITY_MEMBER_SEARCH_CANDIDATE_MULTIPLIER = 3;

/**
 * The primary address of the overview getApiIdentityOverviewsByIds gives
 * an id with no identity found.
 */
export const NOT_FOUND_PRIMARY_ADDRESS = 'UNKNOWN';

// The public profile must follow the chain after cutover. The separate
// rollout of login and permission reads remains under its own flag.
type IdentityLookup = RequestContext & { readonly profileDisplay?: boolean };

function readsChainIdentity(ctx: IdentityLookup): boolean {
  return (
    identityReadsFromChain() ||
    (ctx.profileDisplay === true && isIdentityOnChain())
  );
}

export class IdentityFetcher {
  constructor(
    private readonly identitiesDb: IdentitiesDb,
    private readonly identitySubscriptionsDb: IdentitySubscriptionsDb,
    private readonly cicDb: CicDb,
    private readonly ratingsDb: RatingsDb,
    private readonly supplyRpc: () => Pick<EthereumRpcClient, 'resolveName'>,
    private readonly identityChainIds: Pick<
      IdentityChainIds,
      'findByProfileIds'
    >,
    private readonly chainIds?: Pick<ChainIdResolver, 'toSiteIds'>,
    private readonly validators?: Pick<
      ValidatorBadges,
      'getValidatorSinceByProfileIds'
    >
  ) {}

  /** The validator badges given, else the shared ones. */
  private get validatorBadges(): Pick<
    ValidatorBadges,
    'getValidatorSinceByProfileIds'
  > {
    return this.validators ?? validatorBadges;
  }

  /**
   * The resolver given, else the shared one, read when it is used: an
   * import cycle could leave the shared one undefined while this is built.
   */
  private get chainIdLookup(): Pick<ChainIdResolver, 'toSiteIds'> {
    return this.chainIds ?? chainIdResolver;
  }

  private resolveApiProfileClassification(
    classification: string | null
  ): ApiProfileClassification {
    return classification
      ? (enums.resolve(ApiProfileClassification, classification) ??
          ApiProfileClassification.Pseudonym)
      : ApiProfileClassification.Pseudonym;
  }

  public async getProfileIdByIdentityKeyOrThrow(
    { identityKey }: { identityKey: string },
    ctx: RequestContext
  ): Promise<string> {
    const id = await this.getProfileIdByIdentityKey({ identityKey }, ctx);
    if (!id) {
      throw new NotFoundException(
        `Profile not found for identity ${identityKey}`
      );
    }
    return id;
  }

  public async getProfileIdByIdentityKey(
    { identityKey }: { identityKey: string },
    ctx: RequestContext
  ): Promise<string | null> {
    return await this.getIdentityAndConsolidationsByIdentityKey(
      { identityKey },
      ctx
    ).then((identity) => identity?.id ?? null);
  }

  public async getIdentityAndConsolidationsByIdentityKey(
    { identityKey }: { identityKey: string },
    ctx: IdentityLookup
  ): Promise<ApiIdentity | null> {
    const key = identityKey.toLowerCase();
    try {
      ctx.timer?.start(
        `${this.constructor.name}->getIdentityAndConsolidationsByIdentityKey(${key})`
      );
      if (UUID_REGEX.exec(key)) {
        return this.getIdentityAndConsolidationsByProfileId(key, ctx);
      } else if (chainIdOf(key)) {
        return await this.getIdentityAndConsolidationsByChainId(key, ctx);
      } else if (key.endsWith('.eth')) {
        return await this.getIdentityAndConsolidationsByEnsName(key, ctx);
      } else if (WALLET_REGEX.exec(key)) {
        return await this.getIdentityAndConsolidationsByWallet(key, ctx);
      }
      return await this.getIdentityAndConsolidationsByHandle(key, ctx);
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->getIdentityAndConsolidationsByIdentityKey(${key})`
      );
    }
  }

  /** An identity by its principal's chain id; null when it isn't known. */
  private async getIdentityAndConsolidationsByChainId(
    chainId: string,
    ctx: RequestContext
  ): Promise<ApiIdentity | null> {
    const profileId = (
      await this.chainIdLookup.toSiteIds('identity', [chainId], ctx)
    ).get(chainId);
    return profileId
      ? this.getIdentityAndConsolidationsByProfileId(profileId, ctx)
      : null;
  }

  public async getApiIdentityOverviewsByIds(
    ids: string[],
    ctx: RequestContext
  ): Promise<Record<string, ApiIdentityOverview>> {
    ctx.timer?.start(`${this.constructor.name}->getApiIdentityOverviewsByIds`);
    try {
      const [
        identities,
        subscribedActions,
        mainStageSubmissions,
        mainStageWins,
        artistOfPrevoteCards,
        profileWaves,
        chainIds,
        validatorSince
      ] = await Promise.all([
        this.identitiesDb.getIdentitiesForOverviewsByIds(ids, ctx),
        this.getSubscribedActions({
          authenticatedProfileId: ctx.authenticationContext?.getActingAsId(),
          ids
        }),
        this.identitiesDb.getActiveMainStageDropIds(ids, ctx),
        this.identitiesDb.getMainStageWinnerDropIds(ids, ctx),
        this.identitiesDb.getArtistOfPrevoteCards(ids, ctx),
        profileWavesDb.findProfileWaveMinsByProfileIds(ids, ctx),
        this.identityChainIds.findByProfileIds(ids, ctx),
        this.validatorBadges.getValidatorSinceByProfileIds(ids)
      ]);
      return ids.reduce(
        (acc, id) => {
          const identity = identities.find((it) => id === it.id);
          if (!identity) {
            acc[id] = {
              id,
              chain_id: identityChainIdOf(chainIds, id),
              primary_address: NOT_FOUND_PRIMARY_ADDRESS,
              level: 0,
              classification: ApiProfileClassification.Pseudonym,
              badges: {
                artist_of_main_stage_submissions: 0,
                artist_of_memes: 0
              }
            };
          } else {
            acc[id] = {
              id,
              chain_id: identityChainIdOf(chainIds, id),
              primary_address: identity.primary_address,
              handle: identity.handle,
              pfp: identity.pfp,
              level: getLevelFromScore(identity.level_raw),
              classification:
                enums.resolve(
                  ApiProfileClassification,
                  identity.classification
                ) ?? ApiProfileClassification.Pseudonym,
              context_profile_context:
                ctx.authenticationContext?.isUserFullyAuthenticated()
                  ? {
                      subscribed:
                        subscribedActions[id]?.includes(
                          ApiIdentitySubscriptionTargetAction.DropCreated
                        ) ?? false
                    }
                  : undefined,
              badges: {
                artist_of_main_stage_submissions:
                  mainStageSubmissions[id]?.length ?? 0,
                artist_of_memes:
                  (mainStageWins[id]?.length ?? 0) +
                  (artistOfPrevoteCards[id]?.length ?? 0),
                profile_wave_id: profileWaves[id]?.id,
                profile_wave_name: profileWaves[id]?.name,
                profile_wave_pfp: profileWaves[id]?.pfp,
                ...validatorSinceOf(validatorSince, id)
              }
            };
          }
          return acc;
        },
        {} as Record<string, ApiIdentityOverview>
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getApiIdentityOverviewsByIds`);
    }
  }

  public async getOverviewsByIds(
    ids: string[],
    ctx: RequestContext
  ): Promise<Record<string, ApiProfileMin>> {
    const [
      identities,
      subscribedActions,
      mainStageSubscriptions,
      mainStageWins,
      artistOfPrevoteCards,
      waveCreatorIds,
      profileWaveIds,
      chainIds,
      validatorSince
    ] = await Promise.all([
      this.identitiesDb.getIdentitiesByIds(ids, ctx.connection),
      this.getSubscribedActions({
        authenticatedProfileId: ctx.authenticationContext?.getActingAsId(),
        ids
      }),
      this.identitiesDb.getActiveMainStageDropIds(ids, ctx),
      this.identitiesDb.getMainStageWinnerDropIds(ids, ctx),
      this.identitiesDb.getArtistOfPrevoteCards(ids, ctx),
      this.identitiesDb.getWaveCreatorProfileIds(ids, ctx.connection),
      profileWavesDb.findProfileWaveIdsByProfileIds(ids, ctx),
      this.identityChainIds.findByProfileIds(ids, ctx),
      this.validatorBadges.getValidatorSinceByProfileIds(ids)
    ]);
    const identitiesWithProfileId = identities.filter(
      (p): p is IdentityEntity & { profile_id: string } => p.profile_id !== null
    );
    const notFoundProfileIds = ids.filter(
      (id) => !identitiesWithProfileId.find((p) => p.profile_id === id)
    );
    const notArchivedProfiles = identitiesWithProfileId.map<ApiProfileMin>(
      (p) => ({
        id: p.profile_id,
        chain_id: identityChainIdOf(chainIds, p.profile_id),
        handle: p.handle,
        banner1_color: p.banner1,
        banner2_color: p.banner2,
        cic: p.cic,
        rep: p.rep,
        tdh: p.tdh,
        xtdh: p.xtdh,
        xtdh_rate: p.xtdh_rate,
        produced_xtdh: p.produced_xtdh,
        granted_xtdh: p.granted_xtdh,
        tdh_rate: p.basetdh_rate,
        level: getLevelFromScore(p.level_raw),
        classification: this.resolveApiProfileClassification(p.classification),
        sub_classification: p.sub_classification,
        pfp: p.pfp,
        archived: false,
        profile_wave_id: profileWaveIds[p.profile_id] ?? null,
        subscribed_actions: subscribedActions[p.profile_id] ?? [],
        primary_address: p.primary_address,
        active_main_stage_submission_ids:
          mainStageSubscriptions[p.profile_id] ?? [],
        winner_main_stage_drop_ids: mainStageWins[p.profile_id] ?? [],
        artist_of_prevote_cards: artistOfPrevoteCards[p.profile_id] ?? [],
        is_wave_creator: waveCreatorIds.has(p.profile_id),
        ...validatorSinceOf(validatorSince, p.profile_id)
      })
    );
    const archivedProfiles = await this.identitiesDb
      .getNewestVersionHandlesOfArchivedProfiles(
        notFoundProfileIds,
        ctx.connection
      )
      .then((it) =>
        it.map<ApiProfileMin>((p) => ({
          id: p.external_id,
          chain_id: identityChainIdOf(chainIds, p.external_id),
          handle: p.handle,
          banner1_color: p.banner1,
          banner2_color: p.banner2,
          cic: 0,
          rep: 0,
          tdh: 0,
          xtdh: 0,
          xtdh_rate: 0,
          granted_xtdh: 0,
          produced_xtdh: 0,
          tdh_rate: 0,
          level: 0,
          classification: this.resolveApiProfileClassification(
            p.classification
          ),
          sub_classification: p.sub_classification,
          primary_address: p.primary_address,
          pfp: null,
          archived: true,
          profile_wave_id: profileWaveIds[p.external_id] ?? null,
          subscribed_actions: subscribedActions[p.external_id] ?? [],
          active_main_stage_submission_ids:
            mainStageSubscriptions[p.external_id] ?? [],
          winner_main_stage_drop_ids: mainStageWins[p.external_id] ?? [],
          artist_of_prevote_cards: artistOfPrevoteCards[p.external_id] ?? [],
          is_wave_creator: waveCreatorIds.has(p.external_id)
        }))
      );
    return [...notArchivedProfiles, ...archivedProfiles].reduce(
      (acc, it) => {
        acc[it.id] = it;
        return acc;
      },
      {} as Record<string, ApiProfileMin>
    );
  }

  public async getDropResolvedIdentitiesByIds(
    {
      ids,
      baseProfilesById
    }: {
      ids: string[];
      baseProfilesById?: Record<string, ApiProfileMin>;
    },
    ctx: RequestContext
  ): Promise<Record<string, ApiDropResolvedIdentityProfile>> {
    return this.getDropResolvedProfilesByIds<
      ApiProfileMin,
      ApiDropResolvedIdentityProfile
    >(
      {
        ids,
        baseProfilesById,
        timerKey: `${this.constructor.name}->getDropResolvedIdentitiesByIds`,
        fetchProfilesByIds: (missingIds, requestContext) =>
          this.getOverviewsByIds(missingIds, requestContext),
        mapProfile: (profile, bio, topRepCategories) => ({
          ...profile,
          bio: bio ?? null,
          top_rep_categories: topRepCategories ?? []
        })
      },
      ctx
    );
  }

  public async getDropResolvedIdentityProfilesV2ByIds(
    {
      ids,
      baseProfilesById
    }: {
      ids: string[];
      baseProfilesById?: Record<string, ApiIdentityOverview>;
    },
    ctx: RequestContext
  ): Promise<Record<string, ApiDropResolvedIdentityProfileV2>> {
    return this.getDropResolvedProfilesByIds<
      ApiIdentityOverview,
      ApiDropResolvedIdentityProfileV2
    >(
      {
        ids,
        baseProfilesById,
        timerKey: `${this.constructor.name}->getDropResolvedIdentityProfilesV2ByIds`,
        fetchProfilesByIds: (missingIds, requestContext) =>
          this.getApiIdentityOverviewsByIds(missingIds, requestContext),
        mapProfile: (profile, bio, topRepCategories) => {
          const resolvedProfile: ApiDropResolvedIdentityProfileV2 = {
            ...profile
          };
          if (bio !== undefined) {
            resolvedProfile.bio = bio;
          }
          if (topRepCategories?.length) {
            resolvedProfile.top_rep_categories = topRepCategories;
          }
          return resolvedProfile;
        }
      },
      ctx
    );
  }

  private async getDropResolvedProfilesByIds<TBase, TResolved>(
    {
      ids,
      baseProfilesById,
      timerKey,
      fetchProfilesByIds,
      mapProfile
    }: {
      ids: string[];
      baseProfilesById?: Record<string, TBase>;
      timerKey: string;
      fetchProfilesByIds: (
        missingIds: string[],
        ctx: RequestContext
      ) => Promise<Record<string, TBase>>;
      mapProfile: (
        profile: TBase,
        bio: string | undefined,
        topRepCategories: ApiProfileRepCategorySummary[] | undefined
      ) => TResolved;
    },
    ctx: RequestContext
  ): Promise<Record<string, TResolved>> {
    const distinctIds = collections.distinct(ids);
    if (!distinctIds.length) {
      return {};
    }
    ctx.timer?.start(timerKey);
    try {
      const providedProfiles = distinctIds.reduce(
        (acc, id) => {
          const profile = baseProfilesById?.[id];
          if (profile) {
            acc[id] = profile;
          }
          return acc;
        },
        {} as Record<string, TBase>
      );
      const missingIds = distinctIds.filter((id) => !providedProfiles[id]);
      const [fetchedProfiles, bios, topRepCategoriesRows] = await Promise.all([
        missingIds.length
          ? fetchProfilesByIds(missingIds, ctx)
          : Promise.resolve({} as Record<string, TBase>),
        this.cicDb.getLatestBiosByProfileIds(distinctIds, ctx),
        this.ratingsDb.getTopAbsoluteRepCategoriesByTargetIds(
          {
            targetIds: distinctIds,
            limitPerTarget: 2
          },
          ctx
        )
      ]);
      const profilesById = {
        ...providedProfiles,
        ...fetchedProfiles
      };
      const biosByProfileId = bios.reduce(
        (acc, row) => {
          acc[row.profile_id] = row.bio;
          return acc;
        },
        {} as Record<string, string>
      );
      const topRepCategoriesByProfileId = topRepCategoriesRows.reduce(
        (acc, row) => {
          const categories = acc[row.profile_id] ?? [];
          categories.push({
            category: row.category,
            rep: row.rep
          });
          acc[row.profile_id] = categories;
          return acc;
        },
        {} as Record<string, ApiProfileRepCategorySummary[]>
      );
      return distinctIds.reduce(
        (acc, id) => {
          const profile = profilesById[id];
          if (!profile) {
            return acc;
          }
          acc[id] = mapProfile(
            profile,
            biosByProfileId[id],
            topRepCategoriesByProfileId[id]
          );
          return acc;
        },
        {} as Record<string, TResolved>
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  private async getSubscribedActions(
    {
      authenticatedProfileId,
      ids
    }: { authenticatedProfileId?: string | null; ids: string[] },
    connection?: ConnectionWrapper<any>
  ) {
    return authenticatedProfileId
      ? await this.identitySubscriptionsDb
          .findIdentitySubscriptionActionsOfTargets(
            {
              subscriber_id: authenticatedProfileId,
              target_ids: ids,
              target_type: ActivityEventTargetType.IDENTITY
            },
            connection
          )
          .then((result) =>
            Object.entries(result).reduce(
              (acc, [profileId, actions]) => {
                acc[profileId] = actions.map((it) =>
                  enums.resolveOrThrow(ApiIdentitySubscriptionTargetAction, it)
                );
                return acc;
              },
              {} as Record<string, ApiIdentitySubscriptionTargetAction[]>
            )
          )
      : {};
  }

  private async getIdentityAndConsolidationsByHandle(
    handle: string,
    ctx: RequestContext
  ): Promise<ApiIdentity | null> {
    if (!readsChainIdentity(ctx)) identityReadsShadow.note('by_handle', handle);
    const identity = readsChainIdentity(ctx)
      ? await chainIdentityReads.byHandle(handle)
      : await this.identitiesDb.getIdentityByHandle(handle, ctx);
    if (!identity) {
      return null;
    }
    return await this.mapToApiIdentity(identity, handle, ctx);
  }

  private async getIdentityAndConsolidationsByProfileId(
    id: string,
    ctx: RequestContext
  ): Promise<ApiIdentity | null> {
    if (!readsChainIdentity(ctx)) identityReadsShadow.note('by_profile_id', id);
    const identity = readsChainIdentity(ctx)
      ? await chainIdentityReads.byProfileId(id)
      : await this.identitiesDb.getIdentityByProfileId(id, ctx.connection);
    if (!identity) {
      return null;
    }
    return await this.mapToApiIdentity(identity, id, ctx);
  }

  private async getIdentityAndConsolidationsByEnsName(
    query: string,
    ctx: RequestContext
  ): Promise<ApiIdentity | null> {
    let wallet: string | null;
    try {
      wallet = await this.supplyRpc().resolveName(query);
    } catch (error) {
      // The ENS Universal Resolver reverts for an unconfigured name. Treat
      // only that result as absent; transport and other resolver errors must fail.
      if (
        isError(error, 'CALL_EXCEPTION') &&
        (error.reason === 'ResolverNotFound(bytes)' ||
          error.revert?.signature === 'ResolverNotFound(bytes)')
      ) {
        return null;
      }
      throw error;
    }
    if (!wallet) {
      return null;
    }
    const identity = await this.getIdentityAndConsolidationsByWallet(
      wallet,
      ctx
    );
    if (!identity) {
      return null;
    }

    return { ...identity, query: query };
  }

  private async getIdentityAndConsolidationsByWallet(
    query: string,
    ctx: RequestContext
  ): Promise<ApiIdentity | null> {
    const wallet = query.toLowerCase();
    if (!readsChainIdentity(ctx)) identityReadsShadow.note('by_wallet', wallet);
    const identity = readsChainIdentity(ctx)
      ? await chainIdentityReads.byWallet(wallet)
      : await this.identitiesDb.getIdentityByWallet(wallet, ctx.connection);
    if (!identity || (!identity.profile_id && readsChainIdentity(ctx))) {
      const tdh = readsChainIdentity(ctx)
        ? (await chainWalletTdhs([wallet]))[wallet]
        : 0;
      return {
        id: null,
        chain_id: null,
        handle: null,
        normalised_handle: null,
        cic: 0,
        rep: 0,
        tdh,
        tdh_rate: 0,
        xtdh: 0,
        xtdh_rate: 0,
        level: getLevelFromScore(tdh),
        display: query,
        primary_wallet: query,
        pfp: null,
        banner1: null,
        banner2: null,
        wallets: [
          {
            wallet: query,
            display: query,
            tdh
          }
        ],
        query: query,
        classification: ApiProfileClassification.Pseudonym,
        sub_classification: null,
        consolidation_key: query,
        active_main_stage_submission_ids: [],
        winner_main_stage_drop_ids: [],
        artist_of_prevote_cards: [],
        profile_wave_id: null,
        is_wave_creator: false
      };
    }
    return await this.mapToApiIdentity(identity, query, ctx);
  }

  private async getWalletTdhBlockNoAndConsolidatedWallets(
    wallet: string,
    ctx: RequestContext
  ): Promise<{
    blockNo: number;
    consolidation_display: string;
  }> {
    const normalisedAddress = wallet.toLowerCase();
    if (!WALLET_REGEX.exec(normalisedAddress)) {
      return {
        blockNo: 0,
        consolidation_display: wallet
      };
    }
    return this.identitiesDb
      .getConsolidationInfoForAddress(normalisedAddress, ctx.connection)
      .then((resultRows) => {
        if (!resultRows.length) {
          return {
            blockNo: 0,
            consolidation_display: wallet
          };
        }
        const result = resultRows[0];
        if (
          !result.wallets
            .map((it) => it.toLowerCase())
            .includes(normalisedAddress)
        ) {
          result.wallets.push(normalisedAddress);
        }
        return {
          blockNo: result.blockNo,
          consolidation_display: result.consolidation_display ?? wallet,
          balance: result.balance
        };
      });
  }

  private async mapToApiIdentity(
    identity: IdentityEntity,
    query: string,
    ctx: RequestContext
  ): Promise<ApiIdentity> {
    const consolidatedWallets = identity.consolidation_key.split('-');
    const local = readsChainIdentity(ctx)
      ? null
      : await this.getWalletTdhBlockNoAndConsolidatedWallets(
          identity.primary_address,
          ctx
        );
    const walletTdhs = local
      ? await this.identitiesDb.getWalletsTdhs(
          { wallets: consolidatedWallets, blockNo: local.blockNo },
          ctx
        )
      : await chainWalletTdhs(consolidatedWallets, identity.chainTdhDay);
    const [
      wallets,
      mainStageDropIds,
      mainStageWinnerDrops,
      artistOfPrevoteCards,
      waveCreatorIds,
      profileWaveIds,
      chainIds,
      validatorSince
    ] = await Promise.all([
      this.identitiesDb.getPrediscoveredEnsNames(consolidatedWallets, ctx),
      this.identitiesDb
        .getActiveMainStageDropIds(
          identity.profile_id ? [identity.profile_id] : [],
          ctx
        )
        .then((it) =>
          identity.profile_id ? (it[identity.profile_id] ?? []) : []
        ),
      this.identitiesDb
        .getMainStageWinnerDropIds(
          identity.profile_id ? [identity.profile_id] : [],
          ctx
        )
        .then((it) =>
          identity.profile_id ? (it[identity.profile_id] ?? []) : []
        ),
      this.identitiesDb
        .getArtistOfPrevoteCards(
          identity.profile_id ? [identity.profile_id] : [],
          ctx
        )
        .then((it) =>
          identity.profile_id ? (it[identity.profile_id] ?? []) : []
        ),
      this.identitiesDb.getWaveCreatorProfileIds(
        identity.profile_id ? [identity.profile_id] : [],
        ctx.connection
      ),
      profileWavesDb.findProfileWaveIdsByProfileIds(
        identity.profile_id ? [identity.profile_id] : [],
        ctx
      ),
      this.identityChainIds.findByProfileIds([identity.profile_id], ctx),
      this.validatorBadges.getValidatorSinceByProfileIds([identity.profile_id])
    ]);
    return {
      id: identity.profile_id,
      chain_id: identityChainIdOf(chainIds, identity.profile_id),
      handle: identity.handle,
      normalised_handle: identity.normalised_handle,
      cic: identity.cic,
      rep: identity.rep,
      tdh: identity.tdh,
      tdh_rate: identity.basetdh_rate,
      xtdh: identity.xtdh,
      xtdh_rate: identity.xtdh_rate,
      level: getLevelFromScore(identity.level_raw),
      display:
        local?.consolidation_display ??
        formatConsolidationDisplay(
          wallets.map(({ address, ens }) => ({
            wallet: address,
            display: ens ?? address
          }))
        ),
      primary_wallet: identity.primary_address,
      pfp: identity.pfp,
      banner1: identity.banner1,
      banner2: identity.banner2,
      wallets: wallets.map((it) => ({
        wallet: it.address,
        display: it.ens ?? it.address,
        tdh: walletTdhs[it.address.toLowerCase()] ?? 0
      })),
      classification: this.resolveApiProfileClassification(
        identity.classification
      ),
      sub_classification: identity.sub_classification,
      consolidation_key: identity.consolidation_key,
      query: query,
      active_main_stage_submission_ids: mainStageDropIds,
      winner_main_stage_drop_ids: mainStageWinnerDrops,
      artist_of_prevote_cards: artistOfPrevoteCards,
      profile_wave_id: identity.profile_id
        ? (profileWaveIds[identity.profile_id] ?? null)
        : null,
      is_wave_creator: identity.profile_id
        ? waveCreatorIds.has(identity.profile_id)
        : false,
      ...validatorSinceOf(validatorSince, identity.profile_id)
    };
  }

  /**
   * The identities whose handle or ENS name contains `param`, best match
   * first and cut to `limit`. A row found by ENS name carries that name as
   * `ens`. GET /community-members and GET /identities' `search` share it;
   * `filters` are the latter's.
   */
  async findClosestIdentityMatches({
    param,
    onlyProfileOwners,
    limit,
    sort,
    filters
  }: {
    param: string;
    onlyProfileOwners: boolean;
    limit: number;
    sort?: CommunityMemberMinimalSearchSort;
    filters?: IdentityTextSearchFilters;
  }): Promise<(IdentityEntity & { ens?: string | null })[]> {
    // Fetch a wider source window because the ENS join can return multiple
    // rows for one profile and the same profile can occur in both sources.
    // The final comparator remains authoritative after source deduplication.
    const candidateLimit = limit * COMMUNITY_MEMBER_SEARCH_CANDIDATE_MULTIPLIER;
    const [membersByHandles, profilesByEnsNames] = await Promise.all([
      this.identitiesDb.searchCommunityMembersWhereHandleLike({
        handle: param,
        limit: candidateLimit,
        sortByLevel: sort === 'level',
        onlyProfileOwners,
        filters
      }),
      this.identitiesDb.searchCommunityMembersWhereEnsLike({
        ensCandidate: param,
        onlyProfileOwners,
        limit: candidateLimit,
        sortByLevel: sort === 'level',
        filters
      })
    ]);
    const dedupedMembers: (IdentityEntity & { ens?: string | null })[] = [];
    const seenProfKeys = new Set<string>();
    for (const prof of [...membersByHandles, ...profilesByEnsNames]) {
      const profKey = String(
        prof.consolidation_key ?? prof.profile_id ?? prof.primary_address
      );
      if (seenProfKeys.has(profKey)) {
        continue;
      }
      seenProfKeys.add(profKey);
      dedupedMembers.push(prof);
    }

    return dedupedMembers
      .map((member) => ({
        member,
        rank: this.getCommunityMemberSearchRank(member, param)
      }))
      .sort((left, right) =>
        sort === 'level'
          ? this.compareCommunityMemberLevelMatches(left, right)
          : this.compareCommunityMemberSearchMatches(left, right)
      )
      .slice(0, limit)
      .map(({ member }) => member);
  }

  async searchCommunityMemberMinimalsOfClosestMatches({
    param,
    onlyProfileOwners,
    limit,
    sort,
    ctx = {}
  }: {
    param: string;
    onlyProfileOwners: boolean;
    limit: number;
    sort?: CommunityMemberMinimalSearchSort;
    ctx?: RequestContext;
  }): Promise<ApiCommunityMemberMinimal[]> {
    if (param.length < 3 || param.length > 100) {
      return [];
    }
    if (WALLET_REGEX.exec(param)) {
      const communityMember = await this.searchCommunityMemberByWallet(
        param,
        onlyProfileOwners,
        ctx
      );
      return communityMember ? [communityMember] : [];
    } else {
      const members = await this.findClosestIdentityMatches({
        param,
        onlyProfileOwners,
        limit,
        sort
      });
      const chainIds = await this.identityChainIds.findByProfileIds(
        members.map((member) => member.profile_id),
        ctx
      );
      return members.map((member) => {
        return {
          profile_id: member.profile_id,
          chain_id: identityChainIdOf(chainIds, member.profile_id),
          handle: member.handle,
          normalised_handle: member.normalised_handle,
          primary_wallet: member.primary_address,
          tdh: +member.tdh,
          level: getLevelFromScore(+member.level_raw),
          cic_rating: +member.cic,
          display: member.handle ?? member.ens ?? member.primary_address,
          wallet: member.primary_address,
          pfp: member.pfp
        };
      });
    }
  }

  private compareCommunityMemberLevelMatches(
    left: {
      member: IdentityEntity & { ens?: string | null };
      rank: ReturnType<IdentityFetcher['getCommunityMemberSearchRank']>;
    },
    right: {
      member: IdentityEntity & { ens?: string | null };
      rank: ReturnType<IdentityFetcher['getCommunityMemberSearchRank']>;
    }
  ): number {
    const bucketDifference =
      this.getCommunityMemberLevelSortBucket(right.rank) -
      this.getCommunityMemberLevelSortBucket(left.rank);
    if (bucketDifference !== 0) {
      return bucketDifference;
    }

    const levelDifference =
      Number(right.member.level_raw) - Number(left.member.level_raw);
    if (levelDifference !== 0) {
      return levelDifference;
    }

    const handleDifference = this.compareSearchStrings(
      this.getCommunityMemberLevelSortTieBreaker(left.member, left.rank),
      this.getCommunityMemberLevelSortTieBreaker(right.member, right.rank)
    );
    if (handleDifference !== 0) {
      return handleDifference;
    }

    return this.compareSearchStrings(
      left.member.profile_id ?? left.member.consolidation_key,
      right.member.profile_id ?? right.member.consolidation_key
    );
  }

  private getCommunityMemberLevelSortBucket(
    rank: ReturnType<IdentityFetcher['getCommunityMemberSearchRank']>
  ): number {
    if (!rank.hasNonAutoHandle) {
      return rank.ensMatch > COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.none
        ? COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.ensOrWallet
        : COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.none;
    }

    switch (rank.handleMatch) {
      case COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.exact:
        return COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.exact;
      case COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.prefix:
        return COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.prefix;
      case COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.substring:
        return COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.substring;
      default:
        return rank.ensMatch > COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.none
          ? COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.ensOrWallet
          : COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.none;
    }
  }

  private getCommunityMemberLevelSortTieBreaker(
    member: IdentityEntity & { ens?: string | null },
    rank: ReturnType<IdentityFetcher['getCommunityMemberSearchRank']>
  ): string | null {
    if (
      rank.hasNonAutoHandle &&
      rank.handleMatch > COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.none
    ) {
      return member.normalised_handle ?? member.handle;
    }
    return (
      member.ens?.toLowerCase() ?? member.normalised_handle ?? member.handle
    );
  }

  private compareSearchStrings(
    left: string | null,
    right: string | null
  ): number {
    const normalizedLeft = left ?? '';
    const normalizedRight = right ?? '';
    if (normalizedLeft < normalizedRight) {
      return -1;
    }
    if (normalizedLeft > normalizedRight) {
      return 1;
    }
    return 0;
  }

  private compareCommunityMemberSearchMatches(
    left: {
      member: IdentityEntity & { ens?: string | null };
      rank: ReturnType<IdentityFetcher['getCommunityMemberSearchRank']>;
    },
    right: {
      member: IdentityEntity & { ens?: string | null };
      rank: ReturnType<IdentityFetcher['getCommunityMemberSearchRank']>;
    }
  ): number {
    const leftRank = left.rank;
    const rightRank = right.rank;

    if (leftRank.handleMatch !== rightRank.handleMatch) {
      return rightRank.handleMatch - leftRank.handleMatch;
    }
    if (leftRank.ensMatch !== rightRank.ensMatch) {
      return rightRank.ensMatch - leftRank.ensMatch;
    }
    const leftBestIndex = Math.max(leftRank.handleIndex, leftRank.ensIndex);
    const rightBestIndex = Math.max(rightRank.handleIndex, rightRank.ensIndex);
    if (leftBestIndex !== rightBestIndex) {
      return rightBestIndex - leftBestIndex;
    }
    if (leftRank.handleLength !== rightRank.handleLength) {
      return rightRank.handleLength - leftRank.handleLength;
    }
    if (leftRank.hasNonAutoHandle !== rightRank.hasNonAutoHandle) {
      return rightRank.hasNonAutoHandle - leftRank.hasNonAutoHandle;
    }
    return Number(right.member.tdh) - Number(left.member.tdh);
  }

  private getCommunityMemberSearchRank(
    member: IdentityEntity & { ens?: string | null },
    param: string
  ) {
    const paramNorm = param.toLowerCase();
    const normalisedHandle =
      member.normalised_handle ?? member.handle?.toLowerCase() ?? null;
    const normalisedEns = member.ens?.toLowerCase() ?? null;

    const handleMatch = this.getSearchFieldMatchStrength(
      normalisedHandle,
      paramNorm
    );
    const ensMatch = this.getSearchFieldMatchStrength(normalisedEns, paramNorm);
    const handleIndex =
      normalisedHandle?.includes(paramNorm) === true
        ? 1000 - normalisedHandle.indexOf(paramNorm)
        : 0;
    const ensIndex =
      normalisedEns?.includes(paramNorm) === true
        ? 1000 - normalisedEns.indexOf(paramNorm)
        : 0;
    const handleLength = normalisedHandle ? 1000 - normalisedHandle.length : 0;
    const hasNonAutoHandle =
      member.handle && !member.handle.toLowerCase().startsWith('id-0x') ? 1 : 0;

    return {
      handleMatch,
      ensMatch,
      handleIndex,
      ensIndex,
      handleLength,
      hasNonAutoHandle
    };
  }

  private getSearchFieldMatchStrength(
    value: string | null,
    query: string
  ): number {
    if (!value) {
      return COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.none;
    }
    if (value === query) {
      return COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.exact;
    }
    if (value.startsWith(query)) {
      return COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.prefix;
    }
    if (value.includes(query)) {
      return COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.substring;
    }
    return COMMUNITY_MEMBER_SEARCH_MATCH_STRENGTH.none;
  }

  private async searchCommunityMemberByWallet(
    wallet: string,
    onlyProfileOwners: boolean,
    ctx: RequestContext
  ): Promise<ApiCommunityMemberMinimal | null> {
    const identity =
      await identityFetcher.getIdentityAndConsolidationsByIdentityKey(
        { identityKey: wallet },
        { ...ctx, profileDisplay: true }
      );
    if (!identity || (onlyProfileOwners && !identity.id)) {
      return null;
    }
    let display = identity.display;
    if (!display && !identity.id) {
      return null;
    }
    if (!display) {
      const wallets = await this.identitiesDb.getPrediscoveredEnsNames(
        [identity.primary_wallet],
        ctx
      );
      const walletResp = wallets.at(0);
      display = walletResp?.ens ?? wallet;
    }
    return {
      profile_id: identity.id,
      chain_id: identity.chain_id,
      handle: identity.handle,
      normalised_handle: identity.normalised_handle,
      primary_wallet: identity.primary_wallet,
      tdh: identity.tdh,
      level: identity.level,
      cic_rating: identity.cic,
      display: display,
      pfp: identity.pfp,
      wallet
    };
  }
}

export const identityFetcher = new IdentityFetcher(
  identitiesDb,
  identitySubscriptionsDb,
  cicDb,
  ratingsDb,
  getEthereumRpcClient,
  identityChainIds
);
