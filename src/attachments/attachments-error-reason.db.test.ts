import 'reflect-metadata';
import { ATTACHMENTS_TABLE } from '@/constants';
import {
  AttachmentEntity,
  AttachmentKind,
  AttachmentStatus
} from '@/entities/IAttachment';
import { redactStoredText } from '@/provider-secret-redaction';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { AttachmentsDb } from './attachments.db';

const PLANTED_KEY = 'PlantedAttachmentKey0123456789abc';
const WITH_KEY = `failed: https://user:${PLANTED_KEY}@storage.example.test/upload`;
const WITHOUT_KEY = 'failed: https://[redacted]@storage.example.test/upload';

/** Reasons the code writes itself, and errors that hold no credential. */
const TEXTS_KEPT_AS_THEY_ARE = [
  'GuardDuty blocked attachment (THREATS_FOUND)',
  'GuardDuty scan failed (UNSUPPORTED)',
  'GuardDuty scan result was not available in time',
  'Attachment completion did not finalize in time',
  'Attachment processing did not finish. Upload the file again.',
  'Attachment processing failed',
  'PDF exceeds the 100 page limit',
  'CSV contains an excessively long line',
  'Unable to extract CID from IPFS response',
  'The specified key does not exist.\n',
  'getaddrinfo ENOTFOUND ipfs.example.test?format=json \u2013 pr\u00f3bi uuesti \u{1F4CE}',
  ''
];

function attachment(
  id: string,
  error_reason: string | null = null
): AttachmentEntity {
  return {
    id,
    owner_profile_id: 'owner',
    original_file_name: `${id}.pdf`,
    kind: AttachmentKind.PDF,
    declared_mime: 'application/pdf',
    detected_mime: null,
    status: AttachmentStatus.PROCESSING,
    original_bucket: 'bucket',
    original_key: `attachments/${id}.pdf`,
    size_bytes: null,
    sha256: null,
    guardduty_status: null,
    verdict: null,
    ipfs_cid: null,
    ipfs_url: null,
    error_reason,
    created_at: 1,
    updated_at: 1
  };
}

describeWithSeed(
  'AttachmentsDb stored error text',
  {
    table: ATTACHMENTS_TABLE,
    rows: [
      attachment('transitioned'),
      attachment('updated'),
      attachment('cleared', 'old')
    ]
  },
  () => {
    const db = new AttachmentsDb(() => sqlExecutor);

    async function storedReason(id: string): Promise<string | null> {
      const row = await db.findAttachmentById(id);
      if (!row) throw new Error(`${id} not found`);
      return row.error_reason;
    }

    /** Each way the code can write the column, given the text it was handed. */
    const writers: [string, string, (reason: string) => Promise<unknown>][] = [
      [
        'transitionAttachmentStatus',
        'transitioned',
        (error_reason) =>
          db.transitionAttachmentStatus({
            id: 'transitioned',
            fromStatus: AttachmentStatus.PROCESSING,
            toStatus: AttachmentStatus.PROCESSING,
            updatedAt: 2,
            patch: { error_reason }
          })
      ],
      [
        'updateAttachment',
        'updated',
        (error_reason) =>
          db.updateAttachment({ id: 'updated', patch: { error_reason } })
      ],
      [
        'createAttachment',
        'created',
        async (error_reason) => {
          await sqlExecutor.execute(
            `delete from ${ATTACHMENTS_TABLE} where id = 'created'`
          );
          await db.createAttachment(attachment('created', error_reason));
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

    it('stores no reason for a new attachment, which has none', async () => {
      await db.createAttachment(attachment('fresh'));

      expect(await storedReason('fresh')).toBeNull();
    });

    it('still clears the reason, and leaves it alone in a write without one', async () => {
      await db.updateAttachment({ id: 'cleared', patch: { size_bytes: 10 } });
      expect(await storedReason('cleared')).toBe('old');

      await db.transitionAttachmentStatus({
        id: 'cleared',
        fromStatus: AttachmentStatus.PROCESSING,
        toStatus: AttachmentStatus.VERIFYING,
        updatedAt: 2
      });
      expect(await storedReason('cleared')).toBe('old');

      await db.updateAttachment({
        id: 'cleared',
        patch: { error_reason: null }
      });
      expect(await storedReason('cleared')).toBeNull();
    });
  }
);
