import { NextGenCollectionStatus } from '@/api/api-filters';
import { getPage, getPageSize, nextPageUrl } from '@/api/api-helpers';
import type {
  GetNextgenAllowlistPhasesRequest,
  GetNextgenAllowlistPhasesResponse,
  GetNextgenCollectionLogsRequest,
  GetNextgenCollectionLogsResponse,
  GetNextgenCollectionOnlyLogsRequest,
  GetNextgenCollectionOnlyLogsResponse,
  GetNextgenCollectionsRequest,
  GetNextgenCollectionsResponse,
  GetNextgenCollectionTokensRequest,
  GetNextgenCollectionTokensResponse,
  GetNextgenCollectionTraitSetsRequest,
  GetNextgenCollectionTraitSetsResponse,
  GetNextgenCollectionTraitsRequest,
  GetNextgenCollectionTraitsResponse,
  GetNextgenCollectionUltimateTraitSetRequest,
  GetNextgenCollectionUltimateTraitSetResponse,
  GetNextgenFeaturedCollectionRequest,
  GetNextgenFeaturedCollectionResponse,
  GetNextgenTokenTdhRequest,
  GetNextgenTokenTdhResponse
} from '@/api/generated/routes/operations';
import * as db from '@/api/nextgen/nextgen.db-api';
import { PageSortDirection } from '@/api/page-request';
import { optionalQueryString } from '@/api/query-values';
import { BadRequestException, ExactErrorResponseException } from '@/exceptions';
import { Logger } from '@/logging';
import { numbers } from '@/numbers';

const logger = Logger.get('NEXTGEN_API');

interface TokenValueCount {
  key: string;
  count: number;
}
interface TokenTraitWithCount {
  trait: string;
  values: string[];
  value_counts: TokenValueCount[];
}

/**
 * The query as the hand-wired routes read it: untyped strings, so values the
 * spec does not list still reach the database layer as before.
 */
function rawQueryOf(req: { query: unknown }): Record<string, any> {
  return req.query as Record<string, any>;
}

/**
 * The collection id `validateCollectionId` (route middleware) turned into a
 * number before the cache.
 */
function collectionIdOf(req: { params: { id: number } }): number {
  return req.params.id;
}

export async function handleGetNextgenAllowlistPhases(
  req: GetNextgenAllowlistPhasesRequest
): Promise<GetNextgenAllowlistPhasesResponse> {
  const id = numbers.parseIntOrNull(
    req.params.collection_id as unknown as string
  );
  if (id === null) {
    throw new ExactErrorResponseException(404, {});
  }

  logger.info(`[FETCHING ALLOWLIST PHASES COLLECTION ID ${id}]`);
  const result: any[] & { next?: string | null } =
    await db.fetchAllowlistPhasesForCollection(id);
  // An array: `next` is set as before and JSON leaves it out.
  result.next = nextPageUrl(req, result.next as string | null);
  return result;
}

export async function handleGetNextgenFeaturedCollection(
  _req: GetNextgenFeaturedCollectionRequest
): Promise<GetNextgenFeaturedCollectionResponse> {
  return await db.fetchFeaturedCollection();
}

export async function handleGetNextgenCollections(
  req: GetNextgenCollectionsRequest
): Promise<GetNextgenCollectionsResponse> {
  const query = rawQueryOf(req);
  const pageSize = getPageSize(req);
  const page = getPage(req);
  const statusKey =
    query.status?.toUpperCase() as keyof typeof NextGenCollectionStatus;
  const status =
    statusKey in NextGenCollectionStatus
      ? NextGenCollectionStatus[statusKey]
      : null;
  const result = await db.fetchNextGenCollections(pageSize, page, status);
  result.next = nextPageUrl(req, result.next);
  return result as unknown as GetNextgenCollectionsResponse;
}

export async function handleGetNextgenCollectionTokens(
  req: GetNextgenCollectionTokensRequest
): Promise<GetNextgenCollectionTokensResponse> {
  const query = rawQueryOf(req);
  const id: number = collectionIdOf(req);
  const pageSize = getPageSize(req);
  const page = getPage(req);
  const traits = query.traits ? query.traits.split(',') : [];
  // A repeated sort_direction is a 400; it used to fail with a TypeError.
  const sortDir: PageSortDirection =
    PageSortDirection[
      optionalQueryString(
        query,
        'sort_direction'
      )?.toUpperCase() as keyof typeof PageSortDirection
    ] || PageSortDirection.ASC;

  const sort: db.TokensSort =
    db.TokensSort[query.sort?.toUpperCase() as keyof typeof db.TokensSort] ||
    db.TokensSort.ID;

  const showNormalised = query.show_normalised === 'true';
  const showTraitCount = query.show_trait_count === 'true';

  let listed: db.ListedType = db.ListedType.ALL;
  if (query.listed === 'true') {
    listed = db.ListedType.LISTED;
  } else if (query.listed === 'false') {
    listed = db.ListedType.NOT_LISTED;
  }

  const result = await db.fetchNextGenCollectionTokens(
    id,
    pageSize,
    page,
    traits,
    sort,
    sortDir,
    showNormalised,
    showTraitCount,
    listed
  );
  result.next = nextPageUrl(req, result.next);
  return result as unknown as GetNextgenCollectionTokensResponse;
}

export async function handleGetNextgenCollectionLogs(
  req: GetNextgenCollectionLogsRequest
): Promise<GetNextgenCollectionLogsResponse> {
  const id: number = collectionIdOf(req);
  const pageSize = getPageSize(req);
  const page = getPage(req);

  return (await db.fetchNextGenCollectionLogs(
    id,
    pageSize,
    page
  )) as unknown as GetNextgenCollectionLogsResponse;
}

export async function handleGetNextgenCollectionOnlyLogs(
  req: GetNextgenCollectionOnlyLogsRequest
): Promise<GetNextgenCollectionOnlyLogsResponse> {
  const id: number = collectionIdOf(req);
  const tokenId = numbers.parseIntOrNull(
    req.params.tokenId as unknown as string
  );

  if (tokenId === null) {
    throw new BadRequestException('Token ID must be a number.');
  }

  const pageSize = getPageSize(req);
  const page = getPage(req);

  return (await db.fetchNextGenCollectionOnlyLogs(
    id,
    pageSize,
    page
  )) as unknown as GetNextgenCollectionOnlyLogsResponse;
}

export async function handleGetNextgenCollectionTraits(
  req: GetNextgenCollectionTraitsRequest
): Promise<GetNextgenCollectionTraitsResponse> {
  const id: number = collectionIdOf(req);

  const result = await db.fetchNextGenCollectionTraits(id);
  const uniqueKeys: string[] = [];
  result.forEach((r: any) => {
    if (!uniqueKeys.includes(r.trait)) {
      uniqueKeys.push(r.trait);
    }
  });

  const traits: TokenTraitWithCount[] = [];
  uniqueKeys.forEach((key) => {
    const values = result
      .filter((r: any) => r.trait === key)
      .map((r: any) => {
        return {
          key: r.value,
          count: r.count
        };
      });
    const sortedValues = [...values]
      .sort((a: any, b: any) => a.key.localeCompare(b.key))
      .sort((a: any, b: any) => a.count - b.count);
    const trait: TokenTraitWithCount = {
      trait: key,
      values: sortedValues.map((v: TokenValueCount) => v.key),
      value_counts: sortedValues
    };

    traits.push(trait);
  });
  const sortedTraits = traits
    .sort((a, b) => a.trait.localeCompare(b.trait))
    .sort((a, b) => b.values.length - a.values.length);
  return sortedTraits;
}

export async function handleGetNextgenCollectionUltimateTraitSet(
  req: GetNextgenCollectionUltimateTraitSetRequest
): Promise<GetNextgenCollectionUltimateTraitSetResponse> {
  const id: number = collectionIdOf(req);
  const traits = rawQueryOf(req).trait;

  if (!traits) {
    throw new BadRequestException('Traits must be supplied.');
  }

  const pageSize = getPageSize(req);
  const page = getPage(req);

  return (await db.fetchNextGenCollectionTraitSetsUltimate(
    id,
    traits,
    pageSize,
    page
  )) as unknown as GetNextgenCollectionUltimateTraitSetResponse;
}

export async function handleGetNextgenCollectionTraitSets(
  req: GetNextgenCollectionTraitSetsRequest
): Promise<GetNextgenCollectionTraitSetsResponse> {
  const id: number = collectionIdOf(req);
  const trait: string = req.params.trait;

  const pageSize = getPageSize(req);
  const page = getPage(req);
  const rawSearch = rawQueryOf(req).search;
  let search: string | undefined;
  if (typeof rawSearch === 'string') {
    search = rawSearch;
  } else if (rawSearch !== undefined) {
    // A repeated or nested search has always failed in the ENS lookup with
    // a 500. Fail the same way before the lookup.
    throw new TypeError('search must be a single value');
  }

  return (await db.fetchNextGenCollectionTraitSets(
    id,
    trait,
    pageSize,
    page,
    // Undefined when absent, as before; the lookup treats it as no search.
    search as string
  )) as unknown as GetNextgenCollectionTraitSetsResponse;
}

export async function handleGetNextgenTokenTdh(
  req: GetNextgenTokenTdhRequest
): Promise<GetNextgenTokenTdhResponse> {
  const query = rawQueryOf(req);
  const pageSize = getPageSize(req);
  const page = getPage(req);

  const consolidationKeys = query.consolidation_key;
  const tokenIds = query.token_id;

  logger.info(`[FETCHING TOKEN TDH]`);

  return (await db.fetchNextGenTokenTDH(
    consolidationKeys,
    tokenIds,
    pageSize,
    page
  )) as unknown as GetNextgenTokenTdhResponse;
}
