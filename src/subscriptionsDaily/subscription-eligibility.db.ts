import {
  CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE,
  MEMES_CONTRACT,
  MEMES_SEASONS_TABLE,
  NFT_OWNERS_CONSOLIDATION_TABLE,
  NFT_OWNERS_SYNC_STATE_TABLE,
  NULL_ADDRESS,
  TRANSACTIONS_TABLE,
  TRANSFER_RECONCILIATIONS_TABLE
} from '@/constants';
import { DbPoolName, DbQueryOptions } from '@/db-query.options';
import { inSequence } from '@/db/in-sequence';
import {
  dateFromMintNumber,
  getMintNumberForMintDate,
  getSeasonIndexForDate,
  getSeasonStartDate,
  nextMintDateOnOrAfter,
  startOfUtcDay
} from '@/memes-calendar/calendar';
import { sqlExecutor, SqlExecutor } from '@/sql-executor';
import {
  MINIMUM_SUBSCRIPTION_ELIGIBILITY,
  normalizeSubscriptionEligibility
} from './subscription-eligibility';

export const SUBSCRIPTION_OPENING_CARDS = 3;
const ELIGIBILITY_KEYS_CHUNK_SIZE = 5000;
const PRIMARY = { forcePool: DbPoolName.WRITE };

interface IndexedSeason {
  readonly id: number;
  readonly start_index: number;
  readonly end_index: number;
  readonly count: number;
}

export interface SubscriptionEligibilityBasis {
  readonly seasonId: number | null;
  readonly openingCards?: CardRange;
  readonly verifySeason?: CardRange & { readonly targetTokenId: number };
}

interface CardRange {
  readonly first: number;
  readonly last: number;
  readonly count: number;
}

interface SubscriptionRolloverForecast {
  readonly firstTokenId: number;
  readonly lastTokenId: number;
  /** Zero only for the preview while the preceding season’s final mint is outstanding. */
  readonly nextCardPosition: number;
  readonly previousSeasonEligibility: number;
  readonly currentSeasonEligibility: number | null;
}

interface SubscriptionEligibilityForecast {
  readonly nextEligibility: number;
  readonly rollover?: SubscriptionRolloverForecast;
}

export function getRolloverCardEligibility(
  tokenId: number,
  rollover: SubscriptionRolloverForecast | undefined
) {
  if (!rollover || tokenId < rollover.firstTokenId) return undefined;
  const position = tokenId - rollover.firstTokenId + 1;
  if (position <= SUBSCRIPTION_OPENING_CARDS) {
    return {
      count: rollover.previousSeasonEligibility,
      estimated: rollover.nextCardPosition === 0
    };
  }
  if (
    rollover.nextCardPosition <= SUBSCRIPTION_OPENING_CARDS &&
    tokenId <= rollover.lastTokenId
  ) {
    return { count: rollover.currentSeasonEligibility, estimated: true };
  }
  return undefined;
}

export function getSubscriptionCardCounts(
  tokenId: number,
  { nextEligibility, rollover }: SubscriptionEligibilityForecast
) {
  const defaultCount =
    getRolloverCardEligibility(tokenId, rollover)?.count ?? nextEligibility;
  return {
    defaultCount,
    // A projection can grow before cutoff. Keep the existing request range
    // and also allow a request for editions the target card already projects.
    requestLimit: Math.max(nextEligibility, defaultCount)
  };
}

async function loadSeasons(db: SqlExecutor, options?: DbQueryOptions) {
  return db.execute<IndexedSeason>(
    `SELECT id, start_index, end_index, \`count\` FROM ${MEMES_SEASONS_TABLE}
     ORDER BY id DESC LIMIT 2`,
    undefined,
    options
  );
}

function selectBasis(
  latest: IndexedSeason,
  previous?: IndexedSeason
): SubscriptionEligibilityBasis {
  const count = Number(latest.count);
  // The index creates a season row from its first released card. Before
  // that, the preceding season is still the newest row.
  if (count > 0 && count < SUBSCRIPTION_OPENING_CARDS) {
    return { seasonId: previous ? Number(previous.id) : null };
  }
  if (count === SUBSCRIPTION_OPENING_CARDS) {
    return {
      seasonId: Number(latest.id),
      openingCards: {
        first: Number(latest.start_index),
        last: Number(latest.end_index),
        count
      }
    };
  }
  return { seasonId: Number(latest.id) };
}

/** Use the next release's basis for estimates, which may lag the owner index. */
export async function fetchSubscriptionEligibilityBasis(
  db: SqlExecutor,
  options?: DbQueryOptions
): Promise<SubscriptionEligibilityBasis | null> {
  const [latest, previous] = await loadSeasons(db, options);
  return latest ? selectBasis(latest, previous) : null;
}

/** Resolve and check the basis before either daily list path can publish. */
export async function fetchDailySubscriptionEligibilityBasis(
  tokenId: number
): Promise<SubscriptionEligibilityBasis> {
  const [latest, previous] = await loadSeasons(sqlExecutor, PRIMARY);
  if (!latest && tokenId === 1) return { seasonId: null };
  if (
    !latest ||
    Number(latest.end_index) + 1 !== tokenId ||
    (Number(latest.count) <= SUBSCRIPTION_OPENING_CARDS &&
      tokenId - Number(latest.start_index) !== Number(latest.count))
  ) {
    throw new Error(
      `Meme season index is not ready for subscription list #${tokenId}`
    );
  }

  const basis = selectBasis(latest, previous);
  if (basis.openingCards) {
    await assertOwnershipReady(sqlExecutor, tokenId, basis.openingCards);
    return basis;
  }
  // Only the daily list verifies cached totals. The previous season is
  // still the basis when the new season already has one or two cards.
  const season = basis.seasonId === Number(latest.id) ? latest : previous;
  if (!season) return basis;
  return {
    ...basis,
    verifySeason: {
      targetTokenId: tokenId,
      first: Number(season.start_index),
      last: Number(season.end_index),
      count: Number(season.count)
    }
  };
}

async function assertOwnershipReady(
  db: SqlExecutor,
  tokenId: number,
  cards: CardRange
): Promise<void> {
  const { ready, indexedCards, mintBlock, ownerBlock, pendingMintOwner } =
    await loadOwnership(db, cards, PRIMARY);
  if (!ready) {
    const label = cards.count === 1 ? `card #${cards.last}` : 'opening cards';
    throw new Error(
      `Meme ownership index is not ready for subscription list #${tokenId} (indexed ${label} ${indexedCards}/${cards.count}, latest mint block ${mintBlock}, owner block ${ownerBlock}, pending mint owner ${pendingMintOwner})`
    );
  }
}

async function loadOwnership(
  db: SqlExecutor,
  { first, last, count }: CardRange,
  options?: DbQueryOptions
) {
  // The owner loop commits its consolidated holdings before advancing the
  // checkpoint. It also queues late transfers below the checkpoint for replay.
  const snapshot = await db.oneOrNull<OwnershipSnapshot>(
    `SELECT COUNT(DISTINCT mint.token_id) AS indexed_cards,
            MAX(mint.block) AS mint_block, MAX(pending.wallet IS NOT NULL) AS pending_mint_owner,
            (SELECT block_reference FROM ${NFT_OWNERS_SYNC_STATE_TABLE} WHERE id = 1) AS owner_block
       FROM ${TRANSACTIONS_TABLE} mint
       LEFT JOIN ${TRANSFER_RECONCILIATIONS_TABLE} pending
         ON pending.consumer = 'owners' AND pending.wallet = mint.to_address
      WHERE mint.contract = :contract AND mint.token_id BETWEEN :first AND :last
        AND mint.from_address = :zeroAddress AND mint.token_count > 0`,
    { first, last, contract: MEMES_CONTRACT, zeroAddress: NULL_ADDRESS },
    options
  );
  const indexedCards = Number(snapshot?.indexed_cards ?? 0);
  const mintBlock = Number(snapshot?.mint_block ?? 0);
  const ownerBlock = Number(snapshot?.owner_block ?? 0);
  const pendingMintOwner = Number(snapshot?.pending_mint_owner ?? 0) > 0;
  const ready =
    indexedCards === count &&
    mintBlock > 0 &&
    ownerBlock >= mintBlock &&
    !pendingMintOwner;
  return { indexedCards, mintBlock, ownerBlock, pendingMintOwner, ready };
}

interface OwnershipSnapshot {
  readonly indexed_cards: number | string;
  readonly mint_block: number | string | null;
  readonly owner_block: number | string | null;
  readonly pending_mint_owner: number | string | boolean | null;
}

export async function fetchSubscriptionEligibility(
  consolidationKey: string
): Promise<number> {
  const eligibility = await fetchSubscriptionEligibilityForKeys([
    consolidationKey
  ]);
  return (
    eligibility.get(consolidationKey.toLowerCase()) ??
    MINIMUM_SUBSCRIPTION_ELIGIBILITY
  );
}

async function readProfileEligibility(
  key: string,
  basis: SubscriptionEligibilityBasis | null,
  options?: DbQueryOptions
): Promise<number> {
  const eligibility = await fetchSubscriptionSets(
    sqlExecutor,
    [key],
    basis,
    options
  );
  return eligibility.get(key) ?? MINIMUM_SUBSCRIPTION_ELIGIBILITY;
}

function startsScheduledSeason(tokenId: number, mintDate: Date): boolean {
  const seasonStart = getSeasonStartDate(getSeasonIndexForDate(mintDate));
  return (
    tokenId === getMintNumberForMintDate(nextMintDateOnOrAfter(seasonStart))
  );
}

function lastScheduledTokenInSeason(firstTokenId: number): number {
  const season = getSeasonIndexForDate(dateFromMintNumber(firstTokenId));
  const nextSeasonStart = getSeasonStartDate(season + 1);
  return getMintNumberForMintDate(nextMintDateOnOrAfter(nextSeasonStart)) - 1;
}

function scheduledRollover(
  nextTokenId: number,
  nextEligibility: number
): SubscriptionRolloverForecast | undefined {
  const mintDate = dateFromMintNumber(nextTokenId);
  let firstTokenId = nextTokenId;
  if (!startsScheduledSeason(nextTokenId, mintDate)) {
    // Upcoming Drops shows next season from 00:00 UTC on the last mint
    // day. Keep settings and the closing card on their existing basis.
    if (+startOfUtcDay(mintDate) !== +startOfUtcDay(new Date())) return;
    firstTokenId++;
    if (!startsScheduledSeason(firstTokenId, dateFromMintNumber(firstTokenId)))
      return;
  }
  return {
    firstTokenId,
    lastTokenId: lastScheduledTokenInSeason(firstTokenId),
    nextCardPosition: firstTokenId === nextTokenId ? 1 : 0,
    previousSeasonEligibility: nextEligibility,
    currentSeasonEligibility: null
  };
}

async function projectOpeningEligibility(
  key: string,
  seasonId: number,
  openingCards: CardRange,
  options?: DbQueryOptions
): Promise<number | null> {
  if (openingCards.count === 0) return null;

  // Keep the last complete projection if the season index advances before
  // the mint transactions or consolidated ownership for the newest card.
  const { ready } = await loadOwnership(sqlExecutor, openingCards, options);
  if (ready) {
    return readProfileEligibility(key, { seasonId, openingCards }, options);
  }
  return projectOpeningEligibility(
    key,
    seasonId,
    {
      first: openingCards.first,
      last: openingCards.last - 1,
      count: openingCards.count - 1
    },
    options
  );
}

export async function fetchSubscriptionEligibilityForecast(
  consolidationKey: string,
  options?: DbQueryOptions
): Promise<SubscriptionEligibilityForecast> {
  const key = consolidationKey.toLowerCase();
  const [latest, previous] = await loadSeasons(sqlExecutor, options);
  if (!latest) return { nextEligibility: MINIMUM_SUBSCRIPTION_ELIGIBILITY };

  const basis = selectBasis(latest, previous);
  const nextTokenId = Number(latest.end_index) + 1;
  const indexedCount = Number(latest.count);
  if (indexedCount < 1 || indexedCount > SUBSCRIPTION_OPENING_CARDS) {
    const nextEligibility = await readProfileEligibility(key, basis, options);
    if (indexedCount < 1) return { nextEligibility };
    const rollover = scheduledRollover(nextTokenId, nextEligibility);
    return rollover ? { nextEligibility, rollover } : { nextEligibility };
  }

  const firstTokenId = Number(latest.start_index);
  const readPrevious = () =>
    readProfileEligibility(key, { seasonId: previous?.id ?? null }, options);
  const readCurrent = () =>
    projectOpeningEligibility(
      key,
      Number(latest.id),
      {
        first: firstTokenId,
        last: firstTokenId + indexedCount - 1,
        count: indexedCount
      },
      options
    );
  const [previousSeasonEligibility, currentSeasonEligibility] =
    options?.wrappedConnection
      ? await inSequence([readPrevious, readCurrent])
      : await Promise.all([readPrevious(), readCurrent()]);
  return {
    nextEligibility:
      indexedCount < SUBSCRIPTION_OPENING_CARDS
        ? previousSeasonEligibility
        : (currentSeasonEligibility ?? MINIMUM_SUBSCRIPTION_ELIGIBILITY),
    rollover: {
      firstTokenId,
      lastTokenId: lastScheduledTokenInSeason(firstTokenId),
      nextCardPosition: indexedCount + 1,
      previousSeasonEligibility,
      currentSeasonEligibility
    }
  };
}

export async function fetchSubscriptionEligibilityForKeys(
  keys: readonly string[],
  options?: DbQueryOptions,
  basis?: SubscriptionEligibilityBasis
): Promise<Map<string, number>> {
  const distinct = Array.from(
    new Set(keys.filter(Boolean).map((key) => key.toLowerCase()))
  );
  if (!distinct.length) return new Map();
  const selected =
    basis ?? (await fetchSubscriptionEligibilityBasis(sqlExecutor, options));
  return fetchSubscriptionSets(sqlExecutor, distinct, selected, options);
}

export async function fetchSubscriptionSets(
  db: SqlExecutor,
  distinctKeys: readonly string[],
  basis: SubscriptionEligibilityBasis | null,
  options?: DbQueryOptions
): Promise<Map<string, number>> {
  const eligibility = new Map(
    distinctKeys.map((key) => [key, MINIMUM_SUBSCRIPTION_ELIGIBILITY])
  );
  if (basis?.seasonId == null) return eligibility;

  const { openingCards, seasonId, verifySeason } = basis;
  const suspect: string[] = [];
  for (let i = 0; i < distinctKeys.length; i += ELIGIBILITY_KEYS_CHUNK_SIZE) {
    const chunk = distinctKeys.slice(i, i + ELIGIBILITY_KEYS_CHUNK_SIZE);
    // Card 4 always uses per-card holdings. For other daily lists only
    // recheck accounts claiming multiple sets without all distinct cards.
    if (openingCards) {
      await readCompleteSets(db, chunk, openingCards, eligibility, options);
      continue;
    }
    const rows = await db.execute<
      EligibilityRow & { unique_cards: number | string }
    >(
      `SELECT consolidation_key, sets, \`unique\` AS unique_cards
       FROM ${CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE}
       WHERE consolidation_key IN (:chunk) AND season = :seasonId`,
      { seasonId, chunk },
      options
    );
    for (const row of rows) {
      const key = row.consolidation_key.toLowerCase();
      const sets = normalizeSubscriptionEligibility(row.sets);
      if (
        verifySeason &&
        sets > MINIMUM_SUBSCRIPTION_ELIGIBILITY &&
        Number(row.unique_cards) !== verifySeason.count
      ) {
        suspect.push(key);
      } else {
        eligibility.set(key, sets);
      }
    }
  }
  if (verifySeason && suspect.length) {
    // Missing holdings are meaningful only after the owner loop has caught
    // up with the last card of the season used for this list.
    const { last, targetTokenId } = verifySeason;
    await assertOwnershipReady(db, targetTokenId, {
      first: last,
      last,
      count: 1
    });
    for (let i = 0; i < suspect.length; i += ELIGIBILITY_KEYS_CHUNK_SIZE) {
      const chunk = suspect.slice(i, i + ELIGIBILITY_KEYS_CHUNK_SIZE);
      await readCompleteSets(db, chunk, verifySeason, eligibility, options);
    }
  }
  return eligibility;
}

// Keys missing any card keep the minimum assigned when the map was created.
async function readCompleteSets(
  db: SqlExecutor,
  chunk: readonly string[],
  cards: CardRange,
  eligibility: Map<string, number>,
  options?: DbQueryOptions
): Promise<void> {
  // The primary key starts with token_id. Exact IDs let MySQL include
  // contract and consolidation_key in the index lookup for sparse batches.
  const tokenIds = Array.from(
    { length: cards.last - cards.first + 1 },
    (_, index) => cards.first + index
  );
  const rows = await db.execute<EligibilityRow>(
    `SELECT consolidation_key, MIN(balance) AS sets
       FROM ${NFT_OWNERS_CONSOLIDATION_TABLE}
       WHERE contract = :contract AND token_id IN (:tokenIds)
         AND consolidation_key IN (:chunk) AND balance > 0
       GROUP BY consolidation_key HAVING COUNT(*) = :cardCount`,
    {
      tokenIds,
      contract: MEMES_CONTRACT,
      cardCount: cards.count,
      chunk
    },
    options
  );
  for (const row of rows) {
    eligibility.set(
      row.consolidation_key.toLowerCase(),
      normalizeSubscriptionEligibility(row.sets)
    );
  }
}

interface EligibilityRow {
  readonly consolidation_key: string;
  readonly sets: number | string;
}
