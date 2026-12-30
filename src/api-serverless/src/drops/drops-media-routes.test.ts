import express from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { getAuthenticatedProfileIdOrNull } from '@/api/auth/auth';
import { ApiDropMediaStatus } from '@/api/generated/models/ApiDropMediaStatus';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { uploadMediaService } from '@/api/media/upload-media.service';
import { mediaUploadReadyWait } from '@/api/media/media-upload-ready-wait';
import { Timer } from '@/time';

jest.mock('@/api/auth/auth', () => ({
  getAuthenticatedProfileIdOrNull: jest.fn(),
  getAuthenticationContext: jest.fn(),
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next()
}));
jest.mock('@/api/media/upload-media.service', () => ({
  uploadMediaService: {
    createSingedDropMediaUploadUrl: jest.fn(),
    getDropMediaMultipartUploadKeyAndUploadId: jest.fn(),
    getSignedUrlForPartOfMultipartUpload: jest.fn(),
    completeMultipartUpload: jest.fn()
  }
}));
jest.mock('@/api/media/media-upload-ready-wait', () => ({
  mediaUploadReadyWait: { settleCompletion: jest.fn() }
}));

const profileId = jest.mocked(getAuthenticatedProfileIdOrNull);
const prep = jest.mocked(uploadMediaService.createSingedDropMediaUploadUrl);
const startUpload = jest.mocked(
  uploadMediaService.getDropMediaMultipartUploadKeyAndUploadId
);
const partUrl = jest.mocked(
  uploadMediaService.getSignedUrlForPartOfMultipartUpload
);
const complete = jest.mocked(uploadMediaService.completeMultipartUpload);
const settleCompletion = jest.mocked(mediaUploadReadyWait.settleCompletion);

const KEY = 'drops/author_profile-1/media-1.png';
const BODIES = {
  '/drop-media/prep': {
    content_type: 'video/mp4',
    file_name: 'clip.mp4',
    purpose: 'decision_entry'
  },
  '/drop-media/multipart-upload': {
    content_type: 'image/png',
    file_name: 'picture.png',
    purpose: 'decision_entry'
  },
  '/drop-media/multipart-upload/part': {
    upload_id: 'upload-1',
    key: KEY,
    part_no: 1
  },
  '/drop-media/multipart-upload/completion': {
    upload_id: 'upload-1',
    key: KEY,
    parts: [{ etag: '"etag-1"', part_no: 1 }]
  }
};
type DropMediaPath = keyof typeof BODIES;
const PATHS = Object.keys(BODIES) as DropMediaPath[];

let server: Server;
let baseUrl: string;

function post(path: DropMediaPath, body: unknown = BODIES[path]) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).timer = new Timer(`${req.method} ${req.url}`);
    next();
  });
  app.use(generatedOpenApiRoutes);
  app.use(customErrorMiddleware());
  server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

beforeEach(() => {
  jest.clearAllMocks();
  profileId.mockResolvedValue('profile-1');
});

describe('POST /drop-media/prep', () => {
  it('signs a single-PUT URL for the caller and passes the purpose on', async () => {
    const signed = {
      upload_url: 'https://s3.example/upload',
      content_type: 'video/mp4',
      media_url: 'https://media.example/drops/clip.mp4'
    };
    prep.mockResolvedValue(signed);

    const response = await post('/drop-media/prep');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(signed);
    expect(prep).toHaveBeenCalledWith({
      content_type: 'video/mp4',
      file_name: 'clip.mp4',
      author_id: 'profile-1',
      purpose: 'decision_entry'
    });
  });

  it('refuses a file type drops do not take', async () => {
    const response = await post('/drop-media/prep', {
      content_type: 'application/x-msdownload',
      file_name: 'tool.exe'
    });

    expect(response.status).toBe(400);
    expect(prep).not.toHaveBeenCalled();
  });
});

describe('POST /drop-media/multipart-upload', () => {
  it('starts the upload for the caller and passes the purpose on', async () => {
    const upload = {
      key: KEY,
      upload_id: 'upload-1',
      media_upload_id: 'media-1',
      media_status: ApiDropMediaStatus.Uploading
    };
    startUpload.mockResolvedValue(upload);

    const response = await post('/drop-media/multipart-upload');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(upload);
    expect(startUpload).toHaveBeenCalledWith({
      content_type: 'image/png',
      file_name: 'picture.png',
      author_id: 'profile-1',
      purpose: 'decision_entry'
    });
  });

  it('refuses a body without a content type', async () => {
    const response = await post('/drop-media/multipart-upload', {
      file_name: 'picture.png'
    });

    expect(response.status).toBe(400);
    expect(startUpload).not.toHaveBeenCalled();
  });
});

describe('POST /drop-media/multipart-upload/part', () => {
  it('signs the part for the caller', async () => {
    partUrl.mockResolvedValue('https://s3.example/part-1');

    const response = await post('/drop-media/multipart-upload/part');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      upload_url: 'https://s3.example/part-1'
    });
    expect(partUrl).toHaveBeenCalledWith({
      upload_id: 'upload-1',
      key: KEY,
      part_no: 1,
      authenticatedProfileId: 'profile-1'
    });
  });

  it('refuses a part number below 1', async () => {
    const response = await post('/drop-media/multipart-upload/part', {
      upload_id: 'upload-1',
      key: KEY,
      part_no: 0
    });

    expect(response.status).toBe(400);
    expect(partUrl).not.toHaveBeenCalled();
  });
});

describe('POST /drop-media/multipart-upload/completion', () => {
  it('holds the image for its outcome', async () => {
    const processing = {
      media_url: `https://media.example/${KEY}`,
      mime_type: 'image/png',
      media_upload_id: 'media-1',
      media_status: ApiDropMediaStatus.Processing
    };
    const ready = { ...processing, media_status: ApiDropMediaStatus.Ready };
    complete.mockResolvedValue(processing);
    settleCompletion.mockResolvedValue(ready);

    const response = await post('/drop-media/multipart-upload/completion');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(ready);
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({ authenticatedProfileId: 'profile-1' })
    );
    expect(settleCompletion).toHaveBeenCalledWith(
      processing,
      expect.any(Timer)
    );
  });

  it('refuses a completion without parts', async () => {
    const response = await post('/drop-media/multipart-upload/completion', {
      upload_id: 'upload-1',
      key: KEY,
      parts: []
    });

    expect(response.status).toBe(400);
    expect(complete).not.toHaveBeenCalled();
  });
});

describe('every drop media upload route', () => {
  it.each(PATHS)(
    '%s refuses a caller without a profile with 403',
    async (path) => {
      profileId.mockResolvedValue(null);

      const response = await post(path);

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: 'Please create a profile first'
      });
      for (const service of [prep, startUpload, partUrl, complete]) {
        expect(service).not.toHaveBeenCalled();
      }
    }
  );
});
