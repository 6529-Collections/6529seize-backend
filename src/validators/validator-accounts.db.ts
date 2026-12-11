import {
  IDENTITY_CHAIN_PRINCIPALS_TABLE,
  IDENTITY_CHAIN_WALLETS_TABLE,
  VALIDATOR_ACCOUNT_DAYS_TABLE,
  VALIDATOR_ACCOUNTS_TABLE,
  VALIDATOR_ROSTER_DAYS_TABLE,
  VALIDATOR_WALLET_DAYS_TABLE,
  VALIDATOR_WALLETS_TABLE
} from '@/constants/db-tables';
import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService,
  SqlExecutor
} from '@/sql-executor';
import { accountOfWallet } from './validator-roster.rule';

/** An account on a roster day, with the day its keys were named. */
export interface RosterAccount {
  /** 32-byte account word, 0x-prefixed lowercase hex. */
  readonly account: string;
  /**
   * An address account's wallet, lowercase; null for an identity's own
   * account, whose account word is its principal id.
   */
  readonly wallet: string | null;
  /**
   * The smallest `KeyAuth.changedDay` among the account's NAMED keys at the
   * run's height: its first day, unless one recorded before is earlier.
   */
  readonly firstDay: number;
}

/** Account rows written by one insert statement. */
const ACCOUNT_ROWS_PER_INSERT = 500;

/** A roster day's counts, kept with the day. */
export interface RosterDayCounts {
  readonly admitted: number;
  readonly rosterAccounts: number;
}

/** An identity that is a validator on the newest recorded day. */
export interface ValidatingIdentity {
  readonly profile_id: string;
  /** The earliest first day among the identity's accounts. */
  readonly first_day: number;
}

export class ValidatorAccountsDb extends LazyDbAccessCompatibleService {
  constructor(supplyDb: () => SqlExecutor) {
    super(supplyDb);
  }

  /**
   * The newest roster day recorded in the account tables, or null before
   * the first run. A day the job recorded before those tables has no
   * account rows and doesn't count, so the first run after the switch
   * records the newest day again, into the account tables. A day recorded
   * with no accounts counts.
   */
  async findNewestRecordedDay(): Promise<number | null> {
    const row = await this.db.oneOrNull<{ day: number | null }>(
      `select max(r.day) as day
       from ${VALIDATOR_ROSTER_DAYS_TABLE} r
       where r.wallets = 0
         or exists (select 1 from ${VALIDATOR_ACCOUNT_DAYS_TABLE} d where d.day = r.day)`
    );
    const day = row?.day;
    return day === null || day === undefined ? null : Number(day);
  }

  /** The accounts recorded on roster day `day`. */
  async findAccountsOnDay(day: number): Promise<Set<string>> {
    const rows = await this.db.execute<{ account: string }>(
      `select account from ${VALIDATOR_ACCOUNT_DAYS_TABLE} where day = :day`,
      { day }
    );
    return new Set(rows.map((it) => it.account));
  }

  /**
   * The address accounts of the wallets recorded on roster day `day` before
   * the account tables (`validator_wallet_days`), or null when no wallet was
   * recorded on it then. The first run after the switch finds the day before
   * here, so it keeps that day's renewals. `validator_wallet_days` is read
   * only once `validator_roster_days` holds the day with wallets, so a
   * database that never had the wallet tables isn't asked for them.
   */
  async findWalletAccountsOnDay(day: number): Promise<Set<string> | null> {
    const recorded = await this.db.oneOrNull<{ day: number }>(
      `select day from ${VALIDATOR_ROSTER_DAYS_TABLE} where day = :day and wallets > 0`,
      { day }
    );
    if (!recorded) {
      return null;
    }
    const rows = await this.db.execute<{ wallet: string }>(
      `select wallet from ${VALIDATOR_WALLET_DAYS_TABLE} where day = :day`,
      { day }
    );
    return rows.length
      ? new Set(rows.map((it) => accountOfWallet(it.wallet)))
      : null;
  }

  /**
   * Records day `day`'s roster in one transaction: the day itself, even
   * with no accounts, then its accounts' day rows, and each account's row:
   * a new account's wallet and first day as given, or its wallet's earlier
   * `validator_wallets.first_day`, so no date moves later at the switch to
   * the account tables; for one seen before, the wallet tables aren't read,
   * `first_day` only ever moves earlier (`least`) and `last_day` only later
   * (`greatest`), so a pause, a renewal or a day recorded out of turn keeps
   * the dates. Running it again for the same day with the same accounts
   * changes nothing. A day the job recorded before the account tables
   * keeps its counts row.
   */
  async recordDay(
    day: number,
    accounts: RosterAccount[],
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
            wallets: accounts.length
          }
        ],
        ['day', 'admitted', 'roster_accounts', 'wallets'],
        undefined,
        { connection, ignoreDuplicates: true }
      );
      if (!accounts.length) {
        return;
      }
      await this.db.bulkInsert(
        VALIDATOR_ACCOUNT_DAYS_TABLE,
        accounts.map((it) => ({ account: it.account, day })),
        ['account', 'day'],
        undefined,
        { connection, ignoreDuplicates: true }
      );
      const walletTable =
        accounts.some((it) => it.wallet !== null) &&
        (await this.hasWalletTable(connection));
      for (let i = 0; i < accounts.length; i += ACCOUNT_ROWS_PER_INSERT) {
        const chunk = accounts.slice(i, i + ACCOUNT_ROWS_PER_INSERT);
        const oldFirstDays = walletTable
          ? await this.findOldFirstDaysOfNewWallets(chunk, connection)
          : new Map<string, number>();
        const params: Record<string, unknown> = { day };
        const values = chunk
          .map((it, j) => {
            const old =
              it.wallet === null ? undefined : oldFirstDays.get(it.wallet);
            params[`a${j}`] = it.account;
            params[`w${j}`] = it.wallet;
            params[`f${j}`] =
              old === undefined ? it.firstDay : Math.min(it.firstDay, old);
            return `(:a${j}, :w${j}, :f${j}, :day)`;
          })
          .join(', ');
        await this.db.execute(
          `insert into ${VALIDATOR_ACCOUNTS_TABLE} (account, wallet, first_day, last_day)
           values ${values} as new
           on duplicate key update
             first_day = least(${VALIDATOR_ACCOUNTS_TABLE}.first_day, new.first_day),
             last_day = greatest(${VALIDATOR_ACCOUNTS_TABLE}.last_day, new.last_day)`,
          params,
          { wrappedConnection: connection }
        );
      }
    });
  }

  /** Whether `validator_wallets` exists: a database made before the account tables. */
  private async hasWalletTable(
    connection: ConnectionWrapper<unknown>
  ): Promise<boolean> {
    const row = await this.db.oneOrNull<{ present: number }>(
      `select 1 as present from information_schema.tables
       where table_schema = database() and table_name = :table`,
      { table: VALIDATOR_WALLETS_TABLE },
      { wrappedConnection: connection }
    );
    return row !== null;
  }

  /**
   * `validator_wallets.first_day` of each wallet among `accounts` whose
   * account has no row yet: the date the job gave the wallet before the
   * account tables. Only a first recording reads it.
   */
  private async findOldFirstDaysOfNewWallets(
    accounts: RosterAccount[],
    connection: ConnectionWrapper<unknown>
  ): Promise<Map<string, number>> {
    const wallets = accounts.flatMap((it) =>
      it.wallet === null ? [] : [it.wallet]
    );
    if (!wallets.length) {
      return new Map();
    }
    const rows = await this.db.execute<{ wallet: string; first_day: number }>(
      `select w.wallet, w.first_day
       from ${VALIDATOR_WALLETS_TABLE} w
       where w.wallet in (:wallets)
         and not exists (select 1 from ${VALIDATOR_ACCOUNTS_TABLE} a where a.wallet = w.wallet)`,
      { wallets },
      { wrappedConnection: connection }
    );
    return new Map(rows.map((it) => [it.wallet, Number(it.first_day)]));
  }

  /**
   * Every identity with an account on the newest recorded roster day, each
   * with the earliest first day among all its accounts, through the
   * chain's bindings as the identity chain mirror keeps them. An address
   * account's wallet has an `identity_chain_wallets` row (from
   * AddressBinding; an unbound wallet has none) naming its principal; an
   * identity's own account is its principal id. The principal's
   * `identity_chain_principals` row gives its profile id. 6529.io's
   * consolidations play no part. None while that day is before
   * `oldestCurrentDay`: a roster the job stopped recording is not shown as
   * current.
   */
  async findValidatingIdentities(
    oldestCurrentDay: number
  ): Promise<ValidatingIdentity[]> {
    return this.db.execute<ValidatingIdentity>(
      `select p.profile_id, min(a.first_day) as first_day
       from ${VALIDATOR_ACCOUNTS_TABLE} a
       left join ${IDENTITY_CHAIN_WALLETS_TABLE} b on b.wallet = a.wallet
       join ${IDENTITY_CHAIN_PRINCIPALS_TABLE} p
         on p.principal_id = case when a.wallet is null then a.account else b.principal_id end
       group by p.profile_id
       having max(a.last_day) = (select max(day) from ${VALIDATOR_ROSTER_DAYS_TABLE})
         and max(a.last_day) >= :oldestCurrentDay`,
      { oldestCurrentDay }
    );
  }
}

export const validatorAccountsDb = new ValidatorAccountsDb(dbSupplier);
