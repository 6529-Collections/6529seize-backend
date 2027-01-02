import { publishedDay } from '@/identity-chain-mirror/daily-tdh.db';
import { constructFilters } from '../api-helpers';
import {
  CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE,
  CONSOLIDATED_OWNERS_BALANCES_TABLE,
  CHAIN_TDH_CARD,
  MEMES_EXTENDED_DATA_TABLE,
  MEMES_CONTRACT,
  CONSOLIDATED_WALLETS_TDH_TABLE,
  CHAIN_TDH_WALLET,
  CHAIN_TDH_GROUP,
  OWNERS_BALANCES_MEMES_TABLE,
  OWNERS_BALANCES_TABLE,
  WALLETS_TDH_MEMES_TABLE,
  WALLETS_TDH_TABLE
} from '@/constants';
import { fetchPaginated } from '../../../db-api';
import { sqlExecutor } from '../../../sql-executor';
import { ApiOwnerBalancePage } from '../generated/models/ApiOwnerBalancePage';
import { ApiOwnerBalance } from '../generated/models/ApiOwnerBalance';
import { ApiOwnerBalanceRow } from '../generated/models/ApiOwnerBalanceRow';
import { ApiOwnerBalanceMemes } from '../generated/models/ApiOwnerBalanceMemes';
import type { ApiWalletOwnerBalance } from '@/api/generated/models/ApiWalletOwnerBalance';
import type { ApiWalletOwnerBalanceMemes } from '@/api/generated/models/ApiWalletOwnerBalanceMemes';
import { BASE_TDH_MULTIPLIER } from '@/tdhLoop/tdh-rules';

/**
 * A holder with balances but no TDH record (a former holder, or one who holds
 * only Meme Lab cards) gets no row from the TDH LEFT JOIN, so its TDH columns
 * read as null. It has no TDH: the TDH fields are 0, `boost` is the base
 * multiplier that a TDH record with nothing to boost holds, and it has no TDH
 * rank. Holders with a TDH record are served exactly as before.
 */
const NO_TDH_FIELDS = {
  boost: BASE_TDH_MULTIPLIER,
  boosted_tdh: 0,
  boosted_memes_tdh: 0,
  boosted_gradients_tdh: 0,
  boosted_nextgen_tdh: 0
} as const;

const NO_TDH_RANKS = {
  boosted_tdh_rank: null,
  boosted_memes_tdh_rank: null,
  boosted_gradients_tdh_rank: null,
  boosted_nextgen_tdh_rank: null
} as const;

export const fetchAllOwnerBalances = async (
  page: number,
  pageSize: number,
  sortDir: string
): Promise<ApiOwnerBalancePage> => {
  return fetchPaginated<ApiOwnerBalanceRow>(
    CONSOLIDATED_OWNERS_BALANCES_TABLE,
    {},
    `total_balance ${sortDir}`,
    pageSize,
    page,
    ''
  );
};

export const fetchOwnerBalancesForConsolidationKey = async (
  consolidationKey: string
): Promise<ApiOwnerBalance | null> => {
  await publishedDay(sqlExecutor);
  const filters = constructFilters(
    '',
    `${CONSOLIDATED_OWNERS_BALANCES_TABLE}.consolidation_key = :consolidation_key`
  );
  const fields = `
    ${CONSOLIDATED_OWNERS_BALANCES_TABLE}.*,
    ${CONSOLIDATED_WALLETS_TDH_TABLE}.boost,
    ${CHAIN_TDH_GROUP}.boosted_tdh,
    ${CHAIN_TDH_GROUP}.boosted_memes_tdh,
    ${CHAIN_TDH_GROUP}.boosted_gradients_tdh,
    ${CHAIN_TDH_GROUP}.boosted_nextgen_tdh`;

  const joins = ` LEFT JOIN ${CONSOLIDATED_WALLETS_TDH_TABLE} ON ${CONSOLIDATED_OWNERS_BALANCES_TABLE}.consolidation_key = ${CONSOLIDATED_WALLETS_TDH_TABLE}.consolidation_key LEFT JOIN ${CHAIN_TDH_GROUP} ON ${CHAIN_TDH_GROUP}.consolidation_key=${CONSOLIDATED_OWNERS_BALANCES_TABLE}.consolidation_key`;

  const r = await fetchPaginated(
    CONSOLIDATED_OWNERS_BALANCES_TABLE,
    { consolidation_key: consolidationKey },
    'consolidation_key asc',
    1,
    1,
    filters,
    fields,
    joins
  );

  if (r.data.length !== 1) {
    return null;
  }

  const result = r.data[0];
  const balancesRanksSql = `
    SELECT 
      (SELECT COUNT(DISTINCT consolidation_key) + 1 
        FROM ${CONSOLIDATED_OWNERS_BALANCES_TABLE}
        WHERE total_balance > :ownerTotalBalance) AS total_balance_rank,
      (SELECT COUNT(DISTINCT consolidation_key) + 1 
        FROM ${CONSOLIDATED_OWNERS_BALANCES_TABLE}
        WHERE memes_balance > :ownerMemesBalance) AS memes_balance_rank,
      (SELECT COUNT(DISTINCT consolidation_key) + 1 
        FROM ${CONSOLIDATED_OWNERS_BALANCES_TABLE}
        WHERE unique_memes > :ownerUniqueMemes) AS unique_memes_rank,
      (SELECT COUNT(DISTINCT consolidation_key) + 1
        FROM ${CONSOLIDATED_OWNERS_BALANCES_TABLE}
        WHERE gradients_balance > :ownersGradientsBalance) AS gradients_balance_rank,
      (SELECT COUNT(DISTINCT consolidation_key) + 1
        FROM ${CONSOLIDATED_OWNERS_BALANCES_TABLE}
        WHERE nextgen_balance > :ownersNextgenBalance) AS nextgen_balance_rank,
      (SELECT COUNT(DISTINCT consolidation_key) + 1
        FROM ${CONSOLIDATED_OWNERS_BALANCES_TABLE}
        WHERE memelab_balance > :ownersMemelabBalance) AS memelab_balance_rank,
      (SELECT COUNT(DISTINCT consolidation_key) + 1 
        FROM ${CONSOLIDATED_OWNERS_BALANCES_TABLE}
        WHERE unique_memelab > :ownersUniqueMemelab) AS unique_memelab_rank
    FROM dual;
  `;
  const balancesRanks = await sqlExecutor.execute(balancesRanksSql, {
    ownerTotalBalance: result.total_balance,
    ownerMemesBalance: result.memes_balance,
    ownerUniqueMemes: result.unique_memes,
    ownersGradientsBalance: result.gradients_balance,
    ownersNextgenBalance: result.nextgen_balance,
    ownersMemelabBalance: result.memelab_balance,
    ownersUniqueMemelab: result.unique_memelab
  });

  // The TDH columns are NOT NULL, so null means the join found no TDH record.
  if (result.boosted_tdh === null) {
    return {
      ...result,
      ...NO_TDH_FIELDS,
      ...balancesRanks[0],
      ...NO_TDH_RANKS
    };
  }

  const tdhRanksSql = `
    SELECT 
      (SELECT COUNT(DISTINCT consolidation_key) + 1 
        FROM ${CHAIN_TDH_GROUP}
        WHERE boosted_tdh > :ownerBoostedTdh) AS boosted_tdh_rank,
      (SELECT COUNT(DISTINCT consolidation_key) + 1
        FROM ${CHAIN_TDH_GROUP}
        WHERE boosted_memes_tdh > :ownerBoostedMemesTdh) AS boosted_memes_tdh_rank,
      (SELECT COUNT(DISTINCT consolidation_key) + 1
        FROM ${CHAIN_TDH_GROUP}
        WHERE boosted_gradients_tdh > :ownerBoostedGradientsTdh) AS boosted_gradients_tdh_rank,
      (SELECT COUNT(DISTINCT consolidation_key) + 1
        FROM ${CHAIN_TDH_GROUP}
        WHERE boosted_nextgen_tdh > :ownerBoostedNextgenTdh) AS boosted_nextgen_tdh_rank
    FROM dual;
  `;
  const tdhRanks = await sqlExecutor.execute(tdhRanksSql, {
    ownerBoostedTdh: result.boosted_tdh,
    ownerBoostedMemesTdh: result.boosted_memes_tdh,
    ownerBoostedGradientsTdh: result.boosted_gradients_tdh,
    ownerBoostedNextgenTdh: result.boosted_nextgen_tdh
  });

  return {
    ...result,
    ...balancesRanks[0],
    ...tdhRanks[0]
  };
};

export const fetchOwnerBalancesForWallet = async (
  wallet: string
): Promise<ApiWalletOwnerBalance | null> => {
  type RankKey = Extract<keyof ApiWalletOwnerBalance, `${string}_rank`>;
  type TdhRankKey = Extract<RankKey, `boosted_${string}_rank`>;

  const tdhBlock = (await publishedDay(sqlExecutor)).cutoff_block;
  const filters = constructFilters(
    '',
    `${OWNERS_BALANCES_TABLE}.wallet = :wallet`
  );

  const fields = `
    ${OWNERS_BALANCES_TABLE}.*,
    ${WALLETS_TDH_TABLE}.boost,
    ${CHAIN_TDH_WALLET}.wallet_tdh as boosted_tdh,
    ${WALLETS_TDH_TABLE}.boosted_memes_tdh,
    ${WALLETS_TDH_TABLE}.boosted_gradients_tdh,
    ${WALLETS_TDH_TABLE}.boosted_nextgen_tdh`;

  const joins = ` LEFT JOIN ${WALLETS_TDH_TABLE} ON ${OWNERS_BALANCES_TABLE}.wallet = ${WALLETS_TDH_TABLE}.wallet AND tdh.block = :tdhBlock LEFT JOIN ${CHAIN_TDH_WALLET} ON ${CHAIN_TDH_WALLET}.wallet=${OWNERS_BALANCES_TABLE}.wallet`;

  const r = await fetchPaginated<Omit<ApiWalletOwnerBalance, RankKey>>(
    OWNERS_BALANCES_TABLE,
    { wallet, tdhBlock },
    'wallet asc',
    1,
    1,
    filters,
    fields,
    joins
  );

  if (r.data.length !== 1) {
    return null;
  }

  const result = r.data[0];
  const balancesRanksSql = `
    SELECT 
      (SELECT COUNT(DISTINCT wallet) + 1 
        FROM ${OWNERS_BALANCES_TABLE}
        WHERE total_balance > :ownerTotalBalance) AS total_balance_rank,
      (SELECT COUNT(DISTINCT wallet) + 1 
        FROM ${OWNERS_BALANCES_TABLE}
        WHERE memes_balance > :ownerMemesBalance) AS memes_balance_rank,
      (SELECT COUNT(DISTINCT wallet) + 1 
        FROM ${OWNERS_BALANCES_TABLE}
        WHERE unique_memes > :ownerUniqueMemes) AS unique_memes_rank,
      (SELECT COUNT(DISTINCT wallet) + 1
        FROM ${OWNERS_BALANCES_TABLE}
        WHERE gradients_balance > :ownersGradientsBalance) AS gradients_balance_rank,
      (SELECT COUNT(DISTINCT wallet) + 1
        FROM ${OWNERS_BALANCES_TABLE}
        WHERE nextgen_balance > :ownersNextgenBalance) AS nextgen_balance_rank,
      (SELECT COUNT(DISTINCT wallet) + 1
        FROM ${OWNERS_BALANCES_TABLE}
        WHERE memelab_balance > :ownersMemelabBalance) AS memelab_balance_rank,
      (SELECT COUNT(DISTINCT wallet) + 1 
        FROM ${OWNERS_BALANCES_TABLE}
        WHERE unique_memelab > :ownersUniqueMemelab) AS unique_memelab_rank
    FROM dual;
  `;
  const balancesRanks = await sqlExecutor.execute<
    Pick<ApiWalletOwnerBalance, Exclude<RankKey, TdhRankKey>>
  >(balancesRanksSql, {
    ownerTotalBalance: result.total_balance,
    ownerMemesBalance: result.memes_balance,
    ownerUniqueMemes: result.unique_memes,
    ownersGradientsBalance: result.gradients_balance,
    ownersNextgenBalance: result.nextgen_balance,
    ownersMemelabBalance: result.memelab_balance,
    ownersUniqueMemelab: result.unique_memelab
  });

  // The TDH columns are NOT NULL, so null means the join found no TDH record.
  if (result.boosted_tdh === null) {
    return {
      ...result,
      ...NO_TDH_FIELDS,
      ...balancesRanks[0],
      ...NO_TDH_RANKS
    };
  }

  const tdhRanksSql = `
    SELECT 
      (SELECT COUNT(DISTINCT wallet) + 1 
        FROM ${CHAIN_TDH_WALLET} WHERE wallet_tdh > :ownerBoostedTdh) AS boosted_tdh_rank,
      (SELECT COUNT(DISTINCT wallet) + 1
        FROM ${WALLETS_TDH_TABLE}
        WHERE block=:tdhBlock AND boosted_memes_tdh > :ownerBoostedMemesTdh) AS boosted_memes_tdh_rank,
      (SELECT COUNT(DISTINCT wallet) + 1
        FROM ${WALLETS_TDH_TABLE}
        WHERE block=:tdhBlock AND boosted_gradients_tdh > :ownerBoostedGradientsTdh) AS boosted_gradients_tdh_rank,
      (SELECT COUNT(DISTINCT wallet) + 1
        FROM ${WALLETS_TDH_TABLE}
        WHERE block=:tdhBlock AND boosted_nextgen_tdh > :ownerBoostedNextgenTdh) AS boosted_nextgen_tdh_rank
    FROM dual;
  `;
  const tdhRanks = await sqlExecutor.execute<
    Pick<ApiWalletOwnerBalance, TdhRankKey>
  >(tdhRanksSql, {
    ownerBoostedTdh: result.boosted_tdh,
    ownerBoostedMemesTdh: result.boosted_memes_tdh,
    ownerBoostedGradientsTdh: result.boosted_gradients_tdh,
    ownerBoostedNextgenTdh: result.boosted_nextgen_tdh,
    tdhBlock: tdhBlock
  });

  return {
    ...result,
    ...balancesRanks[0],
    ...tdhRanks[0]
  };
};

export async function fetchMemesOwnerBalancesForConsolidationKey(
  consolidationKey: string
): Promise<ApiOwnerBalanceMemes[]> {
  await publishedDay(sqlExecutor);
  const sql = `
       SELECT  o.*,
            COALESCE(t.boosted_tdh, 0)                           AS boosted_tdh,
            1 + (
                  SELECT COUNT(*)
                  FROM   ${CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE} x
                  WHERE  x.season  = o.season
                    AND  x.balance > o.balance
                )                                               AS 'rank'
    FROM   ${CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE} AS o
    LEFT JOIN (select g.consolidation_key,m.season,sum(c.tdh) boosted_tdh from ${CHAIN_TDH_CARD} c join ${CHAIN_TDH_GROUP} g on g.cid=c.cid
           join ${MEMES_EXTENDED_DATA_TABLE} m on m.id=c.token_id
           where c.contract=:memes and g.consolidation_key=:consolidation_key group by g.consolidation_key,m.season) AS t
           ON  t.consolidation_key = o.consolidation_key
           AND t.season            = o.season
    WHERE  o.consolidation_key = :consolidation_key
  `;
  return sqlExecutor.execute<ApiOwnerBalanceMemes>(sql, {
    memes: MEMES_CONTRACT,
    consolidation_key: consolidationKey
  });
}

export async function fetchMemesOwnerBalancesForWallet(wallet: string) {
  const sql = `
    SELECT  o.*,
            COALESCE(t.tdh,          0)                      AS tdh,
            COALESCE(t.boost,        0)                      AS boost,
            COALESCE(t.boosted_tdh,  0)                      AS boosted_tdh,
            COALESCE(t.tdh__raw,     0)                      AS tdh__raw,
            COALESCE(t.tdh_rank,     0)                      AS tdh_rank,
            1 + (
                  SELECT COUNT(*)
                  FROM   ${OWNERS_BALANCES_MEMES_TABLE} x
                         USE INDEX (obm_season_balance_idx)
                  WHERE  x.season  = o.season
                    AND  x.balance > o.balance
                )                                           AS 'rank'
    FROM   ${OWNERS_BALANCES_MEMES_TABLE}  AS o
    LEFT  JOIN ${WALLETS_TDH_MEMES_TABLE}  AS t
           ON  t.wallet = o.wallet
          AND  t.season = o.season
    WHERE  o.wallet = :wallet;
  `;
  return sqlExecutor.execute<ApiWalletOwnerBalanceMemes>(sql, { wallet });
}
