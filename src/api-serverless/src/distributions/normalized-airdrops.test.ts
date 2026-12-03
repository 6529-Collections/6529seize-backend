import { refreshNormalizedAirdrops } from '@/api/distributions/normalized-airdrops';
import { DISTRIBUTION_NORMALIZED_TABLE } from '@/constants';
import { sqlExecutor } from '@/sql-executor';

jest.mock('@/sql-executor', () => ({
  sqlExecutor: {
    oneOrNull: jest.fn(),
    execute: jest.fn(),
    bulkUpsert: jest.fn()
  }
}));

const metadata = { card_name: 'Character Set', mint_date: null };
const ctx = { connection: { connection: {} } };

beforeEach(() => jest.resetAllMocks());

it('adds the Museum reserve while preserving recorded mints and finalized phases', async () => {
  jest.mocked(sqlExecutor.oneOrNull).mockResolvedValue(metadata);
  jest
    .mocked(sqlExecutor.execute)
    .mockResolvedValueOnce([
      { wallet: 'museum', airdrops: 33 },
      { wallet: 'team', airdrops: 2 }
    ])
    .mockResolvedValueOnce([
      {
        wallet: 'team',
        airdrops: 1,
        minted: 4,
        phases: '["Phase 0","Airdrop"]',
        allowlist: '[{"phase":"Phase 0"}]'
      }
    ])
    .mockResolvedValueOnce([{ wallet: 'Museum', display: '6529museum.eth' }]);
  const recordWrite = jest.fn(async (write: () => Promise<void>) => write());

  await refreshNormalizedAirdrops(
    'CONTRACT',
    582,
    ['museum', 'team'],
    ctx,
    recordWrite
  );

  expect(recordWrite).toHaveBeenCalledTimes(1);
  expect(sqlExecutor.execute).toHaveBeenNthCalledWith(
    3,
    expect.stringContaining('WHERE LOWER(wallet) IN (:wallets)'),
    { wallets: ['museum'] },
    { wrappedConnection: ctx.connection }
  );
  const [table, rows, , updatedFields, context] = jest.mocked(
    sqlExecutor.bulkUpsert
  ).mock.calls[0];
  expect(table).toBe(DISTRIBUTION_NORMALIZED_TABLE);
  expect(rows).toEqual([
    expect.objectContaining({
      wallet: 'team',
      total_count: 6,
      airdrops: 2,
      phases: '["Phase 0","Airdrop"]'
    }),
    expect.objectContaining({
      wallet: 'museum',
      wallet_display: '6529museum.eth',
      total_count: 33,
      airdrops: 33,
      allowlist: '[]'
    })
  ]);
  expect(updatedFields).toEqual(['airdrops', 'total_count', 'phases']);
  expect(context).toBe(ctx);
});

it('does not make a distribution look finalized before EMMA has normalized it', async () => {
  jest.mocked(sqlExecutor.oneOrNull).mockResolvedValue(null);
  await refreshNormalizedAirdrops('contract', 582, ['museum'], ctx);
  expect(sqlExecutor.execute).not.toHaveBeenCalled();
  expect(sqlExecutor.bulkUpsert).not.toHaveBeenCalled();
});

it('clears all airdrops while retaining recorded mints and allowlist entries', async () => {
  jest.mocked(sqlExecutor.oneOrNull).mockResolvedValue(metadata);
  jest
    .mocked(sqlExecutor.execute)
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([
      {
        wallet: 'team',
        airdrops: 1,
        minted: 4,
        phases: '["Airdrop"]',
        allowlist: '[]'
      },
      {
        wallet: 'artist',
        airdrops: 2,
        minted: 0,
        phases: '["Airdrop","Phase 1"]',
        allowlist: '[{"phase":"Phase 1"}]'
      },
      {
        wallet: 'museum',
        airdrops: 33,
        minted: 0,
        phases: '["Airdrop"]',
        allowlist: '[]'
      }
    ]);
  await refreshNormalizedAirdrops(
    'contract',
    582,
    ['team', 'artist', 'museum'],
    ctx
  );
  expect(sqlExecutor.execute).toHaveBeenNthCalledWith(
    3,
    expect.stringContaining(`DELETE FROM ${DISTRIBUTION_NORMALIZED_TABLE}`),
    { contract: 'contract', cardId: 582, wallets: ['museum'] },
    { wrappedConnection: ctx.connection }
  );
  expect(jest.mocked(sqlExecutor.bulkUpsert).mock.calls[0][1]).toEqual([
    expect.objectContaining({
      wallet: 'team',
      total_count: 4,
      airdrops: 0,
      phases: '[]'
    }),
    expect.objectContaining({
      wallet: 'artist',
      total_count: 0,
      airdrops: 0,
      phases: '["Phase 1"]'
    })
  ]);
  expect(jest.mocked(sqlExecutor.bulkUpsert).mock.calls[0][3]).toEqual([
    'airdrops',
    'total_count',
    'phases'
  ]);
});
