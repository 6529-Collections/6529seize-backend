import {
  COMPETITION_VOTES_TABLE,
  COMPETITION_WINNER_VOTES_TABLE,
  COMPETITION_VOTE_HISTORY_TABLE,
  WAVES_CHAIN_MIRROR_EVENTS_TABLE,
  COMPETITION_LEADERBOARD_ENTRIES_TABLE,
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_ENTRY_RUNTIME_TABLE,
  COMPETITION_DECISION_WINNERS_TABLE
} from '@/constants';
import { DB_TEXT_COLLATION } from '@/db/db-collation';
import { CompetitionEntry } from './competition.types';
import { dbSupplier, LazyDbAccessCompatibleService } from '@/sql-executor';
import { RequestContext } from '@/request.context';
import { chainEntryTotalsSql } from './competition-chain-entry-totals';

type DisplayChanges = {
  timeoutMs: number;
  network: string;
  from: number;
  changes: {
    height: number;
    seq: number;
    voter_profile_id: string;
    created_at: number;
    old_vote: number;
    new_vote: number;
  }[];
};

// The mirror commits the (network, height, seq) marker and durable vote
// together. Exclude marked indexed events in the SAME snapshot as history.
// Above the index, seq is local to the filtered feed; the caller rechecks
// the index cursor after this query and discards the page if it moved.
function combinedLogs(order: 'asc' | 'desc', hint: string) {
  return `select ${hint}id, voter_profile_id, old_vote, new_vote, created_at from (
    (select cast(sequence as char) as id, voter_profile_id, previous_value as old_vote,
            value as new_vote, occurred_at as created_at, 0 as provisional, sequence as position_key, 0 as seq
       from ${COMPETITION_VOTE_HISTORY_TABLE}
      where competition_id=:competitionId and entry_id=:entryId
      order by sequence ${order} limit :prefix)
    union all
    select concat('vote-',height,'-',seq), voter_profile_id, old_vote, new_vote,
           created_at, 1, height, seq from json_table(:edits, '$[*]' columns (
      height bigint path '$.height',
      seq int path '$.seq',
      voter_profile_id varchar(100) character set utf8mb4 collate ${DB_TEXT_COLLATION} path '$.voter_profile_id',
      created_at bigint path '$.created_at',
      old_vote bigint path '$.old_vote',
      new_vote bigint path '$.new_vote'
    )) proposed
    where proposed.height >= :firstUnindexed or not exists (
      select 1 from ${WAVES_CHAIN_MIRROR_EVENTS_TABLE} marker
       where marker.network=:network and marker.height=proposed.height and marker.seq=proposed.seq
    )
  ) combined
   order by provisional ${order}, position_key ${order}, seq ${order} limit :offset,:limit`;
}

export class CompetitionDropVotesDb extends LazyDbAccessCompatibleService {
  private source(entry: CompetitionEntry) {
    return entry.status === 'WINNER'
      ? {
          table: COMPETITION_WINNER_VOTES_TABLE,
          filter: 'and decision_id=:decisionId'
        }
      : { table: COMPETITION_VOTES_TABLE, filter: '' };
  }
  private params(entry: CompetitionEntry) {
    return {
      competitionId: entry.competition_id,
      entryId: entry.id,
      decisionId: entry.decision_id
    };
  }
  async totals(
    entry: CompetitionEntry,
    viewer: string | null,
    ctx: RequestContext
  ) {
    const { table, filter } = this.source(entry);
    const rows = await this.db.execute<{
      total: number;
      count: number;
      user_vote: number;
      snapshot_rows: number;
    }>(
      `with chain_totals as (${chainEntryTotalsSql('e.competition_id=:competitionId and e.id=:entryId')})
       select coalesce((select total from chain_totals),sum(value),0) as total, count(nullif(value,0)) as count, count(*) as snapshot_rows,
       coalesce(max(case when voter_profile_id=:viewer then value end),0) as user_vote
       from ${table} where competition_id=:competitionId and entry_id=:entryId ${filter}`,
      { ...this.params(entry), viewer },
      { wrappedConnection: ctx.connection }
    );
    return {
      total: Number(rows[0].total),
      count: Number(rows[0].count),
      user_vote: Number(rows[0].user_vote),
      voters_count_available:
        entry.status !== 'WINNER' || Number(rows[0].snapshot_rows) > 0
    };
  }
  async score(entry: CompetitionEntry, ctx: RequestContext) {
    const winner = entry.status === 'WINNER';
    const rows = await this.db.execute<{
      rating: number;
      decision_rating: number;
      rank: number | null;
      over_threshold_since: number | null;
    }>(
      winner
        ? `select final_rating as rating, final_rating as decision_rating, \`rank\`, null as over_threshold_since from ${COMPETITION_DECISION_WINNERS_TABLE} where competition_id=:competitionId and entry_id=:entryId and decision_id=:decisionId`
        : `select lb.rating, coalesce(lb.decision_rating,lb.rating,0) as decision_rating, lb.\`rank\`, rt.over_threshold_since
           from ${COMPETITION_LEADERBOARD_ENTRIES_TABLE} lb
           join ${COMPETITION_ENTRIES_TABLE} e
             on e.competition_id=lb.competition_id and e.id=lb.entry_id
           left join ${COMPETITION_ENTRY_RUNTIME_TABLE} rt
             on rt.competition_id=lb.competition_id and rt.entry_id=lb.entry_id
           where lb.competition_id=:competitionId and lb.entry_id=:entryId`,
      this.params(entry),
      { wrappedConnection: ctx.connection }
    );
    return rows[0]
      ? {
          rating: Number(rows[0].rating),
          decision_rating: Number(rows[0].decision_rating),
          over_threshold_since:
            rows[0].over_threshold_since == null
              ? null
              : Number(rows[0].over_threshold_since),
          rank: rows[0].rank === null ? null : Number(rows[0].rank)
        }
      : null;
  }
  async voters(
    entry: CompetitionEntry,
    offset: number,
    limit: number,
    direction: string,
    ctx: RequestContext
  ) {
    const { table, filter } = this.source(entry);
    return this.db.execute<{ voter_id: string; vote: number }>(
      `select voter_profile_id as voter_id, value as vote from ${table}
       where competition_id=:competitionId and entry_id=:entryId ${filter} and value<>0
       order by abs(value) ${direction === 'ASC' ? 'asc' : 'desc'}, voter_profile_id asc limit :offset,:limit`,
      { ...this.params(entry), offset, limit },
      { wrappedConnection: ctx.connection }
    );
  }
  async logs(
    entry: CompetitionEntry,
    offset: number,
    limit: number,
    direction: string,
    ctx: RequestContext,
    overlay?: DisplayChanges
  ) {
    const order = direction === 'ASC' ? 'asc' : 'desc';
    // MySQL uses milliseconds. A zero MAX_EXECUTION_TIME disables the limit.
    if (
      overlay &&
      (!Number.isSafeInteger(overlay.timeoutMs) || overlay.timeoutMs <= 0)
    ) {
      throw new Error('Invalid vote display budget');
    }
    const hint = overlay
      ? `/*+ MAX_EXECUTION_TIME(${overlay.timeoutMs}) */ `
      : '';
    const extra = overlay?.changes.length
      ? {
          edits: JSON.stringify(overlay.changes),
          network: overlay.network,
          firstUnindexed: overlay.from,
          prefix: offset + limit
        }
      : undefined;
    return this.db.execute<{
      id: string;
      voter_profile_id: string;
      old_vote: number;
      new_vote: number;
      created_at: number;
    }>(
      extra
        ? combinedLogs(order, hint)
        : `select ${hint}cast(sequence as char) as id, voter_profile_id, previous_value as old_vote, value as new_vote, occurred_at as created_at
       from ${COMPETITION_VOTE_HISTORY_TABLE} where competition_id=:competitionId and entry_id=:entryId
       order by sequence ${order} limit :offset,:limit`,
      { ...this.params(entry), offset, limit, ...extra },
      { wrappedConnection: ctx.connection }
    );
  }

  async allVoters(entry: CompetitionEntry, ctx: RequestContext) {
    const { table, filter } = this.source(entry);
    return this.db.execute<{ voter_id: string; vote: number }>(
      `select voter_profile_id as voter_id, value as vote from ${table}
       where competition_id=:competitionId and entry_id=:entryId ${filter} and value<>0
       order by value desc, voter_profile_id asc`,
      this.params(entry),
      { wrappedConnection: ctx.connection }
    );
  }

  async distribution(entry: CompetitionEntry, ctx: RequestContext) {
    const { table, filter } = this.source(entry);
    const rows = await this.db.execute<{
      drop_id: string;
      voter_id: string;
      vote: number;
      positive_total: number;
      negative_total: number;
    }>(
      `with votes as (
         select voter_profile_id as voter_id, value as vote from ${table}
         where competition_id=:competitionId and entry_id=:entryId ${filter} and value<>0
       ), totals as (
         select sum(case when vote>0 then vote else 0 end) as positive_total,
                sum(case when vote<0 then vote else 0 end) as negative_total
         from votes
       ), positive_votes as (
         select voter_id, vote from votes where vote>0
         order by vote desc, voter_id asc limit 3
       ), negative_votes as (
         select voter_id, vote from votes where vote<0
         order by vote asc, voter_id asc limit 3
       ), top_votes as (
         select * from positive_votes union all select * from negative_votes
       )
       select :dropId as drop_id, v.voter_id, v.vote, t.positive_total, t.negative_total
       from top_votes v cross join totals t
       order by abs(v.vote) desc, v.voter_id asc`,
      { ...this.params(entry), dropId: entry.drop_id },
      { wrappedConnection: ctx.connection }
    );
    return rows.map((row) => ({
      ...row,
      vote: Number(row.vote),
      positive_total: Number(row.positive_total),
      negative_total: Number(row.negative_total)
    }));
  }
}
export const competitionDropVotesDb = new CompetitionDropVotesDb(dbSupplier);
