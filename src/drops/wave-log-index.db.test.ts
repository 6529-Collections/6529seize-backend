import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { PageSortDirection } from '@/api/page-request';
import {
  COMPETITION_VOTE_HISTORY_TABLE,
  PROFILES_ACTIVITY_LOGS_TABLE
} from '@/constants';
import { applyProfileActivityLogWaveIndex } from '@/dbMigrationsLoop/profile-activity-log-wave-index';
import {
  PROFILE_ACTIVITY_LOG_WAVE_INDEX,
  ProfileActivityLog,
  ProfileActivityLogType
} from '@/entities/IProfileActivityLog';
import { env } from '@/env';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { archivedVoteActivity } from '@/tests/fixtures/archived-vote-activity.fixture';
import { DropsDb } from './drops.db';
import {
  resetWaveLogIndexUsable,
  waveLogIndexUsable,
  waveLogsByTypeSql
} from './wave-log-index';

const { DROP_CREATED, DROP_COMMENT, DROP_CLAPPED, DROP_VOTE_EDIT } =
  ProfileActivityLogType;
const repo = new DropsDb(() => sqlExecutor);
const ctx: RequestContext = { timer: undefined };

const row = (
  id: string,
  type: ProfileActivityLogType,
  second: number,
  waveId = 'wave-1'
) => ({
  id,
  profile_id: 'profile-1',
  target_id: `drop-of-${id}`,
  type,
  additional_data_2: waveId,
  contents: {},
  created_at: new Date(Date.UTC(2026, 10, 7, 12, 0, second))
});

// Several rows share a second, within a type, across types and across sources.
const logs = [
  row('log-01', DROP_CREATED, 10),
  row('log-02', DROP_CREATED, 20),
  row('log-03', DROP_CREATED, 20),
  row('log-04', DROP_COMMENT, 20),
  row('log-05', DROP_CLAPPED, 30),
  row('log-06', DROP_CREATED, 40),
  row('log-07', DROP_COMMENT, 40),
  row('log-08', DROP_CLAPPED, 50),
  row('log-09', DROP_CREATED, 60),
  row('log-10', DROP_CREATED, 60),
  row('log-11', DROP_CREATED, 60)
];
// In insertion order, which is their sequence in vote history.
const votes = [
  row('vote-a', DROP_VOTE_EDIT, 20),
  row('vote-b', DROP_VOTE_EDIT, 35),
  row('vote-c', DROP_VOTE_EDIT, 60),
  row('vote-d', DROP_VOTE_EDIT, 60),
  row('vote-e', DROP_VOTE_EDIT, 60),
  row('vote-f', DROP_VOTE_EDIT, 80)
];
const otherRows = {
  // Vote edits come from vote history only; an old copy in the log is skipped.
  oldVoteCopy: row('log-12', DROP_VOTE_EDIT, 70),
  otherWaveLog: row('log-90', DROP_CREATED, 25, 'wave-2'),
  otherWaveVote: row('vote-z', DROP_VOTE_EDIT, 45, 'wave-2')
};
// Votes of other waves, so that one wave is a small part of vote history.
const otherWavesVotes = Array.from({ length: 120 }, (_, index) =>
  row(
    `vote-other-${index}`,
    DROP_VOTE_EDIT,
    index % 60,
    `wave-${10 + (index % 30)}`
  )
);

/** created_at, then source (votes after logs), then vote sequence or log id. */
function expectedIds(
  types: ProfileActivityLogType[],
  direction: PageSortDirection
): string[] {
  const merged = [
    ...logs.map((log) => ({ ...log, source: 0, sequence: 0 })),
    ...votes.map((vote, index) => ({ ...vote, source: 1, sequence: index + 1 }))
  ]
    .filter((it) => types.includes(it.type))
    .sort(
      (a, b) =>
        a.created_at.getTime() - b.created_at.getTime() ||
        a.source - b.source ||
        a.sequence - b.sequence ||
        a.id.localeCompare(b.id)
    )
    .map((it) => it.id);
  return direction === PageSortDirection.ASC ? merged : merged.reverse();
}

describeWithSeed(
  'DropsDb whole-wave logs through the wave index',
  [
    {
      table: PROFILES_ACTIVITY_LOGS_TABLE,
      rows: [...logs, otherRows.oldVoteCopy, otherRows.otherWaveLog]
    },
    {
      table: COMPETITION_VOTE_HISTORY_TABLE,
      rows: [...votes, otherRows.otherWaveVote, ...otherWavesVotes].map(
        archivedVoteActivity
      )
    }
  ],
  () => {
    const source = new DataSource({
      type: 'mysql',
      host: env.getStringOrThrow('DB_HOST'),
      port: env.getIntOrThrow('DB_PORT'),
      username: env.getStringOrThrow('DB_USER'),
      password: env.getStringOrThrow('DB_PASS'),
      database: env.getStringOrThrow('DB_NAME'),
      entities: [ProfileActivityLog],
      synchronize: false
    });
    const dropIndex = () =>
      source.query(
        `ALTER TABLE ${PROFILES_ACTIVITY_LOGS_TABLE} DROP INDEX ${PROFILE_ACTIVITY_LOG_WAVE_INDEX.name}`
      );
    const read = (
      types: ProfileActivityLogType[],
      direction: PageSortDirection,
      offset: number,
      limit: number
    ) =>
      repo
        .findDropLogEntities(
          {
            wave_id: 'wave-1',
            drop_id: null,
            log_types: types,
            sort_direction: direction,
            offset,
            limit
          },
          ctx
        )
        .then((rows) => rows.map((it) => it.id));

    beforeAll(async () => {
      await source.initialize();
      await applyProfileActivityLogWaveIndex(source);
    });

    beforeEach(() => resetWaveLogIndexUsable());

    // Other suites read wave logs without the index, as a new database does.
    afterAll(async () => {
      resetWaveLogIndexUsable();
      try {
        await dropIndex();
      } finally {
        await source.destroy();
      }
    });

    const typeSets = [
      [DROP_CREATED, DROP_VOTE_EDIT, DROP_CLAPPED, DROP_COMMENT],
      [DROP_CREATED, DROP_VOTE_EDIT],
      [DROP_CREATED, DROP_COMMENT, DROP_CLAPPED],
      [DROP_COMMENT]
    ];
    const cases = typeSets.flatMap((types) =>
      [PageSortDirection.DESC, PageSortDirection.ASC].map(
        (direction) => [types.join(','), direction, types] as const
      )
    );

    it.each(cases)(
      'pages %s %s in one fixed order, each row once',
      async (_name, direction, types) => {
        await expect(waveLogIndexUsable(sqlExecutor)).resolves.toBe(true);
        const expected = expectedIds(types, direction);
        const pageSize = 3;
        for (let offset = 0; offset <= expected.length; offset += pageSize) {
          await expect(
            read(types, direction, offset, pageSize)
          ).resolves.toEqual(expected.slice(offset, offset + pageSize));
        }
      }
    );

    it.each([PageSortDirection.DESC, PageSortDirection.ASC])(
      'reads every branch in index order and sorts only the merged rows (%s)',
      async (direction) => {
        await sqlExecutor.execute(
          `ANALYZE TABLE ${PROFILES_ACTIVITY_LOGS_TABLE}, ${COMPETITION_VOTE_HISTORY_TABLE}`
        );
        const { sql, params } = waveLogsByTypeSql(
          {
            wave_id: 'wave-1',
            log_types: typeSets[0],
            sort_direction: direction,
            offset: 3,
            limit: 3
          },
          5000
        );
        const [plan] = await sqlExecutor.execute<Record<string, string>>(
          `EXPLAIN FORMAT=TREE ${sql}`,
          params
        );
        const tree = Object.values(plan)[0];
        const occurrences = (part: string) => tree.split(part).length - 1;
        // Vote history's primary key is sequence alone, so its
        // (wave, created_at) index already holds the branch's order.
        expect(tree).toContain(
          'Index lookup on h using idx_competition_vote_activity_wave_time'
        );
        expect(
          occurrences(
            `Index lookup on ${PROFILES_ACTIVITY_LOGS_TABLE} using ${PROFILE_ACTIVITY_LOG_WAVE_INDEX.name}`
          )
        ).toBe(3);
        // The only sort is the one that merges the branches' rows.
        expect(occurrences('Sort')).toBe(1);
        expect(occurrences('Table scan on h')).toBe(0);
      }
    );

    it('returns the rows the scanned read returns', async () => {
      const types = typeSets[0];
      const byType = await read(types, PageSortDirection.DESC, 0, 100);
      resetWaveLogIndexUsable(false);
      const scanned = await read(types, PageSortDirection.DESC, 0, 100);
      const sorted = (ids: string[]) =>
        [...ids].sort((a, b) => a.localeCompare(b));
      expect(sorted(byType)).toEqual(sorted(scanned));
      expect(byType).toHaveLength(logs.length + votes.length);
    });

    const hideIndex = () =>
      source.query(
        `ALTER TABLE ${PROFILES_ACTIVITY_LOGS_TABLE} ALTER INDEX ${PROFILE_ACTIVITY_LOG_WAVE_INDEX.name} INVISIBLE`
      );

    it.each([
      ['dropped', dropIndex],
      ['hidden', hideIndex]
    ])(
      'answers with the scanned read when the index is %s under it',
      async (_how, remove) => {
        const types = typeSets[0];
        await expect(waveLogIndexUsable(sqlExecutor)).resolves.toBe(true);
        await remove();
        try {
          const ids = await read(types, PageSortDirection.DESC, 0, 100);
          expect(ids).toHaveLength(logs.length + votes.length);
          await expect(waveLogIndexUsable(sqlExecutor)).resolves.toBe(false);
        } finally {
          await applyProfileActivityLogWaveIndex(source);
        }
      }
    );
  }
);
