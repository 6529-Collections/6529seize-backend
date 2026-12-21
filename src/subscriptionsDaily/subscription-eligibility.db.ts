import {
  CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE,
  MEMES_CONTRACT,
  MEMES_SEASONS_TABLE,
  NFT_OWNERS_CONSOLIDATION_TABLE,
  NFT_OWNERS_SYNC_STATE_TABLE,
  NULL_ADDRESS,
  TRANSACTIONS_TABLE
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
  normalizeSubscriptionEligibility,
  SUBSCRIPTION_OPENING_CARDS,
  SubscriptionEligibilityForecast
} from './subscription-eligibility';

export {
  SUBSCRIPTION_OPENING_CARDS,
  getRolloverCardEligibility,
  getSubscriptionCardCounts,
  type SubscriptionEligibilityForecast
} from './subscription-eligibility';
const ELIGIBILITY_KEYS_CHUNK_SIZE = 5000;
// Larger key lists combined with multiple token IDs can exhaust MySQL's range
// optimizer memory and turn a few cards into a full holdings table scan.
const MAX_FILTERED_HOLDINGS_KEYS = 1000;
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
  readonly verifySeason?: SeasonVerification;
}

interface CardRange {
  readonly first: number;
  readonly last: number;
  readonly count: number;
}

interface SeasonVerification extends CardRange {
  readonly ready: () => Promise<boolean>;
}

// Before card 1, the closing season is still the newest indexed season.
// Once card 3 is indexed, card 4 uses the opening holdings in both paths.
async function selectSeasons(db: SqlExecutor, options?: DbQueryOptions) {
  const [latest, previous] = await db.execute<IndexedSeason>(
    `SELECT id, start_index, end_index, \`count\` FROM ${MEMES_SEASONS_TABLE}
     ORDER BY id DESC LIMIT 2`,
    undefined,
    options
  );
  const count = Number(latest?.count);
  const opening =
    latest && count > 0 && count <= SUBSCRIPTION_OPENING_CARDS
      ? seasonRange(latest)
      : undefined;
  return {
    latest,
    totals: opening ? previous : latest,
    opening,
    useOpening: count === SUBSCRIPTION_OPENING_CARDS
  };
}

function seasonRange(season: IndexedSeason): CardRange {
  return {
    first: Number(season.start_index),
    last: Number(season.end_index),
    count: Number(season.count)
  };
}

// Only inconsistent multi-set totals need the last card's checkpoint.
// Share the decision across batches and writers for this read or list.
function seasonTotals(
  db: SqlExecutor,
  season: IndexedSeason | undefined,
  options?: DbQueryOptions,
  dailyToken?: number
): SubscriptionEligibilityBasis {
  if (!season) return { seasonId: null };
  const cards = seasonRange(season);
  let ready: Promise<boolean> | undefined;
  return {
    seasonId: Number(season.id),
    verifySeason: {
      ...cards,
      ready: () => {
        ready ??= indexedPrefix(
          db,
          { first: cards.last, last: cards.last, count: 1 },
          options,
          dailyToken
        ).then((count) => count === 1);
        return ready;
      }
    }
  };
}

export async function fetchDailySubscriptionEligibilityBasis(
  tokenId: number
): Promise<SubscriptionEligibilityBasis> {
  const { latest, totals, opening, useOpening } = await selectSeasons(
    sqlExecutor,
    PRIMARY
  );
  if (!latest && tokenId === 1) return { seasonId: null };
  if (
    !latest ||
    Number(latest.end_index) + 1 !== tokenId ||
    (opening && tokenId - opening.first !== opening.count)
  ) {
    throw new Error(
      `Meme season index is not ready for subscription list #${tokenId}`
    );
  }
  if (!useOpening || !opening)
    return seasonTotals(sqlExecutor, totals, PRIMARY, tokenId);
  await indexedPrefix(sqlExecutor, opening, PRIMARY, tokenId);
  return { seasonId: Number(latest.id), openingCards: opening };
}

// A wallet can have unrelated transfers queued after a mint. Only the mint
// blocks for these cards and the consolidated ownership checkpoint matter.
async function indexedPrefix(
  db: SqlExecutor,
  { first, last, count }: CardRange,
  options?: DbQueryOptions,
  dailyToken?: number
): Promise<number> {
  const rows = await db.execute<{
    token_id: number;
    mint_block: number;
    owner_block: number | null;
  }>(
    `SELECT mint.token_id, MAX(mint.block) AS mint_block,
            (SELECT block_reference FROM ${NFT_OWNERS_SYNC_STATE_TABLE} WHERE id = 1) AS owner_block
       FROM ${TRANSACTIONS_TABLE} mint
      WHERE mint.contract = :contract AND mint.token_id BETWEEN :first AND :last
        AND mint.from_address = :zeroAddress AND mint.token_count > 0
      GROUP BY mint.token_id ORDER BY mint.token_id`,
    { first, last, contract: MEMES_CONTRACT, zeroAddress: NULL_ADDRESS },
    options
  );
  const ownerBlock = Number(rows[0]?.owner_block ?? 0);
  let ready = 0;
  for (const row of rows) {
    const block = Number(row.mint_block);
    if (
      Number(row.token_id) !== first + ready ||
      !(block > 0 && block <= ownerBlock)
    )
      break;
    ready++;
  }
  if (dailyToken !== undefined && ready !== count) {
    const label = count === 1 ? `card #${last}` : 'opening cards';
    const mintBlock = Math.max(0, ...rows.map((row) => Number(row.mint_block)));
    throw new Error(
      `Meme ownership index is not ready for subscription list #${dailyToken} (indexed ${label} ${rows.length}/${count}, latest mint block ${mintBlock}, owner block ${ownerBlock})`
    );
  }
  return ready;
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

function forecastWindow(latest: IndexedSeason | undefined) {
  if (!latest || Number(latest.count) < 1) return;
  if (Number(latest.count) <= SUBSCRIPTION_OPENING_CARDS) {
    const firstTokenId = Number(latest.start_index);
    return {
      firstTokenId,
      lastTokenId: lastScheduledTokenInSeason(firstTokenId),
      nextCardPosition: Number(latest.count) + 1
    };
  }
  const nextTokenId = Number(latest.end_index) + 1;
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
    nextCardPosition: firstTokenId === nextTokenId ? 1 : 0
  };
}

// The coverage repository shares this context across all account batches.
export async function loadSubscriptionForecastBasis(
  db: SqlExecutor,
  options?: DbQueryOptions
) {
  const { latest, totals, opening, useOpening } = await selectSeasons(
    db,
    options
  );
  if (!latest) return undefined;
  const count = opening ? await indexedPrefix(db, opening, options) : 0;
  const current =
    opening && count > 0
      ? {
          seasonId: Number(latest.id),
          openingCards: {
            first: opening.first,
            last: opening.first + count - 1,
            count
          }
        }
      : null;
  return {
    totals: seasonTotals(db, totals, options),
    current,
    useOpening,
    rollover: forecastWindow(latest),
    openingIncomplete: useOpening && count < SUBSCRIPTION_OPENING_CARDS
  };
}

export async function fetchSubscriptionEligibilityForecast(
  consolidationKey: string,
  options?: DbQueryOptions
): Promise<SubscriptionEligibilityForecast> {
  const key = consolidationKey.toLowerCase();
  const forecasts = await fetchSubscriptionEligibilityForecasts([key], options);
  return (
    forecasts.get(key) ?? { nextEligibility: MINIMUM_SUBSCRIPTION_ELIGIBILITY }
  );
}

// Profiles, quantity validation and the public report use the same two
// groups. Read each group in batches regardless of the number of future drops.
export async function fetchSubscriptionEligibilityForecasts(
  consolidationKeys: readonly string[],
  options?: DbQueryOptions
): Promise<Map<string, SubscriptionEligibilityForecast>> {
  const keys = distinctKeysOf(consolidationKeys);
  if (!keys.length) return new Map();

  const basis = await loadSubscriptionForecastBasis(sqlExecutor, options);
  return readSubscriptionEligibilityForecasts(
    sqlExecutor,
    keys,
    basis,
    options
  );
}

export async function readSubscriptionEligibilityForecasts(
  db: SqlExecutor,
  keys: readonly string[],
  basis: Awaited<ReturnType<typeof loadSubscriptionForecastBasis>>,
  options?: DbQueryOptions
): Promise<Map<string, SubscriptionEligibilityForecast>> {
  const forecasts = new Map<string, SubscriptionEligibilityForecast>();
  const readSeason = () =>
    readSubscriptionSets(db, keys, basis?.totals ?? null, options);
  const readOpening = async () =>
    basis?.current
      ? (await readSubscriptionSets(db, keys, basis.current, options)).counts
      : null;
  const [totals, current] = options?.wrappedConnection
    ? await inSequence([readSeason, readOpening])
    : await Promise.all([readSeason(), readOpening()]);

  const rollover = basis?.rollover;
  totals.counts.forEach((previousSeasonEligibility, key) => {
    if (!basis || !rollover) {
      forecasts.set(key, { nextEligibility: previousSeasonEligibility });
      return;
    }
    const currentSeasonEligibility = current?.get(key) ?? null;
    forecasts.set(key, {
      nextEligibility: basis.useOpening
        ? (currentSeasonEligibility ?? MINIMUM_SUBSCRIPTION_ELIGIBILITY)
        : previousSeasonEligibility,
      rollover: {
        ...rollover,
        openingIncomplete: basis.openingIncomplete,
        previousSeasonEligibility,
        previousSeasonEstimated: totals.unverified?.has(key),
        currentSeasonEligibility
      }
    });
  });
  return forecasts;
}

function distinctKeysOf(keys: readonly string[]): string[] {
  return Array.from(
    new Set(keys.filter(Boolean).map((key) => key.toLowerCase()))
  );
}

export async function fetchSubscriptionEligibilityForKeys(
  keys: readonly string[],
  options: DbQueryOptions,
  basis: SubscriptionEligibilityBasis
): Promise<Map<string, number>> {
  const distinct = distinctKeysOf(keys);
  if (!distinct.length) return new Map();
  return (await readSubscriptionSets(sqlExecutor, distinct, basis, options))
    .counts;
}

async function readSubscriptionSets(
  db: SqlExecutor,
  distinctKeys: readonly string[],
  basis: SubscriptionEligibilityBasis | null,
  options?: DbQueryOptions
): Promise<{ counts: Map<string, number>; unverified?: Set<string> }> {
  const eligibility = new Map(
    distinctKeys.map((key) => [key, MINIMUM_SUBSCRIPTION_ELIGIBILITY])
  );
  if (basis?.seasonId == null) return { counts: eligibility };

  const { openingCards, seasonId, verifySeason } = basis;
  if (openingCards) {
    await readCompleteSets(
      db,
      distinctKeys,
      openingCards,
      eligibility,
      options
    );
    return { counts: eligibility };
  }

  const suspect: string[] = [];
  for (let i = 0; i < distinctKeys.length; i += ELIGIBILITY_KEYS_CHUNK_SIZE) {
    const chunk = distinctKeys.slice(i, i + ELIGIBILITY_KEYS_CHUNK_SIZE);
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
      eligibility.set(key, sets);
      if (
        verifySeason &&
        sets > MINIMUM_SUBSCRIPTION_ELIGIBILITY &&
        Number(row.unique_cards) !== verifySeason.count
      ) {
        suspect.push(key);
      }
    }
  }
  if (!verifySeason || !suspect.length) return { counts: eligibility };

  return recheckSeasonTotals(db, suspect, verifySeason, eligibility, options);
}

async function recheckSeasonTotals(
  db: SqlExecutor,
  suspect: string[],
  verifySeason: SeasonVerification,
  eligibility: Map<string, number>,
  options?: DbQueryOptions
): Promise<{ counts: Map<string, number>; unverified?: Set<string> }> {
  // During indexing a gap may still be temporary. Keep the last estimate
  // until the owner's holdings can distinguish a skipped card from a delay.
  if (!(await verifySeason.ready()))
    return { counts: eligibility, unverified: new Set(suspect) };
  for (const key of suspect) {
    eligibility.set(key, MINIMUM_SUBSCRIPTION_ELIGIBILITY);
  }
  await readCompleteSets(db, suspect, verifySeason, eligibility, options);
  return { counts: eligibility };
}

// Keys missing any card keep the minimum assigned when the map was created.
async function readCompleteSets(
  db: SqlExecutor,
  keys: readonly string[],
  cards: CardRange,
  eligibility: Map<string, number>,
  options?: DbQueryOptions
): Promise<void> {
  // Keep the primary-key lookup for small requests. For large requests,
  // aggregate the target cards once and apply the key filter here.
  const requested =
    keys.length > MAX_FILTERED_HOLDINGS_KEYS ? new Set(keys) : null;
  const tokenIds = Array.from(
    { length: cards.last - cards.first + 1 },
    (_, index) => cards.first + index
  );
  const rows = await db.execute<EligibilityRow>(
    `SELECT consolidation_key, MIN(balance) AS sets
       FROM ${NFT_OWNERS_CONSOLIDATION_TABLE}
       WHERE contract = :contract AND token_id IN (:tokenIds)
         ${requested ? '' : 'AND consolidation_key IN (:chunk)'} AND balance > 0
       GROUP BY consolidation_key HAVING COUNT(*) = :cardCount`,
    {
      tokenIds,
      contract: MEMES_CONTRACT,
      cardCount: cards.count,
      ...(requested ? {} : { chunk: keys })
    },
    options
  );
  for (const row of rows) {
    const key = row.consolidation_key.toLowerCase();
    if (!requested || requested.has(key)) {
      eligibility.set(key, normalizeSubscriptionEligibility(row.sets));
    }
  }
}

interface EligibilityRow {
  readonly consolidation_key: string;
  readonly sets: number | string;
}
