import moment = require('moment-timezone');
jest.mock('@/api/push-notifications/push-notifications.service', () => ({
  sendIdentityPushNotifications: jest.fn()
}));
jest.mock('@/api/waves/wave-score.service', () => ({
  waveScoreService: { requestWaveScoreRefreshBestEffort: jest.fn() },
  WaveScoreDirtyRefreshReason: { DROP_CHANGED: 'DROP_CHANGED' }
}));
jest.mock('@/nftsLoop/db.nfts', () => ({
  getNewestMeme: async () => ({
    id: mockCard,
    name: 'Art',
    artist: 'Someone',
    artist_seize_handle: 'artist'
  })
}));
jest.mock('@/deployer-dropper', () => ({ deployerDropper: {} }));
jest.mock('@/api/device-signing/bot-device-signer', () => ({
  CommittedDropSignatures: class {
    async signCommitted() {}
  }
}));
jest.mock('@/sql-executor', () => ({
  sqlExecutor: {
    oneOrNull: jest.fn(),
    execute: jest.fn(),
    executeNativeQueriesInTransaction: jest.fn()
  }
}));
import { AnnounceMintStateChangeUseCase } from './announce-mint-state-change.use-case';
import { sqlExecutor } from '@/sql-executor';
import { Time } from '@/time';
import { mintWindow } from './sellout';

const drop = jest.fn();
const read = jest.fn();
const job = new AnnounceMintStateChangeUseCase(
  { drop } as never,
  { getMintStatsFromMemeClaim: read } as never,
  { getStringArray: () => ['one'], getStringOrNull: () => null } as never
);
const handle = () => job.handle({});
const last = {
  block: 200,
  atSeconds: Date.parse('2026-12-28T17:42:03Z') / 1000
};
const full = { minted: 310, total: 310, remaining: 0 };
const open = { minted: 309, total: 310, remaining: 1 };
const marks = new Set<string>();
let clock: Date;
let mockCard = 593;
beforeEach(() => {
  jest.resetAllMocks();
  mockCard = 593;
  clock = new Date('2026-12-28T17:45:00Z');
  jest
    .spyOn(Time, 'nowInTimezone')
    .mockImplementation((tz) => moment.tz(clock, tz));
  marks.clear();
  read.mockImplementation(async (_id, _ctx, block) =>
    block === 199 ? open : full
  );
  drop.mockResolvedValue([]);
  (sqlExecutor.oneOrNull as jest.Mock).mockImplementation(
    async (sql: string) =>
      sql.includes('atSeconds')
        ? last
        : marks.has(sql.split('from ')[1].split(' ')[0])
          ? { id: 593 }
          : null
  );
  (sqlExecutor.execute as jest.Mock).mockImplementation(async (sql: string) =>
    marks.add(sql.split('into ')[1].split(' ')[0])
  );
  (
    sqlExecutor.executeNativeQueriesInTransaction as jest.Mock
  ).mockImplementation((fn) => fn({}));
});
afterEach(() => {
  jest.restoreAllMocks();
});
it('announces one confirmed sellout between phases and skips reminders and close', async () => {
  await handle();
  await handle();
  for (const time of ['2026-12-29T14:00:00Z', '2026-12-29T15:00:00Z']) {
    clock = new Date(time);
    await handle();
  }
  expect(drop).toHaveBeenCalledTimes(1);
  const { message, mentionedUsers } = drop.mock.calls[0][0];
  for (const text of [
    '#593 - Art',
    'Artist: Someone',
    'Edition Size: 310',
    '2h 2m 3s',
    '/the-memes/593',
    'Minted out!'
  ])
    expect(message).toContain(text);
  expect(mentionedUsers).toEqual(['artist']);
});
it('preserves a scheduled unsold close', async () => {
  read.mockResolvedValue(open);
  await handle();
  expect(drop).not.toHaveBeenCalled();
  clock = new Date('2026-12-29T15:00:00Z');
  await handle();
  await handle();
  expect(drop).toHaveBeenCalledTimes(1);
  expect(drop.mock.calls[0][0].message).toContain('Closing Edition Size: 309');
});
it('does not announce a reduced cap or incomplete index', async () => {
  read
    .mockResolvedValueOnce(full)
    .mockResolvedValueOnce({ ...open, total: 330 });
  await handle();
  read
    .mockResolvedValueOnce(full)
    .mockResolvedValueOnce(open)
    .mockResolvedValueOnce(open);
  await handle();
  expect(drop).not.toHaveBeenCalled();
});
it('leaves no completion marker when posting fails', async () => {
  drop.mockRejectedValueOnce(new Error('failed'));
  await expect(handle()).rejects.toThrow('failed');
  expect(marks.size).toBe(0);
  await handle();
  expect(marks.size).toBe(2);
});
it('uses Athens local time in summer and skips Sunday', () => {
  clock = new Date('2026-06-08T14:40:00Z');
  expect(mintWindow(Time.nowInTimezone('Europe/Athens'))?.start).toEqual(
    clock.getTime() / 1000
  );
  clock = new Date('2026-06-07T14:40:00Z');
  expect(mintWindow(Time.nowInTimezone('Europe/Athens'))).toBeNull();
});

it('skips a stale newest card and does not repeat a phase after five minutes', async () => {
  read.mockResolvedValue(open);
  for (const instant of [
    '2026-12-28T15:40:00Z',
    '2026-12-28T15:45:00Z',
    '2026-12-30T15:40:00Z'
  ]) {
    clock = new Date(instant);
    await handle();
  }
  expect(drop).toHaveBeenCalledTimes(1);
  expect(drop.mock.calls[0][0].message).toContain('Phase 0 is Live!');
});
it('waits for the indexed final block at closing time', async () => {
  clock = new Date('2026-12-29T15:00:00Z');
  read
    .mockResolvedValueOnce(full)
    .mockResolvedValueOnce(open)
    .mockResolvedValueOnce(open);
  await handle();
  expect(drop).not.toHaveBeenCalled();
  clock = new Date('2026-12-29T15:05:00Z');
  await handle();
  expect(drop.mock.calls[0][0].message).toContain('Minted out!');
});

it('checks earlier blocks if a non-claim mint followed the final claim', async () => {
  (sqlExecutor.oneOrNull as jest.Mock).mockImplementation(
    async (sql: string, { upper }: { upper: number }) => {
      if (!sql.includes('atSeconds')) return null;
      return upper > 202 ? { ...last, block: 202 } : last;
    }
  );
  await handle();
  expect(drop).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith(593, {}, 199);
});
it('falls back to ordinary completion after the confirmation grace period on a historical RPC failure', async () => {
  read.mockImplementation(async (_id, _ctx, block) => {
    if (block) throw new Error('Unavailable');
    return full;
  });
  clock = new Date('2026-12-29T15:00:00Z');
  await handle();
  expect(drop).not.toHaveBeenCalled();
  clock = new Date('2026-12-29T15:20:00Z');
  await handle();
  await handle();
  expect(drop).toHaveBeenCalledTimes(1);
  expect(drop.mock.calls[0][0].message).toContain('Closing Edition Size: 310');
});

it('announces Public only after its gap and follows the full 24-hour UTC window', async () => {
  mockCard = 595;
  read.mockResolvedValue(open);
  for (const instant of [
    '2027-01-01T17:20:00Z',
    '2027-01-01T17:30:00Z',
    '2027-01-02T14:40:00Z',
    '2027-01-02T15:00:00Z',
    '2027-01-02T15:40:00Z'
  ]) {
    clock = new Date(instant);
    await handle();
  }
  expect(drop.mock.calls.map(([body]) => body.message)).toEqual([
    expect.stringContaining('tomorrow at 15:40 UTC'),
    expect.stringContaining('Minting closes at 15:40 UTC'),
    expect.stringContaining('Minting Completed')
  ]);
});
