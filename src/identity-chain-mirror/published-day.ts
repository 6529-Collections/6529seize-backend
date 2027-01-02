import { CHAIN_TDH_DAY, IDENTITY_CHAIN_MIRROR_STATE_TABLE } from '@/constants';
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
  if (!row || row.day < 1)
    throw new CustomApiCompliantException(
      503,
      'Daily TDH is unavailable. Please try again shortly.',
      'TDH_UNAVAILABLE'
    );
  return row;
}

// Pending daily jobs must not revoke votes with an old card index or
// partially swept levels. Leave them queued while either reader catches up.
export async function chainDayReady(db: SqlExecutor, day: number) {
  const ready = await db.oneOrNull<{ day: number }>(
    `select d.day from ${CHAIN_TDH_DAY} d join ${IDENTITY_CHAIN_MIRROR_STATE_TABLE} m
       on m.chain_id=d.network and m.levels_tdh_day=d.day
     where d.id=1 and d.day=:day and m.id='identity'
       and m.level_sweep_day is null and m.level_sweep_after is null`,
    { day }
  );
  return ready?.day === day;
}
