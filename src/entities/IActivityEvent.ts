import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { ACTIVITY_EVENTS_TABLE } from '@/constants';

/**
 * Characters `target_id` holds: a chain id (66 characters) of a wave or drop
 * made on the 6529 Network fits. The column was varchar(50);
 * `widenWaveIdColumnsBeforeSchemaSync` widens it before the schema sync, in
 * the same run. Change it only that way: the sync changes a varchar length,
 * in either direction, by dropping the column and adding it back empty.
 */
export const ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH = 100;

@Entity(ACTIVITY_EVENTS_TABLE)
export class ActivityEventEntity {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  readonly id!: bigint;
  @Index('activity_events_target_id_idx')
  @Column({
    type: 'varchar',
    length: ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH,
    nullable: false
  })
  readonly target_id!: string;
  @Index('activity_events_target_type_idx')
  @Column({ type: 'varchar', length: 50, nullable: false })
  readonly target_type!: ActivityEventTargetType;
  @Index('activity_events_action_idx')
  @Column({ type: 'varchar', length: 50, nullable: false })
  readonly action!: ActivityEventAction;
  @Index('activity_events_drop_id_idx', { synchronize: false })
  @Column({ type: 'varchar', length: 100, nullable: true, default: null })
  readonly drop_id!: string | null;
  @Column({ type: 'json', nullable: false })
  readonly data!: string;
  @Column({ type: 'varchar', length: 100, nullable: true, default: null })
  readonly visibility_group_id!: string | null;
  @Column({ type: 'bigint', nullable: false })
  readonly created_at!: number;
  @Index()
  @Column({ type: 'varchar', length: 100, nullable: true, default: null })
  readonly wave_id!: string | null;
  @Index()
  @Column({ type: 'varchar', length: 100, nullable: true, default: null })
  readonly action_author_id!: string | null;
}

export enum ActivityEventTargetType {
  IDENTITY = 'IDENTITY',
  WAVE = 'WAVE',
  DROP = 'DROP'
}

export enum ActivityEventAction {
  DROP_CREATED = 'DROP_CREATED',
  WAVE_CREATED = 'WAVE_CREATED',
  DROP_REPLIED = 'DROP_REPLIED'
}
