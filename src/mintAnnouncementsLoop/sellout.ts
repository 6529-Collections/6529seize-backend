import { MEMES_CONTRACT, NULL_ADDRESS, TRANSACTIONS_TABLE } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { RequestContext } from '@/request.context';
import type { ManifoldClaimService } from './manifold-claim.service';

export function mintWindow(
  now: ReturnType<typeof import('@/time').Time.nowInTimezone>
) {
  const start = now.clone().startOf('day').hour(17).minute(40);
  if (now.isBefore(start)) start.subtract(1, 'day');
  if (![1, 3, 5].includes(start.day())) return null;
  const close = start.clone().add(1, 'day').hour(17).minute(0);
  if (now.diff(close, 'minutes') >= 30) return null;
  return { start: start.unix(), close: close.unix() };
}

// Cap changes alone must never turn an unsold edition into a sellout.
// Validate the indexed last mint against the claim on both sides of its block.
export async function selloutTime(
  id: number,
  total: number,
  window: { start: number; close: number },
  claims: ManifoldClaimService,
  ctx: RequestContext
): Promise<string | null> {
  const last = await sqlExecutor.oneOrNull<{
    block: number;
    atSeconds: number;
  }>(
    `SELECT block, UNIX_TIMESTAMP(transaction_date) AS atSeconds
     FROM ${TRANSACTIONS_TABLE}
     WHERE contract = :contract AND token_id = :id AND from_address = :zero
     ORDER BY block DESC LIMIT 1`,
    { contract: MEMES_CONTRACT, id, zero: NULL_ADDRESS }
  );
  if (!last || last.atSeconds < window.start || last.atSeconds >= window.close)
    return null;
  const [before, after] = await Promise.all(
    [last.block - 1, last.block].map((block) =>
      claims.getMintStatsFromMemeClaim(id, ctx, block)
    )
  );
  if (
    before.total !== total ||
    before.minted >= total ||
    after.total !== total ||
    after.minted !== total
  )
    return null;
  const seconds = last.atSeconds - window.start;
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m ${seconds % 60}s`;
}
