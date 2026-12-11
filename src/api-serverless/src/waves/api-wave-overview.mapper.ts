import { dropMediaLayoutHints } from '@/api/drops/drop-media-layout-hints';
import { redactStoredText } from '@/provider-secret-redaction';
import {
  ActivityEventAction,
  ActivityEventTargetType
} from '@/entities/IActivityEvent';
import { DropMediaEntity, DropPartEntity } from '@/entities/IDrop';
import { WaveEntity, WaveType } from '@/entities/IWave';
import { WaveChatDropCooldownEntity } from '@/entities/IWaveChatDropCooldown';
import { WaveMetricEntity } from '@/entities/IWaveMetric';
import { WaveReaderMetricEntity } from '@/entities/IWaveReaderMetric';
import { DropMediaUploadStatus } from '@/entities/IDropMediaUpload';
import { collections } from '@/collections';
import { RequestContext } from '@/request.context';
import { dropsDb, DropsDb } from '@/drops/drops.db';
import { ApiDropMedia } from '@/api/generated/models/ApiDropMedia';
import { ApiDropMediaStatus } from '@/api/generated/models/ApiDropMediaStatus';
import { ApiWaveOverview } from '@/api/generated/models/ApiWaveOverview';
import { ApiWaveOverviewContributor } from '@/api/generated/models/ApiWaveOverviewContributor';
import { ApiWaveOverviewContextProfileContext } from '@/api/generated/models/ApiWaveOverviewContextProfileContext';
import { ApiWaveOverviewDescriptionDrop } from '@/api/generated/models/ApiWaveOverviewDescriptionDrop';
import { ApiProfileMin } from '@/api/generated/models/ApiProfileMin';
import { ApiProfileClassification } from '@/api/generated/models/ApiProfileClassification';
import {
  identitySubscriptionsDb,
  IdentitySubscriptionsDb
} from '@/api/identity-subscriptions/identity-subscriptions.db';
import {
  identityFetcher,
  IdentityFetcher
} from '@/api/identities/identity.fetcher';
import {
  userGroupsService,
  UserGroupsService
} from '@/api/community-members/user-groups.service';
import {
  directMessageWaveDisplayService,
  DirectMessageWaveDisplayService,
  resolveWavePictureOverride,
  WaveDisplayOverride
} from '@/api/waves/direct-message-wave-display.service';
import {
  getGroupsUserIsEligibleForReadContext,
  getWaveReadContextProfileId
} from '@/api/waves/wave-access.helpers';
import {
  FollowedSubwaveOverviewContext,
  wavesApiDb,
  WavesApiDb
} from '@/api/waves/waves.api.db';
import {
  mapWaveRepSummary,
  mapWaveScore
} from '@/api/waves/wave-score.api-mapper';
import { WaveUnreadSummary } from '@/api/waves/wave-unread-cache';
import {
  readWaveOverviewStaticCache,
  WaveOverviewStaticCacheEntry,
  withInFlightWaveOverviewStaticCacheRead,
  writeWaveOverviewStaticCache
} from '@/api/waves/wave-overview-static-cache';
import { resolveNextDropAllowed } from '@/waves/wave-chat-slow-mode.helpers';
import {
  canDeleteRepliesInWave,
  canReplyInWaveChat
} from '@/waves/wave-chat-replies.helpers';
import {
  wavesScopeService,
  WavesScopeService
} from '@/waves-scope/waves-scope.service';
import { ChainIdResolver } from '@/chain-ids/chain-id.resolver';
import { chainIdOutputs } from '@/chain-ids/chain-id-output';

export interface ApiWaveOverviewMapperOptions {
  readonly groupIdsUserIsEligibleFor?: string[];
}

export function createUnknownWaveCreatorProfile({
  profileId,
  waveId
}: {
  profileId?: string | null;
  waveId: string;
}): ApiProfileMin {
  return {
    id: profileId ?? `unknown-wave-creator-${waveId}`,
    chain_id: null,
    handle: 'Unknown profile',
    banner1_color: null,
    banner2_color: null,
    pfp: null,
    cic: 0,
    rep: 0,
    tdh: 0,
    xtdh: 0,
    xtdh_rate: 0,
    tdh_rate: 0,
    level: 0,
    classification: ApiProfileClassification.Pseudonym,
    sub_classification: null,
    archived: true,
    profile_wave_id: null,
    subscribed_actions: [],
    primary_address: '',
    active_main_stage_submission_ids: [],
    winner_main_stage_drop_ids: [],
    artist_of_prevote_cards: [],
    is_wave_creator: false
  };
}

export class ApiWaveOverviewMapper {
  constructor(
    private readonly wavesApiDb: WavesApiDb,
    private readonly dropsDb: DropsDb,
    private readonly identitySubscriptionsDb: IdentitySubscriptionsDb,
    private readonly userGroupsService: UserGroupsService,
    private readonly directMessageWaveDisplayService: DirectMessageWaveDisplayService,
    private readonly identityFetcher: IdentityFetcher,
    private readonly wavesScope: Pick<WavesScopeService, 'staysForDisplay'>,
    private readonly chainIds: Pick<ChainIdResolver, 'toChainIds'>
  ) {}

  public async mapWaves(
    waveEntities: WaveEntity[],
    ctx: RequestContext,
    options: ApiWaveOverviewMapperOptions = {}
  ): Promise<Record<string, ApiWaveOverview>> {
    const timerKey = `${this.constructor.name}->mapWaves`;
    ctx.timer?.start(timerKey);
    try {
      const entities = collections.distinctBy(waveEntities, (wave) => wave.id);
      if (!entities.length) {
        return {};
      }

      const contextProfileId = getWaveReadContextProfileId(
        ctx.authenticationContext
      );
      const groupIdsUserIsEligibleFor =
        options.groupIdsUserIsEligibleFor ??
        (await getGroupsUserIsEligibleForReadContext(
          this.userGroupsService,
          ctx
        ));
      const requestedWaveIds = entities.map((wave) => wave.id);
      const parentWavesByChildWaveId =
        await this.wavesApiDb.findVisibleParentWavesByChildWaveIds(
          requestedWaveIds,
          groupIdsUserIsEligibleFor,
          ctx
        );
      const relatedEntities = collections.distinctBy(
        [...entities, ...Object.values(parentWavesByChildWaveId)],
        (wave) => wave.id
      );
      const waveIds = relatedEntities.map((wave) => wave.id);
      const rootWaveIds = relatedEntities
        .filter((wave) => wave.parent_wave_id === null)
        .map((wave) => wave.id);
      const creatorIds = collections.distinct(
        relatedEntities
          .map((wave) => wave.created_by)
          .filter((profileId): profileId is string => !!profileId)
      );

      const [
        metricsByWaveId,
        staticContextsByWaveId,
        profilesById,
        displayByWaveId,
        subscribedActionsByWaveId,
        pinnedWaveIds,
        readerMetricsByWaveId,
        unreadSummariesByWaveId,
        chatDropCooldownsByWaveId,
        waveIdsWithVisibleSubwaves,
        followedSubwaveContextsByParentWaveId,
        waveIdsWithCompetitions,
        staysOnSiteByWaveId,
        chainIdsByWaveId
      ] = await Promise.all([
        this.wavesApiDb.findWavesMetricsByWaveIds(waveIds, ctx),
        this.findStaticOverviewContextsByWaveId(relatedEntities, ctx),
        // Per request: creator profiles carry the viewer's subscriptions.
        creatorIds.length
          ? this.identityFetcher.getOverviewsByIds(creatorIds, ctx)
          : Promise.resolve({} as Record<string, ApiProfileMin>),
        contextProfileId
          ? this.directMessageWaveDisplayService.resolveWaveDisplayByWaveIdForContext(
              {
                waveEntities: relatedEntities,
                contextProfileId
              },
              ctx.connection
            )
          : Promise.resolve({} as Record<string, WaveDisplayOverride>),
        contextProfileId
          ? this.identitySubscriptionsDb.findIdentitySubscriptionActionsOfTargets(
              {
                subscriber_id: contextProfileId,
                target_ids: waveIds,
                target_type: ActivityEventTargetType.WAVE
              },
              ctx.connection
            )
          : Promise.resolve({} as Record<string, ActivityEventAction[]>),
        contextProfileId
          ? this.wavesApiDb.whichOfWavesArePinnedByGivenProfile(
              {
                waveIds,
                profileId: contextProfileId
              },
              ctx
            )
          : Promise.resolve(new Set<string>()),
        contextProfileId
          ? this.wavesApiDb.findWaveReaderMetricsByWaveIds(
              {
                waveIds,
                readerId: contextProfileId
              },
              ctx
            )
          : Promise.resolve({} as Record<string, WaveReaderMetricEntity>),
        contextProfileId
          ? this.wavesApiDb.findIdentityUnreadDropsSummaryByWaveId(
              {
                identityId: contextProfileId,
                waveIds
              },
              ctx
            )
          : Promise.resolve({} as Record<string, WaveUnreadSummary>),
        contextProfileId
          ? this.wavesApiDb.findWaveChatDropCooldownsByWaveIds(
              {
                profileId: contextProfileId,
                waveIds
              },
              ctx
            )
          : Promise.resolve({} as Record<string, WaveChatDropCooldownEntity>),
        this.wavesApiDb.findWaveIdsWithVisibleSubwaves(
          waveIds,
          groupIdsUserIsEligibleFor,
          ctx
        ),
        contextProfileId
          ? this.wavesApiDb.findFollowedSubwaveOverviewContextsByParentWaveId(
              {
                identityId: contextProfileId,
                parentWaveIds: rootWaveIds,
                eligibleGroups: groupIdsUserIsEligibleFor
              },
              ctx
            )
          : Promise.resolve(
              {} as Record<string, FollowedSubwaveOverviewContext>
            ),
        this.wavesApiDb.findWaveIdsWithCompetitions(waveIds, ctx),
        // One lookup for every wave in the response, parents included: the
        // same source as ApiWave's and ApiWaveMin's stays_on_site.
        this.wavesScope.staysForDisplay(waveIds, ctx),
        this.chainIds.toChainIds('wave', waveIds, ctx)
      ]);
      const {
        descriptionDropPartOnesByDropId,
        descriptionDropPartOneMediaByDropId
      } = this.getStaticOverviewLookupMaps({
        waveEntities: relatedEntities,
        staticContextsByWaveId
      });

      const overviewsByWaveId = relatedEntities.reduce(
        (acc, wave) => {
          acc[wave.id] = this.mapWaveOverview({
            wave,
            metrics: metricsByWaveId[wave.id],
            descriptionDropPartOnesByDropId,
            descriptionDropPartOneMediaByDropId,
            display: displayByWaveId[wave.id],
            contextProfileId,
            groupIdsUserIsEligibleFor,
            subscribedActions: subscribedActionsByWaveId[wave.id] ?? [],
            pinnedWaveIds,
            readerMetric: readerMetricsByWaveId[wave.id],
            unreadDropsCount:
              unreadSummariesByWaveId[wave.id]?.unread_drops_count ?? 0,
            firstUnreadDropSerialNo:
              unreadSummariesByWaveId[wave.id]?.first_unread_drop_serial_no ??
              undefined,
            followedSubwaveContext:
              followedSubwaveContextsByParentWaveId[wave.id],
            nextDropTimestamp:
              chatDropCooldownsByWaveId[wave.id]?.next_drop_timestamp,
            hasSubwaves: waveIdsWithVisibleSubwaves.has(wave.id),
            hasCompetitions: waveIdsWithCompetitions.has(wave.id),
            staysOnSite: staysOnSiteByWaveId.get(wave.id) ?? false,
            chainId: chainIdsByWaveId.get(wave.id) ?? null,
            profilesById
          });
          return acc;
        },
        {} as Record<string, ApiWaveOverview>
      );

      return entities.reduce(
        (acc, wave) => {
          const overview = overviewsByWaveId[wave.id];
          const parentWave = parentWavesByChildWaveId[wave.id];
          if (parentWave) {
            overview.parent_wave = overviewsByWaveId[parentWave.id];
          }
          acc[wave.id] = overview;
          return acc;
        },
        {} as Record<string, ApiWaveOverview>
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  private async findStaticOverviewContextsByWaveId(
    waveEntities: WaveEntity[],
    ctx: RequestContext
  ): Promise<Record<string, WaveOverviewStaticCacheEntry>> {
    const entities = collections.distinctBy(waveEntities, (wave) => wave.id);
    if (!entities.length) {
      return {};
    }
    if (ctx.connection !== undefined) {
      return await this.loadStaticOverviewContextsByWaveId(entities, ctx);
    }

    const {
      cachedByWaveId,
      uncachedWaveIds,
      cacheKeysByWaveId,
      versionedKeysByWaveId
    } = await readWaveOverviewStaticCache(entities);
    const uncachedWaveIdSet = new Set(uncachedWaveIds);
    const uncachedEntities = entities.filter((wave) =>
      uncachedWaveIdSet.has(wave.id)
    );
    const loadedByWaveId = await withInFlightWaveOverviewStaticCacheRead({
      versionedKeysByWaveId,
      waveIds: uncachedWaveIds,
      getValue: async () => {
        const loaded = await this.loadStaticOverviewContextsByWaveId(
          uncachedEntities,
          ctx
        );
        await writeWaveOverviewStaticCache({
          entriesByWaveId: loaded,
          cacheKeysByWaveId
        });
        return loaded;
      }
    });
    return {
      ...cachedByWaveId,
      ...loadedByWaveId
    };
  }

  private async loadStaticOverviewContextsByWaveId(
    waveEntities: WaveEntity[],
    ctx: RequestContext
  ): Promise<Record<string, WaveOverviewStaticCacheEntry>> {
    if (!waveEntities.length) {
      return {};
    }
    const descriptionDropIds = collections.distinct(
      waveEntities.map((wave) => wave.description_drop_id)
    );
    const [
      descriptionDropPartOnesByDropId,
      descriptionDropPartOneMediaByDropId
    ] = await Promise.all([
      this.dropsDb.getDropPartOnes(descriptionDropIds, ctx),
      this.dropsDb.getDropPartOneMedia(descriptionDropIds, ctx)
    ]);

    return waveEntities.reduce(
      (acc, wave) => {
        acc[wave.id] = {
          descriptionDropPartOne:
            descriptionDropPartOnesByDropId[wave.description_drop_id] ?? null,
          descriptionDropPartOneMedia:
            descriptionDropPartOneMediaByDropId[wave.description_drop_id] ?? []
        };
        return acc;
      },
      {} as Record<string, WaveOverviewStaticCacheEntry>
    );
  }

  private getStaticOverviewLookupMaps({
    waveEntities,
    staticContextsByWaveId
  }: {
    waveEntities: WaveEntity[];
    staticContextsByWaveId: Record<string, WaveOverviewStaticCacheEntry>;
  }): {
    descriptionDropPartOnesByDropId: Record<string, DropPartEntity>;
    descriptionDropPartOneMediaByDropId: Record<string, DropMediaEntity[]>;
  } {
    return waveEntities.reduce(
      (acc, wave) => {
        const staticContext = staticContextsByWaveId[wave.id];
        if (!staticContext) {
          return acc;
        }
        if (staticContext.descriptionDropPartOne) {
          acc.descriptionDropPartOnesByDropId[wave.description_drop_id] =
            staticContext.descriptionDropPartOne;
        }
        if (staticContext.descriptionDropPartOneMedia.length) {
          acc.descriptionDropPartOneMediaByDropId[wave.description_drop_id] =
            staticContext.descriptionDropPartOneMedia;
        }
        return acc;
      },
      {
        descriptionDropPartOnesByDropId: {} as Record<string, DropPartEntity>,
        descriptionDropPartOneMediaByDropId: {} as Record<
          string,
          DropMediaEntity[]
        >
      }
    );
  }

  private mapWaveOverview({
    wave,
    metrics,
    descriptionDropPartOnesByDropId,
    descriptionDropPartOneMediaByDropId,
    display,
    contextProfileId,
    groupIdsUserIsEligibleFor,
    subscribedActions,
    pinnedWaveIds,
    readerMetric,
    unreadDropsCount,
    firstUnreadDropSerialNo,
    followedSubwaveContext,
    nextDropTimestamp,
    hasSubwaves,
    hasCompetitions,
    staysOnSite,
    chainId,
    profilesById
  }: {
    wave: WaveEntity;
    metrics?: WaveMetricEntity;
    descriptionDropPartOnesByDropId: Record<string, DropPartEntity>;
    descriptionDropPartOneMediaByDropId: Record<string, DropMediaEntity[]>;
    display?: WaveDisplayOverride;
    contextProfileId: string | null;
    groupIdsUserIsEligibleFor: string[];
    subscribedActions: ActivityEventAction[];
    pinnedWaveIds: Set<string>;
    readerMetric?: WaveReaderMetricEntity;
    unreadDropsCount: number;
    firstUnreadDropSerialNo?: number;
    followedSubwaveContext?: FollowedSubwaveOverviewContext;
    nextDropTimestamp?: number;
    hasSubwaves: boolean;
    hasCompetitions: boolean;
    /** Whether the wave stays on 6529.io (wavesScopeService.staysForDisplay). */
    staysOnSite: boolean;
    /** The wave's chain id, null while it is not on the chain. */
    chainId: string | null;
    profilesById: Record<string, ApiProfileMin>;
  }): ApiWaveOverview {
    const pfp = resolveWavePictureOverride(wave.picture, display);
    const overview: ApiWaveOverview = {
      id: wave.id,
      chain_id: chainId,
      name: display?.name ?? wave.name,
      creator: this.getProfileMinOrUnknown(wave, profilesById),
      last_drop_time: metrics?.latest_drop_timestamp ?? 0,
      created_at: wave.created_at,
      subscribers_count: metrics?.subscribers_count ?? 0,
      has_competition:
        wave.type === WaveType.RANK ||
        wave.type === WaveType.APPROVE ||
        hasCompetitions,
      is_dm_wave: wave.is_direct_message === true,
      links_disabled: wave.chat_links_disabled,
      replies_collapsed: wave.chat_replies_collapsed,
      description_drop: this.mapDescriptionDrop({
        part: descriptionDropPartOnesByDropId[wave.description_drop_id],
        media: descriptionDropPartOneMediaByDropId[wave.description_drop_id]
      }),
      total_drops_count: metrics?.drops_count ?? 0,
      is_private: wave.visibility_group_id !== null,
      stays_on_site: staysOnSite,
      wave_rep: mapWaveRepSummary(metrics),
      wave_score: mapWaveScore(metrics)
    };

    if (pfp) {
      overview.pfp = pfp;
    }
    if (hasSubwaves) {
      overview.has_subwaves = true;
    }
    if (wave.is_direct_message === true) {
      overview.contributors = this.mapDirectMessageContributors(display);
    }
    if (contextProfileId) {
      overview.context_profile_context = this.mapContextProfileContext({
        wave,
        groupIdsUserIsEligibleFor,
        subscribedActions,
        pinnedWaveIds,
        readerMetric,
        unreadDropsCount,
        firstUnreadDropSerialNo,
        followedSubwaveContext,
        contextProfileId,
        nextDropTimestamp
      });
    }

    return overview;
  }

  private mapDirectMessageContributors(
    display: WaveDisplayOverride | undefined
  ): ApiWaveOverviewContributor[] {
    return (
      display?.contributors?.map((contributor) => ({
        handle: contributor.handle,
        pfp: contributor.pfp
      })) ?? []
    );
  }

  private mapDescriptionDrop({
    part,
    media
  }: {
    part?: DropPartEntity;
    media?: DropMediaEntity[];
  }): ApiWaveOverviewDescriptionDrop {
    const result: ApiWaveOverviewDescriptionDrop = {};

    if (part?.content !== null && part?.content !== undefined) {
      result.contents = part.content;
    }

    if (media?.length) {
      result.media = this.mapDescriptionDropMedia(media);
    }

    return result;
  }

  private mapDescriptionDropMedia(media: DropMediaEntity[]): ApiDropMedia[] {
    return media.map((item) => ({
      url: item.url,
      mime_type: item.mime_type,
      media_upload_id: item.media_upload_id,
      media_status: mapDropMediaUploadStatus(item.media_status),
      media_error: redactStoredText(item.media_error),
      ...dropMediaLayoutHints(item)
    }));
  }

  private mapContextProfileContext({
    wave,
    groupIdsUserIsEligibleFor,
    subscribedActions,
    pinnedWaveIds,
    readerMetric,
    unreadDropsCount,
    firstUnreadDropSerialNo,
    followedSubwaveContext,
    contextProfileId,
    nextDropTimestamp
  }: {
    wave: WaveEntity;
    groupIdsUserIsEligibleFor: string[];
    subscribedActions: ActivityEventAction[];
    pinnedWaveIds: Set<string>;
    readerMetric?: WaveReaderMetricEntity;
    unreadDropsCount: number;
    firstUnreadDropSerialNo?: number;
    followedSubwaveContext?: FollowedSubwaveOverviewContext;
    contextProfileId: string;
    nextDropTimestamp?: number;
  }): ApiWaveOverviewContextProfileContext {
    const nextDropAllowed = resolveNextDropAllowed({
      wave,
      authenticatedProfileId: contextProfileId,
      groupIdsUserIsEligibleFor,
      nextDropTimestamp
    });
    const result: ApiWaveOverviewContextProfileContext = {
      subscribed: subscribedActions.includes(ActivityEventAction.DROP_CREATED),
      pinned: pinnedWaveIds.has(wave.id),
      can_chat:
        wave.chat_enabled &&
        (wave.chat_group_id === null ||
          groupIdsUserIsEligibleFor.includes(wave.chat_group_id)) &&
        nextDropAllowed === undefined,
      can_reply:
        canReplyInWaveChat({ wave, groupIdsUserIsEligibleFor }) &&
        nextDropAllowed === undefined,
      can_delete_replies: canDeleteRepliesInWave({
        wave,
        authenticatedProfileId: contextProfileId,
        groupIdsUserIsEligibleFor
      }),
      unread_drops: unreadDropsCount,
      subwave_unread_drops: followedSubwaveContext?.subwave_unread_drops ?? 0,
      followed_subwaves_count:
        followedSubwaveContext?.followed_subwaves_count ?? 0,
      hidden_followed_subwave_unread_drops:
        followedSubwaveContext?.hidden_followed_subwave_unread_drops ?? 0,
      muted: readerMetric?.muted ?? false
    };

    if (nextDropAllowed !== undefined) {
      result.next_drop_allowed = nextDropAllowed;
    }

    if (firstUnreadDropSerialNo !== undefined) {
      result.first_unread_drop_serial_no = firstUnreadDropSerialNo;
    }

    if (
      followedSubwaveContext?.latest_followed_subwave_activity_timestamp !==
        undefined &&
      followedSubwaveContext.latest_followed_subwave_activity_timestamp !== null
    ) {
      result.latest_followed_subwave_activity_timestamp =
        followedSubwaveContext.latest_followed_subwave_activity_timestamp;
    }

    if (
      followedSubwaveContext?.first_hidden_followed_subwave_unread_drop_serial_no !==
        undefined &&
      followedSubwaveContext.first_hidden_followed_subwave_unread_drop_serial_no !==
        null
    ) {
      result.first_hidden_followed_subwave_unread_drop_serial_no =
        followedSubwaveContext.first_hidden_followed_subwave_unread_drop_serial_no;
    }

    return result;
  }

  private getProfileMinOrUnknown(
    wave: WaveEntity,
    profilesById: Record<string, ApiProfileMin>
  ): ApiProfileMin {
    const profileId = wave.created_by;
    if (!profileId) {
      return createUnknownWaveCreatorProfile({ waveId: wave.id });
    }
    return (
      profilesById[profileId] ??
      createUnknownWaveCreatorProfile({ profileId, waveId: wave.id })
    );
  }
}

function mapDropMediaUploadStatus(
  status: string | null | undefined
): ApiDropMediaStatus {
  switch (status) {
    case ApiDropMediaStatus.Uploading:
      return ApiDropMediaStatus.Uploading;
    case ApiDropMediaStatus.Processing:
    case DropMediaUploadStatus.COMPLETING:
    case DropMediaUploadStatus.SANITIZING:
      return ApiDropMediaStatus.Processing;
    case ApiDropMediaStatus.Failed:
      return ApiDropMediaStatus.Failed;
    case ApiDropMediaStatus.Ready:
    default:
      return ApiDropMediaStatus.Ready;
  }
}

export const apiWaveOverviewMapper = new ApiWaveOverviewMapper(
  wavesApiDb,
  dropsDb,
  identitySubscriptionsDb,
  userGroupsService,
  directMessageWaveDisplayService,
  identityFetcher,
  wavesScopeService,
  chainIdOutputs
);
