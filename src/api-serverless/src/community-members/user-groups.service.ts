import { withoutHelpBotCreditsSql } from '@/rates/rating-credit';
import {
  ADDRESS_CONSOLIDATION_KEY,
  EXTERNAL_INDEXED_OWNERSHIP_721_TABLE,
  GRADIENT_CONTRACT,
  IDENTITIES_TABLE,
  MEMELAB_CONTRACT,
  MEMES_CONTRACT,
  NFT_OWNERS_TABLE,
  PROFILE_GROUPS_TABLE,
  RATINGS_TABLE,
  XTDH_GRANT_TOKENS_TABLE,
  XTDH_GRANTS_TABLE
} from '@/constants';
import {
  getLevelComponentsBorderByLevel,
  getLevelFromScore,
  LAST_SAFE_LEVEL
} from '@/profiles/profile-level';
import {
  GroupBeneficiaryGrantMatchMode,
  GroupNftOwnershipMatchMode,
  GroupTdhInclusionStrategy,
  UserGroupEntity
} from '@/entities/IUserGroup';
import {
  type GroupMembershipSql,
  type IdentityGroupMembership,
  type IdentityGroupMembershipPage,
  userGroupsDb,
  UserGroupsDb
} from '@/user-groups/user-groups.db';
import slugify from 'slugify';
import { isDeepStrictEqual } from 'node:util';
import {
  BadRequestException,
  CustomApiCompliantException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import { giveReadReplicaTimeToCatchUp } from '../api-helpers';
import { RateMatter } from '@/entities/IRating';
import { ApiChangeGroupVisibility } from '@/api/generated/models/ApiChangeGroupVisibility';
import { ApiGroupFull } from '@/api/generated/models/ApiGroupFull';
import { ApiGroupFilterDirection } from '@/api/generated/models/ApiGroupFilterDirection';
import { ApiGroupDescription } from '@/api/generated/models/ApiGroupDescription';
import { ApiCreateGroupDescription } from '@/api/generated/models/ApiCreateGroupDescription';
import { ApiGroupBeneficiaryGrantMatchMode } from '@/api/generated/models/ApiGroupBeneficiaryGrantMatchMode';
import { ApiGroupNftOwnershipMatchMode } from '@/api/generated/models/ApiGroupNftOwnershipMatchMode';
import {
  ApiGroupOwnsNft,
  ApiGroupOwnsNftNameEnum
} from '../generated/models/ApiGroupOwnsNft';
import { Time, Timer } from '@/time';
import * as mcache from 'memory-cache';
import { RequestContext } from '@/request.context';
import { readWaveCatalogueWithDiagnostics } from './wave-catalogue-read-diagnostics';
import { membershipEligibilityUnavailable } from './eligibility-unavailable';
import { readEligibilityRedis } from './eligibility-redis-retry';
import {
  movingWaveRefusal,
  wavesFreezeAtMs,
  WAVES_FROZEN_GROUP_MESSAGE,
  WAVES_FROZEN_GROUP_VISIBILITY_MESSAGE,
  WAVES_ON_CHAIN_GROUP_MESSAGE,
  WAVES_ON_CHAIN_GROUP_VISIBILITY_MESSAGE
} from '@/waves-freeze/waves-freeze';
import { groupStays } from '@/waves-scope/waves-scope';
import { toChainIdsForOutput } from '@/chain-ids/chain-id-output';
import { isAnyGroupFrozen } from '@/waves-freeze/waves-freeze-scope';
import {
  CatalogueRead,
  RedisWaveGroupsCatalogueStore,
  WaveGroupsCatalogue
} from './wave-groups-catalogue';

import { NEXTGEN_CORE_CONTRACT } from '@/nextgen/nextgen_constants';
import { Network } from '@/ethereum-rpc/ethereum-rpc-network';
import {
  hasGroupGotAnyNonIdentityConditions,
  isAnyGroupByOwningsCriteria,
  isAnyGroupByTotalSentCicOrRepCriteria,
  isGroupViolatingAnySpecificCicCriteria,
  isGroupViolatingAnySpecificRepCriteria,
  isProfileViolatingGroupsProfileCicCriteria,
  isProfileViolatingGroupsProfileLevelCriteria,
  isProfileViolatingGroupsProfileRepCriteria,
  isProfileViolatingGroupsProfileTdhCriteria,
  isProfileViolatingOwnsCriteria,
  isProfileViolatingTotalSentCicCriteria,
  isProfileViolatingTotalSentRepCriteria,
  ProfileSimpleMetrics
} from '@/groups/user-group-predicates';
import { identityFetcher } from '../identities/identity.fetcher';
import { ApiIdentity } from '../generated/models/ApiIdentity';
import { enums } from '@/enums';
import { ids } from '@/ids';
import { collections } from '@/collections';
import {
  clearWaveGroupsCache,
  evictWaveGroupsEntityCache,
  getRedisClient,
  waitForRedisReady,
  WAVE_GROUPS_VERSION_CACHE_KEY
} from '@/redis';
import { env } from '@/env';
import { ApiGroupTdhInclusionStrategy } from '../generated/models/ApiGroupTdhInclusionStrategy';
import { assertUnreachable } from '@/assertions';
import { metricsRecorder, MetricsRecorder } from '@/metrics/MetricsRecorder';
import { xTdhRepository } from '@/xtdh/xtdh.repository';
import { XTdhGrantStatus, XTdhGrantTokenMode } from '@/entities/IXTdhGrant';
import { xTdhGrantsFinder } from '@/xtdh/xtdh-grants.finder';
import { xTdhGrantApiConverter } from '../xtdh/grants/xtdh-grant.api-converter';
import { Logger } from '@/logging';
import { moderationReviewDb } from '@/content-moderation/moderation-review.db';
import {
  profilePreferencesDb,
  ProfilePreferencesDb
} from '@/profile-preferences/profile-preferences.db';
import { ConnectionWrapper } from '@/sql-executor';
import { inSequence } from '@/db/in-sequence';
import { DirectMessageAdmissionService } from '@/api/direct-messages/direct-message-admission.service';

import { performance } from 'node:perf_hooks';
import { createHash, randomInt } from 'node:crypto';
import { moderationPresentationService } from '@/content-moderation/moderation-presentation.service';
import {
  acquireEligibleGroupsLease,
  ELIGIBLE_GROUPS_REQUEST_BUDGET_MS,
  invalidateEligibleGroupsResult,
  publishEligibleGroupsResult,
  readEligibleGroupsInvalidation,
  releaseEligibleGroupsLease,
  renewEligibleGroupsLease
} from './eligible-groups-lease';

export type NewUserGroupEntity = Omit<
  UserGroupEntity,
  'id' | 'created_at' | 'created_by' | 'is_pure_profile_group'
>;

export type NewUserGroupInput = Omit<
  NewUserGroupEntity,
  'profile_group_id' | 'excluded_profile_group_id'
> & {
  addresses: string[];
  excluded_addresses: string[];
};

type GClean = Omit<
  ApiGroupDescription,
  | 'identity_group_identities_count'
  | 'excluded_identity_group_identities_count'
  | 'is_beneficiary_of_grant'
>;

type GroupSqlOptions = {
  forOnlineRecipients?: boolean;
  // Restrict REP work to profiles that can match a member list/count search.
  // The caller must still apply the search to the final identity rows.
  memberSearch?: string | null;
};

// Required makes new top-level criteria, including optional ones, require an
// explicit template update. Exact comparison rejects unknown runtime criteria.
const LEVEL_ZERO_ONLY_GROUP: Required<GClean> = {
  cic: { min: null, max: null, user_identity: null, direction: null },
  rep: {
    min: null,
    max: null,
    user_identity: null,
    direction: null,
    category: null
  },
  level: { min: 0, max: null },
  tdh: {
    min: null,
    max: null,
    inclusion_strategy: ApiGroupTdhInclusionStrategy.Tdh
  },
  owns_nfts: [],
  identity_group_id: null,
  excluded_identity_group_id: null,
  is_beneficiary_of_grant_id: null,
  is_beneficiary_of_grant_match_mode: ApiGroupBeneficiaryGrantMatchMode.AnyToken
};

/**
 * Accepts only the exact level-zero criteria after removing API display fields.
 * Extra or changed membership rules keep the general query path.
 */
function isLevelZeroOnlyGroup(group: GClean): boolean {
  const criteria: Record<string, unknown> = { ...group };
  // These API display fields do not define membership.
  delete criteria.identity_group_identities_count;
  delete criteria.excluded_identity_group_identities_count;
  delete criteria.is_beneficiary_of_grant;
  return isDeepStrictEqual(criteria, LEVEL_ZERO_ONLY_GROUP);
}

type PreviewIdentityMembership = {
  readonly includedAddresses: readonly string[];
  readonly excludedAddresses: readonly string[];
};

// Eligibility results from writers that cap levels at 100 can have the same
// profile timestamp, catalogue version and invalidation marker. Keep the
// existing shared lease and invalidation keys, but never reuse those results.
const ELIGIBILITY_LEVEL_FORMULA = 2;

type EligibleGroupsCacheEntry = {
  readonly levelFormula: typeof ELIGIBILITY_LEVEL_FORMULA;
  readonly eligibleGroupIds: string[];
  readonly computedAtMillis: number;
  readonly waveGroupsVersion: number;
  readonly invalidation?: string;
};

type EligibleGroupsMemoryCacheEntry = EligibleGroupsCacheEntry & {
  readonly invalidation: string;
};

type ProfileGroupRating = {
  readonly other_side_id: string;
  readonly matter: RateMatter;
  readonly matter_category: string;
  readonly rating: number;
};

type GroupedProfileRatings = {
  readonly incomingRatings: ProfileGroupRating[];
  readonly outgoingRatings: ProfileGroupRating[];
};

type DirectGroupInvolvement = {
  readonly groupsIdsUserIsEligibleByIdentity: string[];
  readonly groupIdsUserIsBannedFromByIdentity: string[];
};

type PrefetchedEligibilityCheckData = {
  readonly profile: ProfileSimpleMetrics;
  readonly directInvolvement: DirectGroupInvolvement;
  readonly sentCicAndRep: { cic: number; rep: number } | undefined;
  readonly ownings: Record<string, string[]> | undefined;
  readonly groupedRatings: GroupedProfileRatings | undefined;
  readonly groupIdsWhereProfileIsBeneficiary: string[] | undefined;
};

const DEFAULT_ELIGIBLE_GROUPS_CACHE_TTL_SEC = 60;
const ELIGIBLE_GROUPS_MEMORY_CACHE_PREFIX = 'eligible-groups-v2';
const ELIGIBLE_GROUPS_REDIS_CACHE_PREFIX = 'cache_6529_eligible_groups';
export const ELIGIBLE_GROUPS_LEASE_RENEW_MS = 1_000;
/**
 * How often a request waiting on another request's eligibility computation
 * looks for its published result: 25-50 ms, jittered. A computation takes
 * about 270 ms on average, so a longer poll mostly adds idle wait on top.
 */
const ELIGIBLE_GROUPS_PEER_POLL_MIN_MS = 25;
const ELIGIBLE_GROUPS_PEER_POLL_JITTER_MS = 25;
/**
 * How long eligibility waits for a Redis client that is still connecting (a
 * cold start whose first connection outlived its budget) before failing
 * closed. Two cold starts returned 503 tens of ms before their client was
 * ready; a real outage still fails closed after this wait.
 */
const ELIGIBILITY_REDIS_READY_WAIT_MS = 300;
const WAVE_GROUPS_CACHE_TTL_DEFAULT_SEC = 60;
const eligibleGroupsPromisesByProfileId = new Map<string, Promise<string[]>>();
const logger = Logger.get('USER_GROUPS_SERVICE');
const DEFAULT_BENEFICIARY_GRANT_MATCH_MODE =
  GroupBeneficiaryGrantMatchMode.ANY_TOKEN;
const DEFAULT_NFT_OWNERSHIP_MATCH_MODE = GroupNftOwnershipMatchMode.ALL_TOKENS;

function savedTdhStrategy(
  group: UserGroupEntity,
  purpose: 'response' | 'export'
) {
  const strategy = enums.resolveOrThrow(
    ApiGroupTdhInclusionStrategy,
    group.tdh_inclusion_strategy
  );
  // An unused selector is not a saved threshold. Zero is a real bound.
  if (
    purpose === 'response' &&
    group.tdh_min === null &&
    group.tdh_max === null &&
    group.is_beneficiary_of_grant_id === null &&
    (group.is_beneficiary_of_grant_match_mode ??
      DEFAULT_BENEFICIARY_GRANT_MATCH_MODE) ===
      DEFAULT_BENEFICIARY_GRANT_MATCH_MODE &&
    (strategy === ApiGroupTdhInclusionStrategy.Both ||
      strategy === ApiGroupTdhInclusionStrategy.Xtdh)
  ) {
    return ApiGroupTdhInclusionStrategy.Tdh;
  }
  return strategy;
}

async function resolveEligibilityReads<T extends readonly unknown[]>(reads: {
  readonly [K in keyof T]: () => Promise<T[K]> | T[K];
}): Promise<T> {
  return Promise.all(reads.map((read) => read())) as unknown as Promise<T>;
}

type GroupVisibilityChange = ApiChangeGroupVisibility & {
  group_id: string;
  profile_id: string;
  idempotencyKey?: string;
};

type BeforeGroupReplacement = (
  params: {
    readonly currentGroup: ApiGroupFull;
    readonly replacedGroupId: string;
  },
  ctx: RequestContext
) => Promise<void>;

function visibilityRequestHash(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export class UserGroupsService {
  public static readonly GENERATED_VIEW = 'user_groups_view';

  /**
   * Shared inbound DM admission (blocks, DM policy, group membership). Other
   * conversation-creation paths use the same instance through
   * `direct-message-admission.instance.ts`.
   */
  public readonly directMessageAdmission: DirectMessageAdmissionService;

  /** Wave-related group entities, kept in memory per process (see the class). */
  private readonly waveGroupsCatalogue = new WaveGroupsCatalogue({
    store: () => {
      const client = getRedisClient();
      return client ? new RedisWaveGroupsCatalogueStore(client) : null;
    },
    load: (timer) => this.loadWaveRelatedGroupEntities(timer),
    ttlSec: () =>
      env.getIntOrNull('WAVE_GROUPS_CACHE_TTL_SEC') ??
      WAVE_GROUPS_CACHE_TTL_DEFAULT_SEC,
    readAndParse: (read, timer) => this.readWaveCatalogueBlob(read, timer)
  });

  constructor(
    private readonly userGroupsDb: UserGroupsDb,
    private readonly metricsRecorder: MetricsRecorder,
    private readonly profilePreferences: ProfilePreferencesDb = profilePreferencesDb,
    directMessageAdmission?: DirectMessageAdmissionService
  ) {
    this.directMessageAdmission =
      directMessageAdmission ??
      new DirectMessageAdmissionService({
        preferences: this.profilePreferences,
        groups: this,
        groupNames: (groups, ctx) =>
          moderationPresentationService.groupNames(groups, ctx)
      });
  }

  private async timeAsync<T>(
    timer: Timer | undefined,
    key: string,
    action: () => Promise<T>
  ): Promise<T> {
    timer?.start(key);
    try {
      return await action();
    } finally {
      timer?.stop(key);
    }
  }

  private timeSync<T>(
    timer: Timer | undefined,
    key: string,
    action: () => T
  ): T {
    timer?.start(key);
    try {
      return action();
    } finally {
      timer?.stop(key);
    }
  }

  async save(
    group: NewUserGroupInput,
    createdBy: string,
    ctx: RequestContext,
    isVisible = false,
    prepareNameBeforeSave?: (
      connection: ConnectionWrapper<unknown>
    ) => Promise<string>
  ): Promise<ApiGroupFull> {
    const savedEntity =
      await this.userGroupsDb.executeNativeQueriesInTransaction(
        async (connection) => {
          const ctxWithConnection = { ...ctx, connection };
          const preparedName = await prepareNameBeforeSave?.(connection);
          const id = await this.insertNewGroup(
            { ...group, name: preparedName ?? group.name },
            createdBy,
            ctxWithConnection,
            isVisible
          );
          return await this.getByIdOrThrow(id, ctxWithConnection);
        }
      );
    await this.refreshNewGroupEligibility(group, createdBy);
    return savedEntity;
  }

  /** Insert a group as part of the transaction that assigns it to a resource. */
  public async insertNewGroup(
    group: NewUserGroupInput,
    createdBy: string,
    ctx: RequestContext & { connection: ConnectionWrapper<unknown> },
    isVisible: boolean
  ): Promise<string> {
    if (group.is_beneficiary_of_grant_id != null) {
      throw new BadRequestException(
        'New groups cannot require an xTDH grant. Refresh the page or update the app and remove the grant requirement.'
      );
    }
    if (
      group.tdh_inclusion_strategy !== GroupTdhInclusionStrategy.TDH &&
      (group.tdh_min != null || group.tdh_max != null)
    ) {
      throw new BadRequestException(
        'New groups cannot use xTDH in their thresholds. Refresh the page or update the app and select TDH.'
      );
    }
    const id =
      slugify(group.name, {
        replacement: '-',
        lower: true,
        strict: true
      }).slice(0, 50) +
      '-' +
      ids.uniqueShortId();
    await this.validateBeneficiaryGrantCriteria(
      group.is_beneficiary_of_grant_id,
      group.is_beneficiary_of_grant_match_mode ??
        DEFAULT_BENEFICIARY_GRANT_MATCH_MODE,
      ctx
    );
    const inclusionGroups = group.addresses.length
      ? await this.userGroupsDb.insertGroupEntriesAndGetGroupIds(
          group.addresses,
          ctx.connection
        )
      : null;
    const exclusionGroups = group.excluded_addresses.length
      ? await this.userGroupsDb.insertGroupEntriesAndGetGroupIds(
          group.excluded_addresses,
          ctx.connection
        )
      : null;
    await this.userGroupsDb.save(
      {
        ...group,
        // Older clients send BOTH even when the group has no TDH bounds.
        tdh_inclusion_strategy: GroupTdhInclusionStrategy.TDH,
        id,
        created_at: new Date(),
        created_by: createdBy,
        visible: isVisible,
        profile_group_id: inclusionGroups?.profile_group_id ?? null,
        excluded_profile_group_id: exclusionGroups?.profile_group_id ?? null
      },
      ctx.connection
    );
    await this.metricsRecorder.recordActiveIdentity(
      { identityId: createdBy },
      ctx
    );
    return id;
  }

  public async refreshNewGroupEligibility(
    group: NewUserGroupInput,
    createdBy: string
  ): Promise<void> {
    await giveReadReplicaTimeToCatchUp();
    if (this.isNewGroupEligibilityScopedToItsMembers(group)) {
      // Inclusion-list-only group: every listed (and excluded) member already
      // got an individual profile_group_changes bump when the list rows were
      // inserted, and nobody outside the list can be affected. Skip the global
      // version bump which would invalidate all profiles' eligibility caches.
      await evictWaveGroupsEntityCache();
    } else {
      await clearWaveGroupsCache();
    }
    await this.invalidateGroupsUserIsEligibleFor(createdBy);
  }

  /**
   * True if the new group's eligibility is fully determined by an explicit
   * inclusion list (has addresses, no criteria conditions). An exclusions-only
   * group means "everyone except X" and a criteria group can match anyone, so
   * both of those can affect profiles outside any member list.
   */
  private isNewGroupEligibilityScopedToItsMembers(
    group: Omit<
      NewUserGroupEntity,
      'profile_group_id' | 'excluded_profile_group_id'
    > & {
      addresses: string[];
    }
  ): boolean {
    return (
      group.addresses.length > 0 &&
      !hasGroupGotAnyNonIdentityConditions({
        ...group,
        id: '',
        created_at: new Date(),
        created_by: '',
        profile_group_id: null,
        excluded_profile_group_id: null,
        is_pure_profile_group: false
      })
    );
  }

  public async findOrCreateDirectMessageGroup(
    creatorProfile: ApiIdentity,
    identityAddresses: string[],
    ctx: RequestContext
  ): Promise<ApiGroupFull> {
    const uniqueIdentityAddresses = collections.distinct(identityAddresses);
    const allAddresses = collections.distinct([
      creatorProfile.primary_wallet,
      ...uniqueIdentityAddresses
    ]);
    const existingGroup = await this.userGroupsDb.findDirectMessageGroup(
      allAddresses,
      ctx
    );
    if (existingGroup) {
      return (await this.mapForApi([existingGroup], ctx))[0];
    }
    const userGroup: Omit<
      NewUserGroupEntity,
      'profile_group_id' | 'excluded_profile_group_id'
    > & {
      addresses: string[];
      excluded_addresses: string[];
    } = {
      name: `DM - ${creatorProfile.handle}`,
      cic_min: null,
      cic_max: null,
      cic_user: null,
      cic_direction: null,
      rep_min: null,
      rep_max: null,
      rep_user: null,
      rep_direction: null,
      rep_category: null,
      tdh_min: null,
      tdh_max: null,
      tdh_inclusion_strategy: GroupTdhInclusionStrategy.TDH,
      level_min: null,
      level_max: null,
      owns_meme: false,
      owns_gradient: false,
      owns_lab: false,
      owns_nextgen: false,
      owns_meme_tokens: null,
      owns_meme_tokens_match_mode: DEFAULT_NFT_OWNERSHIP_MATCH_MODE,
      owns_gradient_tokens: null,
      owns_gradient_tokens_match_mode: DEFAULT_NFT_OWNERSHIP_MATCH_MODE,
      owns_lab_tokens: null,
      owns_lab_tokens_match_mode: DEFAULT_NFT_OWNERSHIP_MATCH_MODE,
      owns_nextgen_tokens: null,
      owns_nextgen_tokens_match_mode: DEFAULT_NFT_OWNERSHIP_MATCH_MODE,
      addresses: allAddresses,
      excluded_addresses: [],
      visible: true,
      is_private: true,
      is_direct_message: true,
      is_beneficiary_of_grant_id: null,
      is_beneficiary_of_grant_match_mode: DEFAULT_BENEFICIARY_GRANT_MATCH_MODE
    };

    return await this.save(
      userGroup,
      creatorProfile.id!,
      ctx,
      true,
      async (connection) => {
        const lockedRecipients =
          await this.profilePreferences.getDirectMessageRecipientsForAdmission(
            uniqueIdentityAddresses,
            creatorProfile.id!,
            connection
          );
        if (lockedRecipients.length !== uniqueIdentityAddresses.length) {
          throw new BadRequestException(`Invalid identity addresses.`);
        }
        await this.directMessageAdmission.assertRecipientsAdmitted(
          creatorProfile.id!,
          lockedRecipients,
          { connection, timer: ctx.timer }
        );
        const handles = lockedRecipients.map((recipient) => recipient.handle);
        return `DM - ${[creatorProfile.handle, ...handles].join(' / ')}`;
      }
    );
  }

  private async whichOfGivenGroupsIsUserEligibleFor(
    {
      profileId,
      givenGroups,
      preloadedGroupEntities
    }: {
      profileId: string;
      givenGroups?: string[];
      preloadedGroupEntities?: UserGroupEntity[];
    },
    timer?: Timer
  ): Promise<string[]> {
    return this.timeAsync(
      timer,
      'whichOfGivenGroupsIsUserEligibleFor',
      async () => {
        const givenGroupEntities =
          preloadedGroupEntities ??
          (givenGroups?.length
            ? await this.getGivenGroupEntities(givenGroups, timer)
            : []);
        if (!givenGroupEntities.length) {
          return [];
        }
        const prefetchedData = await this.prefetchEligibilityCheckData(
          profileId,
          givenGroupEntities,
          timer
        );
        if (!prefetchedData) {
          return [];
        }
        return this.applyEliminationChain(
          givenGroupEntities,
          prefetchedData,
          timer
        );
      }
    );
  }

  private async prefetchEligibilityCheckData(
    profileId: string,
    candidateGroupEntities: UserGroupEntity[],
    timer?: Timer
  ): Promise<PrefetchedEligibilityCheckData | null> {
    // The needed datasets are derived from the FULL candidate set, which is a
    // superset of what the previous sequential flow fetched (it derived each
    // stage's needs from the already-filtered group list). Results are
    // identical because each eliminate filter only reads the rows matching its
    // own group's criteria.
    const needsSentCicAndRep = isAnyGroupByTotalSentCicOrRepCriteria(
      candidateGroupEntities
    );
    const needsOwnings = isAnyGroupByOwningsCriteria(candidateGroupEntities);
    const { users, categories } =
      this.extractAllCicRepUsersAndCategoriesFromGroups(candidateGroupEntities);
    const needsGranularRatings = users.length !== 0 || categories.length !== 0;
    const beneficiaryGrantGroups = candidateGroupEntities
      .filter((group) => !!group.is_beneficiary_of_grant_id)
      .map((group) => ({
        groupId: group.id,
        grantId: group.is_beneficiary_of_grant_id!,
        matchMode:
          group.is_beneficiary_of_grant_match_mode ??
          DEFAULT_BENEFICIARY_GRANT_MATCH_MODE
      }));
    const [
      identityEntity,
      directInvolvement,
      sentCicAndRep,
      ownings,
      groupedRatings,
      groupIdsWhereProfileIsBeneficiary
    ] = await resolveEligibilityReads([
      () =>
        this.timeAsync(
          timer,
          'whichOfGivenGroupsIsUserEligibleFor->getIdentityByProfileId',
          () => this.userGroupsDb.getIdentityByProfileId(profileId)
        ),
      () =>
        this.getGroupsUserIsDirectlyInvolvedIn(
          {
            profileId,
            candidates: candidateGroupEntities.map((it) => it.id)
          },
          timer
        ),
      () =>
        needsSentCicAndRep
          ? this.timeAsync(
              timer,
              'whichOfGivenGroupsIsUserEligibleFor->getGivenCicAndRep',
              () => this.userGroupsDb.getGivenCicAndRep(profileId)
            )
          : undefined,
      () =>
        needsOwnings
          ? this.userGroupsDb.getAllProfileOwnedTokensByProfileIdGroupedByContract(
              profileId,
              { timer }
            )
          : undefined,
      () =>
        needsGranularRatings
          ? this.timeAsync(
              timer,
              'whichOfGivenGroupsIsUserEligibleFor->getIncomingOutgoingGroupedRatings',
              () =>
                this.getIncomingOutgoingGroupedRatings(
                  profileId,
                  users,
                  categories
                )
            )
          : undefined,
      () =>
        beneficiaryGrantGroups.length
          ? this.userGroupsDb.findBeneficiaryGrantGroupIdsForProfile(
              { beneficiaryGrantGroups, profileId },
              { timer }
            )
          : undefined
    ] as const);
    if (!identityEntity) {
      return null;
    }
    return {
      profile: {
        profile_id: identityEntity.profile_id!,
        rep: identityEntity.rep,
        cic: identityEntity.cic,
        tdh: identityEntity.tdh,
        xtdh: identityEntity.xtdh,
        level: getLevelFromScore(identityEntity.level_raw)
      },
      directInvolvement,
      sentCicAndRep,
      ownings,
      groupedRatings,
      groupIdsWhereProfileIsBeneficiary
    };
  }

  private applyEliminationChain(
    givenGroupEntities: UserGroupEntity[],
    prefetchedData: PrefetchedEligibilityCheckData,
    timer?: Timer
  ): string[] {
    const { groupsWhereUserIsInByIdentity, groupsInNeedOfAdditionalCheck } =
      this.eliminateBannedGroupsAndGroupRestByInByIdentityAndNeedsAdditionalCheck(
        givenGroupEntities,
        prefetchedData.directInvolvement,
        timer
      );
    const groupsAfterSimpleMetricsCheck =
      this.eliminateGroupsBySimpleMetricsViolations(
        groupsInNeedOfAdditionalCheck,
        prefetchedData.profile,
        timer
      );
    const groupsAfterTotalSentCheck =
      this.eliminateGroupsByFullOutgoingCicAndRep(
        groupsAfterSimpleMetricsCheck,
        prefetchedData.sentCicAndRep,
        timer
      );
    const groupsAfterOwningsCheck = this.eliminateGroupsByOwnings(
      groupsAfterTotalSentCheck,
      prefetchedData.ownings,
      timer
    );
    const groupsAfterGranularRatingsCheck =
      this.eliminateGroupsByGranularRatings(
        groupsAfterOwningsCheck,
        prefetchedData.groupedRatings,
        timer
      );
    const groupEntitiesWhichPassedAllChecks =
      this.eliminateGroupsByBeneficiaryGrants(
        groupsAfterGranularRatingsCheck,
        prefetchedData.groupIdsWhereProfileIsBeneficiary,
        timer
      );
    return [
      ...groupEntitiesWhichPassedAllChecks.map((it) => it.id),
      ...groupsWhereUserIsInByIdentity.map((it) => it.id)
    ];
  }

  private async getGivenGroupEntities(
    givenGroups: string[],
    timer?: Timer
  ): Promise<UserGroupEntity[]> {
    return this.timeAsync(
      timer,
      'whichOfGivenGroupsIsUserEligibleFor->getGivenGroupEntities',
      () => this.userGroupsDb.getByIds(givenGroups, { timer })
    );
  }

  private getAllWaveRelatedGroupEntities(
    timer?: Timer,
    signal?: AbortSignal
  ): Promise<CatalogueRead> {
    return this.waveGroupsCatalogue.get({ timer, signal });
  }

  /** The catalogue from the database: wave-related group ids, then entities. */
  private async loadWaveRelatedGroupEntities(
    timer?: Timer
  ): Promise<UserGroupEntity[]> {
    const givenGroups = await this.getAllWaveRelatedGroupIds(timer);
    return this.userGroupsDb.getByIds(givenGroups, { timer });
  }

  /** Reads and parses the catalogue blob through the read diagnostics. */
  private async readWaveCatalogueBlob(
    read: () => Promise<string | null>,
    timer?: Timer
  ): Promise<{ groups: UserGroupEntity[]; bytes: number } | null> {
    const timerPrefix =
      'whichOfGivenGroupsIsUserEligibleFor->getGivenGroupEntities';
    const result = await readWaveCatalogueWithDiagnostics(
      getRedisClient() ?? {},
      () => this.timeAsync(timer, `${timerPrefix}->redisGet`, read),
      (raw) => ({
        groups: this.timeSync(timer, `${timerPrefix}->redisJsonParse`, () =>
          JSON.parse(raw)
        ) as UserGroupEntity[],
        bytes: Buffer.byteLength(raw, 'utf8')
      })
    );
    return result.hit ? result.value : null;
  }

  private async getAllWaveRelatedGroupIds(timer?: Timer): Promise<string[]> {
    return await this.timeAsync(
      timer,
      'getGroupsUserIsEligibleFor->getAllWaveRelatedGroups',
      () => this.userGroupsDb.getAllWaveRelatedGroups({ timer })
    );
  }

  private eliminateGroupsByBeneficiaryGrants(
    groups: UserGroupEntity[],
    groupIdsWhereProfileIsBeneficiary: string[] | undefined,
    timer?: Timer
  ): UserGroupEntity[] {
    return this.timeSync(
      timer,
      'whichOfGivenGroupsIsUserEligibleFor->eliminateGroupsByBeneficiaryGrants',
      () => {
        if (groupIdsWhereProfileIsBeneficiary === undefined) {
          return groups;
        }
        return groups.filter(
          (group) =>
            !group.is_beneficiary_of_grant_id ||
            groupIdsWhereProfileIsBeneficiary.includes(group.id)
        );
      }
    );
  }

  private eliminateGroupsByGranularRatings(
    groups: UserGroupEntity[],
    groupedRatings: GroupedProfileRatings | undefined,
    timer?: Timer
  ): UserGroupEntity[] {
    return this.timeSync(
      timer,
      'whichOfGivenGroupsIsUserEligibleFor->eliminateGroupsByGranularRatings',
      () => {
        if (!groupedRatings) {
          return groups;
        }
        const { outgoingRatings, incomingRatings } = groupedRatings;
        return groups.filter(
          (entity) =>
            !isGroupViolatingAnySpecificRepCriteria(
              entity,
              incomingRatings,
              outgoingRatings
            ) &&
            !isGroupViolatingAnySpecificCicCriteria(
              entity,
              incomingRatings,
              outgoingRatings
            )
        );
      }
    );
  }

  private async getIncomingOutgoingGroupedRatings(
    profileId: string,
    users: string[],
    categories: string[]
  ): Promise<GroupedProfileRatings> {
    const ratings = await this.userGroupsDb.getRatings(
      profileId,
      users,
      categories
    );
    const { outgoingRatings, incomingRatings } = ratings.reduce(
      (acc, rating) => {
        if (rating.rater_profile_id === profileId) {
          acc.outgoingRatings.push({
            matter: rating.matter,
            matter_category: rating.matter_category,
            rating: rating.rating,
            other_side_id: rating.matter_target_id
          });
        } else {
          acc.incomingRatings.push({
            matter: rating.matter,
            matter_category: rating.matter_category,
            rating: rating.rating,
            other_side_id: rating.rater_profile_id
          });
        }
        return acc;
      },
      { outgoingRatings: [], incomingRatings: [] } as {
        incomingRatings: ProfileGroupRating[];
        outgoingRatings: ProfileGroupRating[];
      }
    );
    return {
      outgoingRatings,
      incomingRatings
    };
  }

  private extractAllCicRepUsersAndCategoriesFromGroups(
    groups: UserGroupEntity[]
  ): { users: string[]; categories: string[] } {
    const { usersSet, categoriesSet } = groups.reduce(
      (acc, entity) => {
        if (entity.cic_user) {
          acc.usersSet.add(entity.cic_user);
        }
        if (entity.rep_user) {
          acc.usersSet.add(entity.rep_user);
        }
        if (entity.rep_category) {
          acc.categoriesSet.add(entity.rep_category);
        }
        return acc;
      },
      { usersSet: new Set(), categoriesSet: new Set() } as {
        usersSet: Set<string>;
        categoriesSet: Set<string>;
      }
    );
    const users = Array.from(usersSet);
    const categories = Array.from(categoriesSet);
    return { users, categories };
  }

  private eliminateGroupsByOwnings(
    groups: UserGroupEntity[],
    ownings: Record<string, string[]> | undefined,
    timer?: Timer
  ): UserGroupEntity[] {
    return this.timeSync(
      timer,
      'whichOfGivenGroupsIsUserEligibleFor->eliminateGroupsByOwnings',
      () => {
        if (!ownings) {
          return groups;
        }
        return groups.filter(
          (entity) => !isProfileViolatingOwnsCriteria(entity, ownings)
        );
      }
    );
  }

  private eliminateGroupsByFullOutgoingCicAndRep(
    groups: UserGroupEntity[],
    sentCicAndRep: { cic: number; rep: number } | undefined,
    timer?: Timer
  ): UserGroupEntity[] {
    return this.timeSync(
      timer,
      'whichOfGivenGroupsIsUserEligibleFor->eliminateGroupsByFullOutgoingCicAndRep',
      () => {
        if (!sentCicAndRep) {
          return groups;
        }
        const { cic, rep } = sentCicAndRep;
        return groups.filter(
          (entity) =>
            !isProfileViolatingTotalSentCicCriteria(cic, entity) &&
            !isProfileViolatingTotalSentRepCriteria(rep, entity)
        );
      }
    );
  }

  private eliminateGroupsBySimpleMetricsViolations(
    groups: UserGroupEntity[],
    profile: ProfileSimpleMetrics,
    timer?: Timer
  ): UserGroupEntity[] {
    return this.timeSync(
      timer,
      'whichOfGivenGroupsIsUserEligibleFor->eliminateGroupsBySimpleMetricsViolations',
      () =>
        groups.filter(
          (entity) =>
            !isProfileViolatingGroupsProfileTdhCriteria(profile, entity) &&
            !isProfileViolatingGroupsProfileLevelCriteria(profile, entity) &&
            !isProfileViolatingGroupsProfileCicCriteria(profile, entity) &&
            !isProfileViolatingGroupsProfileRepCriteria(profile, entity)
        )
    );
  }

  private eliminateBannedGroupsAndGroupRestByInByIdentityAndNeedsAdditionalCheck(
    groups: UserGroupEntity[],
    directInvolvement: DirectGroupInvolvement,
    timer?: Timer
  ): {
    groupsWhereUserIsInByIdentity: UserGroupEntity[];
    groupsInNeedOfAdditionalCheck: UserGroupEntity[];
  } {
    return this.timeSync(
      timer,
      'whichOfGivenGroupsIsUserEligibleFor->eliminateBannedGroupsAndDirectIdentityGroups',
      () => {
        const {
          groupsIdsUserIsEligibleByIdentity,
          groupIdsUserIsBannedFromByIdentity
        } = directInvolvement;

        const nonBannedGroups = groups.filter(
          (it) => !groupIdsUserIsBannedFromByIdentity.includes(it.id)
        );
        const groupsWhereUserIsInByIdentity = nonBannedGroups.filter((it) =>
          groupsIdsUserIsEligibleByIdentity.includes(it.id)
        );
        const groupsInNeedOfAdditionalCheck = nonBannedGroups
          .filter((it) => hasGroupGotAnyNonIdentityConditions(it))
          .filter((it) => !groupsIdsUserIsEligibleByIdentity.includes(it.id));
        const groupsWhereUserIsInJustByMissingExclusion =
          nonBannedGroups.filter(
            (it) =>
              !it.profile_group_id &&
              !!it.excluded_profile_group_id &&
              !groupIdsUserIsBannedFromByIdentity.includes(it.id) &&
              !hasGroupGotAnyNonIdentityConditions(it)
          );
        return {
          groupsWhereUserIsInByIdentity,
          groupsInNeedOfAdditionalCheck: [
            ...groupsInNeedOfAdditionalCheck,
            ...groupsWhereUserIsInJustByMissingExclusion
          ]
        };
      }
    );
  }

  private async getGroupsUserIsDirectlyInvolvedIn(
    {
      profileId,
      candidates
    }: {
      profileId: string;
      candidates: string[];
    },
    timer?: Timer
  ): Promise<DirectGroupInvolvement> {
    return this.timeAsync(
      timer,
      'whichOfGivenGroupsIsUserEligibleFor->getGroupsUserIsDirectlyInvolvedIn',
      async () => {
        const [
          groupsIdsUserIsEligibleByIdentity,
          groupIdsUserIsBannedFromByIdentity
        ] = await resolveEligibilityReads([
          () =>
            this.timeAsync(
              timer,
              'whichOfGivenGroupsIsUserEligibleFor->getGroupsUserIsDirectlyInvolvedIn->eligibleByIdentity',
              () =>
                this.userGroupsDb.getGroupsUserIsEligibleByIdentity({
                  profileId
                })
            ),
          () =>
            this.timeAsync(
              timer,
              'whichOfGivenGroupsIsUserEligibleFor->getGroupsUserIsDirectlyInvolvedIn->excludedByIdentity',
              () =>
                this.userGroupsDb.getGroupsUserIsExcludedFromByIdentity({
                  profileId
                })
            )
        ] as const);

        return {
          groupsIdsUserIsEligibleByIdentity:
            groupsIdsUserIsEligibleByIdentity.filter((it) =>
              candidates.includes(it)
            ),
          groupIdsUserIsBannedFromByIdentity:
            groupIdsUserIsBannedFromByIdentity.filter((it) =>
              candidates.includes(it)
            )
        };
      }
    );
  }

  public async invalidateGroupsUserIsEligibleFor(profileId: string) {
    mcache.del(this.getEligibleGroupsMemoryCacheKey(profileId));
    eligibleGroupsPromisesByProfileId.delete(profileId);
    if (!getRedisClient()) return;
    try {
      await invalidateEligibleGroupsResult(
        profileId,
        this.getEligibleGroupsCacheTtlSec()
      );
    } catch {
      // The database write may already be committed. Preserve the caller's
      // success result while reads fail closed during a Redis outage.
      logger.warn(
        '[ELIGIBILITY_COORDINATION] {"outcome":"invalidation_redis_error"}'
      );
    }
  }

  public async getGroupsUserIsEligibleFor(
    profileId: string | null,
    timer?: Timer | undefined
  ): Promise<string[]> {
    if (!profileId) {
      return [];
    }
    const timerKey = 'getGroupsUserIsEligibleFor';
    return this.timeAsync(timer, timerKey, async () => {
      const existingPromise = eligibleGroupsPromisesByProfileId.get(profileId);
      if (existingPromise !== undefined) {
        return await this.timeAsync(
          timer,
          `${timerKey}->localInFlightWait`,
          () => existingPromise
        );
      }

      const controller = new AbortController();
      let timeout: ReturnType<typeof setTimeout>;
      const promise = Promise.race([
        this.getGroupsUserIsEligibleForWithCache(
          profileId,
          timer,
          controller.signal
        ),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            controller.abort();
            logger.warn('[ELIGIBILITY_COORDINATION] {"outcome":"timeout"}');
            reject(membershipEligibilityUnavailable('timeout'));
          }, ELIGIBLE_GROUPS_REQUEST_BUDGET_MS);
        })
      ]).finally(() => clearTimeout(timeout));
      eligibleGroupsPromisesByProfileId.set(profileId, promise);
      try {
        return await promise;
      } finally {
        if (eligibleGroupsPromisesByProfileId.get(profileId) === promise) {
          eligibleGroupsPromisesByProfileId.delete(profileId);
        }
      }
    });
  }

  public async getGroupsUserIsEligibleForByIds(
    profileId: string | null,
    groupIds: readonly string[],
    timer?: Timer | undefined
  ): Promise<string[]> {
    if (!profileId || !groupIds.length) {
      return [];
    }
    const uniqueIds = collections.distinct(Array.from(groupIds));
    return await this.whichOfGivenGroupsIsUserEligibleFor(
      {
        profileId,
        givenGroups: uniqueIds
      },
      timer
    );
  }

  private async getGroupsUserIsEligibleForWithCache(
    profileId: string,
    timer?: Timer | undefined,
    signal?: AbortSignal
  ): Promise<string[]> {
    const deadline = performance.now() + ELIGIBLE_GROUPS_REQUEST_BUDGET_MS;
    // DB integration tests deliberately disable Redis to exercise rule logic.
    // Production cache misses still require shared coordination and fail 503.
    if (
      (process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'local') &&
      process.env.FORCE_AVOID_REDIS === 'true' &&
      !getRedisClient()
    ) {
      return this.computeGroupsUserIsEligibleFor(profileId, timer);
    }
    if (!getRedisClient()?.isReady)
      await waitForRedisReady(ELIGIBILITY_REDIS_READY_WAIT_MS);
    const ttlSec = this.getEligibleGroupsCacheTtlSec();
    const cached = await this.getInitiallyCachedEligibleGroups(
      profileId,
      ttlSec,
      timer
    );
    if (cached !== null) return cached;

    let waited = false;
    while (!signal?.aborted && performance.now() < deadline) {
      let lease;
      try {
        lease = await acquireEligibleGroupsLease(profileId);
      } catch (error) {
        logger.warn(
          'Eligible groups lease acquisition failed',
          error instanceof Error ? error.name : 'Unknown'
        );
        this.eligibilityUnavailable('redis_error');
      }
      if (lease) {
        return this.computeWithEligibleGroupsLease({
          profileId,
          lease,
          ttlSec,
          deadline,
          timer,
          takeover: waited,
          signal
        });
      }
      waited = true;
      const peerEntry = await this.readEligibleGroupsResultAfterWait(
        profileId,
        ttlSec,
        timer,
        signal
      );
      if (peerEntry) {
        this.logEligibilityRead({
          profileId,
          level: 'lock_wait',
          resultCount: peerEntry.eligibleGroupIds.length
        });
        return peerEntry.eligibleGroupIds;
      }
      const remaining = deadline - performance.now();
      if (remaining > 0) {
        const pollMs =
          ELIGIBLE_GROUPS_PEER_POLL_MIN_MS +
          randomInt(ELIGIBLE_GROUPS_PEER_POLL_JITTER_MS + 1);
        await Time.millis(Math.min(remaining, pollMs)).sleep();
      }
    }
    this.eligibilityUnavailable('timeout');
  }

  private async getInitiallyCachedEligibleGroups(
    profileId: string,
    ttlSec: number,
    timer?: Timer
  ): Promise<string[] | null> {
    const timerKey = 'getGroupsUserIsEligibleFor';
    const [latestProfileGroupChangeMillis, waveGroupsVersion, invalidation] =
      await Promise.all([
        this.timeAsync(
          timer,
          `${timerKey}->getLatestProfileGroupChangeMillis`,
          () => this.userGroupsDb.getLatestProfileGroupChangeMillis(profileId)
        ),
        this.getWaveGroupsCacheVersion(timer),
        this.getEligibleGroupsInvalidation(profileId)
      ]);

    const memoryCacheEntry = this.timeSync(
      timer,
      `${timerKey}->memoryCacheLookup`,
      () =>
        mcache.get(
          this.getEligibleGroupsMemoryCacheKey(profileId)
        ) as EligibleGroupsMemoryCacheEntry | null
    );
    if (
      memoryCacheEntry?.invalidation === invalidation &&
      this.isEligibleGroupsCacheEntryValid(
        memoryCacheEntry,
        latestProfileGroupChangeMillis,
        waveGroupsVersion
      )
    ) {
      return memoryCacheEntry.eligibleGroupIds;
    }

    const redisCacheEntry = await this.getEligibleGroupsRedisCacheEntry(
      profileId,
      timer
    );
    const invalidationAfterRead =
      await this.getEligibleGroupsInvalidation(profileId);
    if (
      invalidation === invalidationAfterRead &&
      this.isEligibleGroupsResultMarkerValid(
        redisCacheEntry,
        invalidationAfterRead
      ) &&
      this.isEligibleGroupsCacheEntryValid(
        redisCacheEntry,
        latestProfileGroupChangeMillis,
        waveGroupsVersion
      )
    ) {
      this.putEligibleGroupsMemoryCache(
        profileId,
        redisCacheEntry,
        ttlSec,
        invalidationAfterRead
      );
      this.logEligibilityRead({
        profileId,
        level: 'redis',
        resultCount: redisCacheEntry.eligibleGroupIds.length
      });
      return redisCacheEntry.eligibleGroupIds;
    }
    return null;
  }

  private async readEligibleGroupsResultAfterWait(
    profileId: string,
    ttlSec: number,
    timer?: Timer,
    signal?: AbortSignal
  ): Promise<EligibleGroupsCacheEntry | null> {
    const markerBeforeRead =
      await this.getEligibleGroupsInvalidation(profileId);
    const peerEntry = await this.getEligibleGroupsRedisCacheEntry(
      profileId,
      timer
    );
    // Nothing published yet: skip the database and version reads, which only
    // validate a result, so a frequent poll stays two Redis reads.
    if (!peerEntry || signal?.aborted) return null;
    const [currentProfileChange, currentWaveVersion, markerAfterRead] =
      await Promise.all([
        this.userGroupsDb.getLatestProfileGroupChangeMillis(profileId),
        this.getWaveGroupsCacheVersion(timer),
        this.getEligibleGroupsInvalidation(profileId)
      ]);
    if (
      signal?.aborted ||
      markerBeforeRead !== markerAfterRead ||
      !this.isEligibleGroupsResultMarkerValid(peerEntry, markerAfterRead) ||
      !this.isEligibleGroupsCacheEntryValid(
        peerEntry,
        currentProfileChange,
        currentWaveVersion
      )
    )
      return null;
    this.putEligibleGroupsMemoryCache(
      profileId,
      peerEntry,
      ttlSec,
      markerAfterRead
    );
    return peerEntry;
  }

  private async computeWithEligibleGroupsLease({
    profileId,
    lease,
    ttlSec,
    deadline,
    timer,
    takeover,
    signal
  }: {
    profileId: string;
    lease: { token: string; invalidation: string };
    ttlSec: number;
    deadline: number;
    timer?: Timer;
    takeover: boolean;
    signal?: AbortSignal;
  }): Promise<string[]> {
    let lostLease = false;
    let renewal = Promise.resolve();
    const onAbort = () => {
      lostLease = true;
      clearInterval(interval);
      void releaseEligibleGroupsLease(profileId, lease.token).catch(
        () => undefined
      );
    };
    const interval = setInterval(() => {
      renewal = renewal.then(async () => {
        if (lostLease) return;
        try {
          lostLease = !(await renewEligibleGroupsLease(profileId, lease.token));
        } catch {
          lostLease = true;
        }
      });
    }, ELIGIBLE_GROUPS_LEASE_RENEW_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    try {
      // A peer may have published between our first cache read and SET NX.
      const peerEntry = await this.getEligibleGroupsRedisCacheEntry(
        profileId,
        timer
      );
      const [beforeProfileChange, beforeWaveVersion, beforeInvalidation] =
        await Promise.all([
          this.userGroupsDb.getLatestProfileGroupChangeMillis(profileId),
          this.getWaveGroupsCacheVersion(timer),
          this.getEligibleGroupsInvalidation(profileId)
        ]);
      if (
        !signal?.aborted &&
        !lostLease &&
        beforeInvalidation === lease.invalidation &&
        this.isEligibleGroupsResultMarkerValid(peerEntry, beforeInvalidation) &&
        this.isEligibleGroupsCacheEntryValid(
          peerEntry,
          beforeProfileChange,
          beforeWaveVersion
        )
      ) {
        this.putEligibleGroupsMemoryCache(
          profileId,
          peerEntry,
          ttlSec,
          beforeInvalidation
        );
        return peerEntry.eligibleGroupIds;
      }
      const computeStartMillis = Time.currentMillis();
      const computeReport: { catalogue?: CatalogueRead } = {};
      const results = await this.computeGroupsUserIsEligibleFor(
        profileId,
        timer,
        signal,
        computeReport
      );
      const computedAtMillis = Time.currentMillis();
      const [afterProfileChange, afterWaveVersion] = await Promise.all([
        this.userGroupsDb.getLatestProfileGroupChangeMillis(profileId),
        this.getWaveGroupsCacheVersion(timer)
      ]);
      // Faults first, so a race never hides one: only the last reason is an
      // ordinary race that stays out of Sentry.
      this.failIfEligibilityBudgetSpent(signal, deadline);
      if (lostLease) this.eligibilityUnavailable('lease_lost');
      if (
        this.hasProfileGroupChangeAdvanced(
          beforeProfileChange,
          afterProfileChange
        ) ||
        beforeWaveVersion !== afterWaveVersion
      )
        this.eligibilityUnavailable('inputs_changed');
      await renewal;
      const cacheEntry: EligibleGroupsCacheEntry = {
        eligibleGroupIds: results,
        levelFormula: ELIGIBILITY_LEVEL_FORMULA,
        computedAtMillis,
        waveGroupsVersion: afterWaveVersion,
        invalidation: lease.invalidation
      };
      let published: boolean;
      try {
        published = await publishEligibleGroupsResult(
          profileId,
          lease.token,
          lease.invalidation,
          JSON.stringify(cacheEntry),
          ttlSec
        );
      } catch {
        this.eligibilityUnavailable('publish_redis_error');
      }
      if (!published) this.eligibilityUnavailable('lease_lost_or_invalidated');
      const [finalProfileChange, finalWaveVersion, finalInvalidation] =
        await Promise.all([
          this.userGroupsDb.getLatestProfileGroupChangeMillis(profileId),
          this.getWaveGroupsCacheVersion(timer),
          this.getEligibleGroupsInvalidation(profileId)
        ]);
      this.failIfEligibilityBudgetSpent(signal, deadline);
      if (
        this.hasProfileGroupChangeAdvanced(
          beforeProfileChange,
          finalProfileChange
        ) ||
        finalWaveVersion !== beforeWaveVersion ||
        finalInvalidation !== lease.invalidation
      )
        this.eligibilityUnavailable('inputs_changed_after_publish');
      this.putEligibleGroupsMemoryCache(
        profileId,
        cacheEntry,
        ttlSec,
        lease.invalidation
      );
      this.logEligibilityRead({
        profileId,
        level: 'computed',
        computeMs: computedAtMillis - computeStartMillis,
        resultCount: results.length,
        cached: true,
        coordination: takeover ? 'takeover' : 'owner',
        catalogue: computeReport.catalogue?.source,
        catalogueRedisBytes: computeReport.catalogue?.redisBytes
      });
      return results;
    } finally {
      clearInterval(interval);
      signal?.removeEventListener('abort', onAbort);
      await renewal;
      await releaseEligibleGroupsLease(profileId, lease.token).catch(
        (error) => {
          logger.warn(
            'Eligible groups lease release failed',
            error instanceof Error ? error.name : 'Unknown'
          );
        }
      );
    }
  }

  /** Fails with `timeout` when the request was aborted or is out of budget. */
  private failIfEligibilityBudgetSpent(
    signal: AbortSignal | undefined,
    deadline: number
  ): void {
    if (signal?.aborted || performance.now() >= deadline)
      this.eligibilityUnavailable('timeout');
  }

  private eligibilityUnavailable(reason: string): never {
    logger.warn(
      `[ELIGIBILITY_COORDINATION] ${JSON.stringify({ outcome: reason })}`
    );
    throw membershipEligibilityUnavailable(reason);
  }

  private logEligibilityRead(param: {
    readonly profileId: string;
    readonly level: 'redis' | 'lock_wait' | 'computed';
    readonly computeMs?: number;
    readonly resultCount: number;
    readonly cached?: boolean;
    readonly coordination?: 'owner' | 'takeover';
    readonly catalogue?: CatalogueRead['source'];
    readonly catalogueRedisBytes?: number;
  }) {
    // Memory-cache hits are deliberately not logged: they are the dominant
    // path and would flood the logs without adding attribution value.
    logger.info(`[ELIGIBILITY_READ] ${JSON.stringify(param)}`);
  }

  private hasProfileGroupChangeAdvanced(
    beforeMillis: number | null,
    afterMillis: number | null
  ): boolean {
    if (afterMillis === null) {
      return false;
    }
    if (beforeMillis === null) {
      return true;
    }
    return afterMillis > beforeMillis;
  }

  /** `report` receives where the catalogue came from, for the read log. */
  private async computeGroupsUserIsEligibleFor(
    profileId: string,
    timer?: Timer | undefined,
    signal?: AbortSignal,
    report?: { catalogue?: CatalogueRead }
  ): Promise<string[]> {
    const catalogue = await this.getAllWaveRelatedGroupEntities(timer, signal);
    if (report) report.catalogue = catalogue;
    return await this.whichOfGivenGroupsIsUserEligibleFor(
      { profileId, preloadedGroupEntities: catalogue.groups },
      timer
    );
  }

  private getEligibleGroupsCacheTtlSec(): number {
    return Math.max(
      1,
      env.getIntOrNull('USER_GROUPS_ELIGIBILITY_CACHE_TTL_SEC') ??
        DEFAULT_ELIGIBLE_GROUPS_CACHE_TTL_SEC
    );
  }

  private getEligibleGroupsMemoryCacheKey(profileId: string): string {
    return `${ELIGIBLE_GROUPS_MEMORY_CACHE_PREFIX}-${profileId}`;
  }

  private getEligibleGroupsRedisCacheKey(profileId: string): string {
    return `${ELIGIBLE_GROUPS_REDIS_CACHE_PREFIX}:${profileId}`;
  }

  private putEligibleGroupsMemoryCache(
    profileId: string,
    cacheEntry: EligibleGroupsCacheEntry,
    ttlSec: number,
    invalidation: string
  ) {
    this.timeSync(undefined, 'getGroupsUserIsEligibleFor->memoryCachePut', () =>
      mcache.put(
        this.getEligibleGroupsMemoryCacheKey(profileId),
        { ...cacheEntry, invalidation },
        Time.seconds(ttlSec).toMillis()
      )
    );
  }

  private async getEligibleGroupsInvalidation(
    profileId: string
  ): Promise<string> {
    try {
      return await readEligibilityRedis('invalidation', () =>
        readEligibleGroupsInvalidation(profileId)
      );
    } catch {
      this.eligibilityUnavailable('invalidation_read_redis_error');
    }
  }

  private async getWaveGroupsCacheVersion(
    timer?: Timer | undefined
  ): Promise<number> {
    const redisClient = getRedisClient();
    if (!redisClient) {
      this.eligibilityUnavailable('redis_unavailable');
    }
    return await this.timeAsync(
      timer,
      'getGroupsUserIsEligibleFor->waveGroupsVersionRedisGet',
      async () => {
        let cachedVersion: string | null;
        try {
          cachedVersion = await readEligibilityRedis(
            'wave_groups_version',
            () => redisClient.get(WAVE_GROUPS_VERSION_CACHE_KEY)
          );
        } catch {
          this.eligibilityUnavailable('version_redis_error');
        }
        if (cachedVersion === null) return 0;
        const parsed = Number(cachedVersion);
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          this.eligibilityUnavailable('invalid_version');
        }
        return parsed;
      }
    );
  }

  private async getEligibleGroupsRedisCacheEntry(
    profileId: string,
    timer?: Timer | undefined
  ): Promise<EligibleGroupsCacheEntry | null> {
    const redisClient = getRedisClient();
    if (!redisClient) {
      this.eligibilityUnavailable('redis_unavailable');
    }
    return await this.timeAsync(
      timer,
      'getGroupsUserIsEligibleFor->redisCacheGet',
      async () => {
        let cachedValue: string | null;
        try {
          cachedValue = await readEligibilityRedis('result', () =>
            redisClient.get(this.getEligibleGroupsRedisCacheKey(profileId))
          );
        } catch {
          this.eligibilityUnavailable('result_redis_error');
        }
        return this.parseEligibleGroupsCacheEntry(cachedValue);
      }
    );
  }

  private parseEligibleGroupsCacheEntry(
    cachedValue: string | null
  ): EligibleGroupsCacheEntry | null {
    if (!cachedValue) {
      return null;
    }
    try {
      const parsed = JSON.parse(
        cachedValue
      ) as Partial<EligibleGroupsCacheEntry>;
      if (
        parsed &&
        parsed.levelFormula === ELIGIBILITY_LEVEL_FORMULA &&
        Array.isArray(parsed.eligibleGroupIds) &&
        parsed.eligibleGroupIds.every((it) => typeof it === 'string') &&
        typeof parsed.computedAtMillis === 'number' &&
        Number.isFinite(parsed.computedAtMillis) &&
        typeof parsed.waveGroupsVersion === 'number' &&
        Number.isFinite(parsed.waveGroupsVersion) &&
        (parsed.invalidation === undefined ||
          typeof parsed.invalidation === 'string')
      ) {
        return {
          levelFormula: parsed.levelFormula,
          eligibleGroupIds: parsed.eligibleGroupIds,
          computedAtMillis: parsed.computedAtMillis,
          waveGroupsVersion: parsed.waveGroupsVersion,
          invalidation: parsed.invalidation
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  private isEligibleGroupsResultMarkerValid(
    entry: EligibleGroupsCacheEntry | null,
    marker: string
  ): boolean {
    return (
      !!entry &&
      (entry.invalidation === marker ||
        (marker === '' && entry.invalidation === undefined))
    );
  }

  private isEligibleGroupsCacheEntryValid(
    cacheEntry: EligibleGroupsCacheEntry | null,
    latestProfileGroupChangeMillis: number | null,
    waveGroupsVersion: number
  ): cacheEntry is EligibleGroupsCacheEntry {
    if (!cacheEntry) {
      return false;
    }
    if (
      cacheEntry.levelFormula !== ELIGIBILITY_LEVEL_FORMULA ||
      cacheEntry.waveGroupsVersion !== waveGroupsVersion
    ) {
      return false;
    }
    return (
      latestProfileGroupChangeMillis === null ||
      cacheEntry.computedAtMillis > latestProfileGroupChangeMillis
    );
  }

  /**
   * Whether this change touches a group that a wave moving to the 6529
   * chain uses (as a wave, decision or curation group), while waves are
   * frozen. Replacing a group gives the new version the old one's id, so
   * every wave and decision that names it changes with it, and eligibility
   * reads only visible groups, so hiding or showing a group changes who may
   * use those waves. While waves move, neither may happen to a group a
   * moving wave uses. Groups only staying waves use (direct messages,
   * members-only waves, waves with a hidden or private group) stay open.
   * Read from the primary, or the transaction's connection when there is
   * one: run again after the write, it also refuses a change that makes a
   * staying wave that uses the group move.
   */
  private async touchesFrozenWaveGroup(
    { group_id, old_version_id }: GroupVisibilityChange,
    ctx: RequestContext
  ): Promise<boolean> {
    return isAnyGroupFrozen([group_id, old_version_id], ctx);
  }

  /**
   * A replacement is told to save a new group; hiding or showing is not.
   * From the switch-on both are WAVES_ON_CHAIN (movingWaveRefusal), with
   * the group's own words.
   */
  private frozenGroupChange(change: GroupVisibilityChange) {
    return change.old_version_id
      ? movingWaveRefusal(WAVES_FROZEN_GROUP_MESSAGE, {
          onChainMessage: WAVES_ON_CHAIN_GROUP_MESSAGE
        })
      : movingWaveRefusal(WAVES_FROZEN_GROUP_VISIBILITY_MESSAGE, {
          onChainMessage: WAVES_ON_CHAIN_GROUP_VISIBILITY_MESSAGE
        });
  }

  /**
   * The early freeze check. It only reads, and runs before the request's
   * receipt is written, so a refused request leaves no receipt. A retry of a
   * save that finished before the freeze, under the same Idempotency-Key, is
   * let through: the transaction finds its receipt and returns the stored
   * result, or 409 if the key was used for a different save, and changes no
   * group. Publishing a group nothing uses, or replacing one, stays open.
   */
  private async assertGroupChangeNotFrozen(
    change: GroupVisibilityChange,
    requestId: string | null,
    ctx: RequestContext
  ): Promise<void> {
    if (!(await this.touchesFrozenWaveGroup(change, ctx))) return;
    if (await this.hasFinishedVisibilityRequest(change, requestId, ctx)) return;
    throw this.frozenGroupChange(change);
  }

  private async hasFinishedVisibilityRequest(
    change: GroupVisibilityChange,
    requestId: string | null,
    ctx: RequestContext
  ): Promise<boolean> {
    if (!requestId) return false;
    const receipt = await this.userGroupsDb.findVisibilityRequest(
      requestId,
      ctx
    );
    if (receipt) return Boolean(receipt.completed);
    return (await this.findLegacyVisibilityRequest(change, ctx)) !== null;
  }

  async changeVisibility(
    change: GroupVisibilityChange,
    ctx: RequestContext,
    beforeReplace?: BeforeGroupReplacement
  ): Promise<ApiGroupFull> {
    const { group_id, old_version_id, visible, profile_id, idempotencyKey } =
      change;
    const savedGroupId = old_version_id ?? group_id;
    const requestId = idempotencyKey
      ? visibilityRequestHash([profile_id, idempotencyKey])
      : null;
    await this.assertGroupChangeNotFrozen(change, requestId, ctx);
    const { updatedGroup, replacedGroup, replayed } =
      await this.userGroupsDb.executeNativeQueriesInTransaction(
        async (connection) => {
          const tx = { ...ctx, connection };
          if (
            requestId &&
            (await this.userGroupsDb.reserveVisibilityRequest(
              requestId,
              visibilityRequestHash([
                group_id,
                old_version_id ?? null,
                visible
              ]),
              connection
            ))
          ) {
            return {
              updatedGroup: await this.getByIdOrThrow(savedGroupId, tx),
              replacedGroup: null,
              replayed: true
            };
          }

          const groupIdsToLock = Array.from(
            new Set([group_id, savedGroupId])
          ).sort((left, right) => {
            if (left < right) return -1;
            if (left > right) return 1;
            return 0;
          });
          await inSequence(
            groupIdsToLock.map(
              (id) => () =>
                this.userGroupsDb.lockForVisibilityChange(id, connection)
            )
          );

          const legacyReplay = await this.findLegacyVisibilityRequest(
            change,
            tx
          );
          // The request may have waited past the freeze for its locks: check
          // again before writing. Throwing rolls back the reserved receipt.
          if (!legacyReplay && (await this.touchesFrozenWaveGroup(change, tx)))
            throw this.frozenGroupChange(change);
          const saved = legacyReplay
            ? { updatedGroup: legacyReplay, replacedGroup: null }
            : await this.applyVisibilityChange(change, tx, beforeReplace);
          // After the write: a wave that stayed on 6529.io because of this
          // group must not move while waves are frozen.
          if (!legacyReplay && (await this.touchesFrozenWaveGroup(change, tx)))
            throw this.frozenGroupChange(change);
          if (requestId)
            await this.userGroupsDb.completeVisibilityRequest(
              requestId,
              connection
            );
          return { ...saved, replayed: legacyReplay !== null };
        }
      );
    if (!replayed) {
      await giveReadReplicaTimeToCatchUp();
      await this.invalidateEligibilityCachesAfterVisibilityChange(
        updatedGroup,
        replacedGroup
      );
    }
    return updatedGroup;
  }

  private async findLegacyVisibilityRequest(
    {
      group_id,
      old_version_id,
      visible,
      profile_id,
      idempotencyKey
    }: GroupVisibilityChange,
    ctx: RequestContext
  ): Promise<ApiGroupFull | null> {
    if (!idempotencyKey) return null;
    // Honor receipts written before visibility changes stopped checking names.
    const replay = await moderationReviewDb.savedRequest(
      profile_id,
      'GROUP_NAME',
      idempotencyKey,
      ctx
    );
    if (!replay) return null;
    if (
      replay.scope.save_subject_id !== group_id ||
      replay.scope.old_version_id !== (old_version_id ?? null) ||
      replay.scope.visible !== visible ||
      !replay.published_subject_id
    ) {
      throw new CustomApiCompliantException(
        409,
        'Idempotency key was used for a different group save'
      );
    }
    return this.getByIdOrThrow(replay.published_subject_id, ctx);
  }

  private async applyVisibilityChange(
    { group_id, old_version_id, visible, profile_id }: GroupVisibilityChange,
    ctx: RequestContext & { connection: ConnectionWrapper<any> },
    beforeReplace: BeforeGroupReplacement | undefined
  ): Promise<{
    updatedGroup: ApiGroupFull;
    replacedGroup: ApiGroupFull | null;
  }> {
    const group = await this.getByIdOrThrow(group_id, ctx);
    if (group.created_by?.id !== profile_id)
      throw new ForbiddenException(
        'Only the group creator can save this group'
      );

    let replacedGroup: ApiGroupFull | null = null;
    if (old_version_id) {
      if (old_version_id === group_id)
        throw new BadRequestException(
          'Old version id should not be the same as the current'
        );
      replacedGroup = await this.getByIdOrThrow(old_version_id, ctx);
      if (replacedGroup.created_by?.id !== profile_id)
        throw new ForbiddenException(
          'Only the group creator can replace this group'
        );
      await beforeReplace?.(
        { currentGroup: group, replacedGroupId: old_version_id },
        ctx
      );
      await this.userGroupsDb.deleteById(old_version_id, ctx.connection);
    }
    await this.userGroupsDb.changeVisibilityAndSetId(
      { currentId: group_id, newId: old_version_id, visibility: visible },
      ctx.connection
    );
    await this.metricsRecorder.recordActiveIdentity(
      { identityId: profile_id },
      ctx
    );
    return {
      updatedGroup: await this.getByIdOrThrow(old_version_id ?? group_id, ctx),
      replacedGroup
    };
  }

  /**
   * With old_version_id the updated group takes over the replaced group's id,
   * so waves referencing that id switch to the new membership. When both the
   * updated and the replaced group are plain inclusion-list groups, only
   * their listed members can gain or lose eligibility - bump exactly those
   * members instead of doing the global version bump which would invalidate
   * every profile's eligibility cache at once.
   */
  private async invalidateEligibilityCachesAfterVisibilityChange(
    updatedGroup: ApiGroupFull,
    replacedGroup: ApiGroupFull | null
  ): Promise<void> {
    const affectedGroups = [updatedGroup, replacedGroup].filter(
      (it): it is ApiGroupFull => it !== null
    );
    const allScopedToMembers = affectedGroups.every((it) =>
      this.isGroupEligibilityScopedToItsMembers(it)
    );
    if (!allScopedToMembers) {
      await clearWaveGroupsCache();
      return;
    }
    await evictWaveGroupsEntityCache();
    await this.invalidateGroupMembersEligibility(
      affectedGroups
        .map((it) => it.group.identity_group_id)
        .filter((it): it is string => it !== null)
    );
  }

  /**
   * True if the group's eligibility is fully determined by an explicit
   * inclusion list: changes around such a group cannot affect any profile
   * outside that list. Criteria groups, exclusion-only ("everyone except X")
   * groups and no-condition ("everyone") groups can affect anyone, so they
   * still require the global version bump.
   */
  private isGroupEligibilityScopedToItsMembers(group: ApiGroupFull): boolean {
    const description = group.group;
    return (
      description.identity_group_id !== null &&
      description.owns_nfts.length === 0 &&
      description.tdh.min === null &&
      description.tdh.max === null &&
      description.level.min === null &&
      description.level.max === null &&
      description.rep.min === null &&
      description.rep.max === null &&
      description.rep.user_identity === null &&
      description.rep.category === null &&
      description.cic.min === null &&
      description.cic.max === null &&
      description.cic.user_identity === null &&
      description.is_beneficiary_of_grant_id === null
    );
  }

  private async invalidateGroupMembersEligibility(
    identityGroupIds: string[]
  ): Promise<void> {
    const distinctIdentityGroupIds = collections.distinct(identityGroupIds);
    if (!distinctIdentityGroupIds.length) {
      return;
    }
    const memberProfileIdsByIdentityGroupId =
      await this.userGroupsDb.findUserGroupsIdentityGroupProfileIds(
        distinctIdentityGroupIds
      );
    const memberProfileIds = collections.distinct(
      Object.values(memberProfileIdsByIdentityGroupId).flat()
    );
    if (memberProfileIds.length) {
      await this.userGroupsDb.insertGroupChanges(memberProfileIds);
    }
  }

  /**
   * Call after a wave has been created or updated with the given group ids.
   * Groups REMOVED from a wave need no invalidation at all: eligibility
   * filters read the wave row fresh, and a group id lingering in someone's
   * cached eligible-groups list simply stops matching anything.
   */
  public async onWaveRelatedGroupsChanged(
    groupIds: (string | null | undefined)[],
    ctx: RequestContext
  ): Promise<void> {
    const distinctGroupIds = collections.distinct(
      groupIds.filter((it): it is string => !!it)
    );
    if (!distinctGroupIds.length) {
      await evictWaveGroupsEntityCache();
      return;
    }
    const groupEntities = await this.userGroupsDb.getByIds(
      distinctGroupIds,
      ctx
    );
    const allScopedToMembers =
      groupEntities.length === distinctGroupIds.length &&
      groupEntities.every(
        (it) =>
          it.profile_group_id !== null &&
          !hasGroupGotAnyNonIdentityConditions(it)
      );
    if (!allScopedToMembers) {
      // Unknown, criteria-based or exclusion-only group in play: profiles
      // outside any inclusion list may be affected, so keep the global bump.
      await clearWaveGroupsCache();
      return;
    }
    // Pure inclusion-list groups: non-members' eligibility is unchanged by a
    // wave (re)using them, while members need these group ids to show up in
    // their cached eligible-groups lists - a per-member bump achieves that
    // without invalidating every other profile's cache.
    await evictWaveGroupsEntityCache();
    await this.invalidateGroupMembersEligibility(
      groupEntities
        .map((it) => it.profile_group_id)
        .filter((it): it is string => it !== null)
    );
  }

  public async getByIdOrThrow(
    id: string,
    ctx: RequestContext
  ): Promise<ApiGroupFull> {
    ctx.timer?.start(`${this.constructor.name}->getByIdOrThrow`);
    const authenticatedUserId =
      ctx.authenticationContext?.getActingAsId() ?? null;
    const eligibleGroupIds = await this.getGroupsUserIsEligibleFor(
      authenticatedUserId,
      ctx.timer
    );
    const group = await this.userGroupsDb.getById(
      id,
      authenticatedUserId,
      eligibleGroupIds,
      ctx.connection
    );
    if (!group) {
      throw new NotFoundException(`Group with id ${id} not found`);
    }
    ctx.timer?.stop(`${this.constructor.name}->getByIdOrThrow`);
    return (await this.mapForApi([group], ctx)).at(0)!;
  }

  /**
   * Groups by id as `/groups/{id}` shows them, whatever their visibility to a
   * reader: the waves export reads the groups of members-only waves too, so
   * the 6529 chain imports every wave's rights (src/waves-export). Ids with
   * no group are left out.
   */
  public async findByIdsForExport(
    ids: readonly string[],
    ctx: RequestContext
  ): Promise<ApiGroupFull[]> {
    const entities: UserGroupEntity[] = [];
    for (const id of ids) {
      const entity = await this.userGroupsDb.getByIdWithoutVisibilityCheck(
        id,
        ctx.connection
      );
      if (entity) entities.push(entity);
    }
    // Export checkpoints must retain the original saved definition.
    return entities.length ? this.mapForApi(entities, ctx, 'export') : [];
  }

  /**
   * A group's membership SQL as getSqlAndParamsByGroupId builds it, without
   * the reader's access check, for the waves export (src/waves-export).
   */
  public async getSqlAndParamsForExport(
    group: ApiGroupFull,
    ctx: RequestContext
  ): Promise<{
    sql: string;
    params: Record<string, any>;
  } | null> {
    if (!group.visible) {
      return this.getEmptyMemberSetSql();
    }
    return await this.getSqlAndParams(group.group, group.id, ctx);
  }

  /**
   * Builds membership SQL after checking access to the requested group.
   * Online-recipient optimization is opt-in; a null group keeps the general query.
   */
  public async getSqlAndParamsByGroupId(
    groupId: string | null,
    ctx: RequestContext,
    options: GroupSqlOptions = {}
  ): Promise<{
    sql: string;
    params: Record<string, any>;
  } | null> {
    if (groupId === null) {
      return await this.getSqlAndParams(
        {
          cic: {
            min: null,
            max: null,
            user_identity: null,
            direction: null
          },
          rep: {
            min: null,
            max: null,
            user_identity: null,
            direction: null,
            category: null
          },
          level: {
            min: null,
            max: null
          },
          tdh: {
            min: null,
            max: null,
            inclusion_strategy: ApiGroupTdhInclusionStrategy.Tdh
          },
          owns_nfts: [],
          identity_group_id: null,
          excluded_identity_group_id: null,
          is_beneficiary_of_grant_id: null,
          is_beneficiary_of_grant_match_mode:
            ApiGroupBeneficiaryGrantMatchMode.AnyToken
        },
        null,
        ctx
      );
    } else {
      const group = await this.getByIdOrThrow(groupId, ctx);
      if (!group.visible) {
        return this.getEmptyMemberSetSql();
      }
      return await this.getSqlAndParams(
        group.group,
        groupId,
        ctx,
        undefined,
        options
      );
    }
  }

  public async getSqlAndParamsForPreview(
    description: ApiCreateGroupDescription,
    ctx: RequestContext,
    options: GroupSqlOptions = {}
  ): Promise<{
    sql: string;
    params: Record<string, any>;
  } | null> {
    const beneficiaryGrantMatchMode =
      enums.resolve(
        GroupBeneficiaryGrantMatchMode,
        description.is_beneficiary_of_grant_match_mode
      ) ?? DEFAULT_BENEFICIARY_GRANT_MATCH_MODE;
    await this.validateBeneficiaryGrantCriteria(
      description.is_beneficiary_of_grant_id ?? null,
      beneficiaryGrantMatchMode,
      ctx
    );
    const group: GClean = {
      tdh: structuredClone(description.tdh),
      rep: structuredClone(description.rep),
      cic: structuredClone(description.cic),
      level: structuredClone(description.level),
      owns_nfts: structuredClone(description.owns_nfts),
      identity_group_id: null,
      excluded_identity_group_id: null,
      is_beneficiary_of_grant_id:
        description.is_beneficiary_of_grant_id ?? null,
      is_beneficiary_of_grant_match_mode:
        description.is_beneficiary_of_grant_match_mode ??
        ApiGroupBeneficiaryGrantMatchMode.AnyToken
    };
    return await this.getSqlAndParams(
      group,
      null,
      ctx,
      {
        includedAddresses: description.identity_addresses ?? [],
        excludedAddresses: description.excluded_identity_addresses ?? []
      },
      options
    );
  }

  /**
   * Builds membership SQL for trusted broadcasts without a caller visibility check.
   * Missing groups return null so callers send to no recipients.
   */
  public async getSqlAndParamsByGroupIdForSystemBroadcast(
    groupId: string | null,
    ctx: RequestContext,
    options: GroupSqlOptions = {}
  ): Promise<{
    sql: string;
    params: Record<string, any>;
  } | null> {
    if (groupId === null) {
      return await this.getSqlAndParamsByGroupId(groupId, ctx, options);
    }
    const group = await this.userGroupsDb.getByIdWithoutVisibilityCheck(
      groupId,
      ctx.connection
    );
    if (!group) {
      return null;
    }
    if (!group.visible) {
      return this.getEmptyMemberSetSql();
    }
    const apiGroup = (await this.mapForApi([group], ctx)).at(0);
    if (!apiGroup) {
      return null;
    }
    return await this.getSqlAndParams(
      apiGroup.group,
      groupId,
      ctx,
      undefined,
      options
    );
  }

  public async findGroupIdsWithMembersOutsideContainingGroup(
    containingGroup: ApiGroupFull,
    containedGroups: readonly ApiGroupFull[],
    ctx: RequestContext
  ): Promise<string[]> {
    const distinctContainedGroups = collections.distinctBy(
      containedGroups.filter((group) => group.id !== containingGroup.id),
      (group) => group.id
    );
    if (!distinctContainedGroups.length) {
      return [];
    }

    const buildMembershipSql = async (
      group: ApiGroupFull
    ): Promise<GroupMembershipSql> => {
      // This is the sole source of membership SQL passed to the namespacer;
      // group-controlled criteria remain in the returned bind parameters.
      const membership = await this.getSqlAndParams(
        structuredClone(group.group),
        group.id,
        ctx
      );
      if (!membership) {
        throw new BadRequestException(
          `Unable to validate membership for group ${group.id}`
        );
      }
      return {
        key: group.id,
        sql: membership.sql,
        params: membership.params
      };
    };

    const [containingMembership, ...containedMemberships] = await Promise.all([
      buildMembershipSql(containingGroup),
      ...distinctContainedGroups.map(buildMembershipSql)
    ]);
    return await this.userGroupsDb.findMembershipKeysOutsideContainingGroup(
      containingMembership,
      containedMemberships,
      ctx
    );
  }

  /**
   * Builds the membership view and bind parameters for persisted or preview rules.
   * Only exact level-zero online lookups use the optimized query; previews and
   * every other criteria shape retain the general query.
   */
  private async getSqlAndParams(
    group: GClean,
    group_id: string | null,
    ctx: RequestContext,
    previewIdentityMembership?: PreviewIdentityMembership,
    options: GroupSqlOptions = {}
  ): Promise<{
    sql: string;
    params: Record<string, any>;
  } | null> {
    ctx.timer?.start(`${this.constructor.name}->getSqlAndParams`);
    if (
      options.forOnlineRecipients === true &&
      previewIdentityMembership === undefined &&
      isLevelZeroOnlyGroup(group)
    ) {
      ctx.timer?.stop(`${this.constructor.name}->getSqlAndParams`);
      // Every raw score, including negative values, maps to level >= 0.
      // Keep this opt-in broadcast query free of unnecessary CTEs and joins.
      return {
        sql: `with ${UserGroupsService.GENERATED_VIEW} as (
          select i.* from ${IDENTITIES_TABLE} i
        )`,
        params: {}
      };
    }
    const filterUsers = [
      group.cic.user_identity,
      group.rep.user_identity
    ].filter((user) => !!user) as string[];
    const userIds = await Promise.all(
      filterUsers.map((user) =>
        identityFetcher
          .getIdentityAndConsolidationsByIdentityKey({ identityKey: user }, ctx)
          .then((result) => result?.id ?? null)
      )
    );
    if (userIds.some((it) => it === null)) {
      return null;
    }
    const usersToUserIds = filterUsers.reduce(
      (acc, user, index) => {
        acc[user] = userIds[index]!;
        return acc;
      },
      {} as Record<string, string>
    );
    group.cic.user_identity = group.cic.user_identity
      ? usersToUserIds[group.cic.user_identity]
      : null;
    group.rep.user_identity = group.rep.user_identity
      ? usersToUserIds[group.rep.user_identity]
      : null;
    const params: Record<string, any> = {};
    const beneficiaryOwnersPart = this.getBeneficiaryOwnersPart(
      group.is_beneficiary_of_grant_id,
      enums.resolve(
        GroupBeneficiaryGrantMatchMode,
        group.is_beneficiary_of_grant_match_mode
      ) ?? DEFAULT_BENEFICIARY_GRANT_MATCH_MODE,
      params
    );
    const repPart = this.getRepPart(group, params, options.memberSearch);
    const cicPart = this.getCicPart(group, params, repPart);
    const nftsPart = this.getNftsPart(
      group,
      group_id,
      params,
      repPart,
      cicPart
    );
    const cmPart = this.getGeneralPart(
      repPart,
      cicPart,
      nftsPart,
      beneficiaryOwnersPart,
      group,
      params
    );
    const inclusionExclusionPart = this.getInclusionExclusionPart(
      group,
      group_id,
      params,
      previewIdentityMembership
    );
    const sql = `with ${repPart ?? ''} ${cicPart ?? ''} ${
      nftsPart ?? ''
    } ${cmPart} ${inclusionExclusionPart} `;
    ctx.timer?.stop(`${this.constructor.name}->getSqlAndParams`);
    return {
      sql,
      params
    };
  }

  private getInclusionExclusionPart(
    group: GClean,
    groupId: string | null,
    params: Record<string, any>,
    previewIdentityMembership?: PreviewIdentityMembership
  ): string {
    const anyOtherDescriptionButInclusion = !!(
      group.level.min !== null ||
      group.level.max !== null ||
      group.tdh.max !== null ||
      group.tdh.min !== null ||
      group.owns_nfts.length ||
      group.rep.max !== null ||
      group.rep.min !== null ||
      group.rep.user_identity ||
      group.rep.category ||
      group.cic.max !== null ||
      group.cic.min !== null ||
      group.cic.user_identity ||
      group.is_beneficiary_of_grant_id !== null
    );
    if (previewIdentityMembership === undefined) {
      return this.getPersistedInclusionExclusionPart(
        group,
        groupId,
        params,
        anyOtherDescriptionButInclusion
      );
    }
    const includedAddresses = previewIdentityMembership.includedAddresses;
    const excludedAddresses = previewIdentityMembership.excludedAddresses;
    const hasIncludedIdentities =
      group.identity_group_id !== null || includedAddresses.length > 0;
    const hasExcludedIdentities =
      group.excluded_identity_group_id !== null || excludedAddresses.length > 0;
    if (
      !anyOtherDescriptionButInclusion &&
      !hasIncludedIdentities &&
      !hasExcludedIdentities
    ) {
      return ` ${UserGroupsService.GENERATED_VIEW} as (select * from cm_view where false)`;
    }
    const excludedSources: string[] = [];
    if (group.excluded_identity_group_id !== null) {
      excludedSources.push(
        `select exc.profile_id from ${PROFILE_GROUPS_TABLE} exc where exc.profile_group_id = :excluded_profile_group_id`
      );
      params['excluded_profile_group_id'] = group.excluded_identity_group_id;
    }
    if (excludedAddresses.length > 0) {
      excludedSources.push(
        `select i.profile_id from ${ADDRESS_CONSOLIDATION_KEY} a join ${IDENTITIES_TABLE} i on i.consolidation_key = a.consolidation_key where a.address in (:preview_excluded_addresses)`
      );
      params['preview_excluded_addresses'] = excludedAddresses;
    }
    if (!anyOtherDescriptionButInclusion && !hasIncludedIdentities) {
      return ` ${
        UserGroupsService.GENERATED_VIEW
      } as (select i.* from ${IDENTITIES_TABLE} i where not exists (select 1 from (${excludedSources.join(
        ' union '
      )}) excluded_profile_ids where excluded_profile_ids.profile_id = i.profile_id))`;
    }
    const includedSources: string[] = [];
    if (anyOtherDescriptionButInclusion) {
      includedSources.push(`select i.profile_id from cm_view i`);
    }
    if (group.identity_group_id !== null) {
      includedSources.push(
        `select profile_id from ${PROFILE_GROUPS_TABLE} where profile_group_id = :profile_group_id`
      );
      params['profile_group_id'] = group.identity_group_id;
    }
    if (includedAddresses.length > 0) {
      includedSources.push(
        `select i.profile_id from ${ADDRESS_CONSOLIDATION_KEY} a join ${IDENTITIES_TABLE} i on i.consolidation_key = a.consolidation_key where a.address in (:preview_included_addresses)`
      );
      params['preview_included_addresses'] = includedAddresses;
    }
    const exclusionClause = excludedSources.length
      ? `where included_profile_ids.profile_id not in (${excludedSources.join(
          ' union '
        )})`
      : '';
    return ` included_profile_ids as (select distinct profile_id from (${includedSources.join(
      ' union all '
    )}) idxs), ${
      UserGroupsService.GENERATED_VIEW
    } as (select i.* from ${IDENTITIES_TABLE} i join included_profile_ids on i.profile_id = included_profile_ids.profile_id ${exclusionClause}) `;
  }

  private getPersistedInclusionExclusionPart(
    group: GClean,
    groupId: string | null,
    params: Record<string, any>,
    anyOtherDescriptionButInclusion: boolean
  ): string {
    if (
      !anyOtherDescriptionButInclusion &&
      group.identity_group_id === null &&
      group.excluded_identity_group_id === null
    ) {
      const emptyGroupFilter = groupId === null ? '' : ' where false';
      return ` ${UserGroupsService.GENERATED_VIEW} as (select * from cm_view${emptyGroupFilter})`;
    }
    let sql = ` included_profile_ids as (select distinct profile_id from (${
      anyOtherDescriptionButInclusion
        ? `select i.profile_id from cm_view i`
        : group.identity_group_id === null
          ? `select i.profile_id from ${IDENTITIES_TABLE} i`
          : ``
    }`;
    if (group.identity_group_id !== null) {
      sql += ` ${
        anyOtherDescriptionButInclusion ? ` union all ` : ` `
      } select profile_id from ${PROFILE_GROUPS_TABLE} where profile_group_id = :profile_group_id `;
      params['profile_group_id'] = group.identity_group_id;
    }
    sql += `) idxs), ${
      UserGroupsService.GENERATED_VIEW
    } as (select i.* from ${IDENTITIES_TABLE} i join included_profile_ids on i.profile_id = included_profile_ids.profile_id ${
      group.excluded_identity_group_id
        ? `where included_profile_ids.profile_id not in (select exc.profile_id from ${PROFILE_GROUPS_TABLE} exc where exc.profile_group_id = :excluded_profile_group_id)`
        : ``
    }) `;
    if (group.excluded_identity_group_id !== null) {
      params['excluded_profile_group_id'] = group.excluded_identity_group_id;
    }
    return sql;
  }

  private async validateBeneficiaryGrantCriteria(
    beneficiaryGrantId: string | null,
    beneficiaryGrantMatchMode: GroupBeneficiaryGrantMatchMode,
    ctx: RequestContext
  ): Promise<void> {
    if (
      !beneficiaryGrantId &&
      beneficiaryGrantMatchMode === GroupBeneficiaryGrantMatchMode.ALL_TOKENS
    ) {
      throw new BadRequestException(
        `Beneficiary grant match mode ALL_TOKENS requires an xTDH grant`
      );
    }
    if (!beneficiaryGrantId) {
      return;
    }
    const grantEntity = await xTdhRepository.getGrantById(
      beneficiaryGrantId,
      ctx
    );
    if (!grantEntity) {
      throw new NotFoundException(
        `Can't create group based on grant ${beneficiaryGrantId} as it doesn't exist`
      );
    }
    if (
      beneficiaryGrantMatchMode === GroupBeneficiaryGrantMatchMode.ALL_TOKENS &&
      grantEntity.token_mode !== XTdhGrantTokenMode.INCLUDE
    ) {
      throw new BadRequestException(
        `Beneficiary grant match mode ALL_TOKENS can only be used with grants that specify target tokens`
      );
    }
  }

  private getTypeOfNftPart({
    viewName,
    comGroupFieldName,
    tokenParamName,
    tokenOwnerships,
    contract,
    groupId,
    params
  }: {
    viewName: string;
    comGroupFieldName: string;
    tokenParamName: string;
    tokenOwnerships: ApiGroupOwnsNft[];
    contract: string;
    groupId: string | null;
    params: Record<string, any>;
  }): string | null {
    let nftPart: string | null = null;
    if (tokenOwnerships.length) {
      nftPart = ``;
      nftPart += ` ${viewName}_s1 as (select i.profile_id as profile_id, token_id
                     from ${NFT_OWNERS_TABLE} o
                              join ${ADDRESS_CONSOLIDATION_KEY} ac on ac.address = lower(wallet)
                              join ${IDENTITIES_TABLE} i on i.consolidation_key = ac.consolidation_key
                     where contract = '${contract}'), `;
      const specificTokens = tokenOwnerships
        .flatMap((it) => it.tokens ?? [])
        .map(String);
      const ownsSpecificTokens = specificTokens.length > 0;
      if (ownsSpecificTokens) {
        const matchMode =
          enums.resolve(
            GroupNftOwnershipMatchMode,
            tokenOwnerships.find((it) => (it.tokens?.length ?? 0) > 0)
              ?.match_mode
          ) ?? DEFAULT_NFT_OWNERSHIP_MATCH_MODE;
        if (groupId !== null) {
          const criteriaTokensSql = `(SELECT token_id
                                       FROM community_groups,
                                            JSON_TABLE(community_groups.${comGroupFieldName}, '$[*]'
                                                       COLUMNS (token_id VARCHAR(255) PATH '$')) AS tokens
                                       WHERE community_groups.id =
                                             :user_group_id)`;
          if (matchMode === GroupNftOwnershipMatchMode.ANY_TOKEN) {
            nftPart += `
              ${viewName} as (SELECT distinct ${viewName}_s1.profile_id
                                FROM ${viewName}_s1
                                         JOIN ${criteriaTokensSql} AS criteria_tokens
                                              ON ${viewName}_s1.token_id = criteria_tokens.token_id)
         `;
          } else {
            nftPart += `
              ${viewName} as (SELECT profile_id
                                FROM ${viewName}_s1
                                         JOIN ${criteriaTokensSql} AS criteria_tokens
                                              ON ${viewName}_s1.token_id = criteria_tokens.token_id
                                GROUP BY profile_id
                                HAVING COUNT(DISTINCT ${viewName}_s1.token_id) = (SELECT COUNT(DISTINCT token_id)
                                                                               FROM community_groups,
                                                                                    JSON_TABLE(
                                                                                            community_groups.${comGroupFieldName},
                                                                                            '$[*]'
                                                                                            COLUMNS (token_id VARCHAR(255) PATH '$')) AS tokens
                                                                               WHERE community_groups.id = :user_group_id))
         `;
          }
        } else if (matchMode === GroupNftOwnershipMatchMode.ANY_TOKEN) {
          params[tokenParamName] = collections.distinct(specificTokens);
          nftPart += `
            ${viewName} as (SELECT distinct profile_id
                              FROM ${viewName}_s1
                             WHERE token_id in (:${tokenParamName}))
       `;
        } else {
          params[tokenParamName] = collections.distinct(specificTokens);
          params[`${tokenParamName}_count`] = params[tokenParamName].length;
          nftPart += `
            ${viewName} as (SELECT profile_id
                              FROM ${viewName}_s1
                             WHERE token_id in (:${tokenParamName})
                              GROUP BY profile_id
                              HAVING COUNT(DISTINCT token_id) = :${tokenParamName}_count)
       `;
        }
      } else {
        nftPart += ` 
            ${viewName} as (SELECT distinct profile_id FROM ${viewName}_s1)
       `;
      }
    }
    return nftPart;
  }

  private getNftsPart(
    group: GClean,
    group_id: string | null,
    params: Record<string, any>,
    repPart: string | null,
    cicPart: string | null
  ): string | null {
    const memesPart = this.getTypeOfNftPart({
      viewName: 'meme_owners_of_group',
      comGroupFieldName: 'owns_meme_tokens',
      tokenParamName: 'meme_token_ids',
      tokenOwnerships: group.owns_nfts.filter(
        (it) => it.name === ApiGroupOwnsNftNameEnum.Memes
      ),
      contract: MEMES_CONTRACT,
      groupId: group_id,
      params
    });
    const labsPart = this.getTypeOfNftPart({
      viewName: 'labs_owners_of_group',
      comGroupFieldName: 'owns_lab_tokens',
      tokenParamName: 'lab_token_ids',
      tokenOwnerships: group.owns_nfts.filter(
        (it) => it.name === ApiGroupOwnsNftNameEnum.Memelab
      ),
      contract: MEMELAB_CONTRACT,
      groupId: group_id,
      params
    });
    const gradientsPart = this.getTypeOfNftPart({
      viewName: 'gradients_owners_of_group',
      comGroupFieldName: 'owns_gradient_tokens',
      tokenParamName: 'gradient_token_ids',
      tokenOwnerships: group.owns_nfts.filter(
        (it) => it.name === ApiGroupOwnsNftNameEnum.Gradients
      ),
      contract: GRADIENT_CONTRACT,
      groupId: group_id,
      params
    });
    const nextgensPart = this.getTypeOfNftPart({
      viewName: 'nextgens_owners_of_group',
      comGroupFieldName: 'owns_nextgen_tokens',
      tokenParamName: 'nextgen_token_ids',
      tokenOwnerships: group.owns_nfts.filter(
        (it) => it.name === ApiGroupOwnsNftNameEnum.Nextgen
      ),
      contract: NEXTGEN_CORE_CONTRACT[Network.ETH_MAINNET],
      groupId: group_id,
      params
    });
    const nftsParts = [memesPart, labsPart, gradientsPart, nextgensPart].filter(
      (it) => it !== null
    );
    if (nftsParts.length === 0) {
      return null;
    }
    if (group_id !== null) {
      params['user_group_id'] = group_id;
    }
    const nftsPart = nftsParts.join(', ');

    return ` ${repPart || cicPart ? ',' : ''} ${nftsPart}`;
  }

  private getBeneficiaryOwnersPart(
    is_beneficiary_of_grant_id: string | null,
    matchMode: GroupBeneficiaryGrantMatchMode,
    params: Record<string, any>
  ): string | null {
    if (!is_beneficiary_of_grant_id) {
      return null;
    }
    const includeGrantBeneficiaries =
      matchMode === GroupBeneficiaryGrantMatchMode.ALL_TOKENS
        ? `
      select
          i.profile_id as beneficiary_id
      from ${XTDH_GRANTS_TABLE} xg
               join ${XTDH_GRANT_TOKENS_TABLE} xtk on xg.token_mode = '${XTdhGrantTokenMode.INCLUDE}' and xtk.tokenset_id = xg.tokenset_id and xtk.target_partition = xg.target_partition
               join ${EXTERNAL_INDEXED_OWNERSHIP_721_TABLE} eto on eto.\`partition\` = xg.target_partition and eto.token_id = xtk.token_id
               join ${ADDRESS_CONSOLIDATION_KEY} ack on ack.address = eto.owner
               join ${IDENTITIES_TABLE} i on i.consolidation_key = ack.consolidation_key
      where xg.status = '${XTdhGrantStatus.GRANTED}' and xg.token_mode = '${XTdhGrantTokenMode.INCLUDE}'
        and xg.id = :is_beneficiary_of_grant_id
      group by i.profile_id, xg.tokenset_id, xg.target_partition
      having count(distinct eto.token_id) = (
        select count(distinct all_tokens.token_id)
        from ${XTDH_GRANT_TOKENS_TABLE} all_tokens
        where all_tokens.tokenset_id = xg.tokenset_id
          and all_tokens.target_partition = xg.target_partition
      )
      `
        : `
      select
          distinct i.profile_id as beneficiary_id
      from ${XTDH_GRANTS_TABLE} xg
               join ${XTDH_GRANT_TOKENS_TABLE} xtk on xg.token_mode = '${XTdhGrantTokenMode.INCLUDE}' and xtk.tokenset_id = xg.tokenset_id and xtk.target_partition = xg.target_partition
               join ${EXTERNAL_INDEXED_OWNERSHIP_721_TABLE} eto on eto.\`partition\` = xg.target_partition and eto.token_id = xtk.token_id
               join ${ADDRESS_CONSOLIDATION_KEY} ack on ack.address = eto.owner
               join ${IDENTITIES_TABLE} i on i.consolidation_key = ack.consolidation_key
      where xg.status = '${XTdhGrantStatus.GRANTED}' and xg.token_mode = '${XTdhGrantTokenMode.INCLUDE}'
        and xg.id = :is_beneficiary_of_grant_id
      `;
    const beneficiariesPart = `
      beneficiaries as (select
          distinct i.profile_id as beneficiary_id
      from ${ADDRESS_CONSOLIDATION_KEY} a
               join ${IDENTITIES_TABLE} i on a.consolidation_key = i.consolidation_key
               join ${EXTERNAL_INDEXED_OWNERSHIP_721_TABLE} eto on eto.owner = a.address
               join ${XTDH_GRANTS_TABLE} xg on xg.target_partition = eto.\`partition\`
      where xg.status = '${XTdhGrantStatus.GRANTED}' and xg.token_mode = '${XTdhGrantTokenMode.ALL}'
        and xg.id = :is_beneficiary_of_grant_id
        ${
          matchMode === GroupBeneficiaryGrantMatchMode.ANY_TOKEN
            ? ''
            : 'and 1 = 0'
        }
      union all
      ${includeGrantBeneficiaries})
    `;
    params['is_beneficiary_of_grant_id'] = is_beneficiary_of_grant_id;
    return beneficiariesPart;
  }

  private getGeneralPart(
    repPart: string | null,
    cicPart: string | null,
    nftsPart: string | null,
    beneficiariesPart: string | null,
    group: GClean,
    params: Record<string, any>
  ) {
    let cmPart = ` ${repPart || cicPart || nftsPart ? ', ' : ' '}`;
    if (beneficiariesPart) {
      cmPart += `${beneficiariesPart}, `;
    }
    cmPart += ` cm_view as (select i.* from ${IDENTITIES_TABLE} i `;
    if (repPart !== null) {
      cmPart += `join rep_exchanges on i.profile_id = rep_exchanges.profile_id `;
    }
    if (cicPart !== null) {
      cmPart += `join cic_exchanges on i.profile_id = cic_exchanges.profile_id `;
    }
    if (beneficiariesPart) {
      cmPart += ` join beneficiaries b on b.beneficiary_id = i.profile_id `;
    }
    const {
      joinMemeOwnerships,
      joinLabOwnerships,
      joinNextgenOwnerships,
      joinGradientOwnerships
    } = group.owns_nfts.reduce(
      (acc, it) => {
        if (it.name === ApiGroupOwnsNftNameEnum.Memes) {
          acc.joinMemeOwnerships = true;
        } else if (it.name === ApiGroupOwnsNftNameEnum.Memelab) {
          acc.joinLabOwnerships = true;
        } else if (it.name === ApiGroupOwnsNftNameEnum.Gradients) {
          acc.joinGradientOwnerships = true;
        } else if (it.name === ApiGroupOwnsNftNameEnum.Nextgen) {
          acc.joinNextgenOwnerships = true;
        }
        return acc;
      },
      {
        joinMemeOwnerships: false,
        joinLabOwnerships: false,
        joinGradientOwnerships: false,
        joinNextgenOwnerships: false
      }
    );
    if (joinMemeOwnerships) {
      cmPart += ` join meme_owners_of_group on i.profile_id = meme_owners_of_group.profile_id `;
    }
    if (joinLabOwnerships) {
      cmPart += ` join labs_owners_of_group on i.profile_id = labs_owners_of_group.profile_id `;
    }
    if (joinGradientOwnerships) {
      cmPart += ` join gradients_owners_of_group on i.profile_id = gradients_owners_of_group.profile_id `;
    }
    if (joinNextgenOwnerships) {
      cmPart += ` join nextgens_owners_of_group on i.profile_id = nextgens_owners_of_group.profile_id `;
    }
    cmPart += ` where true `;
    const tdhInclusionStrategy = enums.resolveOrThrow(
      GroupTdhInclusionStrategy,
      group.tdh.inclusion_strategy
    );
    const identitySideTdhPart = this.getIdentitySideTdhPart(
      'i',
      tdhInclusionStrategy
    );
    if (group.tdh.min !== null) {
      cmPart += `and ${identitySideTdhPart} >= :tdh_min `;
      params.tdh_min = group.tdh.min;
    }
    if (group.tdh.max !== null) {
      cmPart += `and ${identitySideTdhPart} <= :tdh_max `;
      params.tdh_max = group.tdh.max;
    }
    cmPart += this.getLevelBoundsPart(group, params);
    cmPart += '), ';
    return cmPart;
  }

  /** Converts level bounds to raw-score predicates without changing the rule. */
  private getLevelBoundsPart(
    group: GClean,
    params: Record<string, any>
  ): string {
    const { min, max } = group.level;
    // Every raw score maps to a level from 0 to LAST_SAFE_LEVEL (602), the
    // highest level a JS number reaches. A negative upper bound or a lower
    // bound above 602 admits nobody, while a nonpositive lower bound or an
    // upper bound of 602 or more admits every level. Leaving those last two
    // out of the SQL keeps it equal to the in-memory check for every score,
    // even one past 2^53 - 1.
    if ((max !== null && max < 0) || (min !== null && min > LAST_SAFE_LEVEL)) {
      return 'and false ';
    }
    // Borders increase up to level 602, so reversed ranges stay empty:
    // min > max implies border(min) >= border(max + 1).
    let sql = '';
    if (min !== null && min > 0) {
      sql += 'and i.level_raw >= :level_min ';
      params.level_min = getLevelComponentsBorderByLevel(min);
    }
    if (max !== null && max < LAST_SAFE_LEVEL) {
      // Level max ends just below the next level's border.
      sql += 'and i.level_raw < :level_max ';
      params.level_max = getLevelComponentsBorderByLevel(max + 1);
    }
    return sql;
  }

  private getCicPart(
    group: GClean,
    params: Record<string, any>,
    repPart: string | null
  ) {
    const cicGroup = group.cic;
    let cicPart = null;
    if (
      cicGroup.user_identity !== null ||
      cicGroup.min !== null ||
      cicGroup.max !== null
    ) {
      const direction = cicGroup.direction ?? ApiGroupFilterDirection.Received;
      if (cicGroup.user_identity) {
        params.cic_user = cicGroup.user_identity;
      }
      const profileColumn =
        direction === ApiGroupFilterDirection.Received
          ? 'matter_target_id'
          : 'rater_profile_id';
      const counterpartyColumn =
        direction === ApiGroupFilterDirection.Received
          ? 'rater_profile_id'
          : 'matter_target_id';
      let groupedCicQuery = `${repPart ? ', ' : ' '}grouped_cics as (select ${profileColumn} as profile_id, sum(rating) as rating from ${RATINGS_TABLE} where matter = 'CIC' and rating <> 0`;
      if (cicGroup.user_identity !== null) {
        groupedCicQuery += ` and ${counterpartyColumn} = :cic_user`;
      }
      groupedCicQuery += ` group by 1)`;
      cicPart = `${groupedCicQuery}, cic_exchanges as (select i.profile_id from ${IDENTITIES_TABLE} i left join grouped_cics c on c.profile_id = i.profile_id where true `;
      if (cicGroup.max !== null) {
        cicPart += `and coalesce(c.rating, 0) <= :cic_amount_max `;
        params.cic_amount_max = cicGroup.max;
      }
      if (cicGroup.min !== null) {
        cicPart += `and coalesce(c.rating, 0) >= :cic_amount_min `;
        params.cic_amount_min = cicGroup.min;
      }
      if (
        cicGroup.user_identity !== null &&
        cicGroup.min === null &&
        cicGroup.max === null
      ) {
        cicPart += `and coalesce(c.rating, 0) <> 0 `;
      }
      cicPart += `) `;
    }
    return cicPart;
  }

  private getRepMemberSearchPart(
    direction: ApiGroupFilterDirection,
    memberSearchInput: string | null | undefined,
    params: Record<string, unknown>
  ): string {
    const memberSearch = memberSearchInput?.trim().toLowerCase();
    if (!memberSearch) {
      return '';
    }
    params.rep_member_search = memberSearch;
    const profileColumn =
      direction === ApiGroupFilterDirection.Received
        ? 'matter_target_id'
        : 'rater_profile_id';
    // Restrict aggregation/materialization without multiplying ratings when a
    // profile has multiple identities. Keep the existing comparison collation
    // and complete live sum; this does not guarantee a smaller ratings scan.
    return ` and ${profileColumn} in (
      select candidates.profile_id from (
        select distinct member.profile_id from ${IDENTITIES_TABLE} member
        where member.profile_id is not null and (
          instr(lower(ifnull(member.handle, member.primary_address)), :rep_member_search) > 0
          or instr(lower(member.primary_address), :rep_member_search) > 0
        )
      ) candidates
    )`;
  }

  private getRepPart(
    group: GClean,
    params: Record<string, any>,
    memberSearch?: string | null
  ) {
    let repPart = null;
    const repGroup = group.rep;
    if (
      repGroup.category !== null ||
      repGroup.user_identity !== null ||
      repGroup.max !== null ||
      repGroup.min !== null
    ) {
      const direction = repGroup.direction ?? ApiGroupFilterDirection.Received;
      const memberSearchPart = this.getRepMemberSearchPart(
        direction,
        memberSearch,
        params
      );
      if (repGroup.user_identity) {
        params.rep_user = repGroup.user_identity;
      }
      const profileColumn =
        direction === ApiGroupFilterDirection.Received
          ? 'matter_target_id'
          : 'rater_profile_id';
      const counterpartyColumn =
        direction === ApiGroupFilterDirection.Received
          ? 'rater_profile_id'
          : 'matter_target_id';
      let groupedRepQuery = `grouped_reps as (select ${profileColumn} as profile_id, sum(rating) as rating from ${RATINGS_TABLE} where matter = 'REP' and rating <> 0`;
      if (repGroup.user_identity !== null) {
        groupedRepQuery += ` and ${counterpartyColumn} = :rep_user`;
      }
      if (repGroup.category !== null) {
        groupedRepQuery += ` and matter_category = :rep_category`;
        params.rep_category = repGroup.category;
      } else {
        groupedRepQuery += withoutHelpBotCreditsSql();
      }
      groupedRepQuery += `${memberSearchPart} group by 1)`;
      repPart = `${groupedRepQuery}, rep_exchanges as (select i.profile_id from ${IDENTITIES_TABLE} i left join grouped_reps r on r.profile_id = i.profile_id where true `;
      if (repGroup.max !== null) {
        repPart += `and coalesce(r.rating, 0) <= :rep_amount_max `;
        params.rep_amount_max = repGroup.max;
      }
      if (repGroup.min !== null) {
        repPart += `and coalesce(r.rating, 0) >= :rep_amount_min `;
        params.rep_amount_min = repGroup.min;
      }
      if (
        (repGroup.user_identity !== null || repGroup.category !== null) &&
        repGroup.min === null &&
        repGroup.max === null
      ) {
        repPart += `and coalesce(r.rating, 0) <> 0 `;
      }
      repPart += `) `;
    }
    return repPart;
  }

  async searchByNameOrAuthor(
    name: string | null,
    authorId: string | null,
    createdAtLessThan: number | null,
    includeProfileGroups: boolean,
    ctx: RequestContext
  ): Promise<ApiGroupFull[]> {
    ctx.timer?.start('userGroupsService->searchByNameOrAuthor');
    const authenticatedUserId =
      ctx.authenticationContext?.getActingAsId() ?? null;
    const eligibleGroupIds = await this.getGroupsUserIsEligibleFor(
      authenticatedUserId,
      ctx?.timer
    );

    const group = await this.userGroupsDb.searchByNameOrAuthor(
      name,
      authorId,
      createdAtLessThan,
      includeProfileGroups,
      authenticatedUserId,
      eligibleGroupIds,
      ctx
    );
    const result = await this.mapForApi(group, ctx);
    ctx.timer?.stop('userGroupsService->searchByNameOrAuthor');
    return result;
  }

  async getByIds(
    ids: string[],
    ctx: RequestContext
  ): Promise<UserGroupEntity[]> {
    return await this.userGroupsDb.getByIds(ids, ctx);
  }

  async getApiGroupsByIds(
    ids: string[],
    ctx: RequestContext
  ): Promise<ApiGroupFull[]> {
    if (!ids.length) {
      return [];
    }
    return await this.mapForApi(await this.getByIds(ids, ctx), ctx);
  }

  async getApiGroupsVisibleToRequesterByIds(
    ids: string[],
    ctx: RequestContext
  ): Promise<ApiGroupFull[]> {
    if (!ids.length) {
      return [];
    }
    const groups = await this.getByIds(ids, ctx);
    if (groups.every((group) => !group.is_private)) {
      return await this.mapForApi(groups, ctx);
    }
    const authenticatedUserId =
      ctx.authenticationContext?.getActingAsId() ?? null;
    const eligibleGroupIds = authenticatedUserId
      ? await this.getGroupsUserIsEligibleFor(authenticatedUserId, ctx.timer)
      : [];
    return await this.mapForApi(
      groups.filter(
        (group) =>
          !group.is_private ||
          // UserGroupEntity stores the creator as an id, unlike ApiGroupFull.
          group.created_by === authenticatedUserId ||
          eligibleGroupIds.includes(group.id)
      ),
      ctx
    );
  }

  async findUserGroupsIdentityGroupIdentities(
    identityGroupId: string
  ): Promise<string[]> {
    return await this.userGroupsDb.findUserGroupsIdentityGroupPrimaryAddresses(
      identityGroupId
    );
  }

  async findUserGroupsIdentityGroupProfileIds(
    identityGroupIds: string[]
  ): Promise<Record<string, string[]>> {
    return await this.userGroupsDb.findUserGroupsIdentityGroupProfileIds(
      identityGroupIds
    );
  }

  private async mapForApi(
    groups: UserGroupEntity[],
    ctx: RequestContext,
    purpose: 'response' | 'export' = 'response'
  ): Promise<ApiGroupFull[]> {
    ctx.timer?.start('userGroupsService->mapForApi');
    const [displayNames, chainIds] = await Promise.all([
      moderationPresentationService.groupNames(groups, ctx),
      toChainIdsForOutput(
        'group',
        groups.map((it) => it.id),
        ctx
      )
    ]);
    const relatedProfiles = await identityFetcher.getOverviewsByIds(
      collections.distinct(
        groups
          .map(
            (it) =>
              [it.created_by, it.rep_user, it.cic_user].filter(
                (it) => !!it
              ) as string[]
          )
          .flat()
      ),
      ctx
    );
    const groupsIdentityGroupsIdsAndIdentityCounts: Record<
      string,
      {
        identity_group_id: string | null;
        identity_count: number;
        excluded_identity_group_id: string | null;
        excluded_identity_count: number;
      }
    > =
      await this.userGroupsDb.findIdentityGroupsIdsAndIdentityCountsByGroupIds(
        groups.map((it) => it.id),
        ctx
      );
    const grantsModels = await xTdhGrantsFinder.getGrantsByIds(
      groups
        .map((it) => it.is_beneficiary_of_grant_id)
        .filter((it) => !!it) as string[],
      ctx
    );
    const grantsApiModels =
      await xTdhGrantApiConverter.fromXTdhGrantModelsToApiXTdhGrants(
        grantsModels,
        ctx
      );
    const result = groups.map<ApiGroupFull>((it) => ({
      id: it.id,
      chain_id: chainIds.get(it.id) ?? null,
      name: displayNames[it.id],
      visible: it.visible,
      is_private: !!it.is_private,
      stays_on_site: groupStays(
        {
          visible: !!it.visible,
          is_private: !!it.is_private,
          is_direct_message: !!it.is_direct_message,
          created_at: new Date(it.created_at).getTime()
        },
        wavesFreezeAtMs()
      ),
      created_at: new Date(it.created_at).getTime(),
      group: {
        cic: {
          min: it.cic_min,
          max: it.cic_max,
          direction: it.cic_direction
            ? enums.resolve(ApiGroupFilterDirection, it.cic_direction)!
            : null,
          user_identity: it.cic_user
            ? (relatedProfiles[it.cic_user]?.handle ?? it.cic_user)
            : null
        },
        rep: {
          min: it.rep_min,
          max: it.rep_max,
          direction: it.rep_direction
            ? enums.resolve(ApiGroupFilterDirection, it.rep_direction)!
            : null,
          user_identity: it.rep_user
            ? (relatedProfiles[it.rep_user]?.handle ?? it.rep_user)
            : null,
          category: it.rep_category
        },
        level: {
          min: it.level_min,
          max: it.level_max
        },
        tdh: {
          min: it.tdh_min,
          max: it.tdh_max,
          inclusion_strategy: savedTdhStrategy(it, purpose)
        },
        owns_nfts: [
          it.owns_meme
            ? {
                name: ApiGroupOwnsNftNameEnum.Memes,
                tokens: it.owns_meme_tokens
                  ? JSON.parse(it.owns_meme_tokens)
                  : [],
                match_mode: enums.resolveOrThrow(
                  ApiGroupNftOwnershipMatchMode,
                  it.owns_meme_tokens_match_mode ??
                    DEFAULT_NFT_OWNERSHIP_MATCH_MODE
                )
              }
            : null,
          it.owns_gradient
            ? {
                name: ApiGroupOwnsNftNameEnum.Gradients,
                tokens: it.owns_gradient_tokens
                  ? JSON.parse(it.owns_gradient_tokens)
                  : [],
                match_mode: enums.resolveOrThrow(
                  ApiGroupNftOwnershipMatchMode,
                  it.owns_gradient_tokens_match_mode ??
                    DEFAULT_NFT_OWNERSHIP_MATCH_MODE
                )
              }
            : null,
          it.owns_nextgen
            ? {
                name: ApiGroupOwnsNftNameEnum.Nextgen,
                tokens: it.owns_nextgen_tokens
                  ? JSON.parse(it.owns_nextgen_tokens)
                  : [],
                match_mode: enums.resolveOrThrow(
                  ApiGroupNftOwnershipMatchMode,
                  it.owns_nextgen_tokens_match_mode ??
                    DEFAULT_NFT_OWNERSHIP_MATCH_MODE
                )
              }
            : null,
          it.owns_lab
            ? {
                name: ApiGroupOwnsNftNameEnum.Memelab,
                tokens: it.owns_lab_tokens
                  ? JSON.parse(it.owns_lab_tokens)
                  : [],
                match_mode: enums.resolveOrThrow(
                  ApiGroupNftOwnershipMatchMode,
                  it.owns_lab_tokens_match_mode ??
                    DEFAULT_NFT_OWNERSHIP_MATCH_MODE
                )
              }
            : null
        ].filter((it) => !!it) as ApiGroupOwnsNft[],
        identity_group_id:
          groupsIdentityGroupsIdsAndIdentityCounts[it.id]?.identity_group_id ??
          null,
        identity_group_identities_count:
          groupsIdentityGroupsIdsAndIdentityCounts[it.id]?.identity_count ?? 0,
        excluded_identity_group_id:
          groupsIdentityGroupsIdsAndIdentityCounts[it.id]
            ?.excluded_identity_group_id ?? null,
        excluded_identity_group_identities_count:
          groupsIdentityGroupsIdsAndIdentityCounts[it.id]
            ?.excluded_identity_count ?? 0,
        is_beneficiary_of_grant_id: it.is_beneficiary_of_grant_id,
        is_beneficiary_of_grant_match_mode: enums.resolveOrThrow(
          ApiGroupBeneficiaryGrantMatchMode,
          it.is_beneficiary_of_grant_match_mode ??
            DEFAULT_BENEFICIARY_GRANT_MATCH_MODE
        ),
        is_beneficiary_of_grant:
          grantsApiModels.find((g) => g.id === it.is_beneficiary_of_grant_id) ??
          null
      },
      created_by: relatedProfiles[it.created_by] ?? null
    }));
    ctx.timer?.stop('userGroupsService->mapForApi');
    return result;
  }

  async findFollowersOfUserInGroups(
    userId: string,
    groups: string[],
    ctx: RequestContext
  ): Promise<string[]> {
    return await this.userGroupsDb.findFollowersOfUserInGroups(
      userId,
      groups,
      ctx
    );
  }

  async findIdentitiesInGroups(
    groupIds: string[],
    ctx: RequestContext
  ): Promise<string[]> {
    return await this.userGroupsDb.findIdentitiesInGroups(groupIds, ctx);
  }

  async findIdentityGroupMemberships(
    filters: { groupIds: string[]; profileIds: string[] },
    ctx: RequestContext
  ): Promise<IdentityGroupMembership[]> {
    return await this.userGroupsDb.findIdentityGroupMemberships(filters, ctx);
  }

  async findIdentityGroupMembershipPage(
    filters: {
      groupIds: string[];
      after: IdentityGroupMembership | null;
    },
    ctx: RequestContext
  ): Promise<IdentityGroupMembershipPage> {
    return await this.userGroupsDb.findIdentityGroupMembershipPage(
      filters,
      ctx
    );
  }

  private getIdentitySideTdhPart(
    identityAlias: string,
    tdhInclusionStrategy: GroupTdhInclusionStrategy
  ): string {
    switch (tdhInclusionStrategy) {
      case GroupTdhInclusionStrategy.TDH:
        return `${identityAlias}.tdh`;
      case GroupTdhInclusionStrategy.XTDH:
        return `floor(${identityAlias}.xtdh)`;
      case GroupTdhInclusionStrategy.BOTH:
        return `floor(${identityAlias}.tdh + ${identityAlias}.xtdh)`;
      default:
        return assertUnreachable(tdhInclusionStrategy);
    }
  }

  private getEmptyMemberSetSql(): {
    sql: string;
    params: Record<string, never>;
  } {
    return {
      sql: `with ${UserGroupsService.GENERATED_VIEW} as (select * from ${IDENTITIES_TABLE} where false)`,
      params: {}
    };
  }
}

export const userGroupsService = new UserGroupsService(
  userGroupsDb,
  metricsRecorder
);
