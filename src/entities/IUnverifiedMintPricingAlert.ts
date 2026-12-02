import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { UNVERIFIED_MINT_PRICING_ALERTS_TABLE } from '@/constants';

@Entity(UNVERIFIED_MINT_PRICING_ALERTS_TABLE)
@Index(['drop_id'])
export class UnverifiedMintPricingAlertEntity {
  @PrimaryColumn({ type: 'int' }) chain_id!: number;
  @PrimaryColumn({ type: 'varchar', length: 42 }) contract!: string;
  @PrimaryColumn({ type: 'varchar', length: 66 }) tx_hash!: string;
  @Column({ type: 'varchar', length: 36 }) drop_id!: string;
}
