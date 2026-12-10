import { USER_GROUPS_TABLE } from '@/constants';
import { Logger } from '@/logging';
import { dbSupplier, SqlExecutor } from '@/sql-executor';
import { chainLegacyUuidOf } from '@/user-groups/user-groups.db';

export const GROUP_CHAIN_LEGACY_UUID_BACKFILL_SCOPE =
  'group-chain-legacy-uuid-backfill';

const logger = Logger.get('GROUP_CHAIN_LEGACY_UUID_BACKFILL');
const PAGE_SIZE = 1000;
/** Within the full deploy run, which also syncs the schema. */
export const DEPLOY_BACKFILL_DEADLINE_MS = 5 * 60_000;
/** On its own scope. */
export const SCOPE_BACKFILL_DEADLINE_MS = 12 * 60_000;
/** Lambda time the full run keeps for its steps after the backfill. */
export const DEPLOY_BACKFILL_RESERVE_MS = 4 * 60_000;
/** Lambda time its own scope keeps for the counts and the reply. */
export const SCOPE_BACKFILL_RESERVE_MS = 60_000;

/**
 * How long the backfill may run: `limitMs`, cut so that `reserveMs` of
 * the invocation's remaining time is left (none left: 0, and the run
 * reports itself incomplete). Without a Lambda context, `limitMs`.
 */
export function backfillDeadlineMs(
  limitMs: number,
  reserveMs: number,
  remainingMs: number | undefined
): number {
  if (remainingMs === undefined || !Number.isFinite(remainingMs)) {
    return limitMs;
  }
  return Math.max(0, Math.min(limitMs, remainingMs - reserveMs));
}
/** The ids of groups made on the chain, which keep a null UUID. */
const CHAIN_ID_REGEXP = '^0x[0-9a-fA-F]{64}$';

export interface GroupChainLegacyUuidBackfillReport {
  /** Every row with a null UUID was reached. */
  readonly completed: boolean;
  /** Rows this run wrote a UUID to. */
  readonly filled: number;
  /** Rows of a group not made on the chain still without a UUID. */
  readonly remaining: number;
  /**
   * Groups (not direct messages) whose UUID another such group shares:
   * the chain id of each is unknown to the resolver.
   */
  readonly shared_uuid_groups: number;
}

/**
 * Writes community_groups.chain_legacy_uuid (legacyUuidOfGroupId of the
 * id) to every row without one, except groups made on the chain. Pages by
 * id through the rows where it is null, so a rerun picks up rows an older
 * API inserted meanwhile. SQL can't compute the UUID; safe to rerun.
 */
export async function backfillGroupChainLegacyUuids(
  deadlineMs: number = SCOPE_BACKFILL_DEADLINE_MS,
  db: SqlExecutor = dbSupplier(),
  now: () => number = Date.now
): Promise<GroupChainLegacyUuidBackfillReport> {
  const deadline = now() + deadlineMs;
  let after = '';
  let filled = 0;
  let completed = false;
  while (now() < deadline) {
    const page = await db.execute<{ id: string }>(
      `select id from ${USER_GROUPS_TABLE}
        where chain_legacy_uuid is null and id > :after
        order by id limit ${PAGE_SIZE}`,
      { after }
    );
    filled += await fillPage(
      db,
      page.map((row) => row.id)
    );
    if (page.length < PAGE_SIZE) {
      completed = true;
      break;
    }
    after = page[page.length - 1].id;
  }
  const report = {
    completed,
    filled,
    remaining: await countRemaining(db),
    shared_uuid_groups: await countSharedUuidGroups(db)
  };
  const line = `[GROUP CHAIN LEGACY UUIDS] ${JSON.stringify(report)}`;
  if (completed) logger.info(line);
  else logger.warn(`${line} [PAUSED AT THE DEADLINE: RERUN THE SCOPE]`);
  return report;
}

async function fillPage(db: SqlExecutor, ids: string[]): Promise<number> {
  const params: Record<string, string> = {};
  const cases: string[] = [];
  const keys: string[] = [];
  ids.forEach((id, i) => {
    const uuid = chainLegacyUuidOf(id);
    if (uuid === null) return;
    params[`id${i}`] = id;
    params[`uuid${i}`] = uuid;
    cases.push(`when :id${i} then :uuid${i}`);
    keys.push(`:id${i}`);
  });
  if (!keys.length) return 0;
  // community_groups.id compares without case, as its primary key does.
  const result = await db.execute(
    `update ${USER_GROUPS_TABLE}
        set chain_legacy_uuid = case id ${cases.join(' ')} end
      where id in (${keys.join(', ')}) and chain_legacy_uuid is null`,
    params
  );
  return db.getAffectedRows(result);
}

async function countRemaining(db: SqlExecutor): Promise<number> {
  const row = await db.oneOrNull<{ n: number | string }>(
    `select count(*) as n from ${USER_GROUPS_TABLE}
      where chain_legacy_uuid is null and id not regexp :chainId`,
    { chainId: CHAIN_ID_REGEXP }
  );
  return Number(row?.n ?? 0);
}

async function countSharedUuidGroups(db: SqlExecutor): Promise<number> {
  const row = await db.oneOrNull<{ n: number | string }>(
    `select coalesce(sum(shared.n), 0) as n from (
        select count(*) as n from ${USER_GROUPS_TABLE}
         where chain_legacy_uuid is not null and is_direct_message = false
         group by chain_legacy_uuid having count(*) > 1
      ) shared`
  );
  return Number(row?.n ?? 0);
}
