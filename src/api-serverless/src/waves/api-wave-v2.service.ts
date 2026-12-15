import {
  DropSearchCursor,
  encodeDropSearchCursor,
  MAX_GLOBAL_SEARCH_PAGE
} from '@/drops/drop-search-cursor';
import { ApiDropSearchPage } from '@/api/generated/models/ApiDropSearchPage';
import { collections } from '@/collections';
import { assertUnreachable } from '@/assertions';
import { DropEntity, DropType } from '@/entities/IDrop';
import { WaveEntity } from '@/entities/IWave';
import { enums } from '@/enums';
import { BadRequestException, NotFoundException } from '@/exceptions';
import { RequestContext } from '@/request.context';
import { Time, Timer } from '@/time';
import { dropsDb, DropsDb } from '@/drops/drops.db';
import { ApiWaveSearchAuthor } from '@/api/generated/models/ApiWaveSearchAuthor';
import {
  identityChainIdOf,
  identityChainIds,
  IdentityChainIds
} from '@/identities/identity-chain-ids';
import { curationsDb, CurationsDb } from '@/api/curations/curations.db';
import {
  userGroupsService,
  UserGroupsService
} from '@/api/community-members/user-groups.service';
import { apiDropMapper, ApiDropMapper } from '@/api/drops/api-drop.mapper';
import { ApiDropSearchStrategy } from '@/api/generated/models/ApiDropSearchStrategy';
import { ApiDropTraceItem } from '@/api/generated/models/ApiDropTraceItem';
import { ApiDropType } from '@/api/generated/models/ApiDropType';
import { ApiDropV2PageWithoutCount } from '@/api/generated/models/ApiDropV2PageWithoutCount';
import { ApiSubwavesSort } from '@/api/generated/models/ApiSubwavesSort';
import { ApiWaveOverview } from '@/api/generated/models/ApiWaveOverview';
import { ApiWaveOverviewPage } from '@/api/generated/models/ApiWaveOverviewPage';
import { ApiWaveScoreSort } from '@/api/generated/models/ApiWaveScoreSort';
import { ApiWaveVisibilityTier } from '@/api/generated/models/ApiWaveVisibilityTier';
import { ApiWaveDropsFeedV2 } from '@/api/generated/models/ApiWaveDropsFeedV2';
import { ApiWavesOverviewType } from '@/api/generated/models/ApiWavesOverviewType';
import { ApiWavesPinFilter } from '@/api/generated/models/ApiWavesPinFilter';
import { ApiWavesV2ListType } from '@/api/generated/models/ApiWavesV2ListType';
import {
  identityFetcher,
  IdentityFetcher
} from '@/api/identities/identity.fetcher';
import {
  apiWaveOverviewMapper,
  ApiWaveOverviewMapper
} from '@/api/waves/api-wave-overview.mapper';
import {
  assertWaveAndParentVisibleOrThrow,
  getGroupsUserIsEligibleForReadContext,
  getWaveReadContextProfileId
} from '@/api/waves/wave-access.helpers';
import {
  SearchWavesParams,
  WaveSubwavesSort,
  wavesApiDb,
  WavesApiDb
} from '@/api/waves/waves.api.db';
import { withWaveOverviewResponseCache } from './wave-overview-response-cache';
import { isWaveMainFeedWithoutReplies } from '@/waves/wave-chat-replies.helpers';
import { competitionService } from '@/competitions/competition.service';
import { ApiDropV2 } from '@/api/generated/models/ApiDropV2';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';

export interface FindWaveDropsFeedV2Request {
  readonly drop_id: string | null;
  readonly serial_no_limit: number | null;
  readonly wave_id: string;
  readonly amount: number;
  readonly search_strategy: ApiDropSearchStrategy;
  readonly drop_type: ApiDropType | null;
  readonly curation_id: string | null;
  readonly respect_drop_reply_collapse?: boolean;
}

export interface FindDropRepliesFeedV2Request {
  readonly drop_id: string;
  readonly serial_no_limit: number | null;
  readonly amount: number;
  readonly search_strategy: ApiDropSearchStrategy;
  readonly drop_type: ApiDropType | null;
}

export interface FindWaveCompetitionDropsRequest {
  readonly wave_id: string;
  readonly author_id: string;
  readonly drop_type: DropType.PARTICIPATORY | DropType.WINNER;
  readonly page: number;
  readonly page_size: number;
}

export interface FindWavesV2Request {
  readonly view: ApiWavesV2ListType;
  readonly page: number;
  readonly page_size: number;
  readonly name?: string;
  readonly author?: string;
  readonly serial_no_less_than?: number;
  readonly group_id?: string;
  readonly direct_message?: boolean;
  readonly overview_type?: ApiWavesOverviewType;
  readonly only_waves_followed_by_authenticated_user?: boolean;
  readonly pinned?: ApiWavesPinFilter | null;
  readonly score_sort?: ApiWaveScoreSort;
  readonly min_visibility_score?: number;
  readonly min_quality_score?: number;
  readonly min_hotness_score?: number;
  readonly min_rep_sort_score?: number;
  readonly visibility_tier?: ApiWaveVisibilityTier;
  readonly exclude_followed?: boolean;
  readonly identity?: string;
}

export interface FindSubwavesRequest {
  readonly wave_id: string;
  readonly page: number;
  readonly page_size: number;
  readonly sort: ApiSubwavesSort;
}

interface ReadableWaveContext {
  readonly authenticatedProfileId: string | null;
  readonly eligibleGroups: string[];
}

export class ApiWaveV2Service {
  constructor(
    private readonly dropsDb: DropsDb,
    private readonly curationsDb: CurationsDb,
    private readonly userGroupsService: UserGroupsService,
    private readonly wavesApiDb: WavesApiDb,
    private readonly identityFetcher: IdentityFetcher,
    private readonly apiDropMapper: ApiDropMapper,
    private readonly apiWaveOverviewMapper: ApiWaveOverviewMapper,
    private readonly identityChainIds: Pick<
      IdentityChainIds,
      'findByProfileIds'
    >
  ) {}

  public async findWaves(
    request: FindWavesV2Request,
    ctx: RequestContext
  ): Promise<ApiWaveOverviewPage> {
    const timerKey = `${this.constructor.name}->findWaves`;
    ctx.timer?.start(timerKey);
    try {
      const readableContext = await this.getReadableWaveContext(ctx);
      const getValue = async () => {
        switch (request.view) {
          case ApiWavesV2ListType.Search:
            return await this.findSearchedWaves(request, ctx, readableContext);
          case ApiWavesV2ListType.Overview:
            return await this.findOverviewWaves(request, ctx, readableContext);
          case ApiWavesV2ListType.Hot:
            return await this.findHotWaves(request, ctx, readableContext);
          case ApiWavesV2ListType.Favourites:
            return await this.findFavouriteWaves(request, ctx, readableContext);
          default:
            return assertUnreachable(request.view);
        }
      };
      return ctx.connection
        ? await getValue()
        : await withWaveOverviewResponseCache({
            contextProfileId: readableContext.authenticatedProfileId,
            eligibleGroups: readableContext.eligibleGroups,
            request,
            getValue
          });
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async findSubwaves(
    request: FindSubwavesRequest,
    ctx: RequestContext
  ): Promise<ApiWaveOverviewPage> {
    const timerKey = `${this.constructor.name}->findSubwaves`;
    ctx.timer?.start(timerKey);
    try {
      const { eligibleGroups } = await this.getReadableWaveContext(ctx);
      const wave = await this.wavesApiDb.findWaveById(
        request.wave_id,
        ctx.connection
      );
      await assertWaveAndParentVisibleOrThrow({
        wave,
        groupsUserIsEligibleFor: eligibleGroups,
        message: `Wave ${request.wave_id} not found`,
        wavesApiDb: this.wavesApiDb,
        ctx
      });
      const waveEntities = await this.wavesApiDb.findSubwaves(
        {
          parentWaveId: request.wave_id,
          eligibleGroups,
          limit: request.page_size + 1,
          offset: this.getOffset(request),
          sort: this.mapSubwavesSort(request.sort)
        },
        ctx
      );
      return await this.mapWaveEntitiesPage(waveEntities, request, ctx, {
        groupIdsUserIsEligibleFor: eligibleGroups
      });
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async findOfficialWaves(
    ctx: RequestContext
  ): Promise<ApiWaveOverview[]> {
    const timerKey = `${this.constructor.name}->findOfficialWaves`;
    ctx.timer?.start(timerKey);
    try {
      const { eligibleGroups } = await this.getReadableWaveContext(ctx);
      const waveEntities = await this.wavesApiDb.findOfficialWaves(
        eligibleGroups,
        ctx
      );
      const wavesById = await this.apiWaveOverviewMapper.mapWaves(
        waveEntities,
        ctx,
        { groupIdsUserIsEligibleFor: eligibleGroups }
      );
      return waveEntities
        .map((wave) => wavesById[wave.id])
        .filter((wave): wave is ApiWaveOverview => !!wave);
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async findDropsFeed(
    request: FindWaveDropsFeedV2Request,
    ctx: RequestContext
  ): Promise<ApiWaveDropsFeedV2> {
    const timerKey = `${this.constructor.name}->findDropsFeed`;
    ctx.timer?.start(timerKey);
    try {
      const groupIdsUserIsEligibleForPromise =
        getGroupsUserIsEligibleForReadContext(this.userGroupsService, ctx);
      const waveAndCurationFilterPromise = this.findWaveAndCurationFilter(
        {
          waveId: request.wave_id,
          curationId: request.curation_id
        },
        ctx
      );
      const [
        groupIdsUserIsEligibleFor,
        { wave, curationFilter, notFoundMessage }
      ] = await Promise.all([
        groupIdsUserIsEligibleForPromise,
        waveAndCurationFilterPromise
      ]);
      const visibleWave = await assertWaveAndParentVisibleOrThrow({
        wave,
        groupsUserIsEligibleFor: groupIdsUserIsEligibleFor,
        message: notFoundMessage,
        wavesApiDb: this.wavesApiDb,
        ctx
      });

      return request.drop_id
        ? await this.findReplyFeed(
            {
              ...request,
              drop_id: request.drop_id,
              wave: visibleWave,
              curationFilter,
              groupIdsUserIsEligibleFor
            },
            ctx
          )
        : await this.findWaveFeed(
            {
              ...request,
              wave: visibleWave,
              curationFilter,
              groupIdsUserIsEligibleFor
            },
            ctx
          );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async findDropRepliesFeed(
    request: FindDropRepliesFeedV2Request,
    ctx: RequestContext
  ): Promise<ApiWaveDropsFeedV2> {
    const timerKey = `${this.constructor.name}->findDropRepliesFeed`;
    ctx.timer?.start(timerKey);
    try {
      const groupIdsUserIsEligibleFor =
        await getGroupsUserIsEligibleForReadContext(
          this.userGroupsService,
          ctx
        );
      const rootDrop = await this.findVisibleRootDropOrThrow(
        request.drop_id,
        groupIdsUserIsEligibleFor,
        ctx
      );
      const { wave, curationFilter, notFoundMessage } =
        await this.findWaveAndCurationFilter(
          {
            waveId: rootDrop.wave_id,
            curationId: null
          },
          ctx
        );
      const visibleWave = await assertWaveAndParentVisibleOrThrow({
        wave,
        groupsUserIsEligibleFor: groupIdsUserIsEligibleFor,
        message: notFoundMessage,
        wavesApiDb: this.wavesApiDb,
        ctx
      });

      return await this.findReplyFeed(
        {
          ...request,
          wave_id: visibleWave.id,
          wave: visibleWave,
          curationFilter,
          curation_id: null,
          groupIdsUserIsEligibleFor,
          rootDrop
        },
        ctx
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async findWaveCompetitionDrops(
    request: FindWaveCompetitionDropsRequest,
    ctx: RequestContext
  ): Promise<ApiDropV2PageWithoutCount> {
    const timerKey = `${this.constructor.name}->findWaveCompetitionDrops`;
    ctx.timer?.start(timerKey);
    try {
      const [groupIdsUserIsEligibleFor, { wave, notFoundMessage }] =
        await Promise.all([
          getGroupsUserIsEligibleForReadContext(this.userGroupsService, ctx),
          this.findWaveAndCurationFilter(
            { waveId: request.wave_id, curationId: null },
            ctx
          )
        ]);
      await assertWaveAndParentVisibleOrThrow({
        wave,
        groupsUserIsEligibleFor: groupIdsUserIsEligibleFor,
        message: notFoundMessage,
        wavesApiDb: this.wavesApiDb,
        ctx
      });

      const dropEntities = await this.dropsDb.findWaveCompetitionDropsByAuthor(
        {
          wave_id: request.wave_id,
          author_id: request.author_id,
          drop_type: request.drop_type,
          limit: request.page_size + 1,
          offset: request.page_size * (request.page - 1)
        },
        ctx
      );
      const pageDropEntities = dropEntities.slice(0, request.page_size);
      const dropsById = await this.apiDropMapper.mapDrops(
        pageDropEntities,
        ctx,
        { groupIdsUserIsEligibleFor }
      );

      return {
        data: pageDropEntities.map((drop) => dropsById[drop.id]),
        page: request.page,
        next: dropEntities.length > request.page_size
      };
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async searchDropsInWave(
    {
      wave_id,
      term,
      author_id,
      after,
      before,
      size,
      page
    }: {
      term?: string;
      author_id?: string;
      after?: number;
      before?: number;
      page: number;
      size: number;
      wave_id: string;
    },
    ctx: RequestContext
  ): Promise<ApiDropV2PageWithoutCount> {
    const timerKey = `${this.constructor.name}->searchDropsInWave`;
    ctx.timer?.start(timerKey);
    try {
      const wave = await this.dropsDb.findWaveByIdOrNull(
        wave_id,
        ctx.connection
      );
      if (!wave) {
        throw new NotFoundException(`Wave ${wave_id} not found`);
      }
      const visibilityGroupId = wave.visibility_group_id;
      const groupIdsUserIsEligibleFor =
        await getGroupsUserIsEligibleForReadContext(
          this.userGroupsService,
          ctx
        );
      await assertWaveAndParentVisibleOrThrow({
        wave: {
          ...wave,
          visibility_group_id: visibilityGroupId
        },
        groupsUserIsEligibleFor: groupIdsUserIsEligibleFor,
        message: `Wave ${wave_id} not found`,
        wavesApiDb: this.wavesApiDb,
        ctx
      });
      const offset = size * (page - 1);
      const dropEntities = await this.dropsDb.searchDropsInWave(
        {
          wave_id,
          term,
          author_id,
          after,
          before,
          limit: size + 1,
          offset
        },
        ctx
      );
      const pageDropEntities = dropEntities.slice(0, size);
      const drops = await this.apiDropMapper.mapDrops(pageDropEntities, ctx, {
        groupIdsUserIsEligibleFor
      });
      return {
        data: pageDropEntities.map((drop) => drops[drop.id]),
        next: dropEntities.length > size,
        page
      };
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async searchDrops(
    request: {
      term?: string;
      author_id?: string;
      cursor?: DropSearchCursor;
      page: number;
      size: number;
    },
    ctx: RequestContext
  ): Promise<ApiDropSearchPage> {
    const groupIdsUserIsEligibleFor =
      await getGroupsUserIsEligibleForReadContext(this.userGroupsService, ctx);
    const entities = await this.dropsDb.searchDropsInWave(
      {
        term: request.term,
        author_id: request.author_id,
        group_ids_user_is_eligible_for: groupIdsUserIsEligibleFor,
        limit: request.size + 1,
        offset: 0,
        cursor: request.cursor
      },
      ctx
    );
    const pageEntities = entities.slice(0, request.size);
    if (!pageEntities.length) {
      return { data: [], next: false, page: request.page };
    }
    const waveIds = Array.from(
      new Set(pageEntities.map((drop) => drop.wave_id))
    );
    const [drops, waves] = await Promise.all([
      this.apiDropMapper.mapDrops(pageEntities, ctx, {
        groupIdsUserIsEligibleFor
      }),
      this.wavesApiDb
        .findWavesByIdsEligibleForRead(
          waveIds,
          groupIdsUserIsEligibleFor,
          ctx.connection
        )
        .then((rows) =>
          this.apiWaveOverviewMapper.mapWaves(rows, ctx, {
            groupIdsUserIsEligibleFor
          })
        )
    ]);
    const next =
      entities.length > request.size && request.page < MAX_GLOBAL_SEARCH_PAGE;
    const last = pageEntities[pageEntities.length - 1];
    return {
      ...(next ? { cursor: encodeDropSearchCursor(last) } : {}),
      data: pageEntities.flatMap((drop) => {
        const wave = waves[drop.wave_id];
        return wave ? [{ ...drops[drop.id], wave }] : [];
      }),
      next,
      page: request.page
    };
  }

  public async searchWaveAuthors(
    request: { wave_id: string; handle: string; limit: number },
    ctx: RequestContext
  ): Promise<ApiWaveSearchAuthor[]> {
    const timerKey = `${this.constructor.name}->searchWaveAuthors`;
    ctx.timer?.start(timerKey);
    try {
      const wave = await this.dropsDb.findWaveByIdOrNull(
        request.wave_id,
        ctx.connection
      );
      if (!wave) {
        throw new NotFoundException(`Wave ${request.wave_id} not found`);
      }
      const groupIdsUserIsEligibleFor =
        await getGroupsUserIsEligibleForReadContext(
          this.userGroupsService,
          ctx
        );
      await assertWaveAndParentVisibleOrThrow({
        wave,
        groupsUserIsEligibleFor: groupIdsUserIsEligibleFor,
        message: `Wave ${request.wave_id} not found`,
        wavesApiDb: this.wavesApiDb,
        ctx
      });
      const authors = await this.dropsDb.searchWaveAuthors(request, ctx);
      const chainIds = await this.identityChainIds.findByProfileIds(
        authors.map((author) => author.id),
        ctx
      );
      return authors.map((author) => ({
        id: author.id,
        chain_id: identityChainIdOf(chainIds, author.id),
        handle: author.handle,
        pfp: author.pfp
      }));
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async findWaveCurationDrops(
    {
      wave_id,
      curation_id,
      page,
      page_size
    }: {
      wave_id: string;
      curation_id: string;
      page: number;
      page_size: number;
    },
    ctx: RequestContext
  ): Promise<ApiDropV2PageWithoutCount> {
    const timerKey = `${this.constructor.name}->findWaveCurationDrops`;
    ctx.timer?.start(timerKey);
    try {
      if (!(page >= 1) || !(page_size > 0)) {
        throw new BadRequestException(
          `Curation drops pagination requires page >= 1 and page_size > 0`
        );
      }
      const { eligibleGroups } = await this.getReadableWaveContext(ctx);
      const { wave, curationFilter, notFoundMessage } =
        await this.findWaveAndCurationFilter(
          {
            waveId: wave_id,
            curationId: curation_id
          },
          ctx
        );
      await assertWaveAndParentVisibleOrThrow({
        wave,
        groupsUserIsEligibleFor: eligibleGroups,
        message: notFoundMessage,
        wavesApiDb: this.wavesApiDb,
        ctx
      });
      if (!curationFilter) {
        throw new NotFoundException(notFoundMessage);
      }
      const dropEntities = await this.dropsDb.findDropsByCurationPriorityOrder(
        {
          wave_id,
          curation_id: curationFilter,
          limit: page_size + 1,
          offset: page_size * (page - 1)
        },
        ctx
      );
      const pageDropEntities = dropEntities.slice(0, page_size);
      const dropsById = await this.apiDropMapper.mapDrops(
        pageDropEntities,
        ctx,
        {
          groupIdsUserIsEligibleFor: eligibleGroups
        }
      );
      return {
        data: pageDropEntities.map((drop) => dropsById[drop.id]),
        page,
        next: dropEntities.length > page_size
      };
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  private async findSearchedWaves(
    request: FindWavesV2Request,
    ctx: RequestContext,
    readableContext: ReadableWaveContext
  ): Promise<ApiWaveOverviewPage> {
    const author = request.author
      ? await this.identityFetcher.getProfileIdByIdentityKeyOrThrow(
          { identityKey: request.author },
          ctx
        )
      : undefined;
    const searchParams: SearchWavesParams = {
      author,
      name: request.name,
      limit: request.page_size + 1,
      offset: this.getOffset(request),
      serial_no_less_than: request.serial_no_less_than,
      group_id: request.group_id,
      direct_message: request.direct_message
    };
    const waveEntities = await this.wavesApiDb.searchWaves(
      searchParams,
      readableContext.eligibleGroups,
      ctx
    );
    return await this.mapWaveEntitiesPage(waveEntities, request, ctx, {
      groupIdsUserIsEligibleFor: readableContext.eligibleGroups
    });
  }

  private async findOverviewWaves(
    request: FindWavesV2Request,
    ctx: RequestContext,
    readableContext: ReadableWaveContext
  ): Promise<ApiWaveOverviewPage> {
    const overviewType = request.overview_type;
    if (!overviewType) {
      throw new BadRequestException(
        `overview_type is required for OVERVIEW view`
      );
    }
    const onlyFollowed =
      request.only_waves_followed_by_authenticated_user ?? false;
    if (onlyFollowed && !readableContext.authenticatedProfileId) {
      throw new BadRequestException(
        `You can't see waves organised by your behaviour unless you're authenticated`
      );
    }
    const excludeFollowed = request.exclude_followed ?? false;
    if (excludeFollowed && !readableContext.authenticatedProfileId) {
      throw new BadRequestException(
        `You can't exclude followed waves unless you're authenticated`
      );
    }
    const findParams = {
      authenticated_user_id: readableContext.authenticatedProfileId,
      only_waves_followed_by_authenticated_user: onlyFollowed,
      offset: this.getOffset(request),
      limit: request.page_size + 1,
      eligibleGroups: readableContext.eligibleGroups,
      direct_message: request.direct_message,
      pinned: request.pinned ?? null
    };
    const waveEntities =
      overviewType === ApiWavesOverviewType.MostSubscribed
        ? await this.wavesApiDb.findMostSubscribedWaves(findParams)
        : overviewType === ApiWavesOverviewType.RecentlyDroppedTo
          ? await this.wavesApiDb.findRecentlyDroppedToWaves(findParams)
          : overviewType === ApiWavesOverviewType.ScoredRecentlyDroppedTo
            ? await this.wavesApiDb.findScoredRecentlyDroppedToWaves({
                ...findParams,
                score_sort: request.score_sort ?? ApiWaveScoreSort.Balanced,
                exclude_followed: excludeFollowed,
                min_visibility_score: request.min_visibility_score,
                min_quality_score: request.min_quality_score,
                min_hotness_score: request.min_hotness_score,
                min_rep_sort_score: request.min_rep_sort_score,
                visibility_tier: request.visibility_tier
              })
            : assertUnreachable(overviewType);
    return await this.mapWaveEntitiesPage(waveEntities, request, ctx, {
      groupIdsUserIsEligibleFor: readableContext.eligibleGroups
    });
  }

  private async findHotWaves(
    request: FindWavesV2Request,
    ctx: RequestContext,
    readableContext: ReadableWaveContext
  ): Promise<ApiWaveOverviewPage> {
    const excludeFollowed = request.exclude_followed ?? false;
    if (excludeFollowed && !readableContext.authenticatedProfileId) {
      throw new BadRequestException(
        `You can't exclude followed waves unless you're authenticated`
      );
    }
    const waveEntities = await this.wavesApiDb.findHotWaves(
      {
        cutoffTimestamp: Time.currentMillis() - Time.hours(24).toMillis(),
        limit: request.page_size + 1,
        offset: this.getOffset(request),
        authenticated_user_id: readableContext.authenticatedProfileId,
        exclude_followed: excludeFollowed
      },
      ctx
    );
    return await this.mapWaveEntitiesPage(waveEntities, request, ctx, {
      groupIdsUserIsEligibleFor: readableContext.eligibleGroups
    });
  }

  private async findFavouriteWaves(
    request: FindWavesV2Request,
    ctx: RequestContext,
    readableContext: ReadableWaveContext
  ): Promise<ApiWaveOverviewPage> {
    const identity = request.identity;
    if (!identity) {
      throw new BadRequestException(`identity is required for FAVOURITES view`);
    }
    const targetProfileId =
      await this.identityFetcher.getProfileIdByIdentityKeyOrThrow(
        { identityKey: identity },
        ctx
      );
    const waveEntities = await this.wavesApiDb.findFavouriteWavesOfIdentity(
      {
        identityId: targetProfileId,
        eligibleGroups: readableContext.eligibleGroups,
        limit: request.page_size + 1,
        offset: this.getOffset(request)
      },
      ctx
    );
    return await this.mapWaveEntitiesPage(waveEntities, request, ctx, {
      groupIdsUserIsEligibleFor: readableContext.eligibleGroups
    });
  }

  private async getReadableWaveContext(
    ctx: RequestContext
  ): Promise<ReadableWaveContext> {
    const authenticatedProfileId = getWaveReadContextProfileId(
      ctx.authenticationContext
    );
    const eligibleGroups = await getGroupsUserIsEligibleForReadContext(
      this.userGroupsService,
      ctx
    );
    return {
      authenticatedProfileId,
      eligibleGroups
    };
  }

  private getOffset({
    page,
    page_size
  }: {
    readonly page: number;
    readonly page_size: number;
  }): number {
    return (page - 1) * page_size;
  }

  private async mapWaveEntitiesPage(
    waveEntities: WaveEntity[],
    request: { readonly page: number; readonly page_size: number },
    ctx: RequestContext,
    options: {
      readonly groupIdsUserIsEligibleFor?: string[];
    } = {}
  ): Promise<ApiWaveOverviewPage> {
    const pageWaveEntities = waveEntities.slice(0, request.page_size);
    const wavesById = await this.apiWaveOverviewMapper.mapWaves(
      pageWaveEntities,
      ctx,
      options
    );
    return {
      data: pageWaveEntities.map((wave) => wavesById[wave.id]),
      page: request.page,
      next: waveEntities.length > request.page_size
    };
  }

  private async findWaveAndCurationFilter(
    {
      waveId,
      curationId
    }: {
      readonly waveId: string;
      readonly curationId: string | null;
    },
    ctx: RequestContext
  ): Promise<{
    wave: WaveEntity | null;
    curationFilter: string | null;
    notFoundMessage: string;
  }> {
    const [wave, curation] = await Promise.all([
      this.dropsDb.findWaveByIdOrNull(waveId, ctx.connection),
      curationId
        ? this.curationsDb.findWaveCurationById(
            { id: curationId },
            ctx.connection
          )
        : Promise.resolve(null)
    ]);

    if (curationId) {
      if (curation?.wave_id !== waveId) {
        throw new NotFoundException(`Curation ${curationId} not found`);
      }
      return {
        wave,
        curationFilter: curation.id,
        notFoundMessage: `Curation ${curationId} not found`
      };
    }
    return {
      wave,
      curationFilter: null,
      notFoundMessage: `Wave ${waveId} not found`
    };
  }

  private async findVisibleRootDropOrThrow(
    dropId: string,
    groupIdsUserIsEligibleFor: string[],
    ctx: RequestContext
  ): Promise<DropEntity> {
    const rootDrop = await this.dropsDb.findDropByIdWithEligibilityCheck(
      dropId,
      groupIdsUserIsEligibleFor,
      ctx.connection
    );
    if (!rootDrop) {
      throw new NotFoundException(`Drop ${dropId} not found`);
    }
    return rootDrop;
  }

  private async findWaveFeed(
    {
      wave,
      amount,
      serial_no_limit,
      search_strategy,
      curationFilter,
      drop_type,
      respect_drop_reply_collapse,
      groupIdsUserIsEligibleFor
    }: FindWaveDropsFeedV2Request & {
      readonly wave: WaveEntity;
      readonly curationFilter: string | null;
      readonly groupIdsUserIsEligibleFor: string[];
    },
    ctx: RequestContext
  ): Promise<ApiWaveDropsFeedV2> {
    const [dropEntities, apiWaveById] = await Promise.all([
      this.dropsDb.findLatestDropsSimple(
        {
          wave_id: wave.id,
          amount,
          serial_no_limit,
          search_strategy,
          curation_id: curationFilter,
          drop_type: this.resolveDropType(drop_type),
          ...(respect_drop_reply_collapse
            ? { respect_drop_reply_collapse }
            : {}),
          exclude_replies: isWaveMainFeedWithoutReplies({
            wave,
            curationId: curationFilter
          })
        },
        ctx
      ),
      this.apiWaveOverviewMapper.mapWaves([wave], ctx, {
        groupIdsUserIsEligibleFor
      })
    ]);
    const apiDropById = await this.mapFeedDrops(
      dropEntities,
      wave,
      apiWaveById[wave.id],
      groupIdsUserIsEligibleFor,
      ctx
    );
    return {
      drops: dropEntities.map((drop) => apiDropById[drop.id]),
      wave: apiWaveById[wave.id]
    };
  }

  private async findReplyFeed(
    {
      wave,
      drop_id,
      amount,
      serial_no_limit,
      search_strategy,
      curationFilter,
      drop_type,
      groupIdsUserIsEligibleFor,
      rootDrop: providedRootDrop
    }: Omit<FindWaveDropsFeedV2Request, 'drop_id'> & {
      readonly drop_id: string;
      readonly wave: WaveEntity;
      readonly curationFilter: string | null;
      readonly groupIdsUserIsEligibleFor: string[];
      readonly rootDrop?: DropEntity;
    },
    ctx: RequestContext
  ): Promise<ApiWaveDropsFeedV2> {
    const dropId = drop_id;
    const resolvedDropType = this.resolveDropType(drop_type);
    const [rootDrop, trace, dropEntities, apiWaveById] = await Promise.all([
      providedRootDrop
        ? Promise.resolve(providedRootDrop)
        : this.dropsDb.findDropByIdWithEligibilityCheck(
            dropId,
            groupIdsUserIsEligibleFor,
            ctx.connection
          ),
      this.dropsDb.getTraceForDrop(dropId, ctx),
      this.dropsDb.findLatestDropRepliesSimple(
        {
          drop_id: dropId,
          amount,
          serial_no_limit,
          search_strategy,
          curation_id: curationFilter,
          drop_type: resolvedDropType
        },
        ctx
      ),
      this.apiWaveOverviewMapper.mapWaves([wave], ctx, {
        groupIdsUserIsEligibleFor
      })
    ]);
    // This remains defensive for callers that provide a wave separately from
    // the root drop lookup.
    if (rootDrop?.wave_id !== wave.id) {
      throw new NotFoundException(`Drop ${dropId} not found`);
    }

    const dropEntitiesToMap = collections.distinctBy(
      [rootDrop, ...dropEntities],
      (drop) => drop.id
    );
    const apiDropById = await this.mapFeedDrops(
      dropEntitiesToMap,
      wave,
      apiWaveById[wave.id],
      groupIdsUserIsEligibleFor,
      ctx
    );

    return {
      drops: dropEntities.map((drop) => apiDropById[drop.id]),
      wave: apiWaveById[wave.id],
      trace: trace.map<ApiDropTraceItem>((item) => ({
        drop_id: item.drop_id,
        is_deleted: item.is_deleted
      })),
      root_drop: apiDropById[rootDrop.id]
    };
  }

  private async mapFeedDrops(
    entities: DropEntity[],
    wave: WaveEntity,
    overview: ApiWaveOverview,
    groupIdsUserIsEligibleFor: string[],
    ctx: RequestContext
  ): Promise<Record<string, ApiDropV2>> {
    const mapped = this.apiDropMapper.mapDrops(entities, ctx, {
      groupIdsUserIsEligibleFor
    });
    if (!overview.has_competition) return mapped;
    const [dropsById, references] = await Promise.all([
      mapped,
      competitionService.findFeedEntryReferences(
        wave,
        entities.map((drop) => drop.id),
        groupIdsUserIsEligibleFor,
        ctx
      )
    ]);
    const byId = new Map(
      references.map(({ drop_id, competition_id, entry_id }) => [
        drop_id,
        { competition_id, entry_id }
      ])
    );
    const actingAsId = ctx.authenticationContext?.getActingAsId() ?? null;
    // Entry detail checks the acting profile's blocks and hides even when
    // the feed uses the anonymous read context for a restricted proxy.
    const actingPresentations =
      actingAsId !== getWaveReadContextProfileId(ctx.authenticationContext)
        ? await Timer.timed(
            ctx.timer,
            `${this.constructor.name}->feedEntryProxyModeration`,
            () =>
              contentModerationDb.getPresentations(
                entities.filter((drop) => byId.has(drop.id)),
                actingAsId,
                ctx.connection
              )
          )
        : {};
    for (const drop of Object.values(dropsById)) {
      const { moderation, viewer } = actingPresentations[drop.id] ?? {};
      const canView =
        drop.moderation?.can_view !== false &&
        !drop.viewer_context?.author_blocked &&
        !drop.viewer_context?.drop_hidden &&
        moderation?.can_view !== false &&
        !viewer?.author_blocked &&
        !viewer?.drop_hidden;
      drop.competition_entry = canView ? (byId.get(drop.id) ?? null) : null;
    }
    return dropsById;
  }

  private mapSubwavesSort(sort: ApiSubwavesSort): WaveSubwavesSort {
    switch (sort) {
      case ApiSubwavesSort.CreatedAt:
        return WaveSubwavesSort.CREATED_AT;
      case ApiSubwavesSort.Name:
        return WaveSubwavesSort.NAME;
      default:
        return assertUnreachable(sort);
    }
  }

  private resolveDropType(dropType: ApiDropType | null): DropType | null {
    return dropType ? enums.resolveOrThrow(DropType, dropType) : null;
  }
}

export const apiWaveV2Service = new ApiWaveV2Service(
  dropsDb,
  curationsDb,
  userGroupsService,
  wavesApiDb,
  identityFetcher,
  apiDropMapper,
  apiWaveOverviewMapper,
  identityChainIds
);
