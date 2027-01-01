import 'reflect-metadata';
import {
  COMPETITIONS_TABLE,
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE,
  COMPETITION_OUTBOX_TABLE
} from '@/constants';
import { COMPETITION_OUTBOX_CREATED_ENTRY_INDEX } from '@/entities/ICompetitionRuntime';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { Time } from '@/time';
import { Logger } from '@/logging';
import {
  CompetitionEntryRepository,
  CREATED_ENTRY_INDEX_RECHECK_MS,
  NativeDropEntry
} from './competition-entry.repository';

const LEGACY = 'legacy-competition';
const NATIVE = 'native-competition';
const INDEX = COMPETITION_OUTBOX_CREATED_ENTRY_INDEX.name;

const competition = (id: string, legacyWaveId: string | null) => ({
  id,
  wave_id: `wave-${id}`,
  legacy_wave_id: legacyWaveId,
  execution_mode: 'ACTIVE',
  type: 'RANK',
  lifecycle: 'PUBLISHED',
  title: id,
  description: null,
  participation_config: {},
  voting_config: {},
  decision_config: {},
  winner_config: {},
  outcome_config: [],
  config_version: 1,
  participation_starts_at: null,
  participation_ends_at: null,
  voting_starts_at: null,
  voting_ends_at: null,
  created_at: 1,
  updated_at: 1,
  published_at: 1,
  ended_at: null,
  cancelled_at: null,
  archived_at: null
});

const entry = (id: string, competitionId: string, dropId: string) => ({
  id,
  competition_id: competitionId,
  wave_id: `wave-${competitionId}`,
  drop_id: dropId,
  submitter_id: 'artist',
  status: 'ACTIVE',
  config_version: 1,
  submitted_at: 10,
  withdrawn_at: null,
  disqualified_at: null,
  won_at: null,
  rank: null,
  decision_id: null
});

const event = (
  id: string,
  competitionId: string,
  entryId: string | null,
  eventType: string
) => ({
  id,
  competition_id: competitionId,
  wave_id: `wave-${competitionId}`,
  semantic_key: `key-${id}`,
  event: { event_type: eventType, competition_entry_id: entryId },
  created_at: 1,
  next_attempt_at: 1,
  delivered_at: 1
});

/**
 * Each drop's entry in the migrated competition is shaped to hit one edge of
 * the origin check: the JSON comparison of the entry id takes the entries
 * column's collation (case-insensitive, no trailing-space padding) and the
 * event type comparison is binary (case-sensitive, trailing spaces ignored).
 */
const expected: Record<
  string,
  Pick<NativeDropEntry, 'id' | 'legacy_origin'>[]
> = {
  'drop-migrated': [{ id: 'entry-migrated', legacy_origin: true }],
  'drop-native': [{ id: 'entry-native', legacy_origin: false }],
  'drop-created-elsewhere': [
    { id: 'entry-created-elsewhere', legacy_origin: true }
  ],
  'drop-upper-case-id': [{ id: 'entry-upper-case-id', legacy_origin: false }],
  'drop-padded-id': [{ id: 'entry-padded-id', legacy_origin: true }],
  'drop-lower-case-type': [
    { id: 'entry-lower-case-type', legacy_origin: true }
  ],
  'drop-padded-type': [{ id: 'entry-padded-type', legacy_origin: false }],
  'drop-shared': [
    { id: 'entry-shared-legacy', legacy_origin: true },
    { id: 'entry-shared-native', legacy_origin: false }
  ],
  'drop-none': []
};

const votes = Array.from({ length: 400 }, (_, index) =>
  event(
    `vote-${index}`,
    LEGACY,
    index % 2 ? 'entry-migrated' : 'entry-native',
    'COMPETITION_VOTE_CHANGED'
  )
);

async function setIndexVisible(visible: boolean): Promise<void> {
  await sqlExecutor.execute(
    `ALTER TABLE ${COMPETITION_OUTBOX_TABLE} ALTER INDEX ${INDEX} ${visible ? 'VISIBLE' : 'INVISIBLE'}, ALGORITHM=INPLACE, LOCK=NONE`
  );
}

async function originsOf(
  repository: CompetitionEntryRepository
): Promise<Record<string, Pick<NativeDropEntry, 'id' | 'legacy_origin'>[]>> {
  const result: Record<
    string,
    Pick<NativeDropEntry, 'id' | 'legacy_origin'>[]
  > = {};
  for (const dropId of Object.keys(expected)) {
    const entries = await repository.findDropEntries(dropId, {});
    result[dropId] = entries.map(({ id, legacy_origin }) => ({
      id,
      legacy_origin
    }));
  }
  return result;
}

function findDropEntriesSql(execute: jest.SpyInstance): readonly string[] {
  return execute.mock.calls
    .map(([sql]) => String(sql))
    .filter((sql) => sql.includes('as legacy_origin'));
}

describeWithSeed(
  'findDropEntries entry origin',
  [
    {
      table: COMPETITIONS_TABLE,
      rows: [competition(LEGACY, 'legacy-wave'), competition(NATIVE, null)]
    },
    {
      table: COMPETITION_ENTRIES_TABLE,
      rows: [
        entry('entry-migrated', LEGACY, 'drop-migrated'),
        entry('entry-native', LEGACY, 'drop-native'),
        entry('entry-created-elsewhere', LEGACY, 'drop-created-elsewhere'),
        entry('entry-upper-case-id', LEGACY, 'drop-upper-case-id'),
        entry('entry-padded-id', LEGACY, 'drop-padded-id'),
        entry('entry-lower-case-type', LEGACY, 'drop-lower-case-type'),
        entry('entry-padded-type', LEGACY, 'drop-padded-type'),
        entry('entry-shared-legacy', LEGACY, 'drop-shared'),
        entry('entry-shared-native', NATIVE, 'drop-shared')
      ]
    },
    {
      table: COMPETITION_OUTBOX_TABLE,
      rows: [
        event(
          'created-native',
          LEGACY,
          'entry-native',
          'COMPETITION_ENTRY_CREATED'
        ),
        event(
          'created-elsewhere',
          NATIVE,
          'entry-created-elsewhere',
          'COMPETITION_ENTRY_CREATED'
        ),
        event(
          'created-upper-case-id',
          LEGACY,
          'ENTRY-UPPER-CASE-ID',
          'COMPETITION_ENTRY_CREATED'
        ),
        event(
          'created-padded-id',
          LEGACY,
          'entry-padded-id ',
          'COMPETITION_ENTRY_CREATED'
        ),
        event(
          'created-lower-case-type',
          LEGACY,
          'entry-lower-case-type',
          'competition_entry_created'
        ),
        event(
          'created-padded-type',
          LEGACY,
          'entry-padded-type',
          'COMPETITION_ENTRY_CREATED '
        ),
        event('created-null-id', LEGACY, null, 'COMPETITION_ENTRY_CREATED'),
        event(
          'updated-migrated',
          LEGACY,
          'entry-migrated',
          'COMPETITION_ENTRY_UPDATED'
        ),
        ...votes
      ]
    },
    {
      table: COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE,
      rows: [
        {
          entry_id: 'entry-native',
          version: 1,
          competition_id: LEGACY,
          drop_id: 'drop-native',
          content: {},
          signature_message: 'message',
          signature: 'signature',
          signed_payload: null,
          signed_content: null,
          actor_id: 'artist',
          created_at: 1
        }
      ]
    }
  ],
  () => {
    afterEach(async () => {
      jest.restoreAllMocks();
      await setIndexVisible(true);
    });

    it('gives every entry the origin the JSON-only statement gives it', async () => {
      const execute = jest.spyOn(sqlExecutor, 'execute');
      const indexed = await originsOf(
        new CompetitionEntryRepository(() => sqlExecutor)
      );
      expect(indexed).toEqual(expected);
      expect(
        findDropEntriesSql(execute).every((sql) =>
          sql.includes('event.created_entry_id=e.id and ')
        )
      ).toBe(true);

      execute.mockClear();
      await setIndexVisible(false);
      const jsonOnly = await originsOf(
        new CompetitionEntryRepository(() => sqlExecutor)
      );
      expect(jsonOnly).toEqual(expected);
      expect(
        findDropEntriesSql(execute).some((sql) =>
          sql.includes('created_entry_id=')
        )
      ).toBe(false);
    });

    it('reads the created event through the created-entry index', async () => {
      await sqlExecutor.execute(`ANALYZE TABLE ${COMPETITION_OUTBOX_TABLE}`);
      const execute = jest.spyOn(sqlExecutor, 'execute');
      const repository = new CompetitionEntryRepository(() => sqlExecutor);
      await repository.findDropEntries('drop-migrated', {});
      const [sql] = findDropEntriesSql(execute);
      const [plan] = await sqlExecutor.execute<Record<string, string>>(
        `EXPLAIN FORMAT=TREE ${sql}`,
        { dropId: 'drop-migrated' }
      );
      expect(Object.values(plan)[0]).toContain(
        `Index lookup on event using ${INDEX} (created_entry_id=e.id, competition_id=c.id)`
      );
    });

    it('returns the same entries from the locking read', async () => {
      const repository = new CompetitionEntryRepository(() => sqlExecutor);
      const unlocked = await repository.findDropEntries('drop-shared', {});
      const locked = await sqlExecutor.executeNativeQueriesInTransaction(
        (connection) =>
          repository.lockDropMemberships('drop-shared', { connection })
      );
      expect(locked).toEqual(unlocked);
      expect(locked.map(({ signed }) => signed)).toEqual([false, false]);
      expect(
        (await repository.findDropEntries('drop-native', {}))[0].signed
      ).toBe(true);
    });

    it('keeps the JSON-only statement while the index is missing and looks again after a minute', async () => {
      let now = 1_000_000;
      jest.spyOn(Time, 'currentMillis').mockImplementation(() => now);
      const execute = jest.spyOn(sqlExecutor, 'execute');
      const info = jest.spyOn(Logger.prototype, 'info');
      const inUse = () =>
        info.mock.calls.filter(
          ([message]) =>
            message === 'competition_outbox_created_entry_index_in_use'
        ).length;
      const indexChecks = () =>
        execute.mock.calls.filter(([sql]) =>
          String(sql).includes('information_schema.statistics')
        ).length;
      const repository = new CompetitionEntryRepository(() => sqlExecutor);

      await setIndexVisible(false);
      await repository.findDropEntries('drop-native', {});
      now += CREATED_ENTRY_INDEX_RECHECK_MS - 1;
      await setIndexVisible(true);
      await repository.findDropEntries('drop-native', {});
      expect(indexChecks()).toBe(1);
      expect(inUse()).toBe(0);
      expect(
        findDropEntriesSql(execute).map((sql) =>
          sql.includes('created_entry_id=')
        )
      ).toEqual([false, false]);

      now += 1;
      await repository.findDropEntries('drop-native', {});
      now += 10 * CREATED_ENTRY_INDEX_RECHECK_MS;
      await repository.findDropEntries('drop-native', {});
      expect(indexChecks()).toBe(2);
      expect(inUse()).toBe(1);
      expect(
        findDropEntriesSql(execute).map((sql) =>
          sql.includes('created_entry_id=')
        )
      ).toEqual([false, false, true, true]);
    });

    it('answers with the JSON-only statement when the index check fails', async () => {
      let now = 1_000_000;
      jest.spyOn(Time, 'currentMillis').mockImplementation(() => now);
      const execute = sqlExecutor.execute.bind(sqlExecutor);
      const spy = jest
        .spyOn(sqlExecutor, 'execute')
        .mockImplementation((sql, ...rest) =>
          String(sql).includes('information_schema.statistics')
            ? Promise.reject(new Error('read pool unavailable'))
            : execute(sql, ...rest)
        );
      const indexChecks = () =>
        spy.mock.calls.filter(([sql]) =>
          String(sql).includes('information_schema.statistics')
        ).length;
      const repository = new CompetitionEntryRepository(() => sqlExecutor);

      expect(await originsOf(repository)).toEqual(expected);
      expect(
        await sqlExecutor.executeNativeQueriesInTransaction((connection) =>
          repository.lockDropMemberships('drop-shared', { connection })
        )
      ).toEqual(await repository.findDropEntries('drop-shared', {}));
      expect(indexChecks()).toBe(1);
      expect(
        findDropEntriesSql(spy).some((sql) => sql.includes('created_entry_id='))
      ).toBe(false);

      now += CREATED_ENTRY_INDEX_RECHECK_MS;
      spy.mockImplementation(execute);
      await repository.findDropEntries('drop-migrated', {});
      expect(indexChecks()).toBe(2);
      const statements = findDropEntriesSql(spy);
      expect(statements[statements.length - 1]).toContain(
        'event.created_entry_id=e.id and '
      );
    });
  }
);
