import 'reflect-metadata';
import { DROP_MEDIA_UPLOADS_TABLE } from '@/constants';
import { DropMediaUploadStatus } from '@/entities/IDropMediaUpload';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { DropMediaUploadsDb } from './drop-media-uploads.db';

function upload(id: string, status: string, updatedAt: number) {
  return {
    id,
    profile_id: 'author',
    source: 'drop',
    public_key: `drops/${id}/${id}.jpg`,
    public_url: `https://cdn.example/drops/${id}/${id}.jpg`,
    ingest_bucket: 'ingest',
    ingest_key: `staging/drop-media-ingest/drops/${id}.jpg`,
    s3_upload_id: `session-${id}`,
    declared_mime_type: 'image/jpeg',
    status,
    error_reason: null,
    drop_id: null,
    wave_id: null,
    created_at: 1,
    updated_at: updatedAt,
    completed_at: null
  };
}

const CUTOFF = 2000;

function failClaimTakenBeforeCutoff(db: DropMediaUploadsDb, id: string) {
  return db.transitionStatus({
    id,
    fromStatuses: [DropMediaUploadStatus.SANITIZING],
    toStatus: DropMediaUploadStatus.FAILED,
    updatedBefore: CUTOFF,
    patch: { error_reason: 'abandoned', completed_at: 3000 }
  });
}

describeWithSeed(
  'DropMediaUploadsDb abandoned sanitizer claims',
  {
    table: DROP_MEDIA_UPLOADS_TABLE,
    rows: [
      upload('abandoned', DropMediaUploadStatus.SANITIZING, 1000),
      upload('reclaimed', DropMediaUploadStatus.SANITIZING, 5000),
      upload('ready', DropMediaUploadStatus.READY, 1000)
    ]
  },
  () => {
    const db = new DropMediaUploadsDb(() => sqlExecutor);

    it('lets exactly one of concurrent final deliveries fail an earlier claim', async () => {
      const outcomes = await Promise.all(
        [1, 2, 3].map(() => failClaimTakenBeforeCutoff(db, 'abandoned'))
      );

      expect(outcomes.filter(Boolean)).toHaveLength(1);
      expect(await db.findById('abandoned')).toMatchObject({
        status: DropMediaUploadStatus.FAILED,
        error_reason: 'abandoned'
      });
    });

    it('leaves a newer claim and a finished upload untouched', async () => {
      expect(await failClaimTakenBeforeCutoff(db, 'reclaimed')).toBe(false);
      expect(await failClaimTakenBeforeCutoff(db, 'ready')).toBe(false);
      expect((await db.findById('reclaimed'))?.status).toBe(
        DropMediaUploadStatus.SANITIZING
      );
      expect((await db.findById('ready'))?.status).toBe(
        DropMediaUploadStatus.READY
      );
    });
  }
);
