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

/** A wallet on a roster day, with the day its keys were named. */
export interface RosterWallet {
  /** Lowercase address. */
  readonly wallet: string;
  /**
   * The smallest `KeyAuth.changedDay` among its account's NAMED keys at the
   * run's height: its first day, unless one recorded before is earlier.
   */
  readonly firstDay: number;
}

/** Wallet rows written by one insert statement. */
const WALLET_ROWS_PER_INSERT = 500;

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
   * with no wallets, then its wallets' day rows, and each wallet's row: a
   * new wallet's first day as given; for one seen before, `first_day` only
   * ever moves earlier (`least`) and `last_day` only later (`greatest`), so
   * a pause, a renewal or a day recorded out of turn keeps the dates.
   * Running it again for the same day with the same wallets changes
   * nothing.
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
      for (let i = 0; i < wallets.length; i += WALLET_ROWS_PER_INSERT) {
        const params: Record<string, unknown> = { day };
        const values = wallets
          .slice(i, i + WALLET_ROWS_PER_INSERT)
          .map((it, j) => {
            params[`w${j}`] = it.wallet;
            params[`f${j}`] = it.firstDay;
            return `(:w${j}, :f${j}, :day)`;
          })
          .join(', ');
        await this.db.execute(
          `insert into ${VALIDATOR_WALLETS_TABLE} (wallet, first_day, last_day)
           values ${values} as new
           on duplicate key update
             first_day = least(${VALIDATOR_WALLETS_TABLE}.first_day, new.first_day),
             last_day = greatest(${VALIDATOR_WALLETS_TABLE}.last_day, new.last_day)`,
          params,
          { wrappedConnection: connection }
        );
      }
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
