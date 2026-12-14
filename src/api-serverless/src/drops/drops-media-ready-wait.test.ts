jest.mock('../auth/auth', () => ({
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getAuthenticatedProfileIdOrNull: jest.fn(async () => 'profile-1')
}));
jest.mock('../media/upload-media.service', () => ({
  uploadMediaService: { completeMultipartUpload: jest.fn() }
}));
jest.mock('@/drops/drop-media-uploads.db', () => ({
  dropMediaUploadsDb: { findById: jest.fn(), findByIdOnPrimary: jest.fn() }
}));
jest.mock('@/api/media/media-upload-ready-wait', () => ({
  ...jest.requireActual('@/api/media/media-upload-ready-wait'),
  mediaUploadReadyWait: { untilSettled: jest.fn(), settleCompletion: jest.fn() }
}));

import express from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { getAuthenticatedProfileIdOrNull } from '@/api/auth/auth';
import { ApiDropMediaStatus } from '@/api/generated/models/ApiDropMediaStatus';
import type { GetDropMediaUploadStatusRequest } from '@/api/generated/routes/operations';
import { mediaUploadReadyWait } from '@/api/media/media-upload-ready-wait';
import { dropMediaUploadsDb } from '@/drops/drop-media-uploads.db';
import {
  DropMediaUploadEntity,
  DropMediaUploadStatus
} from '@/entities/IDropMediaUpload';
import { Timer } from '@/time';
import { uploadMediaService } from '../media/upload-media.service';
import { handleGetDropMediaUploadStatus } from './drops-media.handlers';
import dropsMediaRoutes from './drops-media.routes';

function upload(
  status: DropMediaUploadStatus,
  patch: Partial<DropMediaUploadEntity> = {}
): DropMediaUploadEntity {
  return {
    id: '7d3f0c55-7b6f-4a3e-9d55-3c0b6a1a2f10',
    profile_id: 'profile-1',
    public_url: 'https://media.example/drops/7d3f/7d3f.jpg',
    declared_mime_type: 'image/jpeg',
    status,
    error_reason: null,
    ...patch
  } as DropMediaUploadEntity;
}

describe('drop media routes hold a processing image', () => {
  let server: Server;
  let url: string;
  const findOnPrimary = jest.mocked(dropMediaUploadsDb.findByIdOnPrimary);
  const findOnReplica = jest.mocked(dropMediaUploadsDb.findById);
  const untilSettled = jest.mocked(mediaUploadReadyWait.untilSettled);
  const settleCompletion = jest.mocked(mediaUploadReadyWait.settleCompletion);
  const complete = jest.mocked(uploadMediaService.completeMultipartUpload);

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).timer = new Timer(`${req.method} ${req.url}`);
      next();
    });
    // The status GET is generated from the spec; this mounts its handler
    // the way the generated router does, after auth.
    app.get('/drop-media/uploads/:media_upload_id', (req, res, next) => {
      handleGetDropMediaUploadStatus(
        req as unknown as GetDropMediaUploadStatusRequest
      ).then((body) => res.send(body), next);
    });
    app.use('/drop-media', dropsMediaRoutes);
    app.use(customErrorMiddleware());
    server = await new Promise<Server>((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/drop-media`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    for (const mock of [
      findOnPrimary,
      findOnReplica,
      untilSettled,
      settleCompletion,
      complete
    ]) {
      mock.mockReset();
    }
  });

  const status = () =>
    fetch(`${url}/uploads/7d3f0c55-7b6f-4a3e-9d55-3c0b6a1a2f10`);

  it('reads an unfinished upload on the primary and answers with the settled state', async () => {
    findOnReplica.mockResolvedValue(upload(DropMediaUploadStatus.UPLOADING));
    findOnPrimary.mockResolvedValue(upload(DropMediaUploadStatus.PROCESSING));
    untilSettled.mockResolvedValue(
      upload(DropMediaUploadStatus.FAILED, {
        error_reason: 'This image file is damaged'
      })
    );

    const response = await status();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      media_url: 'https://media.example/drops/7d3f/7d3f.jpg',
      mime_type: 'image/jpeg',
      media_upload_id: '7d3f0c55-7b6f-4a3e-9d55-3c0b6a1a2f10',
      media_status: ApiDropMediaStatus.Failed,
      media_error: 'This image file is damaged'
    });
    // The replica's row was stale; the primary's row is held.
    expect(findOnPrimary).toHaveBeenCalledWith(
      '7d3f0c55-7b6f-4a3e-9d55-3c0b6a1a2f10'
    );
    expect(untilSettled).toHaveBeenCalledWith(
      expect.objectContaining({ status: DropMediaUploadStatus.PROCESSING }),
      expect.any(Timer)
    );
  });

  it.each([DropMediaUploadStatus.READY, DropMediaUploadStatus.FAILED])(
    'answers a %s upload from the replica without the primary',
    async (finished) => {
      findOnReplica.mockResolvedValue(upload(finished));
      untilSettled.mockImplementation(async (row) => row);

      const response = await status();

      expect(response.status).toBe(200);
      expect(
        ((await response.json()) as { media_status: string }).media_status
      ).toBe(finished);
      expect(findOnPrimary).not.toHaveBeenCalled();
    }
  );

  it('finds an upload the replica does not have yet on the primary', async () => {
    findOnReplica.mockResolvedValue(null);
    findOnPrimary.mockResolvedValue(upload(DropMediaUploadStatus.UPLOADING));
    untilSettled.mockImplementation(async (row) => row);

    const response = await status();

    expect(response.status).toBe(200);
    expect(
      ((await response.json()) as { media_status: string }).media_status
    ).toBe(ApiDropMediaStatus.Uploading);
  });

  it('answers 404 without holding when the upload does not exist', async () => {
    findOnReplica.mockResolvedValue(null);
    findOnPrimary.mockResolvedValue(null);

    expect((await status()).status).toBe(404);
    expect(untilSettled).not.toHaveBeenCalled();
  });

  it("answers 403 without holding for another profile's upload", async () => {
    findOnReplica.mockResolvedValue(
      upload(DropMediaUploadStatus.PROCESSING, { profile_id: 'profile-2' })
    );
    findOnPrimary.mockResolvedValue(
      upload(DropMediaUploadStatus.PROCESSING, { profile_id: 'profile-2' })
    );

    expect((await status()).status).toBe(403);
    expect(untilSettled).not.toHaveBeenCalled();
  });

  it('answers 403 before any read for a caller without a profile', async () => {
    jest.mocked(getAuthenticatedProfileIdOrNull).mockResolvedValueOnce(null);

    const response = await status();

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'Please create a profile first'
    });
    expect(findOnReplica).not.toHaveBeenCalled();
  });

  it('answers 400 for an id that is not a UUID', async () => {
    expect((await fetch(`${url}/uploads/not-a-uuid`)).status).toBe(400);
    expect(findOnReplica).not.toHaveBeenCalled();
  });

  it('answers completion with the outcome the hold saw', async () => {
    const processing = {
      media_url: 'https://media.example/drops/7d3f/7d3f.jpg',
      mime_type: 'image/jpeg',
      media_upload_id: '7d3f0c55-7b6f-4a3e-9d55-3c0b6a1a2f10',
      media_status: ApiDropMediaStatus.Processing
    };
    const ready = { ...processing, media_status: ApiDropMediaStatus.Ready };
    complete.mockResolvedValue(processing);
    settleCompletion.mockResolvedValue(ready);

    const response = await fetch(`${url}/multipart-upload/completion`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        upload_id: 'upload-1',
        key: 'drops/7d3f/7d3f.jpg',
        parts: [{ etag: '"etag-1"', part_no: 1 }]
      })
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(ready);
    expect(settleCompletion).toHaveBeenCalledWith(
      processing,
      expect.any(Timer)
    );
  });
});
