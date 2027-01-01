import { Transaction } from '@/entities/ITransaction';
import { Logger } from '@/logging';
import { isConfigured, publishPriorityAlert } from '@/priority-alerts.context';
import { Time } from '@/time';
import {
  MintPricingAlertScope,
  transactionsDb,
  UnverifiedMintPricing
} from './transactions.discovery.db';

const logger = Logger.get('TRANSACTION_VALUES');
const TITLE = 'Mint pricing unverified after trace failure';
const RETRY_DELAY_MS = 5 * 60 * 1000;

export function collectUnverifiedMintPricing(
  savedRows: readonly Transaction[],
  unverifiedPricing: ReadonlyMap<Transaction, readonly string[]>
): UnverifiedMintPricing[] {
  const affected = new Map<
    string,
    {
      block: number;
      tx_hash: string;
      row_count: number;
      categories: Set<string>;
    }
  >();
  for (const row of savedRows) {
    const categories = unverifiedPricing.get(row);
    if (!categories) continue;
    const hash = row.transaction.toLowerCase();
    const key = `${row.block}:${hash}`;
    const mint = affected.get(key) ?? {
      block: row.block,
      tx_hash: hash,
      row_count: 0,
      categories: new Set<string>()
    };
    mint.row_count++;
    categories.forEach((category) => mint.categories.add(category));
    affected.set(key, mint);
  }
  return Array.from(affected.values(), ({ categories, ...mint }) => ({
    ...mint,
    trace_categories: Array.from(categories)
      .sort((a, b) => a.localeCompare(b))
      .join(', ')
  }));
}

export function reportUnconfiguredMintPricing(
  contract: string,
  affected: readonly UnverifiedMintPricing[]
): void {
  const blocks = new Map<number, UnverifiedMintPricing[]>();
  for (const mint of affected) {
    const block = blocks.get(mint.block) ?? [];
    block.push(mint);
    blocks.set(mint.block, block);
  }
  for (const [block, mints] of Array.from(blocks)) {
    const { content, rowCount } = describeAffectedMints(block, contract, mints);
    logger.errorWithDiagnostic(
      {
        category: 'UNKNOWN',
        operation: 'MINT_PRICING_UNVERIFIED',
        resource: `block:${block}:priority-wave-disabled:${rowCount}-rows`
      },
      `${TITLE}\nPriority wave is unconfigured.\n${content}`
    );
  }
}

export async function publishPendingMintPricingAlerts(
  scope: MintPricingAlertScope
): Promise<void> {
  if (!isConfigured()) return;
  const now = Time.currentMillis();
  try {
    const blocks = await transactionsDb.pendingMintPricingAlertBlocks(
      scope,
      now
    );
    for (const block of blocks) {
      await publishMintPricingAlertBlock(scope, block, now);
    }
  } catch (error) {
    logger.errorWithDiagnostic(
      {
        category: 'UNKNOWN',
        operation: 'PUBLISH_MINT_PRICING_ALERT',
        resource: scope.contract
      },
      'Could not process pending mint pricing alerts',
      error
    );
  }
}

async function publishMintPricingAlertBlock(
  scope: MintPricingAlertScope,
  block: number,
  now: number
) {
  try {
    const alert = await publishPriorityAlert(TITLE, async (dropId, ctx) => {
      const mints = await transactionsDb.claimUnverifiedMintPricingAlerts(
        scope,
        block,
        now,
        dropId,
        ctx
      );
      if (!mints.length) return undefined;
      const { content, rowCount } = describeAffectedMints(
        block,
        scope.contract,
        mints
      );
      return {
        content,
        result: {
          content,
          rowCount,
          transactionCount: mints.length,
          firstHash: mints[0].tx_hash
        }
      };
    });
    if (alert) {
      logger.errorWithDiagnostic(
        {
          category: 'UNKNOWN',
          operation: 'MINT_PRICING_UNVERIFIED',
          resource: `block:${block}:${alert.transactionCount}-transactions:${alert.rowCount}-rows:${alert.firstHash}`
        },
        `${TITLE}\n${alert.content}`
      );
    }
  } catch (error) {
    const retryAt = Time.currentMillis() + RETRY_DELAY_MS;
    logger.errorWithDiagnostic(
      {
        category: 'UNKNOWN',
        operation: 'PUBLISH_MINT_PRICING_ALERT',
        resource: `block:${block}`
      },
      'Could not publish the unverified mint pricing alert',
      error
    );
    await transactionsDb.deferMintPricingAlertBlock(scope, block, now, retryAt);
  }
}

function describeAffectedMints(
  block: number,
  contract: string,
  mints: readonly UnverifiedMintPricing[]
) {
  const rowCount = mints.reduce((total, mint) => total + mint.row_count, 0);
  const summary = `Block ${block} for ${contract}. Saved ${rowCount} affected mint rows across ${mints.length} transactions.`;
  const details = [...mints]
    .sort((a, b) => a.tx_hash.localeCompare(b.tx_hash))
    .map(
      (mint) =>
        `- ${mint.tx_hash} (${mint.row_count} rows, ${mint.trace_categories})`
    );
  return { content: [summary, '', ...details].join('\n'), rowCount };
}
