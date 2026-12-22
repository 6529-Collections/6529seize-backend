import { createHash } from 'node:crypto';
import { z } from 'zod';
import { collectingService } from '@/collecting/collecting.service';
import { CollectingWorkBudget } from '@/collecting/collecting-work-budget';
import {
  CollectingAsset,
  CollectingFamily
} from '@/collecting/collecting.types';
import { marketDepthApiDb } from '@/api/market-depth/market-depth-api.db';
import {
  CurrentMarketDepthOrder,
  CurrentMarketDepthSnapshot,
  MAX_MARKET_DEPTH_COLLECTION_ASKS
} from '@/market-depth/market-depth.types';
import {
  describeIndexedMarketListing,
  indexedListingCheckInputs
} from '@/marketplace/provider.opensea';
import {
  MarketDiscoveredOrder,
  MarketValidationError
} from '@/marketplace/provider.types';
import {
  MARKET_ASSET_STANDARDS,
  MARKET_ZERO_ADDRESS
} from '@/marketplace/seaport.registry';
import { discoveredOrderDto } from '@/api/marketplace/marketplace.dto';
import { ApiCollectFamily } from '@/api/generated/models/ApiCollectFamily';
import { ApiCollectPlanningFamily } from '@/api/generated/models/ApiCollectPlanningFamily';
import { ApiCollectTdhListing } from '@/api/generated/models/ApiCollectTdhListing';
import {
  ApiCollectTdhListings,
  ApiCollectTdhListingsStatusEnum
} from '@/api/generated/models/ApiCollectTdhListings';
import {
  decodeMarketCursor,
  encodeMarketCursor
} from '@/api/market-depth/market-depth.validation';
import {
  CustomApiCompliantException,
  TemporarilyUnavailableException
} from '@/exceptions';
import {
  getRedisCacheKeyForPath,
  redisCachedWithRefreshLease,
  redisGet,
  redisSetJson
} from '@/redis';
import { Logger } from '@/logging';
import { Time } from '@/time';

const logger = Logger.get('COLLECT_TDH_LISTINGS');

/** A designed retry: the indexed listing snapshot is being rebuilt. */
export function listingsRefreshing(): TemporarilyUnavailableException {
  return new TemporarilyUnavailableException(
    'Indexed listings are refreshing. Please try again shortly.',
    { code: 'LISTINGS_REFRESHING' }
  );
}

const MAX_INDEXED_ASKS = MAX_MARKET_DEPTH_COLLECTION_ASKS;
const FRESH_MILLIS = 3600000;
const LISTING_CHECKS_TTL = Time.hours(24);
type RankedSnapshot = Omit<ApiCollectTdhListings, 'next'>;
const pendingSnapshots = new Map<CollectingFamily, Promise<RankedSnapshot>>();

/** A signed order's terms, or null when the order cannot be offered. */
type ListingCheck = MarketDiscoveredOrder | null;

const listingCheckFields = new WeakMap<CurrentMarketDepthOrder, string>();

/**
 * Every input of a signed-order check: a changed row is checked afresh. Only
 * the signed order is taken from the stored provider response, whose other
 * fields can differ on every refresh of the books.
 */
function listingCheckField(indexed: CurrentMarketDepthOrder): string {
  const known = listingCheckFields.get(indexed);
  if (known !== undefined) return known;
  const field = [
    indexed.order_id.toLowerCase(),
    indexed.contract.toLowerCase(),
    indexed.token_id ?? '',
    indexed.remaining_quantity,
    createHash('sha256')
      .update(JSON.stringify(indexedListingCheckInputs(indexed.source_data)))
      .digest('hex')
  ].join(':');
  listingCheckFields.set(indexed, field);
  return field;
}

const REMEMBERED_TERMS = [
  'maker',
  'recipient',
  'side',
  'quantity',
  'currency',
  'totalWei',
  'netWei',
  'startTime',
  'endTime'
];
const REMEMBERED_OPTIONAL_TERMS = ['unitTotalWei', 'availableQuantity'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasRememberedFees(order: Record<string, unknown>): boolean {
  return (
    Array.isArray(order.fees) &&
    order.fees.every(
      (fee) =>
        isRecord(fee) &&
        typeof fee.recipient === 'string' &&
        typeof fee.amountWei === 'string'
    )
  );
}

/** A remembered check, or undefined when the entry is not a usable one. */
function rememberedCheck(value: unknown): ListingCheck | undefined {
  if (value === null) return null;
  if (!isRecord(value) || !isRecord(value.identity) || !isRecord(value.asset))
    return undefined;
  const order = value;
  const usable =
    typeof value.identity.orderHash === 'string' &&
    typeof value.identity.protocolAddress === 'string' &&
    REMEMBERED_TERMS.every((term) => typeof order[term] === 'string') &&
    REMEMBERED_OPTIONAL_TERMS.every(
      (term) => order[term] === undefined || typeof order[term] === 'string'
    ) &&
    hasRememberedFees(order);
  return usable ? (value as unknown as MarketDiscoveredOrder) : undefined;
}

/**
 * Signed-order checks keyed by the book row's order hash, token, remaining
 * quantity and stored order data, so a rebuild only checks rows that are new
 * to the books. Status, validity window and catalog rate are still applied on
 * every build.
 */
export class IndexedListingChecks {
  private readonly known = new Map<string, ListingCheck>();
  private readonly computed = new Map<string, ListingCheck>();
  private rememberedCount = 0;

  /** Entries that are not usable checks are left out and checked afresh. */
  constructor(known: Record<string, unknown> = {}) {
    Object.entries(known).forEach(([field, value]) => {
      const check = rememberedCheck(value);
      if (check !== undefined) this.known.set(field, check);
    });
  }

  resolve(
    indexed: CurrentMarketDepthOrder,
    check: () => ListingCheck
  ): ListingCheck {
    const field = listingCheckField(indexed);
    // A null check is a remembered rejection, not a missing entry.
    if (this.known.has(field)) {
      this.rememberedCount++;
      return this.known.get(field) ?? null;
    }
    if (this.computed.has(field)) return this.computed.get(field) ?? null;
    const value = check();
    this.computed.set(field, value);
    return value;
  }

  /** How many rows this build took from memory and how many it checked. */
  counts(): { remembered: number; checked: number } {
    return { remembered: this.rememberedCount, checked: this.computed.size };
  }

  /** The checks of rows still in the books, or null when nothing changed. */
  retained(
    books: CurrentMarketDepthSnapshot[]
  ): Record<string, ListingCheck> | null {
    const live = new Set(
      books.flatMap((book) => book.orders.map(listingCheckField))
    );
    const retained: Record<string, ListingCheck> = {};
    let dropped = false;
    this.known.forEach((value, field) => {
      if (live.has(field)) retained[field] = value;
      else dropped = true;
    });
    this.computed.forEach((value, field) => {
      if (live.has(field)) retained[field] = value;
    });
    return dropped || this.computed.size > 0 ? retained : null;
  }
}

function snapshotStatus(observedAt: string | null, now: number) {
  if (observedAt === null) return ApiCollectTdhListingsStatusEnum.Unavailable;
  return now - new Date(observedAt).getTime() > FRESH_MILLIS
    ? ApiCollectTdhListingsStatusEnum.Stale
    : ApiCollectTdhListingsStatusEnum.Fresh;
}

function considerBestListing(
  bestByAsset: Map<string, ApiCollectTdhListing>,
  listing: ApiCollectTdhListing | null
) {
  if (listing === null) return;
  const prior = bestByAsset.get(listing.asset.asset_key);
  if (!prior || compareTdhListings(listing, prior) < 0)
    bestByAsset.set(listing.asset.asset_key, listing);
}

/** Production TDH accrual rounds the indexed per-copy rate to hundredths. */
export function baseTdhRateHundredths(rate: number | null): bigint | null {
  if (rate === null || !Number.isFinite(rate) || rate <= 0) return null;
  const hundredths = Math.round(rate * 100);
  return Number.isSafeInteger(hundredths) && hundredths > 0
    ? BigInt(hundredths)
    : null;
}

/** Compare wei per full held day's base TDH without converting wei to Number. */
export function compareTdhListings(
  a: ApiCollectTdhListing,
  b: ApiCollectTdhListing
): number {
  const left =
    BigInt(a.purchase_cost_wei) * BigInt(b.base_tdh_per_day_hundredths);
  const right =
    BigInt(b.purchase_cost_wei) * BigInt(a.base_tdh_per_day_hundredths);
  if (left !== right) return left < right ? -1 : 1;
  const costA = BigInt(a.purchase_cost_wei),
    costB = BigInt(b.purchase_cost_wei);
  if (costA !== costB) return costA < costB ? -1 : 1;
  return (
    a.asset.asset_key.localeCompare(b.asset.asset_key) ||
    a.order.identity.order_hash.localeCompare(b.order.identity.order_hash)
  );
}

function signedListing(
  indexed: CurrentMarketDepthOrder,
  asset: CollectingAsset
): ListingCheck {
  const standard = MARKET_ASSET_STANDARDS[asset.contract.toLowerCase()];
  if (!standard) return null;
  try {
    const order = describeIndexedMarketListing(
      indexed.source_data,
      {
        contract: asset.contract.toLowerCase(),
        tokenId: asset.token_id,
        standard
      },
      indexed.remaining_quantity
    );
    if (
      order.identity.orderHash.toLowerCase() !==
        indexed.order_id.toLowerCase() ||
      order.currency !== MARKET_ZERO_ADDRESS ||
      BigInt(order.totalWei) <= BigInt(0)
    )
      return null;
    return order;
  } catch (error) {
    if (!(error instanceof MarketValidationError)) throw error;
    return null;
  }
}

function listingForAsset(
  indexed: CurrentMarketDepthOrder,
  asset: CollectingAsset,
  now: number,
  checks: IndexedListingChecks
): ApiCollectTdhListing | null {
  const rate = baseTdhRateHundredths(asset.hodl_rate);
  if (
    !asset.tdh_eligible ||
    rate === null ||
    indexed.side !== 'ask' ||
    indexed.status !== 'ACTIVE' ||
    indexed.is_private ||
    indexed.scope !== 'token' ||
    indexed.is_executable !== true ||
    indexed.currency_contract !== MARKET_ZERO_ADDRESS ||
    indexed.currency_decimals !== 18 ||
    indexed.source !== 'opensea' ||
    indexed.contract.toLowerCase() !== asset.contract.toLowerCase()
  )
    return null;
  const order = checks.resolve(indexed, () => signedListing(indexed, asset));
  if (
    order === null ||
    Number(order.startTime) * 1000 > now ||
    Number(order.endTime) * 1000 <= now
  )
    return null;
  const quantity = BigInt(order.quantity);
  return {
    asset: { ...asset, family: asset.family as ApiCollectFamily },
    order: discoveredOrderDto(order, asset.asset_key),
    available_quantity: indexed.remaining_quantity,
    purchase_quantity: order.quantity,
    purchase_cost_wei: order.totalWei,
    rate_hundredths: rate.toString(),
    base_tdh_per_day_hundredths: (rate * quantity).toString()
  };
}

export function rankIndexedTdhListings(
  family: CollectingFamily,
  catalogVersion: string,
  assets: CollectingAsset[],
  books: CurrentMarketDepthSnapshot[],
  now = Date.now(),
  budget = new CollectingWorkBudget(8000),
  checks = new IndexedListingChecks()
): RankedSnapshot {
  const byId = new Map(assets.map((asset) => [asset.token_id, asset]));
  const bestByAsset = new Map<string, ApiCollectTdhListing>();
  let evaluated = 0;
  let interrupted = false;
  for (const book of books) {
    for (const indexed of book.orders.slice(0, MAX_INDEXED_ASKS - evaluated)) {
      if (budget.expired()) {
        interrupted = true;
        break;
      }
      evaluated++;
      const asset =
        indexed.token_id === null ? undefined : byId.get(indexed.token_id);
      const listing = asset
        ? listingForAsset(indexed, asset, now, checks)
        : null;
      considerBestListing(bestByAsset, listing);
    }
    if (interrupted) break;
  }
  const entries = Array.from(bestByAsset.values()).sort(compareTdhListings);
  if (interrupted && entries.length === 0) throw listingsRefreshing();
  const oldest = books.length
    ? Math.min(...books.map((book) => book.snapshot.completed_at.getTime()))
    : null;
  const observedAt = oldest === null ? null : new Date(oldest).toISOString();
  const indexedAskCount = books.reduce(
    (sum, book) => sum + book.snapshot.ask_count,
    0
  );
  const snapshotId = createHash('sha256')
    .update(
      JSON.stringify({
        family,
        catalogVersion,
        books: books
          .map((book) => book.snapshot.id)
          .sort((a, b) => a.localeCompare(b)),
        entries
      })
    )
    .digest('hex');
  return {
    entries,
    family: family as ApiCollectPlanningFamily,
    snapshot_id: snapshotId,
    catalog_version: catalogVersion,
    observed_at: observedAt,
    status: snapshotStatus(observedAt, now),
    indexed_ask_count: indexedAskCount,
    evaluated_ask_count: evaluated,
    ranked_nft_count: entries.length,
    coverage_complete:
      !interrupted &&
      books.length > 0 &&
      indexedAskCount <= MAX_INDEXED_ASKS &&
      books.every(
        (book) =>
          book.orders.length === book.snapshot.ask_count &&
          book.orders.length <= MAX_INDEXED_ASKS
      ),
    source: 'OpenSea indexed listings'
  };
}

async function buildSnapshot(
  family: CollectingFamily,
  budget: CollectingWorkBudget
): Promise<RankedSnapshot> {
  const catalog = await budget.waitFor(() => collectingService.getCatalog());
  const assets = catalog.assets.filter((asset) => asset.family === family);
  const contracts = new Set(
    assets.map((asset) => asset.contract.toLowerCase())
  );
  if (contracts.size > 1)
    throw new CustomApiCompliantException(
      503,
      'The collection catalog changed. Refresh before trying again.',
      'CATALOG_CHANGED'
    );
  if (assets.length === 0)
    return rankIndexedTdhListings(family, catalog.version, assets, []);
  const context = {
    contract: assets[0].contract.toLowerCase(),
    token_id: assets[0].token_id,
    collection_id: family === 'pebbles' ? 1 : null
  };
  const [books, checks] = await budget.waitFor(() =>
    Promise.all([
      marketDepthApiDb.getBooks(context, true),
      loadListingChecks(family)
    ])
  );
  try {
    const result = rankIndexedTdhListings(
      family,
      catalog.version,
      assets,
      books,
      Date.now(),
      budget.child(8000, 2000),
      checks
    );
    const { remembered, checked } = checks.counts();
    const version = listingChecksVersion()?.slice(0, 12) ?? 'none';
    logger.info(
      `[TDH LISTING CHECKS] [${family}] [REMEMBERED ${remembered}] [CHECKED ${checked}] [VERSION ${version}]`
    );
    budget.assertAvailable();
    return result;
  } finally {
    // Keep the checks even from an interrupted build: the next one resumes.
    // Awaited because Lambda freezes work left running after the response;
    // the API's fail-fast Redis client bounds the write (500 ms) and it
    // runs only when the books changed since the remembered checks.
    await saveListingChecks(family, checks, books);
  }
}

/**
 * A change to the checking code can change what a check accepts, so
 * remembered checks belong to one version of that code. The API build stamps
 * a fingerprint of it (scripts/tdh-listing-check-fingerprint.cjs), which a
 * deploy that leaves that code alone does not change. A build without the
 * stamp falls back to its commit, so every deploy starts afresh; without
 * either nothing is remembered.
 */
function listingChecksVersion(): string | null {
  return (
    process.env.TDH_LISTING_CHECK_FINGERPRINT || process.env.GIT_COMMIT || null
  );
}

function listingChecksKey(family: CollectingFamily): string | null {
  const version = listingChecksVersion();
  if (version === null) return null;
  return getRedisCacheKeyForPath(
    `collect/tdh-listings/checks/v1/${version}/${family}`
  );
}

async function loadListingChecks(
  family: CollectingFamily
): Promise<IndexedListingChecks> {
  const key = listingChecksKey(family);
  if (key === null) return new IndexedListingChecks();
  try {
    const known = await redisGet<unknown>(key);
    return new IndexedListingChecks(isRecord(known) ? known : {});
  } catch (error) {
    logger.warn(`[TDH LISTING CHECKS UNREADABLE] ${family}`, error);
    return new IndexedListingChecks();
  }
}

async function saveListingChecks(
  family: CollectingFamily,
  checks: IndexedListingChecks,
  books: CurrentMarketDepthSnapshot[]
): Promise<void> {
  const key = listingChecksKey(family);
  const retained = key === null ? null : checks.retained(books);
  if (key === null || retained === null) return;
  try {
    await redisSetJson(key, retained, LISTING_CHECKS_TTL);
  } catch (error) {
    logger.warn(`[TDH LISTING CHECKS NOT SAVED] ${family}`, error);
  }
}

function sharedSnapshot(
  family: CollectingFamily,
  budget: CollectingWorkBudget
): Promise<RankedSnapshot> {
  const existing = pendingSnapshots.get(family);
  if (existing !== undefined) return existing;
  const pending = buildSnapshot(family, budget).finally(() =>
    pendingSnapshots.delete(family)
  );
  pendingSnapshots.set(family, pending);
  return pending;
}

export async function getCollectTdhListings(
  family: CollectingFamily,
  limit: number,
  cursor?: string,
  budget = new CollectingWorkBudget()
): Promise<ApiCollectTdhListings> {
  const snapshot = await budget.waitFor(() =>
    redisCachedWithRefreshLease(
      // The cache and its suffixed lease must share a Redis Cluster hash slot.
      getRedisCacheKeyForPath(`collect/tdh-listings/v2/{${family}}`),
      Time.seconds(60),
      () => sharedSnapshot(family, budget)
    )
  );
  if (snapshot === undefined) throw listingsRefreshing();
  let offset = 0;
  if (cursor) {
    const value = z
      .object({
        family: z.literal(family),
        snapshot_id: z.literal(snapshot.snapshot_id),
        offset: z.number().int().min(0).max(MAX_INDEXED_ASKS)
      })
      .strict()
      .safeParse(decodeMarketCursor(cursor));
    if (!value.success)
      throw new CustomApiCompliantException(
        409,
        'Listings changed. Refresh to see the latest order.',
        'LISTINGS_CHANGED'
      );
    offset = value.data.offset;
  }
  const now = Date.now();
  let end = offset;
  const entries: ApiCollectTdhListing[] = [];
  // Advance over expired cache entries without stranding an empty page before
  // later live listings. Cursor positions still refer to the bound snapshot.
  while (end < snapshot.entries.length && entries.length < limit) {
    const entry = snapshot.entries[end++];
    if (Number(entry.order.end_time) * 1000 > now) entries.push(entry);
  }
  while (
    end < snapshot.entries.length &&
    Number(snapshot.entries[end].order.end_time) * 1000 <= now
  )
    end++;
  budget.assertAvailable();
  return {
    ...snapshot,
    status: snapshotStatus(snapshot.observed_at, now),
    entries,
    next:
      end < snapshot.entries.length
        ? encodeMarketCursor({
            family,
            snapshot_id: snapshot.snapshot_id,
            offset: end
          })
        : null
  };
}
