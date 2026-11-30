import { GetObjectTaggingCommand } from '@aws-sdk/client-s3';
import { attachmentsDb, AttachmentsDb } from '@/attachments/attachments.db';
import { enqueueAttachmentOrchestrationRetry } from '@/attachments/attachments-orchestration-publisher';
import { enqueueAttachmentProcessing } from '@/attachments/attachments-processing-publisher';
import {
  attachmentsStatusNotifier,
  AttachmentsStatusNotifier
} from '@/attachments/attachments-status-notifier';
import { AttachmentEntity, AttachmentStatus } from '@/entities/IAttachment';
import { Logger } from '@/logging';
import { getAttachmentsS3 } from '@/attachments/attachments-s3-client';
import {
  ABANDONED_PROCESSING_FAILURE,
  abandonedProcessingClaimBefore,
  orphanedProcessingClaimMs
} from '@/attachments/attachments-processing-claim';
import { Time } from '@/time';

const GUARDDUTY_STATUS_TAG = 'GuardDutyMalwareScanStatus';
const MAX_GUARDDUTY_POLL_ATTEMPTS = 20;
/** Orphaned claims failed per invocation, so the sweep stays cheap. */
export const ORPHANED_PROCESSING_SWEEP_LIMIT = 5;

type FinalGuardDutyStatus =
  | 'NO_THREATS_FOUND'
  | 'THREATS_FOUND'
  | 'UNSUPPORTED'
  | 'ACCESS_DENIED'
  | 'FAILED';

type OrchestrationRequest = {
  attachmentId?: string;
  originalBucket: string;
  originalKey: string;
  lookupAttempt: number;
  uploadAttempt: number;
  scanAttempt: number;
};

export class AttachmentsOrchestratorService {
  private readonly logger = Logger.get(this.constructor.name);
  /** Attachments this invocation requeued, which its sweep must leave alone. */
  private readonly requeuedThisInvocation = new Set<string>();

  constructor(
    private readonly attachmentsDb: AttachmentsDb,
    private readonly statusNotifier: AttachmentsStatusNotifier
  ) {}

  public async handleObjectCreated({
    originalBucket,
    originalKey
  }: {
    originalBucket: string;
    originalKey: string;
  }): Promise<void> {
    await this.orchestrate({
      originalBucket,
      originalKey,
      lookupAttempt: 0,
      uploadAttempt: 0,
      scanAttempt: 0
    });
  }

  public async handleRetryMessage({
    attachmentId,
    originalBucket,
    originalKey,
    lookupAttempt = 0,
    uploadAttempt,
    scanAttempt
  }: {
    attachmentId: string;
    originalBucket: string;
    originalKey: string;
    lookupAttempt?: number;
    uploadAttempt: number;
    scanAttempt: number;
  }): Promise<void> {
    await this.orchestrate({
      attachmentId,
      originalBucket,
      originalKey,
      lookupAttempt,
      uploadAttempt,
      scanAttempt
    });
  }

  private async orchestrate(request: OrchestrationRequest): Promise<void> {
    const attachment = await this.findAttachment(request);

    if (!attachment) {
      await this.handleMissingAttachment(request);
      return;
    }

    if (attachment.status === AttachmentStatus.PROCESSING) {
      await this.requeueAbandonedProcessing(attachment);
      return;
    }

    if (this.isFinal(attachment.status)) {
      return;
    }

    if (attachment.status === AttachmentStatus.UPLOADING) {
      await this.handleUploadingAttachment(attachment, request);
      return;
    }

    const guardDutyStatus = await this.getGuardDutyStatus(request);

    if (!guardDutyStatus) {
      await this.handleMissingGuardDutyStatus(attachment, request);
      return;
    }

    if (guardDutyStatus === 'NO_THREATS_FOUND') {
      await this.enqueueCleanAttachment(attachment, guardDutyStatus);
      return;
    }

    if (this.isBlockingGuardDutyStatus(guardDutyStatus)) {
      await this.transitionAndNotify({
        attachment,
        toStatus: AttachmentStatus.BLOCKED,
        patch: {
          guardduty_status: guardDutyStatus,
          verdict: `MALWARE_SCAN_${guardDutyStatus}`,
          error_reason: `GuardDuty blocked attachment (${guardDutyStatus})`
        }
      });
      return;
    }

    await this.transitionAndNotify({
      attachment,
      toStatus: AttachmentStatus.FAILED,
      patch: {
        guardduty_status: guardDutyStatus,
        verdict: `MALWARE_SCAN_${guardDutyStatus}`,
        error_reason: `GuardDuty scan failed (${guardDutyStatus})`
      }
    });
  }

  /**
   * A processor that crashes on its last delivery leaves its claim with no
   * message to finish it. Each invocation, after its own work, fails a few
   * claims untouched for at least a day (see orphanedProcessingClaimMs), so
   * such an attachment ends at the next orchestration event from anyone,
   * skipping any this invocation requeued. It never throws: the invocation's
   * own result does not depend on it.
   */
  public async failOrphanedProcessing(): Promise<void> {
    try {
      const orphanedBefore = Time.currentMillis() - orphanedProcessingClaimMs();
      const orphans = (
        await this.attachmentsDb.findProcessingAttachmentsUpdatedBefore({
          updatedBefore: orphanedBefore,
          limit: ORPHANED_PROCESSING_SWEEP_LIMIT
        })
      ).filter(({ id }) => !this.requeuedThisInvocation.has(id));
      for (const attachment of orphans) {
        await this.transitionAndNotify({
          attachment,
          fromStatus: AttachmentStatus.PROCESSING,
          toStatus: AttachmentStatus.FAILED,
          updatedBefore: orphanedBefore,
          patch: { ...ABANDONED_PROCESSING_FAILURE }
        });
      }
      if (orphans.length)
        this.logger.warn(
          `Failed ${orphans.length} attachment(s) whose processing never finished`
        );
    } catch (error) {
      this.logger.error('Orphaned attachment processing sweep failed', error);
    } finally {
      this.requeuedThisInvocation.clear();
    }
  }

  private async findAttachment({
    attachmentId,
    originalBucket,
    originalKey
  }: OrchestrationRequest): Promise<AttachmentEntity | null> {
    return attachmentId
      ? await this.attachmentsDb.findAttachmentById(attachmentId)
      : await this.attachmentsDb.findAttachmentByOriginalLocation({
          originalBucket,
          originalKey
        });
  }

  private async handleMissingAttachment({
    attachmentId,
    originalBucket,
    originalKey,
    lookupAttempt,
    uploadAttempt,
    scanAttempt
  }: OrchestrationRequest): Promise<void> {
    if (lookupAttempt >= MAX_GUARDDUTY_POLL_ATTEMPTS) {
      throw new Error(
        `Attachment row not found for ${originalBucket}/${originalKey} after ${lookupAttempt} attempts`
      );
    }
    await enqueueAttachmentOrchestrationRetry({
      attachmentId: attachmentId ?? '',
      originalBucket,
      originalKey,
      lookupAttempt: lookupAttempt + 1,
      uploadAttempt,
      scanAttempt,
      delaySeconds: this.getRetryDelaySeconds(lookupAttempt)
    });
  }

  private isFinal(status: AttachmentStatus): boolean {
    return [
      AttachmentStatus.READY,
      AttachmentStatus.BLOCKED,
      AttachmentStatus.FAILED
    ].includes(status);
  }

  /**
   * A PROCESSING claim belongs to a running processor until the processor's
   * timeout has ended its invocation. After that the processing message may
   * be gone, so send another, then release the claim back to VERIFYING with
   * a conditional update: the processor claims it as usual, and no sweep
   * (which fails only old PROCESSING rows) can fail what was just requeued.
   * If the release loses a race, this invocation's sweep still skips it.
   */
  private async requeueAbandonedProcessing(
    attachment: AttachmentEntity
  ): Promise<void> {
    const now = Time.currentMillis();
    const abandonedBefore = abandonedProcessingClaimBefore(now);
    if (Number(attachment.updated_at) >= abandonedBefore) return;
    this.logger.warn(
      `Requeueing attachment ${attachment.id}: its processing claim outlived the processor timeout`
    );
    await enqueueAttachmentProcessing(attachment.id);
    this.requeuedThisInvocation.add(attachment.id);
    const released = await this.attachmentsDb.transitionAttachmentStatus({
      id: attachment.id,
      fromStatus: AttachmentStatus.PROCESSING,
      toStatus: AttachmentStatus.VERIFYING,
      updatedAt: now,
      updatedBefore: abandonedBefore
    });
    if (released)
      await this.statusNotifier.notifyStatusTransition({
        ...attachment,
        status: AttachmentStatus.VERIFYING,
        updated_at: now
      });
  }

  private async handleUploadingAttachment(
    attachment: AttachmentEntity,
    request: OrchestrationRequest
  ): Promise<void> {
    if (request.uploadAttempt >= MAX_GUARDDUTY_POLL_ATTEMPTS) {
      await this.transitionAndNotify({
        attachment,
        fromStatus: AttachmentStatus.UPLOADING,
        toStatus: AttachmentStatus.FAILED,
        patch: {
          verdict: 'UPLOAD_COMPLETION_TIMEOUT',
          error_reason: 'Attachment completion did not finalize in time'
        }
      });
      return;
    }
    await enqueueAttachmentOrchestrationRetry({
      attachmentId: attachment.id,
      originalBucket: request.originalBucket,
      originalKey: request.originalKey,
      lookupAttempt: request.lookupAttempt,
      uploadAttempt: request.uploadAttempt + 1,
      scanAttempt: request.scanAttempt,
      delaySeconds: this.getRetryDelaySeconds(request.uploadAttempt)
    });
  }

  private async handleMissingGuardDutyStatus(
    attachment: AttachmentEntity,
    request: OrchestrationRequest
  ): Promise<void> {
    if (request.scanAttempt >= MAX_GUARDDUTY_POLL_ATTEMPTS) {
      await this.transitionAndNotify({
        attachment,
        toStatus: AttachmentStatus.FAILED,
        patch: {
          verdict: 'MALWARE_SCAN_TIMEOUT',
          error_reason: 'GuardDuty scan result was not available in time'
        }
      });
      return;
    }
    await enqueueAttachmentOrchestrationRetry({
      attachmentId: attachment.id,
      originalBucket: request.originalBucket,
      originalKey: request.originalKey,
      lookupAttempt: request.lookupAttempt,
      uploadAttempt: request.uploadAttempt,
      scanAttempt: request.scanAttempt + 1,
      delaySeconds: this.getRetryDelaySeconds(request.scanAttempt)
    });
  }

  private async enqueueCleanAttachment(
    attachment: AttachmentEntity,
    guardDutyStatus: FinalGuardDutyStatus
  ): Promise<void> {
    const updatedAt = Time.currentMillis();
    const transitioned = await this.attachmentsDb.transitionAttachmentStatus({
      id: attachment.id,
      fromStatus: AttachmentStatus.VERIFYING,
      toStatus: AttachmentStatus.VERIFYING,
      updatedAt,
      patch: {
        guardduty_status: guardDutyStatus,
        error_reason: null
      }
    });
    if (transitioned) {
      await enqueueAttachmentProcessing(attachment.id);
    }
  }

  private isBlockingGuardDutyStatus(status: FinalGuardDutyStatus): boolean {
    return status === 'THREATS_FOUND' || status === 'UNSUPPORTED';
  }

  private async transitionAndNotify({
    attachment,
    fromStatus = AttachmentStatus.VERIFYING,
    toStatus,
    updatedBefore,
    patch
  }: {
    attachment: AttachmentEntity;
    fromStatus?: AttachmentStatus;
    toStatus: AttachmentStatus;
    updatedBefore?: number;
    patch: {
      guardduty_status?: FinalGuardDutyStatus;
      verdict: string;
      error_reason: string;
    };
  }): Promise<void> {
    const updatedAt = Time.currentMillis();
    const transitioned = await this.attachmentsDb.transitionAttachmentStatus({
      id: attachment.id,
      fromStatus,
      toStatus,
      updatedAt,
      updatedBefore,
      patch
    });
    if (!transitioned) {
      return;
    }
    await this.statusNotifier.notifyStatusTransition({
      ...attachment,
      ...patch,
      status: toStatus,
      updated_at: updatedAt
    });
  }

  private async getGuardDutyStatus({
    originalBucket,
    originalKey
  }: {
    originalBucket: string;
    originalKey: string;
  }): Promise<FinalGuardDutyStatus | null> {
    const response = await getAttachmentsS3().send(
      new GetObjectTaggingCommand({
        Bucket: originalBucket,
        Key: originalKey
      })
    );
    const tag = response.TagSet?.find((it) => it.Key === GUARDDUTY_STATUS_TAG);
    const value =
      typeof tag?.Value === 'string' && tag.Value.trim()
        ? tag.Value.trim()
        : '';
    if (!value) {
      return null;
    }
    if (
      value === 'NO_THREATS_FOUND' ||
      value === 'THREATS_FOUND' ||
      value === 'UNSUPPORTED' ||
      value === 'ACCESS_DENIED' ||
      value === 'FAILED'
    ) {
      return value;
    }
    this.logger.info(`Ignoring non-final GuardDuty status ${value}`);
    return null;
  }

  private getRetryDelaySeconds(attempt: number): number {
    return Math.min(30 * Math.max(1, attempt + 1), 300);
  }
}

export const attachmentsOrchestratorService =
  new AttachmentsOrchestratorService(attachmentsDb, attachmentsStatusNotifier);
