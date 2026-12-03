import 'reflect-metadata';
import { legacyCompetitionId } from '@/competitions/competition-id';
import { competitionRepository } from '@/competitions/competition.repository';
import { legacyGetView } from '@/competitions/legacy-competition-get-facade';
import {
  CHAIN_DOCS_TABLE,
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_ENTRY_RUNTIME_TABLE,
  COMPETITION_LEADERBOARD_ENTRIES_TABLE,
  COMPETITION_OUTBOX_TABLE,
  COMPETITION_SCORE_HISTORY_TABLE,
  COMPETITION_VOTE_HISTORY_TABLE,
  COMPETITION_VOTES_TABLE,
  COMPETITIONS_TABLE,
  DROP_REAL_VOTE_IN_TIME_TABLE,
  DROP_RANK_TABLE,
  DROP_VOTER_STATE_TABLE,
  PROFILE_LATEST_LOG_TABLE,
  PROFILES_ACTIVITY_LOGS_TABLE,
  WAVE_LEADERBOARD_ENTRIES_TABLE,
  WAVES_CHAIN_MIRROR_EVENTS_TABLE,
  WAVES_CHAIN_MIRROR_STATE_TABLE
} from '@/constants';
import { recordNativePrimaryVoteActivity } from '@/competitions/competition-vote-activity.writer';
import { sqlExecutor } from '@/sql-executor';
import {
  clearMirrorTables,
  dumpTables,
  ensurePrincipalMap,
  mapPrincipals,
  seedChainDecision,
  seedImportedCompetition,
  seedTargetVote
} from '@/tests/fixtures/waves-chain-mirror.db.fixture';
import {
  aChainDecision,
  aChainDecisionState,
  aChainEntry,
  chainId
} from '@/tests/fixtures/waves-chain-mirror.fixture';
import {
  EMPTY_INDEX_STATE,
  WavesChainIndexDb
} from '@/waves-chain-index/waves-chain-index.db';
import { UNKNOWN_SCAN } from '@/waves-chain-index/waves-chain-index.events';
import {
  applyHistoryWrites,
  chainScoreSequence
} from './waves-chain-mirror.apply';
import { WavesChainMirrorDb } from './waves-chain-mirror.db';
import { voteRowId } from './waves-chain-mirror.ids';
import {
  WavesChainMirror,
  WavesChainMirrorSettings
} from './waves-chain-mirror.service';

const D = chainId('d1');
const E1 = chainId('e1');
const E2 = chainId('e2');
const E3 = chainId('e3');
const V1 = chainId('b1');
const V2 = chainId('b2');
const V_UNMAPPED = chainId('b9');
const WAVE = '00000000-0000-4000-8000-0000000000a0';
const DROP1 = '00000000-0000-4000-8000-0000000000c1';
const DROP2 = '00000000-0000-4000-8000-0000000000c2';
const DROP3 = '00000000-0000-4000-8000-0000000000c3';
const AUTHOR = 'profile-author';
const NOW = 1_765_000_000_000;
const T = 1_764_000_000_000;

const WRITE: WavesChainMirrorSettings = {
  write: true,
  frozen: true,
  keepMainStage: false,
  mainStageWaveId: null
};

/** The tables a mirror run may write, and the routes' views over them. */
const TABLES = [
  COMPETITIONS_TABLE,
  COMPETITION_VOTES_TABLE,
  COMPETITION_ENTRY_RUNTIME_TABLE,
  COMPETITION_LEADERBOARD_ENTRIES_TABLE,
  WAVES_CHAIN_MIRROR_STATE_TABLE,
  CHAIN_DOCS_TABLE,
  COMPETITION_VOTE_HISTORY_TABLE,
  COMPETITION_SCORE_HISTORY_TABLE,
  COMPETITION_OUTBOX_TABLE
];

/**
 * The chain's decision D of the competition, at height 60, with its log:
 * V1 votes 40 on E1 (50), V2 votes 7 on E2 (51), and a voter the identity
 * mirror has not mapped votes 2 on E2 (52).
 */
async function seedChainVotes(
  index: WavesChainIndexDb,
  competitionId: string
): Promise<void> {
  const entry = (id: string, drop: string, total: string, time = 0) => ({
    entryId: id,
    legacyId: drop,
    decisionId: D,
    author: V1,
    status: 'active',
    total,
    origin: 'legacy',
    lastIncrease: { time, height: 0, index: 0 },
    createdMs: 1
  });
  await seedChainDecision(
    index,
    {
      decision: {
        decisionId: D,
        legacyId: competitionId,
        waveId: chainId('a0'),
        status: 'published',
        kind: 'rank',
        origin: 'legacy',
        counted: true,
        nextResultTime: 0
      },
      entries: [
        entry(E1, DROP1, '40', T + 50_000),
        entry(E2, DROP2, '7', T + 51_000),
        entry(E3, DROP3, '0')
      ],
      votes: [
        {
          decisionId: D,
          entryId: E1,
          voter: V1,
          value: '40',
          updatedHeight: 50
        },
        {
          decisionId: D,
          entryId: E2,
          voter: V2,
          value: '7',
          updatedHeight: 51
        }
      ],
      leaderboard: {
        decisionId: D,
        by: 'time_weighted_score',
        scoredAt: NOW,
        rows: [
          {
            rank: 1,
            entryId: E1,
            legacyId: DROP1,
            score: '35',
            total: '40',
            lastIncrease: { time: T + 50_000 }
          },
          {
            rank: 2,
            entryId: E2,
            legacyId: DROP2,
            score: '6',
            total: '7',
            lastIncrease: { time: T + 51_000 }
          },
          { rank: 3, entryId: E3, legacyId: DROP3, score: '0', total: '0' }
        ]
      }
    },
    60
  );
  await index.saveState(
    {
      ...EMPTY_INDEX_STATE,
      generation: 1,
      lastFullAt: 1,
      feedNext: 61,
      network: 'net-1'
    },
    1
  );
  await index.writeEvents(
    // 52: a voter the identity mirror has not mapped.
    [50, 51, 52].map((height) => ({
      height,
      seq: 0,
      blockTime: T + (height - 50) * 1000 + 50_000,
      kind: 'VOTE' as const,
      origin: 'OPERATION' as const,
      waveId: null,
      waveLegacyId: null,
      decisionId: D,
      decisionLegacyId: competitionId,
      entryId: height === 50 ? E1 : E2,
      entryLegacyId: null,
      pollId: null,
      pollLegacyId: null,
      groupId: null,
      groupLegacyId: null,
      actor: height === 50 ? V1 : height === 51 ? V2 : V_UNMAPPED,
      data:
        height === 50
          ? { oldValue: '10', newValue: '40', entryTotalAfter: '40' }
          : height === 51
            ? { oldValue: '0', newValue: '7', entryTotalAfter: '7' }
            : { oldValue: '0', newValue: '2', entryTotalAfter: '9' }
    })),
    61,
    UNKNOWN_SCAN
  );
}

describe('WavesChainMirror: votes and boards in the database', () => {
  beforeEach(() => clearMirrorTables(sqlExecutor));

  const db = new WavesChainMirrorDb(() => sqlExecutor);
  const index = new WavesChainIndexDb(() => sqlExecutor);
  const mirror = (settings: WavesChainMirrorSettings, now = NOW) =>
    new WavesChainMirror(
      db,
      index,
      () => settings,
      () => now
    );
  let competitionId: string;
  let rows: Record<string, string>;

  beforeEach(async () => {
    await ensurePrincipalMap(sqlExecutor);
    await mapPrincipals(sqlExecutor, { [V1]: 'p1', [V2]: 'p2' });
    const seeded = await seedImportedCompetition(sqlExecutor, {
      waveId: WAVE,
      authorId: AUTHOR,
      dropIds: [DROP1, DROP2, DROP3],
      timeLockMs: 3_600_000
    });
    competitionId = seeded.competitionId;
    rows = seeded.entryIds;
    // 6529.io's votes before the switch: one the chain changed, one it
    // doesn't have, and a zero row the import left out.
    await seedTargetVote(sqlExecutor, {
      id: 'kept-id',
      competitionId,
      entryId: rows[DROP1],
      voterProfileId: 'p1',
      value: 10
    });
    await seedTargetVote(sqlExecutor, {
      id: 'gone',
      competitionId,
      entryId: rows[DROP3],
      voterProfileId: 'p2',
      value: 5
    });
    await seedTargetVote(sqlExecutor, {
      id: 'zero',
      competitionId,
      entryId: rows[DROP2],
      voterProfileId: 'p3',
      value: 0
    });
    await seedChainVotes(index, competitionId);
  });

  it('reports without writing, then writes the votes and board the routes read, the same rows twice', async () => {
    // Report only: what it would write, and nothing written.
    const before = await dumpTables(sqlExecutor, TABLES);
    const reported = await mirror({ ...WRITE, write: false }).run({
      budgetMs: 60_000
    });
    expect(reported).toMatchObject({
      mode: 'report',
      decisions: { mirrored: 1, failed: 0 },
      changes: {
        competition_votes: { insert: 1, update: 1, delete: 2 },
        competition_entry_runtime: { insert: 3, update: 0, delete: 0 },
        competition_leaderboard_entries: { insert: 3, update: 0, delete: 0 }
      }
    });
    expect(reported.differences).toHaveLength(1);
    expect(await dumpTables(sqlExecutor, TABLES)).toEqual(before);

    // Writing.
    const report = await mirror(WRITE).run({ budgetMs: 60_000 });
    expect(report.decisions).toMatchObject({ mirrored: 1, failed: 0 });

    const votes = await sqlExecutor.execute<Record<string, unknown>>(
      `select id, entry_id, voter_profile_id, value, credit_spent, created_at,
              updated_at
         from ${COMPETITION_VOTES_TABLE} order by voter_profile_id`
    );
    expect(votes.map((v) => ({ ...v, value: Number(v.value) }))).toEqual([
      {
        id: 'kept-id',
        entry_id: rows[DROP1],
        voter_profile_id: 'p1',
        value: 40,
        credit_spent: 40,
        created_at: 1_700_000_000_000,
        updated_at: T + 50_000
      },
      {
        id: voteRowId(competitionId, rows[DROP2], 'p2'),
        entry_id: rows[DROP2],
        voter_profile_id: 'p2',
        value: 7,
        credit_spent: 7,
        created_at: T + 51_000,
        updated_at: T + 51_000
      }
    ]);

    // The legacy GETs (drop objects, /v2/drops/:id/votes, leaderboards).
    const voterStates = await sqlExecutor.execute(
      `select drop_id, voter_id, votes from ${legacyGetView(DROP_VOTER_STATE_TABLE)}
        where wave_id = :wave order by drop_id`,
      { wave: WAVE }
    );
    expect(voterStates).toEqual([
      { drop_id: DROP1, voter_id: 'p1', votes: 40 },
      { drop_id: DROP2, voter_id: 'p2', votes: 7 }
    ]);
    const ranks = await sqlExecutor.execute(
      `select drop_id, vote, last_increased from ${legacyGetView(DROP_RANK_TABLE)}
        where wave_id = :wave order by drop_id`,
      { wave: WAVE }
    );
    expect(ranks).toEqual([
      { drop_id: DROP1, vote: '40', last_increased: T + 50_000 },
      { drop_id: DROP2, vote: '7', last_increased: T + 51_000 }
    ]);
    const board = await sqlExecutor.execute(
      `select drop_id, vote, vote_on_decision_time, timestamp
         from ${legacyGetView(WAVE_LEADERBOARD_ENTRIES_TABLE)}
        where wave_id = :wave order by vote desc`,
      { wave: WAVE }
    );
    expect(board).toEqual([
      {
        drop_id: DROP1,
        vote: 35,
        vote_on_decision_time: 35,
        timestamp: T + 50_000
      },
      {
        drop_id: DROP2,
        vote: 6,
        vote_on_decision_time: 6,
        timestamp: T + 51_000
      },
      {
        drop_id: DROP3,
        vote: 0,
        vote_on_decision_time: 0,
        timestamp: expect.any(Number)
      }
    ]);

    // The v3 routes.
    const page = { offset: 0, limit: 10, direction: 'DESC' as const };
    const leaderboard = await competitionRepository.listNativeLeaderboard(
      competitionId,
      { ...page, sort: 'rating' },
      {}
    );
    expect(
      leaderboard.data.map((r) => [
        r.drop_id,
        r.rank,
        r.rating,
        r.real_time_rating
      ])
    ).toEqual([
      [DROP1, 1, 35, 40],
      [DROP2, 2, 6, 7],
      [DROP3, 3, 0, 0]
    ]);
    const voters = await competitionRepository.listNativeVoters(
      competitionId,
      page,
      {}
    );
    expect(voters.data).toEqual([
      { profile_id: 'p1', votes: 40, credit_spent: 40 },
      { profile_id: 'p2', votes: 7, credit_spent: 7 }
    ]);

    // The log's vote changes, as the runtime's history: the vote history,
    // the score history the "votes over time" views read, and the socket
    // events (the board's too); no event of a claim.
    const history = await sqlExecutor.execute<Record<string, unknown>>(
      `select entry_id, voter_profile_id, value, previous_value,
              aggregate_value, occurred_at
         from ${COMPETITION_VOTE_HISTORY_TABLE} order by occurred_at`
    );
    expect(history.map((h) => Object.values(h).map(String))).toEqual([
      [rows[DROP1], 'p1', '40', '10', '40', String(T + 50_000)],
      [rows[DROP2], 'p2', '7', '0', '7', String(T + 51_000)]
    ]);
    expect(
      await sqlExecutor.execute(
        `select drop_id, vote, timestamp
           from ${legacyGetView(DROP_REAL_VOTE_IN_TIME_TABLE)}
          where wave_id = :wave order by timestamp`,
        { wave: WAVE }
      )
    ).toEqual([
      { drop_id: DROP1, vote: 40, timestamp: T + 50_000 },
      { drop_id: DROP2, vote: 7, timestamp: T + 51_000 },
      // The unmapped voter's change: the entry's total, under its chain place.
      { drop_id: DROP2, vote: 9, timestamp: T + 52_000 }
    ]);
    expect(
      await sqlExecutor.execute(
        `select sequence, mutation_sequence from ${COMPETITION_SCORE_HISTORY_TABLE}
          where value = 9`
      )
    ).toEqual([
      { sequence: chainScoreSequence(52, 0), mutation_sequence: null }
    ]);
    const events = await sqlExecutor.execute<{ event: unknown }>(
      `select event from ${COMPETITION_OUTBOX_TABLE}`
    );
    expect(
      events
        .map(
          (r) =>
            (typeof r.event === 'string' ? JSON.parse(r.event) : r.event)
              .event_type
        )
        .sort()
    ).toEqual([
      'COMPETITION_LEADERBOARD_UPDATED',
      'COMPETITION_VOTE_CHANGED',
      'COMPETITION_VOTE_CHANGED'
    ]);

    // Again, a minute later: nothing changes.
    const first = await dumpTables(
      sqlExecutor,
      TABLES.filter((t) => t !== WAVES_CHAIN_MIRROR_STATE_TABLE)
    );
    const again = await mirror(WRITE, NOW + 60_000).run({ budgetMs: 60_000 });
    expect(again.changes).toEqual({});
    expect(again.decisions).toMatchObject({ mirrored: 0, unchanged: 1 });
    expect(
      await dumpTables(
        sqlExecutor,
        TABLES.filter((t) => t !== WAVES_CHAIN_MIRROR_STATE_TABLE)
      )
    ).toEqual(first);
  });

  it("writes a relaunched chain's unmapped-voter point over an old chain's at the same place", async () => {
    const competitionId = '00000000-0000-4000-8000-0000000000c9';
    const point = (aggregate: number, occurredAt: number) => ({
      height: 50,
      seq: 0,
      entryRowId: '00000000-0000-4000-8000-0000000000e1',
      dropId: '00000000-0000-4000-8000-0000000000d1',
      submitterId: 'profile-author',
      voterProfileId: null,
      value: 10,
      previous: 0,
      aggregate,
      occurredAt,
      reason: null
    });
    const apply = (network: string, aggregate: number, occurredAt: number) =>
      sqlExecutor.executeNativeQueriesInTransaction((connection) =>
        applyHistoryWrites(
          sqlExecutor,
          network,
          { id: competitionId, waveId: WAVE },
          [point(aggregate, occurredAt)],
          1,
          connection,
          { enqueueEvent: jest.fn() } as never,
          false
        )
      );
    await apply('net-1', 10, 1_765_000_000_000);
    // The relaunched chain: the same competition, block 50 seq 0 again.
    await apply('net-2', 25, 1_766_000_000_000);
    // The same chain's place again: written once.
    await apply('net-2', 99, 1_767_000_000_000);
    expect(
      await sqlExecutor.execute(
        `select sequence, value, occurred_at from ${COMPETITION_SCORE_HISTORY_TABLE}
          where competition_id = :competitionId`,
        { competitionId }
      )
    ).toEqual([
      {
        sequence: chainScoreSequence(50, 0),
        value: 25,
        occurred_at: 1_766_000_000_000
      }
    ]);
  });
});

/**
 * The mirror's writes as they were before a vote's Activity log followed
 * the runtime's rule: every competition's votes written as a legacy
 * primary's, which the Activity writer refuses for a hub's.
 */
class EveryVoteActivityDb extends WavesChainMirrorDb {
  override applyWrites(
    plan: Parameters<WavesChainMirrorDb['applyWrites']>[0],
    connection: Parameters<WavesChainMirrorDb['applyWrites']>[1]
  ): Promise<void> {
    return super.applyWrites({ ...plan, legacyPrimary: true }, connection);
  }
}

describe("WavesChainMirror: a vote's Activity log, as the runtime writes it", () => {
  beforeEach(() => clearMirrorTables(sqlExecutor));

  /** A competition of the wave other than its legacy primary (a hub's). */
  const HUB = '00000000-0000-4000-8000-0000000000b5';
  const db = new WavesChainMirrorDb(() => sqlExecutor);
  const index = new WavesChainIndexDb(() => sqlExecutor);
  const mirror = (store: WavesChainMirrorDb, now = NOW) =>
    new WavesChainMirror(
      store,
      index,
      () => WRITE,
      () => now
    );

  /** Decision D's competition: its wave's legacy primary, or a hub's. */
  async function seed(hub: boolean) {
    await ensurePrincipalMap(sqlExecutor);
    await mapPrincipals(sqlExecutor, { [V1]: 'p1', [V2]: 'p2' });
    await sqlExecutor.execute(
      `delete from ${PROFILE_LATEST_LOG_TABLE} where profile_id in ('p1', 'p2')`
    );
    const seeded = await seedImportedCompetition(sqlExecutor, {
      waveId: WAVE,
      authorId: AUTHOR,
      dropIds: [DROP1, DROP2, DROP3],
      timeLockMs: 3_600_000,
      ...(hub ? { hubCompetitionId: HUB } : {})
    });
    await seedChainVotes(index, seeded.competitionId);
    return seeded;
  }

  const count = async (table: string) => {
    const [row] = await sqlExecutor.execute<{ n: number | string }>(
      `select count(*) as n from ${table}`
    );
    return Number(row.n);
  };
  const voteHistory = async () =>
    (
      await sqlExecutor.execute<Record<string, unknown>>(
        `select competition_id, sequence, entry_id, voter_profile_id, value,
                previous_value
           from ${COMPETITION_VOTE_HISTORY_TABLE} order by occurred_at`
      )
    ).map((h) => ({
      competitionId: String(h.competition_id),
      sequence: String(h.sequence),
      entryId: String(h.entry_id),
      voterProfileId: String(h.voter_profile_id),
      value: Number(h.value),
      previous: Number(h.previous_value)
    }));
  const scoreHistory = () =>
    sqlExecutor.execute(
      `select competition_id, kind, voter_profile_id, value, occurred_at
         from ${COMPETITION_SCORE_HISTORY_TABLE} order by occurred_at, kind`
    );
  const activity = () =>
    sqlExecutor.execute(
      `select id, profile_id, target_id, type, additional_data_1,
              additional_data_2, competition_id
         from ${PROFILES_ACTIVITY_LOGS_TABLE} order by profile_id`
    );
  const latestLogs = () =>
    sqlExecutor.execute(
      `select profile_id from ${PROFILE_LATEST_LOG_TABLE}
        where profile_id in ('p1', 'p2') order by profile_id`
    );
  const voteEvents = async (competitionId: string) =>
    (
      await sqlExecutor.execute<{ event: unknown }>(
        `select event from ${COMPETITION_OUTBOX_TABLE}`
      )
    )
      .map((r) => (typeof r.event === 'string' ? JSON.parse(r.event) : r.event))
      .filter(
        (e) =>
          e.event_type === 'COMPETITION_VOTE_CHANGED' &&
          e.competition_id === competitionId
      );

  it("writes a hub competition's vote and score history, and no Activity log", async () => {
    const { competitionId, entryIds: rows } = await seed(true);
    expect(competitionId).toBe(HUB);

    const report = await mirror(db).run({ budgetMs: 60_000 });
    expect(report.decisions).toMatchObject({ mirrored: 1, failed: 0 });

    expect(
      (await voteHistory()).map((h) => [
        h.competitionId,
        h.entryId,
        h.voterProfileId,
        h.value,
        h.previous
      ])
    ).toEqual([
      [HUB, rows[DROP1], 'p1', 40, 10],
      [HUB, rows[DROP2], 'p2', 7, 0]
    ]);
    const point = (
      kind: string,
      voter: string,
      value: number,
      occurredAt: number
    ) => ({
      competition_id: HUB,
      kind,
      voter_profile_id: voter,
      value,
      occurred_at: occurredAt
    });
    expect(await scoreHistory()).toEqual([
      point('AGGREGATE', '', 40, T + 50_000),
      point('VOTER', 'p1', 40, T + 50_000),
      point('AGGREGATE', '', 7, T + 51_000),
      point('VOTER', 'p2', 7, T + 51_000),
      // The unmapped voter's change: the entry's total alone.
      point('AGGREGATE', '', 9, T + 52_000)
    ]);
    expect(await voteEvents(HUB)).toHaveLength(2);
    expect(await activity()).toEqual([]);
    expect(await latestLogs()).toEqual([]);

    // The writer itself still refuses a hub's vote Activity log.
    await expect(
      sqlExecutor.executeNativeQueriesInTransaction((connection) =>
        recordNativePrimaryVoteActivity(
          sqlExecutor,
          {
            competitionId: HUB,
            entryId: rows[DROP1],
            voterProfileId: 'p1',
            previousVote: 40,
            value: 41,
            occurredAt: T + 60_000
          },
          1,
          { connection }
        )
      )
    ).rejects.toThrow('Native primary vote requires exactly one Activity log');
  });

  it("still writes the voter's Activity log of a vote in its wave's legacy primary", async () => {
    const { competitionId } = await seed(false);
    expect(competitionId).not.toBe(HUB);

    const report = await mirror(db).run({ budgetMs: 60_000 });
    expect(report.decisions).toMatchObject({ mirrored: 1, failed: 0 });

    const history = await voteHistory();
    expect(history.map((h) => h.voterProfileId)).toEqual(['p1', 'p2']);
    expect(await activity()).toEqual(
      history.map((h, i) => ({
        id: `${competitionId}:${h.sequence}`,
        profile_id: h.voterProfileId,
        target_id: [DROP1, DROP2][i],
        type: 'DROP_VOTE_EDIT',
        additional_data_1: AUTHOR,
        additional_data_2: WAVE,
        competition_id: competitionId
      }))
    );
    expect(await latestLogs()).toEqual([
      { profile_id: 'p1' },
      { profile_id: 'p2' }
    ]);
  });

  it('retries a decision that failed and catches it up from height 0 on the next run', async () => {
    const { entryIds: rows } = await seed(true);

    // The first run writes the hub's votes as a primary's: the Activity
    // writer refuses them, and the decision's transaction fails whole.
    const failed = await mirror(new EveryVoteActivityDb(() => sqlExecutor)).run(
      { budgetMs: 60_000 }
    );
    expect(failed.decisions).toMatchObject({ mirrored: 0, failed: 1 });
    for (const table of [
      COMPETITION_VOTES_TABLE,
      COMPETITION_VOTE_HISTORY_TABLE,
      COMPETITION_SCORE_HISTORY_TABLE,
      WAVES_CHAIN_MIRROR_EVENTS_TABLE,
      PROFILES_ACTIVITY_LOGS_TABLE
    ]) {
      expect(await count(table)).toBe(0);
    }
    // The cursor and the index height move on; the decision is tried again
    // first, reading its VOTE events again from the log's start (null).
    expect(await db.loadState()).toMatchObject({
      eventsCursor: '52:0@net-1',
      indexHeight: 60,
      retryIds: [D],
      replayFrom: { [D]: null },
      lastError: '1 decision(s) failed; see the log'
    });

    // The next run reads no new event, and goes through from height 0: its
    // votes (set at 50 and 51, below the index height) get their blocks'
    // times, and every VOTE event its history.
    const next = await mirror(db, NOW + 60_000).run({ budgetMs: 60_000 });
    expect(next).toMatchObject({
      events: 0,
      decisions: { mirrored: 1, failed: 0 }
    });
    const votes = await sqlExecutor.execute<Record<string, unknown>>(
      `select entry_id, voter_profile_id, value, created_at, updated_at
         from ${COMPETITION_VOTES_TABLE} order by voter_profile_id`
    );
    expect(votes.map((v) => ({ ...v, value: Number(v.value) }))).toEqual([
      {
        entry_id: rows[DROP1],
        voter_profile_id: 'p1',
        value: 40,
        created_at: T + 50_000,
        updated_at: T + 50_000
      },
      {
        entry_id: rows[DROP2],
        voter_profile_id: 'p2',
        value: 7,
        created_at: T + 51_000,
        updated_at: T + 51_000
      }
    ]);
    expect((await voteHistory()).map((h) => h.voterProfileId)).toEqual([
      'p1',
      'p2'
    ]);
    expect(await count(COMPETITION_SCORE_HISTORY_TABLE)).toBe(5);
    expect(await count(WAVES_CHAIN_MIRROR_EVENTS_TABLE)).toBe(3);
    expect(await activity()).toEqual([]);
    expect(await db.loadState()).toMatchObject({
      eventsCursor: '52:0@net-1',
      retryIds: [],
      replayFrom: {},
      lastError: null
    });
  });

  it('takes a competition whose legacy wave is another wave for no legacy primary, live and in a rebuild', async () => {
    await seed(true);
    const primaryId = legacyCompetitionId(WAVE);
    const OTHER_WAVE = '00000000-0000-4000-8000-0000000000a1';
    const DROP9 = '00000000-0000-4000-8000-0000000000c9';
    await sqlExecutor.execute(
      `update ${COMPETITIONS_TABLE} set legacy_wave_id = :other where id = :id`,
      { other: OTHER_WAVE, id: HUB }
    );

    // The live mirror reads it as no legacy primary.
    const primaryOf = async (id: string) =>
      (await db.targetCompetition(id, [], null))?.competition.legacyPrimary;
    expect(await primaryOf(HUB)).toBe(false);
    expect(await primaryOf(primaryId)).toBe(true);

    // A rebuild writes an imported entry's row for the legacy primary only:
    // elsewhere 6529.io's entry id was random, and the entry waits.
    const rebuild = new WavesChainMirrorDb(() => sqlExecutor, 'rebuild');
    const write = (competitionId: string) =>
      sqlExecutor.executeNativeQueriesInTransaction((connection) =>
        rebuild.writeImportedDecisionRows(
          aChainDecisionState(
            aChainDecision({ decisionId: D, legacyId: competitionId }),
            {
              entries: [
                aChainEntry({
                  entryId: chainId('e9'),
                  decisionId: D,
                  legacyId: DROP9,
                  author: V1
                })
              ]
            }
          ),
          competitionId,
          connection
        )
      );
    expect(await write(HUB)).toEqual({ imported_entry_id_planned: 1 });
    expect(await write(primaryId)).toEqual({});
    expect(
      await sqlExecutor.execute(
        `select competition_id, submitter_id from ${COMPETITION_ENTRIES_TABLE}
          where drop_id = :drop`,
        { drop: DROP9 }
      )
    ).toEqual([{ competition_id: primaryId, submitter_id: 'p1' }]);
  });
});
