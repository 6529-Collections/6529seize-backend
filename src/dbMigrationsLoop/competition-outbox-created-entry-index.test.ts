import type { DataSource } from 'typeorm';
import { COMPETITION_OUTBOX_CREATED_ENTRY_INDEX } from '@/entities/ICompetitionRuntime';
import { applyCompetitionOutboxCreatedEntryIndex } from './competition-outbox-created-entry-index';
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
