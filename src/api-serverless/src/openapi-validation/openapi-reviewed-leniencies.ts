// Requests the spec calls invalid and the code accepts on purpose, with a
// fallback of its own (it clamps a page size, or ignores a sort value it does
// not know). They are answered as before; only how they are reported changes:
// `request_invalid_accepted_reviewed` instead of drift, so they never reach
// Sentry. The spec keeps the stricter rule, which is what clients should send.

/**
 * The validator stops at a request's first error, so each reviewed parameter
 * in a request costs one more validation: at most this many per request. No
 * operation may list more parameters than this (a test checks it).
 */
export const MAX_REVIEWED_LENIENCIES = 5;

export interface ReviewedLeniency {
  readonly operationId: string;
  /** Only query parameters: a path parameter has no fallback to fall back to. */
  readonly location: 'query';
  /** The parameter, as the mismatch logs it: `/page_size`. */
  readonly path: string;
  /** The Ajv keyword the value breaks: `maximum`, `minimum`, `enum`. */
  readonly keyword: string;
  /** What the code does instead, and where. */
  readonly reason: string;
}

/**
 * Add an entry only after reading the handler: the code must bound or replace
 * the value itself, so the request behaves like one the spec allows.
 */
export const REVIEWED_LENIENCIES: ReadonlyArray<ReviewedLeniency> = [
  {
    operationId: 'getTransactions',
    location: 'query',
    path: '/page_size',
    keyword: 'maximum',
    reason:
      'Clamped to 50 by getPageSize (page-request.ts normalizePageSize) in chain-data.handlers.ts.'
  },
  {
    operationId: 'getTransactions',
    location: 'query',
    path: '/filter',
    keyword: 'enum',
    reason:
      'An unlisted filter is ignored (no type filter), as the spec says: chain-data.handlers.ts matches TRANSACTION_FILTERS exactly, else null.'
  },
  {
    operationId: 'getNfts',
    location: 'query',
    path: '/page_size',
    keyword: 'maximum',
    reason:
      'Clamped to 101 by getPageSize (page-request.ts normalizePageSize) in nfts.handlers.ts.'
  },
  {
    operationId: 'getNfts',
    location: 'query',
    path: '/sort_direction',
    keyword: 'enum',
    reason:
      'resolveSortDirection (api-helpers.ts) takes asc or desc in any case and reads anything else as DESC, the default.'
  },
  {
    operationId: 'getMemesExtendedData',
    location: 'query',
    path: '/page_size',
    keyword: 'maximum',
    reason:
      'Clamped to 101 by getPageSize (page-request.ts normalizePageSize) in memes-extended-data.handlers.ts.'
  },
  {
    operationId: 'getMemesExtendedData',
    location: 'query',
    path: '/sort',
    keyword: 'enum',
    reason:
      'An unlisted sort falls back to age, as the spec says (memes-extended-data.handlers.ts).'
  },
  {
    operationId: 'getMemesExtendedData',
    location: 'query',
    path: '/sort_direction',
    keyword: 'enum',
    reason:
      'resolveSortDirection (api-helpers.ts) takes asc or desc in any case and reads anything else as DESC, the default.'
  },
  {
    operationId: 'getWalletDelegations',
    location: 'query',
    path: '/page_size',
    keyword: 'maximum',
    reason:
      'Clamped to 50 by getPageSize (page-request.ts normalizePageSize) in delegations.handlers.ts.'
  },
  {
    operationId: 'getDelegations',
    location: 'query',
    path: '/page_size',
    keyword: 'maximum',
    reason:
      'Clamped to 50 by getPageSize (page-request.ts normalizePageSize) in delegations.handlers.ts.'
  },
  {
    operationId: 'getGradients',
    location: 'query',
    path: '/page_size',
    keyword: 'maximum',
    reason:
      'Clamped to 101 by getPageSize (page-request.ts normalizePageSize) in nft-lists.handlers.ts.'
  },
  {
    operationId: 'getGradients',
    location: 'query',
    path: '/sort',
    keyword: 'enum',
    reason:
      'An unlisted sort falls back to id, as the spec says (nft-lists.handlers.ts).'
  },
  {
    operationId: 'getDropsOfWave',
    location: 'query',
    path: '/search_strategy',
    keyword: 'enum',
    reason:
      'enums.resolve takes the listed values in any case and anything else falls back to FIND_OLDER, the default (wave-drops-feed.handler.ts).'
  },
  {
    operationId: 'getDropsOfWave',
    location: 'query',
    path: '/limit',
    keyword: 'maximum',
    reason:
      'A limit of 200 or more is served as 50 (wave-drops-feed.handler.ts).'
  },
  {
    operationId: 'getDropsOfWave',
    location: 'query',
    path: '/limit',
    keyword: 'minimum',
    reason: 'A limit below 1 is served as 50 (wave-drops-feed.handler.ts).'
  },
  {
    operationId: 'getGlobalTdhHistory',
    location: 'query',
    path: '/page_size',
    keyword: 'maximum',
    reason:
      'Clamped to 250 by getPageSize (page-request.ts normalizePageSize) in chain-data.handlers.ts.'
  },
  {
    operationId: 'getNextgenAllowlist',
    location: 'query',
    path: '/page_size',
    keyword: 'maximum',
    reason:
      'Clamped to 250 by getPageSize (page-request.ts normalizePageSize) in nextgen-merkle-reads.handlers.ts.'
  },
  {
    operationId: 'getNextgenCollections',
    location: 'query',
    path: '/page_size',
    keyword: 'maximum',
    reason:
      'Clamped to 50 by getPageSize (page-request.ts normalizePageSize) in nextgen-reads.handlers.ts.'
  },
  {
    operationId: 'getRoyaltiesUploads',
    location: 'query',
    path: '/page_size',
    keyword: 'maximum',
    reason:
      'Clamped to 50 by getPageSize (page-request.ts normalizePageSize) in royalties.handlers.ts.'
  }
];

function leniencyKey(entry: {
  operationId: string;
  location: string;
  path: string;
  keyword: string;
}): string {
  return [entry.operationId, entry.location, entry.path, entry.keyword].join(
    '\u0000'
  );
}

/** For tests: the lookup set for a given list. */
export function reviewedLeniencyKeys(
  entries: ReadonlyArray<ReviewedLeniency>
): ReadonlySet<string> {
  return new Set(entries.map((entry) => leniencyKey(entry)));
}

const reviewedKeys = reviewedLeniencyKeys(REVIEWED_LENIENCIES);

export function isReviewedLeniency(
  operationId: string,
  mismatch: { location: string; path: string; keyword: string },
  reviewed: ReadonlySet<string> = reviewedKeys
): boolean {
  return reviewed.has(
    leniencyKey({
      operationId,
      location: mismatch.location,
      path: mismatch.path,
      keyword: mismatch.keyword
    })
  );
}
