import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getAttachmentsS3 } from '@/attachments/attachments-s3-client';
import { attachmentsDb, AttachmentsDb } from '@/attachments/attachments.db';
import {
  AttachmentEntity,
  AttachmentKind,
  AttachmentStatus
} from '@/entities/IAttachment';
import {
  ipfsFileUploader,
  IpfsFileUploader
} from '@/attachments/ipfs-file-uploader';
import {
  attachmentsStatusNotifier,
  AttachmentsStatusNotifier
} from '@/attachments/attachments-status-notifier';
import { Logger } from '@/logging';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { TextDecoder } from 'node:util';
import { fileTypeFromBuffer } from 'file-type-esm/core';
import {
  MAX_PDF_BYTES,
  PdfContentViolationError
} from '@/attachments/pdf-content-validator';
import { validatePdfInWorker } from '@/attachments/pdf-validation-runner';
import {
  getFileExtension,
  slugifyBaseName
} from '@/api/media/sanitize-file-name';
import { Time } from '@/time';
import { MAX_CSV_BYTES } from '@/attachments/attachment-limits';
import {
  ABANDONED_PROCESSING_CLAIM_MS,
  ABANDONED_PROCESSING_FAILURE,
  abandonedProcessingClaimBefore,
  attachmentsProcessingMaxReceiveCount,
  LAST_ABANDONED_CLAIM_RETAKE_DELIVERY
} from '@/attachments/attachments-processing-claim';
import { awaitAbandonedClaim } from '@/sqs-delivery-claims';

const csvParser = require('csv-parser');

const MAX_CSV_ROWS = 100_000;
const MAX_CSV_COLUMNS = 256;
const MAX_CSV_CELL_LENGTH = 256 * 1024;
const MAX_CSV_LINE_LENGTH = 1024 * 1024;
const DANGEROUS_CSV_PREFIX =
  /^[\uFEFF\s]*[=+\-@\t\r\n\uFF1D\uFF0B\uFF0D\uFF20]/;

function formatByteLimit(byteLimit: number): string {
  return byteLimit.toLocaleString();
}

// file-type matches the five bytes DRACO alone. A CSV column can have
// that name. A Draco header must contain a binary geometry type (0 or 1).
// Admit only a literal first column followed by a comma and strict text.
// The usual CSV parser and all row, cell and output checks still apply.
function hasDracoCsvColumn(bytes: Buffer): boolean {
  if (!bytes.subarray(0, 6).equals(Buffer.from('DRACO,')) || !isUtf8(bytes)) {
    return false;
  }
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === 9 || byte === 10 || byte === 13) continue;
    if (byte < 32 || byte === 127) return false;
    // The C1 control characters in UTF-8.
    if (byte === 0xc2 && bytes[i + 1] <= 0x9f) return false;
  }
  return true;
}

class ContentViolationError extends Error {}

export class AttachmentsProcessingService {
  private readonly logger = Logger.get(this.constructor.name);

  constructor(
    private readonly attachmentsDb: AttachmentsDb,
    private readonly ipfsUploader: IpfsFileUploader,
    private readonly statusNotifier: AttachmentsStatusNotifier
  ) {}

  /**
   * `approximateReceiveCount` is the SQS delivery number: the last delivery
   * records a failure instead of leaving the attachment to be retried.
   */
  public async processAttachment(
    attachmentId: string,
    approximateReceiveCount = 1
  ): Promise<void> {
    const attachment =
      await this.attachmentsDb.findAttachmentById(attachmentId);
    if (!attachment) {
      throw new Error(`Attachment ${attachmentId} not found`);
    }
    if (!attachment.original_bucket || !attachment.original_key) {
      throw new Error(`Attachment ${attachmentId} is missing original storage`);
    }
    if (!(await this.claimForProcessing(attachment, approximateReceiveCount)))
      return;
    const lastDelivery =
      approximateReceiveCount >= attachmentsProcessingMaxReceiveCount();

    try {
      const fileBuffer = await this.downloadFromS3(attachment);
      const detectedMime = await this.detectMimeType(fileBuffer, attachment);

      let finalBuffer: Buffer;
      let finalMimeType: string;
      if (attachment.kind === AttachmentKind.PDF) {
        finalBuffer = await this.validatePdf(fileBuffer);
        finalMimeType = 'application/pdf';
      } else {
        finalBuffer = await this.createSafeCsv(fileBuffer);
        finalMimeType = 'text/csv';
      }
      const sha256 = createHash('sha256').update(finalBuffer).digest('hex');
      const sizeBytes = finalBuffer.byteLength;

      const publishedFileName = this.getPublishedFileName({
        originalFileName: attachment.original_file_name,
        attachmentKind: attachment.kind
      });
      const metadata = this.buildPublicMetadata({
        attachment,
        publishedFileName,
        detectedMime,
        finalMimeType,
        sha256,
        sizeBytes
      });
      const upload = await this.ipfsUploader.uploadDirectory({
        files: [
          {
            fileName: publishedFileName,
            fileBuffer: finalBuffer,
            contentType: finalMimeType
          },
          {
            fileName: 'metadata.json',
            fileBuffer: Buffer.from(JSON.stringify(metadata, null, 2), 'utf8'),
            contentType: 'application/json'
          }
        ]
      });

      const readyPatch = {
        detected_mime: detectedMime,
        size_bytes: sizeBytes,
        sha256,
        verdict: 'VALIDATED_FOR_PUBLIC_IPFS',
        ipfs_cid: upload.cid,
        ipfs_url: upload.files[publishedFileName] ?? upload.url,
        status: AttachmentStatus.READY,
        error_reason: null,
        updated_at: Time.currentMillis()
      };
      await this.attachmentsDb.updateAttachment({
        id: attachment.id,
        patch: readyPatch
      });
      await this.statusNotifier.notifyStatusTransition({
        ...attachment,
        ...readyPatch
      });
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : 'Attachment processing failed';
      this.logger.error(
        `Attachment processing failed ${attachmentId}: ${reason}`
      );
      const status = this.failureStatus(error, lastDelivery);
      const failedAt = Time.currentMillis();
      const failurePatch = {
        error_reason: reason,
        ...(status === AttachmentStatus.FAILED
          ? { verdict: 'PROCESSING_FAILED' }
          : {})
      };
      // Only from this claim: a READY write that committed before its call
      // failed (or a failed notification after it) must stay READY.
      const recorded = await this.attachmentsDb.transitionAttachmentStatus({
        id: attachment.id,
        fromStatus: AttachmentStatus.PROCESSING,
        toStatus: status,
        updatedAt: failedAt,
        patch: failurePatch
      });
      if (recorded) {
        await this.statusNotifier.notifyStatusTransition({
          ...attachment,
          ...failurePatch,
          status,
          updated_at: failedAt
        });
      }
      throw error;
    }
  }

  /**
   * Claim a verifying attachment, or take back one whose PROCESSING claim
   * belongs to an invocation that ran out of memory or time (it can record no
   * outcome itself). Conditional updates let only one delivery win. A recent
   * claim may still be running, so the delivery is retried later rather than
   * dropped; the very last delivery, which SQS will not retry, waits briefly
   * for a claim that is about to qualify. An abandoned claim is taken back
   * only up to the second delivery; later (and on the last two deliveries)
   * it fails the attachment instead of being processed again.
   */
  private async claimForProcessing(
    attachment: AttachmentEntity,
    approximateReceiveCount: number
  ): Promise<boolean> {
    const now = Time.currentMillis();
    if (attachment.status === AttachmentStatus.VERIFYING) {
      const claimed = await this.attachmentsDb.transitionAttachmentStatus({
        id: attachment.id,
        fromStatus: AttachmentStatus.VERIFYING,
        toStatus: AttachmentStatus.PROCESSING,
        updatedAt: now
      });
      if (!claimed) {
        this.logger.info(
          `Skipping attachment ${attachment.id} processing because another worker claimed it`
        );
        return false;
      }
      await this.statusNotifier.notifyStatusTransition({
        ...attachment,
        status: AttachmentStatus.PROCESSING,
        updated_at: now
      });
      return true;
    }
    if (attachment.status !== AttachmentStatus.PROCESSING) {
      this.logger.info(
        `Skipping attachment ${attachment.id} processing because status is ${attachment.status}`
      );
      return false;
    }
    const maxReceiveCount = attachmentsProcessingMaxReceiveCount();
    const claim = await awaitAbandonedClaim({
      claimedAt: Number(attachment.updated_at),
      abandonAfterMs: ABANDONED_PROCESSING_CLAIM_MS,
      lastDelivery: approximateReceiveCount >= maxReceiveCount
    });
    if (!claim.abandoned) {
      throw new Error(`Attachment ${attachment.id} is already processing`);
    }
    const abandonedBefore = abandonedProcessingClaimBefore(claim.now);
    if (
      approximateReceiveCount > LAST_ABANDONED_CLAIM_RETAKE_DELIVERY ||
      approximateReceiveCount >= maxReceiveCount - 1
    ) {
      await this.failAbandonedProcessing(
        attachment,
        abandonedBefore,
        claim.now
      );
      return false;
    }
    const retaken = await this.attachmentsDb.transitionAttachmentStatus({
      id: attachment.id,
      fromStatus: AttachmentStatus.PROCESSING,
      toStatus: AttachmentStatus.PROCESSING,
      updatedAt: claim.now,
      updatedBefore: abandonedBefore
    });
    if (retaken) {
      this.logger.warn(
        `Retrying attachment ${attachment.id}: an earlier attempt stopped without finishing`
      );
    }
    return retaken;
  }

  private async failAbandonedProcessing(
    attachment: AttachmentEntity,
    abandonedBefore: number,
    now: number
  ): Promise<void> {
    const patch = { ...ABANDONED_PROCESSING_FAILURE };
    const failed = await this.attachmentsDb.transitionAttachmentStatus({
      id: attachment.id,
      fromStatus: AttachmentStatus.PROCESSING,
      toStatus: AttachmentStatus.FAILED,
      updatedAt: now,
      updatedBefore: abandonedBefore,
      patch
    });
    if (!failed) return;
    this.logger.error(
      `Attachment ${attachment.id} failed: an earlier attempt stopped without finishing`
    );
    await this.statusNotifier.notifyStatusTransition({
      ...attachment,
      ...patch,
      status: AttachmentStatus.FAILED,
      updated_at: now
    });
  }

  private failureStatus(
    error: unknown,
    lastDelivery: boolean
  ): AttachmentStatus {
    if (this.isContentViolationError(error)) return AttachmentStatus.BLOCKED;
    return lastDelivery ? AttachmentStatus.FAILED : AttachmentStatus.VERIFYING;
  }

  private async downloadFromS3(attachment: AttachmentEntity): Promise<Buffer> {
    const bucket = attachment.original_bucket!;
    const key = attachment.original_key!;
    const maxBytes = this.getMaxBytes(attachment.kind);
    const response = await getAttachmentsS3().send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key
      })
    );
    if (!response.Body) {
      throw new Error(`Attachment object ${bucket}/${key} has no body`);
    }
    if (
      typeof response.ContentLength === 'number' &&
      response.ContentLength > maxBytes
    ) {
      throw new ContentViolationError(
        `${attachment.kind} exceeds the ${formatByteLimit(maxBytes)} byte limit`
      );
    }
    const chunks: Buffer[] = [];
    let bytesRead = 0;
    for await (const chunk of response.Body as any) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytesRead += buffer.byteLength;
      if (bytesRead > maxBytes) {
        throw new ContentViolationError(
          `${attachment.kind} exceeds the ${formatByteLimit(maxBytes)} byte limit`
        );
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks);
  }

  private async detectMimeType(
    fileBuffer: Buffer,
    attachment: AttachmentEntity
  ): Promise<string> {
    if (attachment.kind === AttachmentKind.PDF) {
      if (!fileBuffer.slice(0, 5).equals(Buffer.from('%PDF-'))) {
        throw new ContentViolationError(
          'Uploaded file does not have a valid PDF signature'
        );
      }
      return 'application/pdf';
    }

    const detected = await fileTypeFromBuffer(fileBuffer);
    if (
      detected?.mime === 'application/vnd.google.draco' &&
      hasDracoCsvColumn(fileBuffer)
    ) {
      return 'text/csv';
    }
    if (detected?.mime) {
      throw new ContentViolationError(
        `CSV attachment appears to be binary (${detected.mime})`
      );
    }
    return 'text/csv';
  }

  private async validatePdf(fileBuffer: Buffer): Promise<Buffer> {
    return (await validatePdfInWorker(fileBuffer)).displayBytes;
  }

  private async createSafeCsv(fileBuffer: Buffer): Promise<Buffer> {
    const sizeBytes = fileBuffer.byteLength;
    if (sizeBytes > MAX_CSV_BYTES) {
      throw new ContentViolationError(
        `CSV exceeds the ${formatByteLimit(MAX_CSV_BYTES)} byte limit`
      );
    }
    return await this.serializeSafeCsvRows(fileBuffer);
  }

  private async serializeSafeCsvRows(fileBuffer: Buffer): Promise<Buffer> {
    return await new Promise<Buffer>((resolve, reject) => {
      const outputChunks: Buffer[] = [];
      let rowCount = 0;

      Readable.from([fileBuffer])
        .pipe(this.createCsvInputValidator())
        .pipe(csvParser({ headers: false, maxRowBytes: MAX_CSV_LINE_LENGTH }))
        .on('data', (row: Record<string, string>) => {
          rowCount++;
          if (rowCount > MAX_CSV_ROWS) {
            reject(
              new ContentViolationError(
                `CSV exceeds the ${MAX_CSV_ROWS} row limit`
              )
            );
            return;
          }
          const cells = Object.keys(row)
            .sort((a, b) => Number(a) - Number(b))
            .map((key) => row[key] ?? '');
          if (cells.length > MAX_CSV_COLUMNS) {
            reject(
              new ContentViolationError(
                `CSV exceeds the ${MAX_CSV_COLUMNS} column limit`
              )
            );
            return;
          }
          if (cells.some((cell) => cell.length > MAX_CSV_CELL_LENGTH)) {
            reject(
              new ContentViolationError(
                `CSV contains a cell longer than ${MAX_CSV_CELL_LENGTH.toLocaleString()} characters`
              )
            );
            return;
          }
          outputChunks.push(
            Buffer.from(
              `${cells.map((cell) => this.serializeSafeCsvCell(cell)).join(',')}\n`,
              'utf8'
            )
          );
        })
        .on('error', (error: Error) => {
          if (error.message.includes('Row exceeds the maximum size')) {
            reject(
              new ContentViolationError('CSV contains an excessively long line')
            );
            return;
          }
          reject(error);
        })
        .on('end', () => {
          if (outputChunks.length === 0) {
            resolve(Buffer.alloc(0));
            return;
          }
          outputChunks[outputChunks.length - 1] = Buffer.from(
            outputChunks[outputChunks.length - 1].toString('utf8').slice(0, -1),
            'utf8'
          );
          resolve(Buffer.concat(outputChunks));
        });
    });
  }

  private createCsvInputValidator(): Transform {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    return new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        if (chunk.includes(0)) {
          callback(new ContentViolationError('CSV contains NUL bytes'));
          return;
        }
        try {
          decoder.decode(chunk, { stream: true });
          callback(null, chunk);
        } catch {
          callback(new ContentViolationError('CSV must be valid UTF-8'));
        }
      },
      flush(callback) {
        try {
          decoder.decode();
          callback();
        } catch {
          callback(new ContentViolationError('CSV must be valid UTF-8'));
        }
      }
    });
  }

  private serializeSafeCsvCell(value: string): string {
    const cleaned = value
      .replace(/\0/g, '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n');
    const safe = DANGEROUS_CSV_PREFIX.test(cleaned) ? `\t${cleaned}` : cleaned;
    return `"${safe.replace(/"/g, '""')}"`;
  }

  private getMaxBytes(attachmentKind: AttachmentKind): number {
    return attachmentKind === AttachmentKind.PDF
      ? MAX_PDF_BYTES
      : MAX_CSV_BYTES;
  }

  private isContentViolationError(error: unknown): boolean {
    return (
      error instanceof ContentViolationError ||
      error instanceof PdfContentViolationError
    );
  }

  private getPublishedFileName({
    originalFileName,
    attachmentKind
  }: {
    originalFileName: string;
    attachmentKind: AttachmentKind;
  }): string {
    const extension = attachmentKind === AttachmentKind.PDF ? '.pdf' : '.csv';
    const baseName = originalFileName.slice(
      0,
      originalFileName.length - getFileExtension(originalFileName).length
    );
    const slug = slugifyBaseName(baseName) || 'file';
    return `${slug}${extension}`;
  }

  private buildPublicMetadata({
    attachment,
    publishedFileName,
    detectedMime,
    finalMimeType,
    sha256,
    sizeBytes
  }: {
    attachment: AttachmentEntity;
    publishedFileName: string;
    detectedMime: string;
    finalMimeType: string;
    sha256: string;
    sizeBytes: number;
  }) {
    return {
      attachment_id: attachment.id,
      owner_profile_id: attachment.owner_profile_id,
      created_at: attachment.created_at,
      kind: attachment.kind,
      original_file_name: attachment.original_file_name,
      published_file_name: publishedFileName,
      declared_mime: attachment.declared_mime,
      detected_mime: detectedMime,
      published_mime: finalMimeType,
      sha256,
      size_bytes: sizeBytes,
      verdict: 'VALIDATED_FOR_PUBLIC_IPFS'
    };
  }
}

export const attachmentsProcessingService = new AttachmentsProcessingService(
  attachmentsDb,
  ipfsFileUploader,
  attachmentsStatusNotifier
);
