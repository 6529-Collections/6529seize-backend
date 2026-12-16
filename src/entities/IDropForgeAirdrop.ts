import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { DROP_FORGE_AIRDROPS_TABLE } from '@/constants';

@Entity(DROP_FORGE_AIRDROPS_TABLE)
@Index('drop_forge_airdrops_claim_idx', ['launch_id'])
@Index('drop_forge_airdrops_tx_idx', ['chain_id', 'hash'], { unique: true })
export class DropForgeAirdropEntity {
  @PrimaryColumn({ type: 'varchar', length: 36 }) id!: string;
  @Column({ type: 'varchar', length: 100 }) launch_id!: string;
  @Column({ type: 'int' }) chain_id!: number;
  @Column({ type: 'varchar', length: 42 }) wallet!: string;
  @Column({ type: 'int', unsigned: true }) nonce!: number;
  @Column({ type: 'json' }) batches!: unknown;
  @Column({ type: 'varchar', length: 66, nullable: true }) hash!: string | null;
  @Column({ type: 'json', nullable: true })
  submission!: { nonce: number; digest: string } | null;
  @Column({ type: 'varchar', length: 66, nullable: true }) replacement_hash!:
    | string
    | null;
  @Column({ type: 'boolean', default: false }) confirmed!: boolean;
}
