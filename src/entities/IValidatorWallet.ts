import { Column, Entity, PrimaryColumn } from 'typeorm';
import {
  VALIDATOR_ACCOUNT_DAYS_TABLE,
  VALIDATOR_ACCOUNTS_TABLE,
  VALIDATOR_ROSTER_DAYS_TABLE,
  VALIDATOR_WALLET_DAYS_TABLE,
  VALIDATOR_WALLETS_TABLE
} from '@/constants/db-tables';

/**
 * A roster day validatorRosterLoop recorded, with or without accounts: the
 * newest one is the day the API's badges are for. Written once per day,
 * never updated.
 */
@Entity(VALIDATOR_ROSTER_DAYS_TABLE)
export class ValidatorRosterDayEntity {
  /** Days since 1970-01-01 (UTC). */
  @PrimaryColumn({ type: 'int' })
  day!: number;

  /** Accounts the job's rule admitted. */
  @Column({ type: 'int' })
  admitted!: number;

  /** Accounts on the chain's `Roster[D]`. */
  @Column({ type: 'int' })
  roster_accounts!: number;

  /**
   * Accounts recorded: every admitted account. On a day recorded before
   * the account tables, the admitted address accounts' wallets.
   */
  @Column({ type: 'int' })
  wallets!: number;
}

/**
 * An account on the 6529 Network's validator roster of one UTC day (a day
 * number: days since 1970-01-01). Written once by validatorRosterLoop,
 * never updated or deleted. The key starts with the day, which every read
 * of this table selects by.
 */
@Entity(VALIDATOR_ACCOUNT_DAYS_TABLE)
export class ValidatorAccountDayEntity {
  @PrimaryColumn({ type: 'int' })
  day!: number;

  /** 32-byte account word, 0x-prefixed lowercase hex. */
  @PrimaryColumn({ type: 'varchar', length: 66 })
  account!: string;
}

/**
 * Every account ever on a roster. `wallet` is an address account's wallet
 * and null for an identity's own account, whose account word is its
 * principal id. `first_day` is the smallest `KeyAuth.changedDay` among the
 * account's NAMED keys, the day they were named, and only ever moves
 * earlier; `last_day` is the newest roster day it was on, and only ever
 * moves later. A wallet recorded before these tables starts with its
 * `validator_wallets` days, copied at the switch. The API reads this table.
 */
@Entity(VALIDATOR_ACCOUNTS_TABLE)
export class ValidatorAccountEntity {
  /** 32-byte account word, 0x-prefixed lowercase hex. */
  @PrimaryColumn({ type: 'varchar', length: 66 })
  account!: string;

  /** Lowercase address; null for an identity's own account. */
  @Column({ type: 'varchar', length: 42, nullable: true, default: null })
  wallet!: string | null;

  @Column({ type: 'int' })
  first_day!: number;

  @Column({ type: 'int' })
  last_day!: number;
}

/**
 * A wallet on a roster day, as the job recorded rosters before the account
 * tables (`validator_account_days`). No longer written. Read only when the
 * account tables don't hold the day before a roster day: the first run
 * after the switch keeps that day's renewals. Kept until the table is
 * dropped.
 */
@Entity(VALIDATOR_WALLET_DAYS_TABLE)
export class ValidatorWalletDayEntity {
  /** Lowercase address. */
  @PrimaryColumn({ type: 'varchar', length: 42 })
  wallet!: string;

  @PrimaryColumn({ type: 'int' })
  day!: number;
}

/**
 * A wallet's first and last roster day, as the job recorded rosters before
 * the account tables (`validator_accounts`). No longer written. Each
 * recording copies the rows whose address account has no
 * `validator_accounts` row yet, so the switch keeps their days. Kept until
 * the table is dropped.
 */
@Entity(VALIDATOR_WALLETS_TABLE)
export class ValidatorWalletEntity {
  /** Lowercase address. */
  @PrimaryColumn({ type: 'varchar', length: 42 })
  wallet!: string;

  @Column({ type: 'int' })
  first_day!: number;

  @Column({ type: 'int' })
  last_day!: number;
}
