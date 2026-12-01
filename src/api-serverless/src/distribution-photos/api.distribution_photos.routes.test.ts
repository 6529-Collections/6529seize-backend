import express from 'express';
import type { AddressInfo } from 'node:net';
import { saveDistributionPhotos } from '@/api/distribution-photos/api.distribution_photos.db';
import router from '@/api/distribution-photos/api.distribution_photos.routes';
import { giveReadReplicaTimeToCatchUp } from '@/api/api-helpers';
import { authenticateSubscriptionsAdmin } from '@/api/subscriptions/api.subscriptions.allowlist';
import { ApiCompliantException } from '@/exceptions';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';
import { evictRedisCacheForPathWithTimeout } from '@/redis';

jest.mock('@/api/auth/auth', () => ({
  needsAuthenticatedUser:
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
  saveDistributionPhotos: jest.fn()
}));
jest.mock('@/api/media/upload-media.service', () => ({
  uploadMediaService: {}
}));
jest.mock('@/api/subscriptions/api.subscriptions.allowlist', () => ({
  authenticateSubscriptionsAdmin: jest.fn()
}));
jest.mock('@/mint-log/mint-log-recorder', () => ({
  mintLogRecorder: { write: jest.fn() }
}));
jest.mock('@/redis', () => ({
  evictRedisCacheForPathWithTimeout: jest.fn()
}));

const contract = '0x33fd426905f149f8376e227d0c9d3340aad17af1';
const photosPath = `/api/distribution_photos/${contract}/7`;

async function completePhotos(body: unknown) {
  const app = express();
  app.use(express.json());
  app.use('/api/distribution_photos', router);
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
    const response = await fetch(
      `http://127.0.0.1:${port}${photosPath}/complete`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }
    );
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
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
