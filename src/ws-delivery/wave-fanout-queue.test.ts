const mockSend = jest.fn();
jest.mock('@aws-sdk/client-sqs', () => {
  const actual = jest.requireActual('@aws-sdk/client-sqs');
  return {
    ...actual,
    SQSClient: jest.fn().mockImplementation(() => ({ send: mockSend }))
  };
});
const mockLoggerError = jest.fn();
jest.mock('@/logging', () => ({
  Logger: { get: () => ({ error: mockLoggerError, info: jest.fn() }) }
}));

import { GetQueueUrlCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import {
  FanoutQueueBreaker,
  fanoutChunkSize,
  inlineFanoutLimit,
  isAsyncFanoutEnabled,
  SqsWaveFanoutQueue,
  wholeAudienceInlineMax
} from './wave-fanout-queue';
import { WaveFanoutJob } from './wave-fanout-job';

const job = (id: string): WaveFanoutJob =>
  ({
    v: 1,
    kind: 'drop_frames',
    update_type: 'DROP_UPDATE',
    server_received_at: null,
    enqueued_at: 1,
    chunk: 0,
    drop: { id },
    hidden_drop_ids: [],
    author_ids_by_drop_id: [],
    recipients: [{ c: 'connection-1', p: 'profile-1', e: 0 }]
  }) as unknown as WaveFanoutJob;

describe('wave fan-out queue', () => {
  const env = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.WAVE_FANOUT_QUEUE_URL = 'https://sqs.example/123/wave-fanout';
  });

  afterEach(() => {
    process.env = { ...env };
  });

  it('reads the flag and bounded tunables', () => {
    delete process.env.WS_ASYNC_FANOUT;
    expect(isAsyncFanoutEnabled()).toBe(false);
    process.env.WS_ASYNC_FANOUT = 'TRUE';
    expect(isAsyncFanoutEnabled()).toBe(false);
    process.env.WS_ASYNC_FANOUT = 'true';
    expect(isAsyncFanoutEnabled()).toBe(true);
    delete process.env.WS_INLINE_FANOUT_MAX;
    expect(inlineFanoutLimit()).toBe(64);
    process.env.WS_INLINE_FANOUT_MAX = '10';
    expect(inlineFanoutLimit()).toBe(10);
    process.env.WS_INLINE_FANOUT_MAX = '-5';
    expect(inlineFanoutLimit()).toBe(64);
    process.env.WS_FANOUT_CHUNK_SIZE = '99999';
    expect(fanoutChunkSize()).toBe(500);
  });

  it.each([
    [undefined, 16],
    ['', 16],
    ['0', 0],
    ['40', 40],
    ['99999', 1000],
    ['-1', 16],
    ['2.5', 16],
    ['many', 16]
  ])('reads WS_INLINE_WHOLE_AUDIENCE_MAX=%s as %s', (raw, expected) => {
    if (raw === undefined) delete process.env.WS_INLINE_WHOLE_AUDIENCE_MAX;
    else process.env.WS_INLINE_WHOLE_AUDIENCE_MAX = raw;
    expect(wholeAudienceInlineMax()).toBe(expected);
  });

  it('awaits every send and returns only the jobs SQS did not accept', async () => {
    mockSend
      .mockResolvedValueOnce({ MessageId: 'a' })
      .mockRejectedValueOnce(new Error('throttled'))
      .mockResolvedValueOnce({ MessageId: 'c' });
    const queue = new SqsWaveFanoutQueue();

    const rejected = await queue.enqueue([job('a'), job('b'), job('c')]);

    expect(rejected).toEqual([job('b')]);
    expect(mockSend).toHaveBeenCalledTimes(3);
    const command = mockSend.mock.calls[0][0] as SendMessageCommand;
    expect(command).toBeInstanceOf(SendMessageCommand);
    expect(command.input.QueueUrl).toBe('https://sqs.example/123/wave-fanout');
    expect(JSON.parse(command.input.MessageBody!)).toEqual(job('a'));
    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'WAVE_FANOUT_ENQUEUE_FAILED', failed: 1 })
    );
  });

  it('returns every job when the queue cannot be resolved, and retries resolution later', async () => {
    delete process.env.WAVE_FANOUT_QUEUE_URL;
    mockSend.mockRejectedValueOnce(new Error('no queue'));
    const queue = new SqsWaveFanoutQueue();

    expect(await queue.enqueue([job('a')])).toEqual([job('a')]);

    mockSend
      .mockResolvedValueOnce({ QueueUrl: 'https://sqs.example/q' })
      .mockResolvedValueOnce({ MessageId: 'a' });
    expect(await queue.enqueue([job('a')])).toEqual([]);
    expect(mockSend.mock.calls[1][0]).toBeInstanceOf(GetQueueUrlCommand);
  });

  it('sends nothing for an empty hand-off', async () => {
    expect(await new SqsWaveFanoutQueue().enqueue([])).toEqual([]);
    expect(mockSend).not.toHaveBeenCalled();
  });

  describe('breaker', () => {
    const failingQueue = () => {
      let now = 1_000_000;
      const queue = new SqsWaveFanoutQueue(new FanoutQueueBreaker(() => now));
      return {
        queue,
        advance: (milliseconds: number) => {
          now += milliseconds;
        }
      };
    };

    it('stops accepting after three failed hand-offs in a row, without calling SQS', async () => {
      mockSend.mockRejectedValue(new Error('timeout'));
      const { queue } = failingQueue();

      for (let handOff = 0; handOff < 3; handOff++) {
        expect(queue.isAccepting()).toBe(true);
        expect(await queue.enqueue([job('a')])).toEqual([job('a')]);
      }

      expect(queue.isAccepting()).toBe(false);
      expect(mockSend).toHaveBeenCalledTimes(3);
      expect(await queue.enqueue([job('a'), job('b')])).toEqual([
        job('a'),
        job('b')
      ]);
      expect(mockSend).toHaveBeenCalledTimes(3);
      expect(mockLoggerError).toHaveBeenCalledWith({
        code: 'WAVE_FANOUT_QUEUE_BREAKER_OPEN'
      });
    });

    it('counts a hand-off with any rejected job, and an unresolved queue, as failed', async () => {
      delete process.env.WAVE_FANOUT_QUEUE_URL;
      const { queue } = failingQueue();
      // The queue cannot be resolved.
      mockSend.mockRejectedValueOnce(new Error('no queue'));
      await queue.enqueue([job('a')]);
      // Resolved, then one of two sends is rejected, twice.
      mockSend
        .mockResolvedValueOnce({ QueueUrl: 'https://sqs.example/q' })
        .mockResolvedValueOnce({ MessageId: 'a' })
        .mockRejectedValueOnce(new Error('throttled'))
        .mockResolvedValueOnce({ MessageId: 'a' })
        .mockRejectedValueOnce(new Error('throttled'));
      await queue.enqueue([job('a'), job('b')]);
      expect(queue.isAccepting()).toBe(true);
      await queue.enqueue([job('a'), job('b')]);

      expect(queue.isAccepting()).toBe(false);
    });

    it('starts over after a hand-off that is fully accepted', async () => {
      const { queue } = failingQueue();
      mockSend
        .mockRejectedValueOnce(new Error('timeout'))
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce({ MessageId: 'a' })
        .mockRejectedValueOnce(new Error('timeout'))
        .mockRejectedValueOnce(new Error('timeout'));

      for (let handOff = 0; handOff < 5; handOff++) {
        await queue.enqueue([job('a')]);
      }

      expect(queue.isAccepting()).toBe(true);
    });

    it('probes after thirty seconds and opens again on the first failure', async () => {
      mockSend.mockRejectedValue(new Error('timeout'));
      const { queue, advance } = failingQueue();
      for (let handOff = 0; handOff < 3; handOff++) {
        await queue.enqueue([job('a')]);
      }

      advance(29_999);
      expect(queue.isAccepting()).toBe(false);
      advance(1);
      expect(queue.isAccepting()).toBe(true);

      await queue.enqueue([job('a')]);
      expect(mockSend).toHaveBeenCalledTimes(4);
      expect(queue.isAccepting()).toBe(false);
    });

    it('closes when the probe is accepted', async () => {
      mockSend.mockRejectedValue(new Error('timeout'));
      const { queue, advance } = failingQueue();
      for (let handOff = 0; handOff < 3; handOff++) {
        await queue.enqueue([job('a')]);
      }
      advance(30_000);
      mockSend.mockReset();
      mockSend
        .mockResolvedValueOnce({ MessageId: 'a' })
        .mockRejectedValueOnce(new Error('timeout'));

      expect(await queue.enqueue([job('a')])).toEqual([]);
      await queue.enqueue([job('a')]);

      expect(queue.isAccepting()).toBe(true);
    });
  });
});
