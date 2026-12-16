import {
  CHAIN_EVENTS_TABLE,
  CHAIN_POLLS_TABLE,
  CHAIN_WAVES_TABLE,
  DROP_METADATA_TABLE,
  DROP_POLL_OPTIONS_TABLE,
  DROP_POLL_VOTES_TABLE,
  DROP_POLLS_TABLE,
  DROPS_TABLE,
  WAVES_CHAIN_MIRROR_STATE_TABLE
} from '@/constants';
import {
  CHAIN_POLL_DOCUMENT_METADATA_KEY,
  CHAIN_POLL_METADATA_KEY
} from '@/drops/chain-poll-pointer';
import {
  ConnectionWrapper,
  LazyDbAccessCompatibleService
} from '@/sql-executor';
import { statementChunks } from '@/waves-chain-index/waves-chain-index.db';
import {
  BallotEventRow,
  ChainPollRow,
  LinkedPoll,
  PollLink,
  PollMessage,
  PollProgress,
  PollsStore,
  PollVoteRow,
  voteChanges,
  VoteChanges
} from './waves-chain-mirror.polls';
import { writerPoolExecutor } from './waves-chain-mirror.writer';

type Conn = ConnectionWrapper<any>;

/** Ids one `in` list carries at most: each a 66-character chain id. */
const IDS_PER_STATEMENT = 80;

function json(value: unknown): Record<string, unknown> {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function int(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) ? n : null;
}

function idOrNull(value: unknown): string | null {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value)
    ? value.toLowerCase()
    : null;
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/** A chain_polls row as the poll step reads it; null when it can't be used. */
export function chainPollOf(row: Record<string, unknown>): ChainPollRow | null {
  const data = json(row.data);
  const pollId = idOrNull(row.poll_id);
  const waveId = idOrNull(row.wave_id);
  const optionCount = int(data.optionCount);
  const maxChoices = int(data.maxChoices);
  const closeTime = int(data.closeTime);
  if (
    !pollId ||
    !waveId ||
    optionCount === null ||
    maxChoices === null ||
    closeTime === null
  ) {
    return null;
  }
  return {
    pollId,
    waveId,
    waveLegacyId:
      typeof row.wave_legacy_id === 'string' ? row.wave_legacy_id : null,
    optionsHash: idOrNull(data.optionsHash),
    optionCount,
    maxChoices,
    closeTime,
    onlyPosters: data.onlyPosters === true
  };
}

/** A POLL_BALLOT event row as the poll step reads it; null when unusable. */
export function ballotEventOf(
  row: Record<string, unknown>
): BallotEventRow | null {
  const data = json(row.data);
  const cid = idOrNull(row.actor);
  const selection = int(data.newSelection);
  if (!cid || selection === null) return null;
  return {
    height: Number(row.height),
    seq: Number(row.seq),
    blockTime: Number(row.block_time),
    cid,
    selection,
    txId: idOrNull(data.txId)
  };
}

/**
 * The poll step's reads and writes (waves-chain-mirror.polls.ts). The
 * chain's tables and 6529.io's are read in separate statements, never
 * joined: their collations need not agree.
 */
export class WavesChainPollsDb
  extends LazyDbAccessCompatibleService
  implements PollsStore
{
  async loadPollProgress(network: string): Promise<PollProgress> {
    const rows = await this.db.execute<{
      full_after: string | null;
      retry_ids: string;
    }>(
      `select full_after, retry_ids from ${WAVES_CHAIN_MIRROR_STATE_TABLE}
        where name like 'polls:%' and network = :network order by name`,
      { network }
    );
    return {
      nextLink: rows[0]?.full_after ?? null,
      pending: rows.flatMap((row) => JSON.parse(row.retry_ids) as string[])
    };
  }

  // Keep retry lists in bounded rows so the text column and statement limits
  // do not truncate a backlog. Replace all chunks in one transaction.
  async savePollProgress(
    network: string,
    progress: PollProgress,
    now: number
  ): Promise<void> {
    const pages = chunked(progress.pending, IDS_PER_STATEMENT);
    if (!pages.length && progress.nextLink) pages.push([]);
    await this.executeNativeQueriesInTransaction(async (connection) => {
      const options = { wrappedConnection: connection };
      await this.db.execute(
        `delete from ${WAVES_CHAIN_MIRROR_STATE_TABLE} where name like 'polls:%'`,
        {},
        options
      );
      for (const [i, ids] of Array.from(pages.entries())) {
        await this.db.execute(
          `insert into ${WAVES_CHAIN_MIRROR_STATE_TABLE}
            (name, network, full_after, retry_ids, updated_at)
           values (:name, :network, :next, :ids, :now)`,
          {
            name: `polls:${String(i).padStart(8, '0')}`,
            network,
            next: progress.nextLink,
            ids: JSON.stringify(ids),
            now
          },
          options
        );
      }
    });
  }

  async unlinkedChainPolls(closingAfter: number): Promise<ChainPollRow[]> {
    const rows = await this.db.execute<Record<string, unknown>>(
      `select p.poll_id, p.wave_id, p.data, w.legacy_id as wave_legacy_id
         from ${CHAIN_POLLS_TABLE} p
         left join ${CHAIN_WAVES_TABLE} w on w.wave_id = p.wave_id
        where p.origin = 'native'
          and cast(json_extract(p.data, '$.closeTime') as unsigned) >= :closingAfter
        order by p.height desc, p.poll_id asc`,
      { closingAfter }
    );
    const polls = rows
      .map(chainPollOf)
      .filter(
        (poll): poll is ChainPollRow =>
          poll !== null && poll.closeTime >= closingAfter
      );
    const linked = await this.existingPollIds(polls.map((p) => p.pollId));
    return polls.filter((poll) => !linked.has(poll.pollId));
  }

  private async existingPollIds(
    pollIds: readonly string[],
    connection?: Conn
  ): Promise<Set<string>> {
    const out = new Set<string>();
    for (const ids of chunked(pollIds, IDS_PER_STATEMENT)) {
      const rows = await this.db.execute<{ id: string }>(
        `select id from ${DROP_POLLS_TABLE} where id in (:ids)`,
        { ids },
        connection ? { wrappedConnection: connection } : undefined
      );
      for (const row of rows) out.add(row.id);
    }
    return out;
  }

  async pollMessages(pollId: string, waveId: string): Promise<PollMessage[]> {
    // Keys compared exactly (the cast): drop creation takes the reserved
    // keys only in lower case (chain-poll-pointer.ts), and the column's
    // collation ignores case and accents. The rows are found by wave_id's
    // index; data_key has none.
    const drops = await this.db.execute<{
      id: string;
      author_id: string;
      drop_type: string;
      created_at: number | string;
    }>(
      `select distinct d.id, d.author_id, d.drop_type, d.created_at, d.serial_no
         from ${DROP_METADATA_TABLE} m
         join ${DROPS_TABLE} d on d.id = m.drop_id
        where m.wave_id = :waveId
          and d.wave_id = :waveId
          and m.data_key = :key
          and cast(m.data_key as binary) = :key
          and m.data_value = :pollId
        order by d.created_at asc, d.serial_no asc`,
      { waveId, key: CHAIN_POLL_METADATA_KEY, pollId }
    );
    if (!drops.length) return [];
    const dropIds = drops.map((d) => d.id);
    const documents = await this.db.execute<{
      drop_id: string;
      data_value: string;
    }>(
      `select drop_id, data_value from ${DROP_METADATA_TABLE}
        where drop_id in (:dropIds) and data_key = :key
          and cast(data_key as binary) = :key`,
      { dropIds, key: CHAIN_POLL_DOCUMENT_METADATA_KEY }
    );
    const cids = new Map<string, string[]>();
    for (const row of documents) {
      cids.set(row.drop_id, [...(cids.get(row.drop_id) ?? []), row.data_value]);
    }
    const withPolls = new Set(
      (
        await this.db.execute<{ drop_id: string }>(
          `select drop_id from ${DROP_POLLS_TABLE} where drop_id in (:dropIds)`,
          { dropIds }
        )
      ).map((row) => row.drop_id)
    );
    return drops.map((drop) => {
      const own = cids.get(drop.id) ?? [];
      return {
        dropId: drop.id,
        authorId: drop.author_id,
        dropType: String(drop.drop_type),
        // One document row, or none to use.
        documentCid: own.length === 1 ? own[0].trim() : null,
        hasPoll: withPolls.has(drop.id),
        createdAt: Number(drop.created_at)
      };
    });
  }

  async linkPoll(link: PollLink): Promise<boolean> {
    return this.executeNativeQueriesInTransaction(async (connection) => {
      const options = { wrappedConnection: connection };
      // The message's row is locked, so it isn't deleted while its poll is
      // written; then the poll's id and the message's, each by its own
      // unique index.
      const drop = await this.db.oneOrNull<{ id: string }>(
        `select id from ${DROPS_TABLE} where id = :dropId for update`,
        { dropId: link.dropId },
        options
      );
      if (!drop) return false;
      const byId = await this.db.oneOrNull<{ id: string }>(
        `select id from ${DROP_POLLS_TABLE} where id = :pollId for update`,
        { pollId: link.pollId },
        options
      );
      if (byId) return false;
      const byDrop = await this.db.oneOrNull<{ id: string }>(
        `select id from ${DROP_POLLS_TABLE} where drop_id = :dropId for update`,
        { dropId: link.dropId },
        options
      );
      if (byDrop) return false;
      await this.db.execute(
        `insert into ${DROP_POLLS_TABLE}
           (id, wave_id, drop_id, closing_time, multichoice, anonymous,
            only_droppers_can_respond)
         values (:id, :waveId, :dropId, :closingTime, :multichoice,
                 :anonymous, :onlyDroppers)`,
        {
          id: link.pollId,
          waveId: link.waveId,
          dropId: link.dropId,
          closingTime: link.closingTime,
          multichoice: link.multichoice,
          anonymous: link.anonymous,
          onlyDroppers: link.onlyDroppersCanRespond
        },
        options
      );
      const rows = link.options.map((option) => ({
        poll_id: link.pollId,
        wave_id: link.waveId,
        drop_id: link.dropId,
        option_no: option.option_no,
        option_string: option.option_string
      }));
      for (const chunk of statementChunks(
        rows,
        (row) => 260 + 4 * row.option_string.length
      )) {
        await this.db.bulkInsert(
          DROP_POLL_OPTIONS_TABLE,
          chunk,
          ['poll_id', 'wave_id', 'drop_id', 'option_no', 'option_string'],
          undefined,
          { connection }
        );
      }
      return true;
    });
  }

  async linkedChainPolls(
    pollIds: readonly string[] | null,
    closingAfter: number
  ): Promise<LinkedPoll[]> {
    const read = async (ids: readonly string[] | null) =>
      this.db.execute<{
        id: string;
        wave_id: string;
        drop_id: string;
        options: number | string;
      }>(
        `select p.id, p.wave_id, p.drop_id, count(o.option_no) as options
           from ${DROP_POLLS_TABLE} p
           join ${DROP_POLL_OPTIONS_TABLE} o on o.poll_id = p.id
          where p.id like '0x%'
            and p.closing_time >= :closingAfter
            ${ids ? 'and p.id in (:ids)' : ''}
          group by p.id, p.wave_id, p.drop_id
          order by p.id`,
        { closingAfter, ...(ids ? { ids } : {}) }
      );
    const rows =
      pollIds === null
        ? await read(null)
        : (
            await Promise.all(
              chunked(pollIds, IDS_PER_STATEMENT).map((ids) => read(ids))
            )
          ).flat();
    return rows
      .filter((row) => idOrNull(row.id) === row.id)
      .map((row) => ({
        pollId: row.id,
        waveId: row.wave_id,
        dropId: row.drop_id,
        optionCount: Number(row.options)
      }));
  }

  async ballotEvents(pollId: string): Promise<BallotEventRow[]> {
    const rows = await this.db.execute<Record<string, unknown>>(
      `select height, seq, block_time, actor, data from ${CHAIN_EVENTS_TABLE}
        where poll_id = :pollId and kind = 'POLL_BALLOT'
        order by height asc, seq asc`,
      { pollId }
    );
    return rows
      .map(ballotEventOf)
      .filter((event): event is BallotEventRow => event !== null);
  }

  async pollVotes(pollId: string, connection?: Conn): Promise<PollVoteRow[]> {
    const rows = await this.db.execute<{
      voter_id: string;
      option_no: number | string;
      vote_time: number | string;
    }>(
      `select voter_id, option_no, vote_time from ${DROP_POLL_VOTES_TABLE}
        where poll_id = :pollId`,
      { pollId },
      connection ? { wrappedConnection: connection } : undefined
    );
    return rows.map((row) => ({
      voterId: row.voter_id,
      optionNo: Number(row.option_no),
      voteTime: Number(row.vote_time)
    }));
  }

  async replacePollVotes(
    poll: LinkedPoll,
    votes: readonly PollVoteRow[]
  ): Promise<VoteChanges> {
    return this.executeNativeQueriesInTransaction(async (connection) => {
      const options = { wrappedConnection: connection };
      const held = await this.db.oneOrNull<{ id: string }>(
        `select id from ${DROP_POLLS_TABLE} where id = :pollId for update`,
        { pollId: poll.pollId },
        options
      );
      if (!held) return { deleteVoters: [], deleteRows: 0, insert: [] };
      const changes = voteChanges(
        await this.pollVotes(poll.pollId, connection),
        votes
      );
      for (const voters of chunked(changes.deleteVoters, IDS_PER_STATEMENT)) {
        await this.db.execute(
          `delete from ${DROP_POLL_VOTES_TABLE}
            where poll_id = :pollId and voter_id in (:voters)`,
          { pollId: poll.pollId, voters },
          options
        );
      }
      // A row with a 66-character wave id is about 240 bytes.
      for (const chunk of statementChunks(changes.insert, () => 260)) {
        await this.db.bulkInsert(
          DROP_POLL_VOTES_TABLE,
          chunk.map((row) => ({
            poll_id: poll.pollId,
            wave_id: poll.waveId,
            drop_id: poll.dropId,
            option_no: row.optionNo,
            vote_time: row.voteTime,
            voter_id: row.voterId
          })),
          [
            'poll_id',
            'wave_id',
            'drop_id',
            'option_no',
            'vote_time',
            'voter_id'
          ],
          undefined,
          { connection }
        );
      }
      return changes;
    });
  }
}

export const wavesChainPollsDb = new WavesChainPollsDb(
  () => writerPoolExecutor
);
