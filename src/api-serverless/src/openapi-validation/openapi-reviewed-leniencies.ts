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

/** `page_size` above the spec's maximum, clamped by `getPageSize`. */
function clampedPageSize(
  operationId: string,
  ceiling: number,
  handlerFile: string
): ReviewedLeniency {
  return {
    operationId,
    location: 'query',
    path: '/page_size',
    keyword: 'maximum',
    reason: `Clamped to ${ceiling} by getPageSize (page-request.ts normalizePageSize) in ${handlerFile}.`
  };
}

/** A query value outside the spec's enum, replaced by a fallback. */
function enumFallback(
  operationId: string,
  parameter: string,
  reason: string
): ReviewedLeniency {
  return {
    operationId,
    location: 'query',
    path: `/${parameter}`,
    keyword: 'enum',
    reason
  };
}

const SORT_DIRECTION_FALLBACK =
  'resolveSortDirection (api-helpers.ts) takes asc or desc in any case and reads anything else as DESC, the default.';

/**
 * Add an entry only after reading the handler: the code must bound or replace
 * the value itself, so the request behaves like one the spec allows.
 */
export const REVIEWED_LENIENCIES: ReadonlyArray<ReviewedLeniency> = [
  clampedPageSize('getTransactions', 50, 'chain-data.handlers.ts'),
  enumFallback(
    'getTransactions',
    'filter',
    'An unlisted filter is ignored (no type filter), as the spec says: chain-data.handlers.ts matches TRANSACTION_FILTERS exactly, else null.'
  ),
  clampedPageSize('getNfts', 101, 'nfts.handlers.ts'),
  enumFallback('getNfts', 'sort_direction', SORT_DIRECTION_FALLBACK),
  clampedPageSize(
    'getMemesExtendedData',
    101,
    'memes-extended-data.handlers.ts'
  ),
  enumFallback(
    'getMemesExtendedData',
    'sort',
    'An unlisted sort falls back to age, as the spec says (memes-extended-data.handlers.ts).'
  ),
  enumFallback(
    'getMemesExtendedData',
    'sort_direction',
    SORT_DIRECTION_FALLBACK
  ),
  clampedPageSize('getWalletDelegations', 50, 'delegations.handlers.ts'),
  clampedPageSize('getDelegations', 50, 'delegations.handlers.ts'),
  clampedPageSize('getGradients', 101, 'nft-lists.handlers.ts'),
  enumFallback(
    'getGradients',
    'sort',
    'An unlisted sort falls back to id, as the spec says (nft-lists.handlers.ts).'
  ),
  enumFallback(
    'getDropsOfWave',
    'search_strategy',
    'enums.resolve takes the listed values in any case and anything else falls back to FIND_OLDER, the default (wave-drops-feed.handler.ts).'
  ),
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
  clampedPageSize('getGlobalTdhHistory', 250, 'chain-data.handlers.ts'),
  clampedPageSize(
    'getNextgenAllowlist',
    250,
    'nextgen-merkle-reads.handlers.ts'
  ),
  clampedPageSize('getNextgenCollections', 50, 'nextgen-reads.handlers.ts'),
  clampedPageSize('getRoyaltiesUploads', 50, 'royalties.handlers.ts'),
  {
    operationId: 'getNonce',
    location: 'query',
    path: '/short_nonce',
    keyword: 'type',
    reason:
      'Joi.boolean() takes true or false in any letter case, such as True or FALSE (legacy-auth.handlers.ts NonceQueryRequestSchema); the validator reads only the lowercase forms as booleans. Any other value is refused with 400.'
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
