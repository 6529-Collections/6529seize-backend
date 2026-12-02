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
  readonly openingCards?: OpeningCards;
}

interface OpeningCards {
  readonly first: number;
  readonly last: number;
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
  if (!latest || Number(latest.end_index) + 1 !== tokenId) {
    throw new Error(
      `Meme season index is not ready for subscription list #${tokenId}`
    );
  }

  const basis = selectBasis(latest, previous);
  if (basis.openingCards) {
    await assertOpeningOwnershipReady(tokenId, basis.openingCards);
  }
  return basis;
}

async function assertOpeningOwnershipReady(
  tokenId: number,
  openingCards: OpeningCards
): Promise<void> {
  // The owner loop commits its consolidated holdings before advancing the
  // checkpoint. It also queues late transfers below the checkpoint for replay.
  const snapshot = await sqlExecutor.oneOrNull<OpeningOwnership>(
    `SELECT COUNT(DISTINCT mint.token_id) AS indexed_cards,
            MAX(mint.block) AS mint_block, MAX(pending.wallet IS NOT NULL) AS pending_mint_owner,
            (SELECT block_reference FROM ${NFT_OWNERS_SYNC_STATE_TABLE} WHERE id = 1) AS owner_block
       FROM ${TRANSACTIONS_TABLE} mint
       LEFT JOIN ${TRANSFER_RECONCILIATIONS_TABLE} pending
         ON pending.consumer = 'owners' AND pending.wallet = mint.to_address
      WHERE mint.contract = :contract AND mint.token_id BETWEEN :first AND :last
        AND mint.from_address = :zeroAddress`,
    { ...openingCards, contract: MEMES_CONTRACT, zeroAddress: NULL_ADDRESS },
    PRIMARY
  );
  const indexedCards = Number(snapshot?.indexed_cards ?? 0);
  const mintBlock = Number(snapshot?.mint_block ?? 0);
  const ownerBlock = Number(snapshot?.owner_block ?? 0);
  const pendingMintOwner = Number(snapshot?.pending_mint_owner ?? 0) > 0;
  if (
    indexedCards !== OPENING_CARDS ||
    mintBlock <= 0 ||
    ownerBlock < mintBlock ||
    pendingMintOwner
  ) {
    throw new Error(
      `Meme ownership index is not ready for subscription list #${tokenId} (indexed opening cards ${indexedCards}/${OPENING_CARDS}, latest mint block ${mintBlock}, owner block ${ownerBlock}, pending mint owner ${pendingMintOwner})`
    );
  }
}

interface OpeningOwnership {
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

  const { openingCards, seasonId } = basis;
  // The season metadata can include card 3 while the cached set total still
  // covers two cards. At the crossover, derive sets from all three holdings.
  const sql = openingCards
    ? `SELECT consolidation_key, MIN(balance) AS sets
       FROM ${NFT_OWNERS_CONSOLIDATION_TABLE}
       WHERE contract = :contract AND token_id BETWEEN :first AND :last
         AND consolidation_key IN (:chunk) AND balance > 0
       GROUP BY consolidation_key HAVING COUNT(*) = :openingCount`
    : `SELECT consolidation_key, sets FROM ${CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE}
       WHERE consolidation_key IN (:chunk) AND season = :seasonId`;
  const params = openingCards
    ? { ...openingCards, contract: MEMES_CONTRACT, openingCount: OPENING_CARDS }
    : { seasonId };
  const tasks: (() => Promise<void>)[] = [];
  for (let i = 0; i < distinctKeys.length; i += ELIGIBILITY_KEYS_CHUNK_SIZE) {
    const chunk = distinctKeys.slice(i, i + ELIGIBILITY_KEYS_CHUNK_SIZE);
    tasks.push(async () => {
      const rows = await db.execute<EligibilityRow>(
        sql,
        { ...params, chunk },
        options
      );
      for (const row of rows) {
        eligibility.set(
          row.consolidation_key.toLowerCase(),
          normalizeSubscriptionEligibility(row.sets)
        );
      }
    });
  }
  await inSequence(tasks);
  return eligibility;
}

interface EligibilityRow {
  readonly consolidation_key: string;
  readonly sets: number | string;
}
