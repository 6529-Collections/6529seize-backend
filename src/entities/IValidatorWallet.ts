import { Column, Entity, PrimaryColumn } from 'typeorm';
import {
  VALIDATOR_WALLET_DAYS_TABLE,
  VALIDATOR_WALLETS_TABLE
} from '@/constants/db-tables';

/**
 * A wallet on the 6529 Network's validator roster of one UTC day (a day
 * number: days since 1970-01-01). Written once by validatorRosterLoop,
 * never updated or deleted.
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
 * Every wallet ever on a roster. `first_day` is the UTC day of the wallet's
 * chain authorization when it was first seen and never changes; `last_day`
 * is the newest roster day it was on. The API reads this table.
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
