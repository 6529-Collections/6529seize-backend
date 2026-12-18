import {
  GetQueueUrlCommand,
  SendMessageCommand,
  SQSClient
} from '@aws-sdk/client-sqs';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { Logger } from '@/logging';
import { jobByteLength, WaveFanoutJob } from './wave-fanout-job';

export const WAVE_FANOUT_QUEUE_NAME = 'wave-fanout';

/** `WS_ASYNC_FANOUT=true` turns on reply-after-commit (waves 1.1). */
export function isAsyncFanoutEnabled(): boolean {
  return process.env.WS_ASYNC_FANOUT === 'true';
}

function positiveInt(name: string, fallback: number, max: number): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0
    ? Math.min(value, max)
    : fallback;
}

/**
 * `WS_INLINE_FANOUT_MAX`: the most open-wave viewers one request sends to
 * itself; viewers beyond it go to the worker with everyone else.
 */
export function inlineFanoutLimit(): number {
  return positiveInt('WS_INLINE_FANOUT_MAX', 64, 1000);
}

/**
 * `WS_INLINE_WHOLE_AUDIENCE_MAX`: an audience of at most this many sockets
 * is sent whole inside the request, so direct messages and small groups
 * never take the queue hop. 0 splits every audience.
 */
export function wholeAudienceInlineMax(): number {
  const raw = process.env.WS_INLINE_WHOLE_AUDIENCE_MAX?.trim();
  const value = raw ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 1000) : 16;
}

/**
 * Recipients per queued job; each job is sent by one worker invocation. One
 * container sends about 300 frames a second, so the cap of 500 keeps a
 * chunk's sends far inside the worker's 15 second timeout.
 */
export function fanoutChunkSize(): number {
  return positiveInt('WS_FANOUT_CHUNK_SIZE', 150, 500);
}

const BREAKER_FAILURES_TO_OPEN = 3;
const BREAKER_OPEN_MS = 30_000;

/**
 * Per-container breaker for the hand-off. While the queue is failing, each
 * hand-off costs its request the send timeout before the fallback starts.
 * After three failed hand-offs in a row the breaker opens for 30 seconds
 * and requests send to everyone themselves, as with the flag off. The first
 * hand-off after that is a probe: one more failure opens it again at once.
 */
export class FanoutQueueBreaker {
  private failures = 0;
  private openUntil = 0;

  constructor(private readonly now: () => number = Date.now) {}

  isOpen(): boolean {
    return this.now() < this.openUntil;
  }

  /** Returns true when this hand-off opened the breaker. */
  record(failed: boolean): boolean {
    if (!failed) {
      this.failures = 0;
      return false;
    }
    this.failures = Math.min(this.failures + 1, BREAKER_FAILURES_TO_OPEN);
    if (this.failures < BREAKER_FAILURES_TO_OPEN) return false;
    this.openUntil = this.now() + BREAKER_OPEN_MS;
    return true;
  }
}

/**
 * Hands jobs to the wave fan-out worker. Every send is awaited: a job is
 * either accepted by SQS before the caller continues or returned to the
 * caller, which then does the work inline. Nothing is fired and forgotten.
 */
export interface WaveFanoutQueue {
  /**
   * Returns the jobs that were NOT accepted, so the caller does their work
   * itself. A send that timed out after SQS took the message is reported as
   * not accepted, and a standard queue may deliver a message twice: the
   * fan-out ledger is what keeps such a job from being sent twice.
   */
  enqueue<T extends WaveFanoutJob>(jobs: readonly T[]): Promise<T[]>;
  /**
   * False for a short while after repeated failed hand-offs. The caller
   * then does the work itself, without waiting on the queue. A queue
   * without a breaker leaves it out and always counts as accepting.
   */
  isAccepting?(): boolean;
}

export class SqsWaveFanoutQueue implements WaveFanoutQueue {
  private readonly logger = Logger.get(this.constructor.name);
  private client: SQSClient | null = null;
  private queueUrl: Promise<string> | null = null;

  constructor(
    private readonly breaker: FanoutQueueBreaker = new FanoutQueueBreaker()
  ) {}

  isAccepting(): boolean {
    return !this.breaker.isOpen();
  }

  private handOffDone(failed: boolean): void {
    if (this.breaker.record(failed)) {
      this.logger.error({ code: 'WAVE_FANOUT_QUEUE_BREAKER_OPEN' });
    }
  }

  private getClient(): SQSClient {
    this.client ??= new SQSClient({
      region: process.env.AWS_REGION,
      // One attempt: the caller's own fallback is the retry, and a failing
      // queue must not hold the request for a second timeout.
      maxAttempts: 1,
      requestHandler: new NodeHttpHandler({
        connectionTimeout: 1000,
        requestTimeout: 2000,
        throwOnRequestTimeout: true
      })
    });
    return this.client;
  }

  private getQueueUrl(): Promise<string> {
    if (process.env.WAVE_FANOUT_QUEUE_URL)
      return Promise.resolve(process.env.WAVE_FANOUT_QUEUE_URL);
    this.queueUrl ??= this.getClient()
      .send(new GetQueueUrlCommand({ QueueName: WAVE_FANOUT_QUEUE_NAME }))
      .then((response) => {
        if (!response.QueueUrl) throw new Error('wave-fanout queue not found');
        return response.QueueUrl;
      })
      .catch((error: unknown) => {
        this.queueUrl = null;
        throw error;
      });
    return this.queueUrl;
  }

  async enqueue<T extends WaveFanoutJob>(jobs: readonly T[]): Promise<T[]> {
    if (!jobs.length) return [];
    if (this.breaker.isOpen()) return [...jobs];
    let queueUrl: string;
    try {
      queueUrl = await this.getQueueUrl();
    } catch (error) {
      this.logger.error({ code: 'WAVE_FANOUT_QUEUE_UNAVAILABLE', error });
      this.handOffDone(true);
      return [...jobs];
    }
    const results = await Promise.allSettled(
      jobs.map((job) =>
        this.getClient().send(
          new SendMessageCommand({
            QueueUrl: queueUrl,
            MessageBody: JSON.stringify(job)
          })
        )
      )
    );
    const rejected = jobs.filter(
      (_job, index) => results[index].status === 'rejected'
    );
    this.handOffDone(rejected.length > 0);
    if (rejected.length) {
      this.logger.error({
        code: 'WAVE_FANOUT_ENQUEUE_FAILED',
        failed: rejected.length,
        total: jobs.length,
        largest_bytes: Math.max(...rejected.map(jobByteLength))
      });
    }
    return rejected;
  }
}

export const waveFanoutQueue: WaveFanoutQueue = new SqsWaveFanoutQueue();
