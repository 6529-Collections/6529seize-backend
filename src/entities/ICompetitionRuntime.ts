import {
  Column,
  Entity,
  Index,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  Unique
} from 'typeorm';
import {
  COMPETITION_VOTE_HISTORY_TABLE,
  COMPETITION_VOTE_ACTIVITY_MIGRATION_TABLE,
  COMPETITION_SCORE_HISTORY_TABLE,
  COMPETITION_ENTRY_RUNTIME_TABLE,
  COMPETITION_WINNER_VOTES_TABLE,
  COMPETITION_OUTCOME_AWARDS_TABLE,
  COMPETITION_OUTBOX_TABLE,
  COMPETITION_EVENT_EFFECTS_TABLE,
  COMPETITION_CLAIMS_TABLE
} from '@/constants';

/** A competition's retained logs in the order its Activity list pages them. */
export const COMPETITION_VOTE_HISTORY_RETAINED_TIME_INDEX = {
  name: 'idx_competition_vote_history_retained_time',
  columns: [
    'competition_id',
    'activity_only',
    'activity_created_at',
    'legacy_activity_id'
  ]
};

/** Finds a competition's retained logs that have no stored id, without a scan. */
export const COMPETITION_VOTE_HISTORY_RETAINED_ID_INDEX = {
  name: 'idx_competition_vote_history_retained_id',
  columns: ['competition_id', 'activity_only', 'legacy_activity_id']
};

/** A sequence is required to order two accepted votes in the same millisecond. */
@Entity(COMPETITION_VOTE_HISTORY_TABLE)
@Index('idx_competition_vote_history_sequence', ['competition_id', 'sequence'])
@Index('idx_competition_vote_history_entry_time', [
  'competition_id',
  'entry_id',
  'occurred_at',
  'sequence'
])
@Index('idx_competition_vote_history_time', [
  'competition_id',
  'occurred_at',
  'sequence'
])
@Index('idx_competition_vote_history_voter', [
  'competition_id',
  'voter_profile_id'
])
@Index('idx_competition_vote_activity_wave_time', [
  'activity_wave_id',
  'activity_created_at'
])
@Index('idx_competition_vote_activity_drop_time', [
  'activity_target_id',
  'activity_created_at'
])
@Index('idx_competition_vote_activity_actor_time', [
  'activity_profile_id',
  'activity_created_at'
])
@Index('idx_competition_vote_activity_proxy_time', [
  'activity_proxy_id',
  'activity_created_at'
])
@Index('idx_competition_vote_activity_author', ['activity_author_id'])
@Index('idx_competition_vote_activity_time', ['activity_created_at'])
// Installed explicitly with online DDL by dbMigrationsLoop.
@Index(
  COMPETITION_VOTE_HISTORY_RETAINED_TIME_INDEX.name,
  COMPETITION_VOTE_HISTORY_RETAINED_TIME_INDEX.columns,
  { synchronize: false }
)
@Index(
  COMPETITION_VOTE_HISTORY_RETAINED_ID_INDEX.name,
  COMPETITION_VOTE_HISTORY_RETAINED_ID_INDEX.columns,
  { synchronize: false }
)
export class CompetitionVoteHistoryEntity {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  readonly sequence!: number;
  @Column({ type: 'varchar', length: 36, nullable: true })
  readonly competition_id!: string | null;
  @Column({ type: 'varchar', length: 36, nullable: true })
  readonly entry_id!: string | null;
  @Column({ type: 'varchar', length: 100, nullable: true, default: null })
  readonly drop_id!: string | null;
  @Column({ type: 'varchar', length: 100, nullable: true, default: null })
  readonly submitter_id!: string | null;
  @Column({ type: 'varchar', length: 100 })
  readonly voter_profile_id!: string;
  @Column({ type: 'bigint', nullable: true })
  readonly value!: number | null;
  @Column({ type: 'bigint', nullable: true })
  readonly previous_value!: number | null;
  @Column({ type: 'bigint', nullable: true })
  readonly aggregate_value!: number | null;
  @Column({ type: 'bigint', nullable: true })
  readonly credit_delta!: number | null;
  @Column({ type: 'bigint', nullable: true })
  readonly occurred_at!: number | null;
  @Column({ type: 'varchar', length: 100, nullable: true, default: null })
  readonly proxy_id!: string | null;
  @Column({ type: 'json', nullable: true })
  readonly contents!: Record<string, unknown> | null;
  /** Historical display events may have no corresponding vote mutation. */
  @Column({ type: 'boolean', default: false })
  readonly activity_only!: boolean;
  @Column({ type: 'varchar', length: 100, nullable: true, unique: true })
  readonly legacy_activity_id!: string | null;
  @Column({ type: 'varchar', length: 256, nullable: true })
  readonly activity_wave_id!: string | null;
  @Column({ type: 'datetime', nullable: true })
  readonly activity_created_at!: Date | null;
  @Column({ type: 'varchar', length: 100, nullable: true })
  readonly activity_profile_id!: string | null;
  @Column({ type: 'varchar', length: 100, nullable: true })
  readonly activity_target_id!: string | null;
  @Column({ type: 'varchar', length: 100, nullable: true })
  readonly activity_proxy_id!: string | null;
  @Column({ type: 'varchar', length: 256, nullable: true })
  readonly activity_author_id!: string | null;
  @Column({ type: 'json', nullable: true })
  readonly legacy_activity!: Record<string, unknown> | null;
}

@Entity(COMPETITION_VOTE_ACTIVITY_MIGRATION_TABLE)
export class CompetitionVoteActivityMigrationEntity {
  @PrimaryColumn({ type: 'varchar', length: 40 })
  readonly id!: string;
  @Column({ type: 'varchar', length: 100, default: '' })
  readonly after_log_id!: string;
  @Column({ type: 'boolean', default: false })
  readonly backfill_complete!: boolean;
  @Column({ type: 'boolean', default: false })
  readonly reads_enabled!: boolean;
  @Column({ type: 'boolean', default: false })
  readonly writes_retired!: boolean;
}

/** Aggregate and individual voter observations are independent time series.
 * A retained source sequence is never inferred from the other stream. */
@Entity(COMPETITION_SCORE_HISTORY_TABLE)
@Index('idx_competition_score_history_voter', [
  'voter_profile_id',
  'competition_id'
])
@Index('idx_competition_score_history_entry_time', [
  'competition_id',
  'entry_id',
  'occurred_at',
  'sequence'
])
export class CompetitionScoreHistoryEntity {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  readonly competition_id!: string;
  @PrimaryColumn({ type: 'varchar', length: 16 })
  readonly kind!: 'AGGREGATE' | 'VOTER';
  @PrimaryColumn({ type: 'bigint' })
  readonly sequence!: number;
  @Column({ type: 'varchar', length: 36, nullable: true })
  readonly entry_id!: string | null;
  @Column({ type: 'varchar', length: 100 })
  readonly drop_id!: string;
  @Column({ type: 'varchar', length: 100 })
  readonly voter_profile_id!: string;
  @Column({ type: 'bigint' })
  readonly value!: number;
  @Column({ type: 'bigint' })
  readonly occurred_at!: number;
  @Column({ type: 'bigint', nullable: true, default: null })
  readonly mutation_sequence!: number | null;
}

@Entity(COMPETITION_ENTRY_RUNTIME_TABLE)
export class CompetitionEntryRuntimeEntity {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  readonly competition_id!: string;
  @PrimaryColumn({ type: 'varchar', length: 36 })
  readonly entry_id!: string;
  @Column({ type: 'bigint', default: 0 })
  readonly real_time_rating!: number;
  @Column({ type: 'bigint', nullable: true })
  readonly last_increased_at!: number | null;
  @Column({ type: 'bigint', nullable: true })
  readonly over_threshold_since!: number | null;
  @Column({ type: 'bigint' })
  readonly updated_at!: number;
}

@Entity(COMPETITION_WINNER_VOTES_TABLE)
@Index('idx_competition_winner_votes_voter', [
  'competition_id',
  'voter_profile_id'
])
export class CompetitionWinnerVoteEntity {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  readonly decision_id!: string;
  @PrimaryColumn({ type: 'varchar', length: 36 })
  readonly entry_id!: string;
  @PrimaryColumn({ type: 'varchar', length: 100 })
  readonly voter_profile_id!: string;
  @Column({ type: 'varchar', length: 36 })
  readonly competition_id!: string;
  @Column({ type: 'bigint' })
  readonly value!: number;
}

@Entity(COMPETITION_OUTCOME_AWARDS_TABLE)
@Unique('uq_competition_outcome_award', [
  'decision_id',
  'entry_id',
  'outcome_position'
])
@Index('idx_competition_outcome_awards_competition', [
  'competition_id',
  'decision_id'
])
export class CompetitionOutcomeAwardEntity {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  readonly id!: string;
  @Column({ type: 'varchar', length: 36 })
  readonly competition_id!: string;
  @Column({ type: 'varchar', length: 36 })
  readonly decision_id!: string;
  @Column({ type: 'varchar', length: 36 })
  readonly entry_id!: string;
  @Column({ type: 'int' })
  readonly outcome_position!: number;
  @Column({ type: 'json' })
  readonly award!: Record<string, unknown>;
  @Column({ type: 'bigint' })
  readonly created_at!: number;
}

/**
 * The entry a COMPETITION_ENTRY_CREATED event created, NULL for every other
 * event. The two comparisons are the ones the entry-origin check makes on the
 * event JSON, so the column holds exactly the id that check compares. Only
 * created events carry a value, and their id is the new entry's own
 * competition_entries id (varchar(36)), so no other event can overflow it.
 */
export const COMPETITION_OUTBOX_CREATED_ENTRY_EXPRESSION =
  "if(json_unquote(json_extract(`event`,'$.event_type')) = 'COMPETITION_ENTRY_CREATED', json_unquote(json_extract(`event`,'$.competition_entry_id')), NULL)";

/**
 * Finds the event that created an entry without reading the competition's
 * whole outbox. competition_id is part of the key so that MySQL's sampled
 * statistics always rate this index above the (competition_id, created_at)
 * one for the origin check: on its own, a mostly-NULL created_entry_id looks
 * less selective than competition_id once competitions outnumber created
 * entries.
 */
export const COMPETITION_OUTBOX_CREATED_ENTRY_INDEX = {
  name: 'idx_competition_outbox_created_entry',
  columns: ['created_entry_id', 'competition_id']
};

@Entity(COMPETITION_OUTBOX_TABLE)
@Index('idx_competition_outbox_competition_time', [
  'competition_id',
  'created_at'
])
@Index('idx_competition_outbox_pending', [
  'delivered_at',
  'next_attempt_at',
  'lease_until'
])
// Installed by dbMigrationsLoop using explicit online DDL.
@Index(
  COMPETITION_OUTBOX_CREATED_ENTRY_INDEX.name,
  COMPETITION_OUTBOX_CREATED_ENTRY_INDEX.columns,
  { synchronize: false }
)
export class CompetitionOutboxEntity {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  readonly id!: string;
  @Column({ type: 'varchar', length: 36 })
  readonly competition_id!: string;
  @Column({ type: 'varchar', length: 100 })
  readonly wave_id!: string;
  @Column({ type: 'varchar', length: 200, unique: true })
  readonly semantic_key!: string;
  @Column({ type: 'json' })
  readonly event!: Record<string, unknown>;
  @Column({ type: 'bigint' })
  readonly created_at!: number;
  @Column({ type: 'bigint' })
  readonly next_attempt_at!: number;
  @Column({ type: 'int', default: 0 })
  readonly attempts!: number;
  @Column({ type: 'varchar', length: 36, nullable: true })
  readonly lease_token!: string | null;
  @Column({ type: 'bigint', nullable: true })
  readonly lease_until!: number | null;
  @Column({ type: 'bigint', nullable: true })
  readonly delivered_at!: number | null;
  // VIRTUAL: adding it is a metadata-only change and the row stores nothing;
  // only the index above materializes it.
  @Column({
    type: 'varchar',
    length: 36,
    nullable: true,
    insert: false,
    update: false,
    generatedType: 'VIRTUAL',
    asExpression: COMPETITION_OUTBOX_CREATED_ENTRY_EXPRESSION
  })
  readonly created_entry_id!: string | null;
}

/** Finds one recipient's receipts across events (profile merges). */
export const COMPETITION_EVENT_EFFECTS_KEY_INDEX =
  'idx_competition_event_effects_key';

@Entity(COMPETITION_EVENT_EFFECTS_TABLE)
@Unique('uq_competition_event_effect', ['event_id', 'effect_key'])
@Index(COMPETITION_EVENT_EFFECTS_KEY_INDEX, ['effect_key'])
export class CompetitionEventEffectEntity {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  readonly id!: string;
  @Column({ type: 'varchar', length: 36 })
  readonly event_id!: string;
  @Column({ type: 'varchar', length: 160 })
  readonly effect_key!: string;
  @Column({ type: 'json', nullable: true })
  readonly result!: unknown;
  @Column({ type: 'bigint', nullable: true })
  readonly completed_at!: number | null;
}

@Entity(COMPETITION_CLAIMS_TABLE)
@Unique('uq_competition_claim_entry', ['competition_id', 'entry_id'])
export class CompetitionClaimEntity {
  @PrimaryColumn({ type: 'varchar', length: 100 })
  readonly drop_id!: string;
  @Column({ type: 'varchar', length: 36 })
  readonly competition_id!: string;
  @Column({ type: 'varchar', length: 36 })
  readonly entry_id!: string;
  @Column({ type: 'varchar', length: 36 })
  readonly decision_id!: string;
  @Column({ type: 'bigint' })
  readonly created_at!: number;
}
