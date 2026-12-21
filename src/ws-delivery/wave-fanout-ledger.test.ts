import { Time } from '@/time';
import { FanoutFrameKey, RedisWaveFanoutLedger } from './wave-fanout-ledger';

const frame = (overrides: Partial<FanoutFrameKey> = {}): FanoutFrameKey => ({
  dropId: 'drop-1',
  updateType: 'DROP_UPDATE',
  newDrop: false,
  ...overrides
});

/** The three Redis helpers over one in-memory map. */
function memoryRedis() {
  const values = new Map<string, unknown>();
  const ttls = new Map<string, Time>();
  const get = jest.fn(async (key: string) => values.get(key) ?? null);
  const set = jest.fn(async (key: string, value: unknown, ttl?: Time) => {
    values.set(key, value);
    if (ttl) ttls.set(key, ttl);
  });
  const setIfAbsent = jest.fn(async (key: string, ttl: Time) => {
    if (values.has(key)) return false;
    values.set(key, '1');
    ttls.set(key, ttl);
    return true;
  });
  const ledger = new RedisWaveFanoutLedger(
    get as never,
    set as never,
    setIfAbsent as never
  );
  return { ledger, values, ttls, get, set, setIfAbsent };
}

describe('RedisWaveFanoutLedger', () => {
  it('lets only the newest frame of a kind through', async () => {
    const { ledger } = memoryRedis();

    await ledger.markLatest(frame(), 'older');
    expect(await ledger.staleReason(frame(), 'older')).toBeNull();

    await ledger.markLatest(frame(), 'newer');
    expect(await ledger.staleReason(frame(), 'older')).toBe('superseded');
    expect(await ledger.staleReason(frame(), 'newer')).toBeNull();
  });

  it.each([
    ['another drop', { dropId: 'drop-2' }],
    ['another frame type', { updateType: 'DROP_REACTION_UPDATE' }],
    ['another update reason', { reason: 'POLL_RESPONSE' }]
  ])('does not let a frame of %s replace it', async (_label, other) => {
    const { ledger } = memoryRedis();
    await ledger.markLatest(frame(), 'mine');

    await ledger.markLatest(frame(other), 'theirs');

    expect(await ledger.staleReason(frame(), 'mine')).toBeNull();
    expect(await ledger.staleReason(frame(other), 'theirs')).toBeNull();
  });

  it('never records or replaces the frame of a new drop', async () => {
    const { ledger, set, get } = memoryRedis();

    await ledger.markLatest(frame({ newDrop: true }), 'created');
    expect(set).not.toHaveBeenCalled();

    // An edit right after the post does not replace the post's own frame.
    await ledger.markLatest(frame(), 'edited');
    expect(
      await ledger.staleReason(frame({ newDrop: true }), 'created')
    ).toBeNull();
    // Only the deletion record was read for it.
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('stops every frame of a deleted drop, a new drop’s included', async () => {
    const { ledger } = memoryRedis();
    await ledger.markLatest(frame(), 'edit');

    await ledger.markDeleted(['drop-1', 'drop-3']);

    expect(await ledger.staleReason(frame(), 'edit')).toBe('deleted');
    expect(await ledger.staleReason(frame({ newDrop: true }), 'post')).toBe(
      'deleted'
    );
    expect(await ledger.staleReason(frame({ dropId: 'drop-2' }), 'x')).toBe(
      null
    );
  });

  it('gives a chunk to the first claim only', async () => {
    const { ledger } = memoryRedis();

    expect(await ledger.claim('fanout-1', 0)).toBe(true);
    expect(await ledger.claim('fanout-1', 0)).toBe(false);
    expect(await ledger.claim('fanout-1', 1)).toBe(true);
    expect(await ledger.claim('fanout-2', 0)).toBe(true);
  });

  it('keeps every record a little longer than the queue keeps a message', async () => {
    const { ledger, ttls } = memoryRedis();

    await ledger.markLatest(frame(), 'a');
    await ledger.markDeleted(['drop-1']);
    await ledger.claim('a', 0);

    expect(ttls.size).toBe(3);
    for (const ttl of Array.from(ttls.values())) {
      expect(ttl.toSeconds()).toBeGreaterThan(3600);
      expect(ttl.toSeconds()).toBeLessThanOrEqual(2 * 3600);
    }
  });

  it('sends as if there were no record while Redis is disabled', async () => {
    const ledger = new RedisWaveFanoutLedger(
      (async () => null) as never,
      (async () => undefined) as never,
      (async () => null) as never
    );

    await ledger.markLatest(frame(), 'newer');
    await ledger.markDeleted(['drop-1']);

    expect(await ledger.staleReason(frame(), 'older')).toBeNull();
    expect(await ledger.claim('older', 0)).toBe(true);
    expect(await ledger.claim('older', 0)).toBe(true);
  });

  it('fails open, with a warning, when a Redis command throws', async () => {
    const failing = async () => {
      throw new Error('redis broke');
    };
    const ledger = new RedisWaveFanoutLedger(
      failing as never,
      failing as never,
      failing as never
    );
    const warn = jest.fn();
    (ledger as unknown as { logger: { warn: jest.Mock } }).logger = { warn };

    await expect(ledger.markLatest(frame(), 'a')).resolves.toBeUndefined();
    await expect(ledger.markDeleted(['drop-1'])).resolves.toBeUndefined();
    expect(await ledger.staleReason(frame(), 'a')).toBeNull();
    expect(await ledger.claim('a', 0)).toBe(true);

    expect(warn).toHaveBeenCalledWith({
      code: 'WAVE_FANOUT_LEDGER_UNAVAILABLE',
      step: 'claim',
      error: 'redis broke'
    });
    expect(warn.mock.calls.map(([entry]) => entry.step)).toEqual([
      'mark_latest',
      'mark_deleted',
      'read_deleted',
      'read_latest',
      'claim'
    ]);
  });
});
