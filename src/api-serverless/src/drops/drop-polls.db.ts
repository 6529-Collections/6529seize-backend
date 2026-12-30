import { inSequence } from '@/db/in-sequence';
import {
  CHAIN_POLLS_TABLE,
  DROP_POLL_OPTIONS_TABLE,
  DROP_POLL_VOTES_TABLE,
  DROP_POLLS_TABLE,
  DROPS_TABLE
} from '@/constants';
import { DropPollEntity, DropPollOptionEntity } from '@/entities/IDropPoll';
import { PageSortDirection } from '@/api/page-request';
import { getWaveReadContextProfileId } from '@/api/waves/wave-access.helpers';
import { RequestContext } from '@/request.context';
import { dbSupplier, LazyDbAccessCompatibleService } from '@/sql-executor';

export enum DropPollState {
  OPEN = 'OPEN',
  CLOSED = 'CLOSED'
}

export enum DropPollsOrderBy {
  CREATED_AT = 'created_at',
  CLOSING_TIME = 'closing_time'
}

export type DropPollOptionWithVotes = DropPollOptionEntity & {
  readonly votes: number;
  readonly voted_by_context_profile: boolean;
};

export type DropPollWithOptions = DropPollEntity & {
  readonly created_at?: number;
  readonly options: DropPollOptionWithVotes[];
  readonly voted: number[];
};

export type CreateDropPollCommand = {
  readonly id: string;
  readonly wave_id: string;
  readonly drop_id: string;
  readonly closing_time: number;
  readonly multichoice: boolean;
  readonly anonymous: boolean;
  readonly only_droppers_can_respond: boolean;
  readonly options: readonly {
    readonly option_no: number;
    readonly option_string: string;
  }[];
};

type DropPollOptionVoteRow = DropPollEntity &
  DropPollOptionEntity & {
    readonly votes: number | string;
    readonly voted_by_context_profile: boolean | number | string;
    /** The poll's drop's created_at; null when the drop has no row. */
    readonly created_at?: number | string | null;
  };

type DropPollRowWithCreatedAt = DropPollEntity & {
  readonly created_at: number;
};

function toBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

/** A poll made on the 6529 chain has its chain id as its 6529.io id. */
export function isChainPollId(pollId: string): boolean {
  return /^0x[0-9a-f]{64}$/.test(pollId);
}

/** A chain poll's tallies from its chain_polls data; null when unreadable. */
export function talliesOf(data: unknown): number[] | null {
  let parsed: unknown = data;
  if (typeof data === 'string') {
    try {
      parsed = JSON.parse(data);
    } catch {
      return null;
    }
  }
  const tallies =
    parsed && typeof parsed === 'object'
      ? (parsed as { tallies?: unknown }).tallies
      : undefined;
  if (!Array.isArray(tallies)) return null;
  const out: number[] = [];
  for (const value of tallies) {
    const count =
      typeof value === 'string' && /^[0-9]+$/.test(value)
        ? Number(value)
        : value;
    if (
      typeof count !== 'number' ||
      !Number.isSafeInteger(count) ||
      count < 0
    ) {
      return null;
    }
    out.push(count);
  }
  return out;
}

/**
 * The options with each count the chain's: for a poll made on the 6529
 * chain, a choice's count is its tally on the chain, not the rows of who
 * answered (a ballot whose identity 6529.io can't read yet counts there
 * only). Other polls, and a chain poll with no readable tallies, keep their
 * counted rows.
 */
export function withChainTallies<
  T extends { readonly option_no: number; readonly votes: number }
>(options: T[], tallies: readonly number[] | null | undefined): T[] {
  if (!tallies) return options;
  return options.map((option) => {
    const tally = tallies[option.option_no - 1];
    return tally === undefined ? option : { ...option, votes: tally };
  });
}

export class DropPollsDb extends LazyDbAccessCompatibleService {
  public async createPoll(
    command: CreateDropPollCommand,
    ctx: RequestContext
  ): Promise<void> {
    const timerKey = `${this.constructor.name}->createPoll`;
    ctx.timer?.start(timerKey);
    try {
      if (ctx.connection) {
        await this.insertPollRows(command, ctx);
        return;
      }
      await this.executeNativeQueriesInTransaction(async (connection) => {
        await this.insertPollRows(command, { ...ctx, connection });
      });
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async findPollsByDropIds(
    dropIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, DropPollWithOptions>> {
    if (!dropIds.length) {
      return {};
    }
    const timerKey = `${this.constructor.name}->findPollsByDropIds`;
    ctx.timer?.start(timerKey);
    try {
      const contextProfileId = getWaveReadContextProfileId(
        ctx.authenticationContext
      );
      const rows = await this.db.execute<DropPollOptionVoteRow>(
        `
        select
          p.id,
          p.wave_id,
          p.drop_id,
          p.closing_time,
          p.multichoice,
          p.anonymous,
          p.only_droppers_can_respond,
          d.created_at,
          o.option_no,
          o.option_string,
          count(v.voter_id) as votes,
          max(case when viewer_votes.voter_id is null then 0 else 1 end) as voted_by_context_profile
        from ${DROP_POLLS_TABLE} p
        left join ${DROPS_TABLE} d on d.id = p.drop_id
        join ${DROP_POLL_OPTIONS_TABLE} o on o.poll_id = p.id
        left join ${DROP_POLL_VOTES_TABLE} v
          on v.poll_id = o.poll_id
          and v.option_no = o.option_no
        left join ${DROP_POLL_VOTES_TABLE} viewer_votes
          on viewer_votes.poll_id = o.poll_id
          and viewer_votes.option_no = o.option_no
          and viewer_votes.voter_id = :contextProfileId
        where p.drop_id in (:dropIds)
        group by
          p.id,
          p.wave_id,
          p.drop_id,
          p.closing_time,
          p.multichoice,
          p.anonymous,
          p.only_droppers_can_respond,
          d.created_at,
          o.option_no,
          o.option_string
        order by p.drop_id asc, o.option_no asc
      `,
        { dropIds, contextProfileId },
        { wrappedConnection: ctx.connection }
      );
      const polls = this.mapPollRowsByDropId(rows);
      const tallies = await this.findChainTallies(
        Object.values(polls).map((poll) => poll.id),
        ctx
      );
      if (!tallies.size) return polls;
      const shown: Record<string, DropPollWithOptions> = {};
      for (const [dropId, poll] of Object.entries(polls)) {
        shown[dropId] = {
          ...poll,
          options: withChainTallies(poll.options, tallies.get(poll.id))
        };
      }
      return shown;
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async findPollByDropIdForUpdate(
    dropId: string,
    ctx: RequestContext
  ): Promise<DropPollEntity | null> {
    const timerKey = `${this.constructor.name}->findPollByDropIdForUpdate`;
    ctx.timer?.start(timerKey);
    try {
      return await this.db.oneOrNull<DropPollEntity>(
        `
        select *
        from ${DROP_POLLS_TABLE}
        where drop_id = :dropId
        for update
      `,
        { dropId },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async findOptionsByPollId(
    pollId: string,
    ctx: RequestContext
  ): Promise<DropPollOptionEntity[]> {
    const timerKey = `${this.constructor.name}->findOptionsByPollId`;
    ctx.timer?.start(timerKey);
    try {
      return await this.db.execute<DropPollOptionEntity>(
        `
        select *
        from ${DROP_POLL_OPTIONS_TABLE}
        where poll_id = :pollId
        order by option_no asc
      `,
        { pollId },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async replaceVoterVotes(
    {
      pollId,
      waveId,
      dropId,
      voterId,
      optionNos,
      voteTime
    }: {
      readonly pollId: string;
      readonly waveId: string;
      readonly dropId: string;
      readonly voterId: string;
      readonly optionNos: readonly number[];
      readonly voteTime: number;
    },
    ctx: RequestContext
  ): Promise<boolean> {
    const timerKey = `${this.constructor.name}->replaceVoterVotes`;
    ctx.timer?.start(timerKey);
    try {
      const existingOptionNos = await this.findVoterOptionNos(
        { pollId, voterId },
        ctx
      );
      if (this.haveSameOptionNos(existingOptionNos, optionNos)) {
        return false;
      }
      await this.db.execute(
        `
        delete from ${DROP_POLL_VOTES_TABLE}
        where poll_id = :pollId
          and voter_id = :voterId
      `,
        { pollId, voterId },
        { wrappedConnection: ctx.connection }
      );
      await this.db.bulkInsert(
        DROP_POLL_VOTES_TABLE,
        optionNos.map((optionNo) => ({
          poll_id: pollId,
          wave_id: waveId,
          drop_id: dropId,
          option_no: optionNo,
          vote_time: voteTime,
          voter_id: voterId
        })),
        ['poll_id', 'wave_id', 'drop_id', 'option_no', 'vote_time', 'voter_id'],
        ctx
      );
      return true;
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async findOptionVoterIds(
    {
      dropId,
      optionNo,
      limit,
      offset
    }: {
      readonly dropId: string;
      readonly optionNo: number;
      readonly limit: number;
      readonly offset: number;
    },
    ctx: RequestContext
  ): Promise<string[]> {
    const timerKey = `${this.constructor.name}->findOptionVoterIds`;
    ctx.timer?.start(timerKey);
    try {
      const rows = await this.db.execute<{ voter_id: string }>(
        `
        select v.voter_id
        from ${DROP_POLLS_TABLE} p
        join ${DROP_POLL_VOTES_TABLE} v on v.poll_id = p.id
        where p.drop_id = :dropId
          and v.option_no = :optionNo
        order by v.vote_time desc, v.voter_id asc
        limit :limit offset :offset
      `,
        { dropId, optionNo, limit, offset },
        { wrappedConnection: ctx.connection }
      );
      return rows.map((row) => row.voter_id);
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async countOptionVoters(
    {
      dropId,
      optionNo
    }: {
      readonly dropId: string;
      readonly optionNo: number;
    },
    ctx: RequestContext
  ): Promise<number> {
    const timerKey = `${this.constructor.name}->countOptionVoters`;
    ctx.timer?.start(timerKey);
    try {
      const row = await this.db.oneOrNull<{ cnt: number | string }>(
        `
        select count(*) as cnt
        from ${DROP_POLLS_TABLE} p
        join ${DROP_POLL_VOTES_TABLE} v on v.poll_id = p.id
        where p.drop_id = :dropId
          and v.option_no = :optionNo
      `,
        { dropId, optionNo },
        { wrappedConnection: ctx.connection }
      );
      return Number(row?.cnt ?? 0);
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async findWavePolls(
    {
      waveId,
      limit,
      offset,
      order,
      orderBy,
      state,
      now,
      closesAt = null
    }: {
      readonly waveId: string;
      readonly limit: number;
      readonly offset: number;
      readonly order: PageSortDirection;
      readonly orderBy: DropPollsOrderBy;
      readonly state: DropPollState | null;
      readonly now: number;
      /** The wave's close time for polls made by then (wavePollsCloseAt). */
      readonly closesAt?: number | null;
    },
    ctx: RequestContext
  ): Promise<DropPollWithOptions[]> {
    const timerKey = `${this.constructor.name}->findWavePolls`;
    ctx.timer?.start(timerKey);
    try {
      const rows = await this.db.execute<DropPollRowWithCreatedAt>(
        `
        select
          p.id,
          p.wave_id,
          p.drop_id,
          p.closing_time,
          p.multichoice,
          p.anonymous,
          p.only_droppers_can_respond,
          d.created_at
        from ${DROP_POLLS_TABLE} p
        join ${DROPS_TABLE} d on d.id = p.drop_id
        where p.wave_id = :waveId
          ${this.getStateFilter(state, closesAt)}
        order by ${this.getOrderBySql(orderBy, closesAt)} ${order}, p.id ${order}
        limit :limit offset :offset
      `,
        { waveId, now, limit, offset, ...this.closesAtParam(closesAt) },
        { wrappedConnection: ctx.connection }
      );
      const optionsByPollId = await this.findOptionsWithVotesByPollIds(
        rows.map((row) => row.id),
        ctx
      );
      return rows.map((row) => {
        const options = optionsByPollId[row.id] ?? [];
        return {
          ...this.mapPollRow(row),
          created_at: Number(row.created_at),
          options,
          voted: this.getVotedOptions(options)
        };
      });
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async countWavePolls(
    {
      waveId,
      state,
      now,
      closesAt = null
    }: {
      readonly waveId: string;
      readonly state: DropPollState | null;
      readonly now: number;
      /** The wave's close time for polls made by then (wavePollsCloseAt). */
      readonly closesAt?: number | null;
    },
    ctx: RequestContext
  ): Promise<number> {
    const timerKey = `${this.constructor.name}->countWavePolls`;
    ctx.timer?.start(timerKey);
    try {
      const row = await this.db.oneOrNull<{ cnt: number | string }>(
        `
        select count(*) as cnt
        from ${DROP_POLLS_TABLE} p
        ${this.dropJoin(closesAt)}
        where p.wave_id = :waveId
          ${this.getStateFilter(state, closesAt)}
      `,
        { waveId, now, ...this.closesAtParam(closesAt) },
        { wrappedConnection: ctx.connection }
      );
      return Number(row?.cnt ?? 0);
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async countOpenUnansweredWavePolls(
    {
      waveId,
      now,
      closesAt = null
    }: {
      readonly waveId: string;
      readonly now: number;
      /** The wave's close time for polls made by then (wavePollsCloseAt). */
      readonly closesAt?: number | null;
    },
    ctx: RequestContext
  ): Promise<number> {
    const timerKey = `${this.constructor.name}->countOpenUnansweredWavePolls`;
    ctx.timer?.start(timerKey);
    try {
      const contextProfileId = getWaveReadContextProfileId(
        ctx.authenticationContext
      );
      const row = await this.db.oneOrNull<{ cnt: number | string }>(
        `
        select count(*) as cnt
        from ${DROP_POLLS_TABLE} p
        ${this.dropJoin(closesAt)}
        where p.wave_id = :waveId
          and ${this.closingTimeSql(closesAt)} > :now
          and (
            :contextProfileId is null
            or not exists (
              select 1
              from ${DROP_POLL_VOTES_TABLE} v
              where v.poll_id = p.id
                and v.voter_id = :contextProfileId
            )
          )
      `,
        { waveId, now, contextProfileId, ...this.closesAtParam(closesAt) },
        { wrappedConnection: ctx.connection }
      );
      return Number(row?.cnt ?? 0);
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  /** Which of these drops have a poll, with the poll rows locked. */
  public async findDropIdsWithPollForUpdate(
    dropIds: string[],
    ctx: RequestContext
  ): Promise<string[]> {
    if (!dropIds.length) return [];
    const rows = await this.db.execute<{ drop_id: string }>(
      `select drop_id from ${DROP_POLLS_TABLE} where drop_id in (:dropIds) for update`,
      { dropIds },
      { wrappedConnection: ctx.connection }
    );
    return rows.map((row) => row.drop_id);
  }

  public async deleteByDropId(
    dropId: string,
    ctx: RequestContext
  ): Promise<void> {
    const timerKey = `${this.constructor.name}->deleteByDropId`;
    ctx.timer?.start(timerKey);
    try {
      await inSequence([
        () =>
          this.db.execute(
            `delete from ${DROP_POLL_VOTES_TABLE} where drop_id = :dropId`,
            { dropId },
            { wrappedConnection: ctx.connection }
          ),
        () =>
          this.db.execute(
            `delete from ${DROP_POLL_OPTIONS_TABLE} where drop_id = :dropId`,
            { dropId },
            { wrappedConnection: ctx.connection }
          ),
        () =>
          this.db.execute(
            `delete from ${DROP_POLLS_TABLE} where drop_id = :dropId`,
            { dropId },
            { wrappedConnection: ctx.connection }
          )
      ]);
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async deleteByWaveId(
    waveId: string,
    ctx: RequestContext
  ): Promise<void> {
    const timerKey = `${this.constructor.name}->deleteByWaveId`;
    ctx.timer?.start(timerKey);
    try {
      await inSequence([
        () =>
          this.db.execute(
            `delete from ${DROP_POLL_VOTES_TABLE} where wave_id = :waveId`,
            { waveId },
            { wrappedConnection: ctx.connection }
          ),
        () =>
          this.db.execute(
            `delete from ${DROP_POLL_OPTIONS_TABLE} where wave_id = :waveId`,
            { waveId },
            { wrappedConnection: ctx.connection }
          ),
        () =>
          this.db.execute(
            `delete from ${DROP_POLLS_TABLE} where wave_id = :waveId`,
            { waveId },
            { wrappedConnection: ctx.connection }
          )
      ]);
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async mergeOnProfileIdChange(
    {
      previous_id,
      new_id
    }: {
      readonly previous_id: string;
      readonly new_id: string;
    },
    ctx: RequestContext
  ): Promise<void> {
    const timerKey = `${this.constructor.name}->mergeOnProfileIdChange`;
    ctx.timer?.start(timerKey);
    try {
      const params = { previous_id, new_id };
      await this.db.execute(
        `
        delete source_votes
        from ${DROP_POLL_VOTES_TABLE} source_votes
        join ${DROP_POLL_VOTES_TABLE} target_votes
          on target_votes.poll_id = source_votes.poll_id
          and target_votes.voter_id = :new_id
        where source_votes.voter_id = :previous_id
      `,
        params,
        { wrappedConnection: ctx.connection }
      );
      await this.db.execute(
        `
        update ${DROP_POLL_VOTES_TABLE}
        set voter_id = :new_id
        where voter_id = :previous_id
      `,
        params,
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  private async insertPollRows(
    command: CreateDropPollCommand,
    ctx: RequestContext
  ): Promise<void> {
    await this.db.execute(
      `
        insert into ${DROP_POLLS_TABLE} (
          id,
          wave_id,
          drop_id,
          closing_time,
          multichoice,
          anonymous,
          only_droppers_can_respond
        ) values (
          :id,
          :wave_id,
          :drop_id,
          :closing_time,
          :multichoice,
          :anonymous,
          :only_droppers_can_respond
        )
      `,
      command,
      { wrappedConnection: ctx.connection }
    );
    await this.db.bulkInsert(
      DROP_POLL_OPTIONS_TABLE,
      command.options.map((option) => ({
        poll_id: command.id,
        wave_id: command.wave_id,
        drop_id: command.drop_id,
        option_no: option.option_no,
        option_string: option.option_string
      })),
      ['poll_id', 'wave_id', 'drop_id', 'option_no', 'option_string'],
      ctx,
      { connection: ctx.connection }
    );
  }

  private async findOptionsWithVotesByPollIds(
    pollIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, DropPollOptionWithVotes[]>> {
    if (!pollIds.length) {
      return {};
    }
    const contextProfileId = getWaveReadContextProfileId(
      ctx.authenticationContext
    );
    const rows = await this.db.execute<
      DropPollOptionEntity & {
        votes: number | string;
        voted_by_context_profile: boolean | number | string;
      }
    >(
      `
      select
        o.poll_id,
        o.wave_id,
        o.drop_id,
        o.option_no,
        o.option_string,
        count(v.voter_id) as votes,
        max(case when viewer_votes.voter_id is null then 0 else 1 end) as voted_by_context_profile
      from ${DROP_POLL_OPTIONS_TABLE} o
      left join ${DROP_POLL_VOTES_TABLE} v
        on v.poll_id = o.poll_id
        and v.option_no = o.option_no
      left join ${DROP_POLL_VOTES_TABLE} viewer_votes
        on viewer_votes.poll_id = o.poll_id
        and viewer_votes.option_no = o.option_no
        and viewer_votes.voter_id = :contextProfileId
      where o.poll_id in (:pollIds)
      group by
        o.poll_id,
        o.wave_id,
        o.drop_id,
        o.option_no,
        o.option_string
      order by o.poll_id asc, o.option_no asc
    `,
      { pollIds, contextProfileId },
      { wrappedConnection: ctx.connection }
    );
    const tallies = await this.findChainTallies(pollIds, ctx);
    const byPoll = rows.reduce(
      (acc, row) => {
        const options = acc[row.poll_id] ?? [];
        options.push({
          poll_id: row.poll_id,
          wave_id: row.wave_id,
          drop_id: row.drop_id,
          option_no: Number(row.option_no),
          option_string: row.option_string,
          votes: Number(row.votes),
          voted_by_context_profile: toBoolean(row.voted_by_context_profile)
        });
        acc[row.poll_id] = options;
        return acc;
      },
      {} as Record<string, DropPollOptionWithVotes[]>
    );
    for (const [pollId, options] of Object.entries(byPoll)) {
      byPoll[pollId] = withChainTallies(options, tallies.get(pollId));
    }
    return byPoll;
  }

  /**
   * The chain's tallies of the polls among these made on the 6529 chain,
   * by poll id: one primary-key read of chain_polls, and none when no poll
   * is one.
   */
  private async findChainTallies(
    pollIds: readonly string[],
    ctx: RequestContext
  ): Promise<Map<string, number[]>> {
    const ids = Array.from(new Set(pollIds.filter(isChainPollId)));
    const out = new Map<string, number[]>();
    if (!ids.length) return out;
    const rows = await this.db.execute<{ poll_id: string; data: unknown }>(
      `select poll_id, data from ${CHAIN_POLLS_TABLE} where poll_id in (:ids)`,
      { ids },
      { wrappedConnection: ctx.connection }
    );
    for (const row of rows) {
      const tallies = talliesOf(row.data);
      if (tallies) out.set(row.poll_id, tallies);
    }
    return out;
  }

  private async findVoterOptionNos(
    {
      pollId,
      voterId
    }: {
      readonly pollId: string;
      readonly voterId: string;
    },
    ctx: RequestContext
  ): Promise<number[]> {
    const rows = await this.db.execute<{ option_no: number | string }>(
      `
      select option_no
      from ${DROP_POLL_VOTES_TABLE}
      where poll_id = :pollId
        and voter_id = :voterId
      order by option_no asc
    `,
      { pollId, voterId },
      { wrappedConnection: ctx.connection }
    );
    return rows.map((row) => Number(row.option_no));
  }

  private haveSameOptionNos(
    left: readonly number[],
    right: readonly number[]
  ): boolean {
    if (left.length !== right.length) {
      return false;
    }
    const sortedLeft = [...left].sort((a, b) => a - b);
    const sortedRight = [...right].sort((a, b) => a - b);
    return sortedLeft.every(
      (optionNo, index) => optionNo === sortedRight[index]
    );
  }

  private mapPollRowsByDropId(
    rows: DropPollOptionVoteRow[]
  ): Record<string, DropPollWithOptions> {
    return rows.reduce(
      (acc, row) => {
        const poll = acc[row.drop_id] ?? {
          ...this.mapPollRow(row),
          ...(row.created_at === undefined || row.created_at === null
            ? {}
            : { created_at: Number(row.created_at) }),
          options: [],
          voted: []
        };
        const optionNo = Number(row.option_no);
        const votedByContextProfile = toBoolean(row.voted_by_context_profile);
        poll.options.push({
          poll_id: row.id,
          wave_id: row.wave_id,
          drop_id: row.drop_id,
          option_no: optionNo,
          option_string: row.option_string,
          votes: Number(row.votes),
          voted_by_context_profile: votedByContextProfile
        });
        if (votedByContextProfile) {
          poll.voted.push(optionNo);
        }
        acc[row.drop_id] = poll;
        return acc;
      },
      {} as Record<string, DropPollWithOptions>
    );
  }

  private mapPollRow(row: DropPollEntity): DropPollEntity {
    return {
      id: row.id,
      wave_id: row.wave_id,
      drop_id: row.drop_id,
      closing_time: Number(row.closing_time),
      multichoice: toBoolean(row.multichoice),
      anonymous: toBoolean(row.anonymous),
      only_droppers_can_respond: toBoolean(row.only_droppers_can_respond)
    };
  }

  private getVotedOptions(options: DropPollOptionWithVotes[]): number[] {
    return options
      .filter((option) => option.voted_by_context_profile)
      .map((option) => option.option_no)
      .sort((a, b) => a - b);
  }

  private getOrderBySql(
    orderBy: DropPollsOrderBy,
    closesAt: number | null = null
  ): string {
    switch (orderBy) {
      case DropPollsOrderBy.CREATED_AT:
        return 'd.created_at';
      case DropPollsOrderBy.CLOSING_TIME:
        return this.closingTimeSql(closesAt);
    }
  }

  private getStateFilter(
    state: DropPollState | null,
    closesAt: number | null = null
  ): string {
    switch (state) {
      case DropPollState.OPEN:
        return `and ${this.closingTimeSql(closesAt)} > :now`;
      case DropPollState.CLOSED:
        return `and ${this.closingTimeSql(closesAt)} <= :now`;
      case null:
        return '';
    }
  }

  /**
   * A poll's close time as its wave shows it. With `closesAt` (a moved wave
   * from the switch-on), a poll made by then and still open then closes at
   * it (src/waves-freeze/waves-moved-polls.ts). Needs `d`, the poll's drop.
   */
  private closingTimeSql(closesAt: number | null): string {
    return closesAt === null
      ? 'p.closing_time'
      : '(case when p.closing_time > :closesAt and (d.created_at is null or d.created_at <= :closesAt) then :closesAt else p.closing_time end)';
  }

  /** The poll's drop, for closingTimeSql, joined only when it is needed. */
  private dropJoin(closesAt: number | null): string {
    return closesAt === null
      ? ''
      : `left join ${DROPS_TABLE} d on d.id = p.drop_id`;
  }

  private closesAtParam(closesAt: number | null): { closesAt?: number } {
    return closesAt === null ? {} : { closesAt };
  }
}

export const dropPollsDb = new DropPollsDb(dbSupplier);
