import 'reflect-metadata';
import { ATTACHMENTS_TABLE } from '@/constants';
import { AttachmentKind, AttachmentStatus } from '@/entities/IAttachment';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { AttachmentsDb } from './attachments.db';

function attachment(id: string, status: AttachmentStatus, updatedAt: number) {
  return {
    id,
    owner_profile_id: 'owner',
    original_file_name: `${id}.pdf`,
    kind: AttachmentKind.PDF,
    declared_mime: 'application/pdf',
    detected_mime: null,
    status,
    original_bucket: 'bucket',
    original_key: `attachments/${id}.pdf`,
    size_bytes: null,
    sha256: null,
    guardduty_status: null,
    verdict: null,
    ipfs_cid: null,
    ipfs_url: null,
    error_reason: null,
    created_at: 1,
    updated_at: updatedAt
  };
}

const CUTOFF = 2000;

describeWithSeed(
  'AttachmentsDb abandoned processing claims',
  {
    table: ATTACHMENTS_TABLE,
    rows: [
      attachment('abandoned', AttachmentStatus.PROCESSING, 1000),
      attachment('recent', AttachmentStatus.PROCESSING, 5000),
      attachment('verifying', AttachmentStatus.VERIFYING, 1000)
    ]
  },
  () => {
    const db = new AttachmentsDb(() => sqlExecutor);

    it('lets exactly one of concurrent deliveries take back an abandoned claim', async () => {
      const outcomes = await Promise.all(
        [3000, 3001, 3002].map((updatedAt) =>
          db.transitionAttachmentStatus({
            id: 'abandoned',
            fromStatus: AttachmentStatus.PROCESSING,
            toStatus: AttachmentStatus.PROCESSING,
            updatedAt,
            updatedBefore: CUTOFF
          })
        )
      );

      expect(outcomes.filter(Boolean)).toHaveLength(1);
      const row = await db.findAttachmentById('abandoned');
      expect(row?.status).toBe(AttachmentStatus.PROCESSING);
      expect([3000, 3001, 3002]).toContain(Number(row?.updated_at));
    });

    it('leaves a recent claim and another status untouched', async () => {
      for (const id of ['recent', 'verifying']) {
        expect(
          await db.transitionAttachmentStatus({
            id,
            fromStatus: AttachmentStatus.PROCESSING,
            toStatus: AttachmentStatus.FAILED,
            updatedAt: 3000,
            updatedBefore: CUTOFF,
            patch: { verdict: 'PROCESSING_INCOMPLETE' }
          })
        ).toBe(false);
      }
      expect((await db.findAttachmentById('recent'))?.status).toBe(
        AttachmentStatus.PROCESSING
      );
      expect((await db.findAttachmentById('verifying'))?.status).toBe(
        AttachmentStatus.VERIFYING
      );
    });

    it('keeps the unconditional transition when no cutoff is given', async () => {
      expect(
        await db.transitionAttachmentStatus({
          id: 'recent',
          fromStatus: AttachmentStatus.PROCESSING,
          toStatus: AttachmentStatus.READY,
          updatedAt: 6000
        })
      ).toBe(true);
    });
  }
);

describeWithSeed(
  'AttachmentsDb orphaned processing claims',
  {
    table: ATTACHMENTS_TABLE,
    rows: [
      attachment('oldest', AttachmentStatus.PROCESSING, 100),
      attachment('older', AttachmentStatus.PROCESSING, 200),
      attachment('old', AttachmentStatus.PROCESSING, 300),
      attachment('recent', AttachmentStatus.PROCESSING, 5000),
      attachment('old-verifying', AttachmentStatus.VERIFYING, 50),
      attachment('old-ready', AttachmentStatus.READY, 50)
    ]
  },
  () => {
    const db = new AttachmentsDb(() => sqlExecutor);

    it('reads only processing claims older than the cutoff, oldest first and limited', async () => {
      const rows = await db.findProcessingAttachmentsUpdatedBefore({
        updatedBefore: CUTOFF,
        limit: 2
      });
      expect(rows.map((row) => row.id)).toEqual(['oldest', 'older']);
      const all = await db.findProcessingAttachmentsUpdatedBefore({
        updatedBefore: CUTOFF,
        limit: 10
      });
      expect(all.map((row) => row.id)).toEqual(['oldest', 'older', 'old']);
    });
  }
);
