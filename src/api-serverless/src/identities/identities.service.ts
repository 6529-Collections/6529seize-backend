import {
  identitySubscriptionsDb,
  IdentitySubscriptionsDb
} from '@/api/identity-subscriptions/identity-subscriptions.db';
import {
  ActivityEventAction,
  ActivityEventTargetType
} from '@/entities/IActivityEvent';
import {
  identitiesDb,
  IdentitiesDb,
  IdentityTextSearchFilters
} from '@/identities/identities.db';
import { ApiIdentitySubscriptionTargetAction } from '@/api/generated/models/ApiIdentitySubscriptionTargetAction';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import { userNotifier, UserNotifier } from '@/notifications/user.notifier';
import {
  IdentityFetcher,
  identityFetcher
} from '@/api/identities/identity.fetcher';
import {
  ProfileActivityLog,
  ProfileActivityLogType
} from '@/entities/IProfileActivityLog';
import { profileActivityLogsDb } from '@/profileActivityLogs/profile-activity-logs.db';
import { randomUUID } from 'crypto';
import {
  getDelegationPrimaryAddressForConsolidation,
  getHighestTdhAddressForConsolidationKey
} from '@/delegationsLoop/db.delegations';
import { RequestContext } from '@/request.context';
import { ApiIdentity } from '@/api/generated/models/ApiIdentity';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import { wavesApiDb } from '@/api/waves/waves.api.db';
import { ApiProfileClassification } from '@/api/generated/models/ApiProfileClassification';
import { getLevelFromScore } from '@/profiles/profile-level';
import { equalIgnoreCase } from '@/strings';
import {
  assertIdentityNotFrozen,
  assertIdentityNotFrozenAtCommit
} from '@/identity-freeze/identity-freeze';
import { enums } from '@/enums';
import { IdentityEntity } from '@/entities/IIdentity';
import { Time } from '@/time';
import { Profile, ProfileClassification } from '@/entities/IProfile';
import { ids } from '@/ids';
import { profilesDb } from '@/profiles/profiles.db';
import { profileWavesDb } from '@/profiles/profile-waves.db';
import { NULL_ADDRESS, WALLET_REGEX } from '@/constants';
import { findEnsForAddress } from '@/ens-lookup';
import {
  identityChainIdOf,
  identityChainIds,
  IdentityChainIds
} from '@/identities/identity-chain-ids';
import {
  ContentModerationDb,
  contentModerationDb
} from '@/content-moderation/content-moderation.db';
import {
  validatorBadges,
  validatorSinceOf
} from '@/validators/validator-badges';

export class IdentitiesService {
  constructor(
    private readonly identitiesDb: IdentitiesDb,
    private readonly identitySubscriptionsDb: IdentitySubscriptionsDb,
    private readonly userNotifier: UserNotifier,
    private readonly identityFetcher: IdentityFetcher,
    private readonly contentModerationDb: ContentModerationDb,
    private readonly identityChainIds: Pick<
      IdentityChainIds,
      'findByProfileIds'
    >
  ) {}

  async addIdentitySubscriptionActions({
    subscriber,
    identityAddress,
    actions
  }: {
    subscriber: string;
    identityAddress: string;
    actions: ApiIdentitySubscriptionTargetAction[];
  }): Promise<ApiIdentitySubscriptionTargetAction[]> {
    const acceptedActions = actions.filter(
      (it) => it !== ApiIdentitySubscriptionTargetAction.DropVoted
    );
    return await this.identitySubscriptionsDb.executeNativeQueriesInTransaction(
      async (connection) => {
        const identityId = await this.identitiesDb
          .getEverythingRelatedToIdentitiesByAddresses(
            [identityAddress],
            connection
          )
          .then((it) => it[identityAddress]?.identity?.profile_id ?? null);
        if (!identityId) {
          throw new NotFoundException(`Identity ${identityAddress} not found`);
        }
        if (
          await this.contentModerationDb.isProfileBlocked(
            subscriber,
            identityId,
            connection
          )
        ) {
          throw new BadRequestException(
            `You can't follow a profile you have blocked`
          );
        }
        const proposedActions = Object.values(acceptedActions).map((it) =>
          enums.resolveOrThrow(ActivityEventAction, it)
        );

        const existingActions =
          await this.identitySubscriptionsDb.findIdentitySubscriptionActionsOfTarget(
            {
              subscriber_id: subscriber,
              target_id: identityId,
              target_type: ActivityEventTargetType.IDENTITY
            },
            connection
          );
        const actionsToAdd = proposedActions.filter(
          (it) => !existingActions.includes(it)
        );
        if (!existingActions.length) {
          await this.userNotifier.notifyOfIdentitySubscription(
            {
              subscriber_id: subscriber,
              subscribed_to: identityId
            },
            connection
          );
        }
        for (const action of actionsToAdd) {
          await this.identitySubscriptionsDb.addIdentitySubscription(
            {
              subscriber_id: subscriber,
              target_id: identityId,
              target_type: ActivityEventTargetType.IDENTITY,
              target_action: action,
              wave_id: null,
              subscribed_to_all_drops: false
            },
            connection
          );
        }
        return await this.identitySubscriptionsDb
          .findIdentitySubscriptionActionsOfTarget(
            {
              subscriber_id: subscriber,
              target_id: identityId,
              target_type: ActivityEventTargetType.IDENTITY
            },
            connection
          )
          .then((result) =>
            result.map((it) =>
              enums.resolveOrThrow(ApiIdentitySubscriptionTargetAction, it)
            )
          );
      }
    );
  }

  async removeIdentitySubscriptionActions({
    subscriber,
    identityAddress,
    actions
  }: {
    subscriber: string;
    identityAddress: string;
    actions: ApiIdentitySubscriptionTargetAction[];
  }): Promise<ApiIdentitySubscriptionTargetAction[]> {
    return this.identitySubscriptionsDb.executeNativeQueriesInTransaction(
      async (connection) => {
        const identityId = await this.identitiesDb
          .getEverythingRelatedToIdentitiesByAddresses(
            [identityAddress],
            connection
          )
          .then((it) => it[identityAddress]?.identity?.profile_id ?? null);
        if (!identityId) {
          throw new NotFoundException(`Identity ${identityAddress} not found`);
        }
        for (const action of actions) {
          await this.identitySubscriptionsDb.deleteIdentitySubscription(
            {
              subscriber_id: subscriber,
              target_id: identityId,
              target_type: ActivityEventTargetType.IDENTITY,
              target_action: enums.resolveOrThrow(ActivityEventAction, action)
            },
            connection
          );
        }
        return await this.identitySubscriptionsDb
          .findIdentitySubscriptionActionsOfTarget(
            {
              subscriber_id: subscriber,
              target_id: identityId,
              target_type: ActivityEventTargetType.IDENTITY
            },
            connection
          )
          .then((result) =>
            result.map((it) =>
              enums.resolveOrThrow(ApiIdentitySubscriptionTargetAction, it)
            )
          );
      }
    );
  }

  public async updatePrimaryAddresses(addresses: Set<string>) {
    for (const address of Array.from(addresses)) {
      const identity =
        await identityFetcher.getIdentityAndConsolidationsByIdentityKey(
          {
            identityKey: address
          },
          {}
        );
      if (identity?.id) {
        const consolidationKey =
          await this.identitiesDb.getConsolidationKeyFromTdhConsolidations(
            address
          );
        if (consolidationKey) {
          const wallets = consolidationKey.split('-');
          const newPrimaryAddress = await this.determinePrimaryAddress(
            wallets,
            consolidationKey
          );
          const oldPrimaryAddress = identity.primary_wallet;
          if (!equalIgnoreCase(newPrimaryAddress, oldPrimaryAddress)) {
            const ensName = await findEnsForAddress(newPrimaryAddress);
            await this.identitiesDb.executeNativeQueriesInTransaction(
              async (connection) => {
                await this.identitiesDb.updatePrimaryAddress(
                  {
                    profileId: identity.id!,
                    primaryAddress: newPrimaryAddress
                  },
                  connection
                );
                await this.identitiesDb.updateWalletsEnsName(
                  {
                    wallet: newPrimaryAddress,
                    ensName
                  },
                  connection
                );
              }
            );
          }
        }
      }
    }
  }

  async determinePrimaryAddress(
    wallets: string[],
    consolidationKey: string
  ): Promise<string> {
    if (wallets.length === 1) {
      return wallets[0];
    }

    const delegationPrimaryAddress =
      await getDelegationPrimaryAddressForConsolidation(consolidationKey);
    if (delegationPrimaryAddress) {
      return delegationPrimaryAddress;
    }

    const highestTdhAddress =
      await getHighestTdhAddressForConsolidationKey(consolidationKey);
    if (highestTdhAddress) {
      return highestTdhAddress;
    }

    return wallets[0];
  }

  async searchIdentities(
    param: {
      limit: number;
      handle: string | null;
      search: string | null;
      only_profile_owners: boolean;
      wave_id: string | null;
      group_id: string | null;
      classification: ProfileClassification | null;
      subclassification: string | null;
    },
    ctx: RequestContext
  ): Promise<ApiIdentity[]> {
    const contextGroupId = await this.resolveSearchGroupId(param, ctx);
    if (param.search !== null) {
      return this.searchIdentitiesByText(
        { ...param, search: param.search },
        contextGroupId,
        ctx
      );
    }
    const base = await userGroupsService.getSqlAndParamsByGroupId(
      contextGroupId,
      ctx
    );
    const identityEntities = await identitiesDb.searchIdentitiesWithDisplays(
      param,
      base,
      ctx
    );
    return this.toApiIdentities(identityEntities, ctx);
  }

  /**
   * The group a search is narrowed to: the wave's visibility group, else the
   * group given, else none. Throws when the caller may not read the wave or
   * does not belong to the group.
   */
  private async resolveSearchGroupId(
    param: { wave_id: string | null; group_id: string | null },
    ctx: RequestContext
  ): Promise<string | null> {
    if (!param.wave_id && !param.group_id) {
      return null;
    }
    const authenticationContext = ctx.authenticationContext;
    const eligibleGroups = authenticationContext?.hasRightsTo(
      ProfileProxyActionType.READ_WAVE
    )
      ? await userGroupsService.getGroupsUserIsEligibleFor(
          authenticationContext?.authenticatedProfileId ?? null,
          ctx.timer
        )
      : [];
    if (param.wave_id) {
      const givenWave = await wavesApiDb
        .findWavesByIds([param.wave_id], eligibleGroups, ctx.connection)
        .then((it) => it.at(0) ?? null);
      if (!givenWave) {
        throw new NotFoundException(`Wave ${param.wave_id} not found`);
      }
      return givenWave.visibility_group_id;
    }
    if (param.group_id && eligibleGroups.includes(param.group_id)) {
      return param.group_id;
    }
    throw new ForbiddenException(`You are not eligible to access this group`);
  }

  /**
   * GET /identities' `search`: a full wallet address finds the identity that
   * owns it, other text the closest matches by handle and ENS name. Unlike
   * the list, it reaches wallets that have no profile, unless a group or
   * `only_profile_owners` rules them out.
   */
  private async searchIdentitiesByText(
    param: {
      search: string;
      limit: number;
      only_profile_owners: boolean;
      classification: ProfileClassification | null;
      subclassification: string | null;
    },
    groupId: string | null,
    ctx: RequestContext
  ): Promise<ApiIdentity[]> {
    const groupSql =
      groupId === null
        ? null
        : await userGroupsService.getSqlAndParamsByGroupId(groupId, ctx);
    if (groupId !== null && groupSql === null) {
      // The group's rules name an identity that does not resolve, so the
      // group has no members.
      return [];
    }
    const filters: IdentityTextSearchFilters = {
      groupSql,
      classification: param.classification,
      subclassification: param.subclassification
    };
    const search = param.search.toLowerCase();
    if (WALLET_REGEX.exec(search)) {
      return this.searchIdentityByWallet(
        search,
        param.only_profile_owners,
        filters,
        ctx
      );
    }
    const matches = await this.identityFetcher.findClosestIdentityMatches({
      param: search,
      onlyProfileOwners: param.only_profile_owners,
      limit: param.limit,
      sort: 'level',
      filters
    });
    const displays = await this.identitiesDb.findConsolidationDisplays(
      matches.map((it) => it.consolidation_key),
      ctx
    );
    return this.toApiIdentities(
      matches.map((it) => ({
        ...it,
        display: displays[it.consolidation_key] ?? it.ens ?? null
      })),
      ctx
    );
  }

  private async searchIdentityByWallet(
    wallet: string,
    onlyProfileOwners: boolean,
    filters: IdentityTextSearchFilters,
    ctx: RequestContext
  ): Promise<ApiIdentity[]> {
    const identity =
      await this.identityFetcher.getIdentityAndConsolidationsByIdentityKey(
        { identityKey: wallet },
        ctx
      );
    if (!identity || (onlyProfileOwners && !identity.id)) {
      return [];
    }
    const filtered =
      filters.groupSql !== null ||
      filters.classification !== null ||
      filters.subclassification !== null;
    if (filtered) {
      const passing =
        await this.identitiesDb.findConsolidationKeysPassingTextSearchFilters(
          [identity.consolidation_key],
          filters,
          ctx
        );
      if (!passing.has(identity.consolidation_key)) {
        return [];
      }
    }
    return [identity];
  }

  private async toApiIdentities(
    identityEntities: (IdentityEntity & { display: string | null })[],
    ctx: RequestContext
  ): Promise<ApiIdentity[]> {
    const identityIds = identityEntities
      .map((it) => it.profile_id)
      .filter((it) => !!it) as string[];
    const [
      mainStageSubmissions,
      mainStageWins,
      artistOfPrevoteCards,
      waveCreatorIds,
      profileWaveIds,
      chainIds,
      validatorSince
    ] = await Promise.all([
      this.identitiesDb.getActiveMainStageDropIds(identityIds, ctx),
      this.identitiesDb.getMainStageWinnerDropIds(identityIds, ctx),
      this.identitiesDb.getArtistOfPrevoteCards(identityIds, ctx),
      this.identitiesDb.getWaveCreatorProfileIds(identityIds, ctx.connection),
      profileWavesDb.findProfileWaveIdsByProfileIds(identityIds, ctx),
      this.identityChainIds.findByProfileIds(identityIds, ctx),
      validatorBadges.getValidatorSinceByProfileIds(identityIds)
    ]);
    return identityEntities.map<ApiIdentity>((it) => {
      const classification = it.classification
        ? (enums.resolve(
            ApiProfileClassification,
            it.classification as string
          ) ?? ApiProfileClassification.Pseudonym)
        : ApiProfileClassification.Pseudonym;
      return {
        id: it.profile_id,
        chain_id: identityChainIdOf(chainIds, it.profile_id),
        handle: it.handle,
        normalised_handle: it.normalised_handle,
        pfp: it.pfp,
        primary_wallet: it.primary_address,
        rep: it.rep,
        cic: it.cic,
        level: getLevelFromScore(it.level_raw),
        xtdh: it.xtdh,
        xtdh_rate: it.xtdh_rate,
        tdh: it.tdh,
        produced_xtdh: it.produced_xtdh,
        granted_xtdh: it.granted_xtdh,
        tdh_rate: it.basetdh_rate,
        display: it.display ?? it.primary_address,
        banner1: it.banner1,
        banner2: it.banner2,
        consolidation_key: it.consolidation_key,
        classification,
        sub_classification: it.sub_classification,
        profile_wave_id: it.profile_id
          ? (profileWaveIds[it.profile_id] ?? null)
          : null,
        active_main_stage_submission_ids: it.profile_id
          ? (mainStageSubmissions[it.profile_id] ?? [])
          : [],
        winner_main_stage_drop_ids: it.profile_id
          ? (mainStageWins[it.profile_id] ?? [])
          : [],
        artist_of_prevote_cards: it.profile_id
          ? (artistOfPrevoteCards[it.profile_id] ?? [])
          : [],
        is_wave_creator: it.profile_id
          ? waveCreatorIds.has(it.profile_id)
          : false,
        ...validatorSinceOf(validatorSince, it.profile_id)
      };
    });
  }

  public async bulkCreateIdentities(addresses: string[], ctx: RequestContext) {
    try {
      ctx.timer?.start(`${this.constructor.name}->bulkCreateIdentities`);
      if (!addresses.length) {
        return {};
      }
      let allIdentitiesAndProfiles =
        await identitiesDb.getEverythingRelatedToIdentitiesByAddresses(
          addresses,
          ctx.connection!
        );
      const addressesMissingIdentities = addresses.filter(
        (it) => !allIdentitiesAndProfiles[it]
      );
      // Wallets that already have a profile pass during the freeze; making a
      // new identity or profile (a nominated wallet, bulk REP) does not.
      if (
        addressesMissingIdentities.length ||
        Object.values(allIdentitiesAndProfiles).some((it) => !it.profile)
      ) {
        assertIdentityNotFrozen('nomination');
        assertIdentityNotFrozenAtCommit(ctx.connection, 'nomination');
      }
      const newIdentities = addressesMissingIdentities.map<IdentityEntity>(
        (address) => ({
          primary_address: address,
          profile_id: randomUUID(),
          consolidation_key: address,
          handle: null,
          normalised_handle: null,
          tdh: 0,
          xtdh: 0,
          produced_xtdh: 0,
          granted_xtdh: 0,
          xtdh_rate: 0,
          basetdh_rate: 0,
          rep: 0,
          cic: 0,
          level_raw: 0,
          pfp: null,
          banner1: null,
          banner2: null,
          classification: null,
          sub_classification: null
        })
      );
      if (newIdentities.length) {
        await identitiesDb.bulkInsertIdentities(newIdentities, ctx.connection!);
        allIdentitiesAndProfiles =
          await identitiesDb.getEverythingRelatedToIdentitiesByAddresses(
            addresses,
            ctx.connection!
          );
      }
      const identitiesMissingProfiles = Object.entries(
        Object.values(allIdentitiesAndProfiles)
          .filter((it) => !it.profile)
          .reduce(
            (acc, it) => {
              acc[it.identity.primary_address] = it.identity.profile_id!;
              return acc;
            },
            {} as Record<string, string>
          )
      ).map(([address, profileId]) => ({ address, profileId }));
      const now = Time.now().toDate();
      const authenticatedWallet =
        ctx.authenticationContext?.authenticatedWallet ?? NULL_ADDRESS;
      const newProfileEntities = identitiesMissingProfiles.map<Profile>(
        ({ address, profileId }) => ({
          external_id: profileId,
          handle: `id-${address}`,
          normalised_handle: `id-${address}`,
          primary_wallet: address,
          created_by_wallet: authenticatedWallet,
          classification: ProfileClassification.PSEUDONYM,
          created_at: now
        })
      );
      const newProfileCreationLogs =
        newProfileEntities.flatMap<ProfileActivityLog>((profile) => [
          {
            id: ids.uniqueShortId(),
            profile_id: profile.external_id,
            target_id: null,
            type: ProfileActivityLogType.PROFILE_CREATED,
            contents: JSON.stringify({}),
            proxy_id: null,
            created_at: now,
            additional_data_1: null,
            additional_data_2: null
          },
          {
            id: ids.uniqueShortId(),
            profile_id: profile.external_id,
            target_id: null,
            type: ProfileActivityLogType.HANDLE_EDIT,
            contents: JSON.stringify({
              authenticated_wallet: authenticatedWallet,
              new_value: profile.handle
            }),
            proxy_id: null,
            created_at: now,
            additional_data_1: null,
            additional_data_2: null
          },
          {
            id: ids.uniqueShortId(),
            profile_id: profile.external_id,
            target_id: null,
            type: ProfileActivityLogType.CLASSIFICATION_EDIT,
            contents: JSON.stringify({
              authenticated_wallet: authenticatedWallet,
              new_value: profile.classification
            }),
            proxy_id: null,
            created_at: now,
            additional_data_1: null,
            additional_data_2: null
          }
        ]);
      if (newProfileEntities.length) {
        await Promise.all([
          profilesDb.bulkInsertProfiles(newProfileEntities, ctx),
          profileActivityLogsDb.bulkInsertProfileActivityLogs(
            newProfileCreationLogs,
            ctx
          )
        ]);
        await identitiesDb.updateIdentityProfilesOfIds(
          newProfileEntities.map((it) => it.external_id),
          ctx
        );
      }
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->bulkCreateIdentities`);
    }
  }
}

export const identitiesService = new IdentitiesService(
  identitiesDb,
  identitySubscriptionsDb,
  userNotifier,
  identityFetcher,
  contentModerationDb,
  identityChainIds
);
