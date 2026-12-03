import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { UNVERIFIED_MINT_PRICING_ALERTS_TABLE } from '@/constants';

@Entity(UNVERIFIED_MINT_PRICING_ALERTS_TABLE)
@Index(['drop_id'])
@Index(['chain_id', 'contract', 'drop_id', 'next_attempt_at', 'block'])
export class UnverifiedMintPricingAlertEntity {
  @PrimaryColumn({ type: 'int' }) chain_id!: number;
  @PrimaryColumn({ type: 'varchar', length: 42 }) contract!: string;
  @PrimaryColumn({ type: 'varchar', length: 66 }) tx_hash!: string;
  @Column({ type: 'int', default: 0 }) block!: number;
  @Column({ type: 'int', default: 0 }) row_count!: number;
  @Column({ type: 'varchar', length: 255, default: '' })
  trace_categories!: string;
  @Column({ type: 'bigint', default: 0 }) next_attempt_at!: number;
  @Column({ type: 'varchar', length: 36, nullable: true }) drop_id!:
    | string
    | null;
}
