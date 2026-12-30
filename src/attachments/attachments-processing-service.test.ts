import { PDFDocument, PDFName, PDFRef, rgb, StandardFonts } from 'pdf-lib';
import { AttachmentsDb } from './attachments.db';
import { AttachmentsProcessingService } from './attachments-processing.service';
import { AttachmentKind, AttachmentStatus } from '@/entities/IAttachment';
import {
  PdfContentViolationError,
  validatePdfContent
} from '@/attachments/pdf-content-validator';
import { Logger } from '@/logging';
import { Time } from '@/time';

type ValidatePdf = (fileBuffer: Buffer) => Promise<Buffer>;
type DetectMimeType = (
  fileBuffer: Buffer,
  attachment: { kind: AttachmentKind }
) => Promise<string>;

describe('AttachmentsProcessingService PDF validation', () => {
  const service = new AttachmentsProcessingService(
    {} as never,
    {} as never,
    {} as never
  );
  const validatePdfMethod = Reflect.get(service, 'validatePdf') as ValidatePdf;
  const detectMimeTypeMethod = Reflect.get(
    service,
    'detectMimeType'
  ) as DetectMimeType;

  async function createPdf(pageCount: number): Promise<Buffer> {
    const document = await PDFDocument.create();
    for (let index = 0; index < pageCount; index++) {
      document.addPage([100, 100]);
    }
    return Buffer.from(await document.save({ useObjectStreams: false }));
  }

  async function createPdfWithObjectStreams(): Promise<Buffer> {
    const document = await PDFDocument.create();
    const page = document.addPage([200, 120]);
    const font = await document.embedFont(StandardFonts.Helvetica);
    page.drawText('object stream smoke', {
      x: 20,
      y: 70,
      size: 12,
      font,
      color: rgb(0, 0, 0)
    });
    return Buffer.from(await document.save());
  }

  async function validatePdf(fileBuffer: Buffer): Promise<Buffer> {
    return await validatePdfMethod.call(service, fileBuffer);
  }

  async function detectPdfMime(fileBuffer: Buffer): Promise<string> {
    return await detectMimeTypeMethod.call(service, fileBuffer, {
      kind: AttachmentKind.PDF
    });
  }

  it('accepts CSV text and rejects a PDF presented as CSV', async () => {
    const csv = { kind: AttachmentKind.CSV };
    const text = Buffer.from('name,value\nexample,1\n');
    await expect(detectMimeTypeMethod.call(service, text, csv)).resolves.toBe(
      'text/csv'
    );
    const pdf = await createPdf(1);
    await expect(detectMimeTypeMethod.call(service, pdf, csv)).rejects.toThrow(
      'CSV attachment appears to be binary (application/pdf)'
    );
  });

  it('allows a text CSV whose first column is named DRACO', async () => {
    const csv = { kind: AttachmentKind.CSV };
    const text = Buffer.from('DRACO,name\nx,1\n');
    await expect(detectMimeTypeMethod.call(service, text, csv)).resolves.toBe(
      'text/csv'
    );
  });

  it.each([
    Buffer.from([2, 2, 1, 1, 0, 0]),
    Buffer.from(',name\nx,\0\n'),
    Buffer.from(',name\nx,\x01\n'),
    Buffer.from(',name\nx,\u0085\n'),
    Buffer.from([44, 97, 10, 255])
  ])('rejects binary or invalid UTF-8 after DRACO (%#)', async (suffix) => {
    const data = Buffer.concat([Buffer.from('DRACO'), suffix]);
    const csv = { kind: AttachmentKind.CSV };
    await expect(detectMimeTypeMethod.call(service, data, csv)).rejects.toThrow(
      'CSV attachment appears to be binary'
    );
  });

  it('accepts a parseable PDF', async () => {
    const fileBuffer = await createPdf(1);

    await expect(validatePdf(fileBuffer)).resolves.toBe(fileBuffer);
  });

  it('accepts and normalizes parseable PDFs with object streams', async () => {
    const fileBuffer = await createPdfWithObjectStreams();
    // pdf-lib currently emits object streams by default for this document shape;
    // that mirrors the staging compatibility failure this test guards.
    expect(fileBuffer.toString('latin1').toLowerCase()).toContain('/objstm');

    const validated = await validatePdf(fileBuffer);

    expect(validated).not.toBe(fileBuffer);
    expect(validated.toString('latin1').toLowerCase()).not.toContain('/objstm');
    await expect(PDFDocument.load(validated)).resolves.toBeDefined();
  });

  it('normalizes an indirect object-stream Type without changing the archival original', async () => {
    const document = await PDFDocument.create();
    document.addPage([100, 100]);
    const type = document.context.register(PDFName.of('ObjStm'));
    document.context.register(
      document.context.stream('100 0 << /Synthetic 1 >>', {
        Type: type,
        N: 1,
        First: 6
      })
    );
    const original = Buffer.from(
      await document.save({ useObjectStreams: false })
    );
    const before = Buffer.from(original);
    const parsed = await PDFDocument.load(original);
    expect(parsed.context.lookup(PDFRef.of(100))?.toString()).toContain(
      '/Synthetic 1'
    );

    const result = await validatePdfContent(original);

    expect(result.normalized).toBe(true);
    expect(result.displayBytes).not.toEqual(original);
    expect(original).toEqual(before);
    const normalized = await PDFDocument.load(result.displayBytes);
    expect(normalized.context.lookup(PDFRef.of(100))?.toString()).toContain(
      '/Synthetic 1'
    );
    expect((await validatePdfContent(result.displayBytes)).normalized).toBe(
      false
    );
  });

  it('rejects when object stream normalization fails', async () => {
    const fileBuffer = await createPdfWithObjectStreams();
    const saveSpy = jest
      .spyOn(PDFDocument.prototype, 'save')
      .mockRejectedValueOnce(new Error('save failed'));

    try {
      await expect(validatePdf(fileBuffer)).rejects.toThrow(
        'PDF object streams could not be normalized safely'
      );
    } finally {
      saveSpy.mockRestore();
    }
  });

  it('rejects when object streams survive normalization', async () => {
    const fileBuffer = await createPdfWithObjectStreams();
    const saveSpy = jest
      .spyOn(PDFDocument.prototype, 'save')
      .mockResolvedValueOnce(fileBuffer);

    try {
      await expect(validatePdf(fileBuffer)).rejects.toThrow(
        'PDF object streams could not be normalized safely'
      );
    } finally {
      saveSpy.mockRestore();
    }
  });

  it('rejects malformed PDFs even when the signature is present', async () => {
    const fileBuffer = Buffer.from('%PDF-1.7\nnot a parseable document');

    await expect(validatePdf(fileBuffer)).rejects.toThrow(
      'PDF could not be parsed safely'
    );
  });

  it('rejects files with an invalid PDF signature', async () => {
    await expect(detectPdfMime(Buffer.from('not a PDF'))).rejects.toThrow(
      'Uploaded file does not have a valid PDF signature'
    );
  });

  it.each([false, true])(
    'blocks a structurally valid JavaScript action (object streams %s)',
    async (useObjectStreams) => {
      const document = await PDFDocument.create();
      document.addPage([100, 100]);
      document.addJavaScript('blocked-action', 'app.alert("test");');
      const fileBuffer = Buffer.from(await document.save({ useObjectStreams }));
      await expect(PDFDocument.load(fileBuffer)).resolves.toBeDefined();

      await expect(validatePdf(fileBuffer)).rejects.toThrow(
        /PDF contains blocked feature \/(JS|JavaScript)/
      );
    }
  );

  it.each([false, true])(
    'accepts feature-like image bytes, comments, literal strings and name prefixes (object streams %s)',
    async (useObjectStreams) => {
      const document = await PDFDocument.create();
      const page = document.addPage([100, 100]);
      const inert = '/JS /JavaScript /OpenAction /AA /Launch /ObjStm /#4a#53';
      document.setSubject(inert);
      document.catalog.set(
        PDFName.of('JSomething'),
        PDFName.of('JavaScriptExample')
      );
      const contents = document.context.register(
        document.context.stream(`q\n% ${inert}\nQ\n`)
      );
      page.node.addContentStream(contents);
      const image = document.context.register(
        document.context.stream(Buffer.from(inert), {
          Type: 'XObject',
          Subtype: 'Image',
          Width: inert.length,
          Height: 1,
          ColorSpace: 'DeviceGray',
          BitsPerComponent: 8
        })
      );
      page.node.set(
        PDFName.of('Resources'),
        document.context.obj({ XObject: { Image: image } })
      );
      const fileBuffer = Buffer.from(await document.save({ useObjectStreams }));
      const validated = await validatePdf(fileBuffer);
      const reloaded = await PDFDocument.load(validated);
      expect(reloaded.getSubject()).toBe(inert);
      expect(reloaded.getPageCount()).toBe(1);
      if (!useObjectStreams) expect(validated).toBe(fileBuffer);
    }
  );

  it.each(['#4a#53', '#4A#53'])(
    'blocks hexadecimal-escaped PDF name %s at a dictionary boundary',
    async (name) => {
      const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>',
        `<< /${name} (app.alert\\(1\\)) >>`
      ];
      let pdf = '%PDF-1.7\n';
      const offsets = [0];
      objects.forEach((object, index) => {
        offsets.push(Buffer.byteLength(pdf));
        pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
      });
      const xref = Buffer.byteLength(pdf);
      pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
      pdf += offsets
        .slice(1)
        .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
        .join('');
      pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
      const bytes = Buffer.from(pdf);
      await expect(PDFDocument.load(bytes)).resolves.toBeDefined();
      await expect(validatePdf(bytes)).rejects.toThrow(
        'PDF contains blocked feature /JS'
      );
    }
  );
  it('refuses ambiguous structural name escapes instead of skipping their stream contents', async () => {
    const document = await PDFDocument.create();
    document.addPage([100, 100]);
    document.context.register(
      document.context.stream('opaque content', {
        Type: PDFName.of('#234fbjStm')
      })
    );
    const bytes = Buffer.from(await document.save({ useObjectStreams: false }));
    await expect(PDFDocument.load(bytes)).resolves.toBeDefined();
    await expect(validatePdf(bytes)).rejects.toThrow(
      'PDF contains an unsupported escaped name'
    );
  });
  it('rejects oversized PDF names as validation failures before name decoding can exhaust arguments', async () => {
    const document = await PDFDocument.create();
    document.addPage([100, 100]);
    document.catalog.set(PDFName.of('A'.repeat(200_000)), PDFName.of('Value'));
    const bytes = Buffer.from(await document.save({ useObjectStreams: false }));
    await expect(validatePdf(bytes)).rejects.toThrow(
      'PDF name exceeds the validation limit'
    );
  });

  it('rejects PDFs over the page limit', async () => {
    const fileBuffer = await createPdf(101);

    await expect(validatePdf(fileBuffer)).rejects.toThrow(
      'PDF exceeds the 100 page limit'
    );
  });
});

describe('AttachmentsProcessingService deliveries', () => {
  const NOW = 1_800_000_000_000;
  const ABANDONED = Time.seconds(915).toMillis();
  const originalLimit = process.env.ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT;
  let clock = NOW;
  let sleep: jest.SpyInstance;

  beforeEach(() => {
    delete process.env.ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT;
    clock = NOW;
    jest.spyOn(Time, 'currentMillis').mockImplementation(() => clock);
    sleep = jest
      .spyOn(Time.prototype, 'sleep')
      .mockImplementation(async function (this: Time) {
        clock += this.toMillis();
      });
    for (const level of ['info', 'warn', 'error'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation();
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (originalLimit === undefined)
      delete process.env.ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT;
    else process.env.ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT = originalLimit;
  });

  type Row = Record<string, unknown> & {
    status: AttachmentStatus;
    updated_at: number;
  };

  /** A row whose conditional updates behave like the SQL they model. */
  function harness(status: AttachmentStatus, claimAgeMs = 0) {
    const row: Row = {
      id: 'attachment',
      owner_profile_id: 'owner',
      original_file_name: 'table.csv',
      kind: AttachmentKind.CSV,
      declared_mime: 'text/csv',
      original_bucket: 'bucket',
      original_key: 'key',
      status,
      updated_at: NOW - claimAgeMs,
      created_at: 1
    };
    const db = {
      findAttachmentById: jest.fn(async () => ({ ...row })),
      transitionAttachmentStatus: jest.fn(
        async ({
          fromStatus,
          toStatus,
          updatedAt,
          updatedBefore,
          patch = {}
        }: {
          fromStatus: AttachmentStatus;
          toStatus: AttachmentStatus;
          updatedAt: number;
          updatedBefore?: number;
          patch?: Record<string, unknown>;
        }) => {
          if (row.status !== fromStatus) return false;
          if (updatedBefore !== undefined && row.updated_at >= updatedBefore)
            return false;
          Object.assign(row, patch, {
            status: toStatus,
            updated_at: updatedAt
          });
          return true;
        }
      ),
      updateAttachment: jest.fn(
        async ({ patch }: { patch: Record<string, unknown> }) => {
          Object.assign(row, patch);
        }
      )
    };
    const uploader = {
      uploadDirectory: jest.fn().mockResolvedValue({
        cid: 'cid',
        url: 'ipfs://cid',
        files: { 'table.csv': 'ipfs://cid/table.csv' }
      })
    };
    const notifier = { notifyStatusTransition: jest.fn() };
    const service = new AttachmentsProcessingService(
      db as never,
      uploader as never,
      notifier as never
    );
    const download = jest
      .spyOn(service as never, 'downloadFromS3')
      .mockResolvedValue(Buffer.from('a,b\n') as never);
    const deliver = (receiveCount: number) =>
      service.processAttachment('attachment', receiveCount);
    const notified = () =>
      notifier.notifyStatusTransition.mock.calls.map(
        ([update]: [Row]) => update.status
      );
    return { row, db, uploader, notifier, download, deliver, notified };
  }

  it('claims a verifying attachment and publishes it', async () => {
    const h = harness(AttachmentStatus.VERIFYING);
    await h.deliver(1);
    expect(h.row.status).toBe(AttachmentStatus.READY);
    expect(h.notified()).toEqual([
      AttachmentStatus.PROCESSING,
      AttachmentStatus.READY
    ]);
  });

  it('retries later, rather than dropping, a delivery that finds a recent claim', async () => {
    const h = harness(
      AttachmentStatus.PROCESSING,
      Time.seconds(600).toMillis()
    );
    await expect(h.deliver(2)).rejects.toThrow('is already processing');
    expect(h.db.transitionAttachmentStatus).not.toHaveBeenCalled();
    expect(h.download).not.toHaveBeenCalled();
    expect(h.row.status).toBe(AttachmentStatus.PROCESSING);
  });

  it('takes back a claim that outlived the processor timeout and finishes it', async () => {
    const h = harness(AttachmentStatus.PROCESSING, ABANDONED);
    await h.deliver(2);
    expect(h.db.transitionAttachmentStatus).toHaveBeenNthCalledWith(1, {
      id: 'attachment',
      fromStatus: AttachmentStatus.PROCESSING,
      toStatus: AttachmentStatus.PROCESSING,
      updatedAt: NOW,
      updatedBefore: NOW - Time.seconds(910).toMillis()
    });
    expect(h.download).toHaveBeenCalledTimes(1);
    expect(h.row.status).toBe(AttachmentStatus.READY);
  });

  it('lets only one of two concurrent deliveries take back an abandoned claim', async () => {
    const h = harness(AttachmentStatus.PROCESSING, ABANDONED);
    await Promise.all([h.deliver(2), h.deliver(2)]);
    expect(h.download).toHaveBeenCalledTimes(1);
    expect(h.uploader.uploadDirectory).toHaveBeenCalledTimes(1);
    expect(h.row.status).toBe(AttachmentStatus.READY);
  });

  it.each([3, 9, 10])(
    'fails an abandoned claim on delivery %i of 10 without processing it again',
    async (receiveCount) => {
      const h = harness(AttachmentStatus.PROCESSING, ABANDONED);
      await h.deliver(receiveCount);
      expect(h.download).not.toHaveBeenCalled();
      expect(h.row).toMatchObject({
        status: AttachmentStatus.FAILED,
        verdict: 'PROCESSING_INCOMPLETE',
        error_reason: expect.stringContaining('did not finish'),
        updated_at: NOW
      });
      expect(h.notified()).toEqual([AttachmentStatus.FAILED]);
    }
  );

  it('does not fail a claim another delivery took back first', async () => {
    const h = harness(AttachmentStatus.PROCESSING, ABANDONED);
    h.db.transitionAttachmentStatus.mockResolvedValueOnce(false);
    await h.deliver(10);
    expect(h.notified()).toEqual([]);
    expect(h.download).not.toHaveBeenCalled();
  });

  it('returns an operational failure to verifying before the last delivery', async () => {
    const h = harness(AttachmentStatus.VERIFYING);
    h.uploader.uploadDirectory.mockRejectedValue(new Error('IPFS stalled'));
    await expect(h.deliver(9)).rejects.toThrow('IPFS stalled');
    expect(h.row.status).toBe(AttachmentStatus.VERIFYING);
  });

  it('fails an operational failure on the last delivery instead of leaving it verifying', async () => {
    const h = harness(AttachmentStatus.VERIFYING);
    h.uploader.uploadDirectory.mockRejectedValue(new Error('IPFS stalled'));
    await expect(h.deliver(10)).rejects.toThrow('IPFS stalled');
    expect(h.row).toMatchObject({
      status: AttachmentStatus.FAILED,
      verdict: 'PROCESSING_FAILED',
      error_reason: 'IPFS stalled'
    });
    expect(h.notified()).toEqual([
      AttachmentStatus.PROCESSING,
      AttachmentStatus.FAILED
    ]);
  });

  it.each([
    [
      'without a credential it holds',
      'failed: https://user:PlantedAttachmentKey0123456789abc@ipfs.example.test/add',
      'failed: https://[redacted]@ipfs.example.test/add'
    ],
    ['as it is when it holds none', 'IPFS stalled', 'IPFS stalled']
  ])(
    "stores a failed publish's own message %s, and still throws the same error",
    async (_name, message, stored) => {
      const h = harness(AttachmentStatus.VERIFYING);
      const execute = jest.fn(
        async (_sql: string, _params?: Record<string, unknown>) => undefined
      );
      const db = new AttachmentsDb(
        () =>
          ({
            execute,
            executeNativeQueriesInTransaction: (
              run: (connection: object) => Promise<unknown>
            ) => run({}),
            getAffectedRows: () => 1
          }) as never
      );
      h.db.transitionAttachmentStatus.mockImplementation((transition) =>
        db.transitionAttachmentStatus(transition as never)
      );
      const failure = new Error(message);
      h.uploader.uploadDirectory.mockRejectedValue(failure);

      await expect(h.deliver(10)).rejects.toBe(failure);

      expect(failure.message).toBe(message);
      // A WebSocket outbox insert can follow the attachment update.
      const failed = execute.mock.calls.find(
        ([, params]) => params?.status === AttachmentStatus.FAILED
      );
      expect(failed?.[1]).toMatchObject({
        status: AttachmentStatus.FAILED,
        error_reason: stored
      });
    }
  );

  it('still blocks content violations on the last delivery', async () => {
    const h = harness(AttachmentStatus.VERIFYING);
    h.uploader.uploadDirectory.mockRejectedValue(
      new PdfContentViolationError('blocked')
    );
    await expect(h.deliver(10)).rejects.toThrow('blocked');
    expect(h.row.status).toBe(AttachmentStatus.BLOCKED);
  });

  it('waits on the last delivery for an earlier claim about to qualify, then fails it', async () => {
    // Written 900 s ago: a slow start on the earlier delivery, 10 s short.
    const h = harness(
      AttachmentStatus.PROCESSING,
      Time.seconds(900).toMillis()
    );
    await h.deliver(10);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(clock - NOW).toBe(Time.seconds(11).toMillis());
    expect(h.db.transitionAttachmentStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        toStatus: AttachmentStatus.FAILED,
        updatedAt: clock,
        updatedBefore: clock - Time.seconds(910).toMillis()
      })
    );
    expect(h.row.status).toBe(AttachmentStatus.FAILED);
    expect(h.download).not.toHaveBeenCalled();
    expect(h.notified()).toEqual([AttachmentStatus.FAILED]);
  });

  it('leaves an attachment its claimant finished during the wait', async () => {
    const h = harness(
      AttachmentStatus.PROCESSING,
      Time.seconds(900).toMillis()
    );
    sleep.mockImplementation(async function (this: Time) {
      clock += this.toMillis();
      h.row.status = AttachmentStatus.READY;
    });
    await h.deliver(10);
    expect(h.row.status).toBe(AttachmentStatus.READY);
    expect(h.notified()).toEqual([]);
  });

  it.each([
    ['a delivery SQS will retry', 9, 900],
    ['a claim far from qualifying', 10, 600]
  ])('does not wait for %s', async (_name, receiveCount, claimAgeSeconds) => {
    const h = harness(
      AttachmentStatus.PROCESSING,
      Time.seconds(claimAgeSeconds).toMillis()
    );
    await expect(h.deliver(receiveCount)).rejects.toThrow(
      'is already processing'
    );
    expect(sleep).not.toHaveBeenCalled();
    expect(h.row.status).toBe(AttachmentStatus.PROCESSING);
  });

  it('follows the deployed retry limit', async () => {
    // With three deliveries, the second is already one of the last two.
    process.env.ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT = '3';
    const h = harness(AttachmentStatus.PROCESSING, ABANDONED);
    await h.deliver(2);
    expect(h.row.status).toBe(AttachmentStatus.FAILED);
  });

  it('keeps READY when the ready write committed but its call failed', async () => {
    const h = harness(AttachmentStatus.VERIFYING);
    const lost = new Error('connection lost after commit');
    h.db.updateAttachment.mockImplementationOnce(
      async ({ patch }: { patch: Record<string, unknown> }) => {
        Object.assign(h.row, patch);
        throw lost;
      }
    );
    await expect(h.deliver(10)).rejects.toBe(lost);
    expect(h.row.status).toBe(AttachmentStatus.READY);
    expect(h.row.verdict).toBe('VALIDATED_FOR_PUBLIC_IPFS');
    expect(h.notified()).toEqual([AttachmentStatus.PROCESSING]);
  });

  it('keeps READY when only the ready notification failed', async () => {
    const h = harness(AttachmentStatus.VERIFYING);
    const unavailable = new Error('notification unavailable');
    h.notifier.notifyStatusTransition.mockImplementation(
      async (update: Row) => {
        if (update.status === AttachmentStatus.READY) throw unavailable;
      }
    );
    await expect(h.deliver(1)).rejects.toBe(unavailable);
    expect(h.row.status).toBe(AttachmentStatus.READY);
  });
});
