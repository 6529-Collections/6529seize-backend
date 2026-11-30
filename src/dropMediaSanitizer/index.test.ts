import type { Context, SQSHandler, SQSRecord } from 'aws-lambda';
import Sharp from 'sharp';
import { handler, SANITIZER_BLOCKED_LIBVIPS_OPERATIONS } from './index';
import { dropMediaSanitizerService } from '@/drops/drop-media-sanitizer.service';

jest.mock('@/media/media-dependency-smoke', () => ({
  withMediaDependencySmoke: (fn: SQSHandler) => fn
}));
jest.mock('@/sentry.context', () => ({
  wrapLambdaHandler: (fn: SQSHandler) => fn
}));
jest.mock('@/secrets', () => ({
  doInDbContext: (fn: () => Promise<void>) => fn()
}));
jest.mock('@/drops/drop-media-sanitizer.service', () => ({
  dropMediaSanitizerService: { processUpload: jest.fn() }
}));
jest.mock('@/logging', () => ({
  Logger: { get: () => ({ error: jest.fn() }) }
}));

function record(body: string): SQSRecord {
  return {
    messageId: 'local-message',
    receiptHandle: 'local-receipt',
    body,
    attributes: {
      ApproximateReceiveCount: '1',
      SentTimestamp: '0',
      SenderId: 'local-sender',
      ApproximateFirstReceiveTimestamp: '0'
    },
    messageAttributes: {},
    md5OfBody: 'local-digest',
    eventSource: 'aws:sqs',
    eventSourceARN: 'arn:aws:sqs:us-east-1:123456789012:local',
    awsRegion: 'us-east-1'
  };
}

describe('drop media sanitizer retry messages', () => {
  beforeEach(() => {
    jest
      .mocked(dropMediaSanitizerService.processUpload)
      .mockReset()
      .mockResolvedValue(undefined);
  });

  it.each([undefined, false, true])(
    'only retries failed uploads for an explicit boolean true (%s)',
    async (retryFailed) => {
      const body = JSON.stringify({
        media_upload_id: 'local-upload',
        retry_failed: retryFailed
      });
      const result = await handler(
        { Records: [record(body)] },
        {} as Context,
        () => undefined
      );
      expect(dropMediaSanitizerService.processUpload).toHaveBeenCalledWith({
        mediaUploadId: 'local-upload',
        retryFailed: retryFailed === true,
        approximateReceiveCount: 1
      });
      expect(result).toEqual({ batchItemFailures: [] });
    }
  );

  it('refuses a malformed retry flag without processing the image', async () => {
    const result = await handler(
      {
        Records: [
          record(
            JSON.stringify({
              media_upload_id: 'local-upload',
              retry_failed: 'true'
            })
          )
        ]
      },
      {} as Context,
      () => undefined
    );
    expect(dropMediaSanitizerService.processUpload).not.toHaveBeenCalled();
    expect(result).toEqual({
      batchItemFailures: [{ itemIdentifier: 'local-message' }]
    });
  });
});

describe('drop media sanitizer native loaders', () => {
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>'
  );

  // libvips keeps the block for the whole process; restore it for the other
  // test files this worker runs, which render SVG deliberately.
  afterAll(() => {
    Sharp.unblock({ operation: [...SANITIZER_BLOCKED_LIBVIPS_OPERATIONS] });
  });

  it('blocks the SVG and PDF loaders once the entry point is loaded', async () => {
    expect(SANITIZER_BLOCKED_LIBVIPS_OPERATIONS).toEqual([
      'VipsForeignLoadSvg',
      'VipsForeignLoadPdf'
    ]);
    await expect(Sharp(svg).metadata()).rejects.toThrow(
      'Input buffer contains unsupported image format'
    );
    await expect(Sharp(svg).png().toBuffer()).rejects.toThrow(
      'Input buffer contains unsupported image format'
    );
  });

  it('still decodes the formats the sanitizer accepts', async () => {
    const webp = await Sharp({
      create: { width: 4, height: 4, channels: 3, background: '#336699' }
    })
      .webp()
      .toBuffer();
    await expect(Sharp(webp).metadata()).resolves.toMatchObject({
      format: 'webp'
    });
  });

  it('unblocks SVG again for the rest of this process', async () => {
    Sharp.unblock({ operation: [...SANITIZER_BLOCKED_LIBVIPS_OPERATIONS] });
    await expect(Sharp(svg).metadata()).resolves.toMatchObject({
      format: 'svg'
    });
    Sharp.block({ operation: [...SANITIZER_BLOCKED_LIBVIPS_OPERATIONS] });
  });
});
