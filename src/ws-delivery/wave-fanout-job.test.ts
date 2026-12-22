import {
  asDropDeleteJob,
  buildDropDeleteJobs,
  buildDropFramesJobs,
  DropDeleteJob,
  DropFramesJob,
  jobByteLength,
  asDropCreatedEffectsJob,
  asDropFramesJob,
  DEFAULT_WAVE_JOB_KIND,
  parseWaveJobEnvelope,
  QueuedRecipient,
  WAVE_FANOUT_JOB_VERSION,
  WAVE_FANOUT_MAX_MESSAGE_BYTES
} from './wave-fanout-job';
import { WsMessageType } from '@/api/ws/ws-message';

function base(
  content = 'hello'
): Omit<DropFramesJob, 'v' | 'kind' | 'chunk' | 'recipients'> {
  return {
    update_type: WsMessageType.DROP_UPDATE,
    server_received_at: 1,
    enqueued_at: 2,
    drop: { id: 'drop-1', parts: [{ content }] } as never,
    hidden_drop_ids: [],
    author_ids_by_drop_id: []
  };
}

function deleteBase(): Omit<
  DropDeleteJob,
  'v' | 'kind' | 'chunk' | 'recipients'
> {
  return {
    fanout_id: 'fanout-1',
    server_received_at: 1,
    enqueued_at: 2,
    drop: { drop_id: 'drop-1', wave_id: 'wave-1', drop_serial: 42 }
  };
}

const recipients = (count: number): QueuedRecipient[] =>
  Array.from({ length: count }, (_, index) => ({
    c: `connection-${index}`,
    p: index % 3 === 0 ? null : `profile-${index}`,
    e: 4102444800
  }));

describe('wave fan-out jobs', () => {
  it('chunks recipients in order and numbers the chunks', () => {
    const { jobs, unqueueable } = buildDropFramesJobs(
      base(),
      recipients(10),
      4
    );
    expect(unqueueable).toEqual([]);
    expect(jobs.map((job) => job.recipients.length)).toEqual([4, 4, 2]);
    expect(jobs.map((job) => job.chunk)).toEqual([0, 1, 2]);
    expect(jobs.flatMap((job) => job.recipients)).toEqual(recipients(10));
    expect(jobs[0]).toMatchObject({
      v: WAVE_FANOUT_JOB_VERSION,
      kind: 'drop_frames',
      server_received_at: 1
    });
  });

  it('halves a chunk until it fits in one SQS message', () => {
    const big = 'x'.repeat(150 * 1024);
    const many = recipients(2000);
    const { jobs, unqueueable } = buildDropFramesJobs(base(big), many, 2000);
    expect(unqueueable).toEqual([]);
    expect(jobs.length).toBeGreaterThan(1);
    for (const job of jobs) {
      expect(jobByteLength(job)).toBeLessThanOrEqual(
        WAVE_FANOUT_MAX_MESSAGE_BYTES
      );
    }
    expect(jobs.flatMap((job) => job.recipients)).toEqual(many);
    expect(jobs.map((job) => job.chunk)).toEqual(
      jobs.map((_job, index) => index)
    );
  });

  it('returns recipients of a drop too large for any message for inline delivery', () => {
    const { jobs, unqueueable } = buildDropFramesJobs(
      base('x'.repeat(WAVE_FANOUT_MAX_MESSAGE_BYTES)),
      recipients(3),
      10
    );
    expect(jobs).toEqual([]);
    expect(unqueueable).toEqual(recipients(3));
  });

  it('does not halve a drop that cannot fit with a single recipient', () => {
    const stringify = jest.spyOn(JSON, 'stringify');
    try {
      const { jobs, unqueueable } = buildDropFramesJobs(
        base('x'.repeat(WAVE_FANOUT_MAX_MESSAGE_BYTES)),
        recipients(1000),
        10
      );
      expect(jobs).toEqual([]);
      expect(unqueueable).toHaveLength(1000);
      expect(stringify).toHaveBeenCalledTimes(1);
    } finally {
      stringify.mockRestore();
    }
    expect(buildDropFramesJobs(base(), [], 10)).toEqual({
      jobs: [],
      unqueueable: []
    });
  });

  it('accepts a boolean or absent new-drop mark and rejects anything else', () => {
    const [job] = buildDropFramesJobs(
      { ...base(), new_drop: true },
      recipients(1),
      10
    ).jobs;
    expect(asDropFramesJob({ ...job }).new_drop).toBe(true);
    expect(asDropFramesJob({ ...job, new_drop: false }).new_drop).toBe(false);
    const { new_drop, ...unmarked } = job;
    expect(asDropFramesJob(unmarked).new_drop).toBeUndefined();
    expect(() => asDropFramesJob({ ...job, new_drop: 'yes' })).toThrow(
      'Malformed'
    );
    expect(() => asDropFramesJob({ ...job, new_drop: null })).toThrow(
      'Malformed'
    );
  });

  it('accepts an integer or null gap marker on a chunk and rejects anything else', () => {
    const [job] = buildDropFramesJobs(base(), recipients(1), 10).jobs;
    expect(asDropFramesJob({ ...job, prev_serial_no: 41 }).prev_serial_no).toBe(
      41
    );
    expect(
      asDropFramesJob({ ...job, prev_serial_no: null }).prev_serial_no
    ).toBeNull();
    expect(() => asDropFramesJob({ ...job, prev_serial_no: '41' })).toThrow(
      'Malformed'
    );
    expect(() => asDropFramesJob({ ...job, prev_serial_no: 4.5 })).toThrow(
      'Malformed'
    );
  });

  it('accepts a string or absent fan-out id and rejects anything else', () => {
    const [job] = buildDropFramesJobs(
      { ...base(), fanout_id: 'fanout-1' },
      recipients(1),
      10
    ).jobs;
    expect(asDropFramesJob({ ...job }).fanout_id).toBe('fanout-1');
    const { fanout_id, ...withoutId } = job;
    expect(asDropFramesJob(withoutId).fanout_id).toBeUndefined();
    expect(() => asDropFramesJob({ ...job, fanout_id: 7 })).toThrow(
      'Malformed'
    );
    expect(() => asDropFramesJob({ ...job, fanout_id: null })).toThrow(
      'Malformed'
    );
  });

  it('reads job envelopes and validates the built-in kinds strictly', () => {
    const [job] = buildDropFramesJobs(base(), recipients(2), 10).jobs;
    const envelope = parseWaveJobEnvelope(JSON.stringify(job));
    expect(envelope.kind).toBe('drop_frames');
    expect(asDropFramesJob(envelope.job)).toEqual(job);
    const { kind, ...withoutKind } = job;
    expect(parseWaveJobEnvelope(JSON.stringify(withoutKind)).kind).toBe(
      DEFAULT_WAVE_JOB_KIND
    );
    expect(asDropFramesJob(withoutKind)).toEqual(job);
    const effects = {
      v: WAVE_FANOUT_JOB_VERSION,
      kind: 'drop_created_effects',
      enqueued_at: 1,
      drop_id: 'drop-1',
      wave_id: 'wave-1',
      author_id: 'author-1',
      pending_push_notification_ids: [1],
      dm_unread_recipient_ids: []
    };
    expect(asDropCreatedEffectsJob(effects)).toEqual({
      ...effects,
      collaborator_ids: []
    });
    expect(() => asDropFramesJob({ v: 2 })).toThrow('version');
    expect(() => asDropFramesJob({ v: 1, drop: {} })).toThrow('Malformed');
    expect(() => asDropCreatedEffectsJob({ v: 1 })).toThrow('Malformed');
    expect(() => parseWaveJobEnvelope('[1]')).toThrow('not an object');
    expect(() => parseWaveJobEnvelope('not json')).toThrow();
  });

  describe('drop delete jobs', () => {
    it('chunks recipients in order, numbers the chunks and repeats the deleted drop', () => {
      const { jobs, unqueueable } = buildDropDeleteJobs(
        deleteBase(),
        recipients(10),
        4
      );
      expect(unqueueable).toEqual([]);
      expect(jobs.map((job) => job.recipients.length)).toEqual([4, 4, 2]);
      expect(jobs.map((job) => job.chunk)).toEqual([0, 1, 2]);
      expect(jobs.flatMap((job) => job.recipients)).toEqual(recipients(10));
      for (const job of jobs) {
        expect(job).toMatchObject({
          v: WAVE_FANOUT_JOB_VERSION,
          kind: 'drop_delete',
          ...deleteBase()
        });
      }
      expect(buildDropDeleteJobs(deleteBase(), [], 4)).toEqual({
        jobs: [],
        unqueueable: []
      });
    });

    it('keeps a chunk of the largest size inside one SQS message', () => {
      const longId = 'x'.repeat(128);
      const { jobs, unqueueable } = buildDropDeleteJobs(
        deleteBase(),
        Array.from({ length: 500 }, (_, index) => ({
          c: `${longId}-${index}`,
          p: `${longId}-${index}`,
          e: 4102444800
        })),
        500
      );
      expect(unqueueable).toEqual([]);
      expect(jobs).toHaveLength(1);
      expect(jobByteLength(jobs[0])).toBeLessThanOrEqual(
        WAVE_FANOUT_MAX_MESSAGE_BYTES
      );
    });

    it('survives the queue unchanged and is read by its kind', () => {
      const [job] = buildDropDeleteJobs(deleteBase(), recipients(2), 10).jobs;
      const envelope = parseWaveJobEnvelope(JSON.stringify(job));
      expect(envelope.kind).toBe('drop_delete');
      expect(asDropDeleteJob(envelope.job)).toEqual(job);
    });

    it('accepts a job without a request time', () => {
      const [job] = buildDropDeleteJobs(
        { ...deleteBase(), server_received_at: null },
        recipients(1),
        10
      ).jobs;
      expect(asDropDeleteJob({ ...job }).server_received_at).toBeNull();
    });

    it.each([
      ['another version', { v: 2 }, 'version'],
      ['no drop', { drop: undefined }, 'Malformed'],
      [
        'a drop without an id',
        { drop: { wave_id: 'w', drop_serial: 1 } },
        'Malformed'
      ],
      [
        'a drop without a wave',
        { drop: { drop_id: 'd', drop_serial: 1 } },
        'Malformed'
      ],
      [
        'a drop without a serial number',
        { drop: { drop_id: 'd', wave_id: 'w' } },
        'Malformed'
      ],
      ['no fan-out id', { fanout_id: undefined }, 'Malformed'],
      ['an empty fan-out id', { fanout_id: '' }, 'Malformed'],
      ['no chunk number', { chunk: undefined }, 'Malformed'],
      ['no queue time', { enqueued_at: undefined }, 'Malformed'],
      [
        'a request time that is not a number',
        { server_received_at: 'now' },
        'Malformed'
      ],
      ['recipients that are not a list', { recipients: {} }, 'Malformed']
    ])('rejects a job with %s', (_label, change, message) => {
      const [job] = buildDropDeleteJobs(deleteBase(), recipients(1), 10).jobs;
      expect(() => asDropDeleteJob({ ...job, ...change })).toThrow(message);
    });

    it('is not read as a drop frames job', () => {
      const [job] = buildDropDeleteJobs(deleteBase(), recipients(1), 10).jobs;
      expect(() => asDropFramesJob({ ...job })).toThrow('Malformed');
    });
  });
});
