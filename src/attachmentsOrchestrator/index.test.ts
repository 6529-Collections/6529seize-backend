import type { Context } from 'aws-lambda';
import { handler } from './index';
import { attachmentsOrchestratorService } from '@/attachments/attachments-orchestrator.service';

jest.mock('@/sentry.context', () => ({
  wrapLambdaHandler: (fn: unknown) => fn
}));
jest.mock('@/secrets', () => ({
  doInDbContext: (fn: () => Promise<void>) => fn()
}));
jest.mock('@/attachments/attachments-orchestrator.service', () => ({
  attachmentsOrchestratorService: {
    handleRetryMessage: jest.fn(),
    handleObjectCreated: jest.fn(),
    failOrphanedProcessing: jest.fn()
  }
}));
jest.mock('@/logging', () => ({
  Logger: { get: () => ({ error: jest.fn() }) }
}));

const service = jest.mocked(attachmentsOrchestratorService);

function invoke(event: unknown) {
  return (handler as (event: unknown, context: Context) => Promise<unknown>)(
    event,
    {} as Context
  );
}

function retryRecord(messageId: string) {
  return {
    messageId,
    body: JSON.stringify({
      attachment_id: 'attachment',
      original_bucket: 'bucket',
      original_key: 'key',
      upload_attempt: 0,
      scan_attempt: 0
    })
  };
}

describe('attachments orchestrator entry point', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    service.handleRetryMessage.mockResolvedValue(undefined);
    service.handleObjectCreated.mockResolvedValue(undefined);
    service.failOrphanedProcessing.mockResolvedValue(undefined);
  });

  it('sweeps orphaned claims after its own SQS records, failed ones included', async () => {
    service.handleRetryMessage
      .mockRejectedValueOnce(new Error('record failed'))
      .mockResolvedValueOnce(undefined);
    await expect(
      invoke({ Records: [retryRecord('first'), retryRecord('second')] })
    ).resolves.toEqual({ batchItemFailures: [{ itemIdentifier: 'first' }] });
    expect(service.failOrphanedProcessing).toHaveBeenCalledTimes(1);
    const sweptAt = service.failOrphanedProcessing.mock.invocationCallOrder[0];
    for (const order of service.handleRetryMessage.mock.invocationCallOrder)
      expect(order).toBeLessThan(sweptAt);
  });

  it('sweeps orphaned claims after an object-created event', async () => {
    await invoke({
      detail: {
        bucket: { name: 'bucket' },
        object: { key: 'staging/attachments/incoming/file.pdf' }
      }
    });
    expect(service.handleObjectCreated).toHaveBeenCalledTimes(1);
    expect(
      service.handleObjectCreated.mock.invocationCallOrder[0]
    ).toBeLessThan(service.failOrphanedProcessing.mock.invocationCallOrder[0]);
  });
});
