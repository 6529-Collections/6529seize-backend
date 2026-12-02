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
import { sqlExecutor, SqlExecutor } from '@/sql-executor';
import {
  MINIMUM_SUBSCRIPTION_ELIGIBILITY,
  normalizeSubscriptionEligibility
} from './subscription-eligibility';

const OPENING_CARDS = 3;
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
  readonly openingCards?: { readonly first: number; readonly last: number };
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
  if (count > 0 && count < OPENING_CARDS) {
    return { seasonId: previous ? Number(previous.id) : null };
  }
  if (count === OPENING_CARDS) {
    return {
      seasonId: Number(latest.id),
      openingCards: {
        first: Number(latest.start_index),
        last: Number(latest.end_index)
      }
    };
  }
  return { seasonId: Number(latest.id) };
}

/** Use the set basis of the next release for the existing shared estimate. */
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
): Promise<SubscriptionEligibilityBasis | null> {
  const [latest, previous] = await loadSeasons(sqlExecutor, PRIMARY);
  if (!latest && tokenId === 1) return null;
  if (!latest || Number(latest.end_index) + 1 !== tokenId) {
    throw new Error(
      `Meme season index is not ready for subscription list #${tokenId}`
    );
  }

  const basis = selectBasis(latest, previous);
  if (basis.openingCards) {
    const snapshot = await sqlExecutor.oneOrNull<{
      mint_block: number | string | null;
      owner_block: number | string | null;
    }>(
      `SELECT MAX(block) AS mint_block,
          (SELECT block_reference FROM ${NFT_OWNERS_SYNC_STATE_TABLE} WHERE id = 1) AS owner_block
       FROM ${TRANSACTIONS_TABLE}
       WHERE contract = :contract AND token_id = :tokenId AND from_address = :zeroAddress`,
      {
        contract: MEMES_CONTRACT,
        tokenId: basis.openingCards.last,
        zeroAddress: NULL_ADDRESS
      },
      PRIMARY
    );
    const mintBlock = Number(snapshot?.mint_block ?? 0);
    const ownerBlock = Number(snapshot?.owner_block ?? 0);
    if (mintBlock <= 0 || ownerBlock < mintBlock) {
      throw new Error(
        `Meme ownership index is not ready for subscription list #${tokenId} (mint block ${mintBlock}, owner block ${ownerBlock})`
      );
    }
  }
  return basis;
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

export async function fetchSubscriptionEligibilityForKeys(
  keys: readonly string[],
  options?: DbQueryOptions,
  basis?: SubscriptionEligibilityBasis | null
): Promise<Map<string, number>> {
  const distinct = Array.from(
    new Set(keys.filter(Boolean).map((key) => key.toLowerCase()))
  );
  if (!distinct.length) return new Map();
  const selected =
    basis === undefined
      ? await fetchSubscriptionEligibilityBasis(sqlExecutor, options)
      : basis;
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

  const { openingCards, seasonId } = basis;
  for (let i = 0; i < distinctKeys.length; i += ELIGIBILITY_KEYS_CHUNK_SIZE) {
    const chunk = distinctKeys.slice(i, i + ELIGIBILITY_KEYS_CHUNK_SIZE);
    // At the crossover the season row can include card 3 while the cached
    // set total still covers cards 1 and 2. Read the three indexed holdings.
    const rows = openingCards
      ? await db.execute<EligibilityRow>(
          `SELECT consolidation_key, MIN(balance) AS sets
           FROM ${NFT_OWNERS_CONSOLIDATION_TABLE}
           WHERE contract = :contract AND token_id BETWEEN :first AND :last
             AND consolidation_key IN (:chunk) AND balance > 0
           GROUP BY consolidation_key HAVING COUNT(*) = :openingCount`,
          {
            ...openingCards,
            contract: MEMES_CONTRACT,
            chunk,
            openingCount: OPENING_CARDS
          },
          options
        )
      : await db.execute<EligibilityRow>(
          `SELECT consolidation_key, sets FROM ${CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE}
           WHERE consolidation_key IN (:chunk) AND season = :seasonId`,
          { chunk, seasonId },
          options
        );
    for (const row of rows) {
      eligibility.set(
        row.consolidation_key.toLowerCase(),
        normalizeSubscriptionEligibility(row.sets)
      );
    }
  }
  return eligibility;
}

interface EligibilityRow {
  readonly consolidation_key: string;
  readonly sets: number | string;
}
