import { performance } from 'node:perf_hooks';
import { ApiCompleteMultipartUploadResponse } from '@/api/generated/models/ApiCompleteMultipartUploadResponse';
import { ApiDropMediaStatus } from '@/api/generated/models/ApiDropMediaStatus';
import { getPublishedDropMediaMimeType } from '@/drops/drop-media-upload.config';
import { dropMediaUploadsDb } from '@/drops/drop-media-uploads.db';
import {
  DropMediaUploadEntity,
  DropMediaUploadStatus
} from '@/entities/IDropMediaUpload';
import { Logger } from '@/logging';
import { redactStoredText } from '@/provider-secret-redaction';
import { Time, Timer } from '@/time';

/**
 * How long image completion and the upload status read hold a processing
 * image for its outcome. Most images are processed within it, so the client
 * learns that its image is ready from the request it already made. After it
 * the response says processing, as before the hold, and the client asks
 * again. Far below the API Gateway (29 s) and Lambda (30 s) limits.
 */
export const MEDIA_READY_WAIT = Time.seconds(3);

/**
 * The pause between status reads while holding: at most 12 primary-key
 * reads in one hold.
 */
export const MEDIA_READY_WAIT_INTERVAL = Time.millis(250);

/** The request timer step that holds; slow request records show it. */
export const MEDIA_READY_WAIT_TIMER_KEY = 'mediaReadyWait';

const SETTLING_STATUSES: ReadonlySet<string> = new Set([
  DropMediaUploadStatus.COMPLETING,
  DropMediaUploadStatus.PROCESSING,
  DropMediaUploadStatus.SANITIZING
]);

/**
 * Completed by the client and not yet ready or failed. An upload still
 * uploading is not settling: the client has not completed it.
 */
export function isMediaUploadSettling(status: string): boolean {
  return SETTLING_STATUSES.has(status);
}

/** Ready or failed: the upload's state never changes again. */
export function isMediaUploadFinished(status: string): boolean {
  return (
    status === DropMediaUploadStatus.READY ||
    status === DropMediaUploadStatus.FAILED
  );
}

export function mapDropMediaStatus(status: string): ApiDropMediaStatus {
  switch (status) {
    case ApiDropMediaStatus.Uploading:
      return ApiDropMediaStatus.Uploading;
    case ApiDropMediaStatus.Processing:
    case DropMediaUploadStatus.COMPLETING:
    case DropMediaUploadStatus.SANITIZING:
      return ApiDropMediaStatus.Processing;
    case ApiDropMediaStatus.Failed:
      return ApiDropMediaStatus.Failed;
    case ApiDropMediaStatus.Ready:
    default:
      return ApiDropMediaStatus.Ready;
  }
}

/**
 * The status read's response for an upload. Completion returns the same
 * body when its hold sees the image ready or failed, so a client shows the
 * same media and the same error whichever request told it.
 */
export function toMediaUploadStatusResponse(
  upload: DropMediaUploadEntity
): ApiCompleteMultipartUploadResponse {
  return {
    media_url: upload.public_url,
    mime_type: getPublishedDropMediaMimeType(upload.declared_mime_type),
    media_upload_id: upload.id,
    media_status: mapDropMediaStatus(upload.status),
    media_error: redactStoredText(upload.error_reason)
  };
}

type UploadReader = (id: string) => Promise<DropMediaUploadEntity | null>;

/**
 * Holds a request for a completed image until the sanitizer marks it ready
 * or failed, up to MEDIA_READY_WAIT, by reading its status from the primary
 * every MEDIA_READY_WAIT_INTERVAL. It only reads: the upload's state
 * machine, sanitizer enqueue and budget stay with UploadMediaService and the
 * sanitizer. A failed read ends the hold with what is known, so the client
 * falls back to polling as before.
 */
export class MediaUploadReadyWait {
  private readonly logger = Logger.get(this.constructor.name);

  constructor(
    private readonly readUpload: UploadReader,
    private readonly waitMs: number = MEDIA_READY_WAIT.toMillis(),
    private readonly intervalMs: number = MEDIA_READY_WAIT_INTERVAL.toMillis(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      Time.millis(ms).sleep(),
    private readonly now: () => number = () => performance.now()
  ) {}

  /**
   * For the status read: an upload that is completing, processing or
   * sanitizing comes back once it is ready or failed, or after the wait in
   * the last state read. Any other upload comes back at once.
   */
  async untilSettled(
    upload: DropMediaUploadEntity,
    timer?: Timer
  ): Promise<DropMediaUploadEntity> {
    if (!isMediaUploadSettling(upload.status)) {
      return upload;
    }
    const latest = await Timer.timed(timer, MEDIA_READY_WAIT_TIMER_KEY, () =>
      this.readUntilSettled(upload.id)
    );
    return latest ?? upload;
  }

  /**
   * For completion: a response that says processing becomes the status
   * read's response once the image is ready or failed. If the wait ends
   * first, the response is returned unchanged.
   */
  async settleCompletion(
    response: ApiCompleteMultipartUploadResponse,
    timer?: Timer
  ): Promise<ApiCompleteMultipartUploadResponse> {
    const id = response.media_upload_id;
    if (!id || response.media_status !== ApiDropMediaStatus.Processing) {
      return response;
    }
    const latest = await Timer.timed(timer, MEDIA_READY_WAIT_TIMER_KEY, () =>
      this.readUntilSettled(id)
    );
    return latest && !isMediaUploadSettling(latest.status)
      ? toMediaUploadStatusResponse(latest)
      : response;
  }

  /** The last state read (null if none), settled or not. */
  private async readUntilSettled(
    id: string
  ): Promise<DropMediaUploadEntity | null> {
    const deadline = this.now() + this.waitMs;
    let latest: DropMediaUploadEntity | null = null;
    let remaining = this.waitMs;
    while (remaining > 0) {
      await this.sleep(Math.min(this.intervalMs, remaining));
      let upload: DropMediaUploadEntity | null;
      try {
        upload = await this.readUpload(id);
      } catch (error) {
        this.logger.warn(
          `Stopped waiting for media upload ${id}: ${error instanceof Error ? error.message : String(error)}`
        );
        return latest;
      }
      if (!upload) {
        return latest;
      }
      latest = upload;
      if (!isMediaUploadSettling(upload.status)) {
        return latest;
      }
      remaining = deadline - this.now();
    }
    return latest;
  }
}

export const mediaUploadReadyWait = new MediaUploadReadyWait((id) =>
  dropMediaUploadsDb.findByIdOnPrimary(id)
);
