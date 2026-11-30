const mockEnqueueProcessing = jest.fn();
const mockS3Send = jest.fn();

jest.mock('@/attachments/attachments-processing-publisher', () => ({
  enqueueAttachmentProcessing: (...args: unknown[]) =>
    mockEnqueueProcessing(...args)
}));
jest.mock('@/attachments/attachments-orchestration-publisher', () => ({
  enqueueAttachmentOrchestrationRetry: jest.fn()
}));
jest.mock('@/attachments/attachments-s3-client', () => ({
  getAttachmentsS3: () => ({ send: mockS3Send })
}));

import { AttachmentsOrchestratorService } from '@/attachments/attachments-orchestrator.service';
import { AttachmentEntity, AttachmentStatus } from '@/entities/IAttachment';
import { Logger } from '@/logging';
import { Time } from '@/time';

describe('AttachmentsOrchestratorService processing claims', () => {
  const NOW = 1_800_000_000_000;

  beforeEach(() => {
    mockEnqueueProcessing.mockReset().mockResolvedValue(undefined);
    mockS3Send.mockReset();
    jest.spyOn(Time, 'currentMillis').mockReturnValue(NOW);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  function orchestrate(status: AttachmentStatus, updatedAgoMs: number) {
    const attachment = {
      id: 'attachment',
      status,
      updated_at: NOW - updatedAgoMs
    } as unknown as AttachmentEntity;
    const db = {
      findAttachmentById: jest.fn().mockResolvedValue(attachment),
      transitionAttachmentStatus: jest.fn()
    };
    const service = new AttachmentsOrchestratorService(
      db as never,
      {
        notifyStatusTransition: jest.fn()
      } as never
    );
    return {
      db,
      run: () =>
        service.handleRetryMessage({
          attachmentId: 'attachment',
          originalBucket: 'bucket',
          originalKey: 'key',
          uploadAttempt: 0,
          scanAttempt: 0
        })
    };
  }

  it('leaves a claim younger than the processor timeout to its processor', async () => {
    const o = orchestrate(
      AttachmentStatus.PROCESSING,
      Time.seconds(600).toMillis()
    );
    await o.run();
    expect(mockEnqueueProcessing).not.toHaveBeenCalled();
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(o.db.transitionAttachmentStatus).not.toHaveBeenCalled();
  });

  it('requeues a claim that outlived the processor timeout for the processor to take back', async () => {
    const o = orchestrate(
      AttachmentStatus.PROCESSING,
      Time.seconds(915).toMillis()
    );
    await o.run();
    expect(mockEnqueueProcessing).toHaveBeenCalledWith('attachment');
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(o.db.transitionAttachmentStatus).not.toHaveBeenCalled();
  });

  it.each([
    AttachmentStatus.READY,
    AttachmentStatus.BLOCKED,
    AttachmentStatus.FAILED
  ])('leaves a %s attachment alone however old', async (status) => {
    const o = orchestrate(status, Time.days(1).toMillis());
    await o.run();
    expect(mockEnqueueProcessing).not.toHaveBeenCalled();
    expect(mockS3Send).not.toHaveBeenCalled();
  });
});
