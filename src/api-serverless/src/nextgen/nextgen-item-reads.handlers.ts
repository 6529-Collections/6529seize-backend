import type {
  GetNextgenCollectionRequest,
  GetNextgenCollectionResponse,
  GetNextgenTokenRequest,
  GetNextgenTokenResponse,
  GetNextgenTokenTraitsRequest,
  GetNextgenTokenTraitsResponse
} from '@/api/generated/routes/operations';
import * as db from '@/api/nextgen/nextgen.db-api';
import { BadRequestException, ExactErrorResponseException } from '@/exceptions';
import { Logger } from '@/logging';
import { numbers } from '@/numbers';

const logger = Logger.get('NEXTGEN_API');

/** The 404 these reads have always sent: an empty object. */
function notFound(): ExactErrorResponseException {
  return new ExactErrorResponseException(404, {});
}

function tokenIdOf(req: { params: { id: unknown } }): number {
  const id = numbers.parseIntOrNull(req.params.id as string);
  if (id === null) {
    throw new BadRequestException('Token ID must be a number.');
  }
  return id;
}

export async function handleGetNextgenCollection(
  req: GetNextgenCollectionRequest
): Promise<GetNextgenCollectionResponse> {
  const id = numbers.parseIntOrNull(req.params.id);
  let result: any;
  if (id === null) {
    const name = req.params.id.replace(/-/g, ' ');
    logger.info(`[FETCHING COLLECTION BY NAME ${name}]`);
    result = await db.fetchNextGenCollectionByName(name);
  } else {
    logger.info(`[FETCHING COLLECTION BY ID ${id}]`);
    result = await db.fetchNextGenCollectionById(id);
  }
  if (result?.id) {
    return result;
  }
  throw notFound();
}

export async function handleGetNextgenToken(
  req: GetNextgenTokenRequest
): Promise<GetNextgenTokenResponse> {
  const id = tokenIdOf(req);
  const result: any = await db.fetchNextGenToken(id);
  if (result.id) {
    return result;
  }
  throw notFound();
}

export async function handleGetNextgenTokenTraits(
  req: GetNextgenTokenTraitsRequest
): Promise<GetNextgenTokenTraitsResponse> {
  const id = tokenIdOf(req);
  return (await db.fetchNextGenTokenTraits(
    id
  )) as unknown as GetNextgenTokenTraitsResponse;
}
