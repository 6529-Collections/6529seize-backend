import { getAuthenticationContext } from '@/api/auth/auth';
import { SerialNosQueryParamSchema } from '@/api/drops/drop.validator';
import { dropsService } from '@/api/drops/drops.api.service';
import { ApiDropType } from '@/api/generated/models/ApiDropType';
import type {
  GetLatestDropsRequest,
  GetLatestDropsResponse
} from '@/api/generated/routes/operations';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { optionalQueryString } from '@/api/query-values';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { enums } from '@/enums';
import { numbers } from '@/numbers';
import { Timer } from '@/time';
import { Request } from 'express';
import * as Joi from 'joi';

const LatestDropsSearchQuerySchema: Joi.ObjectSchema<{
  serial_nos: number[] | null;
  public_only: boolean;
}> = Joi.object({
  serial_nos: SerialNosQueryParamSchema,
  public_only: Joi.boolean().default(false)
});

export async function prepLatestDropsSearchQuery(
  req: Request<
    any,
    any,
    any,
    {
      limit: number;
      group_id?: string;
      serial_no_less_than?: number;
      author?: string;
      wave_id?: string;
      curation_id?: string;
      curation_name?: string;
      include_replies?: string;
      drop_type?: ApiDropType;
      ids?: string;
      serial_nos?: string;
      contains_media?: string;
      public_only?: string;
    },
    any
  >
) {
  const limit = numbers.parseIntOrNull(req.query.limit) ?? 10;
  const wave_id = optionalQueryString(req.query, 'wave_id') ?? null;
  const curation_id = optionalQueryString(req.query, 'curation_id') ?? null;
  const curation_name =
    optionalQueryString(req.query, 'curation_name')?.trim() || null;
  const group_id = optionalQueryString(req.query, 'group_id') ?? null;
  const include_replies = req.query.include_replies === 'true';
  const drop_type_str = optionalQueryString(req.query, 'drop_type');
  const drop_type_enum = enums.resolve(ApiDropType, drop_type_str) ?? null;
  const author = optionalQueryString(req.query, 'author');
  const author_id = author
    ? await identityFetcher.getProfileIdByIdentityKeyOrThrow(
        { identityKey: author },
        { timer: Timer.getFromRequest(req) }
      )
    : null;
  const idsQuery = optionalQueryString(req.query, 'ids');
  const ids = idsQuery
    ? idsQuery
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0)
    : null;
  const { serial_nos, public_only } = getValidatedByJoiOrThrow(
    { serial_nos: req.query.serial_nos, public_only: req.query.public_only },
    LatestDropsSearchQuerySchema
  );
  const contains_media = req.query.contains_media === 'true';
  return {
    limit,
    wave_id,
    curation_id,
    curation_name,
    group_id,
    author_id,
    include_replies,
    drop_type: drop_type_enum,
    ids,
    serial_nos,
    contains_media,
    public_only
  };
}

export async function handleGetLatestDrops(
  req: GetLatestDropsRequest
): Promise<GetLatestDropsResponse> {
  // The query arrives as Express parsed it: validation works on a copy.
  const rawReq = req as unknown as Parameters<
    typeof prepLatestDropsSearchQuery
  >[0];
  const timer = Timer.getFromRequest(req);
  const authenticationContext = await getAuthenticationContext(req, timer);
  const {
    limit,
    wave_id,
    group_id,
    curation_id,
    curation_name,
    author_id,
    include_replies,
    drop_type,
    ids,
    serial_nos,
    contains_media,
    public_only
  } = await prepLatestDropsSearchQuery(rawReq);
  return dropsService.findLatestDrops(
    {
      amount: limit < 0 || limit > 20 ? 10 : limit,
      group_id: group_id,
      serial_no_less_than: numbers.parseIntOrNull(
        rawReq.query.serial_no_less_than
      ),
      wave_id,
      curation_id,
      curation_name,
      author_id,
      include_replies,
      drop_type,
      ids,
      serial_nos,
      contains_media,
      public_only
    },
    { timer, authenticationContext }
  );
}
