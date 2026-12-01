import {
  DeleteObjectCommand,
  HeadObjectCommand,
  PutObjectCommand
} from '@aws-sdk/client-s3';

const mockSend = jest.fn();
jest.mock('@/s3.client', () => ({
  getS3: () => ({ send: (...args: unknown[]) => mockSend(...args) })
}));

import {
  markerStage,
  S3TdhUploadMarkers,
  TdhUploadKind
} from './tdh-upload-markers';

const BUCKET = 'example-bucket';
const BLOCK = 23_900_000;
const DATE = '20261130';
const ref = (kind: TdhUploadKind) => ({ kind, date: DATE, block: BLOCK });

function s3Error(status: number, name = 'S3ServiceException') {
  return Object.assign(new Error(name), {
    name,
    $metadata: { httpStatusCode: status }
  });
}

function sent(i = 0): PutObjectCommand {
  return mockSend.mock.calls[i][0] as PutObjectCommand;
}

describe('S3TdhUploadMarkers', () => {
  const markers = new S3TdhUploadMarkers(
    () => BUCKET,
    () => 'prod'
  );

  beforeEach(() => {
    mockSend.mockReset();
  });

  it('claims with a conditional write keyed by kind and date, so one date is paid for once', async () => {
    mockSend.mockResolvedValue({ ETag: '"claim-etag"' });

    await expect(markers.claim(ref('consolidated'))).resolves.toEqual({
      etag: '"claim-etag"'
    });

    expect(sent()).toBeInstanceOf(PutObjectCommand);
    expect(sent().input).toMatchObject({
      Bucket: BUCKET,
      Key: `tdh-upload-markers/prod/consolidated/${DATE}.json`,
      IfNoneMatch: '*'
    });
    expect(JSON.parse(String(sent().input.Body))).toMatchObject({
      kind: 'consolidated',
      date: DATE,
      block: BLOCK
    });
  });

  it.each([412, 409])(
    'reports a marker already there (HTTP %s)',
    async (status) => {
      mockSend.mockRejectedValue(s3Error(status));

      await expect(markers.claim(ref('wallets'))).resolves.toBeNull();
    }
  );

  it('never looks a marker up, so a 403 for a missing key (no s3:ListBucket) cannot stop a claim', async () => {
    // S3 answers a HEAD of a missing key with 403 without s3:ListBucket.
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof HeadObjectCommand) {
        throw s3Error(403, 'Forbidden');
      }
      return {};
    });

    await expect(markers.claim(ref('wallets'))).resolves.not.toBeNull();
    expect(
      mockSend.mock.calls.filter(([c]) => c instanceof HeadObjectCommand)
    ).toHaveLength(0);
  });

  it('fails when the store cannot tell', async () => {
    mockSend.mockRejectedValue(s3Error(503));
    await expect(markers.claim(ref('wallets'))).rejects.toThrow();
    mockSend.mockRejectedValue(s3Error(403, 'AccessDenied'));
    await expect(markers.claim(ref('wallets'))).rejects.toThrow();
  });

  it('records the signed transaction id, and then the URL, on its own marker', async () => {
    mockSend.mockResolvedValue({});

    await markers.record(ref('wallets'), 'tx-1');
    await markers.complete(ref('wallets'), 'tx-1', 'https://ardrive.net/tx-1');

    expect(sent(0).input.IfNoneMatch).toBeUndefined();
    expect(JSON.parse(String(sent(0).input.Body))).toMatchObject({
      transactionId: 'tx-1'
    });
    expect(JSON.parse(String(sent(1).input.Body))).toMatchObject({
      transactionId: 'tx-1',
      url: 'https://ardrive.net/tx-1'
    });
  });

  it("releases only its own claim, with a delete conditional on the claim's ETag", async () => {
    mockSend.mockResolvedValue({});

    await expect(
      markers.release(ref('wallets'), { etag: '"claim-etag"' })
    ).resolves.toBe(true);

    expect(sent()).toBeInstanceOf(DeleteObjectCommand);
    expect(sent().input).toEqual({
      Bucket: BUCKET,
      Key: `tdh-upload-markers/prod/wallets/${DATE}.json`,
      IfMatch: '"claim-etag"'
    });
  });

  it.each([
    [412, false],
    [409, false],
    [404, true]
  ])(
    'keeps a marker that changed since the claim, or a racing write or delete (HTTP %s: released %s)',
    async (status, released) => {
      mockSend.mockRejectedValue(s3Error(status));

      await expect(
        markers.release(ref('wallets'), { etag: '"claim-etag"' })
      ).resolves.toBe(released);
    }
  );

  it("never deletes without the claim's ETag, and fails when S3 cannot tell", async () => {
    await expect(markers.release(ref('wallets'), {})).resolves.toBe(false);
    expect(mockSend).not.toHaveBeenCalled();

    mockSend.mockRejectedValue(s3Error(403, 'AccessDenied'));
    await expect(
      markers.release(ref('wallets'), { etag: '"claim-etag"' })
    ).rejects.toThrow();
  });

  it('refuses to answer, and so to allow an upload, without a bucket', async () => {
    const unset = new S3TdhUploadMarkers(() => undefined);

    await expect(unset.claim(ref('wallets'))).rejects.toThrow(
      'no paid upload without a marker'
    );
    await expect(unset.record(ref('wallets'), 'tx')).rejects.toThrow(
      'no paid upload without a marker'
    );
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('markerStage', () => {
  it('keys markers by stage, shared by the functions of one stage', () => {
    expect(markerStage('tdhLoop_prod', true)).toBe('prod');
    expect(markerStage('populateHistoricConsolidatedTdh_prod', true)).toBe(
      'prod'
    );
    expect(markerStage('tdhLoop_staging', true)).toBe('staging');
    // Off Lambda (local runs and tests): anything unusable is local.
    expect(markerStage(undefined, false)).toBe('local');
    expect(markerStage('', false)).toBe('local');
    expect(markerStage('tdhLoop_../x', false)).toBe('local');
    const staging = new S3TdhUploadMarkers(
      () => BUCKET,
      () => markerStage('tdhLoop_staging')
    );
    const prod = new S3TdhUploadMarkers(
      () => BUCKET,
      () => markerStage('tdhLoop_prod')
    );
    expect(staging.describe(ref('wallets'))).not.toBe(
      prod.describe(ref('wallets'))
    );
  });

  it.each([undefined, '', 'tdhLoop', 'tdhLoop_local', 'tdhLoop_dev', 'x_../y'])(
    'on Lambda refuses %j, before any claim',
    async (sentryEnvironment) => {
      expect(() => markerStage(sentryEnvironment, true)).toThrow(
        'SENTRY_ENVIRONMENT ending in _prod or _staging'
      );
      mockSend.mockReset();
      const markers = new S3TdhUploadMarkers(
        () => BUCKET,
        () => markerStage(sentryEnvironment, true)
      );
      await expect(markers.claim(ref('wallets'))).rejects.toThrow(
        '_prod or _staging'
      );
      expect(mockSend).not.toHaveBeenCalled();
    }
  );
});
