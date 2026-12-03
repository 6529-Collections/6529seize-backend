import {
  DISTRIBUTION_PHASE_AIRDROP,
  DISTRIBUTION_PHASE_AIRDROP_TEAM
} from '@/airdrop-phases';
import {
  DISTRIBUTION_NORMALIZED_TABLE,
  DISTRIBUTION_TABLE,
  ENS_TABLE,
  MANIFOLD,
  MEMES_CONTRACT,
  NFTS_TABLE,
  NULL_ADDRESS,
  TRANSACTIONS_TABLE
} from '@/constants';
import { DbPoolName } from '@/db-query.options';
import { Logger } from '@/logging';
import { mintCard } from '@/mint-log/mint-log-parts';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';
import { RequestContext } from '@/request.context';
import { ConnectionWrapper, sqlExecutor } from '@/sql-executor';

export const MUSEUM_DISTRIBUTION_REPAIR_JOB = 'MUSEUM_DISTRIBUTION_REPAIR';
const logger = Logger.get(MUSEUM_DISTRIBUTION_REPAIR_JOB);
const museumWallet = '0xc6400a5584db71e41b0e5dfbdc769b54b91256cd';
const contract = MEMES_CONTRACT.toLowerCase();
const auditedCardIds = [
  493, 502, 525, 526, 527, 528, 530, 532, 535, 536, 541, 544, 545, 547, 548,
  549, 551, 552, 554, 555, 556, 557, 558, 559, 560, 561, 563, 564, 565, 566,
  567, 569, 570, 571, 572, 573, 574, 575, 576, 579, 580, 581, 582
] as const;

type Mode = 'DRY_RUN' | 'APPLY';

export function parseMuseumDistributionRepairMode(event: unknown): Mode {
  if (
    !event ||
    typeof event !== 'object' ||
    !('mode' in event) ||
    (event.mode !== 'DRY_RUN' && event.mode !== 'APPLY')
  ) {
    throw new Error('Museum distribution repair mode must be DRY_RUN or APPLY');
  }
  return event.mode;
}

interface Candidate {
  card_name: string;
  mint_date: Date;
  wallet_display: string | null;
  saved_airdrops: number | null;
  public_airdrops: number | null;
  other_allocations: number;
  paid_mints: number;
}

type RepairRow =
  | {
      card_id: number;
      status: 'needed' | 'inserted' | 'present';
      airdrops: number;
    }
  | { card_id: number; status: 'conflict'; reason: string };

class MuseumRowAlreadyExists extends Error {
  constructor() {
    super('The public Museum row already exists');
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

async function readCandidate(cardId: number, ctx: RequestContext) {
  // The audit found the reserve only in the raw Team phase. The generic
  // Airdrop phase below is the label for the new normalized row.
  return sqlExecutor.oneOrNull<Candidate>(
    `SELECT nft.name AS card_name, nft.mint_date,
        (SELECT ens.display FROM ${ENS_TABLE} ens WHERE LOWER(ens.wallet) = :wallet LIMIT 1) AS wallet_display,
        reserve.count AS saved_airdrops, public_row.airdrops AS public_airdrops,
        EXISTS (
          SELECT 1 FROM ${DISTRIBUTION_TABLE} d
          WHERE d.contract = :contract AND d.card_id = :cardId AND d.wallet = :wallet
            AND d.phase <> :teamPhase
        ) AS other_allocations,
        EXISTS (
          SELECT 1 FROM ${TRANSACTIONS_TABLE} tx
          WHERE tx.contract = :contract AND tx.token_id = :cardId
            AND tx.to_address = :wallet AND tx.from_address IN (:mintSenders) AND tx.value > 0
        ) AS paid_mints
     FROM ${NFTS_TABLE} nft
     LEFT JOIN ${DISTRIBUTION_TABLE} reserve
       ON reserve.contract = :contract AND reserve.card_id = :cardId
         AND reserve.wallet = :wallet AND reserve.phase = :teamPhase
     LEFT JOIN ${DISTRIBUTION_NORMALIZED_TABLE} public_row
       ON public_row.contract = :contract AND public_row.card_id = :cardId AND public_row.wallet = :wallet
     WHERE nft.contract = :contract AND nft.id = :cardId AND nft.mint_date IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM ${DISTRIBUTION_NORMALIZED_TABLE} existing
         WHERE existing.contract = :contract AND existing.card_id = :cardId
       )`,
    {
      cardId,
      contract,
      wallet: museumWallet,
      teamPhase: DISTRIBUTION_PHASE_AIRDROP_TEAM,
      mintSenders: [MANIFOLD, NULL_ADDRESS]
    },
    { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
  );
}

async function insertMuseumRow(
  cardId: number,
  candidate: Candidate,
  airdrops: number,
  connection: ConnectionWrapper<unknown>
): Promise<void> {
  try {
    await sqlExecutor.execute(
      `INSERT INTO ${DISTRIBUTION_NORMALIZED_TABLE}
         (card_id, contract, wallet, wallet_display, card_name, mint_date,
          airdrops, total_spots, total_count, minted, allowlist, phases)
       VALUES (:cardId, :contract, :wallet, :display, :name, :mintDate,
               :airdrops, 0, :airdrops, 0, '[]', JSON_ARRAY(:phase))`,
      {
        cardId,
        contract,
        wallet: museumWallet,
        display: candidate.wallet_display || museumWallet,
        name: candidate.card_name,
        mintDate: candidate.mint_date,
        airdrops,
        phase: DISTRIBUTION_PHASE_AIRDROP
      },
      { wrappedConnection: connection }
    );
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ER_DUP_ENTRY'
    ) {
      throw new MuseumRowAlreadyExists();
    }
    throw error;
  }
}

async function repairCard(
  cardId: number,
  ctx: RequestContext
): Promise<RepairRow> {
  const candidate = await readCandidate(cardId, ctx);
  const airdrops = Number(candidate?.saved_airdrops);
  if (!candidate || !Number.isSafeInteger(airdrops) || airdrops <= 0) {
    return {
      card_id: cardId,
      status: 'conflict',
      reason: 'Missing finalized card or saved Museum reserve'
    };
  }
  if (candidate.public_airdrops !== null) {
    return Number(candidate.public_airdrops) === airdrops
      ? { card_id: cardId, status: 'present', airdrops }
      : {
          card_id: cardId,
          status: 'conflict',
          reason: `Existing public Museum row has ${candidate.public_airdrops} airdrops, expected ${airdrops}`
        };
  }
  if (Number(candidate.other_allocations) || Number(candidate.paid_mints)) {
    return {
      card_id: cardId,
      status: 'conflict',
      reason: 'Museum wallet has additional allocations or indexed paid mints'
    };
  }
  const { connection } = ctx;
  if (!connection) return { card_id: cardId, status: 'needed', airdrops };

  await mintLogRecorder.writeWithin(
    {
      kind: 'dist.airdrops',
      card: mintCard(contract, cardId),
      actor: { type: 'service', wallet: null, authority: null },
      intent: {
        route: MUSEUM_DISTRIBUTION_REPAIR_JOB,
        params: { card_id: String(cardId) },
        body: null
      }
    },
    connection,
    () => insertMuseumRow(cardId, candidate, airdrops, connection),
    { requireEntryWhenEnabled: true }
  );

  return { card_id: cardId, status: 'inserted', airdrops };
}

async function applyCard(cardId: number): Promise<RepairRow> {
  try {
    return await sqlExecutor.executeNativeQueriesInTransaction(
      (connection) => repairCard(cardId, { connection }),
      { isolationLevel: 'READ COMMITTED' }
    );
  } catch (error) {
    if (!(error instanceof MuseumRowAlreadyExists)) throw error;
    // Another writer may have inserted the row. Read its committed value from
    // the writer after rolling back, and never overwrite it.
    const row = await repairCard(cardId, {});
    return row.status === 'needed'
      ? {
          card_id: cardId,
          status: 'conflict',
          reason: 'A concurrent insert conflicted and no public row is visible'
        }
      : row;
  }
}

export async function repairMuseumDistributions(mode: Mode) {
  const mintLogMode = mintLogRecorder.mode();
  const rows: RepairRow[] = [];
  for (const cardId of auditedCardIds) {
    const row =
      mode === 'DRY_RUN'
        ? await repairCard(cardId, {})
        : await applyCard(cardId);
    if (row.status === 'inserted') {
      // Emit an operator audit after commit, including when mint logging is off.
      logger.info(
        `[INSERTED] [CARD ${cardId}] [AIRDROPS ${row.airdrops}] [MINT LOG ${mintLogMode}]`
      );
    }
    rows.push(row);
  }
  return {
    mode,
    mint_log_mode: mintLogMode,
    rows,
    complete: rows.every(
      ({ status }) => status === 'present' || status === 'inserted'
    ),
    needed: rows.filter(({ status }) => status === 'needed').length,
    inserted: rows.filter(({ status }) => status === 'inserted').length,
    conflicts: rows.filter(({ status }) => status === 'conflict').length
  };
}
