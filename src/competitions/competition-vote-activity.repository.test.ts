import 'reflect-metadata';
import { DataSource } from 'typeorm';
import {
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_VOTE_HISTORY_TABLE,
  PROFILES_ACTIVITY_LOGS_TABLE,
  WAVES_CHAIN_MIRROR_EVENTS_TABLE
} from '@/constants';
import fc from 'fast-check';
import { PROXY_PIN_STATEMENT_BYTES } from '@/db/proxy-session-pinning';
import { formatNamedParameters } from '@/db/sql-named-parameters';
import { applyCompetitionVoteHistoryRetainedIndexes } from '@/dbMigrationsLoop/competition-vote-history-retained-indexes';
import { CompetitionEntryStatus } from '@/entities/ICompetition';
import {
  COMPETITION_VOTE_HISTORY_RETAINED_ID_INDEX,
  COMPETITION_VOTE_HISTORY_RETAINED_TIME_INDEX,
  CompetitionVoteHistoryEntity
} from '@/entities/ICompetitionRuntime';
import { env } from '@/env';
import { ProfileActivityLogType } from '@/entities/IProfileActivityLog';
import { sqlExecutor, SqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { archivedVoteActivity } from '@/tests/fixtures/archived-vote-activity.fixture';
import { CompetitionVoteActivityRepository } from './competition-vote-activity.repository';
import { DropsDb } from '@/drops/drops.db';
import { PageSortDirection } from '@/api/page-request';

const transferredAt = Date.UTC(2026, 9, 9, 7);
const competitionId = 'competition';
const waveId = 'wave';
const contents = { reason: 'CREDIT_OVERSPENT', oldVote: '85192', newVote: 555 };

function entry(id: string, competition = competitionId, withdrawn = false) {
  return {
    id,
    competition_id: competition,
    wave_id: waveId,
    drop_id: `drop-${id}`,
    submitter_id: 'submitter',
    status: withdrawn
      ? CompetitionEntryStatus.WITHDRAWN
      : CompetitionEntryStatus.ACTIVE,
    config_version: 1,
    submitted_at: transferredAt
  };
}

function native(sequence: number, time: number, entryId = 'entry') {
  return {
    sequence,
    competition_id: competitionId,
    entry_id: entryId,
    voter_profile_id: 'voter',
    previous_value: 0,
    value: 100,
    aggregate_value: 100,
    credit_delta: 100,
    occurred_at: time
  };
}

function legacy(
  id: string,
  time: number,
  wave = waveId,
  type = ProfileActivityLogType.DROP_VOTE_EDIT
) {
  return {
    id,
    competition_id:
      wave === waveId && time <= transferredAt ? competitionId : null,
    profile_id: 'voter',
    target_id: 'historical-deleted-drop',
    additional_data_1: 'submitter',
    additional_data_2: wave,
    proxy_id: 'proxy',
    type,
    created_at: new Date(time),
    contents
  };
}

const historicalLogs = [
  legacy('legacy-a', transferredAt - 1000),
  legacy('legacy-z', transferredAt - 1000),
  legacy('legacy-old', transferredAt - 3000),
  legacy('at-transfer', transferredAt),
  legacy('wrong-wave', transferredAt - 1000, 'another-wave'),
  legacy('after-transfer', transferredAt + 1000)
];

async function insertArchivedLogs(
  logs: Parameters<typeof archivedVoteActivity>[0][]
) {
  const rows = logs.map(archivedVoteActivity);
  await sqlExecutor.bulkInsert(
    COMPETITION_VOTE_HISTORY_TABLE,
    rows,
    Object.keys(rows[0]),
    {}
  );
}

/** Retained logs without a stored id: each is known as `<competition>:<sequence>`. */
async function insertArchivedLogsWithoutStoredId(
  logs: { sequence: number; created_at: Date | null }[]
) {
  if (!logs.length) return;
  const rows = logs.map(({ sequence, created_at }) => ({
    ...archivedVoteActivity({
      ...legacy('unused', transferredAt),
      created_at
    }),
    legacy_activity_id: null,
    sequence
  }));
  await sqlExecutor.bulkInsert(
    COMPETITION_VOTE_HISTORY_TABLE,
    rows,
    Object.keys(rows[0]),
    {}
  );
}

describeWithSeed(
  'transferred competition vote activity',
  [
    {
      table: COMPETITION_ENTRIES_TABLE,
      rows: [entry('entry'), entry('hidden', competitionId, true)]
    },
    {
      table: COMPETITION_VOTE_HISTORY_TABLE,
      rows: [
        native(1, transferredAt - 2000),
        native(2, transferredAt + 1000),
        native(3, transferredAt + 1000),
        native(4, transferredAt + 2000, 'hidden'),
        native(5, transferredAt - 1000),
        ...historicalLogs.map(archivedVoteActivity)
      ]
    }
  ],
  () => {
    let repository: CompetitionVoteActivityRepository;
    beforeEach(() => {
      repository = new CompetitionVoteActivityRepository(() => sqlExecutor);
    });
    const list = (offset: number, limit: number) =>
      repository.list(competitionId, offset, limit, {});

    const source = new DataSource({
      type: 'mysql',
      host: env.getStringOrThrow('DB_HOST'),
      port: env.getIntOrThrow('DB_PORT'),
      username: env.getStringOrThrow('DB_USER'),
      password: env.getStringOrThrow('DB_PASS'),
      database: env.getStringOrThrow('DB_NAME'),
      entities: [CompetitionVoteHistoryEntity],
      synchronize: false
    });
    const retainedIndexes = [
      COMPETITION_VOTE_HISTORY_RETAINED_TIME_INDEX.name,
      COMPETITION_VOTE_HISTORY_RETAINED_ID_INDEX.name
    ];

    async function dropRetainedIndexes(): Promise<void> {
      const existing: { name: string }[] = await source.query(
        `SELECT DISTINCT index_name AS name FROM information_schema.statistics
         WHERE table_schema = DATABASE() AND table_name = ? AND index_name IN (?, ?)`,
        [COMPETITION_VOTE_HISTORY_TABLE, ...retainedIndexes]
      );
      if (existing.length)
        await source.query(
          `ALTER TABLE \`${COMPETITION_VOTE_HISTORY_TABLE}\` ${existing
            .map(({ name }) => `DROP INDEX \`${name}\``)
            .join(', ')}`
        );
    }

    /** Rows the engine read to answer one page of the list. */
    async function rowsReadByPage(limit: number): Promise<number> {
      await sqlExecutor.execute(
        `ANALYZE TABLE ${COMPETITION_VOTE_HISTORY_TABLE}`
      );
      return sqlExecutor.executeNativeQueriesInTransaction(
        async (connection) => {
          const rowsRead = async () => {
            const counters = await sqlExecutor.execute<{ Value: string }>(
              "SHOW SESSION STATUS LIKE 'Handler_read%'",
              {},
              { wrappedConnection: connection }
            );
            return counters.reduce((sum, row) => sum + Number(row.Value), 0);
          };
          const start = await rowsRead();
          // Reading the counters can itself count; take that out.
          const counting = (await rowsRead()) - start;
          const before = await rowsRead();
          const page = await repository.list(competitionId, 0, limit, {
            connection
          });
          expect(page).toHaveLength(limit);
          return (await rowsRead()) - before - counting;
        }
      );
    }

    beforeAll(async () => {
      await source.initialize();
    });
    afterAll(async () => {
      // The indexes are migration-managed: leave the worker's database with
      // them, as an environment has them.
      await applyCompetitionVoteHistoryRetainedIndexes(source);
      await source.destroy();
    });

    it('pages only uncommitted indexed edits and preserves later local sequence numbers', async () => {
      const network = '0x' + 'aa'.repeat(32);
      await sqlExecutor.execute(
        `insert into ${WAVES_CHAIN_MIRROR_EVENTS_TABLE} (network,height,seq,applied_at)
        values (:network,12,1,1),(:network,13,1,1)`,
        { network }
      );
      const tail = () => ({
        network,
        from: 13,
        included: [] as number[],
        changes: [12, 13].map((height) => ({
          height,
          seq: 1,
          sequence: 'vote-' + height + '-1',
          drop_id: 'drop-entry',
          voter_profile_id: 'voter',
          submitter_id: 'submitter',
          previous_value: 5,
          value: 7,
          occurred_at: transferredAt + height * 10000
        }))
      });
      const view = tail();
      const first = await repository.list(competitionId, 0, 1, {}, view);
      expect(first.map((r) => r.sequence)).toEqual(['vote-13-1']);
      expect(view.included).toEqual([1]);
      expect(await repository.list(competitionId, 1, 8, {}, tail())).toEqual(
        await list(0, 8)
      );
    });

    it('combines retained logs and native changes before applying stable pagination', async () => {
      const pages = [];
      for (const offset of [0, 2, 4, 6]) pages.push(await list(offset, 2));
      expect(
        pages.flat().map((row) => row.legacy_id ?? Number(row.sequence))
      ).toEqual([
        3,
        2,
        'at-transfer',
        5,
        'legacy-z',
        'legacy-a',
        1,
        'legacy-old'
      ]);
      expect(await list(8, 2)).toEqual([]);
    });

    it('merges raw driver-decoded shared dates and exact native milliseconds before bounded pagination', async () => {
      await sqlExecutor.execute(
        `DELETE FROM ${COMPETITION_VOTE_HISTORY_TABLE}`
      );
      const time = '2025-08-09 12:14:22';
      const sharedTime = new Date('2025-08-09T12:14:22').getTime();
      const logs = ['legacy-a', 'legacy-z', `${competitionId}:33`];
      const nativeRows = [
        native(31, sharedTime + 1000),
        native(32, sharedTime - 1000),
        native(33, sharedTime + 2234)
      ];
      await sqlExecutor.bulkInsert(
        COMPETITION_VOTE_HISTORY_TABLE,
        nativeRows,
        Object.keys(nativeRows[0]),
        {}
      );
      await insertArchivedLogs(
        logs.map((id) => ({
          ...legacy(id, transferredAt),
          target_id: 'drop-entry',
          created_at: time
        }))
      );
      const [source] = await sqlExecutor.execute<{ created_at: string }>(
        `SELECT activity_created_at AS created_at FROM ${COMPETITION_VOTE_HISTORY_TABLE}
         WHERE legacy_activity_id='legacy-a'`
      );
      expect(new Date(source.created_at).getTime()).toBe(sharedTime);
      const page = (offset: number, limit: number) =>
        repository.list(competitionId, offset, limit, {});
      const actual = [];
      for (const offset of [0, 2, 4]) actual.push(...(await page(offset, 2)));
      expect(
        actual.map((row) => row.legacy_id ?? Number(row.sequence))
      ).toEqual([33, 31, 'legacy-z', 'legacy-a', 32]);
      expect(actual.map((row) => Number(row.occurred_at))).toEqual([
        sharedTime + 2234,
        sharedTime + 1000,
        sharedTime,
        sharedTime,
        sharedTime - 1000
      ]);
      expect(actual.filter((row) => Number(row.sequence) === 33)).toHaveLength(
        1
      );
      expect(await page(5, 2)).toEqual([]);
    });

    it('retains an unknown shared timestamp as null after every dated activity', async () => {
      const log = {
        ...legacy('unknown-time', transferredAt),
        created_at: null
      };
      await insertArchivedLogs([log]);
      const rows = await repository.list(competitionId, 0, 50, {});
      expect(rows[rows.length - 1]).toMatchObject({
        legacy_id: 'unknown-time',
        legacy_created_at: null,
        occurred_at: null
      });
    });

    it('preserves original adjustment contents, proxy, author and deleted-drop references', async () => {
      const rows = await list(4, 1);
      expect(rows[0]).toMatchObject({
        legacy_id: 'legacy-z',
        drop_id: 'historical-deleted-drop',
        voter_profile_id: 'voter',
        submitter_id: 'submitter',
        proxy_id: 'proxy'
      });
      expect(Number(rows[0].occurred_at)).toBe(transferredAt - 1000);
      expect(JSON.parse(rows[0].legacy_contents!)).toEqual(contents);
    });

    it('uses the preserved identity and payload instead of the old profile log', async () => {
      const row = {
        ...legacy('retained-wave-log', transferredAt),
        target_id: 'drop-entry',
        created_at: null
      };
      await insertArchivedLogs([row]);
      await sqlExecutor.bulkInsert(
        PROFILES_ACTIVITY_LOGS_TABLE,
        [{ ...row, contents: JSON.stringify({ oldVote: 0, newVote: 1 }) }],
        Object.keys(row),
        {}
      );

      const drops = new DropsDb(() => sqlExecutor);
      const waveLogs = await drops.findDropLogEntities(
        {
          wave_id: waveId,
          drop_id: 'drop-entry',
          log_types: [ProfileActivityLogType.DROP_VOTE_EDIT],
          offset: 0,
          limit: 20,
          sort_direction: PageSortDirection.DESC
        },
        {}
      );
      expect(waveLogs).toHaveLength(1);
      expect(waveLogs[0]).toMatchObject({
        id: row.id,
        created_at: null,
        proxy_id: row.proxy_id
      });
      expect(JSON.parse(waveLogs[0].contents)).toEqual(row.contents);
      expect((await list(0, 25)).at(-1)).toMatchObject({
        legacy_id: row.id,
        occurred_at: null
      });
    });

    it('keeps separate competition activity isolated from shared primary logs and hidden entries', async () => {
      const rows = await repository.list('another-competition', 0, 10, {});
      expect(rows).toEqual([]);
      expect(
        (await list(0, 20)).some((row) => row.drop_id === 'drop-hidden')
      ).toBe(false);
    });

    it('paginates deep mixed histories when both sources exceed the page candidate count', async () => {
      const sequences = Array.from({ length: 40 }, (_, index) => index + 20);
      const nativeRows = sequences.map((sequence) =>
        native(sequence, transferredAt - (sequence - 10) * 1000)
      );
      await sqlExecutor.bulkInsert(
        COMPETITION_VOTE_HISTORY_TABLE,
        nativeRows,
        Object.keys(nativeRows[0]),
        {}
      );
      await insertArchivedLogs(
        sequences.map((sequence) =>
          legacy(`deep-${sequence}`, transferredAt - (sequence - 10) * 1000)
        )
      );
      const expected = [
        3,
        2,
        'at-transfer',
        5,
        'legacy-z',
        'legacy-a',
        1,
        'legacy-old',
        ...sequences.flatMap((sequence) => [sequence, `deep-${sequence}`])
      ];
      const actual: (number | string)[] = [];
      for (let offset = 0; offset < expected.length; offset += 7) {
        actual.push(
          ...(await list(offset, 7)).map(
            (row) => row.legacy_id ?? Number(row.sequence)
          )
        );
      }
      expect(actual).toEqual(expected);
      expect(new Set(actual).size).toBe(expected.length);
      expect(await list(expected.length, 7)).toEqual([]);
    });

    it('keeps the exact UTC transfer boundary under a different MySQL session timezone', async () => {
      const expected = await list(0, 20);
      await sqlExecutor.executeNativeQueriesInTransaction(
        async (connection) => {
          const options = { wrappedConnection: connection };
          const [{ zone }] = await sqlExecutor.execute<{ zone: string }>(
            'SELECT @@session.time_zone AS zone',
            {},
            options
          );
          try {
            await sqlExecutor.execute("SET time_zone = '+05:00'", {}, options);
            expect(
              await repository.list(competitionId, 0, 20, { connection })
            ).toEqual(expected);
          } finally {
            await sqlExecutor.execute(
              'SET time_zone = :zone',
              { zone },
              options
            );
          }
        }
      );
    });

    it('uses exact native log identities for deduplication and enrichment without rounding native timestamps', async () => {
      const logs = [
        {
          ...legacy(`${competitionId}:2`, transferredAt + 1000),
          target_id: 'drop-entry'
        },
        {
          ...legacy(`${competitionId}:4`, transferredAt + 2000),
          target_id: 'drop-hidden'
        }
      ];
      // Attach the archived display fields to the existing native mutation.
      const linked = archivedVoteActivity(logs[0]);
      await sqlExecutor.execute(
        `UPDATE ${COMPETITION_VOTE_HISTORY_TABLE}
         SET occurred_at=:time, legacy_activity_id=:legacy_activity_id,
           legacy_activity=:legacy_activity, activity_wave_id=:activity_wave_id,
           activity_target_id=:activity_target_id, activity_proxy_id=:activity_proxy_id
         WHERE sequence=2`,
        { ...linked, time: transferredAt + 1234 }
      );
      await insertArchivedLogs([{ ...logs[1], competition_id: competitionId }]);
      const rows = await list(0, 30);
      expect(rows.filter((row) => Number(row.sequence) === 2)).toHaveLength(1);
      expect(rows.find((row) => Number(row.sequence) === 2)).toMatchObject({
        legacy_id: null,
        occurred_at: transferredAt + 1234,
        proxy_id: 'proxy'
      });
      expect(
        JSON.parse(
          rows.find((row) => Number(row.sequence) === 2)!.legacy_contents!
        )
      ).toEqual(contents);
      expect(rows.some((row) => row.drop_id === 'drop-hidden')).toBe(false);
    });

    it('uses permanent competition scoping even when shared log timestamps overlap native operation', async () => {
      const expected = await list(0, 30);
      const log = {
        ...legacy('retained-overlap', transferredAt + 1000),
        competition_id: competitionId
      };
      await insertArchivedLogs([log]);
      const actual = await list(0, 30);
      expect(actual).toHaveLength(expected.length + 1);
      expect(
        actual.filter((row) => row.legacy_id === 'retained-overlap')
      ).toHaveLength(1);
      for (const row of expected) expect(actual).toContainEqual(row);
    });

    it('retains native-born reason and proxy attribution without wave-scoped activity', async () => {
      await sqlExecutor.execute(
        `UPDATE ${COMPETITION_VOTE_HISTORY_TABLE} SET contents=:contents,proxy_id='native-proxy' WHERE sequence=3`,
        { contents: JSON.stringify(contents) }
      );
      const row = (await list(0, 1))[0];
      expect(row.proxy_id).toBe('native-proxy');
      expect(JSON.parse(row.legacy_contents!)).toEqual(contents);
    });

    // The API can run before dbMigrationsLoop has installed the retained-log
    // indexes, or after a restore that lacks them: MySQL ignores the hints
    // then, and the pages must not depend on the indexes.
    describe.each([
      ['with the retained-log indexes', true],
      ['without the retained-log indexes', false]
    ])('%s', (_, indexed) => {
      beforeAll(async () => {
        if (indexed) await applyCompetitionVoteHistoryRetainedIndexes(source);
        else await dropRetainedIndexes();
      });

      it('pages retained logs of one second in id order, whether or not the id was stored', async () => {
        await sqlExecutor.execute(
          `DELETE FROM ${COMPETITION_VOTE_HISTORY_TABLE}`
        );
        const second = transferredAt - 5000;
        await insertArchivedLogs([
          ...['aaa', 'mmm', 'zzz'].map((id) => legacy(id, second)),
          legacy('older', second - 1000)
        ]);
        await insertArchivedLogsWithoutStoredId(
          [8, 61, 700].map((sequence) => ({
            sequence,
            created_at: new Date(second)
          }))
        );
        const expected = [
          'zzz',
          'mmm',
          `${competitionId}:8`,
          `${competitionId}:700`,
          `${competitionId}:61`,
          'aaa',
          'older'
        ];
        for (const size of [1, 2, 3]) {
          const actual = [];
          for (let offset = 0; offset < expected.length; offset += size) {
            actual.push(
              ...(await list(offset, size)).map((row) => row.legacy_id)
            );
          }
          expect(actual).toEqual(expected);
        }
      });

      it('hides a retained log only when its id is exactly a native vote of the competition', async () => {
        const hidden = `${competitionId}:2`;
        const lookAlikes = [
          `${competitionId}:02`,
          `${competitionId}:2x`,
          `x:${competitionId}:2`,
          'another-competition:2',
          `${competitionId}:99`,
          `${competitionId}:99999999999999999999`
        ];
        await insertArchivedLogs(
          [hidden, ...lookAlikes].map((id) => ({
            ...legacy(id, transferredAt - 500),
            competition_id: competitionId
          }))
        );
        const ids = (await list(0, 50)).map((row) => row.legacy_id);
        expect(ids).not.toContain(hidden);
        expect(ids).toEqual(expect.arrayContaining(lookAlikes));
      });

      it('pages any mix of native votes and retained logs as one page of everything', async () => {
        const seconds = fc.constantFrom<number | null>(null, 1000, 2000, 3000);
        await fc.assert(
          fc.asyncProperty(
            fc.array(fc.constantFrom(500, 1000, 1500, 2500), { maxLength: 8 }),
            fc.array(fc.record({ stored: fc.boolean(), second: seconds }), {
              maxLength: 14
            }),
            fc.constantFrom(1, 2, 3, 5),
            async (nativeAges, retained, size) => {
              await sqlExecutor.execute(
                `DELETE FROM ${COMPETITION_VOTE_HISTORY_TABLE}`
              );
              const createdAt = (age: number | null) =>
                age === null ? null : new Date(transferredAt - age);
              const nativeRows = nativeAges.map((age, index) =>
                native(100 + index, transferredAt - age)
              );
              if (nativeRows.length) {
                await sqlExecutor.bulkInsert(
                  COMPETITION_VOTE_HISTORY_TABLE,
                  nativeRows,
                  Object.keys(nativeRows[0]),
                  {}
                );
              }
              const stored = retained.flatMap(({ stored, second }, index) =>
                stored
                  ? [
                      {
                        ...legacy(
                          `${'zqcma'[index % 5]}-${index}`,
                          transferredAt
                        ),
                        created_at: createdAt(second)
                      }
                    ]
                  : []
              );
              // Reserve explicit sequences before MySQL assigns IDs to the other logs.
              await insertArchivedLogsWithoutStoredId(
                retained.flatMap(({ stored, second }, index) =>
                  stored
                    ? []
                    : [
                        {
                          // Sequence order differs from the ids' text order.
                          sequence: 1000 + ((index * 37) % 97),
                          created_at: createdAt(second)
                        }
                      ]
                )
              );
              if (stored.length) await insertArchivedLogs(stored);
              const total = nativeRows.length + retained.length;
              const everything = await list(0, 100);
              expect(everything).toHaveLength(total);
              const pages = [];
              for (let offset = 0; offset < total; offset += size) {
                pages.push(...(await list(offset, size)));
              }
              expect(pages).toEqual(everything);
            }
          ),
          { numRuns: 25 }
        );
      });
    });

    describe('rows read with the retained-log indexes', () => {
      const logs = Array.from({ length: 1500 }, (_, index) =>
        legacy(
          `long-${String(index).padStart(4, '0')}`,
          transferredAt - 10_000 - index * 1000
        )
      );

      beforeAll(async () => {
        await applyCompetitionVoteHistoryRetainedIndexes(source);
      });

      it('reads a page of a long archive without reading the whole archive', async () => {
        await insertArchivedLogs(logs);
        // The page's candidates with their lookups, not the archive's 1,500
        // logs. The read without the indexes fails this.
        expect(await rowsReadByPage(20)).toBeLessThan(logs.length / 3);
      });

      it('reads every retained log without a stored id, and only those, on top of the page', async () => {
        await insertArchivedLogs(logs);
        const page = await rowsReadByPage(20);
        // No index holds the order of ids built from sequences, so these logs
        // are read and sorted in full on every request. The backfill stored
        // every id; this pins the cost if such logs ever appear.
        const withoutStoredId = 40;
        await insertArchivedLogsWithoutStoredId(
          Array.from({ length: withoutStoredId }, (_, index) => ({
            sequence: 500_000 + index,
            created_at: new Date(transferredAt - 20_000_000 - index * 1000)
          }))
        );
        const read = await rowsReadByPage(20);
        expect(read).toBeGreaterThan(page + withoutStoredId);
        expect(read).toBeLessThan(page + withoutStoredId * 6);
        expect(read).toBeLessThan(logs.length / 3);
      });
    });
  }
);

describe('competition vote activity statement', () => {
  it('stays under the proxy pin size with the most chain markers a read sends', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repository = new CompetitionVoteActivityRepository(
      () => ({ execute }) as unknown as SqlExecutor
    );
    const change = {
      height: 9_999_999_999,
      seq: 9999,
      sequence: 'vote-9999999999-9999',
      drop_id: 'drop',
      voter_profile_id: 'voter',
      submitter_id: 'submitter',
      previous_value: 0,
      value: 1,
      occurred_at: transferredAt
    };
    // The repository refuses more than 8,000 characters of marker pairs.
    const pair = JSON.stringify([change.height, change.seq]).length + 1;
    const changes = Array.from(
      { length: Math.floor(7999 / pair) },
      () => change
    );
    await repository.list(
      'c'.repeat(36),
      100_000,
      100,
      {},
      {
        network: '0x' + 'a'.repeat(64),
        from: change.height,
        included: [],
        changes
      }
    );
    const [sql, params] = execute.mock.calls[0];
    expect(String(params.positions).length).toBeGreaterThan(7900);
    expect(
      Buffer.byteLength(formatNamedParameters(sql, params), 'utf8')
    ).toBeLessThan(PROXY_PIN_STATEMENT_BYTES);
  });
});
