import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

export class BaseTransaction {
  @Column({ type: 'datetime' })
  created_at!: Date;

  @Index()
  @PrimaryColumn({ type: 'varchar', length: 100 })
  transaction!: string;

  @Column({ type: 'int' })
  block!: number;

  @Column({ type: 'datetime' })
  transaction_date!: Date;

  @Index()
  @PrimaryColumn({ type: 'varchar', length: 50 })
  from_address!: string;

  @Index()
  @PrimaryColumn({ type: 'varchar', length: 50 })
  to_address!: string;

  @Index()
  @PrimaryColumn({ type: 'varchar', length: 50 })
  contract!: string;

  @Index()
  @PrimaryColumn({ type: 'bigint' })
  token_id!: number;

  @Column({ type: 'int' })
  token_count!: number;

  @Column({ type: 'double' })
  value!: number;

  @Column({ type: 'double' })
  primary_proceeds!: number;

  @Column({ type: 'double' })
  royalties!: number;

  @Column({ type: 'double' })
  gas_gwei!: number;

  @Column({ type: 'double' })
  gas_price!: number;

  @Column({ type: 'double' })
  gas_price_gwei!: number;

  @Column({ type: 'double' })
  gas!: number;

  @Column({ type: 'double', default: 0 })
  eth_price_usd!: number;

  @Column({ type: 'double', default: 0 })
  value_usd!: number;

  @Column({ type: 'double', default: 0 })
  gas_usd!: number;
}

// Type filters test `value`, which no other index of this table holds, so a
// filtered page had to read the row behind every index entry it skipped.
// These two repeat the page order (block, then the primary key; or contract
// first) and end with `value`, so a filtered page is read in order from index
// entries alone. Created online by `dbMigrationsLoop` (see
// src/dbMigrationsLoop/transactions-type-filter-indexes.ts), not by TypeORM.
export const TRANSACTIONS_BLOCK_VALUE_INDEX = {
  name: 'idx_transactions_block_value',
  columns: [
    'block',
    'transaction',
    'from_address',
    'to_address',
    'contract',
    'token_id',
    'value'
  ]
};
export const TRANSACTIONS_CONTRACT_BLOCK_VALUE_INDEX = {
  name: 'idx_transactions_contract_block_value',
  columns: [
    'contract',
    'block',
    'transaction',
    'from_address',
    'to_address',
    'token_id',
    'value'
  ]
};

@Entity('transactions')
@Index(
  TRANSACTIONS_BLOCK_VALUE_INDEX.name,
  TRANSACTIONS_BLOCK_VALUE_INDEX.columns,
  { synchronize: false }
)
@Index(
  TRANSACTIONS_CONTRACT_BLOCK_VALUE_INDEX.name,
  TRANSACTIONS_CONTRACT_BLOCK_VALUE_INDEX.columns,
  { synchronize: false }
)
@Index('idx_transactions_contract_block', ['contract', 'block'])
@Index('idx_transaction_date', ['transaction_date'])
@Index('idx_transaction_block', ['block'])
@Index('idx_contract_token_id', ['contract', 'token_id'])
@Index('idx_mint_price', [
  'contract',
  'token_id',
  'from_address',
  'value',
  'transaction_date'
])
@Index('idx_mint_date', [
  'contract',
  'token_id',
  'from_address',
  'transaction_date'
])
export class Transaction extends BaseTransaction {}

export interface TransactionValue {
  transaction: string;
  value: number;
}
