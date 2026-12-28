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
// Marks the routes that read through the request cache.
const mockCacheOptions = jest.fn();
jest.mock('@/api/request-cache', () => ({
  cacheRequest:
    (options?: unknown) =>
    (_req: Request, res: Response, next: NextFunction) => {
      mockCacheOptions(options);
      res.setHeader('x-test-request-cache', 'yes');
      next();
    }
}));
jest.mock('@/api/minting-claims/api.minting-claims.db', () => ({
  ...jest.requireActual('@/api/minting-claims/api.minting-claims.db'),
  doesMintingMerkleRootExistForCard: jest.fn(),
  fetchMintingAirdrops: jest.fn(),
  fetchMintingAllowlists: jest.fn(),
  fetchMintingClaimByClaimId: jest.fn(),
  fetchMintingClaimsPage: jest.fn(),
  fetchMintingClaimsTotalCount: jest.fn(),
  fetchMintingMerkleProofs: jest.fn(),
  fetchMintingMerkleRoots: jest.fn()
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
  doesMintingMerkleRootExistForCard,
  fetchMintingAirdrops,
  fetchMintingAllowlists,
  fetchMintingClaimByClaimId,
  fetchMintingClaimsPage,
  fetchMintingClaimsTotalCount,
  fetchMintingMerkleProofs,
  fetchMintingMerkleRoots
} from '@/api/minting-claims/api.minting-claims.db';
import type { MintingClaimRow } from '@/api/minting-claims/api.minting-claims.db';
import { ApiMemesAirdropPolicy } from '@/api/generated/models/ApiMemesAirdropPolicy';
import { assertMintingClaimActionAccess } from '@/api/minting-claims/minting-claim-actions.authorization';
import {
  getMintingClaimActionTypesResponse,
  getMintingClaimActionsResponse
} from '@/api/minting-claims/minting-claim-actions.api.service';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

failOnResponseMismatches();

jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .lazySpecValidatorSet()
}));

/** Whether the last answer went through the request cache. */
let lastAnswerCached = false;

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
    lastAnswerCached = response.headers.get('x-test-request-cache') === 'yes';
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const MEMBER = '0x0000000000000000000000000000000000000123';
const claims = `/minting-claims/${MEMES_CONTRACT}/claims`;
const types = `/minting-claims/actions/${MEMES_CONTRACT}/types`;
const actions = `/minting-claims/actions/${MEMES_CONTRACT}/42`;

function mintingClaimRow(claimId: number): MintingClaimRow {
  return {
    drop_id: 'drop-1',
    contract: MEMES_CONTRACT,
    claim_id: claimId,
    name: 'Test card',
    description: 'A card',
    attributes: '[]',
    media_uploading: false,
    edition_size: null,
    image_location: null,
    animation_location: null,
    metadata_location: null,
    image_url: null,
    external_url: null,
    image_details: null,
    animation_url: null,
    animation_details: null
  };
}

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

    it('includes claims outside the mint calendar range without a policy', async () => {
      mockWallet.mockReturnValue(ADMIN);
      jest.mocked(fetchMintingClaimsPage).mockResolvedValue(
        [100_001, 100_000].map((claimId) => ({
          ...mintingClaimRow(claimId),
          has_auto_launch_plan: 0
        }))
      );
      jest.mocked(fetchMintingClaimsTotalCount).mockResolvedValue(2);

      const response = await get(claims);

      expect(response).toMatchObject({
        status: 200,
        body: {
          claims: [
            { claim_id: 100_001, name: 'Test card' },
            {
              claim_id: 100_000,
              airdrop_policy: ApiMemesAirdropPolicy.NetworkMuseum
            }
          ],
          count: 2
        }
      });
      expect(response.body).not.toHaveProperty('claims.0.airdrop_policy');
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

  describe('card reads', () => {
    const card = `/minting-claims/${MEMES_CONTRACT}/7`;
    const ROOT = `0x${'ab'.repeat(32)}`;
    const ADDRESS = '0x0000000000000000000000000000000000000abc';
    type RootRow = Awaited<ReturnType<typeof fetchMintingMerkleRoots>>[number];
    type TotalRow = Awaited<ReturnType<typeof fetchMintingAirdrops>>[number];

    it('reads the roots anonymously, cached, with missing counts as 0', async () => {
      mockWallet.mockReturnValue(null);
      jest.mocked(fetchMintingMerkleRoots).mockResolvedValue([
        {
          phase: 'phase1',
          merkle_root: ROOT,
          addresses_count: 3,
          total_spots: null
        } as unknown as RootRow
      ]);

      await expect(get(`${card}/roots`)).resolves.toEqual({
        status: 200,
        body: [
          {
            phase: 'phase1',
            merkle_root: ROOT,
            addresses_count: 3,
            total_spots: 0
          }
        ]
      });
      expect(lastAnswerCached).toBe(true);
      expect(mockCacheOptions).toHaveBeenCalledWith(undefined);
      expect(fetchMintingMerkleRoots).toHaveBeenCalledWith(7, MEMES_CONTRACT);
    });

    it.each([
      ['airdrops', fetchMintingAirdrops],
      ['allowlists', fetchMintingAllowlists]
    ] as const)('reads the %s anonymously, uncached', async (kind, fetcher) => {
      mockWallet.mockReturnValue(null);
      jest
        .mocked(fetcher)
        .mockResolvedValue([
          { phase: 'phase1', addresses: null, total: 5 } as unknown as TotalRow
        ]);

      await expect(get(`${card}/${kind}`)).resolves.toEqual({
        status: 200,
        body: [{ phase: 'phase1', addresses: 0, total: 5 }]
      });
      expect(lastAnswerCached).toBe(false);
      expect(fetcher).toHaveBeenCalledWith(7, MEMES_CONTRACT);
    });

    it.each(['roots', 'airdrops', 'allowlists'])(
      'refuses %s for a contract that is not an address',
      async (kind) => {
        await expect(get(`/minting-claims/p2/7/${kind}`)).resolves.toEqual({
          status: 400,
          body: {
            error: 'contract must be a 0x-prefixed 42-character hex string'
          }
        });
        expect(fetchMintingMerkleRoots).not.toHaveBeenCalled();
        expect(fetchMintingAirdrops).not.toHaveBeenCalled();
        expect(fetchMintingAllowlists).not.toHaveBeenCalled();
      }
    );

    it.each(['roots', 'airdrops', 'allowlists'])(
      'refuses %s for a card that is not a whole number',
      async (kind) => {
        await expect(
          get(`/minting-claims/${MEMES_CONTRACT}/x/${kind}`)
        ).resolves.toMatchObject({ status: 400 });
        expect(fetchMintingMerkleRoots).not.toHaveBeenCalled();
        expect(fetchMintingAirdrops).not.toHaveBeenCalled();
        expect(fetchMintingAllowlists).not.toHaveBeenCalled();
      }
    );

    it('reads proofs for a known root, cached per viewer', async () => {
      jest.mocked(doesMintingMerkleRootExistForCard).mockResolvedValue(true);
      jest
        .mocked(fetchMintingMerkleProofs)
        .mockResolvedValue([{ merkleProof: ['0x1'], value: 2 }] as never);

      await expect(get(`${card}/${ROOT}/proofs/${ADDRESS}`)).resolves.toEqual({
        status: 200,
        body: { proofs: [{ merkle_proof: ['0x1'], value: 2 }] }
      });
      expect(lastAnswerCached).toBe(true);
      expect(mockCacheOptions).toHaveBeenCalledWith({ authDependent: true });
      expect(doesMintingMerkleRootExistForCard).toHaveBeenCalledWith(
        7,
        MEMES_CONTRACT,
        ROOT
      );
      expect(fetchMintingMerkleProofs).toHaveBeenCalledWith(ROOT, ADDRESS);
    });

    it('reads proofs anonymously and answers none as an empty list', async () => {
      mockWallet.mockReturnValue(null);
      jest.mocked(doesMintingMerkleRootExistForCard).mockResolvedValue(true);
      jest.mocked(fetchMintingMerkleProofs).mockResolvedValue(null as never);

      await expect(get(`${card}/${ROOT}/proofs/${ADDRESS}`)).resolves.toEqual({
        status: 200,
        body: { proofs: [] }
      });
    });

    it('answers 404 for an unknown root', async () => {
      jest.mocked(doesMintingMerkleRootExistForCard).mockResolvedValue(false);

      await expect(get(`${card}/${ROOT}/proofs/${ADDRESS}`)).resolves.toEqual({
        status: 404,
        body: {
          error:
            'No merkle root found for the given contract, card_id and merkle_root'
        }
      });
      expect(fetchMintingMerkleProofs).not.toHaveBeenCalled();
    });

    it('refuses proofs for a root that is not 32 bytes of hex', async () => {
      await expect(get(`${card}/0x12/proofs/${ADDRESS}`)).resolves.toEqual({
        status: 400,
        body: {
          error: 'merkle_root must be a 0x-prefixed 66-character hex string'
        }
      });
      expect(doesMintingMerkleRootExistForCard).not.toHaveBeenCalled();
    });
  });

  describe('GET /minting-claims/{contract}/claims/{claim_id}', () => {
    const claim = `${claims}/42`;

    it('refuses an anonymous caller', async () => {
      mockWallet.mockReturnValue(null);

      await expect(get(claim)).resolves.toEqual({
        status: 401,
        body: { error: 'Authentication required' }
      });
      expect(fetchMintingClaimByClaimId).not.toHaveBeenCalled();
    });

    it('refuses a wallet that is not a distribution admin, before validation', async () => {
      await expect(get(`/minting-claims/p2/claims/x`)).resolves.toEqual({
        status: 403,
        body: { error: 'Only distribution admins can access minting claims' }
      });
      expect(fetchMintingClaimByClaimId).not.toHaveBeenCalled();
    });

    it.each([
      [594, ApiMemesAirdropPolicy.Epoch1],
      [595, ApiMemesAirdropPolicy.NetworkMuseum],
      [100_000, ApiMemesAirdropPolicy.NetworkMuseum],
      [100_001, undefined]
    ])('reads claim %i for a distribution admin', async (claimId, policy) => {
      mockWallet.mockReturnValue(ADMIN);
      jest
        .mocked(fetchMintingClaimByClaimId)
        .mockResolvedValue(mintingClaimRow(claimId));

      const response = await get(`${claims}/${claimId}`);

      expect(response).toEqual({
        status: 200,
        body: {
          drop_id: 'drop-1',
          contract: MEMES_CONTRACT,
          claim_id: claimId,
          description: 'A card',
          name: 'Test card',
          attributes: [],
          media_uploading: false,
          ...(policy === undefined ? {} : { airdrop_policy: policy })
        }
      });
      expect(lastAnswerCached).toBe(false);
      expect(fetchMintingClaimByClaimId).toHaveBeenCalledWith(
        MEMES_CONTRACT,
        claimId
      );
    });

    it.each([42, 100_002])(
      'answers 404 for missing claim %i',
      async (claimId) => {
        mockWallet.mockReturnValue(ADMIN);
        jest.mocked(fetchMintingClaimByClaimId).mockResolvedValue(null);

        await expect(get(`${claims}/${claimId}`)).resolves.toEqual({
          status: 404,
          body: { error: 'Claim not found' }
        });
      }
    );

    it('refuses a claim id that is not a whole number for an admin', async () => {
      mockWallet.mockReturnValue(ADMIN);

      await expect(get(`${claims}/x`)).resolves.toMatchObject({ status: 400 });
      expect(fetchMintingClaimByClaimId).not.toHaveBeenCalled();
    });
  });
});
