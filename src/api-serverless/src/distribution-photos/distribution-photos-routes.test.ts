import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  fetchDistributionPhotos,
  saveDistributionPhotos
} from '@/api/distribution-photos/api.distribution_photos.db';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { uploadMediaService } from '@/api/media/upload-media.service';
import { giveReadReplicaTimeToCatchUp } from '@/api/api-helpers';
import { authenticateSubscriptionsAdmin } from '@/api/subscriptions/api.subscriptions.allowlist';
import { ApiCompliantException } from '@/exceptions';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';
import { evictRedisCacheForPathWithTimeout } from '@/redis';
import { Timer } from '@/time';

jest.mock('@/api/auth/auth', () => ({
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getAuthenticatedWalletOrNull: () =>
    '0x00000000000000000000000000000000000000aa'
}));
jest.mock('@/api/api-helpers', () => ({
  ...jest.requireActual('@/api/api-helpers'),
  giveReadReplicaTimeToCatchUp: jest.fn()
}));
jest.mock('@/api/distribution-photos/api.distribution_photos.db', () => ({
  fetchDistributionPhotos: jest.fn(),
  saveDistributionPhotos: jest.fn()
}));
jest.mock('@/api/media/upload-media.service', () => ({
  uploadMediaService: {
    createSignedDistributionPhotoUploadUrl: jest.fn(),
    getDistributionPhotoMultipartUploadKeyAndUploadId: jest.fn(),
    getSignedUrlForPartOfMultipartUpload: jest.fn(),
    completeMultipartUpload: jest.fn()
  }
}));
jest.mock('@/api/subscriptions/api.subscriptions.allowlist', () => ({
  authenticateSubscriptionsAdmin: jest.fn()
}));
jest.mock('@/mint-log/mint-log-recorder', () => ({
  mintLogRecorder: { write: jest.fn() }
}));
jest.mock('@/redis', () => ({
  ...jest.requireActual('@/redis'),
  redisGet: jest.fn().mockResolvedValue(null),
  redisCached: jest.fn(),
  evictRedisCacheForPathWithTimeout: jest.fn()
}));

const contract = '0x33fd426905f149f8376e227d0c9d3340aad17af1';
const photosPath = `/api/distribution_photos/${contract}/7`;

async function call(method: 'GET' | 'POST', path: string, body?: unknown) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).timer = new Timer(`${req.method} ${req.url}`);
    next();
  });
  // Mounted under /api as the API mounts the generated router.
  app.use('/api', generatedOpenApiRoutes);
  app.use(
    (
      err: Error,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      res.status(
        err instanceof ApiCompliantException ? err.getStatusCode() : 500
      );
      res.json({ error: err.message });
    }
  );
  const server = await new Promise<ReturnType<typeof app.listen>>(
    (resolve, reject) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
      listening.on('error', reject);
    }
  );
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

function completePhotos(body: unknown) {
  return call('POST', `${photosPath}/complete`, body);
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(authenticateSubscriptionsAdmin).mockReturnValue(true);
  jest.mocked(giveReadReplicaTimeToCatchUp).mockResolvedValue(undefined);
  jest
    .mocked(mintLogRecorder.write)
    .mockImplementation((_spec, write) => write());
  jest.mocked(evictRedisCacheForPathWithTimeout).mockResolvedValue({
    success: true,
    elapsed_ms: 0
  });
});

it('clears only the requested gallery through the recorded write and invalidates its reads', async () => {
  const steps: string[] = [];
  jest.mocked(mintLogRecorder.write).mockImplementationOnce((_spec, write) => {
    steps.push('record');
    return write();
  });
  jest.mocked(saveDistributionPhotos).mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    steps.push('saved');
  });
  jest.mocked(giveReadReplicaTimeToCatchUp).mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    steps.push('replica ready');
  });
  const evict = async () => {
    steps.push('evict');
    return { success: true, elapsed_ms: 0 };
  };
  jest
    .mocked(evictRedisCacheForPathWithTimeout)
    .mockImplementationOnce(evict)
    .mockImplementationOnce(evict);

  await expect(completePhotos({ photos: [] })).resolves.toEqual({
    status: 200,
    body: { success: true, photos: [] }
  });
  expect(saveDistributionPhotos).toHaveBeenCalledWith(contract, 7, []);
  expect(mintLogRecorder.write).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: 'dist.photos',
      intent: expect.objectContaining({ body: { photos: [] } })
    }),
    expect.any(Function)
  );
  expect(evictRedisCacheForPathWithTimeout).toHaveBeenCalledWith(
    expect.objectContaining({ path: photosPath })
  );
  expect(evictRedisCacheForPathWithTimeout).toHaveBeenCalledWith(
    expect.objectContaining({
      path: `/api/distributions/${contract}/7/overview`
    })
  );
  expect(steps).toEqual(['record', 'saved', 'replica ready', 'evict', 'evict']);
});

it('propagates a failed gallery write without invalidating its reads', async () => {
  jest
    .mocked(saveDistributionPhotos)
    .mockRejectedValueOnce(new Error('Could not save gallery'));

  await expect(completePhotos({ photos: [] })).resolves.toEqual({
    status: 500,
    body: { error: 'Could not save gallery' }
  });
  expect(giveReadReplicaTimeToCatchUp).not.toHaveBeenCalled();
  expect(evictRedisCacheForPathWithTimeout).not.toHaveBeenCalled();
});

it.each([{}, { photos: [{}] }])(
  'rejects invalid photo payload %j before writing',
  async (body) => {
    expect((await completePhotos(body)).status).toBe(400);
    expect(saveDistributionPhotos).not.toHaveBeenCalled();
  }
);

it('rejects clearing without distribution admin permission', async () => {
  jest.mocked(authenticateSubscriptionsAdmin).mockReturnValue(false);
  expect((await completePhotos({ photos: [] })).status).toBe(403);
  expect(saveDistributionPhotos).not.toHaveBeenCalled();
});

const PREP_BODY = { content_type: 'image/webp', file_name: 'photo.webp' };
const UPLOAD = { upload_id: 'upload-1', key: 'distribution/photo.webp' };
const ADMIN_WRITES: [string, unknown][] = [
  ['prep', PREP_BODY],
  ['multipart-upload', PREP_BODY],
  ['multipart-upload/part', { ...UPLOAD, part_no: 1 }],
  [
    'multipart-upload/completion',
    { ...UPLOAD, parts: [{ etag: '"etag-1"', part_no: 1 }] }
  ],
  ['complete', { photos: [] }]
];

it.each(ADMIN_WRITES)(
  'refuses POST %s to a caller who is not a Subscription Admin',
  async (suffix, body) => {
    jest.mocked(authenticateSubscriptionsAdmin).mockReturnValue(false);
    await expect(
      call('POST', `${photosPath}/${suffix}`, body)
    ).resolves.toEqual({
      status: 403,
      body: { error: 'Only Subscription Admins can upload photos' }
    });
    expect(
      uploadMediaService.createSignedDistributionPhotoUploadUrl
    ).not.toHaveBeenCalled();
    expect(saveDistributionPhotos).not.toHaveBeenCalled();
  }
);

it.each(['prep', 'multipart-upload', 'complete'])(
  'answers POST %s for a card id that is not a number with 400',
  async (suffix) => {
    const body = ADMIN_WRITES.find(([it]) => it === suffix)![1];
    await expect(
      call('POST', `/api/distribution_photos/${contract}/x/${suffix}`, body)
    ).resolves.toEqual({
      status: 400,
      body: { error: 'Invalid nft_id parameter' }
    });
  }
);

it('signs a photo upload URL for the card with 200', async () => {
  const signed = {
    upload_url: 'https://s3.example/upload',
    content_type: 'image/webp',
    media_url: 'https://media.example/photo.webp'
  };
  jest
    .mocked(uploadMediaService.createSignedDistributionPhotoUploadUrl)
    .mockResolvedValue(signed);

  await expect(call('POST', `${photosPath}/prep`, PREP_BODY)).resolves.toEqual({
    status: 200,
    body: signed
  });
  expect(
    uploadMediaService.createSignedDistributionPhotoUploadUrl
  ).toHaveBeenCalledWith({
    ...PREP_BODY,
    contract,
    card_id: 7
  });
});

it('starts, signs a part of and completes a multipart upload with 200', async () => {
  jest
    .mocked(
      uploadMediaService.getDistributionPhotoMultipartUploadKeyAndUploadId
    )
    .mockResolvedValue({ key: UPLOAD.key, upload_id: UPLOAD.upload_id });
  jest
    .mocked(uploadMediaService.getSignedUrlForPartOfMultipartUpload)
    .mockResolvedValue('https://s3.example/part');
  jest
    .mocked(uploadMediaService.completeMultipartUpload)
    .mockResolvedValue({ media_url: 'https://media.example/photo.webp' });
  const [, start] = ADMIN_WRITES[1];
  const [, part] = ADMIN_WRITES[2];
  const [, completion] = ADMIN_WRITES[3];

  await expect(
    call('POST', `${photosPath}/multipart-upload`, start)
  ).resolves.toEqual({ status: 200, body: UPLOAD });
  await expect(
    call('POST', `${photosPath}/multipart-upload/part`, part)
  ).resolves.toEqual({
    status: 200,
    body: { upload_url: 'https://s3.example/part' }
  });
  await expect(
    call('POST', `${photosPath}/multipart-upload/completion`, completion)
  ).resolves.toEqual({
    status: 200,
    body: { media_url: 'https://media.example/photo.webp' }
  });
  expect(
    uploadMediaService.getSignedUrlForPartOfMultipartUpload
  ).toHaveBeenCalledWith(
    expect.objectContaining({
      distributionPhoto: { contract, cardId: 7 }
    })
  );
});

it('answers GET with the page and a next link built from the request URL', async () => {
  jest.mocked(fetchDistributionPhotos).mockResolvedValue({
    count: 3,
    page: 1,
    next: 'true',
    data: [{ id: 1 }]
  } as any);

  const answer = await call('GET', `${photosPath}?page_size=1`);

  expect(answer.status).toBe(200);
  expect(answer.body).toEqual({
    count: 3,
    page: 1,
    next: expect.stringContaining(`${photosPath}?page_size=1&page=2`),
    data: [{ id: 1 }]
  });
  // The old route passed the card id on as Express parsed it.
  expect(fetchDistributionPhotos).toHaveBeenCalledWith(contract, '7', 1, 1);
});
