import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTdhForAddress, rememeExists } from '@/db-api';
import { ethers } from 'ethers';
import {
  isStructuredSignaturesRequired,
  verifyStructuredWalletSignature
} from '@/api/wallet-signatures/structured-wallet-signatures';
import {
  REMEME_LOOKUP_BUDGET_EXCEEDED,
  REMEME_LOOKUP_TOTAL_BUDGET_MS
} from './rememe-provider-lookups';
import {
  MAX_REMEME_TOKEN_IDS,
  REMEME_LOOKUP_CONCURRENCY,
  validateRememe,
  validateRememeAdd
} from './rememes_validation';

const mockGetContractMetadata = jest.fn();
/** One token's provider answer: (contract, tokenId, options, request). */
const mockGetNftMetadata = jest.fn();
const mockGetNftMetadataBatch = jest.fn();

/**
 * The batch call, answered token by token from mockGetNftMetadata; a token
 * whose answer throws is left out, as the provider leaves out tokens it
 * cannot answer.
 */
async function answerBatchPerToken(
  tokens: { contractAddress: string; tokenId: string }[],
  request: unknown,
  options?: { refreshCache?: boolean }
) {
  const nfts: unknown[] = [];
  for (const { contractAddress, tokenId } of tokens) {
    try {
      const nft = await mockGetNftMetadata(
        contractAddress,
        tokenId,
        options?.refreshCache ? { refreshCache: true } : undefined,
        request
      );
      nfts.push({ ...nft, tokenId });
    } catch {
      // Left out of the answer.
    }
  }
  return { nfts };
}

jest.mock('@/db-api', () => ({
  getTdhForAddress: jest.fn(),
  rememeExists: jest.fn()
}));

jest.mock('@/alchemy-sdk', () => ({
  Alchemy: jest.fn().mockImplementation(() => ({
    nft: {
      getContractMetadata: mockGetContractMetadata,
      getNftMetadataBatch: mockGetNftMetadataBatch
    }
  })),
  Network: { ETH_MAINNET: 'eth-mainnet' }
}));

jest.mock('@/redis', () => ({
  redisGet: jest.fn().mockResolvedValue(null),
  redisSetJson: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('@/api/seize-settings', () => ({
  seizeSettings: () => ({ rememes_submission_tdh_threshold: 100 })
}));

jest.mock('@/api/wallet-signatures/structured-wallet-signatures', () => ({
  ETHEREUM_MAINNET_CHAIN_ID: 1,
  hashStructuredWalletSignaturePayload: jest.fn(() => 'hash'),
  isStructuredSignaturesRequired: jest.fn(() => true),
  verifyStructuredWalletSignature: jest.fn()
}));

const ADDRESS = '0x0000000000000000000000000000000000000001';
const CONTRACT = '0x52908400098527886E0F7030069857D2E4169EE7';

function addBody(tokenIds: string[] = ['1']) {
  return {
    address: ADDRESS,
    signature: '0xsig',
    signature_message: 'message',
    rememe: { contract: CONTRACT, token_ids: tokenIds, references: [1] }
  };
}

async function runAdd(body: unknown) {
  const req: any = { body };
  const next = jest.fn();
  await validateRememeAdd(req, {}, next);
  expect(next).toHaveBeenCalledTimes(1);
  return req.validatedBody;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetContractMetadata.mockResolvedValue({
    address: CONTRACT,
    contractDeployer: '0xdeployer'
  });
  mockGetNftMetadata.mockResolvedValue({ tokenId: '1' });
  mockGetNftMetadataBatch.mockImplementation(answerBatchPerToken);
  jest.mocked(rememeExists).mockResolvedValue(false);
  jest.mocked(getTdhForAddress).mockResolvedValue(1000);
});

describe('validateRememeAdd signature format metric', () => {
  let stdoutWrite: jest.SpyInstance;

  beforeEach(() => {
    stdoutWrite = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
  });

  afterEach(() => {
    stdoutWrite.mockRestore();
  });

  function formatLines(): Record<string, unknown>[] {
    return stdoutWrite.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('6529.write_signature_format.v1'))
      .map((line) => JSON.parse(line));
  }

  it('counts a valid structured rememe signature without the address', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValueOnce(ADDRESS);

    await runAdd(addBody());

    expect(formatLines()).toEqual([
      expect.objectContaining({
        Surface: 'rememe',
        Format: 'structured',
        Outcome: 'valid'
      })
    ]);
    expect(JSON.stringify(stdoutWrite.mock.calls)).not.toContain(ADDRESS);
  });

  it('counts a legacy rememe signature refused because structured is required', async () => {
    const { signature_message: _omitted, ...legacyBody } = addBody();

    await expect(runAdd(legacyBody)).resolves.toEqual({
      valid: false,
      error: 'Invalid signature'
    });
    expect(formatLines()).toEqual([
      expect.objectContaining({
        Surface: 'rememe',
        Format: 'legacy_text',
        Outcome: 'refused'
      })
    ]);
  });
  it('counts a valid legacy rememe signature while structured is not required', async () => {
    jest.mocked(isStructuredSignaturesRequired).mockReturnValueOnce(false);
    const signer = new ethers.Wallet(
      '0x59c6995e998f97a5a0044966f094538e9d874d2fe3df31d0f01e3be7f0ca0a84'
    );
    const { signature_message: _omitted, ...body } = addBody();
    const rememe = body.rememe;
    const legacyBody = {
      ...body,
      address: signer.address,
      signature: await signer.signMessage(JSON.stringify(rememe))
    };

    await runAdd(legacyBody);

    expect(formatLines()).toEqual([
      expect.objectContaining({
        Surface: 'rememe',
        Format: 'legacy_text',
        Outcome: 'valid'
      })
    ]);
  });
});

describe('validateRememeAdd', () => {
  it('rejects an invalid signature before any provider lookup', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(null);

    expect(await runAdd(addBody())).toEqual({
      valid: false,
      error: 'Invalid signature'
    });
    expect(mockGetContractMetadata).not.toHaveBeenCalled();
    expect(mockGetNftMetadataBatch).not.toHaveBeenCalled();
  });

  it('rejects too many token ids before signature or provider work', async () => {
    const tokenIds = Array.from({ length: MAX_REMEME_TOKEN_IDS + 1 }, (_, i) =>
      String(i)
    );

    const result = await runAdd(addBody(tokenIds));

    expect(result.valid).toBe(false);
    expect(verifyStructuredWalletSignature).not.toHaveBeenCalled();
    expect(mockGetNftMetadataBatch).not.toHaveBeenCalled();
  });

  it('looks up metadata and TDH for a signed submission', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(ADDRESS);

    const result = await runAdd(addBody());

    expect(result).toMatchObject({
      valid: true,
      address: ADDRESS,
      references: [1]
    });
    expect(mockGetNftMetadata).toHaveBeenCalledTimes(1);
    expect(getTdhForAddress).toHaveBeenCalledWith(ADDRESS);
  });

  it('reports insufficient TDH without token lookups', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(ADDRESS);
    jest.mocked(getTdhForAddress).mockResolvedValue(1);

    expect(await runAdd(addBody())).toEqual({
      valid: false,
      error: 'Insufficient TDH'
    });
    expect(mockGetContractMetadata).toHaveBeenCalledTimes(1);
    expect(mockGetNftMetadataBatch).not.toHaveBeenCalled();
  });

  it('checks TDH before any provider lookup and skips the deployer lookup when TDH suffices', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(ADDRESS);
    const order: string[] = [];
    jest.mocked(getTdhForAddress).mockImplementation(async () => {
      order.push('tdh');
      return 1000;
    });
    mockGetContractMetadata.mockImplementation(async () => {
      order.push('contract');
      return { address: CONTRACT, contractDeployer: '0xdeployer' };
    });

    expect((await runAdd(addBody())).valid).toBe(true);
    expect(order).toEqual(['tdh', 'contract']);
  });

  it('keeps the deployer exemption for a signer without enough TDH', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(ADDRESS);
    jest.mocked(getTdhForAddress).mockResolvedValue(1);
    mockGetContractMetadata.mockResolvedValue({
      address: CONTRACT,
      contractDeployer: ADDRESS.toUpperCase().replace('0X', '0x')
    });

    const result = await runAdd(addBody(['1', '2']));

    expect(result).toMatchObject({ valid: true, address: ADDRESS });
    expect(result.nfts).toHaveLength(2);
    // The contract record from the deployer check is reused.
    expect(mockGetContractMetadata).toHaveBeenCalledTimes(1);
  });

  it('reports an invalid contract for a signer without enough TDH', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(ADDRESS);
    jest.mocked(getTdhForAddress).mockResolvedValue(1);
    mockGetContractMetadata.mockRejectedValue(new Error('not a contract'));

    expect(await runAdd(addBody())).toEqual({
      valid: false,
      error: 'Invalid Contract'
    });
    expect(mockGetNftMetadataBatch).not.toHaveBeenCalled();
  });

  it('looks a token with an error up once more with a provider refresh', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(ADDRESS);
    mockGetNftMetadata.mockImplementation(
      async (_contract, tokenId, options) =>
        options?.refreshCache
          ? { tokenId, raw: { metadata: { name: 'fresh' } } }
          : { tokenId, raw: { error: 'Token metadata unavailable' } }
    );

    const result = await runAdd(addBody(['1', '2']));

    expect(result.valid).toBe(true);
    expect(result.nfts.map((nft: any) => nft.raw.metadata.name)).toEqual([
      'fresh',
      'fresh'
    ]);
    const refreshed = mockGetNftMetadata.mock.calls
      .filter(([, , options]) => options?.refreshCache === true)
      .map(([, id]) => id)
      .sort((a, b) => a.localeCompare(b));
    expect(refreshed).toEqual(['1', '2']);
    expect(mockGetNftMetadata).toHaveBeenCalledTimes(4);
    // Both failed tokens are refreshed together, in one more batch call.
    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(2);
    expect(mockGetNftMetadataBatch.mock.calls[1][2]).toMatchObject({
      refreshCache: true
    });
  });

  it('refreshes only tokens that came back with an error', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(ADDRESS);
    mockGetNftMetadata.mockImplementation(
      async (_contract, tokenId, options) =>
        tokenId === '2' && !options?.refreshCache
          ? { tokenId, raw: { error: 'Token metadata unavailable' } }
          : { tokenId, raw: { metadata: {} } }
    );

    const result = await runAdd(addBody(['1', '2', '3']));

    expect(result.valid).toBe(true);
    expect(mockGetNftMetadata).toHaveBeenCalledTimes(4);
    expect(mockGetNftMetadata).toHaveBeenCalledWith(
      CONTRACT,
      '2',
      { refreshCache: true },
      { signal: expect.any(AbortSignal) }
    );
  });

  it('refreshes a token whose first lookup failed, at most once', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(ADDRESS);
    mockGetNftMetadata.mockRejectedValue(new Error('unavailable'));

    const result = await runAdd(addBody(['1']));

    expect(result.valid).toBe(false);
    expect(result.nfts).toEqual([
      {
        metadataError:
          'Error fetching metadata for token_id 1: token missing from provider answer'
      }
    ]);
    expect(mockGetNftMetadata).toHaveBeenCalledTimes(2);
    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(2);
  });

  it('keeps the provider answer when the refresh fails', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(ADDRESS);
    mockGetNftMetadata.mockImplementation(
      async (_contract, tokenId, options) => {
        if (options?.refreshCache) throw new Error('refresh failed');
        return { tokenId, raw: { error: 'Token does not exist' } };
      }
    );

    const result = await runAdd(addBody(['1']));

    expect(result.valid).toBe(false);
    expect(result.nfts).toEqual([
      { tokenId: '1', raw: { error: 'Token does not exist' } }
    ]);
  });

  it('does not refresh a token that is already a rememe', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(ADDRESS);
    mockGetNftMetadata.mockImplementation(async (_contract, tokenId) => ({
      tokenId
    }));
    jest.mocked(rememeExists).mockResolvedValue(true);

    const result = await runAdd(addBody(['1']));

    expect(result.valid).toBe(false);
    expect(mockGetNftMetadata).toHaveBeenCalledTimes(1);
  });

  it('answers repeated spellings of a token in place, looked up once', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(ADDRESS);
    mockGetNftMetadata.mockImplementation(async (_contract, tokenId) => ({
      tokenId,
      raw: { metadata: {} }
    }));

    const result = await runAdd(addBody(['1', '01', '0x1']));

    expect(result.valid).toBe(true);
    expect(result.nfts.map((nft: any) => nft.tokenId)).toEqual([
      '1',
      '01',
      '0x1'
    ]);
    expect(result.nfts[0]).not.toBe(result.nfts[1]);
    expect(result.nfts[0]).not.toBe(result.nfts[2]);
    expect(mockGetNftMetadata).toHaveBeenCalledTimes(1);
    expect(mockGetNftMetadata.mock.calls[0][1]).toBe('1');
  });

  it('falls back to contract deployer check when the TDH lookup fails', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(ADDRESS);
    jest
      .mocked(getTdhForAddress)
      .mockRejectedValue(new Error('tdh db unavailable'));
    mockGetContractMetadata.mockResolvedValue({
      address: CONTRACT,
      tokenType: 'ERC721',
      contractDeployer: ADDRESS
    });

    const result = await runAdd(addBody(['1']));

    expect(result.valid).toBe(true);
    expect(mockGetContractMetadata).toHaveBeenCalledTimes(1);
  });

  it('rethrows the TDH error when the TDH lookup fails and signer is not the deployer', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(ADDRESS);
    jest
      .mocked(getTdhForAddress)
      .mockRejectedValue(new Error('tdh db unavailable'));
    mockGetContractMetadata.mockResolvedValue({
      address: CONTRACT,
      tokenType: 'ERC721',
      contractDeployer: '0x000000000000000000000000000000000000dead'
    });

    const req: any = { body: addBody(['1']) };
    const next = jest.fn();
    await expect(validateRememeAdd(req, {}, next)).rejects.toThrow(
      'tdh db unavailable'
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('answers an empty body without provider lookups', async () => {
    expect((await runAdd(undefined)).valid).toBe(false);
    expect(mockGetContractMetadata).not.toHaveBeenCalled();
  });
});

describe('validateRememe token id bound', () => {
  it('rejects more than the maximum token ids without provider lookups', async () => {
    const req: any = {
      body: {
        contract: CONTRACT,
        token_ids: Array.from({ length: MAX_REMEME_TOKEN_IDS + 1 }, (_, i) =>
          String(i)
        ),
        references: [1]
      }
    };
    await validateRememe(req, {}, jest.fn());
    expect(req.validatedBody.valid).toBe(false);
    expect(mockGetContractMetadata).not.toHaveBeenCalled();
  });

  it('accepts the maximum number of token ids', async () => {
    const req: any = {
      body: {
        contract: CONTRACT,
        token_ids: Array.from({ length: MAX_REMEME_TOKEN_IDS }, (_, i) =>
          String(i)
        ),
        references: [1]
      }
    };
    await validateRememe(req, {}, jest.fn());
    expect(req.validatedBody.valid).toBe(true);
    expect(mockGetNftMetadata).toHaveBeenCalledTimes(MAX_REMEME_TOKEN_IDS);
    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(1);
  });
});

describe('validateRememe token lookups', () => {
  async function runValidate(tokenIds: string[]) {
    const req: any = {
      body: { contract: CONTRACT, token_ids: tokenIds, references: [1] }
    };
    await validateRememe(req, {}, jest.fn());
    return req.validatedBody;
  }

  it('looks up each token once and answers every id in its place', async () => {
    mockGetNftMetadata.mockImplementation(async (_contract, tokenId) => ({
      tokenId
    }));

    const result = await runValidate(['2', '1', '2', '01', '3', '0x1']);

    expect(result.nfts.map((nft: any) => nft.tokenId)).toEqual([
      '2',
      '1',
      '2',
      '01',
      '3',
      '0x1'
    ]);
    expect(result.nfts[1]).not.toBe(result.nfts[3]);
    expect(result.nfts[1]).not.toBe(result.nfts[5]);
    expect(mockGetNftMetadata.mock.calls.map(([, id]) => id)).toEqual([
      '2',
      '1',
      '3'
    ]);
    expect(rememeExists).toHaveBeenCalledTimes(3);
  });

  it('checks existing rememes under the canonical token id', async () => {
    mockGetNftMetadata.mockImplementation(async (_contract, tokenId) => ({
      tokenId
    }));
    jest
      .mocked(rememeExists)
      .mockImplementation(async (_contract, tokenId) => tokenId === '1');

    const result = await runValidate(['0x01']);

    expect(rememeExists).toHaveBeenCalledWith(CONTRACT, '1');
    expect(result.valid).toBe(false);
    expect(result.nfts[0].raw.error).toBe('Rememe already exists');
  });

  it.each([
    [{ contract: 'memes.eth' }],
    [{ contract: `${CONTRACT}:1` }],
    [{ token_ids: ['1:2'] }],
    [{ token_ids: ['-1'] }],
    [{ token_ids: [' 1'] }],
    [{ token_ids: ['0X1'] }],
    [{ token_ids: [`0x${'f'.repeat(65)}`] }],
    [
      {
        token_ids: [
          '115792089237316195423570985008687907853269984665640564039457584007913129639936'
        ]
      }
    ]
  ])('refuses %j before any lookup', async (override) => {
    const req: any = {
      body: {
        contract: CONTRACT,
        token_ids: ['1'],
        references: [1],
        ...override
      }
    };
    await validateRememe(req, {}, jest.fn());
    expect(req.validatedBody.valid).toBe(false);
    expect(req.validatedBody.error).toEqual(expect.any(String));
    expect(mockGetContractMetadata).not.toHaveBeenCalled();
    expect(mockGetNftMetadataBatch).not.toHaveBeenCalled();
  });

  it('never refreshes the provider cache, even for a token with an error', async () => {
    mockGetNftMetadata.mockResolvedValue({
      tokenId: '1',
      raw: { error: 'Token metadata unavailable' }
    });

    const result = await runValidate(['1']);

    expect(result.valid).toBe(false);
    expect(mockGetNftMetadata).toHaveBeenCalledTimes(1);
    expect(mockGetNftMetadata).toHaveBeenCalledWith(CONTRACT, '1', undefined, {
      signal: expect.any(AbortSignal)
    });
    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(1);
    expect(mockGetNftMetadataBatch.mock.calls[0][2]).not.toHaveProperty(
      'refreshCache'
    );
  });

  it('looks up 100 cold tokens with one batch provider call', async () => {
    mockGetNftMetadata.mockImplementation(async (_contract, tokenId) => ({
      tokenId
    }));

    const result = await runValidate(
      Array.from({ length: MAX_REMEME_TOKEN_IDS }, (_, i) => String(i))
    );

    expect(result.valid).toBe(true);
    expect(result.nfts).toHaveLength(MAX_REMEME_TOKEN_IDS);
    expect(result.nfts[42].tokenId).toBe('42');
    // One contract call and one batch call.
    expect(mockGetContractMetadata).toHaveBeenCalledTimes(1);
    expect(mockGetNftMetadataBatch).toHaveBeenCalledTimes(1);
    expect(mockGetNftMetadataBatch.mock.calls[0][0]).toHaveLength(
      MAX_REMEME_TOKEN_IDS
    );
  });

  it('runs at most a few existing-rememe checks at once', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    jest.mocked(rememeExists).mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight--;
      return false;
    });

    const result = await runValidate(
      Array.from({ length: MAX_REMEME_TOKEN_IDS }, (_, i) => String(i))
    );

    expect(result.valid).toBe(true);
    expect(rememeExists).toHaveBeenCalledTimes(MAX_REMEME_TOKEN_IDS);
    expect(maxInFlight).toBe(REMEME_LOOKUP_CONCURRENCY);
    expect(REMEME_LOOKUP_CONCURRENCY).toBeLessThanOrEqual(5);
  });

  it('reports every token when the batch call fails', async () => {
    mockGetNftMetadataBatch.mockRejectedValue(new Error('unavailable'));

    const result = await runValidate(['1', '2']);

    expect(result.valid).toBe(false);
    expect(result.nfts).toEqual([
      { metadataError: 'Error fetching metadata for token_id 1: unavailable' },
      { metadataError: 'Error fetching metadata for token_id 2: unavailable' }
    ]);
    expect(rememeExists).not.toHaveBeenCalled();
  });

  it('reports a failed token lookup without failing the others', async () => {
    mockGetNftMetadata.mockImplementation(async (_contract, tokenId) => {
      if (tokenId === '2') throw new Error('unavailable');
      return { tokenId };
    });

    const result = await runValidate(['1', '2', '3']);

    expect(result.valid).toBe(false);
    expect(result.nfts).toEqual([
      { tokenId: '1' },
      {
        metadataError:
          'Error fetching metadata for token_id 2: token missing from provider answer'
      },
      { tokenId: '3' }
    ]);
  });

  it('marks tokens that are already rememes', async () => {
    mockGetNftMetadata.mockImplementation(async (_contract, tokenId) => ({
      tokenId
    }));
    jest
      .mocked(rememeExists)
      .mockImplementation(async (_contract, tokenId) => tokenId === '1');

    const result = await runValidate(['1', '2']);

    expect(result.valid).toBe(false);
    expect(result.nfts[0].raw.error).toBe('Rememe already exists');
    expect(result.nfts[1].raw).toBeUndefined();
  });

  it('bounds duplicate rememe checks by the request lookup budget', async () => {
    jest.useFakeTimers();
    try {
      jest.mocked(rememeExists).mockImplementation(() => new Promise(() => {}));

      const req: any = {
        body: { contract: CONTRACT, token_ids: ['1'], references: [] }
      };
      const next = jest.fn();
      const validationPromise = validateRememe(req, {}, next);

      await jest.advanceTimersByTimeAsync(REMEME_LOOKUP_TOTAL_BUDGET_MS + 1);
      await validationPromise;

      expect(next).toHaveBeenCalledTimes(1);
      expect(req.validatedBody.valid).toBe(false);
      expect(req.validatedBody.nfts[0].metadataError).toContain(
        REMEME_LOOKUP_BUDGET_EXCEEDED
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops starting duplicate checks at the deadline and marks every outstanding token', async () => {
    const controller = new AbortController();
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(controller.signal);
    try {
      jest.mocked(rememeExists).mockImplementation(() => new Promise(() => {}));
      const ids = Array.from({ length: MAX_REMEME_TOKEN_IDS }, (_, i) =>
        String(i)
      );
      const req: any = { body: addBody(ids).rememe };
      const next = jest.fn();
      const validation = validateRememe(req, {}, next);
      await new Promise((resolve) => setImmediate(resolve));
      expect(timeout.mock.calls[0][0]).toBeLessThanOrEqual(
        REMEME_LOOKUP_TOTAL_BUDGET_MS
      );
      expect(rememeExists).toHaveBeenCalledTimes(REMEME_LOOKUP_CONCURRENCY);
      controller.abort();
      await validation;

      expect(next).toHaveBeenCalledTimes(1);
      expect(req.validatedBody.valid).toBe(false);
      expect(rememeExists).toHaveBeenCalledTimes(REMEME_LOOKUP_CONCURRENCY);
      expect(req.validatedBody.nfts).toHaveLength(ids.length);
      for (const nft of req.validatedBody.nfts) {
        expect(nft.metadataError).toContain(REMEME_LOOKUP_BUDGET_EXCEEDED);
      }
    } finally {
      timeout.mockRestore();
    }
  });

  it('documents the uint256 token_id ceiling in openapi.yaml', () => {
    const openapi = readFileSync(
      join(__dirname, '..', '..', 'openapi.yaml'),
      'utf8'
    );
    const match = openapi.match(
      /ApiRememePayload:[\s\S]*?token_ids:[\s\S]*?items:[\s\S]*?description:\s*([^\n]+)/
    );
    expect(match?.[1]).toContain('uint256');
    expect(match?.[1]).toContain('2^256 - 1');
  });
});
