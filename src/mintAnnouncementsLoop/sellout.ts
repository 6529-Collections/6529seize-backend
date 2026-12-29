import { Logger } from '@/logging';
import {
  mintStartInstantUtcForMintDay,
  mintEndInstantUtcForMintDay,
  prevMintDateOnOrBefore,
  getMintNumberForMintDate
} from '@/memes-calendar/calendar';
import { MEMES_CONTRACT, NULL_ADDRESS, TRANSACTIONS_TABLE } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { RequestContext } from '@/request.context';
import type { ManifoldClaimService } from './manifold-claim.service';

export function mintWindow(
  now: ReturnType<typeof import('@/time').Time.nowInTimezone>
) {
  let day = prevMintDateOnOrBefore(now.toDate());
  if (now.valueOf() < mintStartInstantUtcForMintDay(day).getTime())
    day = prevMintDateOnOrBefore(new Date(day.getTime() - 1));
  const start = mintStartInstantUtcForMintDay(day).getTime() / 1000;
  const close = mintEndInstantUtcForMintDay(day).getTime() / 1000;
  if (now.unix() >= close + 1800) return null;
  return { start, close, id: getMintNumberForMintDate(day) };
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
  // Bound the RPC work if other zero-address transfers follow the final claim.
  let upper = Number.MAX_SAFE_INTEGER;
  for (let attempt = 0; attempt < 4; attempt++) {
    const last = await sqlExecutor.oneOrNull<{
      block: number;
      atSeconds: number;
    }>(
      `SELECT block, UNIX_TIMESTAMP(transaction_date) AS atSeconds
     FROM ${TRANSACTIONS_TABLE}
     WHERE contract = :contract AND token_id = :id AND from_address = :zero AND block < :upper AND transaction_date < FROM_UNIXTIME(:close)
     ORDER BY block DESC LIMIT 1`,
      {
        contract: MEMES_CONTRACT,
        id,
        zero: NULL_ADDRESS,
        upper,
        close: window.close
      }
    );
    if (
      !last ||
      last.atSeconds < window.start ||
      last.atSeconds >= window.close
    )
      return null;
    const snapshots = await Promise.all(
      [last.block - 1, last.block].map((block) =>
        claims.getMintStatsFromMemeClaim(id, ctx, block)
      )
    ).catch((error: unknown) => {
      // Provider error messages can include request URLs. Only report known categories.
      const code =
        error && typeof error === 'object' && 'code' in error
          ? error.code
          : undefined;
      const category =
        typeof code === 'string' &&
        [
          'NETWORK_ERROR',
          'SERVER_ERROR',
          'CALL_EXCEPTION',
          'TIMEOUT',
          'BAD_DATA',
          'UNKNOWN_ERROR',
          'UNSUPPORTED_OPERATION'
        ].includes(code)
          ? code
          : 'OTHER';
      Logger.get('SelloutTime').warn(
        'Historical claim read failed for card ' +
          id +
          ' at block ' +
          last.block +
          ' (' +
          category +
          ')'
      );
      return null;
    });
    if (!snapshots) return null;
    const [before, after] = snapshots;
    if (before.total === total && before.minted === total) {
      upper = last.block;
      continue;
    }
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
  return null;
}
