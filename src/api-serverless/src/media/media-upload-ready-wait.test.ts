import * as fc from 'fast-check';
import { ApiCompleteMultipartUploadResponse } from '@/api/generated/models/ApiCompleteMultipartUploadResponse';
import { ApiDropMediaStatus } from '@/api/generated/models/ApiDropMediaStatus';
import {
  isMediaUploadFinished,
  isMediaUploadSettling,
  MEDIA_READY_WAIT,
  MEDIA_READY_WAIT_INTERVAL,
  MEDIA_READY_WAIT_TIMER_KEY,
  MediaUploadReadyWait,
  toMediaUploadStatusResponse
} from '@/api/media/media-upload-ready-wait';
import {
  DropMediaUploadEntity,
  DropMediaUploadStatus
} from '@/entities/IDropMediaUpload';
import { Timer } from '@/time';

function upload(
  status: DropMediaUploadStatus,
  patch: Partial<DropMediaUploadEntity> = {}
): DropMediaUploadEntity {
  return {
    id: 'media-1',
    profile_id: 'profile-1',
    source: 'drop',
    public_key: 'drops/media-1/media-1.avif',
    public_url: 'https://media.example/drops/media-1/media-1.avif',
    ingest_bucket: 'ingest',
    ingest_key: 'staging/drop-media-ingest/drops/media-1.avif',
    s3_upload_id: 'session-1',
    declared_mime_type: 'image/avif',
    status,
    error_reason: null,
    drop_id: null,
    wave_id: null,
    created_at: 1,
    updated_at: 1,
    completed_at: null,
    ...patch
  } as DropMediaUploadEntity;
}

const processingCompletion: ApiCompleteMultipartUploadResponse = {
  media_url: 'https://media.example/drops/media-1/media-1.avif',
  mime_type: 'image/webp',
  media_upload_id: 'media-1',
  media_status: ApiDropMediaStatus.Processing
};

/** A wait on a fake clock: sleeping moves the clock, reads return `states` in turn. */
function fakeWait(
  states: Array<DropMediaUploadEntity | null | Error>,
  {
    waitMs = MEDIA_READY_WAIT.toMillis(),
    intervalMs = MEDIA_READY_WAIT_INTERVAL.toMillis()
  } = {}
) {
  let clock = 0;
  const slept: number[] = [];
  const reads: number[] = [];
  const readUpload = jest.fn(async (_id: string) => {
    reads.push(clock);
    const next = states.length > 1 ? states.shift()! : states[0];
    if (next instanceof Error) throw next;
    return next;
  });
  const wait = new MediaUploadReadyWait(
    readUpload,
    waitMs,
    intervalMs,
    async (ms) => {
      slept.push(ms);
      clock += ms;
    },
    () => clock
  );
  return { wait, readUpload, slept, reads, clock: () => clock };
}

describe('MediaUploadReadyWait', () => {
  describe('settleCompletion', () => {
    it('returns the ready image as the status read does, as soon as it is ready', async () => {
      const ready = upload(DropMediaUploadStatus.READY);
      const { wait, readUpload, clock } = fakeWait([
        upload(DropMediaUploadStatus.PROCESSING),
        upload(DropMediaUploadStatus.SANITIZING),
        ready
      ]);

      const response = await wait.settleCompletion(processingCompletion);

      expect(response).toEqual(toMediaUploadStatusResponse(ready));
      expect(response.media_status).toBe(ApiDropMediaStatus.Ready);
      expect(response.mime_type).toBe('image/webp');
      expect(readUpload).toHaveBeenCalledTimes(3);
      expect(readUpload).toHaveBeenCalledWith('media-1');
      expect(clock()).toBe(750);
    });

    it('returns a failed image with its error, as the status read does', async () => {
      const failed = upload(DropMediaUploadStatus.FAILED, {
        error_reason: 'This image file is damaged'
      });
      const { wait } = fakeWait([failed]);

      const response = await wait.settleCompletion(processingCompletion);

      expect(response).toEqual({
        media_url: processingCompletion.media_url,
        mime_type: 'image/webp',
        media_upload_id: 'media-1',
        media_status: ApiDropMediaStatus.Failed,
        media_error: 'This image file is damaged'
      });
    });

    it('returns the processing response unchanged when the wait ends first', async () => {
      const { wait, readUpload, slept } = fakeWait([
        upload(DropMediaUploadStatus.SANITIZING)
      ]);

      const response = await wait.settleCompletion(processingCompletion);

      expect(response).toBe(processingCompletion);
      expect(slept.reduce((sum, ms) => sum + ms, 0)).toBe(
        MEDIA_READY_WAIT.toMillis()
      );
      expect(readUpload).toHaveBeenCalledTimes(12);
    });

    it.each([
      ['ready', { ...processingCompletion, media_status: 'ready' }],
      ['no media upload id', { media_url: 'https://media.example/a.mp4' }],
      [
        'uploading',
        { ...processingCompletion, media_status: ApiDropMediaStatus.Uploading }
      ]
    ])(
      'answers a %s response at once without reading',
      async (_name, completion) => {
        const { wait, readUpload } = fakeWait([
          upload(DropMediaUploadStatus.READY)
        ]);

        const response = await wait.settleCompletion(
          completion as ApiCompleteMultipartUploadResponse
        );

        expect(response).toBe(completion);
        expect(readUpload).not.toHaveBeenCalled();
      }
    );

    it('stops at the first failed read and returns the processing response', async () => {
      const { wait, readUpload } = fakeWait([
        upload(DropMediaUploadStatus.PROCESSING),
        new Error('connection lost'),
        upload(DropMediaUploadStatus.READY)
      ]);

      const response = await wait.settleCompletion(processingCompletion);

      expect(response).toBe(processingCompletion);
      expect(readUpload).toHaveBeenCalledTimes(2);
    });

    it('times the hold on the request timer', async () => {
      const timer = new Timer(
        'POST /api/drop-media/multipart-upload/completion'
      );
      const { wait } = fakeWait([upload(DropMediaUploadStatus.READY)]);

      await wait.settleCompletion(processingCompletion, timer);

      expect(timer.getReport()).toContain(
        `"key":"${MEDIA_READY_WAIT_TIMER_KEY}"`
      );
    });
  });

  describe('untilSettled', () => {
    it.each([
      DropMediaUploadStatus.UPLOADING,
      DropMediaUploadStatus.READY,
      DropMediaUploadStatus.FAILED
    ])('answers an upload that is %s at once', async (status) => {
      const current = upload(status);
      const { wait, readUpload } = fakeWait([
        upload(DropMediaUploadStatus.READY)
      ]);

      expect(await wait.untilSettled(current)).toBe(current);
      expect(readUpload).not.toHaveBeenCalled();
    });

    it.each([
      DropMediaUploadStatus.COMPLETING,
      DropMediaUploadStatus.PROCESSING,
      DropMediaUploadStatus.SANITIZING
    ])('holds an upload that is %s until it is ready', async (status) => {
      const ready = upload(DropMediaUploadStatus.READY);
      const { wait } = fakeWait([
        upload(DropMediaUploadStatus.SANITIZING),
        ready
      ]);

      expect(await wait.untilSettled(upload(status))).toBe(ready);
    });

    it('returns the last state read when the wait ends first', async () => {
      const sanitizing = upload(DropMediaUploadStatus.SANITIZING);
      const { wait } = fakeWait([
        upload(DropMediaUploadStatus.PROCESSING),
        sanitizing
      ]);

      expect(
        await wait.untilSettled(upload(DropMediaUploadStatus.PROCESSING))
      ).toBe(sanitizing);
    });

    it('returns the upload it was given when nothing could be read', async () => {
      const current = upload(DropMediaUploadStatus.PROCESSING);
      const { wait } = fakeWait([null]);

      expect(await wait.untilSettled(current)).toBe(current);
    });
  });

  it('never sleeps past the wait and reads once per interval until it ends', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 10_000 }),
        fc.integer({ min: 1, max: 2_000 }),
        async (waitMs, intervalMs) => {
          const { wait, readUpload, reads } = fakeWait(
            [upload(DropMediaUploadStatus.PROCESSING)],
            { waitMs, intervalMs }
          );

          await wait.settleCompletion(processingCompletion);

          expect(readUpload).toHaveBeenCalledTimes(
            Math.ceil(waitMs / intervalMs)
          );
          expect(reads[reads.length - 1]).toBe(waitMs);
        }
      )
    );
  });

  it('treats completing, processing and sanitizing as settling, nothing else', () => {
    expect(
      Object.values(DropMediaUploadStatus).filter(isMediaUploadSettling)
    ).toEqual([
      DropMediaUploadStatus.COMPLETING,
      DropMediaUploadStatus.PROCESSING,
      DropMediaUploadStatus.SANITIZING
    ]);
  });

  it('treats only ready and failed as finished', () => {
    expect(
      Object.values(DropMediaUploadStatus).filter(isMediaUploadFinished)
    ).toEqual([DropMediaUploadStatus.READY, DropMediaUploadStatus.FAILED]);
  });
});
