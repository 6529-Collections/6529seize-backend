import {
  completedRatings,
  completedNetworkRatings
} from '@/identity-chain-mirror/completed-ratings';
import { identityChainMirrorDb } from '@/identity-chain-mirror/identity-chain-mirror.db';
import {
  RatingActivity,
  ratingActivityFor
} from '@/profileActivityLogs/profile-rating-activity';
import {
  nicActivityContext,
  decodeNicActivityCursor,
  encodeNicActivityCursor
} from './profile-nic-activity.cursor';
import {
  PROFILE_LOGS_MAX_PAGE_SIZE,
  profileActivityLogsDb,
  ProfileActivityLogsDb,
  ProfileLogSearchParams
} from '../../../profileActivityLogs/profile-activity-logs.db';
import {
  isTargetOfTypeDrop,
  ProfileActivityLog,
  ProfileActivityLogType
} from '../../../entities/IProfileActivityLog';
import { PageRequest } from '../page-request';
import { ApiProfileActivityLog } from '@/api/generated/models/ApiProfileActivityLog';
import { ApiProfileActivityLogPage } from '@/api/generated/models/ApiProfileActivityLogPage';
import { profilesDb, ProfilesDb } from '../../../profiles/profiles.db';
import { RateMatter } from '../../../entities/IRating';
import { RequestContext } from '../../../request.context';
import { identitiesDb } from '../../../identities/identities.db';
import {
  userGroupsService,
  UserGroupsService
} from '@/api/community-members/user-groups.service';
import { getGroupsUserIsEligibleForReadContext } from '@/api/waves/wave-access.helpers';

export interface ProfileActivityLogsSearchRequest {
  activityScope?: string;
  cursor?: string;
  profileId?: string;
  targetId?: string;
  logType?: ProfileActivityLogType[];
  includeProfileIdToIncoming: boolean;
  ratingMatter?: string;
  pageRequest: PageRequest;
  category?: string;
  order: 'desc' | 'asc';
  group_id: string | null;
}

/** A moving mirror can suppress the completed branch during the SQL read,
 * even for an empty page. Never advertise that branch when this happens. */
async function activityDisplay(window: RatingActivity['window'] | undefined) {
  if (window?.status !== 'completed') return 'finalized';
  const state = await identityChainMirrorDb.getState().catch(() => null);
  return state?.chain_id === window.network &&
    state.events_next_height === window.from &&
    state.events_rebuild_height === null
    ? 'completed'
    : 'finalized';
}

// Invalid or unresolved identity filters must never widen into public activity.
function networkLoader(
  request: ProfileActivityLogsSearchRequest,
  params: ProfileLogSearchParams
) {
  return request.activityScope === undefined &&
    request.profileId === undefined &&
    request.targetId === undefined &&
    request.logType?.length !== 0 &&
    request.ratingMatter === params.rating_matter
    ? completedNetworkRatings
    : undefined;
}

export class ProfileActivityLogsApiService {
  constructor(
    private readonly profileActivityLogsDb: ProfileActivityLogsDb,
    private readonly profilesDb: ProfilesDb,
    private readonly userGroupsService: UserGroupsService,
    private readonly loadRatings?: typeof completedRatings
  ) {}

  private async searchActivityLogs(
    request: ProfileActivityLogsSearchRequest,
    params: ProfileLogSearchParams,
    ctx: RequestContext
  ) {
    if (request.activityScope !== 'NIC') {
      if (this.loadRatings)
        params.ratingActivity = await ratingActivityFor(
          params,
          false,
          this.loadRatings,
          networkLoader(request, params)
        );
      return {
        logs: await this.profileActivityLogsDb.searchLogs(params, ctx),
        window: params.ratingActivity?.window,
        nextCursor: null
      };
    }
    const context = nicActivityContext(request, ctx);
    let direction: 'incoming' | 'all' | 'outgoing' = 'outgoing';
    if (request.targetId) direction = 'incoming';
    else if (request.includeProfileIdToIncoming) direction = 'all';
    const after = decodeNicActivityCursor(
      request.cursor,
      context,
      request.pageRequest.page
    );
    const activity = this.loadRatings
      ? await ratingActivityFor(params, true, this.loadRatings)
      : undefined;
    const result = await this.profileActivityLogsDb.searchNicLogs(
      {
        profileId: request.profileId ?? request.targetId!,
        direction,
        types: request.logType ?? [],
        size: request.pageRequest.page_size,
        after
      },
      params.viewer_eligible_group_ids,
      ctx,
      activity
    );
    return {
      logs: result.logs,
      window: activity?.window,
      nextCursor: result.nextPosition
        ? encodeNicActivityCursor(
            result.nextPosition,
            context,
            request.pageRequest.page + 1
          )
        : null
    };
  }

  async getProfileActivityLogsFiltered(
    unboundedRequest: ProfileActivityLogsSearchRequest,
    ctx: RequestContext,
    display?: (status: 'completed' | 'finalized') => void
  ): Promise<ApiProfileActivityLogPage> {
    // The search returns at most PROFILE_LOGS_MAX_PAGE_SIZE entries, so a
    // larger page size would hide the next page.
    const request: ProfileActivityLogsSearchRequest = {
      ...unboundedRequest,
      pageRequest: {
        ...unboundedRequest.pageRequest,
        page_size: Math.min(
          unboundedRequest.pageRequest.page_size,
          PROFILE_LOGS_MAX_PAGE_SIZE
        )
      }
    };
    const {
      profileId,
      order,
      pageRequest,
      includeProfileIdToIncoming,
      ratingMatter,
      targetId,
      logType,
      category,
      group_id
    } = request;
    let nextCursor: string | null = null;
    ctx.timer?.start(
      `${this.constructor.name}->getProfileActivityLogsFiltered`
    );
    const params: ProfileLogSearchParams = {
      order,
      pageRequest,
      includeProfileIdToIncoming,
      group_id: group_id ?? null,
      // Wave-scoped rows (drop activity, wave rep) follow wave read access.
      viewer_eligible_group_ids: await getGroupsUserIsEligibleForReadContext(
        this.userGroupsService,
        ctx
      )
    };

    if (category) {
      params.category = category;
    }
    if (profileId) {
      params.profile_id = profileId;
    }
    if (targetId) {
      params.target_id = targetId;
    }
    if (logType?.length) {
      params.type = logType;
    }
    if (ratingMatter) {
      if (Object.values(RateMatter).includes(ratingMatter as RateMatter)) {
        params.rating_matter = ratingMatter as RateMatter;
      }
    }

    const searchLogsTimerKey = `${this.constructor.name}->searchLogs`;
    let foundLogs: ProfileActivityLog[];
    ctx.timer?.start(searchLogsTimerKey);
    try {
      const result = await this.searchActivityLogs(request, params, ctx);
      display?.(await activityDisplay(result.window));
      foundLogs = result.logs;
      nextCursor = result.nextCursor;
    } finally {
      ctx.timer?.stop(searchLogsTimerKey);
    }
    const profileIdsInLogs = foundLogs.reduce((acc, log) => {
      acc.push(log.profile_id);
      if (log.target_id && !isTargetOfTypeDrop(log.type)) {
        acc.push(log.target_id);
      }
      const proxyId = log.proxy_id;
      if (proxyId) {
        acc.push(proxyId);
      }
      const raterProfileId = JSON.parse(log.contents).rater_profile_id;
      if (raterProfileId) {
        acc.push(raterProfileId);
      }
      return acc;
    }, [] as string[]);
    const enrichHandlesTimerKey = `${this.constructor.name}->resolveProfileHandles`;
    let profilesHandlesByIds: Record<string, string>;
    ctx.timer?.start(enrichHandlesTimerKey);
    try {
      profilesHandlesByIds = await identitiesDb.getProfileHandlesByIds(
        profileIdsInLogs,
        ctx
      );
    } finally {
      ctx.timer?.stop(enrichHandlesTimerKey);
    }
    const convertLogsTimerKey = `${this.constructor.name}->convertLogs`;
    let convertedData: ApiProfileActivityLog[];
    ctx.timer?.start(convertLogsTimerKey);
    try {
      convertedData = foundLogs.map(
        ({ competition_id: _competitionId, ...log }) => {
          const logContents = JSON.parse(log.contents);
          return {
            ...log,
            contents: logContents,
            profile_handle: profilesHandlesByIds[log.profile_id],
            target_profile_handle: !isTargetOfTypeDrop(log.type)
              ? profilesHandlesByIds[log.target_id!]
              : null,
            is_target_of_type_drop: isTargetOfTypeDrop(log.type),
            proxy_handle: log.proxy_id
              ? (profilesHandlesByIds[log.proxy_id] ?? null)
              : null
          };
        }
      );
    } finally {
      ctx.timer?.stop(convertLogsTimerKey);
    }
    ctx.timer?.stop(`${this.constructor.name}->getProfileActivityLogsFiltered`);
    return {
      page: pageRequest.page,
      next:
        request.activityScope === 'NIC'
          ? nextCursor !== null
          : pageRequest.page_size < convertedData.length,
      data: convertedData.slice(0, pageRequest.page_size),
      ...(request.activityScope === 'NIC' ? { next_cursor: nextCursor } : {})
    };
  }
}

export type { ApiProfileActivityLog } from '@/api/generated/models/ApiProfileActivityLog';

export const profileActivityLogsApiService = new ProfileActivityLogsApiService(
  profileActivityLogsDb,
  profilesDb,
  userGroupsService,
  completedRatings
);
