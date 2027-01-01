import { usesSubscriptionQueues } from '@/drop-forge/drop-forge.subscription-queue';
import { DISTRIBUTION_TABLE, DISTRIBUTION_NORMALIZED_TABLE } from '@/constants';
import { ApiWalletDistributionAllocationPhaseEnum } from '@/api/generated/models/ApiWalletDistributionAllocation';
import { Logger } from '@/logging';
import { RequestContext } from '@/request.context';
import {
  dbSupplier,
  LazyDbAccessCompatibleService,
  SqlExecutor
} from '@/sql-executor';
import { subscriptionTables } from '@/subscriptions-identity/identity/subscription-tables';

type NumericDatabaseValue = number | string | null;

export interface WalletPhaseAllocationRow {
  readonly phase: string;
  readonly spots_airdrop: number;
  readonly spots_allowlist: number;
}

export interface WalletDistributionAllocationData {
  readonly hasDistribution: boolean;
  readonly phaseAllocations: WalletPhaseAllocationRow[];
  readonly publicAirdropCount: number;
}

interface DistributionExistsRow {
  readonly has_distribution: number | boolean;
}

interface WalletNormalizedDistributionRow {
  readonly allowlist: unknown[] | string | null;
}

interface PublicSubscriptionRow {
  readonly subscribed_count: NumericDatabaseValue;
}

interface WalletNormalizedAllowlistEntry {
  readonly phase: string;
  readonly spots_airdrop: number;
  readonly spots_allowlist: number;
}

const logger = Logger.get('WalletDistributionAllocationsDb');

const MANUAL_PHASE_BY_ALIAS = new Map<string, string>([
  ['p0', ApiWalletDistributionAllocationPhaseEnum.Phase0],
  ['phase0', ApiWalletDistributionAllocationPhaseEnum.Phase0],
  ['p1', ApiWalletDistributionAllocationPhaseEnum.Phase1],
  ['phase1', ApiWalletDistributionAllocationPhaseEnum.Phase1],
  ['p2', ApiWalletDistributionAllocationPhaseEnum.Phase2],
  ['phase2', ApiWalletDistributionAllocationPhaseEnum.Phase2]
]);

function normalizePhase(phase: string): string | null {
  const alias = phase.trim().toLowerCase().replace(/\s+/g, '');
  return MANUAL_PHASE_BY_ALIAS.get(alias) ?? null;
}

function aggregatePhaseAllocations(
  rows: WalletNormalizedAllowlistEntry[]
): WalletPhaseAllocationRow[] {
  const allocations = new Map<string, WalletPhaseAllocationRow>();
  for (const row of rows) {
    const phase = normalizePhase(row.phase);
    if (!phase) {
      continue;
    }
    const current = allocations.get(phase);
    allocations.set(phase, {
      phase,
      spots_airdrop:
        (current?.spots_airdrop ?? 0) + Number(row.spots_airdrop ?? 0),
      spots_allowlist:
        (current?.spots_allowlist ?? 0) + Number(row.spots_allowlist ?? 0)
    });
  }
  return Array.from(allocations.values());
}

function toAllocationCount(value: unknown): number | null {
  if (
    (typeof value !== 'number' && typeof value !== 'string') ||
    (typeof value === 'string' && value.trim() === '')
  ) {
    return null;
  }
  const count = Number(value);
  return Number.isFinite(count) && count >= 0 ? count : null;
}

function toAllowlistEntry(
  value: unknown
): WalletNormalizedAllowlistEntry | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const entry = value as Record<string, unknown>;
  const phase = entry.phase;
  const spotsAirdrop = toAllocationCount(entry.spots_airdrop);
  const spotsAllowlist = toAllocationCount(entry.spots_allowlist);
  if (
    typeof phase !== 'string' ||
    spotsAirdrop === null ||
    spotsAllowlist === null
  ) {
    return null;
  }
  return {
    phase,
    spots_airdrop: spotsAirdrop,
    spots_allowlist: spotsAllowlist
  };
}

function toAllowlistEntries(value: unknown): WalletNormalizedAllowlistEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const entries = value.map(toAllowlistEntry);
  const invalidEntryCount = entries.filter((entry) => entry === null).length;
  if (invalidEntryCount > 0) {
    logger.warn('Ignoring invalid normalized wallet allowlist entries', {
      invalidEntryCount
    });
  }
  return entries.filter(
    (entry): entry is WalletNormalizedAllowlistEntry => entry !== null
  );
}

function parseAllowlist(
  value: WalletNormalizedDistributionRow['allowlist']
): WalletNormalizedAllowlistEntry[] {
  if (!value) {
    return [];
  }
  if (Array.isArray(value)) {
    return toAllowlistEntries(value);
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return toAllowlistEntries(parsed);
  } catch {
    logger.warn('Ignoring malformed normalized wallet allowlist JSON');
    return [];
  }
}

export class WalletDistributionAllocationsDb extends LazyDbAccessCompatibleService {
  public constructor(
    sqlExecutorGetter: () => SqlExecutor,
    // The final rows the subscriptions switch names: after it, the identity
    // rows, which hold every subscriber; the legacy copy lacks the keys too
    // long for its columns.
    private readonly finalTable: () => Promise<string> = async () =>
      (await subscriptionTables()).final
  ) {
    super(sqlExecutorGetter);
  }

  public async findByWallet(
    contract: string,
    cardId: number,
    wallet: string,
    ctx: RequestContext
  ): Promise<WalletDistributionAllocationData> {
    const timerName = `${this.constructor.name}->findByWallet`;
    try {
      ctx.timer?.start(timerName);
      const normalizedContract = contract.toLowerCase();
      const normalizedWallet = wallet.toLowerCase();
      const queryOptions = ctx.connection
        ? { wrappedConnection: ctx.connection }
        : undefined;
      const hasDistributionRow = await this.db.oneOrNull<DistributionExistsRow>(
        `SELECT EXISTS(
           SELECT 1
           FROM ${DISTRIBUTION_NORMALIZED_TABLE}
           WHERE LOWER(contract) = :contract
             AND card_id = :cardId
         ) AS has_distribution`,
        { contract: normalizedContract, cardId },
        queryOptions
      );
      const hasDistribution = Boolean(
        Number(hasDistributionRow?.has_distribution ?? 0)
      );

      if (!hasDistribution) {
        return {
          hasDistribution: false,
          phaseAllocations: [],
          publicAirdropCount: 0
        };
      }

      const finalTable = await this.finalTable();
      const [walletDistributionRow, publicSubscriptions] = await Promise.all([
        this.db.oneOrNull<WalletNormalizedDistributionRow>(
          // DistributionNormalized's primary key is card/contract/wallet;
          // populateDistributionNormalized groups raw rows by wallet before
          // serializing that wallet's allowlist.
          `SELECT allowlist
           FROM ${DISTRIBUTION_NORMALIZED_TABLE}
           WHERE LOWER(contract) = :contract
             AND card_id = :cardId
             AND LOWER(wallet) = :wallet
           LIMIT 1`,
          {
            contract: normalizedContract,
            cardId,
            wallet: normalizedWallet
          },
          queryOptions
        ),
        usesSubscriptionQueues(contract, cardId)
          ? this.db.execute<PublicSubscriptionRow>(
              `SELECT count_airdrop AS subscribed_count FROM ${DISTRIBUTION_TABLE}
           WHERE contract = :contract AND card_id = :cardId AND wallet = :wallet AND phase = 'Public'`,
              {
                contract: normalizedContract,
                cardId,
                wallet: normalizedWallet
              },
              queryOptions
            )
          : this.db.execute<PublicSubscriptionRow>(
              // Finalized subscriptions are populated independently from
              // DistributionNormalized, so retain case-insensitive predicates.
              `SELECT subscribed_count
           FROM ${finalTable}
           WHERE LOWER(contract) = :contract
             AND token_id = :cardId
             AND LOWER(airdrop_address) = :wallet
             AND phase = :publicPhase`,
              {
                contract: normalizedContract,
                cardId,
                wallet: normalizedWallet,
                publicPhase: 'Public'
              },
              queryOptions
            )
      ]);

      return {
        hasDistribution: true,
        phaseAllocations: aggregatePhaseAllocations(
          parseAllowlist(walletDistributionRow?.allowlist ?? null)
        ),
        // A split payer's Public slice can be smaller than the funded order.
        publicAirdropCount: publicSubscriptions.reduce(
          (total, row) => total + Number(row.subscribed_count ?? 0),
          0
        )
      };
    } finally {
      ctx.timer?.stop(timerName);
    }
  }
}

export const walletDistributionAllocationsDb =
  new WalletDistributionAllocationsDb(dbSupplier);
