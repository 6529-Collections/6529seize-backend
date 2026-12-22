import { reactionsDb } from '@/api/drops/reactions.db';
import { WsListenersNotifier } from '@/api/ws/ws-listeners-notifier';
import { WsMessageType } from '@/api/ws/ws-message';
import { ApiProfileMin } from '@/api/generated/models/ApiProfileMin';
import { ApiWaveCreditType } from '@/api/generated/models/ApiWaveCreditType';
import { ApiWaveCreditScope } from '@/api/generated/models/ApiWaveCreditScope';
import { competitionAnonymityService } from '@/competitions/competition-anonymity';
import { DropDeleteJob, DropFramesJob } from '@/ws-delivery/wave-fanout-job';
import {
  FanoutFrameKey,
  WaveFanoutLedger
} from '@/ws-delivery/wave-fanout-ledger';

/** The jobs the notifier hands to the queue: chunks of recipients. */
type WaveFanoutJob = DropFramesJob | DropDeleteJob;
import fc from 'fast-check';

const JWT_EXPIRY = 4102444800;

function createDrop() {
  return {
    id: 'drop-1',
    serial_no: 42,
    drop_type: 'CHAT',
    author: { id: 'author-1', subscribed_actions: [] },
    wave: {
      id: 'wave-1',
      visibility_group_id: null,
      voting_credit_type: ApiWaveCreditType.Tdh,
      voting_credit_scope: ApiWaveCreditScope.Wave
    },
    viewer_context: { author_blocked: false, drop_hidden: false },
    moderation: { status: 'VISIBLE', can_view: true },
    parts: [{ content: 'hello' }]
  } as any;
}

const recipient = (index: number, waveId: string | null = null) => ({
  connectionId: `c-${index}`,
  profileId: `p-${index}`,
  wave_id: waveId,
  jwtExpiry: JWT_EXPIRY
});

const recipients = (count: number, viewerIndexes: number[] = []) =>
  Array.from({ length: count }, (_, index) =>
    recipient(index, viewerIndexes.includes(index) ? 'wave-1' : null)
  );

function queuedJob(overrides: Partial<DropFramesJob> = {}): DropFramesJob {
  return {
    v: 1,
    kind: 'drop_frames',
    update_type: WsMessageType.DROP_UPDATE,
    server_received_at: null,
    enqueued_at: Date.now(),
    fanout_id: 'fanout-1',
    chunk: 0,
    drop: createDrop(),
    hidden_drop_ids: [],
    author_ids_by_drop_id: [],
    recipients: [{ c: 'c-1', p: 'p-1', e: JWT_EXPIRY }],
    ...overrides
  };
}

function queuedDeleteJob(
  overrides: Partial<DropDeleteJob> = {}
): DropDeleteJob {
  return {
    v: 1,
    kind: 'drop_delete',
    fanout_id: 'delete-fanout-1',
    server_received_at: null,
    enqueued_at: Date.now(),
    chunk: 0,
    drop: { drop_id: 'drop-1', wave_id: 'wave-1', drop_serial: 42 },
    recipients: [{ c: 'c-1', p: 'p-1', e: JWT_EXPIRY }],
    ...overrides
  };
}

function frameBody(message: string) {
  const { sent_at, server_received_at, ...frame } = JSON.parse(message);
  return frame;
}

/** The fan-out record with the Redis record's rules, kept in memory. */
function memoryLedger(): WaveFanoutLedger {
  const latest = new Map<string, string>();
  const deleted = new Set<string>();
  const claimed = new Set<string>();
  const kindOf = ({ dropId, updateType, reason }: FanoutFrameKey) =>
    `${updateType}:${reason ?? ''}:${dropId}`;
  return {
    markLatest: async (frame, fanoutId) => {
      if (!frame.newDrop) latest.set(kindOf(frame), fanoutId);
    },
    markDeleted: async (dropIds) => {
      dropIds.forEach((dropId) => deleted.add(dropId));
    },
    staleReason: async (frame, fanoutId) => {
      if (deleted.has(frame.dropId)) return 'deleted';
      const newest = frame.newDrop ? undefined : latest.get(kindOf(frame));
      return newest === undefined || newest === fanoutId ? null : 'superseded';
    },
    claim: async (fanoutId, chunk) => {
      const key = `${fanoutId}:${chunk}`;
      if (claimed.has(key)) return false;
      claimed.add(key);
      return true;
    }
  };
}

function fanoutRecords(stdout: jest.SpyInstance) {
  return stdout.mock.calls
    .map(([line]) => JSON.parse(String(line)))
    .filter((line) => line.event === 'WAVE_FANOUT');
}

function harness({
  online,
  viewing = [],
  enqueue = async () => [] as WaveFanoutJob[],
  getByDropIds,
  twoPhase = true,
  send,
  sharedLedger
}: {
  online: ReturnType<typeof recipient>[];
  viewing?: string[];
  enqueue?: (jobs: readonly WaveFanoutJob[]) => Promise<WaveFanoutJob[]>;
  getByDropIds?: jest.Mock;
  /** False builds the notifier of a process that never turned it on. */
  twoPhase?: boolean;
  /** Replaces the socket send, to order or record arrivals. */
  send?: (call: { connectionId: string; message: string }) => Promise<unknown>;
  /** One record for the API and the worker, with the real rules. */
  sharedLedger?: WaveFanoutLedger;
}) {
  const appWebSockets = {
    send: send ? jest.fn(send) : jest.fn().mockResolvedValue({ status: 'sent' })
  };
  const connections = {
    getCurrentlyOnlineCommunityMemberConnectionIds: jest
      .fn()
      .mockResolvedValue(online),
    findProfileIdsViewingWave: jest.fn().mockResolvedValue(new Set(viewing))
  };
  const viewerContexts = jest.fn().mockResolvedValue({});
  const findBlockedProfilePairs = jest.fn().mockResolvedValue([]);
  const queue = {
    enqueue: jest.fn(enqueue),
    isAccepting: jest.fn().mockReturnValue(true)
  };
  const ledger = {
    markLatest: jest.fn(
      sharedLedger ? sharedLedger.markLatest : async () => undefined
    ),
    markDeleted: jest.fn(
      sharedLedger ? sharedLedger.markDeleted : async () => undefined
    ),
    staleReason: jest.fn(
      sharedLedger ? sharedLedger.staleReason : async () => null
    ),
    claim: jest.fn(sharedLedger ? sharedLedger.claim : async () => true)
  };
  const notifier = new WsListenersNotifier(
    appWebSockets as never,
    connections as never,
    { getViewerContextsForDrop: viewerContexts, findBlockedProfilePairs },
    // Staging (#2111): no outbox wakeup in these unit tests.
    undefined,
    queue as never,
    getByDropIds ? { getByDropIds } : undefined,
    undefined,
    ledger
  );
  if (twoPhase) notifier.enableTwoPhaseFanout();
  const sentTo = () =>
    appWebSockets.send.mock.calls.map(([call]) => call.connectionId as string);
  const queuedJobs = () =>
    (queue.enqueue.mock.calls[0]?.[0] ?? []) as DropFramesJob[];
  const queuedTo = () =>
    queuedJobs().map((job) => job.recipients.map((r) => r.c));
  const queuedDeleteJobs = () =>
    queue.enqueue.mock.calls
      .flatMap(([jobs]) => jobs)
      .filter((job): job is DropDeleteJob => job.kind === 'drop_delete');
  return {
    notifier,
    appWebSockets,
    connections,
    queue,
    ledger,
    viewerContexts,
    findBlockedProfilePairs,
    sentTo,
    queuedJobs,
    queuedTo,
    queuedDeleteJobs
  };
}

describe('two-phase websocket fan-out', () => {
  const env = { ...process.env };

  beforeEach(() => {
    jest.spyOn(reactionsDb, 'getByDropIds').mockResolvedValue(new Map());
    jest
      .spyOn(competitionAnonymityService, 'hiddenDropIds')
      .mockResolvedValue(new Set());
    process.env.WS_INLINE_WHOLE_AUDIENCE_MAX = '2';
    process.env.WS_INLINE_FANOUT_MAX = '3';
    process.env.WS_FANOUT_CHUNK_SIZE = '3';
  });

  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  describe('in the request', () => {
    it('sends to everyone itself in a process that did not turn it on', async () => {
      const h = harness({ online: recipients(10, [2]), twoPhase: false });

      await h.notifier.notifyAboutDropUpdate(createDrop(), {});

      expect(h.appWebSockets.send).toHaveBeenCalledTimes(10);
      expect(h.queue.enqueue).not.toHaveBeenCalled();
      expect(h.connections.findProfileIdsViewingWave).not.toHaveBeenCalled();
    });

    it('sends a small audience whole, without reading viewers', async () => {
      const h = harness({ online: recipients(2) });

      await h.notifier.notifyAboutDropUpdate(createDrop(), {});

      expect(h.sentTo()).toEqual(['c-0', 'c-1']);
      expect(h.queue.enqueue).not.toHaveBeenCalled();
      expect(h.connections.findProfileIdsViewingWave).not.toHaveBeenCalled();
    });

    it('sends only to open-wave viewers and queues everyone else in order', async () => {
      const h = harness({ online: recipients(10, [2]), viewing: ['p-7'] });

      await h.notifier.notifyAboutDropUpdate(createDrop(), {});

      // A socket subscribed to the wave, and the app socket of a profile
      // that has the wave open on another socket. Nobody else.
      expect(h.sentTo()).toEqual(['c-2', 'c-7']);
      expect(h.connections.findProfileIdsViewingWave).toHaveBeenCalledWith(
        'wave-1',
        {}
      );
      expect(h.queuedTo()).toEqual([
        ['c-0', 'c-1', 'c-3'],
        ['c-4', 'c-5', 'c-6'],
        ['c-8', 'c-9']
      ]);
      expect(h.queuedJobs()[0]).toMatchObject({
        kind: 'drop_frames',
        chunk: 0,
        update_type: WsMessageType.DROP_UPDATE,
        new_drop: false,
        drop: { id: 'drop-1' }
      });
      expect(h.queuedJobs()[0].recipients[0]).toEqual({
        c: 'c-0',
        p: 'p-0',
        e: JWT_EXPIRY
      });
      // Payload inputs were read for the viewers only.
      expect(h.viewerContexts).toHaveBeenCalledTimes(1);
      expect(h.viewerContexts.mock.calls[0][0].viewerProfileIds).toEqual([
        'p-2',
        'p-7'
      ]);
    });

    it.each(['rating', 'reaction'] as const)(
      'splits a %s update the same way',
      async (kind) => {
        const h = harness({ online: recipients(5, [1]) });

        if (kind === 'rating')
          await h.notifier.notifyAboutDropRatingUpdate(createDrop(), {});
        else await h.notifier.notifyAboutDropReactionUpdate(createDrop(), {});

        expect(h.sentTo()).toEqual(['c-1']);
        expect(h.queuedTo()).toEqual([['c-0', 'c-2', 'c-3'], ['c-4']]);
        expect(h.queuedJobs()[0].update_type).toBe(
          kind === 'rating'
            ? WsMessageType.DROP_RATING_UPDATE
            : WsMessageType.DROP_REACTION_UPDATE
        );
      }
    );

    it('queues viewers beyond the inline limit ahead of everyone else', async () => {
      const h = harness({ online: recipients(7, [0, 1, 2, 3, 4]) });

      await h.notifier.notifyAboutDropUpdate(createDrop(), {});

      expect(h.sentTo()).toEqual(['c-0', 'c-1', 'c-2']);
      expect(h.queuedTo()).toEqual([['c-3', 'c-4', 'c-5'], ['c-6']]);
    });

    it('sends nothing itself when nobody has the wave open', async () => {
      const h = harness({ online: recipients(5) });

      await h.notifier.notifyAboutDropUpdate(createDrop(), {});

      expect(h.appWebSockets.send).not.toHaveBeenCalled();
      expect(h.viewerContexts).not.toHaveBeenCalled();
      expect(h.queuedTo()).toEqual([
        ['c-0', 'c-1', 'c-2'],
        ['c-3', 'c-4']
      ]);
    });

    it('skips the queue when every recipient is a viewer within the limit', async () => {
      const h = harness({ online: recipients(3, [0, 1, 2]) });

      await h.notifier.notifyAboutDropUpdate(createDrop(), {});

      expect(h.sentTo()).toEqual(['c-0', 'c-1', 'c-2']);
      expect(h.queue.enqueue).not.toHaveBeenCalled();
      // Still recorded as the newest frame: an older one may be queued.
      expect(h.ledger.markLatest).toHaveBeenCalledTimes(1);
    });

    it('sends to everyone itself when the caller is inside a transaction', async () => {
      const h = harness({ online: recipients(6, [0]) });

      await h.notifier.notifyAboutDropUpdate(createDrop(), {
        connection: {} as never
      });

      expect(h.appWebSockets.send).toHaveBeenCalledTimes(6);
      expect(h.connections.findProfileIdsViewingWave).not.toHaveBeenCalled();
      expect(h.queue.enqueue).not.toHaveBeenCalled();
    });

    it.each([
      ['a small audience', 2, {}],
      ['a caller inside a transaction', 6, { connection: {} as never }]
    ])(
      'records the frame as the newest of its kind when %s is sent whole',
      async (_label, online, ctx) => {
        const h = harness({ online: recipients(online, [0]) });

        await h.notifier.notifyAboutDropReactionUpdate(createDrop(), ctx);

        expect(h.queue.enqueue).not.toHaveBeenCalled();
        expect(h.ledger.markLatest).toHaveBeenCalledTimes(1);
        expect(h.ledger.markLatest).toHaveBeenCalledWith(
          {
            dropId: 'drop-1',
            updateType: WsMessageType.DROP_REACTION_UPDATE,
            reason: undefined,
            newDrop: false
          },
          expect.any(String)
        );
        expect(h.ledger.markLatest.mock.invocationCallOrder[0]).toBeLessThan(
          h.appWebSockets.send.mock.invocationCallOrder[0]
        );
      }
    );

    it('sends to everyone itself while the queue is not accepting', async () => {
      const h = harness({ online: recipients(6, [0]) });
      h.queue.isAccepting.mockReturnValue(false);

      await h.notifier.notifyAboutDropUpdate(createDrop(), {});

      expect(h.appWebSockets.send).toHaveBeenCalledTimes(6);
      expect(h.connections.findProfileIdsViewingWave).not.toHaveBeenCalled();
      expect(h.queue.enqueue).not.toHaveBeenCalled();
      // Still recorded: an older frame may be queued from before.
      expect(h.ledger.markLatest).toHaveBeenCalledTimes(1);
    });

    it('records nothing in a process that did not turn it on', async () => {
      const h = harness({ online: recipients(6, [0]), twoPhase: false });

      await h.notifier.notifyAboutDropReactionUpdate(createDrop(), {});

      expect(h.appWebSockets.send).toHaveBeenCalledTimes(6);
      expect(h.ledger.markLatest).not.toHaveBeenCalled();
    });

    it('records the frame as the newest of its kind before queueing it', async () => {
      const h = harness({ online: recipients(8, [0]) });

      await h.notifier.notifyAboutDropUpdate(
        createDrop(),
        {},
        { reason: 'POLL_RESPONSE' }
      );

      const [[frame, fanoutId]] = h.ledger.markLatest.mock.calls;
      expect(frame).toEqual({
        dropId: 'drop-1',
        updateType: WsMessageType.DROP_UPDATE,
        reason: 'POLL_RESPONSE',
        newDrop: false
      });
      expect(fanoutId).toEqual(expect.any(String));
      expect(h.queuedJobs().map((job) => job.fanout_id)).toEqual([
        fanoutId,
        fanoutId,
        fanoutId
      ]);
      expect(h.ledger.markLatest.mock.invocationCallOrder[0]).toBeLessThan(
        h.queue.enqueue.mock.invocationCallOrder[0]
      );
    });

    it('gives each fan-out its own id', async () => {
      const h = harness({ online: recipients(5, [0]) });

      await h.notifier.notifyAboutDropUpdate(createDrop(), {});
      await h.notifier.notifyAboutDropUpdate(createDrop(), {});

      const [[first], [second]] = h.queue.enqueue.mock.calls as unknown as [
        [DropFramesJob[]],
        [DropFramesJob[]]
      ];
      expect(first[0].fanout_id).not.toBe(second[0].fanout_id);
    });

    it('sends to everyone itself when the viewers cannot be read', async () => {
      const h = harness({ online: recipients(6, [0]) });
      h.connections.findProfileIdsViewingWave.mockRejectedValue(
        new Error('read failed')
      );
      const warn = jest.fn();
      (h.notifier as any).logger = { warn, error: jest.fn() };

      await h.notifier.notifyAboutDropUpdate(createDrop(), {});

      expect(h.appWebSockets.send).toHaveBeenCalledTimes(6);
      expect(h.queue.enqueue).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'WS_ASYNC_FANOUT_VIEWERS_UNAVAILABLE' })
      );
    });

    it('marks the queued frame of a newly created drop', async () => {
      const h = harness({ online: recipients(5, [0]) });

      await h.notifier.notifyAboutDropUpdate(
        createDrop(),
        {},
        { newDrop: true }
      );

      expect(h.queuedJobs().every((job) => job.new_drop === true)).toBe(true);
    });

    it('sends to the recipients the queue did not accept', async () => {
      const h = harness({
        online: recipients(8, [0]),
        enqueue: async (jobs) => [jobs[1]]
      });

      await h.notifier.notifyAboutDropUpdate(createDrop(), {});

      // The viewer, then the rejected second chunk.
      expect(h.sentTo()).toEqual(['c-0', 'c-4', 'c-5', 'c-6']);
      expect(h.ledger.claim).toHaveBeenCalledTimes(1);
      expect(h.ledger.claim).toHaveBeenCalledWith(
        h.queuedJobs()[1].fanout_id,
        1
      );
    });

    it('leaves a rejected chunk to the worker when the worker claimed it first', async () => {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'api';
      const stdout = jest
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);
      const h = harness({
        online: recipients(8, [0]),
        // The send timed out, but the queue had taken the message.
        enqueue: async (jobs) => [jobs[1]]
      });
      h.ledger.claim.mockResolvedValue(false);

      await h.notifier.notifyAboutDropUpdate(createDrop(), {});

      expect(h.sentTo()).toEqual(['c-0']);
      const record = stdout.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .find((line) => line.event === 'WAVE_FANOUT');
      expect(record.fanout_handed_off).toBe(7);
      expect(record.fanout_fell_back).toBe(0);
    });

    it('does not finish until the queue has answered', async () => {
      let accept!: () => void;
      const accepted = new Promise<WaveFanoutJob[]>((resolve) => {
        accept = () => resolve([]);
      });
      const h = harness({
        online: recipients(5, [0]),
        enqueue: () => accepted
      });
      let done = false;
      const fanout = h.notifier
        .notifyAboutDropUpdate(createDrop(), {})
        .then(() => {
          done = true;
        });

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(h.sentTo()).toEqual(['c-0']);
      expect(done).toBe(false);

      accept();
      await fanout;
      expect(done).toBe(true);
    });

    it.each([
      ['none', [] as number[]],
      ['the first', [0]],
      ['the last', [2]],
      ['every', [0, 1, 2]]
    ])(
      'reaches each recipient exactly once when %s chunk is rejected',
      async (_label, rejectedChunks) => {
        process.env.AWS_LAMBDA_FUNCTION_NAME = 'api';
        const stdout = jest
          .spyOn(process.stdout, 'write')
          .mockImplementation(() => true);
        const all = recipients(10, [0]);
        const h = harness({
          online: all,
          viewing: ['p-5'],
          enqueue: async (jobs) =>
            jobs.filter((job) =>
              rejectedChunks.includes((job as DropFramesJob).chunk)
            )
        });

        await h.notifier.notifyAboutDropUpdate(createDrop(), {});

        const queued = h
          .queuedJobs()
          .filter((job) => !rejectedChunks.includes(job.chunk))
          .flatMap((job) => job.recipients.map((r) => r.c));
        const reached = [...h.sentTo(), ...queued];
        expect(new Set(reached).size).toBe(reached.length);
        expect(new Set(reached)).toEqual(
          new Set(all.map((r) => r.connectionId))
        );
        // The record reconciles: recipients = handed off + sent here.
        const record = stdout.mock.calls
          .map(([line]) => JSON.parse(String(line)))
          .find((line) => line.event === 'WAVE_FANOUT');
        expect(record.Stage).toBe('inline');
        expect(record.fanout_recipients).toBe(10);
        expect(record.fanout_handed_off + record.fanout_sent).toBe(10);
        expect(record.fanout_handed_off).toBe(queued.length);
        expect(record.fanout_fell_back).toBe(10 - 2 - queued.length);
      }
    );
  });

  describe('gap markers (waves 1.5)', () => {
    const frameOf = (message: string) => JSON.parse(message);

    it.each([
      ['a previous serial', 41],
      ['null for the first drop', null]
    ])('puts %s on a new drop frame', async (_label, prevSerialNo) => {
      const h = harness({ online: recipients(2) });
      await h.notifier.notifyAboutDropUpdate(
        createDrop(),
        {},
        { prevSerialNo }
      );
      for (const [{ message }] of h.appWebSockets.send.mock.calls) {
        const frame = frameOf(message);
        expect(frame.type).toBe(WsMessageType.DROP_UPDATE);
        expect(frame).toHaveProperty('prev_serial_no', prevSerialNo);
      }
    });

    it('leaves it off updates that are not new drops', async () => {
      const h = harness({ online: recipients(1) });
      await h.notifier.notifyAboutDropUpdate(createDrop(), {});
      await h.notifier.notifyAboutDropRatingUpdate(createDrop(), {});
      await h.notifier.notifyAboutDropReactionUpdate(createDrop(), {});
      for (const [{ message }] of h.appWebSockets.send.mock.calls) {
        expect(frameOf(message)).not.toHaveProperty('prev_serial_no');
      }
    });

    it('carries it through queued chunks to the worker frame', async () => {
      const h = harness({ online: recipients(6, [0]) });
      await h.notifier.notifyAboutDropUpdate(
        createDrop(),
        {},
        { prevSerialNo: 41 }
      );
      const jobs = h.queuedJobs();
      expect(jobs.length).toBeGreaterThan(0);
      expect(jobs.every((job) => job.prev_serial_no === 41)).toBe(true);
      expect(jobs.every((job) => job.new_drop === true)).toBe(true);

      const worker = harness({ online: [] });
      await worker.notifier.deliverQueuedDropFrames(jobs[0]);
      const [[queuedCall]] = worker.appWebSockets.send.mock.calls;
      const [[inlineCall]] = h.appWebSockets.send.mock.calls;
      expect(frameOf(queuedCall.message).prev_serial_no).toBe(41);
      expect(frameBody(queuedCall.message)).toEqual(
        frameBody(inlineCall.message)
      );
    });
  });

  describe('when a drop is deleted', () => {
    const drop = { drop_id: 'drop-1', wave_id: 'wave-1', drop_serial: 42 };
    const batch = [
      drop,
      { drop_id: 'drop-2', wave_id: 'wave-1', drop_serial: 43 }
    ];
    const deleteFrame = { type: WsMessageType.DROP_DELETE, data: drop };

    it('sends only to open-wave viewers and queues everyone else in order', async () => {
      const h = harness({ online: recipients(10, [2]), viewing: ['p-7'] });

      await h.notifier.notifyAboutDropDelete(drop, 'group-1', {});

      expect(
        h.connections.getCurrentlyOnlineCommunityMemberConnectionIds
      ).toHaveBeenCalledWith({ groupId: 'group-1', waveId: 'wave-1' }, {});
      expect(h.connections.findProfileIdsViewingWave).toHaveBeenCalledWith(
        'wave-1',
        {}
      );
      expect(h.sentTo()).toEqual(['c-2', 'c-7']);
      for (const [call] of h.appWebSockets.send.mock.calls) {
        expect(frameBody(call.message)).toEqual(deleteFrame);
      }
      const jobs = h.queuedDeleteJobs();
      expect(jobs.map((job) => job.recipients.map((r) => r.c))).toEqual([
        ['c-0', 'c-1', 'c-3'],
        ['c-4', 'c-5', 'c-6'],
        ['c-8', 'c-9']
      ]);
      expect(jobs.map((job) => job.chunk)).toEqual([0, 1, 2]);
      expect(jobs[0]).toEqual({
        v: 1,
        kind: 'drop_delete',
        fanout_id: expect.any(String),
        server_received_at: null,
        enqueued_at: expect.any(Number),
        chunk: 0,
        drop,
        recipients: [
          { c: 'c-0', p: 'p-0', e: JWT_EXPIRY },
          { c: 'c-1', p: 'p-1', e: JWT_EXPIRY },
          { c: 'c-3', p: 'p-3', e: JWT_EXPIRY }
        ]
      });
      expect(new Set(jobs.map((job) => job.fanout_id)).size).toBe(1);
    });

    it('records the delete before it sends or queues anything', async () => {
      const h = harness({ online: recipients(10, [2]) });

      await h.notifier.notifyAboutDropDelete(drop, null, {});

      expect(h.ledger.markDeleted).toHaveBeenCalledWith(['drop-1']);
      const recordedAt = h.ledger.markDeleted.mock.invocationCallOrder[0];
      expect(recordedAt).toBeLessThan(
        h.appWebSockets.send.mock.invocationCallOrder[0]
      );
      expect(recordedAt).toBeLessThan(
        h.queue.enqueue.mock.invocationCallOrder[0]
      );
      // A delete is not a frame that a newer one of its kind replaces.
      expect(h.ledger.markLatest).not.toHaveBeenCalled();
    });

    it('sends nothing itself when nobody has the wave open', async () => {
      const h = harness({ online: recipients(5) });

      await h.notifier.notifyAboutDropDelete(drop, null, {});

      expect(h.appWebSockets.send).not.toHaveBeenCalled();
      expect(
        h.queuedDeleteJobs().map((job) => job.recipients.map((r) => r.c))
      ).toEqual([
        ['c-0', 'c-1', 'c-2'],
        ['c-3', 'c-4']
      ]);
    });

    it('queues viewers beyond the inline limit ahead of everyone else', async () => {
      const h = harness({ online: recipients(7, [0, 1, 2, 3, 4]) });

      await h.notifier.notifyAboutDropDelete(drop, null, {});

      expect(h.sentTo()).toEqual(['c-0', 'c-1', 'c-2']);
      expect(
        h.queuedDeleteJobs().map((job) => job.recipients.map((r) => r.c))
      ).toEqual([['c-3', 'c-4', 'c-5'], ['c-6']]);
    });

    it('splits a batch of one deleted drop like a single delete', async () => {
      const h = harness({ online: recipients(5, [1]) });

      await h.notifier.notifyAboutDropDeletes([drop], null, {});

      expect(h.sentTo()).toEqual(['c-1']);
      expect(h.queuedDeleteJobs()).toHaveLength(2);
    });

    it('sends a batch of several deleted drops whole, and records each of them', async () => {
      const h = harness({ online: recipients(10, [2]) });

      await h.notifier.notifyAboutDropDeletes(batch, null, {});

      expect(h.ledger.markDeleted).toHaveBeenCalledWith(['drop-1', 'drop-2']);
      expect(h.ledger.markDeleted.mock.invocationCallOrder[0]).toBeLessThan(
        h.appWebSockets.send.mock.invocationCallOrder[0]
      );
      expect(h.appWebSockets.send).toHaveBeenCalledTimes(20);
      expect(h.queue.enqueue).not.toHaveBeenCalled();
      expect(h.connections.findProfileIdsViewingWave).not.toHaveBeenCalled();
    });

    it('sends to everyone itself in a process that did not turn it on, and records nothing', async () => {
      const h = harness({ online: recipients(10, [2]), twoPhase: false });

      await h.notifier.notifyAboutDropDelete(drop, null, {});

      expect(h.appWebSockets.send).toHaveBeenCalledTimes(10);
      expect(h.ledger.markDeleted).not.toHaveBeenCalled();
      expect(h.queue.enqueue).not.toHaveBeenCalled();
      expect(h.connections.findProfileIdsViewingWave).not.toHaveBeenCalled();
    });

    it('sends a small audience whole, without reading viewers', async () => {
      const h = harness({ online: recipients(2) });

      await h.notifier.notifyAboutDropDelete(drop, null, {});

      expect(h.sentTo()).toEqual(['c-0', 'c-1']);
      expect(h.ledger.markDeleted).toHaveBeenCalledTimes(1);
      expect(h.queue.enqueue).not.toHaveBeenCalled();
      expect(h.connections.findProfileIdsViewingWave).not.toHaveBeenCalled();
    });

    it('sends every audience whole while WS_INLINE_WHOLE_AUDIENCE_MAX is at its upper bound', async () => {
      process.env.WS_INLINE_WHOLE_AUDIENCE_MAX = '1000';
      const h = harness({ online: recipients(200, [2]) });

      await h.notifier.notifyAboutDropDelete(drop, null, {});

      expect(h.appWebSockets.send).toHaveBeenCalledTimes(200);
      expect(h.queue.enqueue).not.toHaveBeenCalled();
      // Still recorded: the drop's own frames may be queued from before.
      expect(h.ledger.markDeleted).toHaveBeenCalledTimes(1);
    });

    it('sends to everyone itself when the caller is inside a transaction', async () => {
      const h = harness({ online: recipients(6, [0]) });

      await h.notifier.notifyAboutDropDelete(drop, null, {
        connection: {} as never
      });

      expect(h.appWebSockets.send).toHaveBeenCalledTimes(6);
      expect(h.ledger.markDeleted).toHaveBeenCalledTimes(1);
      expect(h.connections.findProfileIdsViewingWave).not.toHaveBeenCalled();
      expect(h.queue.enqueue).not.toHaveBeenCalled();
    });

    it('sends to everyone itself while the queue is not accepting', async () => {
      const h = harness({ online: recipients(6, [0]) });
      h.queue.isAccepting.mockReturnValue(false);

      await h.notifier.notifyAboutDropDelete(drop, null, {});

      expect(h.appWebSockets.send).toHaveBeenCalledTimes(6);
      expect(h.ledger.markDeleted).toHaveBeenCalledTimes(1);
      expect(h.queue.enqueue).not.toHaveBeenCalled();
    });

    it('sends to everyone itself when the viewers cannot be read', async () => {
      const h = harness({ online: recipients(6, [0]) });
      h.connections.findProfileIdsViewingWave.mockRejectedValue(
        new Error('read failed')
      );
      (h.notifier as any).logger = { warn: jest.fn(), error: jest.fn() };

      await h.notifier.notifyAboutDropDelete(drop, null, {});

      expect(h.appWebSockets.send).toHaveBeenCalledTimes(6);
      expect(h.queue.enqueue).not.toHaveBeenCalled();
    });

    it('sends to the recipients the queue did not accept', async () => {
      const h = harness({
        online: recipients(8, [0]),
        enqueue: async (jobs) => [jobs[1]]
      });

      await h.notifier.notifyAboutDropDelete(drop, null, {});

      // The viewer, then the rejected second chunk.
      expect(h.sentTo()).toEqual(['c-0', 'c-4', 'c-5', 'c-6']);
      expect(h.ledger.claim).toHaveBeenCalledTimes(1);
      expect(h.ledger.claim).toHaveBeenCalledWith(
        h.queuedDeleteJobs()[1].fanout_id,
        1
      );
    });

    it('leaves a rejected chunk to the worker when the worker claimed it first', async () => {
      const h = harness({
        online: recipients(8, [0]),
        // The send timed out, but the queue had taken the message.
        enqueue: async (jobs) => [jobs[1]]
      });
      h.ledger.claim.mockResolvedValue(false);

      await h.notifier.notifyAboutDropDelete(drop, null, {});

      expect(h.sentTo()).toEqual(['c-0']);
    });

    it('does not finish until the queue has answered', async () => {
      let accept!: () => void;
      const accepted = new Promise<WaveFanoutJob[]>((resolve) => {
        accept = () => resolve([]);
      });
      const h = harness({
        online: recipients(5, [0]),
        enqueue: () => accepted
      });
      let done = false;
      const fanout = h.notifier
        .notifyAboutDropDelete(drop, null, {})
        .then(() => {
          done = true;
        });

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(h.sentTo()).toEqual(['c-0']);
      expect(done).toBe(false);

      accept();
      await fanout;
      expect(done).toBe(true);
    });

    it.each([
      ['none', [] as number[]],
      ['the first', [0]],
      ['the last', [2]],
      ['every', [0, 1, 2]]
    ])(
      'reaches each recipient exactly once when %s chunk is rejected',
      async (_label, rejectedChunks) => {
        process.env.AWS_LAMBDA_FUNCTION_NAME = 'api';
        const stdout = jest
          .spyOn(process.stdout, 'write')
          .mockImplementation(() => true);
        const all = recipients(10, [0]);
        const h = harness({
          online: all,
          viewing: ['p-5'],
          enqueue: async (jobs) =>
            jobs.filter((job) => rejectedChunks.includes(job.chunk))
        });

        await h.notifier.notifyAboutDropDelete(drop, null, {});

        const queued = h
          .queuedDeleteJobs()
          .filter((job) => !rejectedChunks.includes(job.chunk))
          .flatMap((job) => job.recipients.map((r) => r.c));
        const reached = [...h.sentTo(), ...queued];
        expect(new Set(reached).size).toBe(reached.length);
        expect(new Set(reached)).toEqual(
          new Set(all.map((r) => r.connectionId))
        );
        // The record reconciles: recipients = handed off + sent here.
        const [record] = fanoutRecords(stdout);
        expect(record).toMatchObject({
          FrameType: WsMessageType.DROP_DELETE,
          Stage: 'inline',
          drop_id: 'drop-1',
          wave_id: 'wave-1',
          fanout_recipients: 10,
          fanout_serializations: 1
        });
        expect(record.fanout_handed_off + record.fanout_sent).toBe(10);
        expect(record.fanout_handed_off).toBe(queued.length);
        expect(record.fanout_fell_back).toBe(10 - 2 - queued.length);
      }
    );

    it('still hands off and falls back when a send to a viewer fails, then reports the failure', async () => {
      const h = harness({
        online: recipients(8, [0]),
        enqueue: async (jobs) => [jobs[1]]
      });
      h.appWebSockets.send.mockRejectedValueOnce(new Error('send failed'));

      await expect(
        h.notifier.notifyAboutDropDelete(drop, null, {})
      ).rejects.toThrow('send failed');

      expect(h.queue.enqueue).toHaveBeenCalledTimes(1);
      expect(h.sentTo()).toEqual(['c-0', 'c-4', 'c-5', 'c-6']);
    });
  });

  describe('in the worker', () => {
    it('sends a queued chunk with exactly the payload the request sends', async () => {
      const inline = harness({ online: [recipient(4)] });
      await inline.notifier.notifyAboutDropUpdate(createDrop(), {});
      const worker = harness({ online: [] });

      await worker.notifier.deliverQueuedDropFrames(
        queuedJob({
          server_received_at: 1000,
          recipients: [{ c: 'c-4', p: 'p-4', e: JWT_EXPIRY }]
        })
      );

      const [[inlineCall]] = inline.appWebSockets.send.mock.calls;
      const [[queuedCall]] = worker.appWebSockets.send.mock.calls;
      expect(queuedCall.connectionId).toBe('c-4');
      // Staging (#2111): the send re-reads the row, so no known expiry is passed.
      expect(frameBody(queuedCall.message)).toEqual(
        frameBody(inlineCall.message)
      );
      expect(JSON.parse(queuedCall.message).server_received_at).toBe(1000);
    });

    it('records the chunk as the async stage with its queue wait', async () => {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'waveFanoutWorker';
      const stdout = jest
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);
      const worker = harness({ online: [] });

      await worker.notifier.deliverQueuedDropFrames(
        queuedJob({ chunk: 3, enqueued_at: Date.now() - 40 })
      );

      const record = stdout.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .find((line) => line.event === 'WAVE_FANOUT');
      expect(record).toMatchObject({
        Stage: 'async',
        chunk: 3,
        drop_id: 'drop-1',
        wave_id: 'wave-1',
        fanout_recipients: 1,
        fanout_sent: 1
      });
      expect(record.queue_wait_ms).toBeGreaterThanOrEqual(40);
    });

    it('filters reactions by each recipient’s blocks at delivery time', async () => {
      const producer = harness({ online: recipients(5) });
      await producer.notifier.notifyAboutDropReactionUpdate(createDrop(), {});
      const job = producer.queuedJobs()[1];
      expect(job.recipients.map((r) => r.c)).toEqual(['c-3', 'c-4']);

      const worker = harness({ online: [] });
      const reactor = { id: 'reactor' } as ApiProfileMin;
      const reactions = [{ reaction: ':fire:', profiles: [reactor] }];
      jest
        .mocked(reactionsDb.getByDropIds)
        .mockResolvedValue(
          new Map([['drop-1', { reactions, context_profile_reaction: null }]])
        );
      worker.findBlockedProfilePairs.mockResolvedValue([
        { blocker_profile_id: 'p-3', blocked_profile_id: reactor.id }
      ]);

      await worker.notifier.deliverQueuedDropFrames(job);

      const sentReactions = Object.fromEntries(
        worker.appWebSockets.send.mock.calls.map(
          ([{ connectionId, message }]) => [
            connectionId,
            JSON.parse(message).data.reactions
          ]
        )
      );
      expect(sentReactions).toEqual({ 'c-3': [], 'c-4': reactions });
    });

    it.each([
      ['does not reload', true, 0],
      ['reloads', false, 1],
      ['reloads', undefined, 1]
    ])(
      '%s reactions when new_drop is %s',
      async (_label, newDrop, expectedReads) => {
        const getByDropIds = jest.fn().mockResolvedValue(new Map());
        const worker = harness({ online: [], getByDropIds });

        await worker.notifier.deliverQueuedDropFrames(
          queuedJob(newDrop === undefined ? {} : { new_drop: newDrop })
        );

        expect(getByDropIds).toHaveBeenCalledTimes(expectedReads);
        expect(worker.appWebSockets.send).toHaveBeenCalledTimes(1);
      }
    );

    it('fails the chunk, sending nothing, when a payload input cannot be read', async () => {
      const worker = harness({ online: [] });
      worker.viewerContexts.mockRejectedValue(new Error('db down'));

      await expect(
        worker.notifier.deliverQueuedDropFrames(queuedJob())
      ).rejects.toThrow('db down');

      expect(worker.appWebSockets.send).not.toHaveBeenCalled();
      // Not claimed, so the retry can still send it.
      expect(worker.ledger.claim).not.toHaveBeenCalled();
    });

    it('claims the chunk before its first send', async () => {
      const worker = harness({ online: [] });

      await worker.notifier.deliverQueuedDropFrames(queuedJob({ chunk: 2 }));

      expect(worker.ledger.claim).toHaveBeenCalledWith('fanout-1', 2);
      expect(worker.ledger.claim.mock.invocationCallOrder[0]).toBeLessThan(
        worker.appWebSockets.send.mock.invocationCallOrder[0]
      );
    });

    it('skips a redelivered chunk that was already claimed', async () => {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'waveFanoutWorker';
      const stdout = jest
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);
      const worker = harness({ online: [] });
      worker.ledger.claim.mockResolvedValue(false);

      await expect(
        worker.notifier.deliverQueuedDropFrames(queuedJob())
      ).resolves.toBeUndefined();

      expect(worker.appWebSockets.send).not.toHaveBeenCalled();
      const record = stdout.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .find((line) => line.event === 'WAVE_FANOUT');
      expect(record).toMatchObject({ skipped: 'duplicate', fanout_sent: 0 });
    });

    it.each(['superseded', 'deleted'] as const)(
      'skips a %s chunk without reading its payload inputs',
      async (reason) => {
        process.env.AWS_LAMBDA_FUNCTION_NAME = 'waveFanoutWorker';
        const stdout = jest
          .spyOn(process.stdout, 'write')
          .mockImplementation(() => true);
        const worker = harness({ online: [] });
        worker.ledger.staleReason.mockResolvedValue(reason);

        await worker.notifier.deliverQueuedDropFrames(
          queuedJob({ reason: 'POLL_RESPONSE' })
        );

        expect(worker.ledger.staleReason).toHaveBeenCalledWith(
          {
            dropId: 'drop-1',
            updateType: WsMessageType.DROP_UPDATE,
            reason: 'POLL_RESPONSE',
            newDrop: false
          },
          'fanout-1'
        );
        expect(worker.viewerContexts).not.toHaveBeenCalled();
        expect(worker.ledger.claim).not.toHaveBeenCalled();
        expect(worker.appWebSockets.send).not.toHaveBeenCalled();
        const record = stdout.mock.calls
          .map(([line]) => JSON.parse(String(line)))
          .find((line) => line.event === 'WAVE_FANOUT');
        expect(record).toMatchObject({ skipped: reason, fanout_sent: 0 });
      }
    );

    it.each([
      ['with', 'fanout-1'],
      ['without', undefined]
    ])(
      'skips a job older than the queue keeps one, %s a fan-out id',
      async (_label, fanoutId) => {
        process.env.AWS_LAMBDA_FUNCTION_NAME = 'waveFanoutWorker';
        const stdout = jest
          .spyOn(process.stdout, 'write')
          .mockImplementation(() => true);
        const worker = harness({ online: [] });

        await worker.notifier.deliverQueuedDropFrames(
          queuedJob({
            fanout_id: fanoutId,
            enqueued_at: Date.now() - 61 * 60 * 1000
          })
        );

        expect(worker.ledger.staleReason).not.toHaveBeenCalled();
        expect(worker.ledger.claim).not.toHaveBeenCalled();
        expect(worker.viewerContexts).not.toHaveBeenCalled();
        expect(worker.appWebSockets.send).not.toHaveBeenCalled();
        const record = stdout.mock.calls
          .map(([line]) => JSON.parse(String(line)))
          .find((line) => line.event === 'WAVE_FANOUT');
        expect(record).toMatchObject({ skipped: 'expired', fanout_sent: 0 });
      }
    );

    it('still sends a job just inside that age', async () => {
      const worker = harness({ online: [] });

      await worker.notifier.deliverQueuedDropFrames(
        queuedJob({ enqueued_at: Date.now() - 59 * 60 * 1000 })
      );

      expect(worker.appWebSockets.send).toHaveBeenCalledTimes(1);
    });

    it('does not send a chunk that is replaced while its payload inputs are read', async () => {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'waveFanoutWorker';
      const stdout = jest
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);
      const worker = harness({ online: [] });
      worker.ledger.staleReason
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce('superseded');

      await worker.notifier.deliverQueuedDropFrames(queuedJob());

      expect(worker.viewerContexts).toHaveBeenCalledTimes(1);
      expect(worker.ledger.staleReason).toHaveBeenCalledTimes(2);
      expect(worker.ledger.claim).not.toHaveBeenCalled();
      expect(worker.appWebSockets.send).not.toHaveBeenCalled();
      const record = stdout.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .find((line) => line.event === 'WAVE_FANOUT');
      expect(record).toMatchObject({ skipped: 'superseded', fanout_sent: 0 });
    });

    describe('with a chunk of several send batches', () => {
      const manyRecipients = (count: number) =>
        Array.from({ length: count }, (_, index) => ({
          c: `c-${index}`,
          p: `p-${index}`,
          e: JWT_EXPIRY
        }));

      const typesSentTo = (
        worker: ReturnType<typeof harness>,
        connectionId: string
      ) =>
        worker.appWebSockets.send.mock.calls
          .filter(([call]) => call.connectionId === connectionId)
          .map(([call]) => JSON.parse(call.message).type as string);

      it('checks after every batch and sends everything while the chunk is current', async () => {
        const worker = harness({ online: [] });

        await worker.notifier.deliverQueuedDropFrames(
          queuedJob({ recipients: manyRecipients(120) })
        );

        // On arrival, after the inputs were read, and after each of 3 batches.
        expect(worker.ledger.staleReason).toHaveBeenCalledTimes(5);
        expect(worker.ledger.claim).toHaveBeenCalledTimes(1);
        expect(worker.appWebSockets.send).toHaveBeenCalledTimes(120);
        expect(new Set(worker.sentTo()).size).toBe(120);
      });

      it('stops at the next batch once the chunk is superseded', async () => {
        process.env.AWS_LAMBDA_FUNCTION_NAME = 'waveFanoutWorker';
        const stdout = jest
          .spyOn(process.stdout, 'write')
          .mockImplementation(() => true);
        const worker = harness({ online: [] });
        worker.ledger.staleReason
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce('superseded');

        await worker.notifier.deliverQueuedDropFrames(
          queuedJob({ recipients: manyRecipients(160) })
        );

        expect(worker.appWebSockets.send).toHaveBeenCalledTimes(100);
        expect(fanoutRecords(stdout)).toEqual([
          expect.objectContaining({ skipped: 'superseded', fanout_sent: 100 })
        ]);
      });

      it('stops once the drop is deleted and follows the batch it was sending with the delete frame', async () => {
        process.env.AWS_LAMBDA_FUNCTION_NAME = 'waveFanoutWorker';
        const stdout = jest
          .spyOn(process.stdout, 'write')
          .mockImplementation(() => true);
        const worker = harness({ online: [] });
        // Recorded while the second batch (c-50 to c-99) was being sent.
        worker.ledger.staleReason
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce('deleted');

        await worker.notifier.deliverQueuedDropFrames(
          queuedJob({ chunk: 4, recipients: manyRecipients(160) })
        );

        // The first batch had finished before the delete was recorded.
        expect(typesSentTo(worker, 'c-49')).toEqual([
          WsMessageType.DROP_UPDATE
        ]);
        expect(typesSentTo(worker, 'c-50')).toEqual([
          WsMessageType.DROP_UPDATE,
          WsMessageType.DROP_DELETE
        ]);
        expect(typesSentTo(worker, 'c-99')).toEqual([
          WsMessageType.DROP_UPDATE,
          WsMessageType.DROP_DELETE
        ]);
        expect(typesSentTo(worker, 'c-100')).toEqual([]);
        const deleteFrame = worker.appWebSockets.send.mock.calls
          .map(([call]) => call)
          .find((call) => call.message.includes(WsMessageType.DROP_DELETE));
        expect(frameBody(deleteFrame.message)).toEqual({
          type: WsMessageType.DROP_DELETE,
          data: { drop_id: 'drop-1', wave_id: 'wave-1', drop_serial: 42 }
        });
        expect(fanoutRecords(stdout)).toEqual([
          expect.objectContaining({
            FrameType: WsMessageType.DROP_DELETE,
            Stage: 'async',
            resent_after: WsMessageType.DROP_UPDATE,
            chunk: 4,
            drop_id: 'drop-1',
            fanout_recipients: 50,
            fanout_sent: 50
          }),
          expect.objectContaining({
            FrameType: WsMessageType.DROP_UPDATE,
            skipped: 'deleted',
            fanout_sent: 100
          })
        ]);
      });

      it('follows the last batch with the delete frame when the drop is deleted while it is sent', async () => {
        process.env.AWS_LAMBDA_FUNCTION_NAME = 'waveFanoutWorker';
        const stdout = jest
          .spyOn(process.stdout, 'write')
          .mockImplementation(() => true);
        const worker = harness({ online: [] });
        worker.ledger.staleReason
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce('deleted');

        await worker.notifier.deliverQueuedDropFrames(
          queuedJob({ recipients: manyRecipients(70) })
        );

        expect(typesSentTo(worker, 'c-49')).toEqual([
          WsMessageType.DROP_UPDATE
        ]);
        expect(typesSentTo(worker, 'c-50')).toEqual([
          WsMessageType.DROP_UPDATE,
          WsMessageType.DROP_DELETE
        ]);
        expect(typesSentTo(worker, 'c-69')).toEqual([
          WsMessageType.DROP_UPDATE,
          WsMessageType.DROP_DELETE
        ]);
        // Every recipient got the frame, so the chunk is not a skipped one.
        const [, chunkRecord] = fanoutRecords(stdout);
        expect(chunkRecord.fanout_sent).toBe(70);
        expect(chunkRecord.skipped).toBeUndefined();
      });

      it('sends no delete frame after a chunk that is superseded as it finishes', async () => {
        const worker = harness({ online: [] });
        worker.ledger.staleReason
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce('superseded');

        await worker.notifier.deliverQueuedDropFrames(
          queuedJob({ recipients: manyRecipients(20) })
        );

        expect(worker.appWebSockets.send).toHaveBeenCalledTimes(20);
        expect(typesSentTo(worker, 'c-0')).toEqual([WsMessageType.DROP_UPDATE]);
      });

      it('does not fail the chunk when the delete frame after a batch cannot be sent', async () => {
        const worker = harness({ online: [] });
        worker.ledger.staleReason
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce('deleted');
        worker.appWebSockets.send
          .mockResolvedValueOnce({ status: 'sent' })
          .mockRejectedValueOnce(new Error('socket error'));
        const error = jest.fn();
        (worker.notifier as any).logger = { error, warn: jest.fn() };

        await expect(
          worker.notifier.deliverQueuedDropFrames(
            queuedJob({ recipients: manyRecipients(1) })
          )
        ).resolves.toBeUndefined();

        expect(worker.appWebSockets.send).toHaveBeenCalledTimes(2);
        expect(error).toHaveBeenCalledTimes(1);
      });

      it('warns when the delete frame after a batch cannot be built', async () => {
        const worker = harness({ online: [] });
        worker.ledger.staleReason
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce('deleted');
        const warn = jest.fn();
        (worker.notifier as any).logger = { error: jest.fn(), warn };
        const drop = createDrop();

        await worker.notifier.deliverQueuedDropFrames(
          queuedJob({
            chunk: 3,
            drop: { ...drop, serial_no: undefined as unknown as number },
            recipients: manyRecipients(2)
          })
        );

        expect(typesSentTo(worker, 'c-0')).toEqual([WsMessageType.DROP_UPDATE]);
        expect(warn).toHaveBeenCalledWith({
          code: 'WAVE_FANOUT_DELETE_FOLLOW_UP_SKIPPED',
          drop_id: drop.id,
          chunk: 3,
          recipients: 2
        });
      });

      it('goes on to the later batches after a batch with failed sends', async () => {
        const worker = harness({ online: [] });
        worker.appWebSockets.send.mockRejectedValueOnce(
          new Error('socket error')
        );
        const error = jest.fn();
        (worker.notifier as any).logger = { error, warn: jest.fn() };

        await expect(
          worker.notifier.deliverQueuedDropFrames(
            queuedJob({ recipients: manyRecipients(120) })
          )
        ).resolves.toBeUndefined();

        expect(worker.appWebSockets.send).toHaveBeenCalledTimes(120);
        expect(error).toHaveBeenCalledTimes(1);
      });
    });

    it('sends a job queued without a fan-out id as before', async () => {
      const worker = harness({ online: [] });
      worker.ledger.staleReason.mockResolvedValue('superseded');
      worker.ledger.claim.mockResolvedValue(false);

      await worker.notifier.deliverQueuedDropFrames(
        queuedJob({ fanout_id: undefined })
      );

      expect(worker.ledger.staleReason).not.toHaveBeenCalled();
      expect(worker.ledger.claim).not.toHaveBeenCalled();
      expect(worker.appWebSockets.send).toHaveBeenCalledTimes(1);
    });

    it('does not fail the chunk once sends have started', async () => {
      const worker = harness({ online: [] });
      worker.appWebSockets.send.mockRejectedValue(new Error('socket error'));
      const error = jest.fn();
      (worker.notifier as any).logger = { error, warn: jest.fn() };

      await expect(
        worker.notifier.deliverQueuedDropFrames(queuedJob())
      ).resolves.toBeUndefined();

      expect(error).toHaveBeenCalled();
    });
  });

  describe('a queued delete in the worker', () => {
    it('sends a queued chunk with exactly the frame the request sends', async () => {
      const inline = harness({ online: [recipient(4)] });
      await inline.notifier.notifyAboutDropDelete(
        { drop_id: 'drop-1', wave_id: 'wave-1', drop_serial: 42 },
        null,
        {}
      );
      const worker = harness({ online: [] });

      await worker.notifier.deliverQueuedDropDelete(
        queuedDeleteJob({
          server_received_at: 1000,
          recipients: [{ c: 'c-4', p: 'p-4', e: JWT_EXPIRY }]
        })
      );

      const [[inlineCall]] = inline.appWebSockets.send.mock.calls;
      const [[queuedCall]] = worker.appWebSockets.send.mock.calls;
      expect(queuedCall.connectionId).toBe('c-4');
      expect(frameBody(queuedCall.message)).toEqual(
        frameBody(inlineCall.message)
      );
      expect(JSON.parse(queuedCall.message).server_received_at).toBe(1000);
    });

    it('reads nothing before it sends', async () => {
      const worker = harness({ online: [] });

      await worker.notifier.deliverQueuedDropDelete(queuedDeleteJob());

      expect(worker.appWebSockets.send).toHaveBeenCalledTimes(1);
      expect(worker.viewerContexts).not.toHaveBeenCalled();
      expect(worker.findBlockedProfilePairs).not.toHaveBeenCalled();
      expect(reactionsDb.getByDropIds).not.toHaveBeenCalled();
      expect(
        worker.connections.getCurrentlyOnlineCommunityMemberConnectionIds
      ).not.toHaveBeenCalled();
    });

    it('records the chunk as the async stage with its queue wait', async () => {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'waveFanoutWorker';
      const stdout = jest
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);
      const worker = harness({ online: [] });

      await worker.notifier.deliverQueuedDropDelete(
        queuedDeleteJob({ chunk: 3, enqueued_at: Date.now() - 40 })
      );

      const [record] = fanoutRecords(stdout);
      expect(record).toMatchObject({
        FrameType: WsMessageType.DROP_DELETE,
        Stage: 'async',
        chunk: 3,
        drop_id: 'drop-1',
        wave_id: 'wave-1',
        fanout_recipients: 1,
        fanout_sent: 1
      });
      expect(record.queue_wait_ms).toBeGreaterThanOrEqual(40);
      expect(record.skipped).toBeUndefined();
    });

    it('claims the chunk before its first send', async () => {
      const worker = harness({ online: [] });

      await worker.notifier.deliverQueuedDropDelete(
        queuedDeleteJob({ chunk: 2 })
      );

      expect(worker.ledger.claim).toHaveBeenCalledWith('delete-fanout-1', 2);
      expect(worker.ledger.claim.mock.invocationCallOrder[0]).toBeLessThan(
        worker.appWebSockets.send.mock.invocationCallOrder[0]
      );
    });

    it('skips a redelivered chunk that was already claimed', async () => {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'waveFanoutWorker';
      const stdout = jest
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);
      const worker = harness({ online: [] });
      worker.ledger.claim.mockResolvedValue(false);

      await expect(
        worker.notifier.deliverQueuedDropDelete(queuedDeleteJob())
      ).resolves.toBeUndefined();

      expect(worker.appWebSockets.send).not.toHaveBeenCalled();
      expect(fanoutRecords(stdout)).toEqual([
        expect.objectContaining({ skipped: 'duplicate', fanout_sent: 0 })
      ]);
    });

    it.each(['superseded', 'deleted'] as const)(
      'is sent even when the record would call a drop frame %s',
      async (reason) => {
        const worker = harness({ online: [] });
        worker.ledger.staleReason.mockResolvedValue(reason);

        await worker.notifier.deliverQueuedDropDelete(queuedDeleteJob());

        expect(worker.ledger.staleReason).not.toHaveBeenCalled();
        expect(worker.appWebSockets.send).toHaveBeenCalledTimes(1);
      }
    );

    it('skips a job older than the queue keeps one, without claiming it', async () => {
      process.env.AWS_LAMBDA_FUNCTION_NAME = 'waveFanoutWorker';
      const stdout = jest
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);
      const worker = harness({ online: [] });

      await worker.notifier.deliverQueuedDropDelete(
        queuedDeleteJob({ enqueued_at: Date.now() - 61 * 60 * 1000 })
      );

      expect(worker.ledger.claim).not.toHaveBeenCalled();
      expect(worker.appWebSockets.send).not.toHaveBeenCalled();
      expect(fanoutRecords(stdout)).toEqual([
        expect.objectContaining({ skipped: 'expired', fanout_sent: 0 })
      ]);
    });

    it('still sends a job just inside that age', async () => {
      const worker = harness({ online: [] });

      await worker.notifier.deliverQueuedDropDelete(
        queuedDeleteJob({ enqueued_at: Date.now() - 59 * 60 * 1000 })
      );

      expect(worker.appWebSockets.send).toHaveBeenCalledTimes(1);
    });

    it('does not fail the chunk once sends have started, and goes on to the other recipients', async () => {
      const worker = harness({ online: [] });
      worker.appWebSockets.send.mockRejectedValueOnce(
        new Error('socket error')
      );
      const error = jest.fn();
      (worker.notifier as any).logger = { error, warn: jest.fn() };

      await expect(
        worker.notifier.deliverQueuedDropDelete(
          queuedDeleteJob({
            recipients: [
              { c: 'c-1', p: 'p-1', e: JWT_EXPIRY },
              { c: 'c-2', p: null, e: JWT_EXPIRY }
            ]
          })
        )
      ).resolves.toBeUndefined();

      expect(worker.appWebSockets.send).toHaveBeenCalledTimes(2);
      expect(error).toHaveBeenCalledTimes(1);
    });
  });

  /**
   * The API and the worker share one fan-out record with the real rules,
   * and every frame a socket receives is logged in arrival order.
   */
  describe('a delete among the queued frames of its drop', () => {
    const drop = { drop_id: 'drop-1', wave_id: 'wave-1', drop_serial: 42 };

    function world(
      online: ReturnType<typeof recipient>[],
      {
        viewing = [],
        whileWorkerFrameIsOnItsWay
      }: {
        viewing?: string[];
        /** Awaited after the worker sent a frame, before its socket has it. */
        whileWorkerFrameIsOnItsWay?: (frame: {
          connectionId: string;
          type: string;
        }) => Promise<void>;
      } = {}
    ) {
      const sharedLedger = memoryLedger();
      const arrivals = new Map<string, string[]>();
      const sendFrom =
        (sender: 'api' | 'worker') =>
        async (call: { connectionId: string; message: string }) => {
          const type = JSON.parse(call.message).type as string;
          if (sender === 'worker') {
            await whileWorkerFrameIsOnItsWay?.({
              connectionId: call.connectionId,
              type
            });
          }
          arrivals.set(call.connectionId, [
            ...(arrivals.get(call.connectionId) ?? []),
            type
          ]);
          return { status: 'sent' };
        };
      const queued: WaveFanoutJob[] = [];
      const api = harness({
        online,
        viewing,
        send: sendFrom('api'),
        sharedLedger,
        enqueue: async (jobs) => {
          queued.push(...jobs);
          return [];
        }
      });
      const worker = harness({
        online: [],
        send: sendFrom('worker'),
        sharedLedger
      });
      const deliver = (job: WaveFanoutJob) =>
        job.kind === 'drop_delete'
          ? worker.notifier.deliverQueuedDropDelete(job)
          : worker.notifier.deliverQueuedDropFrames(job);
      /** Runs every job queued so far, in the given order, and empties the queue. */
      const drain = async (
        order: (jobs: WaveFanoutJob[]) => WaveFanoutJob[] = (jobs) => jobs
      ) => {
        for (const job of order(queued.splice(0))) await deliver(job);
      };
      const framesOf = (connectionId: string) =>
        arrivals.get(connectionId) ?? [];
      let deleted: Promise<void> | undefined;
      /** Deletes the drop once and runs the delete's own queued chunks. */
      const deleteDrop = (): Promise<void> => {
        deleted ??= api.notifier
          .notifyAboutDropDelete(drop, null, {})
          .then(() => drain());
        return deleted;
      };
      return { api, worker, queued, deliver, drain, framesOf, deleteDrop };
    }

    const deletesLast = (jobs: WaveFanoutJob[]) => [
      ...jobs.filter((job) => job.kind !== 'drop_delete'),
      ...jobs.filter((job) => job.kind === 'drop_delete')
    ];
    const deletesFirst = (jobs: WaveFanoutJob[]) => deletesLast(jobs).reverse();

    it.each([
      ['in the order they were queued', (jobs: WaveFanoutJob[]) => jobs],
      ['with the delete chunks first', deletesFirst]
    ])(
      'does not send frames queued before the delete, whichever chunk arrives first (%s)',
      async (_label, order) => {
        const w = world(recipients(8, [0]));

        await w.api.notifier.notifyAboutDropUpdate(createDrop(), {});
        await w.api.notifier.notifyAboutDropReactionUpdate(createDrop(), {});
        await w.api.notifier.notifyAboutDropRatingUpdate(createDrop(), {});
        await w.api.notifier.notifyAboutDropDelete(drop, null, {});
        await w.drain(order);

        // The viewer got each frame from its request, the delete last.
        expect(w.framesOf('c-0')).toEqual([
          WsMessageType.DROP_UPDATE,
          WsMessageType.DROP_REACTION_UPDATE,
          WsMessageType.DROP_RATING_UPDATE,
          WsMessageType.DROP_DELETE
        ]);
        // Everyone else got only the delete: the older chunks were skipped.
        for (let index = 1; index < 8; index++) {
          expect(w.framesOf(`c-${index}`)).toEqual([WsMessageType.DROP_DELETE]);
        }
      }
    );

    it('does not send the queued frame of a new drop that is deleted before its chunk runs', async () => {
      const w = world(recipients(8, [0]));

      await w.api.notifier.notifyAboutDropUpdate(
        createDrop(),
        {},
        { newDrop: true }
      );
      await w.api.notifier.notifyAboutDropDelete(drop, null, {});
      await w.drain();

      expect(w.framesOf('c-5')).toEqual([WsMessageType.DROP_DELETE]);
    });

    it('does not send frames queued after the delete by a request that was still running', async () => {
      const w = world(recipients(8, [0]));

      await w.api.notifier.notifyAboutDropDelete(drop, null, {});
      await w.api.notifier.notifyAboutDropReactionUpdate(createDrop(), {});
      await w.drain();

      for (let index = 1; index < 8; index++) {
        expect(w.framesOf(`c-${index}`)).toEqual([WsMessageType.DROP_DELETE]);
      }
    });

    it('sends a frame that was delivered before the delete, and the delete after it', async () => {
      const w = world(recipients(8, [0]));

      await w.api.notifier.notifyAboutDropUpdate(createDrop(), {});
      await w.drain();
      await w.api.notifier.notifyAboutDropDelete(drop, null, {});
      await w.drain();

      for (let index = 0; index < 8; index++) {
        expect(w.framesOf(`c-${index}`)).toEqual([
          WsMessageType.DROP_UPDATE,
          WsMessageType.DROP_DELETE
        ]);
      }
    });

    it('sends each delete chunk once when the queue delivers it twice', async () => {
      const w = world(recipients(8, [0]));

      await w.api.notifier.notifyAboutDropDelete(drop, null, {});
      const jobs = [...w.queued];
      await w.drain();
      for (const job of jobs) await w.deliver(job);

      for (let index = 0; index < 8; index++) {
        expect(w.framesOf(`c-${index}`)).toEqual([WsMessageType.DROP_DELETE]);
      }
    });

    it('keeps the delete last for a batch whose frames were on their way when the drop was deleted', async () => {
      process.env.WS_FANOUT_CHUNK_SIZE = '150';
      const w = world(recipients(120), {
        // The delete runs to its end, worker chunk included, while the
        // update frame for c-60 (second batch of 50) is on its way.
        whileWorkerFrameIsOnItsWay: async ({ connectionId, type }) => {
          if (connectionId === 'c-60' && type === WsMessageType.DROP_UPDATE)
            await w.deleteDrop();
        }
      });

      await w.api.notifier.notifyAboutDropUpdate(createDrop(), {});
      await w.drain();

      // First batch: finished before the delete was recorded.
      expect(w.framesOf('c-10')).toEqual([
        WsMessageType.DROP_UPDATE,
        WsMessageType.DROP_DELETE
      ]);
      // The delete overtook this frame; the worker sent the delete again.
      expect(w.framesOf('c-60')).toEqual([
        WsMessageType.DROP_DELETE,
        WsMessageType.DROP_UPDATE,
        WsMessageType.DROP_DELETE
      ]);
      // Third batch: never sent.
      expect(w.framesOf('c-110')).toEqual([WsMessageType.DROP_DELETE]);
      for (let index = 0; index < 120; index++) {
        expect(w.framesOf(`c-${index}`).at(-1)).toBe(WsMessageType.DROP_DELETE);
      }
    });

    it('ends every socket on the delete frame, wherever the delete falls among the sends of a queued chunk', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 3, max: 130 }),
          fc.nat({ max: 130 }),
          fc.integer({ min: 1, max: 150 }),
          fc.array(fc.nat({ max: 129 }), { maxLength: 4 }),
          async (audience, deleteAt, chunkSize, viewerIndexes) => {
            process.env.WS_FANOUT_CHUNK_SIZE = String(chunkSize);
            // The worker's update frame during which the drop is deleted;
            // past the last one, the drop is deleted after the chunks ran.
            const trigger = deleteAt % (audience + 1);
            let updateFrames = 0;
            const w = world(
              recipients(
                audience,
                viewerIndexes.map((index) => index % audience)
              ),
              {
                whileWorkerFrameIsOnItsWay: async ({ type }) => {
                  if (type !== WsMessageType.DROP_UPDATE) return;
                  if (updateFrames++ === trigger) await w.deleteDrop();
                }
              }
            );

            await w.api.notifier.notifyAboutDropUpdate(createDrop(), {});
            await w.drain();
            await w.deleteDrop();

            for (let index = 0; index < audience; index++) {
              const frames = w.framesOf(`c-${index}`);
              expect(frames.at(-1)).toBe(WsMessageType.DROP_DELETE);
              expect(
                frames.filter((type) => type === WsMessageType.DROP_UPDATE)
                  .length
              ).toBeLessThanOrEqual(1);
            }
          }
        ),
        { numRuns: 60 }
      );
    });
  });
});
