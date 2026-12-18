import express, { NextFunction, Request, Response } from 'express';
import { askTestApp } from '@/tests/http-test-server';

const mockWallet = jest.fn<string | null, []>();
jest.mock('@/api/auth/auth', () => ({
  ...jest.requireActual('@/api/auth/auth'),
  maybeAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: Request, res: Response, next: NextFunction) => {
      if (mockWallet() === null) {
        res.status(401).send('Unauthorized');
        return;
      }
      next();
    },
  getAuthenticatedWalletOrNull: () => mockWallet(),
  getWalletOrThrow: () => mockWallet()
}));
const ADMIN = '0x00000000000000000000000000000000000000ad';
jest.mock('@/api/seize-settings', () => ({
  ...jest.requireActual('@/api/seize-settings'),
  getDistributionAdminWallets: () => [ADMIN],
  getClaimsAdminWallets: () => []
}));
jest.mock('@/api/minting-claims/api.minting-claims.db', () => ({
  ...jest.requireActual('@/api/minting-claims/api.minting-claims.db'),
  fetchMintingClaimByClaimId: jest.fn(),
  updateMintingClaim: jest.fn(),
  updateMintingClaimIfNotUploading: jest.fn()
}));
jest.mock('@/api/minting-claims/api.minting-claims.service', () => ({
  ...jest.requireActual('@/api/minting-claims/api.minting-claims.service'),
  patchMintingClaim: jest.fn()
}));
jest.mock('@/api/minting-claims/api.minting-claims.mappers', () => ({
  ...jest.requireActual('@/api/minting-claims/api.minting-claims.mappers'),
  rowToMintingClaim: jest.fn((row: { claim_id: number }) => ({
    claim_id: row.claim_id,
    media_uploading: (row as any).media_uploading ?? false
  }))
}));
jest.mock('@/api/minting-claims/claims-media-arweave-upload-publisher', () => ({
  enqueueClaimMediaArweaveUpload: jest.fn()
}));
jest.mock('@/minting-claims/claims-media-arweave-upload', () => ({
  ...jest.requireActual('@/minting-claims/claims-media-arweave-upload'),
  validateMintingClaimReadyForArweaveUpload: jest.fn()
}));
jest.mock('@/mint-log/mint-log-recorder', () => ({
  mintLogRecorder: {
    write: jest.fn((_spec: unknown, write: () => unknown) => write())
  }
}));
jest.mock('@/api/minting-claims/minting-claim-actions.authorization', () => ({
  assertMintingClaimActionAccess: jest.fn()
}));
jest.mock('@/api/minting-claims/minting-claim-actions.api.service', () => ({
  ...jest.requireActual(
    '@/api/minting-claims/minting-claim-actions.api.service'
  ),
  assertSupportedMintingClaimAction: jest.fn(),
  getSupportedMintingClaimActionTypesOrThrow: jest.fn(),
  upsertMintingClaimActionAndGetResponse: jest.fn()
}));
jest.mock('@/api/minting-claims/minting-claim-actions.route-helpers', () => ({
  ...jest.requireActual(
    '@/api/minting-claims/minting-claim-actions.route-helpers'
  ),
  assertMintingClaimExists: jest.fn()
}));

import { customErrorMiddleware } from '@/api/api-error-middleware';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import {
  fetchMintingClaimByClaimId,
  updateMintingClaimIfNotUploading
} from '@/api/minting-claims/api.minting-claims.db';
import { patchMintingClaim } from '@/api/minting-claims/api.minting-claims.service';
import { enqueueClaimMediaArweaveUpload } from '@/api/minting-claims/claims-media-arweave-upload-publisher';
import { upsertMintingClaimActionAndGetResponse } from '@/api/minting-claims/minting-claim-actions.api.service';
import { LaunchSafetyError } from '@/drop-forge/drop-forge.types';

// Not the Memes contract, so an edit goes straight to the mint log writer.
const CONTRACT = '0x0000000000000000000000000000000000000c01';
const NOT_FOUND = '{"error":"Claim not found"}';

function generatedApp() {
  const app = express();
  app.use(express.json());
  app.use(generatedOpenApiRoutes);
  app.use(customErrorMiddleware());
  return app;
}

const PATCH = {
  method: 'PATCH',
  path: `/minting-claims/${CONTRACT}/claims/7`,
  body: { name: 'New name' }
};
const ARWEAVE = {
  method: 'POST',
  path: `/minting-claims/${CONTRACT}/claims/7/arweave-upload`
};
const ACTION = {
  method: 'POST',
  path: `/minting-claims/actions/${CONTRACT}/7`,
  body: { action: 'initialize_claim', completed: true }
};

describe('minting claim writes on the generated router', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockWallet.mockReturnValue(ADMIN);
  });

  it('refuses no token with 401 and a wallet that is not a distribution admin with 403', async () => {
    mockWallet.mockReturnValueOnce(null).mockReturnValueOnce(null);
    const answers = await askTestApp(generatedApp(), [PATCH, ARWEAVE]);
    mockWallet.mockReturnValue('0x00000000000000000000000000000000000000ee');
    answers.push(...(await askTestApp(generatedApp(), [PATCH, ARWEAVE])));
    expect(answers.map((a) => a.status)).toEqual([401, 401, 403, 403]);
    expect(JSON.parse(answers[2].text).error).toBe(
      'Only distribution admins can update minting claims'
    );
    expect(JSON.parse(answers[3].text).error).toBe(
      'Only distribution admins can upload minting claims to Arweave'
    );
    expect(patchMintingClaim).not.toHaveBeenCalled();
  });

  it('edits a claim with 200, and sends the unknown claim 404 itself', async () => {
    jest
      .mocked(patchMintingClaim)
      .mockResolvedValueOnce({ claim_id: 7 } as any)
      .mockResolvedValueOnce(null);
    const answers = await askTestApp(generatedApp(), [PATCH, PATCH]);
    expect(answers.map((a) => [a.status, a.text])).toEqual([
      [200, '{"claim_id":7,"media_uploading":false}'],
      [404, NOT_FOUND]
    ]);
    for (const answer of answers) {
      expect(answer.header('content-type')).toEqual([
        'application/json; charset=utf-8'
      ]);
    }
    expect(patchMintingClaim).toHaveBeenCalledWith(
      CONTRACT,
      7,
      { name: 'New name' },
      false
    );
  });

  it('answers a launch safety refusal with 409', async () => {
    jest
      .mocked(patchMintingClaim)
      .mockRejectedValueOnce(new LaunchSafetyError('The launch has started'));
    const [answer] = await askTestApp(generatedApp(), [PATCH]);
    expect(answer.status).toBe(409);
    expect(JSON.parse(answer.text)).toEqual({
      error: 'The launch has started'
    });
  });

  it('queues an Arweave upload with 202, and sends the unknown claim 404 itself', async () => {
    jest
      .mocked(fetchMintingClaimByClaimId)
      .mockResolvedValueOnce({
        claim_id: 7,
        metadata_location: null,
        media_uploading: false
      } as any)
      .mockResolvedValueOnce(null);
    jest.mocked(updateMintingClaimIfNotUploading).mockResolvedValue(true);
    const answers = await askTestApp(generatedApp(), [ARWEAVE, ARWEAVE]);
    expect(answers.map((a) => [a.status, a.text])).toEqual([
      [202, '{"claim_id":7,"media_uploading":true}'],
      [404, NOT_FOUND]
    ]);
    expect(enqueueClaimMediaArweaveUpload).toHaveBeenCalledTimes(1);
    expect(enqueueClaimMediaArweaveUpload).toHaveBeenCalledWith(CONTRACT, 7);
  });

  it('refuses an upload of a claim already on Arweave with 409', async () => {
    jest.mocked(fetchMintingClaimByClaimId).mockResolvedValueOnce({
      claim_id: 7,
      metadata_location: 'ar://done',
      media_uploading: false
    } as any);
    const [answer] = await askTestApp(generatedApp(), [ARWEAVE]);
    expect(answer.status).toBe(409);
    expect(JSON.parse(answer.text).error).toBe(
      'Claim already synced to Arweave'
    );
    expect(enqueueClaimMediaArweaveUpload).not.toHaveBeenCalled();
  });

  it('records a claim action with 200', async () => {
    const response = { claim_id: 7, actions: [] };
    jest
      .mocked(upsertMintingClaimActionAndGetResponse)
      .mockResolvedValueOnce(response as any);
    const [answer] = await askTestApp(generatedApp(), [ACTION]);
    expect(answer.status).toBe(200);
    expect(answer.text).toBe(JSON.stringify(response));
    expect(upsertMintingClaimActionAndGetResponse).toHaveBeenCalledWith(
      CONTRACT,
      7,
      { action: 'initialize_claim', completed: true },
      ADMIN,
      expect.anything()
    );
  });
});
