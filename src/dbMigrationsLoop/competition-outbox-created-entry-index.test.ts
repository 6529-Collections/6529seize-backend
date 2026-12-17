import type { DataSource } from 'typeorm';
import {
  COMPETITION_OUTBOX_CREATED_ENTRY_EXPRESSION,
  COMPETITION_OUTBOX_CREATED_ENTRY_INDEX
} from '@/entities/ICompetitionRuntime';
import {
  applyCompetitionOutboxCreatedEntryIndex,
  isCompetitionOutboxCreatedEntryColumnStatement
} from './competition-outbox-created-entry-index';
import { applyOnlineSecondaryIndexes } from './online-secondary-indexes';

jest.mock('@/db', () => ({ getDataSource: jest.fn() }));
jest.mock('./online-secondary-indexes', () => ({
  applyOnlineSecondaryIndexes: jest.fn().mockResolvedValue(1)
}));

function sourceWithColumn(rows: object[]): DataSource {
  return { query: jest.fn().mockResolvedValue(rows) } as unknown as DataSource;
}

describe('applyCompetitionOutboxCreatedEntryIndex', () => {
  beforeEach(() => jest.clearAllMocks());

  it('builds the index online once the virtual column exists', async () => {
    const source = sourceWithColumn([{ extra: 'VIRTUAL GENERATED' }]);
    await expect(applyCompetitionOutboxCreatedEntryIndex(source)).resolves.toBe(
      1
    );
    expect(applyOnlineSecondaryIndexes).toHaveBeenCalledWith(
      {
        table: 'competition_outbox',
        label: 'Competition outbox created entry'
      },
      [COMPETITION_OUTBOX_CREATED_ENTRY_INDEX],
      source
    );
  });

  it.each([
    [[]],
    [[{ extra: '' }]],
    [[{ extra: null }]],
    [[{ extra: 'STORED GENERATED' }]]
  ])(
    'refuses to build it before schema sync adds the virtual column (%j)',
    async (rows) => {
      await expect(
        applyCompetitionOutboxCreatedEntryIndex(sourceWithColumn(rows))
      ).rejects.toThrow('run a schema sync of the outbox first');
      expect(applyOnlineSecondaryIndexes).not.toHaveBeenCalled();
    }
  );
});

describe('isCompetitionOutboxCreatedEntryColumnStatement', () => {
  const column = `ALTER TABLE \`competition_outbox\` ADD \`created_entry_id\` varchar(36) AS (${COMPETITION_OUTBOX_CREATED_ENTRY_EXPRESSION}) VIRTUAL NULL`;
  const metadata =
    'INSERT INTO `OM6529`.`typeorm_metadata`(`database`, `schema`, `table`, `type`, `name`, `value`) VALUES (DEFAULT, ?, ?, ?, ?, ?)';
  const metadataParameters = [
    'OM6529',
    'competition_outbox',
    'GENERATED_COLUMN',
    'created_entry_id',
    COMPETITION_OUTBOX_CREATED_ENTRY_EXPRESSION
  ];

  it('allows the column add and its typeorm_metadata row, as staging planned them', () => {
    expect(
      isCompetitionOutboxCreatedEntryColumnStatement({ query: column })
    ).toBe(true);
    expect(
      isCompetitionOutboxCreatedEntryColumnStatement({
        query: metadata,
        parameters: metadataParameters
      })
    ).toBe(true);
  });

  it.each([
    [
      'an undeclared index drop',
      'DROP INDEX `idx_by_hand` ON `competition_outbox`'
    ],
    [
      'a column drop',
      'ALTER TABLE `competition_outbox` DROP COLUMN `created_entry_id`'
    ],
    ['another expression', column.replace('COMPETITION_ENTRY_CREATED', 'X')],
    [
      'another table',
      column.replace('competition_outbox', 'competition_entries')
    ],
    [
      'a metadata delete',
      'DELETE FROM `OM6529`.`typeorm_metadata` WHERE `type` = ? AND `name` = ?'
    ]
  ])('refuses %s', (_, query) => {
    expect(isCompetitionOutboxCreatedEntryColumnStatement({ query })).toBe(
      false
    );
  });

  it.each([
    ['another table', 1, 'competition_entries'],
    ['another type', 2, 'STORED_COLUMN'],
    ['another column', 3, 'other_id'],
    ['another expression', 4, 'NULL']
  ])('refuses a metadata row for %s', (_, position, value) => {
    const parameters = [...metadataParameters];
    parameters[position] = value;
    expect(
      isCompetitionOutboxCreatedEntryColumnStatement({
        query: metadata,
        parameters
      })
    ).toBe(false);
  });

  it('refuses the column add with parameters attached', () => {
    expect(
      isCompetitionOutboxCreatedEntryColumnStatement({
        query: column,
        parameters: ['x']
      })
    ).toBe(false);
  });
});
