import { Transaction } from '@/entities/ITransaction';
import { Logger } from '@/logging';
import { isConfigured, publishPriorityAlert } from '@/priority-alerts.context';
import { transactionsDb } from './transactions.discovery.db';

const logger = Logger.get('TRANSACTION_VALUES');
const TITLE = 'Mint pricing unverified after trace failure';

type UnverifiedMint = {
  rowCount: number;
  categories: Set<string>;
};

export async function reportUnverifiedMintPricing(
  chainId: number,
  contract: string,
  savedRows: readonly Transaction[],
  unverifiedPricing: ReadonlyMap<Transaction, readonly string[]>
): Promise<void> {
  const blocks = new Map<number, Map<string, UnverifiedMint>>();
  for (const row of savedRows) {
    const categories = unverifiedPricing.get(row);
    if (!categories) continue;
    const block = blocks.get(row.block) ?? new Map<string, UnverifiedMint>();
    const hash = row.transaction.toLowerCase();
    const mint = block.get(hash) ?? {
      rowCount: 0,
      categories: new Set<string>()
    };
    mint.rowCount++;
    categories.forEach((category) => mint.categories.add(category));
    block.set(hash, mint);
    blocks.set(row.block, block);
  }

  const priorityWaveConfigured = isConfigured();
  for (const [block, mints] of Array.from(blocks)) {
    const affectedMints = Array.from(mints).sort(([left], [right]) =>
      left.localeCompare(right)
    );
    if (!priorityWaveConfigured) {
      const { content, rowCount } = describeAffectedMints(
        block,
        contract,
        affectedMints
      );
      logger.errorWithDiagnostic(
        {
          category: 'UNKNOWN',
          operation: 'MINT_PRICING_UNVERIFIED',
          resource: `block:${block}:priority-wave-disabled:${rowCount}-rows`
        },
        `${TITLE}\nPriority wave is not configured.\n${content}`
      );
      continue;
    }

    try {
      const alert = await publishPriorityAlert(TITLE, async (dropId, ctx) => {
        const claimed = await transactionsDb.claimUnverifiedMintPricingAlerts(
          chainId,
          contract,
          Array.from(mints.keys()),
          dropId,
          ctx
        );
        const newMints = affectedMints.filter(([hash]) => claimed.has(hash));
        if (!newMints.length) return undefined;

        const { content, rowCount } = describeAffectedMints(
          block,
          contract,
          newMints
        );
        return {
          content,
          result: {
            content,
            rowCount,
            transactionCount: newMints.length,
            firstHash: newMints[0][0]
          }
        };
      });
      if (alert) {
        logger.errorWithDiagnostic(
          {
            category: 'UNKNOWN',
            operation: 'MINT_PRICING_UNVERIFIED',
            // A later alert for new hashes in the same block gets a new
            // Discord fingerprint even when the affected counts match.
            resource: `block:${block}:${alert.transactionCount}-transactions:${alert.rowCount}-rows:${alert.firstHash}`
          },
          `${TITLE}\n${alert.content}`
        );
      }
    } catch (error) {
      logger.errorWithDiagnostic(
        {
          category: 'UNKNOWN',
          operation: 'PUBLISH_MINT_PRICING_ALERT',
          resource: `block:${block}`
        },
        'Could not publish the unverified mint pricing alert',
        error
      );
    }
  }
}

function describeAffectedMints(
  block: number,
  contract: string,
  mints: readonly [string, UnverifiedMint][]
) {
  const rowCount = mints.reduce((total, [, mint]) => total + mint.rowCount, 0);
  const summary = `Block ${block} for ${contract}. Saved ${rowCount} affected mint rows across ${mints.length} transactions.`;
  const details = mints.map(
    ([hash, mint]) =>
      `- ${hash} (${mint.rowCount} rows, ${Array.from(mint.categories).join(', ')})`
  );
  return { content: [summary, '', ...details].join('\n'), rowCount };
}
