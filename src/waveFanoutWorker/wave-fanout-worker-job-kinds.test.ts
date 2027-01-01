const mockInitialize = jest.fn().mockResolvedValue(undefined);
jest.mock('@/env', () => ({
  ...jest.requireActual('@/env'),
  prepEnvironment: mockInitialize
}));
jest.mock('@/db-api', () => ({
  ...jest.requireActual('@/db-api'),
  connect: mockInitialize
}));
jest.mock('@/redis', () => ({
  ...jest.requireActual('@/redis'),
  initRedis: mockInitialize
}));
jest.mock('@/sentry.context', () => ({
  wrapLambdaHandler: (handler: unknown) => handler
}));

import type { SQSEvent } from 'aws-lambda';
import { wsListenersNotifier } from '@/api/ws/ws-listeners-notifier';
import { WsMessageType } from '@/api/ws/ws-message';
import {
  buildDropDeleteJobs,
  buildDropFramesJobs,
  WaveFanoutJob
} from '@/ws-delivery/wave-fanout-job';
import { handler } from './index';

const recipients = [{ c: 'connection-1', p: 'profile-1', e: 4102444800 }];

const deliver = (job: WaveFanoutJob) =>
  (handler as (event: SQSEvent, context: never) => Promise<unknown>)(
    {
      Records: [
        {
          messageId: 'message-1',
          body: JSON.stringify(job),
          attributes: { ApproximateReceiveCount: '1' }
        }
      ]
    } as never,
    {} as never
  );

/**
 * The API queues these bodies and the worker entry point must have a
 * handler for each kind: a kind without one is retried and dead-lettered.
 */
describe('waveFanoutWorker job kinds', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('hands a drop_frames body to the drop frames delivery', async () => {
    const deliverFrames = jest
      .spyOn(wsListenersNotifier, 'deliverQueuedDropFrames')
      .mockResolvedValue(undefined);
    const [job] = buildDropFramesJobs(
      {
        update_type: WsMessageType.DROP_UPDATE,
        fanout_id: 'fanout-1',
        server_received_at: null,
        enqueued_at: Date.now(),
        drop: { id: 'drop-1' } as never,
        hidden_drop_ids: [],
        author_ids_by_drop_id: []
      },
      recipients,
      10
    ).jobs;

    await expect(deliver(job)).resolves.toEqual({ batchItemFailures: [] });

    expect(deliverFrames).toHaveBeenCalledWith(job);
  });

  it('hands a drop_delete body to the drop delete delivery', async () => {
    const deliverDelete = jest
      .spyOn(wsListenersNotifier, 'deliverQueuedDropDelete')
      .mockResolvedValue(undefined);
    const deliverFrames = jest
      .spyOn(wsListenersNotifier, 'deliverQueuedDropFrames')
      .mockResolvedValue(undefined);
    const [job] = buildDropDeleteJobs(
      {
        fanout_id: 'fanout-2',
        server_received_at: null,
        enqueued_at: Date.now(),
        drop: { drop_id: 'drop-1', wave_id: 'wave-1', drop_serial: 42 }
      },
      recipients,
      10
    ).jobs;

    await expect(deliver(job)).resolves.toEqual({ batchItemFailures: [] });

    expect(deliverDelete).toHaveBeenCalledWith(job);
    expect(deliverFrames).not.toHaveBeenCalled();
  });

  it('reports a malformed drop_delete body back to the queue', async () => {
    const deliverDelete = jest
      .spyOn(wsListenersNotifier, 'deliverQueuedDropDelete')
      .mockResolvedValue(undefined);

    await expect(
      deliver({ v: 1, kind: 'drop_delete' } as never)
    ).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: 'message-1' }]
    });

    expect(deliverDelete).not.toHaveBeenCalled();
  });
});
