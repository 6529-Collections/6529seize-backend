import { IDENTITY_CHAIN_MIRROR_STATE_TABLE } from '@/constants';
import { DbQueryOptions } from '@/db-query.options';
import { SqlExecutor } from '@/sql-executor';
import {
  CHAIN_INDEX_STATE_ROW,
  CHAIN_INDEX_STATE_TABLE_NAME,
  isMissingTableError
} from '@/waves-chain-index/waves-chain-mapping';

/** identity_chain_mirror_state's one row. */
export const IDENTITY_MIRROR_STATE_ID = 'identity';

/** How long an "open" reading of the waves chain index's network is kept. */
export const WAVES_INDEX_OPEN_READING_MS = 5_000;
/** How long a "closed" one is. */
export const WAVES_INDEX_CLOSED_READING_MS = 30_000;

/**
 * Whether the waves chain index's tables (chain_waves, chain_groups,
 * chain_decisions, chain_entries) count for an id lookup:
 * 1. no state table or no state row: they don't;
 * 2. an expected network (WAVES_SETTLEMENT_NETWORK_ID) the state row's
 *    `network` differs from: they don't;
 * 3. no expected network: they do;
 * 4. a finished full read (`last_full_at`) is not needed.
 *
 * The index empties its tables before it takes a new network, so every
 * row is of the state row's network. A read in progress leaves some ids
 * unknown, the same answer as "not on the chain"; and an id that two rows
 * will claim resolves until the second is read. (Which waves moved is the
 * waves scope's question, which needs the full read: chainIndexReady.)
 *
 * The state table is looked up in the data dictionary first, so a missing
 * one is no failed statement. A reading is kept per process, an "open"
 * one briefly and a "closed" one longer (as the waves scope keeps its
 * readiness), so a lookup adds no query per request. So for up to
 * WAVES_INDEX_OPEN_READING_MS after the index takes another network, a
 * process may still count the rows it writes. A reading is shared by the
 * requests and transactions of the process; none of them writes the
 * state row.
 */
export class WavesIndexNetworkGate {
  private reading: {
    readonly expected: string | null;
    readonly open: boolean;
    readonly until: number;
  } | null = null;

  constructor(
    private readonly openMs: number = WAVES_INDEX_OPEN_READING_MS,
    private readonly closedMs: number = WAVES_INDEX_CLOSED_READING_MS,
    private readonly now: () => number = Date.now
  ) {}

  async isOpen(
    db: Pick<SqlExecutor, 'execute'>,
    expectedNetwork: string | null,
    options?: DbQueryOptions
  ): Promise<boolean> {
    const expected = expectedNetwork?.trim().toLowerCase() || null;
    const cached = this.reading;
    if (cached?.expected === expected && cached.until > this.now()) {
      return cached.open;
    }
    const open = await readIsOpen(db, expected, options);
    this.reading = {
      expected,
      open,
      until: this.now() + (open ? this.openMs : this.closedMs)
    };
    return open;
  }
}

async function readIsOpen(
  db: Pick<SqlExecutor, 'execute'>,
  expected: string | null,
  options?: DbQueryOptions
): Promise<boolean> {
  try {
    const tables = await db.execute<{ name: string }>(
      `select table_name as name from information_schema.tables
        where table_schema = database() and table_name = :name`,
      { name: CHAIN_INDEX_STATE_TABLE_NAME },
      options
    );
    if (!tables.length) return false;
    const rows = await db.execute<{ network: string | null }>(
      `select network from ${CHAIN_INDEX_STATE_TABLE_NAME} where name = :name`,
      { name: CHAIN_INDEX_STATE_ROW },
      options
    );
    if (!rows.length) return false;
    if (expected === null) return true;
    return (rows[0].network ?? '').trim().toLowerCase() === expected;
  } catch (error) {
    if (isMissingTableError(error)) return false;
    throw error;
  }
}

/**
 * The SQL condition "the identity mirror's tables count": it has listed
 * the placeholder profiles, and its tables are of the network
 * `:identityNetwork` names when that isn't null. As mirroredNetwork
 * (chain-identity-reads.ts) checks, with the expected network in place of
 * the gateway's head, which a lookup doesn't read.
 */
export function identityMirrorReadySql(): string {
  return `exists (select 1 from ${IDENTITY_CHAIN_MIRROR_STATE_TABLE} icm_state
      where icm_state.id = '${IDENTITY_MIRROR_STATE_ID}'
        and icm_state.placeholders_at is not null
        and (:identityNetwork is null
          or lower(trim(coalesce(icm_state.chain_id, ''))) = :identityNetwork))`;
}
