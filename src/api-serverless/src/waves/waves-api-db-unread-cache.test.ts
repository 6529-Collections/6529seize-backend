import {
  invalidateWaveUnreadCacheForReaderWaveAfterCommit,
  invalidateWaveUnreadCacheForWaveAfterCommit,
  readWaveUnreadSummaryCache,
  withInFlightWaveUnreadSummaryCacheMiss,
  writeWaveUnreadSummaryCache
} from './wave-unread-cache';
import { WavesApiDb } from './waves.api.db';

jest.mock('./wave-unread-cache', () => ({
  invalidateWaveUnreadCacheForReaderWave: jest.fn(),
  invalidateWaveUnreadCacheForReaderWaveAfterCommit: jest.fn(),
  invalidateWaveUnreadCacheForWaveAfterCommit: jest.fn(),
  readWaveUnreadSummaryCache: jest.fn(),
  withInFlightWaveUnreadSummaryCacheMiss: jest.fn(
    async ({ getValue }: { getValue: () => Promise<unknown> }) =>
      await getValue()
  ),
  writeWaveUnreadSummaryCache: jest.fn()
}));

const readWaveUnreadSummaryCacheMock = jest.mocked(readWaveUnreadSummaryCache);
const writeWaveUnreadSummaryCacheMock = jest.mocked(
  writeWaveUnreadSummaryCache
);

function createRepo() {
  const db = {
    execute: jest.fn(),
    bulkInsert: jest.fn()
  };
  return {
    db,
    repo: new WavesApiDb(() => db as any)
  };
}

describe('WavesApiDb unread summary cache', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns cached summaries without querying the database when every wave is cached', async () => {
    const { db, repo } = createRepo();
    readWaveUnreadSummaryCacheMock.mockResolvedValue({
      cachedByWaveId: {
        'wave-1': {
          unread_drops_count: 3,
          first_unread_drop_serial_no: 11
        }
      },
      uncachedWaveIds: [],
      cacheKeysByWaveId: {
        'wave-1': 'cache-key-1'
      },
      versionedKeysByWaveId: {
        'wave-1': 'cache-key-1'
      }
    });

    await expect(
      repo.findIdentityUnreadDropsSummaryByWaveId(
        {
          identityId: 'reader-1',
          waveIds: ['wave-1']
        },
        {}
      )
    ).resolves.toEqual({
      'wave-1': {
        unread_drops_count: 3,
        first_unread_drop_serial_no: 11
      }
    });

    expect(db.execute).not.toHaveBeenCalled();
    expect(writeWaveUnreadSummaryCacheMock).not.toHaveBeenCalled();
  });

  it('queries and writes only uncached summaries while merging cached results', async () => {
    const { db, repo } = createRepo();
    readWaveUnreadSummaryCacheMock.mockResolvedValue({
      cachedByWaveId: {
        'wave-1': {
          unread_drops_count: 3,
          first_unread_drop_serial_no: 11
        }
      },
      uncachedWaveIds: ['wave-2', 'wave-3'],
      cacheKeysByWaveId: {
        'wave-1': 'cache-key-1',
        'wave-2': 'cache-key-2'
      },
      versionedKeysByWaveId: {
        'wave-1': 'cache-key-1',
        'wave-2': 'cache-key-2',
        'wave-3': 'cache-key-3-settling'
      }
    });
    db.execute
      .mockResolvedValueOnce([
        {
          wave_id: 'wave-2',
          latest_read_timestamp: 1000,
          chat_replies_collapsed: false
        }
      ])
      .mockResolvedValueOnce([
        {
          wave_id: 'wave-2',
          unread_drops_count: '4',
          first_unread_drop_serial_no: '20'
        }
      ]);

    await expect(
      repo.findIdentityUnreadDropsSummaryByWaveId(
        {
          identityId: 'reader-1',
          waveIds: ['wave-1', 'wave-2', 'wave-3']
        },
        {}
      )
    ).resolves.toEqual({
      'wave-1': {
        unread_drops_count: 3,
        first_unread_drop_serial_no: 11
      },
      'wave-2': {
        unread_drops_count: 4,
        first_unread_drop_serial_no: 20
      },
      'wave-3': {
        unread_drops_count: 0,
        first_unread_drop_serial_no: null
      }
    });

    expect(db.execute).toHaveBeenCalledTimes(2);
    expect(db.execute).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('latest_read_timestamp'),
      { identityId: 'reader-1', waveIds: ['wave-2', 'wave-3'] },
      { wrappedConnection: undefined }
    );
    expect(db.execute).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('COUNT(*) AS unread_drops_count'),
      { identityId: 'reader-1', waveId0: 'wave-2', readAt0: 1000 },
      { wrappedConnection: undefined }
    );
    expect(writeWaveUnreadSummaryCacheMock).toHaveBeenCalledWith({
      summariesByWaveId: {
        'wave-2': {
          unread_drops_count: 4,
          first_unread_drop_serial_no: 20
        },
        'wave-3': {
          unread_drops_count: 0,
          first_unread_drop_serial_no: null
        }
      },
      cacheKeysByWaveId: {
        'wave-1': 'cache-key-1',
        'wave-2': 'cache-key-2'
      }
    });
    expect(
      jest.mocked(withInFlightWaveUnreadSummaryCacheMiss)
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        versionedKeysByWaveId: {
          'wave-1': 'cache-key-1',
          'wave-2': 'cache-key-2',
          'wave-3': 'cache-key-3-settling'
        }
      })
    );
  });

  it('bypasses the shared cache inside a transaction', async () => {
    const { db, repo } = createRepo();
    const connection = { connection: {} };
    db.execute
      .mockResolvedValueOnce([
        {
          wave_id: 'wave-1',
          latest_read_timestamp: 1000,
          chat_replies_collapsed: false
        }
      ])
      .mockResolvedValueOnce([
        {
          wave_id: 'wave-1',
          unread_drops_count: 0,
          first_unread_drop_serial_no: null
        }
      ]);

    await expect(
      repo.findIdentityUnreadDropsSummaryByWaveId(
        { identityId: 'reader-1', waveIds: ['wave-1'] },
        { connection }
      )
    ).resolves.toEqual({
      'wave-1': { unread_drops_count: 0, first_unread_drop_serial_no: null }
    });

    expect(readWaveUnreadSummaryCacheMock).not.toHaveBeenCalled();
    expect(writeWaveUnreadSummaryCacheMock).not.toHaveBeenCalled();
    expect(db.execute).toHaveBeenCalledTimes(2);
    expect(db.execute).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('latest_read_timestamp'),
      { identityId: 'reader-1', waveIds: ['wave-1'] },
      { wrappedConnection: connection }
    );
    expect(db.execute).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('COUNT(*) AS unread_drops_count'),
      { identityId: 'reader-1', waveId0: 'wave-1', readAt0: 1000 },
      { wrappedConnection: connection }
    );
  });

  describe('reader metric writes move cached summaries after commit', () => {
    const connection = { connection: {} };
    const readerWave = { identityId: 'reader-1', waveId: 'wave-1' };

    it.each([
      [
        'updateWaveReaderMetricLatestReadTimestamp',
        (repo: WavesApiDb) =>
          repo.updateWaveReaderMetricLatestReadTimestamp('wave-1', 'reader-1', {
            connection
          })
      ],
      [
        'setWaveReaderMetricLatestReadTimestamp',
        (repo: WavesApiDb) =>
          repo.setWaveReaderMetricLatestReadTimestamp(
            'wave-1',
            'reader-1',
            123,
            { connection }
          )
      ],
      [
        'setDirectMessageUnreadFromSerial',
        (repo: WavesApiDb) =>
          repo.setDirectMessageUnreadFromSerial(
            {
              waveId: 'wave-1',
              readerId: 'reader-1',
              firstUnreadSerialNo: 5,
              latestReadTimestamp: 123
            },
            { connection }
          )
      ],
      [
        'setWaveMuted',
        (repo: WavesApiDb) =>
          repo.setWaveMuted(
            { waveId: 'wave-1', readerId: 'reader-1', muted: true },
            { connection }
          )
      ]
    ])('%s bumps the reader-wave version', async (_name, write) => {
      const { db, repo } = createRepo();
      db.execute.mockResolvedValue([]);

      await write(repo);

      expect(
        jest.mocked(invalidateWaveUnreadCacheForReaderWaveAfterCommit)
      ).toHaveBeenCalledWith(readerWave, connection);
    });

    it.each([
      [
        'insertMissingWaveReaderMetrics',
        (repo: WavesApiDb) =>
          repo.insertMissingWaveReaderMetrics(
            {
              waveId: 'wave-1',
              readerIds: ['reader-1'],
              latestReadTimestamp: 1
            },
            { connection }
          )
      ],
      [
        'recordDirectMessageUnreadDrop',
        (repo: WavesApiDb) =>
          repo.recordDirectMessageUnreadDrop(
            {
              waveId: 'wave-1',
              recipientIds: ['reader-1'],
              dropSerialNo: 3,
              dropCreatedAt: 100
            },
            { connection }
          )
      ]
    ])('%s bumps the wave version', async (_name, write) => {
      const { db, repo } = createRepo();
      db.execute.mockResolvedValue([]);

      await write(repo);

      expect(
        jest.mocked(invalidateWaveUnreadCacheForWaveAfterCommit)
      ).toHaveBeenCalledWith('wave-1', connection);
    });
  });
});
