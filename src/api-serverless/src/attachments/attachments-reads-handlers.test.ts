import express, { NextFunction, Request, Response } from 'express';
import { Server } from 'node:http';
import { AuthenticationContext } from '@/auth-context';
import { ApiCompliantException, apiCompliantErrorBody } from '@/exceptions';

const mockAuthenticationContext = jest.fn();
const mockProfileIdOfWallet = jest.fn();
jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: mockAuthenticationContext,
  getAuthenticatedProfileIdOrNull: mockProfileIdOfWallet,
  maybeAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next(),
  // A signed-in wallet passes, with or without a profile.
  needsAuthenticatedUser:
    () => async (_req: Request, res: Response, next: NextFunction) => {
      const auth = await mockAuthenticationContext();
      if (
        auth.authenticatedWallet === null &&
        !auth.isUserFullyAuthenticated()
      ) {
        res.status(401).send({ error: 'Authentication required' });
        return;
      }
      next();
    }
}));
import { mapAttachmentToApiAttachment } from '@/api/attachments/attachments.mappers';
import { attachmentsDb } from '@/attachments/attachments.db';
import {
  AttachmentEntity,
  AttachmentKind,
  AttachmentStatus
} from '@/entities/IAttachment';

import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const responseContract = failOnResponseMismatches();

jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .lazySpecValidatorSet()
}));

async function get(path: string): Promise<{ status: number; body: unknown }> {
  const app = express();
  app.use(generatedOpenApiRoutes);
  app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof ApiCompliantException) {
      res.status(err.getStatusCode()).send(apiCompliantErrorBody(err));
      return;
    }
    next(err);
  });
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected test server to listen on a TCP port');
    }
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`);
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const anonymous = AuthenticationContext.notAuthenticated();
const member = AuthenticationContext.fromProfileId('member');
const noProfile = new AuthenticationContext({
  authenticatedWallet: '0xnoprofile',
  authenticatedProfileId: null,
  roleProfileId: null,
  activeProxyActions: []
});

const validationEnv = {
  OPENAPI_REQUEST_VALIDATION: process.env.OPENAPI_REQUEST_VALIDATION,
  OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE:
    process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE
};
beforeAll(() => {
  process.env.OPENAPI_REQUEST_VALIDATION = 'log';
  process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE = '1';
});
afterAll(() => {
  for (const [name, value] of Object.entries(validationEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
beforeEach(() => {
  jest.clearAllMocks();
  mockAuthenticationContext.mockResolvedValue(member);
});
afterEach(() => jest.restoreAllMocks());

describe('GET /attachments/{attachment_id} on the generated router', () => {
  it('refuses without sign-in', async () => {
    mockAuthenticationContext.mockResolvedValue(anonymous);

    await expect(get('/attachments/a1')).resolves.toEqual({
      status: 401,
      body: { error: 'Authentication required' }
    });
  });

  it('answers 404 to a wallet without a profile', async () => {
    mockAuthenticationContext.mockResolvedValue(noProfile);
    mockProfileIdOfWallet.mockResolvedValue(null);
    const find = jest.spyOn(attachmentsDb, 'findAttachmentById');

    await expect(get('/attachments/a1')).resolves.toEqual({
      status: 404,
      body: { error: 'Attachment a1 not found' }
    });
    expect(find).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', null],
    ['someone else', { id: 'a1', owner_profile_id: 'other' }]
  ])('answers 404 for an attachment that is %s', async (_, attachment) => {
    mockProfileIdOfWallet.mockResolvedValue('member');
    jest
      .spyOn(attachmentsDb, 'findAttachmentById')
      .mockResolvedValue(
        attachment as Awaited<
          ReturnType<typeof attachmentsDb.findAttachmentById>
        >
      );

    await expect(get('/attachments/a1')).resolves.toEqual({
      status: 404,
      body: { error: 'Attachment a1 not found' }
    });
  });

  it('answers the caller own attachment in the API shape', async () => {
    mockProfileIdOfWallet.mockResolvedValue('member');
    const attachment: AttachmentEntity = {
      id: 'a1',
      owner_profile_id: 'member',
      original_file_name: 'report.pdf',
      kind: AttachmentKind.PDF,
      declared_mime: 'application/pdf',
      detected_mime: null,
      status: AttachmentStatus.UPLOADING,
      original_bucket: 'private-bucket',
      original_key: 'attachments/report.pdf',
      size_bytes: null,
      sha256: null,
      guardduty_status: null,
      verdict: null,
      ipfs_cid: null,
      ipfs_url: null,
      error_reason: null,
      created_at: 1,
      updated_at: 1
    };
    const find = jest
      .spyOn(attachmentsDb, 'findAttachmentById')
      .mockResolvedValue(attachment);

    await expect(get('/attachments/a1')).resolves.toEqual({
      status: 200,
      body: mapAttachmentToApiAttachment(attachment)
    });
    expect(find).toHaveBeenCalledWith('a1');
  });
});
