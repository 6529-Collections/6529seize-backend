import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { MEMES_RUNS, MEMES_OPERATIONS, MEMES_HOLDS } from '@/constants';

// Private source snapshots never enter the V7 launch or reporting queues.
@Entity(MEMES_RUNS)
export class MemesRunEntity {
  @PrimaryColumn({ type: 'int', unsigned: true }) token!: number;
  @Column({ type: 'varchar', length: 66 }) review_id!: string;
  @Column({ type: 'json' }) snapshot!: object;
  @Column({ type: 'int', default: 0 }) revision!: number;
  @Column({ type: 'boolean', default: false }) completed!: boolean;
}
@Entity(MEMES_OPERATIONS)
@Index('memes_unique_tx', ['tx_hash'], { unique: true })
export class MemesOperationEntity {
  @PrimaryColumn({ type: 'int', unsigned: true }) token!: number;
  @PrimaryColumn({ type: 'varchar', length: 96 }) step!: string;
  @Column({ type: 'varchar', length: 66 }) digest!: string;
  @Column({ type: 'varchar', length: 66, nullable: true }) tx_hash!:
    | string
    | null;
  @Column({ type: 'varchar', length: 66, nullable: true }) block_hash!:
    | string
    | null;
  @Column({ type: 'bigint', nullable: true }) block_number!: number | null;
}
@Entity(MEMES_HOLDS)
@Index('memes_holds_by_account', ['account'])
export class MemesHoldEntity {
  @PrimaryColumn({ type: 'int', unsigned: true }) token!: number;
  @PrimaryColumn({ type: 'int' }) allocation!: number;
  @Column({ type: 'varchar', length: 66 }) account!: string;
  @Column({ type: 'varchar', length: 80 }) wei!: string;
}
