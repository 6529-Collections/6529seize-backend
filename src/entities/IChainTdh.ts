import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import {
  CHAIN_TDH_GROUP,
  CONSOLIDATION_KEY_LENGTH,
  CHAIN_TDH_DAY,
  CHAIN_TDH_WALLET,
  CHAIN_TDH_CARD
} from '@/constants';

// Replace the active row and its child rows in a single transaction.
@Entity(CHAIN_TDH_DAY)
export class ChainTdhDay {
  @PrimaryColumn({ type: 'int' }) readonly id!: number;
  @Column({ type: 'int' }) readonly day!: number;
  @Column({ type: 'bigint' }) readonly cutoff_block!: number;
  @Column({ type: 'varchar', length: 66 }) readonly network!: string;
  @Column({ type: 'bigint' }) readonly height!: number;
  @Column({ type: 'varchar', length: 66 }) readonly state_root!: string;
  @Column({ type: 'varchar', length: 66 }) readonly wallet_root!: string;
  @Column({ type: 'varchar', length: 66 }) readonly token_root!: string;
  @Column({ type: 'bigint' }) readonly membership_height!: number;
  @Column({ type: 'varchar', length: 66 }) readonly membership_head!: string;
  @Column({ type: 'bigint' }) readonly total_tdh!: number;
  @Column({ type: 'int' }) readonly wallet_count!: number;
  @Column({ type: 'int' }) readonly token_count!: number;
}
@Entity(CHAIN_TDH_WALLET)
@Index(['principal_id', 'cid'])
export class ChainTdhWallet {
  @PrimaryColumn({ type: 'varchar', length: 42 }) readonly wallet!: string;
  @Column({ type: 'int' }) readonly day!: number;
  @Column({ type: 'varchar', length: 66 }) readonly cid!: string;
  @Column({ type: 'varchar', length: 66, nullable: true })
  readonly principal_id!: string | null;
  @Column({ type: 'bigint' }) readonly wallet_tdh!: number;
  @Column({ type: 'bigint' }) readonly group_tdh!: number;
}
@Entity(CHAIN_TDH_CARD)
@Index(['principal_id', 'contract', 'token_id'])
@Index(['contract', 'token_id', 'tdh'])
export class ChainTdhCard {
  @PrimaryColumn({ type: 'varchar', length: 66 }) readonly cid!: string;
  @PrimaryColumn({ type: 'varchar', length: 42 }) readonly contract!: string;
  @PrimaryColumn({ type: 'bigint', unsigned: true }) readonly token_id!: number;
  @Column({ type: 'int' }) readonly day!: number;
  @Column({ type: 'varchar', length: 66, nullable: true })
  readonly principal_id!: string | null;
  @Column({ type: 'bigint' }) readonly tdh!: number;
}

@Entity(CHAIN_TDH_GROUP)
@Index(['consolidation_key'], { unique: true })
@Index(['principal_id'])
@Index(['boosted_tdh'])
export class ChainTdhGroup {
  @PrimaryColumn({ type: 'varchar', length: 66 }) readonly cid!: string;
  @Column({ type: 'int' }) readonly day!: number;
  @Column({ type: 'varchar', length: CONSOLIDATION_KEY_LENGTH })
  readonly consolidation_key!: string;
  @Column({ type: 'json' }) readonly wallets!: string;
  @Column({ type: 'varchar', length: 66, nullable: true })
  readonly principal_id!: string | null;
  @Column({ type: 'bigint' }) readonly boosted_tdh!: number;
  @Column({ type: 'bigint' }) boosted_memes_tdh = 0;
  @Column({ type: 'bigint' }) boosted_gradients_tdh = 0;
  @Column({ type: 'bigint' }) boosted_nextgen_tdh = 0;
}
