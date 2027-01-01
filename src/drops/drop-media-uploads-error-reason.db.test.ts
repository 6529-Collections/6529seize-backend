import 'reflect-metadata';
import { DROP_MEDIA_UPLOADS_TABLE } from '@/constants';
import {
  DropMediaUploadEntity,
  DropMediaUploadSource,
  DropMediaUploadStatus
} from '@/entities/IDropMediaUpload';
import { redactStoredText } from '@/provider-secret-redaction';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { DropMediaUploadsDb } from './drop-media-uploads.db';

const PLANTED_KEY = 'PlantedDropMediaKey0123456789abc';
const WITH_KEY = `failed: https://user:${PLANTED_KEY}@storage.example.test/upload`;
const WITHOUT_KEY = 'failed: https://[redacted]@storage.example.test/upload';

/** Every reason the code writes itself, and errors that hold no credential. */
const TEXTS_KEPT_AS_THEY_ARE = [
  'Media is larger than 500 MiB',
  'Image processing did not finish. Reduce the image dimensions or file size and upload again.',
  'Image uploads must be 256 MiB or smaller.',
  'This image is too large to process. Reduce its dimensions or animation frame count and upload again.',
  'This image cannot produce a usable preview. Reduce its dimensions or export a complete supported image and upload again.',
  'This image could not be decoded. Upload a complete supported image.',
  'Preview processing is temporarily unavailable. Please try uploading again later.',
  'The image format could not be verified. Upload a complete JPEG, PNG, WebP or GIF image.',
  'Declared MIME type image/png does not match detected image/jpeg',
  'One or more of the specified parts could not be found.  The part may not have been uploaded.\n',
  'getaddrinfo ENOTFOUND bucket.s3.example.test?x-id=CompleteMultipartUpload \u2013 pr\u00f3bi uuesti \u{1F5BC}',
  ''
];

function upload(
  id: string,
  error_reason: string | null = null
): DropMediaUploadEntity {
  return {
    id,
    profile_id: 'author',
    source: DropMediaUploadSource.DROP,
    public_key: `drops/${id}/${id}.jpg`,
    public_url: `https://cdn.example/drops/${id}/${id}.jpg`,
    ingest_bucket: 'ingest',
    ingest_key: `staging/drop-media-ingest/drops/${id}.jpg`,
    s3_upload_id: `session-${id}`,
    declared_mime_type: 'image/jpeg',
    status: DropMediaUploadStatus.SANITIZING,
    error_reason,
    drop_id: null,
    wave_id: null,
    created_at: 1,
    updated_at: 1,
    completed_at: null
  } as DropMediaUploadEntity;
}

describeWithSeed(
  'DropMediaUploadsDb stored error text',
  {
    table: DROP_MEDIA_UPLOADS_TABLE,
    rows: [upload('transitioned'), upload('updated'), upload('cleared', 'old')]
  },
  () => {
    const db = new DropMediaUploadsDb(() => sqlExecutor);

    async function storedReason(id: string): Promise<string | null> {
      const row = await db.findById(id);
      if (!row) throw new Error(`${id} not found`);
      return row.error_reason;
    }

    /** Each way the code can write the column, given the text it was handed. */
    const writers: [string, string, (reason: string) => Promise<unknown>][] = [
      [
        'transitionStatus',
        'transitioned',
        (error_reason) =>
          db.transitionStatus({
            id: 'transitioned',
            fromStatuses: [
              DropMediaUploadStatus.SANITIZING,
              DropMediaUploadStatus.FAILED
            ],
            toStatus: DropMediaUploadStatus.FAILED,
            patch: { error_reason, completed_at: 2 }
          })
      ],
      [
        'updateUpload',
        'updated',
        (error_reason) =>
          db.updateUpload({ id: 'updated', patch: { error_reason } })
      ],
      [
        'createUpload',
        'created',
        async (error_reason) => {
          await sqlExecutor.execute(
            `delete from ${DROP_MEDIA_UPLOADS_TABLE} where id = 'created'`
          );
          await db.createUpload(upload('created', error_reason));
        }
      ]
    ];

    it.each(writers)(
      '%s stores a credential redacted, and redacting it again on output changes nothing',
      async (_name, id, write) => {
        await write(WITH_KEY);

        const stored = await storedReason(id);
        expect(stored).toBe(WITHOUT_KEY);
        expect(redactStoredText(stored)).toBe(stored);
      }
    );

    it.each(writers)(
      '%s stores text without a credential byte for byte',
      async (_name, id, write) => {
        for (const text of TEXTS_KEPT_AS_THEY_ARE) {
          await write(text);
          expect(await storedReason(id)).toBe(text);
        }
      }
    );

    it('stores no reason for a new upload, which has none', async () => {
      await db.createUpload(upload('fresh'));

      expect(await storedReason('fresh')).toBeNull();
    });

    it('still clears the reason, and leaves it alone in a write without one', async () => {
      await db.updateUpload({ id: 'cleared', patch: { width: 10 } });
      expect(await storedReason('cleared')).toBe('old');

      await db.transitionStatus({
        id: 'cleared',
        fromStatuses: [DropMediaUploadStatus.SANITIZING],
        toStatus: DropMediaUploadStatus.PROCESSING
      });
      expect(await storedReason('cleared')).toBe('old');

      await db.updateUpload({ id: 'cleared', patch: { error_reason: null } });
      expect(await storedReason('cleared')).toBeNull();
    });
  }
);
