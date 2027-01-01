const mockProfileId = jest.fn<Promise<string | null>, []>();
const mockUploads = {
  attachmentKey: jest.fn(),
  createMultipartUpload: jest.fn(),
  getSignedUrlForPartOfMultipartUpload: jest.fn(),
  completeMultipartUpload: jest.fn(),
  readObjectSize: jest.fn()
};
const mockAttachmentsDb = {
  createAttachment: jest.fn(),
  findAttachmentById: jest.fn(),
  findAttachmentByOriginalLocation: jest.fn(),
  updateAttachment: jest.fn()
};
const mockBudget = {
  reserve: jest.fn(),
  release: jest.fn(),
  recordSize: jest.fn()
};

jest.mock('../auth/auth', () => ({
  ...jest.requireActual('../auth/auth'),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getAuthenticatedProfileIdOrNull: () => mockProfileId()
}));
jest.mock('@/api/media/media-upload-budget.service', () => ({
  mediaUploadBudgetService: mockBudget
}));
jest.mock('@/api/attachments/upload-attachments.service', () => ({
  uploadAttachmentsService: mockUploads
}));
jest.mock('@/attachments/attachments.db', () => ({
  attachmentsDb: mockAttachmentsDb
}));
jest.mock('@/attachments/attachments-status-notifier', () => ({
  attachmentsStatusNotifier: { notifyStatusTransition: jest.fn() }
}));

import express from 'express';
import { customErrorMiddleware } from '@/api/api-error-middleware';
// The attachment uploads are generated routes since wave 4.
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { askTestApp } from '@/tests/http-test-server';

function generatedApp() {
  const app = express();
  app.use(express.json());
  app.use(generatedOpenApiRoutes);
  app.use(customErrorMiddleware());
  return app;
}

const KEY = 'test/attachments/incoming/author_profile-1/a-1/original.csv';
const PART = {
  method: 'POST',
  path: '/attachments/multipart-upload/part',
  body: { upload_id: 'session', key: KEY, part_no: 1 }
};
const COMPLETE = {
  method: 'POST',
  path: '/attachments/multipart-upload/completion',
  body: {
    attachment_id: 'a-1',
    upload_id: 'session',
    key: KEY,
    parts: [{ etag: 'e', part_no: 1 }]
  }
};
const START = {
  method: 'POST',
  path: '/attachments/multipart-upload',
  body: { content_type: 'text/csv', file_name: 'list.csv' }
};

describe('attachment upload steps on the generated router', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockProfileId.mockResolvedValue('profile-1');
  });

  it('signs a part for the owner of the upload with 201', async () => {
    mockAttachmentsDb.findAttachmentByOriginalLocation.mockResolvedValue({
      id: 'a-1',
      owner_profile_id: 'profile-1'
    });
    mockUploads.getSignedUrlForPartOfMultipartUpload.mockResolvedValue(
      'https://upload.example/part-1'
    );
    const [answer] = await askTestApp(generatedApp(), [PART]);
    expect([answer.status, answer.text]).toEqual([
      201,
      '{"upload_url":"https://upload.example/part-1"}'
    ]);
    expect(answer.header('content-type')).toEqual([
      'application/json; charset=utf-8'
    ]);
    expect(
      mockUploads.getSignedUrlForPartOfMultipartUpload
    ).toHaveBeenCalledWith({ upload_id: 'session', key: KEY, part_no: 1 });
  });

  it("answers 404 for someone else's upload or an unknown key", async () => {
    mockAttachmentsDb.findAttachmentByOriginalLocation
      .mockResolvedValueOnce({ id: 'a-1', owner_profile_id: 'someone-else' })
      .mockResolvedValueOnce(null);
    const answers = await askTestApp(generatedApp(), [PART, PART]);
    expect(answers.map((a) => [a.status, a.text])).toEqual([
      [404, '{"error":"Attachment upload not found"}'],
      [404, '{"error":"Attachment upload not found"}']
    ]);
    expect(
      mockUploads.getSignedUrlForPartOfMultipartUpload
    ).not.toHaveBeenCalled();
  });

  it('refuses a completion of someone else’s attachment or another key', async () => {
    mockAttachmentsDb.findAttachmentById
      .mockResolvedValueOnce({
        id: 'a-1',
        owner_profile_id: 'someone-else',
        original_key: KEY
      })
      .mockResolvedValueOnce({
        id: 'a-1',
        owner_profile_id: 'profile-1',
        original_key: 'another/key'
      });
    const answers = await askTestApp(generatedApp(), [COMPLETE, COMPLETE]);
    expect(answers.map((a) => [a.status, a.text])).toEqual([
      [404, '{"error":"Attachment a-1 not found"}'],
      [400, '{"error":"Attachment a-1 key does not match"}']
    ]);
    expect(mockUploads.completeMultipartUpload).not.toHaveBeenCalled();
  });

  it('refuses every step without a profile with 403, before the body is read', async () => {
    mockProfileId.mockResolvedValue(null);
    const answers = await askTestApp(generatedApp(), [
      { ...START, body: {} },
      { ...PART, body: {} },
      { ...COMPLETE, body: {} }
    ]);
    expect(answers.map((a) => [a.status, a.text])).toEqual([
      [403, '{"error":"Please create a profile first"}'],
      [403, '{"error":"Please create a profile first"}'],
      [403, '{"error":"Please create a profile first"}']
    ]);
    expect(mockBudget.reserve).not.toHaveBeenCalled();
  });

  it('refuses a type that is not an attachment with 400 before reserving', async () => {
    const [answer] = await askTestApp(generatedApp(), [
      { ...START, body: { content_type: 'image/png', file_name: 'a.png' } }
    ]);
    expect(answer.status).toBe(400);
    expect(mockBudget.reserve).not.toHaveBeenCalled();
    expect(mockUploads.createMultipartUpload).not.toHaveBeenCalled();
  });
});
