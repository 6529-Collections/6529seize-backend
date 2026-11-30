import { Logger } from '@/logging';
import { writeClosedMemesMintStats } from '@/memes-mint-stats/memes-mint-stats.rebuild';
import { chainHeadTime } from './mint-log-rebuild.chain-clock';

const logger = Logger.get('MINT_LOG_REBUILD_CHECK');

/** What the rebuild check's runner passes a step (src/rebuild/manifest.types.ts). */
interface CheckStepContext {
  readonly sources: { readonly ethereum: string | null };
  readonly mark?: { readonly ethBlock: number | null };
}

/**
 * The rebuild check's rebuilder for mint stats: the production rebuild
 * (writeClosedMemesMintStats) on the chain's clock, the time of the run's
 * mark block or head block on its ethereum source, as the seed wrote them. Without an ethereum
 * source there are no NFTs to write stats for.
 */
export async function rebuildMemesMintStatsInCheck(
  ctx: CheckStepContext
): Promise<void> {
  const ethereum = ctx.sources.ethereum;
  if (!ethereum) {
    logger.info('[MINT_STATS_REBUILD_CHECK] no ethereum source, no stats');
    return;
  }
  const now = await chainHeadTime(ethereum, ctx.mark?.ethBlock ?? null);
  const written = await writeClosedMemesMintStats(now);
  logger.info(
    `[MINT_STATS_REBUILD_CHECK] [rows ${written}] [chain time ${now.toIsoString()}]`
  );
}
