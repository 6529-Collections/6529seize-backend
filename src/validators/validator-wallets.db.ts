import {
  ADDRESS_CONSOLIDATION_KEY,
  IDENTITIES_TABLE,
  VALIDATOR_ROSTER_DAYS_TABLE,
  VALIDATOR_WALLET_DAYS_TABLE,
  VALIDATOR_WALLETS_TABLE
} from '@/constants/db-tables';
import {
  dbSupplier,
  LazyDbAccessCompatibleService,
  SqlExecutor
} from '@/sql-executor';

/** A wallet on a roster day, with the day it was authorized. */
export interface RosterWallet {
  /** Lowercase address. */
  readonly wallet: string;
  /** UTC day of its chain authorization: its first day if it is new. */
  readonly firstDay: number;
}

/** A roster day's counts, kept with the day. */
export interface RosterDayCounts {
  readonly admitted: number;
  readonly rosterAccounts: number;
}

/** An identity that is a validator on the newest recorded day. */
export interface ValidatingIdentity {
  readonly profile_id: string;
  /** The earliest first day among the identity's wallets. */
  readonly first_day: number;
}

export class ValidatorWalletsDb extends LazyDbAccessCompatibleService {
  constructor(supplyDb: () => SqlExecutor) {
    super(supplyDb);
  }

  /** The newest roster day recorded, or null before the first run. */
  async findNewestRecordedDay(): Promise<number | null> {
    const row = await this.db.oneOrNull<{ day: number | null }>(
      `select max(day) as day from ${VALIDATOR_ROSTER_DAYS_TABLE}`
    );
    const day = row?.day;
    return day === null || day === undefined ? null : Number(day);
  }

  /** The wallets recorded on roster day `day`. */
  async findWalletsOnDay(day: number): Promise<Set<string>> {
    const rows = await this.db.execute<{ wallet: string }>(
      `select wallet from ${VALIDATOR_WALLET_DAYS_TABLE} where day = :day`,
      { day }
    );
    return new Set(rows.map((it) => it.wallet));
  }

  /**
   * Records day `day`'s roster in one transaction: the day itself, even
   * with no wallets, then its wallets' day rows, a row for each wallet not
   * seen before (its first day set once, never moved), and `last_day = day`
   * for every wallet on the roster. Running it again for the same day
   * changes nothing.
   */
  async recordDay(
    day: number,
    wallets: RosterWallet[],
    counts: RosterDayCounts
  ): Promise<void> {
    await this.executeNativeQueriesInTransaction(async (connection) => {
      await this.db.bulkInsert(
        VALIDATOR_ROSTER_DAYS_TABLE,
        [
          {
            day,
            admitted: counts.admitted,
            roster_accounts: counts.rosterAccounts,
            wallets: wallets.length
          }
        ],
        ['day', 'admitted', 'roster_accounts', 'wallets'],
        undefined,
        { connection, ignoreDuplicates: true }
      );
      if (!wallets.length) {
        return;
      }
      await this.db.bulkInsert(
        VALIDATOR_WALLET_DAYS_TABLE,
        wallets.map((it) => ({ wallet: it.wallet, day })),
        ['wallet', 'day'],
        undefined,
        { connection, ignoreDuplicates: true }
      );
      await this.db.bulkInsert(
        VALIDATOR_WALLETS_TABLE,
        wallets.map((it) => ({
          wallet: it.wallet,
          first_day: it.firstDay,
          last_day: day
        })),
        ['wallet', 'first_day', 'last_day'],
        undefined,
        { connection, ignoreDuplicates: true }
      );
      await this.db.execute(
        `update ${VALIDATOR_WALLETS_TABLE}
         set last_day = :day
         where wallet in (:wallets) and last_day < :day`,
        { day, wallets: wallets.map((it) => it.wallet) },
        { wrappedConnection: connection }
      );
    });
  }

  /**
   * Every identity with a wallet on the newest recorded roster day, each
   * with the earliest first day among all its wallets, through the active
   * consolidations. None while that day is before `oldestCurrentDay`: a
   * roster the job stopped recording is not shown as current.
   */
  async findValidatingIdentities(
    oldestCurrentDay: number
  ): Promise<ValidatingIdentity[]> {
    return this.db.execute<ValidatingIdentity>(
      `select i.profile_id, min(w.first_day) as first_day
       from ${VALIDATOR_WALLETS_TABLE} w
       join ${ADDRESS_CONSOLIDATION_KEY} a on a.address = w.wallet
       join ${IDENTITIES_TABLE} i on i.consolidation_key = a.consolidation_key
       where i.profile_id is not null
       group by i.profile_id
       having max(w.last_day) = (select max(day) from ${VALIDATOR_ROSTER_DAYS_TABLE})
         and max(w.last_day) >= :oldestCurrentDay`,
      { oldestCurrentDay }
    );
  }
}

export const validatorWalletsDb = new ValidatorWalletsDb(dbSupplier);
