import { Logger } from '@/logging';
import { redisGet, redisSetIfAbsent, redisSetJson } from '@/redis';
import { Time } from '@/time';
import { WAVE_FANOUT_JOB_MAX_AGE_MS } from './wave-fanout-job';

/**
 * A short Redis record of queued fan-outs. With it a queued chunk is not
 * sent twice (an SQS redelivery, or a hand-off the request also sent
 * itself), not sent after a newer frame of the same kind for the same drop,
 * and not sent after the drop was deleted.
 *
 * Every call fails open: while Redis is unavailable chunks are sent as if
 * there were no record, so a frame can then repeat or arrive late, but the
 * record never causes one to go missing.
 */
export interface WaveFanoutLedger {
  /**
   * Records `fanoutId` as the newest frame of its kind for the drop. Frames
   * of a newly created drop are not recorded: nothing replaces them.
   */
  markLatest(frame: FanoutFrameKey, fanoutId: string): Promise<void>;
  /** Records that the drops were deleted. */
  markDeleted(dropIds: readonly string[]): Promise<void>;
  /** Why a queued chunk must not be sent any more, or null when it must. */
  staleReason(
    frame: FanoutFrameKey,
    fanoutId: string
  ): Promise<StaleFanoutReason | null>;
  /** False only when this chunk was already claimed by another delivery. */
  claim(fanoutId: string, chunk: number): Promise<boolean>;
}

/**
 * Frames replace each other only within one kind: the same drop, frame type
 * and update reason. Clients treat the kinds differently, so a poll-response
 * update must not replace an edit, and nothing replaces a new drop's frame.
 */
export interface FanoutFrameKey {
  readonly dropId: string;
  readonly updateType: string;
  readonly reason?: string;
  readonly newDrop: boolean;
}

export type StaleFanoutReason = 'superseded' | 'deleted';

/**
 * A little longer than the queue keeps a message. The worker does not send
 * an older job, so no job outlives its record.
 */
const RECORD_TTL = Time.millis(WAVE_FANOUT_JOB_MAX_AGE_MS + 5 * 60 * 1000);

const latestKey = ({ dropId, updateType, reason }: FanoutFrameKey) =>
  `wave_fanout:latest:${updateType}:${reason ?? ''}:${dropId}`;

const deletedKey = (dropId: string) => `wave_fanout:deleted:${dropId}`;

const claimKey = (fanoutId: string, chunk: number) =>
  `wave_fanout:claim:${fanoutId}:${chunk}`;

export class RedisWaveFanoutLedger implements WaveFanoutLedger {
  private readonly logger = Logger.get(this.constructor.name);

  constructor(
    private readonly get: typeof redisGet = redisGet,
    private readonly set: typeof redisSetJson = redisSetJson,
    private readonly setIfAbsent: typeof redisSetIfAbsent = redisSetIfAbsent
  ) {}

  async markLatest(frame: FanoutFrameKey, fanoutId: string): Promise<void> {
    if (frame.newDrop) return;
    await this.failOpen('mark_latest', undefined, () =>
      this.set(latestKey(frame), fanoutId, RECORD_TTL)
    );
  }

  async markDeleted(dropIds: readonly string[]): Promise<void> {
    await Promise.all(
      dropIds.map((dropId) =>
        this.failOpen('mark_deleted', undefined, () =>
          this.set(deletedKey(dropId), true, RECORD_TTL)
        )
      )
    );
  }

  async staleReason(
    frame: FanoutFrameKey,
    fanoutId: string
  ): Promise<StaleFanoutReason | null> {
    const [deleted, latest] = await Promise.all([
      this.failOpen('read_deleted', null, () =>
        this.get<boolean>(deletedKey(frame.dropId))
      ),
      frame.newDrop
        ? null
        : this.failOpen('read_latest', null, () =>
            this.get<string>(latestKey(frame))
          )
    ]);
    if (deleted === true) return 'deleted';
    return latest === null || latest === fanoutId ? null : 'superseded';
  }

  async claim(fanoutId: string, chunk: number): Promise<boolean> {
    const created = await this.failOpen('claim', null, () =>
      this.setIfAbsent(claimKey(fanoutId, chunk), RECORD_TTL)
    );
    return created !== false;
  }

  private async failOpen<T>(
    step: string,
    fallback: T,
    command: () => Promise<T>
  ): Promise<T> {
    try {
      return await command();
    } catch (error) {
      this.logger.warn({
        code: 'WAVE_FANOUT_LEDGER_UNAVAILABLE',
        step,
        error: error instanceof Error ? error.message : String(error)
      });
      return fallback;
    }
  }
}

export const waveFanoutLedger: WaveFanoutLedger = new RedisWaveFanoutLedger();
