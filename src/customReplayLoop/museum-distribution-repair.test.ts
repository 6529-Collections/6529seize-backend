import {
  parseMuseumDistributionRepairMode,
  repairMuseumDistributions
} from './museum-distribution-repair';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';
import { sqlExecutor } from '@/sql-executor';

jest.mock('@/sql-executor', () => ({
  sqlExecutor: {
    oneOrNull: jest.fn(),
    execute: jest.fn(),
    executeNativeQueriesInTransaction: jest.fn()
  }
}));
jest.mock('@/mint-log/mint-log-recorder', () => ({
  mintLogRecorder: { mode: jest.fn(), writeWithin: jest.fn() }
}));

const connection = { connection: {} };
const candidate = {
  card_name: 'Character Set',
  mint_date: new Date('2026-12-02T13:54:59Z'),
  wallet_display: '6529museum.eth',
  saved_airdrops: 33,
  public_airdrops: null,
  other_allocations: 0,
  paid_mints: 0
};

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(mintLogRecorder.mode).mockReturnValue('off');
  jest
    .mocked(sqlExecutor.executeNativeQueriesInTransaction)
    .mockImplementation((run) => run(connection));
  jest
    .mocked(mintLogRecorder.writeWithin)
    .mockImplementation((_, __, write) => write());
});

it('requires an explicit repair mode', () => {
  expect(() => parseMuseumDistributionRepairMode({})).toThrow(
    'DRY_RUN or APPLY'
  );
  expect(() => parseMuseumDistributionRepairMode({ mode: 'WRITE' })).toThrow(
    'DRY_RUN or APPLY'
  );
});

it('previews the 43 audited rows using their saved amounts', async () => {
  jest
    .mocked(sqlExecutor.oneOrNull)
    .mockResolvedValue(candidate)
    .mockResolvedValueOnce({ ...candidate, saved_airdrops: 31 });

  const result = await repairMuseumDistributions('DRY_RUN');

  expect(result).toMatchObject({
    needed: 43,
    inserted: 0,
    conflicts: 0,
    mint_log_mode: 'off'
  });
  expect(result.rows[0]).toEqual({
    card_id: 493,
    status: 'needed',
    airdrops: 31
  });
  expect(result.rows.at(-1)).toEqual({
    card_id: 582,
    status: 'needed',
    airdrops: 33
  });
  expect(sqlExecutor.executeNativeQueriesInTransaction).not.toHaveBeenCalled();
  expect(sqlExecutor.execute).not.toHaveBeenCalled();
  expect(mintLogRecorder.writeWithin).not.toHaveBeenCalled();
});

it('inserts and logs only missing rows, then does nothing on a second apply', async () => {
  const present = new Set([493]);
  jest.mocked(sqlExecutor.oneOrNull).mockImplementation(
    async (_, params) =>
      ({
        ...candidate,
        public_airdrops: present.has(params?.cardId) ? 33 : null
      }) as never
  );
  jest.mocked(sqlExecutor.execute).mockImplementation(async (_, params) => {
    present.add(params?.cardId);
    return [];
  });

  await expect(repairMuseumDistributions('APPLY')).resolves.toMatchObject({
    complete: true,
    needed: 0,
    inserted: 42,
    conflicts: 0
  });
  await expect(repairMuseumDistributions('APPLY')).resolves.toMatchObject({
    complete: true,
    needed: 0,
    inserted: 0,
    conflicts: 0
  });

  expect(mintLogRecorder.writeWithin).toHaveBeenCalledTimes(42);
  expect(mintLogRecorder.writeWithin).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ kind: 'dist.airdrops' }),
    connection,
    expect.any(Function),
    { requireEntryWhenEnabled: true }
  );
  expect(sqlExecutor.execute).toHaveBeenCalledTimes(42);
  expect(sqlExecutor.execute).toHaveBeenNthCalledWith(
    1,
    expect.stringContaining('INSERT INTO distribution_normalized'),
    expect.objectContaining({ cardId: 502, airdrops: 33 }),
    { wrappedConnection: connection }
  );
});

it('reports conflicting data without overwriting public rows or guessing mint counts', async () => {
  jest
    .mocked(sqlExecutor.oneOrNull)
    .mockResolvedValue({ ...candidate, public_airdrops: 33 })
    .mockResolvedValueOnce({ ...candidate, public_airdrops: 20 })
    .mockResolvedValueOnce({ ...candidate, paid_mints: 1 })
    .mockResolvedValueOnce({ ...candidate, other_allocations: 1 })
    .mockResolvedValueOnce({ ...candidate, saved_airdrops: 0 })
    .mockResolvedValueOnce(null);

  const result = await repairMuseumDistributions('APPLY');

  expect(result).toMatchObject({ complete: false, inserted: 0, conflicts: 5 });
  expect(result.rows[0]).toMatchObject({
    reason: 'Existing public Museum row has 20 airdrops, expected 33'
  });
  expect(sqlExecutor.execute).not.toHaveBeenCalled();
  expect(mintLogRecorder.writeWithin).not.toHaveBeenCalled();
});

it.each([
  { publicAirdrops: 33, status: 'present', conflicts: 0 },
  { publicAirdrops: 20, status: 'conflict', conflicts: 1 }
])(
  'uses the committed amount after a duplicate insert ($status)',
  async ({ publicAirdrops, status, conflicts }) => {
    jest
      .mocked(sqlExecutor.oneOrNull)
      .mockResolvedValue({ ...candidate, public_airdrops: 33 })
      .mockResolvedValueOnce(candidate)
      .mockResolvedValueOnce({ ...candidate, public_airdrops: publicAirdrops });
    jest.mocked(sqlExecutor.execute).mockRejectedValueOnce({
      code: 'ER_DUP_ENTRY'
    });

    const result = await repairMuseumDistributions('APPLY');

    expect(result).toMatchObject({ inserted: 0, conflicts });
    expect(result.rows[0]).toMatchObject({ card_id: 493, status });
    expect(sqlExecutor.execute).toHaveBeenCalledTimes(1);
  }
);
