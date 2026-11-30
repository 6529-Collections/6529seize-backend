import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';

const mockSend = jest.fn();
jest.mock('@/s3.client', () => ({
  getS3: () => ({ send: (...args: unknown[]) => mockSend(...args) })
}));

import { S3TdhUploadMarkers } from './tdh-upload-markers';

const BUCKET = 'example-bucket';
const BLOCK = 23_900_000;

function s3Error(status: number, name = 'S3ServiceException') {
  return Object.assign(new Error(name), {
    name,
    $metadata: { httpStatusCode: status }
  });
}

describe('S3TdhUploadMarkers', () => {
  const markers = new S3TdhUploadMarkers(() => BUCKET);

  beforeEach(() => {
    mockSend.mockReset();
  });

  it('claims with a conditional write, so only one writer creates the marker', async () => {
    mockSend.mockResolvedValue({});

    await expect(markers.claim('consolidated', BLOCK)).resolves.toBe(true);

    const [command] = mockSend.mock.calls[0] as [PutObjectCommand];
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect(command.input).toMatchObject({
      Bucket: BUCKET,
      Key: `tdh-upload-markers/consolidated/${BLOCK}.json`,
      IfNoneMatch: '*'
    });
    expect(JSON.parse(String(command.input.Body))).toMatchObject({
      kind: 'consolidated',
      block: BLOCK
    });
  });

  it.each([412, 409])(
    'reports a marker already there (HTTP %s)',
    async (status) => {
      mockSend.mockRejectedValue(s3Error(status));

      await expect(markers.claim('wallets', BLOCK)).resolves.toBe(false);
    }
  );

  it('fails when the store cannot tell', async () => {
    mockSend.mockRejectedValue(s3Error(503));

    await expect(markers.claim('wallets', BLOCK)).rejects.toThrow();
    mockSend.mockRejectedValue(s3Error(403, 'AccessDenied'));
    await expect(markers.exists('wallets', BLOCK)).rejects.toThrow();
  });

  it('reads whether a marker exists', async () => {
    mockSend.mockResolvedValueOnce({});
    await expect(markers.exists('wallets', BLOCK)).resolves.toBe(true);
    const [command] = mockSend.mock.calls[0] as [HeadObjectCommand];
    expect(command).toBeInstanceOf(HeadObjectCommand);
    expect(command.input).toEqual({
      Bucket: BUCKET,
      Key: `tdh-upload-markers/wallets/${BLOCK}.json`
    });

    mockSend.mockRejectedValueOnce(s3Error(404, 'NotFound'));
    await expect(markers.exists('wallets', BLOCK)).resolves.toBe(false);
  });

  it('notes the URL on the marker without a condition', async () => {
    mockSend.mockResolvedValue({});

    await markers.complete('wallets', BLOCK, 'https://example.invalid/tx');

    const [command] = mockSend.mock.calls[0] as [PutObjectCommand];
    expect(command.input.IfNoneMatch).toBeUndefined();
    expect(JSON.parse(String(command.input.Body))).toMatchObject({
      url: 'https://example.invalid/tx'
    });
  });

  it('refuses to answer, and so to allow an upload, without a bucket', async () => {
    const unset = new S3TdhUploadMarkers(() => undefined);

    await expect(unset.exists('wallets', BLOCK)).rejects.toThrow(
      'no paid upload without a marker'
    );
    await expect(unset.claim('wallets', BLOCK)).rejects.toThrow(
      'no paid upload without a marker'
    );
    expect(mockSend).not.toHaveBeenCalled();
  });
});
