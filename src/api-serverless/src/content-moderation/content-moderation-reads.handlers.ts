import { getRequiredProfileId } from '@/api/content-moderation/content-moderation-request-context';
import { ApiContentModerationProfileListItem } from '@/api/generated/models/ApiContentModerationProfileListItem';
import { ApiContentModerationQueueItem } from '@/api/generated/models/ApiContentModerationQueueItem';
import { ApiContentModerationUserReport } from '@/api/generated/models/ApiContentModerationUserReport';
import {
  GetBlockedProfilesRequest,
  GetBlockedProfilesResponse,
  GetContentModerationReportsRequest,
  GetContentModerationReportsResponse,
  GetContentModeratorAccessRequest,
  GetContentModeratorAccessResponse,
  GetMyContentModerationReportsRequest,
  GetMyContentModerationReportsResponse,
  GetSuspendedContentModerationProfilesRequest,
  GetSuspendedContentModerationProfilesResponse
} from '@/api/generated/routes/operations';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';
import { contentModerationService } from '@/content-moderation/content-moderation.service';
import { BadRequestException } from '@/exceptions';
import { numbers } from '@/numbers';

// The router-wide `Cache-Control: private, no-store` of the hand-wired
// content moderation routes is these operations' `headers.beforeAuth`.

/** The query as Express parsed it: validation works on a copy. */
interface ModerationListRawQuery {
  limit?: string;
  before?: string;
  view?: string;
  case_id?: string;
}

export async function handleGetBlockedProfiles(
  req: GetBlockedProfilesRequest
): Promise<GetBlockedProfilesResponse> {
  const { profileId } = await getRequiredProfileId(req);
  return await contentModerationDb.listBlockedProfiles(profileId);
}

export async function handleGetContentModeratorAccess(
  req: GetContentModeratorAccessRequest
): Promise<GetContentModeratorAccessResponse> {
  const { profileId, timer, authenticationContext } =
    await getRequiredProfileId(req);
  return await contentModerationService.getModeratorAccess(profileId, {
    timer,
    authenticationContext
  });
}

export async function handleGetMyContentModerationReports(
  req: GetMyContentModerationReportsRequest
): Promise<GetMyContentModerationReportsResponse> {
  const { profileId, timer, authenticationContext } =
    await getRequiredProfileId(req);
  const query = req.query as unknown as ModerationListRawQuery;
  const limit = numbers.parseIntOrNull(query.limit) ?? 50;
  if (limit < 1 || limit > 100) {
    throw new BadRequestException('Limit must be between 1 and 100');
  }
  const before = query.before?.trim() || undefined;
  return (await contentModerationService.getReportsForProfile(
    profileId,
    { limit, before },
    { timer, authenticationContext }
  )) as unknown as ApiContentModerationUserReport[];
}

export async function handleGetContentModerationReports(
  req: GetContentModerationReportsRequest
): Promise<GetContentModerationReportsResponse> {
  const { profileId, timer, authenticationContext } =
    await getRequiredProfileId(req);
  const query = req.query as unknown as ModerationListRawQuery;
  const limit = numbers.parseIntOrNull(query.limit) ?? 50;
  if (limit < 1 || limit > 100) {
    throw new BadRequestException('Limit must be between 1 and 100');
  }
  const before = query.before?.trim() || undefined;
  const view = query.view?.trim().toUpperCase() || 'OPEN';
  if (view !== 'OPEN' && view !== 'RESOLVED') {
    throw new BadRequestException('View must be OPEN or RESOLVED');
  }
  const caseId = query.case_id?.trim();
  if (caseId !== undefined && !/^[a-f0-9]{64}$/.test(caseId))
    throw new BadRequestException('Invalid review case');
  const result = await contentModerationService.getQueue(
    profileId,
    { limit, before, view, ...(caseId ? { case_id: caseId } : {}) },
    { timer, authenticationContext }
  );
  return result as unknown as ApiContentModerationQueueItem[];
}

export async function handleGetSuspendedContentModerationProfiles(
  req: GetSuspendedContentModerationProfilesRequest
): Promise<GetSuspendedContentModerationProfilesResponse> {
  const { profileId, timer, authenticationContext } =
    await getRequiredProfileId(req);
  const query = req.query as unknown as ModerationListRawQuery;
  const limit = numbers.parseIntOrNull(query.limit) ?? 50;
  if (limit < 1 || limit > 100) {
    throw new BadRequestException('Limit must be between 1 and 100');
  }
  const before = query.before?.trim() || undefined;
  const result = await contentModerationService.getSuspendedProfiles(
    profileId,
    { limit, before },
    { timer, authenticationContext }
  );
  return result as unknown as ApiContentModerationProfileListItem[];
}
