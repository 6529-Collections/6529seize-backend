import {
  profileActivityLogsApiService,
  ProfileActivityLogsSearchRequest
} from './profile-activity-logs-api.service';
import { ProfileActivityLogType } from '../../../entities/IProfileActivityLog';
import type {
  GetProfileActivityLogsRequest,
  GetProfileActivityLogsResponse
} from '@/api/generated/routes/operations';
import { getAuthenticationContext } from '../auth/auth';
import { Timer } from '../../../time';
import { identitiesDb } from '@/identities/identities.db';
import { identityFetcher } from '../identities/identity.fetcher';
import { getNicActivityPageRequest } from './profile-nic-activity.cursor';

// The raw query strings, as Express parses them: the handler reads them as
// before, so values the spec does not describe behave as they always have.
type ProfileActivityLogsQuery = {
  order?: string;
  activity_scope?: string;
  cursor?: string;
  profile?: string;
  target?: string;
  log_type?: ProfileActivityLogType;
  group_id?: string;
  page?: string;
  page_size?: string;
  rating_matter?: string;
  include_incoming?: string;
  category?: string;
};

async function getBaseSearchRequest(
  req: GetProfileActivityLogsRequest
): Promise<ProfileActivityLogsSearchRequest> {
  const timer = Timer.getFromRequest(req);
  const queryParams = req.query as unknown as ProfileActivityLogsQuery;
  const nicPaging = getNicActivityPageRequest(queryParams);
  const order = queryParams.order?.toLowerCase() === 'asc' ? 'asc' : 'desc';
  const profile = queryParams.profile;
  const category = queryParams.category;
  const includeProfileIdToIncoming =
    queryParams.include_incoming?.toLowerCase() === 'true';
  const ratingMatter = queryParams.rating_matter;
  // Preserve an explicit empty filter for global eligibility. NIC normalizes
  // it to absent so an incoming target still selects the right profile.
  let profileId = nicPaging ? undefined : profile;
  if (profile) {
    const profileTimer = `${getBaseSearchRequest.name}->resolveProfileId`;
    timer.start(profileTimer);
    try {
      let resolvedProfileId = await identitiesDb.getProfileIdByIdentityKeyFast(
        { identityKey: profile },
        { timer }
      );
      if (!resolvedProfileId && profile.toLowerCase().endsWith('.eth')) {
        resolvedProfileId = await identityFetcher.getProfileIdByIdentityKey(
          { identityKey: profile },
          { timer }
        );
      }
      profileId = resolvedProfileId ?? '-';
    } finally {
      timer.stop(profileTimer);
    }
  }
  const target = queryParams.target;
  const targetId = target
    ? await (async () => {
        const targetTimer = `${getBaseSearchRequest.name}->resolveTargetId`;
        timer.start(targetTimer);
        try {
          let resolvedTargetId =
            await identitiesDb.getProfileIdByIdentityKeyFast(
              { identityKey: target },
              { timer }
            );
          if (!resolvedTargetId && target.toLowerCase().endsWith('.eth')) {
            resolvedTargetId = await identityFetcher.getProfileIdByIdentityKey(
              { identityKey: target },
              { timer }
            );
          }
          return resolvedTargetId ?? target;
        } finally {
          timer.stop(targetTimer);
        }
      })()
    : target;
  const logType = queryParams.log_type
    ?.split(',')
    .filter((logType) =>
      Object.values(ProfileActivityLogType).find(
        (t) => t?.toUpperCase() === logType.toUpperCase()
      )
    )
    ?.map((logType) => logType.toUpperCase()) as
    | ProfileActivityLogType[]
    | undefined;
  const pageProposal = parseInt(queryParams.page ?? '1');

  const page = !isNaN(pageProposal) && pageProposal > 0 ? pageProposal : 1;
  const sizeProposal = parseInt(queryParams.page_size || '2000');
  const size = !isNaN(sizeProposal) && sizeProposal > 0 ? sizeProposal : 50;
  return {
    activityScope: queryParams.activity_scope,
    cursor: queryParams.cursor,
    group_id: queryParams.group_id ?? null,
    profileId,
    order,
    includeProfileIdToIncoming,
    ratingMatter,
    category,
    pageRequest: nicPaging ?? {
      page,
      page_size: size
    },
    targetId,
    logType: logType
  };
}

export async function handleGetProfileActivityLogs(
  req: GetProfileActivityLogsRequest
): Promise<GetProfileActivityLogsResponse> {
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const profileActivityLogsSearchRequest = await getBaseSearchRequest(req);
  req.res?.setHeader('Cache-Control', 'private, no-store');
  return await profileActivityLogsApiService.getProfileActivityLogsFiltered(
    profileActivityLogsSearchRequest,
    { timer, authenticationContext },
    (status) => req.res?.setHeader('X-6529-Display', status)
  );
}
