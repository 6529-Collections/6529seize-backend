import { CHAIN_TDH_DAY } from '@/constants';
import type { SqlExecutor } from '@/sql-executor';
import type { RequestContext } from '@/request.context';
import type { ChainTdhDay } from '@/entities/IChainTdh';
import { CustomApiCompliantException } from '@/exceptions';

export async function publishedDay(db: SqlExecutor, ctx: RequestContext = {}) {
  const row = await db.oneOrNull<ChainTdhDay>(
    `select * from ${CHAIN_TDH_DAY} where id=1`,
    {},
    { wrappedConnection: ctx.connection }
  );
  if (!row)
    throw new CustomApiCompliantException(
      503,
      'Daily TDH is unavailable. Please try again shortly.',
      'TDH_UNAVAILABLE'
    );
  return row;
}
