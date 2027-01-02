import { publishedDay } from '@/identity-chain-mirror/published-day';
import { usesNetworkMuseumPolicy } from '@/minting-claims/memes-airdrop-policy';
import { ApiMemesAirdropPolicy } from '@/api/generated/models/ApiMemesAirdropPolicy';
import { RequestContext } from '@/request.context';
import {
  CHAIN_TDH_GROUP,
  CONSOLIDATED_OWNERS_BALANCES_TABLE,
  DISTRIBUTION_NORMALIZED_TABLE,
  DISTRIBUTION_TABLE,
  MEMES_CONTRACT
} from '@/constants';
import {
  DISTRIBUTION_AUTOMATIC_AIRDROP_PHASES,
  DISTRIBUTION_PHASE_AIRDROP,
  DISTRIBUTION_PHASE_AIRDROP_ARTIST,
  DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM,
  DISTRIBUTION_PHASE_AIRDROP_TEAM
} from '@/airdrop-phases';
import { fetchDistributionPhotoLinks } from '@/api/distribution-photos/api.distribution_photos.db';
import { PaginatedResponse } from '@/api/api-constants';
import { constructFilters, getSearchFilters } from '@/api/api-helpers';
import { DistributionNormalized } from '@/api/generated/models/DistributionNormalized';
import { DistributionOverview } from '@/api/generated/models/DistributionOverview';
import { PhaseAirdrop } from '@/api/generated/models/PhaseAirdrop';
import { checkIsNormalized } from '@/api/distributions/api.distributions.service';
import {
  fetchGitHubDistributionPublication,
  hashDistributionPhotos
} from '@/api/distributions/github-distribution-publication.db';
import { fetchPaginated } from '@/db-api';
import { sqlExecutor } from '@/sql-executor';

export interface DistributionFilters {
  search: string | undefined;
  cards: string | undefined;
  contracts: string | undefined;
  wallets: string | undefined;
  phases: string | undefined;
  minted: boolean | undefined;
}

function splitCsvFilter(filter: string | undefined): string[] {
  return filter
    ? filter
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];
}

export async function fetchDistributionPhases(
  contract: string,
  cardId: number
): Promise<PaginatedResponse<string>> {
  const sql = `SELECT DISTINCT phase FROM ${DISTRIBUTION_TABLE} WHERE contract=:contract AND card_id=:card_id ORDER BY phase ASC`;
  const results = await sqlExecutor.execute(sql, {
    contract: contract,
    card_id: cardId
  });
  const phases = results.map((r: any) => r.phase);

  return {
    count: phases.length,
    page: 1,
    next: null,
    data: phases
  };
}

export async function fetchDistributions(
  distributionFilters: DistributionFilters,
  pageSize: number,
  page: number
): Promise<PaginatedResponse<DistributionNormalized>> {
  const { search, cards, contracts, wallets, phases, minted } =
    distributionFilters;
  const parsedCards = splitCsvFilter(cards);
  const parsedContracts = splitCsvFilter(contracts);
  const parsedWallets = splitCsvFilter(wallets);
  const parsedPhases = splitCsvFilter(phases);
  if (
    !search &&
    parsedCards.length === 0 &&
    parsedContracts.length === 0 &&
    parsedWallets.length === 0 &&
    parsedPhases.length === 0 &&
    minted === undefined
  ) {
    return {
      count: 0,
      page: 1,
      next: null,
      data: []
    };
  }

  let filters = '';
  let params: any = {};

  if (search) {
    const searchFilters = getSearchFilters(
      [
        `${DISTRIBUTION_NORMALIZED_TABLE}.wallet`,
        `${DISTRIBUTION_NORMALIZED_TABLE}.wallet_display`
      ],
      search
    );
    filters = constructFilters(filters, `(${searchFilters.filters})`);
    params = {
      ...params,
      ...searchFilters.params
    };
  }
  if (parsedCards.length > 0) {
    filters = constructFilters(
      filters,
      `${DISTRIBUTION_NORMALIZED_TABLE}.card_id in (:cards)`
    );
    params.cards = parsedCards;
  }
  if (parsedContracts.length > 0) {
    filters = constructFilters(
      filters,
      `${DISTRIBUTION_NORMALIZED_TABLE}.contract in (:contracts)`
    );
    params.contracts = parsedContracts;
  }
  if (parsedWallets.length > 0) {
    // The column's collation (utf8mb4_0900_ai_ci) already compares without
    // case. LOWER() on the column would stop the wallet index from being used
    // and scan the whole table (seconds in production).
    filters = constructFilters(
      filters,
      `${DISTRIBUTION_NORMALIZED_TABLE}.wallet in (:wallets)`
    );
    params.wallets = parsedWallets.map((wallet) => wallet.toLowerCase());
  }
  if (parsedPhases.length > 0) {
    const phaseFilters = parsedPhases.map(
      (_, index) =>
        `JSON_CONTAINS(${DISTRIBUTION_NORMALIZED_TABLE}.phases, JSON_QUOTE(:phase_${index}))`
    );
    filters = constructFilters(filters, `(${phaseFilters.join(' OR ')})`);
    parsedPhases.forEach((phase, index) => {
      params[`phase_${index}`] = phase;
    });
  }
  if (minted !== undefined) {
    filters = constructFilters(
      filters,
      `${DISTRIBUTION_NORMALIZED_TABLE}.minted ${minted ? '>' : '='} 0`
    );
  }

  const results = await fetchPaginated(
    DISTRIBUTION_NORMALIZED_TABLE,
    params,
    `mint_date desc, airdrops desc, total_count desc, total_spots desc, wallet desc, wallet_display desc`,
    pageSize,
    page,
    filters
  );
  results.data.forEach((d: any) => {
    d.phases = JSON.parse(d.phases);
    d.allowlist = JSON.parse(d.allowlist);
  });
  return results;
}

export async function fetchDistributionAirdrops(
  contract: string,
  cardId: number
): Promise<{ wallet: string; count: number }[]> {
  return sqlExecutor.execute<{ wallet: string; count: number }>(
    `SELECT wallet, COALESCE(SUM(count), 0) AS count
     FROM ${DISTRIBUTION_TABLE}
     WHERE contract = :contract
       AND card_id = :cardId
       AND phase IN (:automaticAirdropPhases)
     GROUP BY wallet
     ORDER BY wallet ASC`,
    {
      contract: contract.toLowerCase(),
      cardId,
      automaticAirdropPhases: [...DISTRIBUTION_AUTOMATIC_AIRDROP_PHASES]
    }
  );
}

export async function fetchDistributionPhaseAirdrops(
  contract: string,
  cardId: number,
  phase:
    | typeof DISTRIBUTION_PHASE_AIRDROP_ARTIST
    | typeof DISTRIBUTION_PHASE_AIRDROP_TEAM
    | typeof DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM,
  connection?: RequestContext['connection']
): Promise<PhaseAirdrop[]> {
  return sqlExecutor.execute<PhaseAirdrop>(
    `SELECT wallet, count as amount 
     FROM ${DISTRIBUTION_TABLE}
     WHERE contract = :contract
       AND card_id = :cardId
       AND phase = :phase
     ORDER BY count DESC, wallet ASC`,
    {
      contract: contract.toLowerCase(),
      cardId,
      phase
    },
    connection ? { wrappedConnection: connection } : undefined
  );
}

export interface PhaseDistributionData {
  phase: string;
  wallet: string;
  count_airdrop: number;
  count_allowlist: number;
}

export async function fetchDistributionsByPhase(
  contract: string,
  cardId: number
): Promise<PhaseDistributionData[]> {
  return sqlExecutor.execute<PhaseDistributionData>(
    `SELECT phase, wallet, count_airdrop, count_allowlist 
     FROM ${DISTRIBUTION_TABLE} 
     WHERE contract = :contract
       AND card_id = :cardId
       AND phase NOT IN (:automaticAirdropPhases)
     ORDER BY phase ASC, wallet ASC`,
    {
      contract: contract.toLowerCase(),
      cardId,
      automaticAirdropPhases: [...DISTRIBUTION_AUTOMATIC_AIRDROP_PHASES]
    }
  );
}

export async function fetchDistributionOverview(
  contract: string,
  cardId: number
): Promise<DistributionOverview> {
  const contractLower = contract.toLowerCase();

  const [photos, publication] = await Promise.all([
    fetchDistributionPhotoLinks(contractLower, cardId),
    fetchGitHubDistributionPublication(contractLower, cardId)
  ]);

  const distributionPhasesResult = await sqlExecutor.execute<{ phase: string }>(
    `SELECT DISTINCT phase FROM ${DISTRIBUTION_TABLE} WHERE contract = :contract AND card_id = :cardId`,
    {
      contract: contractLower,
      cardId
    }
  );
  const distributionPhases = new Set(
    distributionPhasesResult.map((r) => r.phase)
  );

  const automaticAirdropsResult = await sqlExecutor.execute<{
    artist_addresses_count: number;
    artist_total_count: number;
    team_addresses_count: number;
    team_total_count: number;
    museum_total_count: number;
  }>(
    `SELECT
       COUNT(DISTINCT CASE WHEN phase = :artistPhase THEN wallet END) as artist_addresses_count,
       COALESCE(SUM(CASE WHEN phase = :artistPhase THEN count ELSE 0 END), 0) as artist_total_count,
       COUNT(DISTINCT CASE WHEN phase = :teamPhase THEN wallet END) as team_addresses_count,
       COALESCE(SUM(CASE WHEN phase = :teamPhase THEN count ELSE 0 END), 0) as team_total_count,
       COALESCE(SUM(CASE WHEN phase = :museumPhase THEN count ELSE 0 END), 0) as museum_total_count
     FROM ${DISTRIBUTION_TABLE}
     WHERE contract = :contract
       AND card_id = :cardId`,
    {
      contract: contractLower,
      cardId,
      artistPhase: DISTRIBUTION_PHASE_AIRDROP_ARTIST,
      teamPhase: DISTRIBUTION_PHASE_AIRDROP_TEAM,
      museumPhase: DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM
    }
  );
  const artist_airdrops_addresses =
    automaticAirdropsResult[0]?.artist_addresses_count || 0;
  const artist_airdrops_count =
    automaticAirdropsResult[0]?.artist_total_count || 0;
  const team_airdrops_addresses =
    automaticAirdropsResult[0]?.team_addresses_count || 0;
  const team_airdrops_count = automaticAirdropsResult[0]?.team_total_count || 0;

  const museumCount = Number(
    automaticAirdropsResult[0]?.museum_total_count ?? 0
  );
  const isMemes = contractLower === MEMES_CONTRACT.toLowerCase();
  const museumPolicy = isMemes && usesNetworkMuseumPolicy(Number(cardId));
  const airdropPolicy = museumPolicy
    ? ApiMemesAirdropPolicy.NetworkMuseum
    : ApiMemesAirdropPolicy.Epoch1;
  const overview = {
    airdrop_policy: isMemes ? airdropPolicy : undefined,
    network_museum_airdrops_count: isMemes ? museumCount : undefined,
    photos_count: photos.length,
    github_publication: publication
      ? {
          folder: publication.folder,
          photos_changed:
            publication.photos_hash !== hashDistributionPhotos(photos)
        }
      : null,
    artist_airdrops_addresses,
    artist_airdrops_count,
    team_airdrops_addresses,
    team_airdrops_count
  };

  if (distributionPhases.size === 0)
    return { ...overview, is_normalized: false };

  const normalizedResult = await sqlExecutor.execute<{ phases: string }>(
    `SELECT DISTINCT phases FROM ${DISTRIBUTION_NORMALIZED_TABLE} WHERE contract = :contract AND card_id = :cardId`,
    {
      contract: contractLower,
      cardId
    }
  );

  if (normalizedResult.length === 0) {
    return { ...overview, is_normalized: false };
  }

  const normalizedPhasesSet = new Set<string>();
  for (const row of normalizedResult) {
    const phases = JSON.parse(row.phases) as string[];
    for (const phase of phases) {
      normalizedPhasesSet.add(phase);
    }
  }

  const is_normalized = checkIsNormalized(
    distributionPhases,
    normalizedPhasesSet
  );

  return {
    ...overview,
    is_normalized
  };
}

export interface WalletTdhData {
  wallet_tdh: number;
  wallet_balance: number;
  wallet_unique_balance: number;
}

function safeParseJson<T>(jsonString: string): T | null {
  try {
    return JSON.parse(jsonString) as T;
  } catch {
    return null;
  }
}

export async function fetchWalletTdhData(
  wallets: string[],
  ctx: RequestContext = {}
): Promise<Map<string, WalletTdhData>> {
  if (!wallets.length) return new Map();
  await publishedDay(sqlExecutor, ctx);
  const tdhResult: {
    wallets: string;
    boosted_tdh: number;
    memes_balance: number;
    unique_memes: number;
    gradients_balance: number;
  }[] = await sqlExecutor.execute(
    `SELECT g.wallets, g.boosted_tdh, coalesce(b.memes_balance,0) as memes_balance,
      coalesce(b.unique_memes,0) as unique_memes, coalesce(b.gradients_balance,0) as gradients_balance
      FROM ${CHAIN_TDH_GROUP} g left join ${CONSOLIDATED_OWNERS_BALANCES_TABLE} b on g.consolidation_key=b.consolidation_key
      WHERE JSON_OVERLAPS(g.wallets, :wallets)`,
    { wallets: JSON.stringify(wallets.map((wallet) => wallet.toLowerCase())) },
    { wrappedConnection: ctx.connection }
  );

  const tdhWalletMap = new Map<string, WalletTdhData>();

  for (const tdh of tdhResult) {
    const walletList = Array.isArray(tdh.wallets)
      ? tdh.wallets
      : safeParseJson<string[]>(tdh.wallets);
    if (!walletList) {
      continue;
    }

    const tdhData: WalletTdhData = {
      wallet_tdh: tdh.boosted_tdh,
      wallet_balance: tdh.memes_balance + tdh.gradients_balance,
      wallet_unique_balance: tdh.unique_memes + tdh.gradients_balance
    };
    for (const w of walletList) {
      const walletKey = w.toLowerCase();
      if (!tdhWalletMap.has(walletKey)) {
        tdhWalletMap.set(walletKey, tdhData);
      }
    }
  }

  return tdhWalletMap;
}

export interface DistributionInsert {
  card_id: number;
  contract: string;
  phase: string;
  wallet: string;
  wallet_tdh: number;
  wallet_balance: number;
  wallet_unique_balance: number;
  count: number;
  count_airdrop: number;
  count_allowlist: number;
}

export async function deleteAirdropDistributions(
  contract: string,
  cardId: number,
  wrappedConnection?: any,
  phase: string = DISTRIBUTION_PHASE_AIRDROP,
  keepWallets: string[] = []
): Promise<void> {
  const keepFilter = keepWallets.length
    ? ' AND wallet NOT IN (:keepWallets)'
    : '';
  await sqlExecutor.execute(
    `DELETE FROM ${DISTRIBUTION_TABLE} WHERE contract = :contract AND card_id = :cardId AND phase = :phase${keepFilter}`,
    {
      contract: contract.toLowerCase(),
      cardId,
      phase,
      ...(keepWallets.length ? { keepWallets } : {})
    },
    wrappedConnection ? { wrappedConnection } : {}
  );
}

async function insertDistributionBatches(
  distributions: DistributionInsert[],
  wrappedConnection: RequestContext['connection'],
  offset = 0
): Promise<void> {
  if (offset >= distributions.length) return;
  await insertDistributions(
    distributions.slice(offset, offset + 500),
    wrappedConnection
  );
  return insertDistributionBatches(
    distributions,
    wrappedConnection,
    offset + 500
  );
}

export async function insertDistributions(
  distributions: DistributionInsert[],
  wrappedConnection?: any
): Promise<void> {
  if (distributions.length === 0) {
    return;
  }

  if (distributions.length > 500) {
    // Keep batches sequential on the shared transaction connection and bound
    // each statement's parameters rather than queueing concurrent SQL writes.
    return insertDistributionBatches(distributions, wrappedConnection);
  }

  const params: Record<string, any> = {};
  distributions.forEach((dist, index) => {
    params[`card_id_${index}`] = dist.card_id;
    params[`contract_${index}`] = dist.contract;
    params[`phase_${index}`] = dist.phase;
    params[`wallet_${index}`] = dist.wallet;
    params[`wallet_tdh_${index}`] = dist.wallet_tdh;
    params[`wallet_balance_${index}`] = dist.wallet_balance;
    params[`wallet_unique_balance_${index}`] = dist.wallet_unique_balance;
    params[`count_${index}`] = dist.count;
    params[`count_airdrop_${index}`] = dist.count_airdrop;
    params[`count_allowlist_${index}`] = dist.count_allowlist;
  });

  const placeholders = distributions
    .map(
      (_, index) =>
        `(:card_id_${index}, :contract_${index}, :phase_${index}, :wallet_${index}, :wallet_tdh_${index}, :wallet_balance_${index}, :wallet_unique_balance_${index}, :count_${index}, :count_airdrop_${index}, :count_allowlist_${index})`
    )
    .join(', ');

  const insertSql = `
    INSERT INTO ${DISTRIBUTION_TABLE} 
      (card_id, contract, phase, wallet, wallet_tdh, wallet_balance, wallet_unique_balance, count, count_airdrop, count_allowlist)
    VALUES
      ${placeholders}
    ON DUPLICATE KEY UPDATE
      wallet_tdh = VALUES(wallet_tdh),
      wallet_balance = VALUES(wallet_balance),
      wallet_unique_balance = VALUES(wallet_unique_balance),
      count = VALUES(count),
      count_airdrop = VALUES(count_airdrop),
      count_allowlist = VALUES(count_allowlist),
      updated_at = CURRENT_TIMESTAMP(6)
  `;

  await sqlExecutor.execute(
    insertSql,
    params,
    wrappedConnection ? { wrappedConnection } : {}
  );
}
