import fc from 'fast-check';
import {
  ClientClosedError,
  ClientOfflineError,
  ConnectionTimeoutError,
  ErrorReply,
  SocketClosedUnexpectedlyError
} from 'redis';
import { Logger } from '@/logging';
import { waitForRedisReady } from '@/redis';
import {
  droppedConnection,
  ELIGIBILITY_REDIS_RECONNECT_WAIT_MS,
  readEligibilityRedis
} from './eligibility-redis-retry';

jest.mock('@/redis', () => ({
  waitForRedisReady: jest.fn()
}));

function resetError(code: string): Error {
  return Object.assign(new Error(`read ${code}`), { code });
}

function retryLines(warn: jest.SpyInstance): unknown[] {
  return warn.mock.calls
    .map(([message]) => String(message))
    .filter((message) => message.startsWith('[ELIGIBILITY_REDIS_RETRY] '))
    .map((message) =>
      JSON.parse(message.slice('[ELIGIBILITY_REDIS_RETRY] '.length))
    );
}

describe('droppedConnection', () => {
  it.each([
    [new SocketClosedUnexpectedlyError(), 'socket_closed'],
    [new ClientOfflineError(), 'offline'],
    [resetError('ECONNRESET'), 'connection_reset'],
    [resetError('EPIPE'), 'connection_reset']
  ])('treats %p as a dropped connection', (error, kind) => {
    expect(droppedConnection(error)).toBe(kind);
  });

  it.each([
    new ErrorReply('WRONGTYPE Operation against a key'),
    new ClientClosedError(),
    new ConnectionTimeoutError(),
    resetError('ETIMEDOUT'),
    resetError('ENOTFOUND'),
    resetError('EAI_AGAIN'),
    new Error('Socket closed unexpectedly'),
    'Socket closed unexpectedly',
    null
  ])('does not treat %p as a dropped connection', (error) => {
    expect(droppedConnection(error)).toBeNull();
  });
});

describe('readEligibilityRedis', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    (waitForRedisReady as jest.Mock).mockResolvedValue(true);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it('answers without waiting when the first read succeeds', async () => {
    const command = jest.fn().mockResolvedValue('7');

    await expect(readEligibilityRedis('version', command)).resolves.toBe('7');

    expect(command).toHaveBeenCalledTimes(1);
    expect(waitForRedisReady).not.toHaveBeenCalled();
    expect(retryLines(warn)).toEqual([]);
  });

  it('waits for the reconnect and answers from the retry after a dropped socket', async () => {
    const command = jest
      .fn()
      .mockRejectedValueOnce(new SocketClosedUnexpectedlyError())
      .mockResolvedValueOnce('marker');

    await expect(readEligibilityRedis('invalidation', command)).resolves.toBe(
      'marker'
    );

    expect(command).toHaveBeenCalledTimes(2);
    expect(waitForRedisReady).toHaveBeenCalledWith(
      ELIGIBILITY_REDIS_RECONNECT_WAIT_MS
    );
    expect(
      (waitForRedisReady as jest.Mock).mock.invocationCallOrder[0]
    ).toBeLessThan(command.mock.invocationCallOrder[1]);
    expect(retryLines(warn)).toEqual([
      {
        outcome: 'recovered',
        read: 'invalidation',
        dropped: 'socket_closed',
        reconnected: true
      }
    ]);
  });

  it('retries a read the offline client rejected while reconnecting', async () => {
    const command = jest
      .fn()
      .mockRejectedValueOnce(new ClientOfflineError())
      .mockResolvedValueOnce(null);

    await expect(readEligibilityRedis('result', command)).resolves.toBeNull();
    expect(command).toHaveBeenCalledTimes(2);
  });

  it('fails with the retry error when the retry fails too', async () => {
    const second = new ClientOfflineError();
    const command = jest
      .fn()
      .mockRejectedValueOnce(new SocketClosedUnexpectedlyError())
      .mockRejectedValueOnce(second);

    await expect(readEligibilityRedis('invalidation', command)).rejects.toBe(
      second
    );

    expect(command).toHaveBeenCalledTimes(2);
    expect(retryLines(warn)).toEqual([
      {
        outcome: 'failed',
        read: 'invalidation',
        dropped: 'socket_closed',
        reconnected: true
      }
    ]);
  });

  it('does not retry when the client has not reconnected within the wait', async () => {
    (waitForRedisReady as jest.Mock).mockResolvedValue(false);
    const first = new SocketClosedUnexpectedlyError();
    const command = jest.fn().mockRejectedValueOnce(first);

    await expect(readEligibilityRedis('invalidation', command)).rejects.toBe(
      first
    );

    expect(command).toHaveBeenCalledTimes(1);
    expect(retryLines(warn)).toEqual([
      {
        outcome: 'failed',
        read: 'invalidation',
        dropped: 'socket_closed',
        reconnected: false
      }
    ]);
  });

  it('never repeats a read that failed for another reason', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constant(new ErrorReply('WRONGTYPE Operation against a key')),
          fc.constant(new ClientClosedError()),
          fc.constant(new ConnectionTimeoutError()),
          fc.string().map((message) => new Error(message))
        ),
        async (error) => {
          const command = jest.fn().mockRejectedValue(error);

          await expect(readEligibilityRedis('result', command)).rejects.toBe(
            error
          );
          expect(command).toHaveBeenCalledTimes(1);
          expect(waitForRedisReady).not.toHaveBeenCalled();
        }
      )
    );
  });
});
