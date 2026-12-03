import {
  DISTRIBUTION_AUTOMATIC_AIRDROP_PHASES,
  DISTRIBUTION_PHASE_AIRDROP
} from '@/airdrop-phases';
import {
  DISTRIBUTION_NORMALIZED_TABLE,
  DISTRIBUTION_TABLE,
  ENS_TABLE,
  TEAM_TABLE
} from '@/constants';
import { DistributionNormalized } from '@/entities/IDistribution';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { isAddress } from 'ethers';

export async function fetchDistributionReserveWallets(ctx: RequestContext) {
  const rows = await sqlExecutor.execute<{ wallet: string }>(
    `SELECT wallet FROM ${TEAM_TABLE} WHERE collection = :collection`,
    { collection: 'Reserve' },
    { wrappedConnection: ctx.connection }
  );
  return rows
    .map(({ wallet }) => wallet?.trim().toLowerCase())
    .filter((wallet): wallet is string => !!wallet && isAddress(wallet));
}

type NormalizedAirdropRow = Pick<
  DistributionNormalized,
  'wallet' | 'airdrops' | 'minted'
> & {
  allowlist: DistributionNormalized['allowlist'] | string;
  phases: string | string[] | null;
};

function planAirdropChanges(
  existing: NormalizedAirdropRow[],
  amounts: Map<string, number>
) {
  const remove: string[] = [];
  const update: Array<{
    wallet: string;
    airdrops: number;
    total_count: number;
    phases: string;
  }> = [];
  for (const row of existing) {
    const airdrops = amounts.get(row.wallet.toLowerCase()) ?? 0;
    amounts.delete(row.wallet.toLowerCase());
    if (airdrops === Number(row.airdrops)) continue;
    const allowlist =
      typeof row.allowlist === 'string'
        ? JSON.parse(row.allowlist)
        : row.allowlist;
    const phases =
      (typeof row.phases === 'string'
        ? (JSON.parse(row.phases) as string[])
        : row.phases) ?? [];
    const nextPhases = phases.filter(
      (phase) => phase !== DISTRIBUTION_PHASE_AIRDROP
    );
    if (airdrops > 0) nextPhases.push(DISTRIBUTION_PHASE_AIRDROP);
    if (airdrops === 0 && !Number(row.minted) && !allowlist?.length) {
      remove.push(row.wallet);
    } else {
      update.push({
        wallet: row.wallet,
        airdrops,
        total_count: Number(row.minted) + airdrops,
        phases: JSON.stringify(nextPhases)
      });
    }
  }
  const added = Array.from(amounts, ([wallet, airdrops]) => ({
    wallet,
    airdrops,
    total_count: airdrops,
    phases: JSON.stringify([DISTRIBUTION_PHASE_AIRDROP])
  })).filter(({ airdrops }) => airdrops > 0);
  return { remove, upserts: [...update, ...added] };
}

export async function refreshNormalizedAirdrops(
  contract: string,
  cardId: number,
  wallets: string[],
  ctx: RequestContext,
  recordWrite = (write: () => Promise<void>) => write()
): Promise<void> {
  if (!wallets.length) return;
  const timer = 'refreshNormalizedAirdrops';
  ctx.timer?.start(timer);
  try {
    const params = { contract: contract.toLowerCase(), cardId };
    const options = { wrappedConnection: ctx.connection };
    const card = await sqlExecutor.oneOrNull<
      Pick<DistributionNormalized, 'card_name' | 'mint_date'>
    >(
      `SELECT card_name, mint_date FROM ${DISTRIBUTION_NORMALIZED_TABLE}
       WHERE contract = :contract AND card_id = :cardId LIMIT 1`,
      params,
      options
    );
    if (!card) return;

    const allocations = await sqlExecutor.execute<{
      wallet: string;
      airdrops: number;
    }>(
      `SELECT LOWER(wallet) AS wallet, SUM(count) AS airdrops
       FROM ${DISTRIBUTION_TABLE}
       WHERE contract = :contract AND card_id = :cardId
         AND wallet IN (:wallets) AND phase IN (:phases)
       GROUP BY LOWER(wallet)`,
      {
        ...params,
        wallets,
        phases: [...DISTRIBUTION_AUTOMATIC_AIRDROP_PHASES]
      },
      options
    );
    const amounts = new Map(
      allocations.map(({ wallet, airdrops }) => [wallet, Number(airdrops)])
    );
    // The mint tracker updates these rows atomically. Hold the selected
    // wallet rows through the write so our total uses the current minted count.
    const existing = await sqlExecutor.execute<NormalizedAirdropRow>(
      `SELECT wallet, airdrops, minted, allowlist, phases
       FROM ${DISTRIBUTION_NORMALIZED_TABLE}
       WHERE contract = :contract AND card_id = :cardId
         AND wallet IN (:wallets) FOR UPDATE`,
      { ...params, wallets },
      options
    );
    const { remove, upserts } = planAirdropChanges(existing, amounts);
    if (!remove.length && !upserts.length) return;
    const existingWallets = new Set(existing.map(({ wallet }) => wallet));
    const addedWallets = upserts
      .map(({ wallet }) => wallet)
      .filter((wallet) => !existingWallets.has(wallet));
    const displays = addedWallets.length
      ? await sqlExecutor.execute<{ wallet: string; display: string | null }>(
          `SELECT wallet, display FROM ${ENS_TABLE} WHERE LOWER(wallet) IN (:wallets)`,
          { wallets: addedWallets },
          options
        )
      : [];
    const displayByWallet = new Map(
      displays.map(({ wallet, display }) => [wallet.toLowerCase(), display])
    );

    await recordWrite(async () => {
      if (remove.length) {
        await sqlExecutor.execute(
          `DELETE FROM ${DISTRIBUTION_NORMALIZED_TABLE}
           WHERE contract = :contract AND card_id = :cardId AND wallet IN (:wallets) AND minted = 0`,
          { ...params, wallets: remove },
          options
        );
      }
      await sqlExecutor.bulkUpsert(
        DISTRIBUTION_NORMALIZED_TABLE,
        upserts.map((row) => ({
          ...row,
          ...card,
          contract: params.contract,
          card_id: cardId,
          wallet_display: displayByWallet.get(row.wallet) || row.wallet,
          minted: 0,
          total_spots: 0,
          allowlist: '[]'
        })),
        [
          'wallet',
          'airdrops',
          'total_count',
          'phases',
          'card_name',
          'mint_date',
          'contract',
          'card_id',
          'wallet_display',
          'minted',
          'total_spots',
          'allowlist'
        ],
        ['airdrops', 'total_count', 'phases'],
        ctx
      );
    });
  } finally {
    ctx.timer?.stop(timer);
  }
}
