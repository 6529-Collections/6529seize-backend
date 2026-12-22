import type { ApiDrop } from '@/api/generated/models/ApiDrop';
import type {
  DropDeleteMessageData,
  DropUpdateRefType
} from '@/api/ws/ws-message';

/**
 * Work handed from the API to the wave fan-out worker (waves 1.1).
 *
 * Jobs carry everything the worker needs to send without re-reading the
 * drop: the audience-neutral drop (quotes already restricted to the wave
 * audience), the competition-anonymity inputs, and the recipients with the
 * JWT expiry their audience query returned. Recipient-specific payload parts
 * (viewer context, credit left) are resolved by the worker per chunk.
 */
export const WAVE_FANOUT_JOB_VERSION = 1;

export interface QueuedRecipient {
  /** Connection id. */
  readonly c: string;
  /** Profile id, or null for an anonymous socket. */
  readonly p: string | null;
  /** Stored JWT expiry (epoch seconds) for the send fence. */
  readonly e: number;
}

export interface DropFramesJob {
  readonly v: typeof WAVE_FANOUT_JOB_VERSION;
  readonly kind: 'drop_frames';
  readonly update_type: DropUpdateRefType;
  readonly reason?: string;
  /** True for the frame of a drop that was just created. */
  readonly new_drop?: boolean;
  /**
   * Identifies the request's fan-out. With `chunk` it names this job in the
   * fan-out ledger; absent on jobs queued before the ledger existed.
   */
  readonly fanout_id?: string;
  /** Gap marker of a new drop's DROP_UPDATE (waves 1.5); absent otherwise. */
  readonly prev_serial_no?: number | null;
  readonly server_received_at: number | null;
  readonly enqueued_at: number;
  /** 0-based position of this chunk, so open-wave viewers go out first. */
  readonly chunk: number;
  readonly drop: ApiDrop;
  readonly hidden_drop_ids: string[];
  readonly author_ids_by_drop_id: [string, string][];
  readonly recipients: QueuedRecipient[];
}

export interface DropCreatedEffectsJob {
  readonly v: typeof WAVE_FANOUT_JOB_VERSION;
  readonly kind: 'drop_created_effects';
  readonly enqueued_at: number;
  readonly drop_id: string;
  readonly wave_id: string;
  readonly author_id: string;
  readonly pending_push_notification_ids: number[];
  readonly dm_unread_recipient_ids: string[];
  readonly collaborator_ids: string[];
}

/**
 * The delete frame of one drop for the recipients the request did not send
 * to itself. The frame is the same for every recipient, so the worker reads
 * nothing before it sends. Nothing replaces a delete: the worker skips only
 * a second delivery of the chunk and a job older than the queue keeps one.
 */
export interface DropDeleteJob {
  readonly v: typeof WAVE_FANOUT_JOB_VERSION;
  readonly kind: 'drop_delete';
  /** With `chunk` it names this job in the fan-out ledger. */
  readonly fanout_id: string;
  readonly server_received_at: number | null;
  readonly enqueued_at: number;
  readonly chunk: number;
  readonly drop: DropDeleteMessageData;
  readonly recipients: QueuedRecipient[];
}

export type WaveFanoutJob =
  | DropFramesJob
  | DropCreatedEffectsJob
  | DropDeleteJob;

/** SQS accepts 256 KiB per message; keep headroom for attributes. */
export const WAVE_FANOUT_MAX_MESSAGE_BYTES = 240 * 1024;

/**
 * The queue keeps a message for an hour (`MessageRetentionPeriod` in the
 * worker's serverless.yaml). An older job can only come from a dead-letter
 * redrive. The fan-out record has forgotten it by then, so the worker does
 * not send it.
 */
export const WAVE_FANOUT_JOB_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Splits recipients into jobs of at most `chunkSize`. A chunk whose body is
 * still too large for SQS is halved until it fits; a body that cannot fit
 * even with one recipient is returned in `unqueueable` for inline delivery.
 */
function buildChunkedJobs<T extends WaveFanoutJob>(
  toJob: (chunk: number, recipients: QueuedRecipient[]) => T,
  recipients: readonly QueuedRecipient[],
  chunkSize: number
): { jobs: T[]; unqueueable: QueuedRecipient[] } {
  const jobs: T[] = [];
  const unqueueable: QueuedRecipient[] = [];
  if (!recipients.length) return { jobs, unqueueable };
  // The body is repeated in every job: if it does not fit with a single
  // recipient, no split can help, so skip the halving entirely.
  if (
    jobByteLength(toJob(0, [recipients[0]])) > WAVE_FANOUT_MAX_MESSAGE_BYTES
  ) {
    return { jobs, unqueueable: [...recipients] };
  }
  const pending: QueuedRecipient[][] = [];
  for (let offset = 0; offset < recipients.length; offset += chunkSize) {
    pending.push(recipients.slice(offset, offset + chunkSize));
  }
  while (pending.length) {
    const slice = pending.shift()!;
    const job = toJob(jobs.length, slice);
    if (jobByteLength(job) <= WAVE_FANOUT_MAX_MESSAGE_BYTES) {
      jobs.push(job);
    } else if (slice.length > 1) {
      const half = Math.ceil(slice.length / 2);
      pending.unshift(slice.slice(0, half), slice.slice(half));
    } else {
      unqueueable.push(...slice);
    }
  }
  return { jobs, unqueueable };
}

/** Drop, rating and reaction frames: see `buildChunkedJobs` for the split. */
export function buildDropFramesJobs(
  base: Omit<DropFramesJob, 'v' | 'kind' | 'chunk' | 'recipients'>,
  recipients: readonly QueuedRecipient[],
  chunkSize: number
): { jobs: DropFramesJob[]; unqueueable: QueuedRecipient[] } {
  return buildChunkedJobs(
    (chunk, slice) => ({
      v: WAVE_FANOUT_JOB_VERSION,
      kind: 'drop_frames',
      ...base,
      chunk,
      recipients: slice
    }),
    recipients,
    chunkSize
  );
}

/** One drop's delete frame: see `buildChunkedJobs` for the split. */
export function buildDropDeleteJobs(
  base: Omit<DropDeleteJob, 'v' | 'kind' | 'chunk' | 'recipients'>,
  recipients: readonly QueuedRecipient[],
  chunkSize: number
): { jobs: DropDeleteJob[]; unqueueable: QueuedRecipient[] } {
  return buildChunkedJobs(
    (chunk, slice) => ({
      v: WAVE_FANOUT_JOB_VERSION,
      kind: 'drop_delete',
      ...base,
      chunk,
      recipients: slice
    }),
    recipients,
    chunkSize
  );
}

export function jobByteLength(job: WaveFanoutJob): number {
  return Buffer.byteLength(JSON.stringify(job), 'utf8');
}

/** The kind of a queued body without one: today's drop fan-out chunk. */
export const DEFAULT_WAVE_JOB_KIND = 'drop_frames';

/** Reads a queued body's kind; the body itself is validated by its handler. */
export function parseWaveJobEnvelope(body: string): {
  kind: string;
  job: Record<string, unknown>;
} {
  const job: unknown = JSON.parse(body);
  if (!job || typeof job !== 'object' || Array.isArray(job))
    throw new Error('Wave job body is not an object');
  const kind = Reflect.get(job, 'kind');
  return {
    kind: typeof kind === 'string' && kind ? kind : DEFAULT_WAVE_JOB_KIND,
    job: job as Record<string, unknown>
  };
}

function requireVersion(job: Record<string, unknown>): void {
  if (job.v !== WAVE_FANOUT_JOB_VERSION)
    throw new Error('Unsupported wave fan-out job version');
}

export function asDropFramesJob(job: Record<string, unknown>): DropFramesJob {
  requireVersion(job);
  const frames = job as Partial<DropFramesJob>;
  if (
    !frames.drop ||
    typeof frames.drop.id !== 'string' ||
    !Array.isArray(frames.recipients) ||
    !Array.isArray(frames.hidden_drop_ids) ||
    !Array.isArray(frames.author_ids_by_drop_id) ||
    !(frames.new_drop === undefined || typeof frames.new_drop === 'boolean') ||
    !(frames.fanout_id === undefined || typeof frames.fanout_id === 'string') ||
    !(
      frames.prev_serial_no === undefined ||
      frames.prev_serial_no === null ||
      Number.isSafeInteger(frames.prev_serial_no)
    )
  )
    throw new Error('Malformed drop_frames job');
  return { ...frames, kind: 'drop_frames' } as DropFramesJob;
}

export function asDropCreatedEffectsJob(
  job: Record<string, unknown>
): DropCreatedEffectsJob {
  requireVersion(job);
  const effects = job as Partial<DropCreatedEffectsJob>;
  if (
    typeof effects.drop_id !== 'string' ||
    typeof effects.wave_id !== 'string' ||
    !Array.isArray(effects.pending_push_notification_ids) ||
    !Array.isArray(effects.dm_unread_recipient_ids)
  )
    throw new Error('Malformed drop_created_effects job');
  return {
    ...effects,
    collaborator_ids: Array.isArray(effects.collaborator_ids)
      ? effects.collaborator_ids
      : []
  } as DropCreatedEffectsJob;
}

function isDeletedDrop(value: unknown): value is DropDeleteMessageData {
  if (!value || typeof value !== 'object') return false;
  const { drop_id, wave_id, drop_serial } =
    value as Partial<DropDeleteMessageData>;
  return (
    typeof drop_id === 'string' &&
    !!drop_id &&
    typeof wave_id === 'string' &&
    !!wave_id &&
    typeof drop_serial === 'number'
  );
}

export function asDropDeleteJob(job: Record<string, unknown>): DropDeleteJob {
  requireVersion(job);
  const deletion = job as Partial<DropDeleteJob>;
  if (
    !isDeletedDrop(deletion.drop) ||
    typeof deletion.fanout_id !== 'string' ||
    !deletion.fanout_id ||
    !Number.isSafeInteger(deletion.chunk) ||
    typeof deletion.enqueued_at !== 'number' ||
    !(
      deletion.server_received_at === null ||
      typeof deletion.server_received_at === 'number'
    ) ||
    !Array.isArray(deletion.recipients)
  )
    throw new Error('Malformed drop_delete job');
  return { ...deletion, kind: 'drop_delete' } as DropDeleteJob;
}
