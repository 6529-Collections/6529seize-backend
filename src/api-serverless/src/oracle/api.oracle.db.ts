import {
  CHAIN_TDH_CARD,
  CHAIN_TDH_DAY,
  CHAIN_TDH_WALLET,
  CONSOLIDATED_OWNERS_BALANCES_TABLE,
  CONSOLIDATED_WALLETS_TDH_TABLE,
  GRADIENT_CONTRACT,
  MEMES_CONTRACT,
  MEMES_EXTENDED_DATA_TABLE,
  CHAIN_TDH_GROUP
} from '@/constants';
import { CustomApiCompliantException } from '@/exceptions';
import { NftTDH } from '@/entities/ITDH';
import {
  getNextgenNetwork,
  NEXTGEN_CORE_CONTRACT
} from '@/nextgen/nextgen_constants';
import { sqlExecutor } from '@/sql-executor';
import { Logger } from '@/logging';

const logger = Logger.get('API_ORACLE_DB');

// The old Merkle proof attested to an entirely different data set. Keep the
// nullable field for clients. Never attach that proof to a validator amount.
const merkleRoot = null;
function unavailable(): never {
  throw new CustomApiCompliantException(
    503,
    'Daily TDH is unavailable. Please try again shortly.',
    'TDH_UNAVAILABLE'
  );
}
async function getBlock() {
  const header = await sqlExecutor.oneOrNull<{ cutoff_block: number }>(
    `select cutoff_block from ${CHAIN_TDH_DAY} where id=1`
  );
  return header ? Number(header.cutoff_block) : unavailable();
}
async function checkBlock(block: number) {
  if ((await getBlock()) !== block) unavailable();
}
const formatNumber = (n: number) => Number(n);
type Card = {
  id: number;
  contract: string;
  tdh: number;
  season: number | null;
};
async function addressSnapshot(address: string) {
  const block = await getBlock();
  const params = { address: address.toLowerCase(), memes: MEMES_CONTRACT };
  const row = await sqlExecutor.oneOrNull<{
    boosted_tdh: number;
    boosted_memes_tdh: number;
    boosted_gradients_tdh: number;
    boosted_nextgen_tdh: number;
    boost: number | null;
    wallets: unknown;
    memes_balance: number;
    gradients_balance: number;
    nextgen_balance: number;
  }>(
    `select g.*, b.memes_balance,b.gradients_balance,b.nextgen_balance,detail.boost
 from ${CHAIN_TDH_WALLET} w join ${CHAIN_TDH_GROUP} g on g.cid=w.cid
 left join ${CONSOLIDATED_OWNERS_BALANCES_TABLE} b on b.consolidation_key=g.consolidation_key
 left join ${CONSOLIDATED_WALLETS_TDH_TABLE} detail on detail.consolidation_key=g.consolidation_key and detail.block=:block
 where w.wallet=:address`,
    { ...params, block }
  );
  const cards = await sqlExecutor.execute<Card>(
    `select c.token_id id,c.contract,c.tdh,m.season
 from ${CHAIN_TDH_WALLET} w join ${CHAIN_TDH_CARD} c on c.cid=w.cid
 left join ${MEMES_EXTENDED_DATA_TABLE} m on m.id=c.token_id and c.contract=:memes
 where w.wallet=:address order by c.contract,c.token_id`,
    params
  );
  const seasons = await sqlExecutor.execute<{ season: number; tdh: number }>(
    `select distinct season,0 as tdh from ${MEMES_EXTENDED_DATA_TABLE} where season>0 order by season`
  );
  await checkBlock(block);
  const bySeason = new Map(seasons.map((s) => [s.season, s]));
  for (const card of cards) {
    const season = card.season && bySeason.get(card.season);
    if (season) season.tdh += Number(card.tdh);
  }
  return { block, row, cards, seasons };
}
export async function fetchSingleAddressTDH(address: string) {
  const { row, seasons, block } = await addressSnapshot(address);
  return {
    tdh: Number(row?.boosted_tdh ?? 0),
    boost: row?.boost ?? null,
    memes_tdh: Number(row?.boosted_memes_tdh ?? 0),
    gradients_tdh: Number(row?.boosted_gradients_tdh ?? 0),
    nextgen_tdh: Number(row?.boosted_nextgen_tdh ?? 0),
    ...Object.fromEntries(
      seasons.map((s) => [`memes_tdh_szn${s.season}`, s.tdh])
    ),
    addresses: row
      ? parseWalletAddresses(row.wallets)
      : [address.toLowerCase()],
    block,
    merkle_root: merkleRoot
  };
}
function contractOf(contract: string) {
  switch (contract.toLowerCase()) {
    case 'memes':
      return MEMES_CONTRACT.toLowerCase();
    case 'gradients':
      return GRADIENT_CONTRACT.toLowerCase();
    case 'nextgen':
      return NEXTGEN_CORE_CONTRACT[getNextgenNetwork()].toLowerCase();
    default:
      return contract.toLowerCase();
  }
}
export async function fetchSingleAddressTDHForNft(
  address: string,
  contract: string,
  id: number
) {
  const block = await getBlock();
  const card = await sqlExecutor.oneOrNull<{ tdh: number }>(
    `select c.tdh from ${CHAIN_TDH_CARD} c join ${CHAIN_TDH_WALLET} w on w.cid=c.cid where w.wallet=:wallet and c.contract=:contract and c.token_id=:id`,
    { wallet: address.toLowerCase(), contract: contractOf(contract), id }
  );
  await checkBlock(block);
  return { tdh: Number(card?.tdh ?? 0), block, merkle_root: merkleRoot };
}
export async function fetchSingleAddressTDHBreakdown(address: string) {
  const { block, row, cards } = await addressSnapshot(address);
  const list = (contract: string) =>
    cards
      .filter((c) => c.contract === contractOf(contract))
      .map((c) => ({ id: Number(c.id), tdh: Number(c.tdh) }));
  return {
    memes_balance: row?.memes_balance ?? 0,
    memes: list('memes'),
    gradients_balance: row?.gradients_balance ?? 0,
    gradients: list('gradients'),
    nextgen_balance: row?.nextgen_balance ?? 0,
    nextgen: list('nextgen'),
    block,
    merkle_root: merkleRoot
  };
}
export async function fetchSingleAddressTDHMemesSeasons(address: string) {
  const { block, seasons } = await addressSnapshot(address);
  return { seasons, block, merkle_root: merkleRoot };
}

export const fetchTotalTDH = async () => {
  const block = await getBlock();
  const sql = `
    SELECT SUM(boosted_tdh) as boosted_tdh, SUM(boosted_memes_tdh) as memes_tdh, SUM(boosted_gradients_tdh) as gradients_tdh, SUM(boosted_nextgen_tdh) as nextgen_tdh from ${CHAIN_TDH_GROUP}
  `;
  const tdh = await sqlExecutor.execute(sql);
  const seasonTdh = await fetchSeasonsTDH();

  const totals: any = {
    tdh: formatNumber(tdh[0]?.boosted_tdh ?? 0),
    memes_tdh: formatNumber(tdh[0]?.memes_tdh ?? 0),
    gradients_tdh: formatNumber(tdh[0]?.gradients_tdh ?? 0),
    nextgen_tdh: formatNumber(tdh[0]?.nextgen_tdh ?? 0)
  };
  seasonTdh.seasons.forEach((s) => {
    totals[`memes_tdh_szn${s.season}`] = s.tdh;
  });
  totals['block'] = block;
  totals['merkle_root'] = merkleRoot;
  await checkBlock(block);
  return totals;
};

export const fetchNfts = async (contract?: string, id?: number) => {
  const block = await getBlock();
  let resolvedContract: string | undefined;
  let sql = `
    SELECT 
      contract,
      token_id as id,
      SUM(tdh) as tdh
    FROM ${CHAIN_TDH_CARD}`;

  if (contract) {
    resolvedContract = contractOf(contract);
    sql = `${sql} WHERE contract = :contract`;

    if (id !== undefined) {
      sql = `${sql} AND token_id = :id`;
    }
  }
  sql = `${sql} GROUP BY contract, id ORDER BY contract ASC, id ASC`;
  const nftResponse = await sqlExecutor.execute(sql, {
    contract: resolvedContract,
    id
  });
  await checkBlock(block);
  const nfts = nftResponse.map((n: NftTDH) => {
    return {
      id: n.id,
      contract: n.contract,
      tdh: Number(n.tdh)
    };
  });

  return {
    nfts,
    block,
    merkle_root: merkleRoot
  };
};

/** Lowercased wallet addresses from a JSON array column, or null if malformed. */
function parseWalletAddresses(wallets: unknown): string[] | null {
  if (Array.isArray(wallets))
    return wallets.every((w) => typeof w === 'string')
      ? wallets.map((w) => w.toLowerCase())
      : null;
  if (typeof wallets !== 'string') {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(wallets);
  } catch {
    return null;
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((wallet) => typeof wallet === 'string')
  ) {
    return null;
  }
  return parsed.map((wallet: string) => wallet.toLowerCase());
}

export async function fetchTDHAbove(value: number, includeEntries: boolean) {
  const block = await getBlock();
  if (!includeEntries) {
    const countRows = await sqlExecutor.execute<{ count: number | string }>(
      `SELECT COUNT(*) AS count from ${CHAIN_TDH_GROUP} WHERE boosted_tdh >= :value`,
      { value }
    );
    await checkBlock(block);
    return {
      count: Number(countRows[0]?.count ?? 0),
      block,
      merkle_root: merkleRoot
    };
  }
  const sql = `
    SELECT consolidation_key, boosted_tdh, wallets from ${CHAIN_TDH_GROUP}
    WHERE boosted_tdh >= :value
    ORDER BY boosted_tdh DESC
  `;
  const tdh = await sqlExecutor.execute(sql, { value });
  await checkBlock(block);
  return {
    count: tdh.length,
    block,
    merkle_root: merkleRoot,
    entries: tdh.flatMap((t: any) => {
      const addresses = parseWalletAddresses(t.wallets);
      if (addresses === null) {
        logger.warn(
          `Skipping TDH entry with malformed wallets: consolidation_key=${t.consolidation_key}`
        );
        return [];
      }
      return [
        {
          consolidation_key: t.consolidation_key,
          tdh: t.boosted_tdh,
          addresses,
          block,
          merkle_root: merkleRoot
        }
      ];
    })
  };
}

export async function fetchTDHPercentile(percentile: number) {
  const block = await getBlock();
  const percentileValue = percentile / 100;
  const query = `
    WITH ranked_data AS (
      SELECT 
        boosted_tdh,
        PERCENT_RANK() OVER (ORDER BY boosted_tdh DESC) AS percentile_rank
      FROM ${CHAIN_TDH_GROUP}
    )
    SELECT
      threshold_value,
      (SELECT COUNT(*) FROM ${CHAIN_TDH_GROUP} WHERE boosted_tdh >= threshold.threshold_value) AS count_in_percentile
    FROM (
      SELECT 
        boosted_tdh AS threshold_value
      FROM ranked_data
      WHERE percentile_rank <= :percentileValue
      ORDER BY percentile_rank DESC
      LIMIT 1
    ) AS threshold;
  `;

  const result = await sqlExecutor.execute(query, { percentileValue });
  await checkBlock(block);
  const tdhPercentileValue = result[0]?.threshold_value ?? null;
  const countInPercentile = result[0]?.count_in_percentile || 0;

  return {
    percentile,
    tdh: tdhPercentileValue,
    count_in_percentile: countInPercentile,
    block,
    merkle_root: merkleRoot
  };
}

export async function fetchTDHCutoff(cutoff: number) {
  const block = await getBlock();

  const query = `
    SELECT * from ${CHAIN_TDH_GROUP}
    ORDER BY boosted_tdh DESC
    LIMIT :cutoff
  `;
  const tdh = await sqlExecutor.execute(query, { cutoff });
  await checkBlock(block);
  const leastTdh = tdh.at(-1)?.boosted_tdh;
  const entries = tdh.map((t: any) => {
    return {
      consolidation_key: t.consolidation_key,
      tdh: t.boosted_tdh,
      addresses: parseWalletAddresses(t.wallets)
    };
  });
  return {
    tdh: leastTdh,
    entries,
    block,
    merkle_root: merkleRoot
  };
}

export async function fetchSeasonsTDH(season?: string) {
  const block = await getBlock();
  let filters = 'WHERE season > 0';
  let params: any = {};
  if (season) {
    filters = `${filters} AND season = :season`;
    params = { season };
  }
  const query = `
    SELECT season, SUM(c.tdh) AS tdh
    FROM ${CHAIN_TDH_CARD} c join ${MEMES_EXTENDED_DATA_TABLE} m on m.id=c.token_id and c.contract=:memes
    ${filters}
    GROUP BY season;
  `;

  const results = await sqlExecutor.execute(query, {
    ...params,
    memes: MEMES_CONTRACT
  });

  await checkBlock(block);
  const seasons = results.map((r: any) => {
    return {
      season: r.season,
      tdh: formatNumber(r.tdh)
    };
  });
  return {
    seasons,
    block,
    merkle_root: merkleRoot
  };
}
