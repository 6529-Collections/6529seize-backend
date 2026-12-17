import express, { NextFunction, Request, Response } from 'express';
import { Server } from 'node:http';
import {
  ApiCompliantException,
  apiCompliantErrorBody,
  BadRequestException,
  CustomApiCompliantException,
  ForbiddenException
} from '@/exceptions';
import { MEMES_CONTRACT } from '@/constants';
import { Timer } from '@/time';

const mockWallet = jest.fn<string | null, []>();
jest.mock('@/api/auth/auth', () => ({
  maybeAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: Request, res: Response, next: NextFunction) => {
      if (mockWallet() === null) {
        res.status(401).send({ error: 'Authentication required' });
        return;
      }
      next();
    },
  getAuthenticationContext: jest.fn(),
  getAuthenticatedWalletOrNull: () => mockWallet()
}));
const ADMIN = '0x00000000000000000000000000000000000000ad';
jest.mock('@/api/seize-settings', () => ({
  ...jest.requireActual('@/api/seize-settings'),
  getDistributionAdminWallets: () => [ADMIN]
}));
jest.mock('@/api/minting-claims/api.minting-claims.db', () => ({
  ...jest.requireActual('@/api/minting-claims/api.minting-claims.db'),
  fetchMintingClaimByClaimId: jest.fn(),
  fetchMintingClaimsPage: jest.fn(),
  fetchMintingClaimsTotalCount: jest.fn()
}));
jest.mock('@/api/minting-claims/minting-claim-actions.authorization', () => ({
  assertMintingClaimActionAccess: jest.fn()
}));
jest.mock('@/api/minting-claims/minting-claim-actions.api.service', () => ({
  ...jest.requireActual(
    '@/api/minting-claims/minting-claim-actions.api.service'
  ),
  getMintingClaimActionTypesResponse: jest.fn(),
  getMintingClaimActionsResponse: jest.fn(),
  getSupportedMintingClaimActionTypesOrThrow: jest.fn()
}));
jest.mock('@/drop-forge/drop-forge.policy', () => ({
  findDropForgePolicy: () => null
}));

import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import {
  fetchMintingClaimByClaimId,
  fetchMintingClaimsPage,
  fetchMintingClaimsTotalCount
} from '@/api/minting-claims/api.minting-claims.db';
import { assertMintingClaimActionAccess } from '@/api/minting-claims/minting-claim-actions.authorization';
import {
  getMintingClaimActionTypesResponse,
  getMintingClaimActionsResponse
} from '@/api/minting-claims/minting-claim-actions.api.service';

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

const MEMBER = '0x0000000000000000000000000000000000000123';
const claims = `/minting-claims/${MEMES_CONTRACT}/claims`;
const types = `/minting-claims/actions/${MEMES_CONTRACT}/types`;
const actions = `/minting-claims/actions/${MEMES_CONTRACT}/42`;

describe('minting claim reads on the generated router', () => {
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
    mockWallet.mockReturnValue(MEMBER);
    jest.mocked(assertMintingClaimActionAccess).mockResolvedValue(undefined);
    // The app's timer middleware is not part of this test app.
    jest
      .spyOn(Timer, 'getFromRequest')
      .mockReturnValue(new Timer('minting-claim-reads-test'));
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([claims, types, actions])(
    'refuses %s without sign-in',
    async (path) => {
      mockWallet.mockReturnValue(null);

      await expect(get(path)).resolves.toEqual({
        status: 401,
        body: { error: 'Authentication required' }
      });
    }
  );

  describe('GET /minting-claims/{contract}/claims', () => {
    it('refuses a wallet that is not a distribution admin', async () => {
      await expect(get(claims)).resolves.toEqual({
        status: 403,
        body: { error: 'Only distribution admins can access minting claims' }
      });
      expect(fetchMintingClaimsPage).not.toHaveBeenCalled();
    });

    it('pages claims for a distribution admin', async () => {
      mockWallet.mockReturnValue(ADMIN.toUpperCase().replace('0X', '0x'));
      jest.mocked(fetchMintingClaimsPage).mockResolvedValue([]);
      jest.mocked(fetchMintingClaimsTotalCount).mockResolvedValue(41);

      await expect(get(`${claims}?page=2&page_size=20`)).resolves.toEqual({
        status: 200,
        body: { claims: [], count: 41, page: 2, page_size: 20, next: true }
      });
      expect(fetchMintingClaimsPage).toHaveBeenCalledWith(
        MEMES_CONTRACT,
        20,
        20,
        null
      );
    });

    it.each([
      ['/minting-claims/0xabc/claims', 400],
      [`${claims}?page_size=21`, 400]
    ])('refuses %s for an admin', async (path, status) => {
      mockWallet.mockReturnValue(ADMIN);

      await expect(get(path)).resolves.toMatchObject({ status });
      expect(fetchMintingClaimsPage).not.toHaveBeenCalled();
    });
  });

  describe('minting claim actions', () => {
    it('answers the action types after the access check', async () => {
      const response = { contract: 'x', action_types: ['a'] };
      jest.mocked(getMintingClaimActionTypesResponse).mockReturnValue(response);

      await expect(get(types)).resolves.toEqual({
        status: 200,
        body: response
      });
      expect(assertMintingClaimActionAccess).toHaveBeenCalledWith(
        MEMBER,
        MEMES_CONTRACT
      );
    });

    it.each([
      [
        new BadRequestException(
          'Minting claim actions are not supported for this contract'
        ),
        400
      ],
      [
        new ForbiddenException(
          'Only claims admins can access minting claim actions'
        ),
        403
      ],
      [
        new CustomApiCompliantException(
          503,
          'Unable to verify creator admin permission. Please try again.'
        ),
        503
      ]
    ])('passes the access refusal %s on', async (error, status) => {
      jest.mocked(assertMintingClaimActionAccess).mockRejectedValue(error);

      for (const path of [types, actions]) {
        await expect(get(path)).resolves.toEqual({
          status,
          body: { error: error.message }
        });
      }
      expect(fetchMintingClaimByClaimId).not.toHaveBeenCalled();
      expect(getMintingClaimActionTypesResponse).not.toHaveBeenCalled();
      expect(getMintingClaimActionsResponse).not.toHaveBeenCalled();
    });

    it('refuses an invalid claim id before the access check', async () => {
      await expect(
        get(`/minting-claims/actions/${MEMES_CONTRACT}/abc`)
      ).resolves.toMatchObject({ status: 400 });
      expect(assertMintingClaimActionAccess).not.toHaveBeenCalled();
    });

    it('answers 404 for a missing claim', async () => {
      jest.mocked(fetchMintingClaimByClaimId).mockResolvedValue(null);

      await expect(get(actions)).resolves.toEqual({
        status: 404,
        body: { error: 'Claim not found' }
      });
      expect(getMintingClaimActionsResponse).not.toHaveBeenCalled();
    });

    it('answers the actions of an existing claim', async () => {
      const response = { contract: 'x', claim_id: 42, actions: [] };
      jest
        .mocked(fetchMintingClaimByClaimId)
        .mockResolvedValue({ claim_id: 42 } as NonNullable<
          Awaited<ReturnType<typeof fetchMintingClaimByClaimId>>
        >);
      jest.mocked(getMintingClaimActionsResponse).mockResolvedValue(response);

      await expect(get(actions)).resolves.toEqual({
        status: 200,
        body: response
      });
      expect(fetchMintingClaimByClaimId).toHaveBeenCalledWith(
        MEMES_CONTRACT,
        42
      );
    });
  });
});
