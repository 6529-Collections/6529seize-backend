import { nextPageUrl } from '@/api/api-helpers';
import { ApiMemeLabPage } from '@/api/generated/models/ApiMemeLabPage';
import { GetMemeLabsRequest } from '@/api/generated/routes/operations';
import { MAX_PAGE } from '@/api/page-request';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import * as Joi from 'joi';
import { fetchMemeLabs, MemeLabsQuery } from './meme-labs.db';

const tokenIds = Joi.string().pattern(/^(?:0|[1-9]\d*)(?:,(?:0|[1-9]\d*))*$/);
const MEME_LABS_PAGE_SIZE = 50;

const querySchema = Joi.object<MemeLabsQuery>({
  id: tokenIds,
  collection: Joi.string(),
  meme_id: tokenIds,
  sort_direction: Joi.string().valid('asc', 'desc').default('desc'),
  page: Joi.number().integer().min(1).max(MAX_PAGE).default(1),
  page_size: Joi.number()
    .integer()
    .min(1)
    .max(MEME_LABS_PAGE_SIZE)
    .default(MEME_LABS_PAGE_SIZE),
  include_stats: Joi.boolean().default(false),
  include_metadata: Joi.boolean().default(false),
  include_market_data: Joi.boolean().default(false)
}).required();

export async function handleGetMemeLabs(
  req: GetMemeLabsRequest
): Promise<ApiMemeLabPage> {
  const query = getValidatedByJoiOrThrow(req.query, querySchema);
  const page = await fetchMemeLabs(query);
  return { ...page, next: nextPageUrl(req, page.next, page.page) };
}
