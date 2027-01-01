import { competitionScoreHistorySql } from '@/competitions/competition-score-history-query';
import { CompetitionScoreResetRepository } from '@/competitions/competition-score-reset.repository';
import { votingCreditReturnsDb } from '@/notifications/voting-credit-returns.db';
import { freezeMemeCollaborationForNativeDecision } from '@/meme-collaborations/meme-collaboration-mint-selection';
import { randomUUID } from 'node:crypto';
import { collections } from '@/collections';
import { readSequentially } from '@/competitions/competition-read-sequence';
import { recordNativePrimaryVoteActivity } from '@/competitions/competition-vote-activity.writer';
import {
  voteActivityColumns,
  voteActivityValuesSql
} from '@/competitions/competition-vote-activity-history';
import {
  nativeScoreSequence,
  NATIVE_SCORE_SEQUENCE_BASE
} from '@/competitions/competition-score-history';
import {
  COMPETITIONS_TABLE,
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_VOTES_TABLE,
  COMPETITION_LEADERBOARD_ENTRIES_TABLE,
  COMPETITION_DECISIONS_TABLE,
  COMPETITION_DECISION_WINNERS_TABLE,
  COMPETITION_PAUSES_TABLE,
  COMPETITION_VOTE_HISTORY_TABLE,
  COMPETITION_ENTRY_RUNTIME_TABLE,
  COMPETITION_WINNER_VOTES_TABLE,
  COMPETITION_OUTCOME_AWARDS_TABLE,
  COMPETITION_OUTBOX_TABLE,
  COMPETITION_LIFECYCLE_EVENTS_TABLE,
  COMPETITION_SCORE_HISTORY_TABLE
} from '@/constants';
import { CompetitionDecisionStatus } from '@/entities/ICompetition';
import { RequestContext } from '@/request.context';
import { BadRequestException } from '@/exceptions';
import { dbSupplier, LazyDbAccessCompatibleService } from '@/sql-executor';
import {
  Competition,
  CompetitionEntry,
  CompetitionPause
} from './competition.types';
import { competitionRepository } from './competition.repository';
import { NativeCompetitionReader } from './native-competition.reader';
import { stableUuid } from './competition-id';
import {
  chunkSqlInListValues,
  SQL_IN_LIST_CHUNK_BYTES,
  SQL_IN_LIST_PAGE_VALUES
} from '@/db/sql-in-list-chunks';
import {
  NativeAward,
  NativeVotePoint
} from './native-competition-runtime.helpers';

export type NativeRuntimeEntry = CompetitionEntry & {
  readonly real_time_rating: number;
  readonly last_increased_at: number | null;
};

export type NativeHistoryRow = {
  readonly kind?: 'AGGREGATE' | 'VOTER';
  readonly entry_id: string;
  readonly voter_profile_id: string;
  readonly value: number;
  readonly aggregate_value: number;
  readonly occurred_at: number;
  readonly sequence: number;
  readonly order_sequence?: number;
};

export type NativeCompetitionEvent = {
  readonly event_id: string;
  readonly event_version: 1;
  readonly event_type: string;
  readonly occurred_at: number;
  readonly wave_id: string;
  readonly competition_id: string;
  readonly competition_entry_id?: string;
  readonly drop_id?: string;
  readonly data: Record<string, unknown>;
};

export type NativeCompetitionOutboxRecord = {
  readonly id: string;
  readonly event: NativeCompetitionEvent;
  readonly lease_token: string;
  readonly attempts: number;
};

export type NativeDecisionWinner = {
  readonly entry_id: string;
  readonly drop_id: string;
  readonly submitter_id: string;
  readonly rank: number;
  readonly final_rating: number;
};

export type NativeDecisionAward = NativeAward & {
  readonly id: string;
  readonly competition_id: string;
  readonly decision_id: string;
  readonly entry_id: string;
};

export type NativeLeaderboardRow = {
  readonly entry: NativeRuntimeEntry;
  readonly rating: number;
  readonly rank: number;
  readonly overThresholdSince: number | null;
  readonly orderingTime?: number;
  readonly decisionRating?: number;
};

type StoredLeaderboardRow = {
  readonly entry_id: string;
  readonly drop_id: string;
  readonly rating: number | string;
  readonly real_time_rating: number | string;
  readonly rank: number | string | null;
  readonly decision_rating: number | string | null;
  readonly over_threshold_since: number | string | null;
  readonly ordering_time: number | string | null;
  readonly published_at: number | string | null;
};

function sameNumber(
  stored: number | string | null | undefined,
  next: number | null | undefined
): boolean {
  if (stored === null || stored === undefined)
    return next === null || next === undefined;
  return next !== null && next !== undefined && Number(stored) === next;
}

/**
 * Whether saving `row` changes what clients read from the stored row. In a
 * time-locked competition every refresh restamps `ordering_time` and
 * `published_at` with the snapshot time, so those count only when a row is
 * first published; elsewhere `ordering_time` breaks rating ties and counts.
 */
function leaderboardRowChanged(
  stored: StoredLeaderboardRow | undefined,
  row: NativeLeaderboardRow,
  now: number,
  timeLocked: boolean
): boolean {
  if (!stored) return true;
  if (timeLocked && stored.published_at === null) return true;
  return (
    stored.drop_id !== row.entry.drop_id ||
    !sameNumber(stored.rating, row.rating) ||
    !sameNumber(stored.real_time_rating, row.entry.real_time_rating) ||
    !sameNumber(stored.rank, row.rank) ||
    !sameNumber(stored.decision_rating, row.decisionRating ?? row.rating) ||
    !sameNumber(stored.over_threshold_since, row.overThresholdSince) ||
    (!timeLocked && !sameNumber(stored.ordering_time, row.orderingTime ?? now))
  );
}

function safeAggregateRating(value: number | string): number {
  const rating = Number(value);
  if (!Number.isSafeInteger(rating))
    throw new BadRequestException(
      'Entry aggregate vote must remain within the safe integer range'
    );
  return rating;
}

/** Outbox events that carry a decision's results, delivered first. */
export const PRIORITY_OUTBOX_EVENT_TYPES: readonly string[] = [
  'COMPETITION_DECISION_COMPLETED',
  'COMPETITION_OUTCOME_CREATED',
  'COMPETITION_ENTRY_STATUS_CHANGED'
];

/** All state changes require the caller's competition row lock. The lock is
 * also the execution lease: it is released atomically with commit/rollback. */
export class NativeCompetitionRuntimeRepository extends LazyDbAccessCompatibleService {
  private readonly scoreResets = new CompetitionScoreResetRepository(
    () => this.db
  );
  private requireTransaction(ctx: RequestContext): void {
    if (!ctx.connection)
      throw new Error('Native competition runtime requires a transaction');
  }

  private async query<T>(
    operation: string,
    sql: string,
    params: Record<string, unknown>,
    ctx: RequestContext
  ): Promise<T[]> {
    const name = `${this.constructor.name}->${operation}`;
    try {
      ctx.timer?.start(name);
      return await this.db.execute<T>(
        sql,
        params,
        ctx.connection ? { wrappedConnection: ctx.connection } : undefined
      );
    } finally {
      ctx.timer?.stop(name);
    }
  }

  /**
   * Active, published competitions after `afterId` in id order; with
   * `throughId`, only up to and including that id.
   */
  public async discoverCompetitions(
    afterId: string,
    limit: number,
    ctx: RequestContext,
    throughId?: string
  ): Promise<string[]> {
    const rows = await this.query<{ id: string }>(
      'discoverCompetitions',
      `select id from ${COMPETITIONS_TABLE}
      where execution_mode = 'ACTIVE' and lifecycle = 'PUBLISHED'
      and id > :afterId${throughId === undefined ? '' : ' and id <= :throughId'}
      order by id asc limit :limit`,
      { afterId, limit, ...(throughId === undefined ? {} : { throughId }) },
      ctx
    );
    return rows.map((row) => row.id);
  }

  /**
   * ACTIVE, PUBLISHED competitions holding votes an overvote revocation could
   * reduce, read without locking. With a voter: that voter's votes on active
   * entries, of any value (as `getVoterActiveVotes` reads them). Without one:
   * any non-zero vote on an active entry (as TDH overvoter discovery reads
   * them). A competition without such votes has nothing to revoke, so the
   * caller locks only these, and re-checks each under its lock.
   */
  public async findOvervoteCandidateCompetitions(
    afterId: string,
    limit: number,
    voterProfileId: string | null,
    ctx: RequestContext
  ): Promise<string[]> {
    // Both branches are constant SQL; the voter id stays a bound parameter.
    const voteFilter =
      voterProfileId === null
        ? 'v.value <> 0'
        : 'v.voter_profile_id = :voterProfileId';
    const rows = await this.query<{ id: string }>(
      'findOvervoteCandidateCompetitions',
      `select c.id from ${COMPETITIONS_TABLE} c
      where c.execution_mode = 'ACTIVE' and c.lifecycle = 'PUBLISHED'
      and c.id > :afterId
      and exists (
        select 1 from ${COMPETITION_VOTES_TABLE} v
        join ${COMPETITION_ENTRIES_TABLE} e
          on e.id = v.entry_id and e.competition_id = v.competition_id
        where v.competition_id = c.id and e.status = 'ACTIVE' and ${voteFilter}
      )
      order by c.id asc limit :limit`,
      { afterId, limit, voterProfileId },
      ctx
    );
    return rows.map((row) => row.id);
  }

  /**
   * The competition as of the transaction's snapshot, without locking it.
   * For computing a leaderboard off the lock (see leaderboardInputsMark).
   */
  public async readCompetition(
    competitionId: string,
    ctx: RequestContext
  ): Promise<Competition | null> {
    this.requireTransaction(ctx);
    const record = await competitionRepository.findCompetitionRecordById(
      competitionId,
      ctx
    );
    if (!record) return null;
    return new NativeCompetitionReader(
      competitionRepository,
      ctx
    ).getCompetition(record, Date.now());
  }

  /**
   * A fingerprint of everything a leaderboard is computed from: score history,
   * entries and their runtime ratings, pauses, the outbox (entry revisions
   * reset scores through it) and the competition's configuration and
   * schedule. A leaderboard computed off the lock is written only if this is
   * unchanged under the lock.
   *
   * Every writer of these rows holds the competition row lock, so their
   * commits are serialized per competition. Score history is append-only and
   * each vote or reconciliation takes a new, higher sequence, so the highest
   * sequence per kind is enough; the outbox is insert-only, so its latest
   * created_at is. Both are single index probes: counting the largest
   * competition's 233k history rows took 149 ms of the old mark's 173 ms.
   */
  public async leaderboardInputsMark(
    competitionId: string,
    ctx: RequestContext
  ): Promise<string> {
    this.requireTransaction(ctx);
    const [row] = await this.query<{ mark: string }>(
      'leaderboardInputsMark',
      `select concat_ws('|',
        greatest(
          coalesce((select max(sequence) from ${COMPETITION_SCORE_HISTORY_TABLE}
            where competition_id = :competitionId and kind = 'AGGREGATE'), 0),
          coalesce((select max(sequence) from ${COMPETITION_SCORE_HISTORY_TABLE}
            where competition_id = :competitionId and kind = 'VOTER'), 0)),
        (select concat(count(*), ':', coalesce(sum(status = 'ACTIVE'), 0), ':', coalesce(max(submitted_at), 0), ':',
            coalesce(max(withdrawn_at), 0), ':', coalesce(max(disqualified_at), 0), ':', coalesce(max(won_at), 0))
          from ${COMPETITION_ENTRIES_TABLE} where competition_id = :competitionId),
        (select concat(count(*), ':', coalesce(max(updated_at), 0), ':', coalesce(sum(real_time_rating), 0))
          from ${COMPETITION_ENTRY_RUNTIME_TABLE} where competition_id = :competitionId),
        (select concat(count(*), ':', coalesce(sum(start_time), 0), ':', coalesce(sum(coalesce(end_time, 0)), 0), ':', coalesce(sum(end_time is null), 0))
          from ${COMPETITION_PAUSES_TABLE} where competition_id = :competitionId),
        (select coalesce(max(created_at), 0)
          from ${COMPETITION_OUTBOX_TABLE} where competition_id = :competitionId),
        (select concat(config_version, ':', lifecycle, ':', coalesce(cast(decision_config as char), ''))
          from ${COMPETITIONS_TABLE} where id = :competitionId)
      ) as mark`,
      { competitionId },
      ctx
    );
    return String(row?.mark ?? '');
  }

  public async lockCompetition(
    competitionId: string,
    ctx: RequestContext
  ): Promise<Competition | null> {
    this.requireTransaction(ctx);
    const rows = await this.query<{ id: string }>(
      'lockCompetition',
      `select id from ${COMPETITIONS_TABLE} where id = :competitionId for update`,
      { competitionId },
      ctx
    );
    if (!rows.length) return null;
    const record = await competitionRepository.findCompetitionRecordById(
      competitionId,
      ctx
    );
    if (!record) return null;
    return new NativeCompetitionReader(
      competitionRepository,
      ctx
    ).getCompetition(record, Date.now());
  }

  public async listActiveEntries(
    competitionId: string,
    ctx: RequestContext
  ): Promise<NativeRuntimeEntry[]> {
    const rows = await this.query<NativeRuntimeEntry>(
      'listActiveEntries',
      `select e.*,
      coalesce(r.real_time_rating, 0) as real_time_rating, r.last_increased_at
      from ${COMPETITION_ENTRIES_TABLE} e left join ${COMPETITION_ENTRY_RUNTIME_TABLE} r
      on r.competition_id = e.competition_id and r.entry_id = e.id
      where e.competition_id = :competitionId and e.status = 'ACTIVE'
      order by e.submitted_at asc, e.id asc`,
      { competitionId },
      ctx
    );
    return rows.map((row) => ({
      ...row,
      submitted_at: Number(row.submitted_at),
      real_time_rating: safeAggregateRating(row.real_time_rating),
      last_increased_at:
        row.last_increased_at === null ? null : Number(row.last_increased_at)
    }));
  }

  public async listHistory(
    competitionId: string,
    ctx: RequestContext
  ): Promise<NativeHistoryRow[]> {
    return this.listScoreHistory(competitionId, false, ctx);
  }

  public async listAggregateHistory(
    competitionId: string,
    ctx: RequestContext
  ): Promise<NativeHistoryRow[]> {
    return this.listScoreHistory(competitionId, true, ctx);
  }

  private async listScoreHistory(
    competitionId: string,
    aggregateOnly: boolean,
    ctx: RequestContext
  ): Promise<NativeHistoryRow[]> {
    if (!ctx.connection) {
      return this.executeNativeQueriesInTransaction(
        (connection) =>
          this.listScoreHistory(competitionId, aggregateOnly, {
            ...ctx,
            connection
          }),
        { isolationLevel: 'REPEATABLE READ' }
      );
    }
    // Product callers already hold the competition lock or own a repeatable-read
    // snapshot. Do not cache this flag across calls: rollback must take effect
    // immediately. Disabling never deletes projections; an in-flight reader can
    // finish safely against its snapshot while new loads choose the legacy path.
    const projected = (await this.scoreResets.progress(ctx)).reads_enabled;
    const rows = await this.query<NativeHistoryRow>(
      aggregateOnly ? 'listAggregateHistory' : 'listHistory',
      competitionScoreHistorySql(projected, aggregateOnly),
      { competitionId, base: NATIVE_SCORE_SEQUENCE_BASE },
      ctx
    );
    return rows.map((row) => ({
      ...row,
      value: Number(row.value),
      aggregate_value: safeAggregateRating(row.aggregate_value),
      occurred_at: Number(row.occurred_at),
      sequence: Number(row.sequence),
      order_sequence: Number(row.order_sequence)
    }));
  }

  public async listActiveVoters(
    competitionId: string,
    ctx: RequestContext
  ): Promise<string[]> {
    const rows = await this.query<{ voter_profile_id: string }>(
      'listActiveVoters',
      `select distinct v.voter_profile_id
      from ${COMPETITION_VOTES_TABLE} v join ${COMPETITION_ENTRIES_TABLE} e on e.id = v.entry_id and e.competition_id = v.competition_id
      where v.competition_id = :competitionId and e.status = 'ACTIVE' and v.value <> 0 order by v.voter_profile_id asc`,
      { competitionId },
      ctx
    );
    return rows.map((row) => row.voter_profile_id);
  }

  public async getVoterActiveVotes(
    competitionId: string,
    voterProfileId: string,
    ctx: RequestContext
  ): Promise<{ entryId: string; value: number }[]> {
    const rows = await this.query<{ entryId: string; value: number }>(
      'getVoterActiveVotes',
      `select v.entry_id as entryId, v.value
      from ${COMPETITION_VOTES_TABLE} v join ${COMPETITION_ENTRIES_TABLE} e on e.id = v.entry_id and e.competition_id = v.competition_id
      where v.competition_id = :competitionId and v.voter_profile_id = :voterProfileId and e.status = 'ACTIVE'
      order by v.updated_at asc, v.entry_id asc`,
      { competitionId, voterProfileId },
      ctx
    );
    return rows.map((row) => ({ ...row, value: Number(row.value) }));
  }

  /**
   * `getVoterActiveVotes` for many voters, one statement per page of at most
   * 100 voters and 12 KB of ids, so no statement reaches the proxy pin size.
   * Each voter's votes keep that
   * method's order. A page whose rows name a voter not exactly as requested
   * (ids equal under the column collation) is read voter by voter instead, so
   * every voter gets exactly the rows `getVoterActiveVotes` would return.
   */
  public async getVotersActiveVotes(
    competitionId: string,
    voterProfileIds: readonly string[],
    ctx: RequestContext
  ): Promise<Map<string, { entryId: string; value: number }[]>> {
    const votes = new Map<string, { entryId: string; value: number }[]>();
    await readSequentially(
      chunkSqlInListValues(
        voterProfileIds,
        SQL_IN_LIST_CHUNK_BYTES,
        SQL_IN_LIST_PAGE_VALUES
      ),
      async (page) => {
        const rows = await this.query<{
          voterProfileId: string;
          entryId: string;
          value: number;
        }>(
          'getVotersActiveVotes',
          `select v.voter_profile_id as voterProfileId, v.entry_id as entryId, v.value
          from ${COMPETITION_VOTES_TABLE} v join ${COMPETITION_ENTRIES_TABLE} e on e.id = v.entry_id and e.competition_id = v.competition_id
          where v.competition_id = :competitionId and v.voter_profile_id in (:voterProfileIds) and e.status = 'ACTIVE'
          order by v.voter_profile_id asc, v.updated_at asc, v.entry_id asc`,
          { competitionId, voterProfileIds: page },
          ctx
        );
        // Rows are keyed by voter: a row naming a voter not exactly as
        // requested, or two requested voters equal by case (both could match
        // one stored id), would be ambiguous. listActiveVoters' DISTINCT
        // already returns collation-distinct ids; this guards other callers.
        const requested = new Set(page);
        const caseDistinct =
          new Set(page.map((voter) => voter.toLowerCase())).size ===
          page.length;
        if (
          !caseDistinct ||
          rows.some((row) => !requested.has(row.voterProfileId))
        ) {
          await readSequentially(page, async (voterProfileId) => {
            votes.set(
              voterProfileId,
              await this.getVoterActiveVotes(competitionId, voterProfileId, ctx)
            );
          });
          return;
        }
        for (const voterProfileId of page) votes.set(voterProfileId, []);
        for (const row of rows)
          votes.get(row.voterProfileId)!.push({
            entryId: row.entryId,
            value: Number(row.value)
          });
      }
    );
    return votes;
  }

  /**
   * The time of each given entry's latest score history row; entries without
   * history are absent. Every history writer holds the competition lock the
   * caller holds, so this locking read sees a vote committed just before
   * this transaction took that lock even when its snapshot is older, and the
   * shared locks it takes contend with no writer. One statement per page of
   * entries: MAX per entry over (competition_id, entry_id, occurred_at, ...)
   * is answered from the index.
   */
  public async latestEntryHistoryTimes(
    competitionId: string,
    entryIds: readonly string[],
    ctx: RequestContext
  ): Promise<Map<string, number>> {
    this.requireTransaction(ctx);
    const latest = new Map<string, number>();
    await readSequentially(
      chunkSqlInListValues(
        Array.from(new Set(entryIds)),
        SQL_IN_LIST_CHUNK_BYTES,
        SQL_IN_LIST_PAGE_VALUES
      ),
      async (page) => {
        const rows = await this.query<{
          entry_id: string;
          occurred_at: number | string;
        }>(
          'latestEntryHistoryTimes',
          `select entry_id, max(occurred_at) as occurred_at
          from ${COMPETITION_SCORE_HISTORY_TABLE}
          force index (idx_competition_score_history_entry_time)
          where competition_id = :competitionId and entry_id in (:entryIds)
          group by entry_id for share`,
          { competitionId, entryIds: page },
          ctx
        );
        for (const row of rows)
          latest.set(row.entry_id, Number(row.occurred_at));
      }
    );
    return latest;
  }

  public async replaceVoteForReconciliation(
    params: {
      competitionId: string;
      entryId: string;
      voterProfileId: string;
      value: number;
      occurredAt: number;
    },
    ctx: RequestContext
  ): Promise<void> {
    this.requireTransaction(ctx);
    await this.query(
      'replaceVoteForReconciliation',
      `update ${COMPETITION_VOTES_TABLE} set value = :value,
      credit_spent = abs(:value), updated_at = :occurredAt where competition_id = :competitionId and entry_id = :entryId and voter_profile_id = :voterProfileId`,
      params,
      ctx
    );
  }

  public async recordVoteChange(
    params: {
      competitionId: string;
      entryId: string;
      voterProfileId: string;
      previousVote: number;
      value: number;
      occurredAt: number;
      proxyId?: string | null;
      reason?: string;
    },
    ctx: RequestContext
  ): Promise<void> {
    this.requireTransaction(ctx);
    if (params.previousVote === params.value) return;
    const [entry] = await this.query<{
      wave_id: string;
      drop_id: string;
      submitter_id: string;
      legacy_primary: number | null;
    }>(
      'recordVoteChange',
      `select e.wave_id, e.drop_id, e.submitter_id, c.legacy_wave_id = c.wave_id as legacy_primary
      from ${COMPETITION_ENTRIES_TABLE} e join ${COMPETITIONS_TABLE} c on c.id = e.competition_id
      where e.competition_id = :competitionId and e.id = :entryId and e.status = 'ACTIVE'`,
      params,
      ctx
    );
    if (!entry) throw new Error('Native vote history requires an active entry');
    const [aggregate] = await this.query<{ value: string }>(
      'recordVoteChange',
      `select cast(coalesce(sum(value), 0) as char) as value from ${COMPETITION_VOTES_TABLE}
      where competition_id = :competitionId and entry_id = :entryId`,
      params,
      ctx
    );
    // Keep the exact SQL sum until its representability is checked. Throwing
    // here rolls back the caller's vote, receipt and metrics transaction too.
    const aggregateValue = safeAggregateRating(aggregate.value);
    const increasedAt =
      params.value > params.previousVote ? params.occurredAt : null;
    const activityWaveId =
      Number(entry.legacy_primary) === 1 ? entry.wave_id : null;
    await this.query(
      'recordVoteChange',
      `insert into ${COMPETITION_ENTRY_RUNTIME_TABLE}
      (competition_id, entry_id, real_time_rating, last_increased_at, over_threshold_since, updated_at)
      values (:competitionId, :entryId, :aggregateValue, :increasedAt, null, :occurredAt)
      on duplicate key update real_time_rating = :aggregateValue, last_increased_at = coalesce(:increasedAt, last_increased_at), updated_at = :occurredAt`,
      { ...params, aggregateValue, increasedAt },
      ctx
    );
    await this.query(
      'recordVoteChange',
      `insert into ${COMPETITION_VOTE_HISTORY_TABLE}
      (competition_id, entry_id, voter_profile_id, value, previous_value,
       aggregate_value, credit_delta, occurred_at, proxy_id, contents, drop_id,
       submitter_id, ${voteActivityColumns})
      values (:competitionId, :entryId, :voterProfileId, :value, :previousVote,
       :aggregateValue, :creditDelta, :occurredAt, :proxyId, :contents, :dropId,
       :submitterId, ${voteActivityValuesSql(':proxyId')})`,
      {
        ...params,
        aggregateValue,
        proxyId: params.proxyId ?? null,
        dropId: entry.drop_id,
        submitterId: entry.submitter_id,
        activityWaveId,
        contents: JSON.stringify({
          oldVote: params.previousVote,
          newVote: params.value,
          ...(params.reason ? { reason: params.reason } : {})
        }),
        creditDelta: Math.abs(params.value) - Math.abs(params.previousVote)
      },
      ctx
    );
    const sequence = await this.getLastInsertId(ctx.connection!);
    await this.query(
      'recordVoteScoreHistory',
      `insert into ${COMPETITION_SCORE_HISTORY_TABLE}
      (competition_id,kind,sequence,entry_id,drop_id,voter_profile_id,value,occurred_at,mutation_sequence)
      values (:competitionId,'AGGREGATE',:scoreSequence,:entryId,:dropId,'',:aggregateValue,:occurredAt,:sequence),
      (:competitionId,'VOTER',:scoreSequence,:entryId,:dropId,:voterProfileId,:value,:occurredAt,:sequence)`,
      {
        ...params,
        dropId: entry.drop_id,
        aggregateValue,
        scoreSequence: nativeScoreSequence(sequence),
        sequence
      },
      ctx
    );
    if (activityWaveId !== null) {
      await recordNativePrimaryVoteActivity(this.db, params, sequence, ctx);
    }
    await this.enqueueEvent(
      {
        key: `vote:${sequence}`,
        event_type: 'COMPETITION_VOTE_CHANGED',
        wave_id: entry.wave_id,
        competition_id: params.competitionId,
        competition_entry_id: params.entryId,
        drop_id: entry.drop_id,
        occurred_at: params.occurredAt,
        data: { aggregate_rating: aggregateValue, version: sequence }
      },
      ctx
    );
  }

  /**
   * Saves the leaderboard snapshot and resolves whether it changed what
   * clients read: an entry added, removed, or with a different rating,
   * real-time rating, rank, decision rating, threshold time or tie order.
   * Callers send COMPETITION_LEADERBOARD_UPDATED only when it did.
   */
  public async saveLeaderboard(
    competitionId: string,
    entries: readonly NativeLeaderboardRow[],
    now: number,
    ctx: RequestContext,
    { timeLocked = false }: { timeLocked?: boolean } = {}
  ): Promise<boolean> {
    this.requireTransaction(ctx);
    const stored = new Map(
      (
        await this.query<StoredLeaderboardRow>(
          'readLeaderboard',
          `select entry_id, drop_id, rating, real_time_rating, \`rank\`, decision_rating,
            over_threshold_since, ordering_time, published_at
          from ${COMPETITION_LEADERBOARD_ENTRIES_TABLE}
          where competition_id = :competitionId`,
          { competitionId },
          ctx
        )
      ).map((row) => [row.entry_id, row])
    );
    const changed = entries.some((row) =>
      leaderboardRowChanged(stored.get(row.entry.id), row, now, timeLocked)
    );
    await readSequentially(
      collections.chunkArray([...entries], 100),
      async (page) => {
        await this.db.bulkUpsert(
          COMPETITION_LEADERBOARD_ENTRIES_TABLE,
          page.map((row) => ({
            competition_id: competitionId,
            entry_id: row.entry.id,
            drop_id: row.entry.drop_id,
            rating: row.rating,
            real_time_rating: row.entry.real_time_rating,
            rank: row.rank,
            submitted_at: row.entry.submitted_at,
            updated_at: now,
            ordering_time: row.orderingTime ?? now,
            decision_rating: row.decisionRating ?? row.rating,
            over_threshold_since: row.overThresholdSince
          })),
          [
            'competition_id',
            'entry_id',
            'drop_id',
            'rating',
            'real_time_rating',
            'rank',
            'submitted_at',
            'updated_at',
            'ordering_time',
            'decision_rating',
            'over_threshold_since'
          ],
          [
            'rating',
            'real_time_rating',
            'rank',
            'updated_at',
            'ordering_time',
            'decision_rating',
            'over_threshold_since'
          ],
          ctx
        );
        const params: Record<string, unknown> = {
          competitionId,
          entryIds: page.map((row) => row.entry.id)
        };
        await this.query(
          'publishLeaderboardSnapshot',
          `update ${COMPETITION_LEADERBOARD_ENTRIES_TABLE} leaderboard
          join ${COMPETITIONS_TABLE} competition on competition.id=leaderboard.competition_id
          set leaderboard.published_at=:now
          where leaderboard.competition_id=:competitionId and leaderboard.entry_id in (:entryIds)
          and cast(coalesce(nullif(json_unquote(json_extract(competition.decision_config,'$.time_lock_ms')),'null'),'0') as signed)>0`,
          { ...params, now },
          ctx
        );
        const cases = page.map((row, index) => {
          params[`entry${index}`] = row.entry.id;
          params[`threshold${index}`] = row.overThresholdSince;
          return `when :entry${index} then :threshold${index}`;
        });
        await this.query(
          'saveLeaderboard',
          `update ${COMPETITION_ENTRY_RUNTIME_TABLE}
        set over_threshold_since = case entry_id ${cases.join(' ')} else over_threshold_since end
        where competition_id = :competitionId and entry_id in (:entryIds)`,
          params,
          ctx
        );
      }
    );
    const removed = await this.query<unknown>(
      'saveLeaderboard',
      `delete lb from ${COMPETITION_LEADERBOARD_ENTRIES_TABLE} lb
      left join ${COMPETITION_ENTRIES_TABLE} e on e.id = lb.entry_id and e.competition_id = lb.competition_id
      where lb.competition_id = :competitionId
        and ((e.id is null and lb.published_at is null) or (e.id is not null and e.status <> 'ACTIVE'))`,
      { competitionId },
      ctx
    );
    return changed || this.db.getAffectedRows(removed) > 0;
  }

  /**
   * An entry's stored place, read with a locking read under the caller's
   * competition lock: a transaction whose snapshot predates that lock (a
   * REPEATABLE READ caller of the drop delete) still reads the place the
   * latest leaderboard write left. Null without a row or a place.
   */
  public async lockLeaderboardRank(
    competitionId: string,
    entryId: string,
    ctx: RequestContext
  ): Promise<number | null> {
    this.requireTransaction(ctx);
    const [row] = await this.query<{ rank: number | string | null }>(
      'lockLeaderboardRank',
      `select \`rank\` from ${COMPETITION_LEADERBOARD_ENTRIES_TABLE}
      where competition_id = :competitionId and entry_id = :entryId for update`,
      { competitionId, entryId },
      ctx
    );
    return row?.rank == null ? null : Number(row.rank);
  }

  /**
   * Closes the gap a removed entry leaves in a stored leaderboard: every
   * active entry placed below `removedRank` moves up one place, which is the
   * place a recomputation of the same standings gives it. An entry tied with
   * the removed one shares its place and keeps it. Rows whose entry is gone
   * (retained published snapshots) are never ranked by saveLeaderboard and
   * stay as they are. Returns whether any place moved.
   */
  public async closeLeaderboardRankGap(
    competitionId: string,
    removedRank: number,
    ctx: RequestContext
  ): Promise<boolean> {
    this.requireTransaction(ctx);
    const moved = await this.query<unknown>(
      'closeLeaderboardRankGap',
      `update ${COMPETITION_LEADERBOARD_ENTRIES_TABLE} lb
      join ${COMPETITION_ENTRIES_TABLE} e on e.id = lb.entry_id and e.competition_id = lb.competition_id
      set lb.\`rank\` = lb.\`rank\` - 1
      where lb.competition_id = :competitionId and e.status = 'ACTIVE' and lb.\`rank\` > :removedRank`,
      { competitionId, removedRank },
      ctx
    );
    return this.db.getAffectedRows(moved) > 0;
  }

  public async listPauses(
    competitionId: string,
    ctx: RequestContext
  ): Promise<CompetitionPause[]> {
    const rows = await this.query<CompetitionPause>(
      'listPauses',
      `select * from ${COMPETITION_PAUSES_TABLE} where competition_id = :competitionId order by start_time asc, id asc`,
      { competitionId },
      ctx
    );
    return rows.map((row) => ({
      ...row,
      start_time: Number(row.start_time),
      end_time: row.end_time === null ? null : Number(row.end_time)
    }));
  }

  public async decisionProgress(
    competitionId: string,
    ctx: RequestContext
  ): Promise<{ latest: number | null; completed: number }> {
    const [row] = await this.query<{
      latest: number | null;
      completed: number;
    }>(
      'decisionProgress',
      `select max(scheduled_at) as latest,
      coalesce(sum(case when status = 'COMPLETED' then 1 else 0 end), 0) as completed from ${COMPETITION_DECISIONS_TABLE} where competition_id = :competitionId`,
      { competitionId },
      ctx
    );
    return {
      latest: row.latest === null ? null : Number(row.latest),
      completed: Number(row.completed)
    };
  }

  public async saveDecision(
    params: {
      competition: Competition;
      scheduledAt: number;
      now: number;
      winners: readonly NativeDecisionWinner[];
      awards: ReadonlyMap<string, readonly NativeAward[]>;
      voterPoints: ReadonlyMap<
        string,
        ReadonlyMap<string, readonly NativeVotePoint[]>
      >;
      finalVote: (points: readonly NativeVotePoint[]) => number;
      skipped: boolean;
      decisionKey?: string;
    },
    ctx: RequestContext
  ): Promise<string> {
    this.requireTransaction(ctx);
    const competitionId = params.competition.id;
    const decisionId = stableUuid(
      competitionId,
      `decision:${params.scheduledAt}`
    );
    const existing = await this.query<{ id: string }>(
      'saveDecision',
      `select id from ${COMPETITION_DECISIONS_TABLE} where id = :decisionId`,
      { decisionId },
      ctx
    );
    if (existing.length && !params.decisionKey) return decisionId;
    if (!existing.length)
      await this.query(
        'saveDecision',
        `insert into ${COMPETITION_DECISIONS_TABLE}
      (id, competition_id, scheduled_at, decided_at, status, execution_key, created_at)
      values (:decisionId, :competitionId, :scheduledAt, :now, :status, :executionKey, :now)`,
        {
          decisionId,
          competitionId,
          scheduledAt: params.scheduledAt,
          now: params.now,
          status: params.skipped
            ? CompetitionDecisionStatus.CANCELLED
            : CompetitionDecisionStatus.COMPLETED,
          executionKey: `native:${competitionId}:${params.scheduledAt}`
        },
        ctx
      );
    for (const winner of params.winners) {
      await votingCreditReturnsDb.capture(
        {
          competitionId,
          entryId: winner.entry_id,
          reason: 'WIN',
          occurredAt: params.now
        },
        ctx
      );
      await this.saveWinner(
        {
          competitionId,
          decisionId,
          winner,
          scheduledAt: params.scheduledAt,
          now: params.now
        },
        ctx
      );
      await this.enqueueEvent(
        {
          key: `winner:${decisionId}:${winner.entry_id}`,
          event_type: 'COMPETITION_ENTRY_STATUS_CHANGED',
          competition_id: competitionId,
          wave_id: params.competition.wave_id,
          competition_entry_id: winner.entry_id,
          drop_id: winner.drop_id,
          occurred_at: params.now,
          data: {
            previous_status: 'ACTIVE',
            status: 'WINNER',
            decision_id: decisionId
          }
        },
        ctx
      );
      for (const [voterId, points] of Array.from(
        params.voterPoints.get(winner.entry_id)?.entries() ?? []
      )) {
        await this.query(
          'saveDecision',
          `insert into ${COMPETITION_WINNER_VOTES_TABLE}
          (competition_id, decision_id, entry_id, voter_profile_id, value) values (:competitionId, :decisionId, :entryId, :voterId, :value)`,
          {
            competitionId,
            decisionId,
            entryId: winner.entry_id,
            voterId,
            value: params.finalVote(points)
          },
          ctx
        );
      }
      for (const award of params.awards.get(winner.entry_id) ?? []) {
        const id = stableUuid(
          decisionId,
          `award:${winner.entry_id}:${award.outcome_position}`
        );
        await this.query(
          'saveDecision',
          `insert into ${COMPETITION_OUTCOME_AWARDS_TABLE}
          (id, competition_id, decision_id, entry_id, outcome_position, award, created_at)
          values (:id, :competitionId, :decisionId, :entryId, :position, :award, :now)`,
          {
            id,
            competitionId,
            decisionId,
            entryId: winner.entry_id,
            position: award.outcome_position,
            award: JSON.stringify(award),
            now: params.now
          },
          ctx
        );
        await this.enqueueEvent(
          {
            key: `award:${id}`,
            event_type: 'COMPETITION_OUTCOME_CREATED',
            competition_id: competitionId,
            wave_id: params.competition.wave_id,
            competition_entry_id: winner.entry_id,
            drop_id: winner.drop_id,
            occurred_at: params.now,
            data: {
              decision_id: decisionId,
              outcome_award_id: id,
              outcome_position: award.outcome_position
            }
          },
          ctx
        );
      }
    }
    await freezeMemeCollaborationForNativeDecision(params, ctx);
    if (!params.skipped)
      await this.enqueueEvent(
        {
          key: `decision:${decisionId}${params.decisionKey ? `:${params.decisionKey}` : ''}`,
          event_type: 'COMPETITION_DECISION_COMPLETED',
          competition_id: competitionId,
          wave_id: params.competition.wave_id,
          occurred_at: params.now,
          data: {
            decision_id: decisionId,
            scheduled_at: params.scheduledAt,
            winners: params.winners,
            capabilities: params.competition.capabilities
          }
        },
        ctx
      );
    return decisionId;
  }

  private async saveWinner(
    params: {
      competitionId: string;
      decisionId: string;
      winner: NativeDecisionWinner;
      scheduledAt: number;
      now: number;
    },
    ctx: RequestContext
  ): Promise<void> {
    const values = { ...params, ...params.winner };
    await this.query(
      'saveWinner',
      `insert into ${COMPETITION_DECISION_WINNERS_TABLE}
      (decision_id, entry_id, competition_id, \`rank\`, final_rating, created_at)
      values (:decisionId, :entry_id, :competitionId, :rank, :final_rating, :now)`,
      values,
      ctx
    );
    await this.query(
      'saveWinner',
      `update ${COMPETITION_ENTRIES_TABLE} set status = 'WINNER', won_at = :scheduledAt, \`rank\` = :rank,
      decision_id = :decisionId where id = :entry_id and competition_id = :competitionId and status = 'ACTIVE'`,
      values,
      ctx
    );
    await this.query(
      'saveWinner',
      `delete from ${COMPETITION_LEADERBOARD_ENTRIES_TABLE} where competition_id = :competitionId and entry_id = :entry_id`,
      values,
      ctx
    );
  }

  public async updateSchedule(
    competitionId: string,
    nextDecisionTime: number | null,
    now: number,
    ended: boolean,
    ctx: RequestContext
  ): Promise<void> {
    this.requireTransaction(ctx);
    if (ended)
      await this.query(
        'updateSchedule',
        `insert ignore into ${COMPETITION_LIFECYCLE_EVENTS_TABLE}
       (id, competition_id, wave_id, previous_lifecycle, lifecycle, actor_id, created_at)
       select :id, id, wave_id, 'PUBLISHED', 'ENDED', null, :now
       from ${COMPETITIONS_TABLE} where id = :competitionId and lifecycle = 'PUBLISHED'`,
        {
          id: stableUuid(competitionId, 'lifecycle:scheduled-end'),
          competitionId,
          now
        },
        ctx
      );
    await this.query(
      'updateSchedule',
      `update ${COMPETITIONS_TABLE}
      set decision_config = json_set(decision_config, '$.next_decision_time', :nextDecisionTime), updated_at = :now,
      lifecycle = if(:ended, 'ENDED', lifecycle), ended_at = if(:ended, :now, ended_at)
      where id = :competitionId and lifecycle = 'PUBLISHED'`,
      { competitionId, nextDecisionTime, now, ended },
      ctx
    );
  }

  public async listAwardsForDecisions(
    decisionIds: readonly string[],
    ctx: RequestContext
  ): Promise<NativeDecisionAward[]> {
    if (!decisionIds.length) return [];
    const rows = await this.query<{
      id: string;
      competition_id: string;
      decision_id: string;
      entry_id: string;
      award: NativeAward | string;
    }>(
      'listAwardsForDecisions',
      `select id, competition_id, decision_id, entry_id, award from ${COMPETITION_OUTCOME_AWARDS_TABLE}
      where decision_id in (:decisionIds) order by decision_id asc, entry_id asc, outcome_position asc`,
      { decisionIds },
      ctx
    );
    return rows.map(({ award, ...row }) => ({
      ...row,
      ...(typeof award === 'string'
        ? (JSON.parse(award) as NativeAward)
        : award)
    }));
  }

  public async enqueueEvent(
    params: Omit<
      NativeCompetitionEvent,
      'event_id' | 'event_version' | 'data'
    > & { key: string; data?: Record<string, unknown> },
    ctx: RequestContext
  ): Promise<string> {
    this.requireTransaction(ctx);
    const { key, ...values } = params;
    const id = stableUuid(params.competition_id, `event:${key}`);
    const event: NativeCompetitionEvent = {
      ...values,
      event_id: id,
      event_version: 1,
      data: params.data ?? {}
    };
    await this.query(
      'enqueueEvent',
      `insert ignore into ${COMPETITION_OUTBOX_TABLE}
      (id, competition_id, wave_id, semantic_key, event, created_at, next_attempt_at, attempts)
      values (:id, :competitionId, :waveId, :semanticKey, :event, :now, :now, 0)`,
      {
        id,
        competitionId: params.competition_id,
        waveId: params.wave_id,
        semanticKey: `${params.competition_id}:${key}`,
        event: JSON.stringify(event),
        now: params.occurred_at
      },
      ctx
    );
    if (
      params.event_type === 'COMPETITION_ENTRY_UPDATED' &&
      [
        'vote_history_sequence',
        'aggregate_history_sequence',
        'voter_history_sequence'
      ].every((field) => Object.keys(params.data ?? {}).includes(field))
    ) {
      // Semantic keys identify immutable facts (entry + content revision for
      // reset edits). Preserve insert-ignore's existing first-payload-wins
      // contract on retries: project the stored fact, never the attempted replay.
      await this.scoreResets.projectEvent(id, ctx);
    }
    return id;
  }

  public async claimOutbox(
    params: { now: number; limit: number; leaseMs?: number },
    ctx: RequestContext = {}
  ): Promise<NativeCompetitionOutboxRecord[]> {
    return this.claimPendingOutbox('claimOutbox', params, '', {}, ctx);
  }

  /**
   * Claims pending decision results (completed decisions, their winners'
   * status changes and awards) oldest first, ahead of the rest of the
   * outbox. It reads the same pending rows as claimOutbox.
   */
  public async claimPriorityOutbox(
    params: { now: number; limit: number; leaseMs?: number },
    ctx: RequestContext = {}
  ): Promise<NativeCompetitionOutboxRecord[]> {
    return this.claimPendingOutbox(
      'claimPriorityOutbox',
      params,
      `and json_unquote(json_extract(event, '$.event_type')) in (:priorityEventTypes)`,
      { priorityEventTypes: [...PRIORITY_OUTBOX_EVENT_TYPES] },
      ctx
    );
  }

  private async claimPendingOutbox(
    operation: string,
    params: { now: number; limit: number; leaseMs?: number },
    filterSql: string,
    filterParams: Record<string, unknown>,
    ctx: RequestContext
  ): Promise<NativeCompetitionOutboxRecord[]> {
    if (!ctx.connection)
      return this.executeNativeQueriesInTransaction((connection) =>
        this.claimPendingOutbox(operation, params, filterSql, filterParams, {
          ...ctx,
          connection
        })
      );
    const rows = await this.query<{
      id: string;
      event: NativeCompetitionEvent | string;
      attempts: number;
    }>(
      operation,
      `select id, event, attempts from ${COMPETITION_OUTBOX_TABLE}
      where delivered_at is null and next_attempt_at <= :now and (lease_until is null or lease_until <= :now)
      ${filterSql}
      order by created_at asc, id asc limit :limit for update skip locked`,
      {
        ...filterParams,
        now: params.now,
        limit: Math.max(1, Math.min(100, params.limit))
      },
      ctx
    );
    const result: NativeCompetitionOutboxRecord[] = [];
    for (const row of rows) {
      const leaseToken = randomUUID();
      await this.query(
        operation,
        `update ${COMPETITION_OUTBOX_TABLE} set lease_token = :leaseToken, lease_until = :leaseUntil, attempts = attempts + 1 where id = :id`,
        {
          id: row.id,
          leaseToken,
          leaseUntil: params.now + (params.leaseMs ?? 60_000)
        },
        ctx
      );
      result.push({
        id: row.id,
        event:
          typeof row.event === 'string'
            ? (JSON.parse(row.event) as NativeCompetitionEvent)
            : row.event,
        lease_token: leaseToken,
        attempts: Number(row.attempts) + 1
      });
    }
    return result;
  }

  public async acknowledgeOutbox(
    id: string,
    leaseToken: string,
    now: number,
    ctx: RequestContext = {}
  ): Promise<void> {
    await this.query(
      'acknowledgeOutbox',
      `update ${COMPETITION_OUTBOX_TABLE} set delivered_at = :now, lease_until = null, lease_token = null
      where id = :id and lease_token = :leaseToken and delivered_at is null`,
      { id, leaseToken, now },
      ctx
    );
  }

  public async deferOutbox(
    id: string,
    leaseToken: string,
    now: number,
    ctx: RequestContext = {}
  ): Promise<void> {
    // Yielded delivery should resume promptly. Undo this claim's attempt so
    // successful partial progress does not inflate later failure backoff.
    await this.query(
      'deferOutbox',
      `update ${COMPETITION_OUTBOX_TABLE} set next_attempt_at = :now + 1000, attempts = greatest(attempts - 1, 0), lease_until = null, lease_token = null
       where id = :id and lease_token = :leaseToken and delivered_at is null`,
      { id, leaseToken, now },
      ctx
    );
  }

  public async retryOutbox(
    id: string,
    leaseToken: string,
    now: number,
    ctx: RequestContext = {}
  ): Promise<void> {
    await this.query(
      'retryOutbox',
      `update ${COMPETITION_OUTBOX_TABLE} set next_attempt_at = :now + least(3600000, 1000 * pow(2, least(attempts, 12))), lease_until = null, lease_token = null
      where id = :id and lease_token = :leaseToken and delivered_at is null`,
      { id, leaseToken, now },
      ctx
    );
  }
}

export const nativeCompetitionRuntimeRepository =
  new NativeCompetitionRuntimeRepository(dbSupplier);
