import { reactionsDb } from '@/api/drops/reactions.db';
import { WsListenersNotifier } from '@/api/ws/ws-listeners-notifier';
import { WsMessageType } from '@/api/ws/ws-message';
import { ApiProfileMin } from '@/api/generated/models/ApiProfileMin';
import { ApiWaveCreditType } from '@/api/generated/models/ApiWaveCreditType';
import { ApiWaveCreditScope } from '@/api/generated/models/ApiWaveCreditScope';
import { competitionAnonymityService } from '@/competitions/competition-anonymity';
import { DropFramesJob, WaveFanoutJob } from '@/ws-delivery/wave-fanout-job';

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

function frameBody(message: string) {
  const { sent_at, server_received_at, ...frame } = JSON.parse(message);
  return frame;
}

function harness({
  online,
  viewing = [],
  enqueue = async () => [] as WaveFanoutJob[],
  getByDropIds,
  twoPhase = true
}: {
  online: ReturnType<typeof recipient>[];
  viewing?: string[];
  enqueue?: (jobs: readonly WaveFanoutJob[]) => Promise<WaveFanoutJob[]>;
  getByDropIds?: jest.Mock;
  /** False builds the notifier of a process that never turned it on. */
  twoPhase?: boolean;
}) {
  const appWebSockets = {
    send: jest.fn().mockResolvedValue({ status: 'sent' })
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
    markLatest: jest.fn().mockResolvedValue(undefined),
    markDeleted: jest.fn().mockResolvedValue(undefined),
    staleReason: jest.fn().mockResolvedValue(null),
    claim: jest.fn().mockResolvedValue(true)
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
    queuedTo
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
    const deleted = [
      { drop_id: 'drop-1', wave_id: 'wave-1', drop_serial: 42 },
      { drop_id: 'drop-2', wave_id: 'wave-1', drop_serial: 43 }
    ];

    it('records the deleted drops before sending the delete frames', async () => {
      const h = harness({ online: recipients(2) });

      await h.notifier.notifyAboutDropDeletes(deleted, null, {});

      expect(h.ledger.markDeleted).toHaveBeenCalledWith(['drop-1', 'drop-2']);
      expect(h.ledger.markDeleted.mock.invocationCallOrder[0]).toBeLessThan(
        h.appWebSockets.send.mock.invocationCallOrder[0]
      );
      expect(h.appWebSockets.send).toHaveBeenCalledTimes(4);
    });

    it('records them for a caller inside a transaction too', async () => {
      const h = harness({ online: recipients(2) });

      await h.notifier.notifyAboutDropDeletes(deleted, null, {
        connection: {} as never
      });

      expect(h.ledger.markDeleted).toHaveBeenCalledTimes(1);
      expect(h.appWebSockets.send).toHaveBeenCalledTimes(4);
    });

    it('records nothing in a process that did not turn it on', async () => {
      const h = harness({ online: recipients(2), twoPhase: false });

      await h.notifier.notifyAboutDropDeletes(deleted, null, {});

      expect(h.ledger.markDeleted).not.toHaveBeenCalled();
      expect(h.appWebSockets.send).toHaveBeenCalledTimes(4);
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

      it('checks between batches and sends everything while the chunk is current', async () => {
        const worker = harness({ online: [] });

        await worker.notifier.deliverQueuedDropFrames(
          queuedJob({ recipients: manyRecipients(120) })
        );

        // On arrival, after the inputs were read, and before batches 2 and 3.
        expect(worker.ledger.staleReason).toHaveBeenCalledTimes(4);
        expect(worker.ledger.claim).toHaveBeenCalledTimes(1);
        expect(new Set(worker.sentTo()).size).toBe(120);
      });

      it.each(['superseded', 'deleted'] as const)(
        'stops at the next batch once the chunk is %s',
        async (reason) => {
          process.env.AWS_LAMBDA_FUNCTION_NAME = 'waveFanoutWorker';
          const stdout = jest
            .spyOn(process.stdout, 'write')
            .mockImplementation(() => true);
          const worker = harness({ online: [] });
          worker.ledger.staleReason
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(reason);

          await worker.notifier.deliverQueuedDropFrames(
            queuedJob({ recipients: manyRecipients(160) })
          );

          expect(worker.appWebSockets.send).toHaveBeenCalledTimes(100);
          const record = stdout.mock.calls
            .map(([line]) => JSON.parse(String(line)))
            .find((line) => line.event === 'WAVE_FANOUT');
          expect(record).toMatchObject({ skipped: reason, fanout_sent: 100 });
        }
      );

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
});
