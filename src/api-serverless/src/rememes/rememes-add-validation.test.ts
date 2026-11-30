import { getTdhForAddress, rememeExists } from '@/db-api';
import { verifyStructuredWalletSignature } from '@/api/wallet-signatures/structured-wallet-signatures';
import {
  MAX_REMEME_TOKEN_IDS,
  REMEME_LOOKUP_CONCURRENCY,
  validateRememe,
  validateRememeAdd
} from './rememes_validation';

const mockGetContractMetadata = jest.fn();
const mockGetNftMetadata = jest.fn();

jest.mock('@/db-api', () => ({
  getTdhForAddress: jest.fn(),
  rememeExists: jest.fn()
}));

jest.mock('@/alchemy-sdk', () => ({
  Alchemy: jest.fn().mockImplementation(() => ({
    nft: {
      getContractMetadata: mockGetContractMetadata,
      getNftMetadata: mockGetNftMetadata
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

function addBody(tokenIds: string[] = ['1']) {
  return {
    address: ADDRESS,
    signature: '0xsig',
    signature_message: 'message',
    rememe: { contract: '0xcontract', token_ids: tokenIds, references: [1] }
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
    address: '0xcontract',
    contractDeployer: '0xdeployer'
  });
  mockGetNftMetadata.mockResolvedValue({ tokenId: '1' });
  jest.mocked(rememeExists).mockResolvedValue(false);
  jest.mocked(getTdhForAddress).mockResolvedValue(1000);
});

describe('validateRememeAdd', () => {
  it('rejects an invalid signature before any provider lookup', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(null);

    expect(await runAdd(addBody())).toEqual({
      valid: false,
      error: 'Invalid signature'
    });
    expect(mockGetContractMetadata).not.toHaveBeenCalled();
    expect(mockGetNftMetadata).not.toHaveBeenCalled();
  });

  it('rejects too many token ids before signature or provider work', async () => {
    const tokenIds = Array.from({ length: MAX_REMEME_TOKEN_IDS + 1 }, (_, i) =>
      String(i)
    );

    const result = await runAdd(addBody(tokenIds));

    expect(result.valid).toBe(false);
    expect(verifyStructuredWalletSignature).not.toHaveBeenCalled();
    expect(mockGetNftMetadata).not.toHaveBeenCalled();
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
    expect(mockGetNftMetadata).not.toHaveBeenCalled();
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
      return { address: '0xcontract', contractDeployer: '0xdeployer' };
    });

    expect((await runAdd(addBody())).valid).toBe(true);
    expect(order).toEqual(['tdh', 'contract']);
  });

  it('keeps the deployer exemption for a signer without enough TDH', async () => {
    jest.mocked(verifyStructuredWalletSignature).mockResolvedValue(ADDRESS);
    jest.mocked(getTdhForAddress).mockResolvedValue(1);
    mockGetContractMetadata.mockResolvedValue({
      address: '0xcontract',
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
    expect(mockGetNftMetadata).not.toHaveBeenCalled();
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
        contract: '0xcontract',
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
        contract: '0xcontract',
        token_ids: Array.from({ length: MAX_REMEME_TOKEN_IDS }, (_, i) =>
          String(i)
        ),
        references: [1]
      }
    };
    await validateRememe(req, {}, jest.fn());
    expect(req.validatedBody.valid).toBe(true);
    expect(mockGetNftMetadata).toHaveBeenCalledTimes(MAX_REMEME_TOKEN_IDS);
  });
});

describe('validateRememe token lookups', () => {
  async function runValidate(tokenIds: string[]) {
    const req: any = {
      body: { contract: '0xcontract', token_ids: tokenIds, references: [1] }
    };
    await validateRememe(req, {}, jest.fn());
    return req.validatedBody;
  }

  it('looks up each repeated token id once, in first-seen order', async () => {
    mockGetNftMetadata.mockImplementation(async (_contract, tokenId) => ({
      tokenId
    }));

    const result = await runValidate(['2', '1', '2', '1', '3']);

    expect(result.nfts.map((nft: any) => nft.tokenId)).toEqual(['2', '1', '3']);
    expect(mockGetNftMetadata).toHaveBeenCalledTimes(3);
    expect(rememeExists).toHaveBeenCalledTimes(3);
  });

  it('never refreshes the provider cache', async () => {
    await runValidate(['1']);
    expect(mockGetNftMetadata).toHaveBeenCalledWith(
      '0xcontract',
      '1',
      undefined,
      { signal: expect.any(AbortSignal) }
    );
  });

  it('runs at most a few token lookups at once', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    mockGetNftMetadata.mockImplementation(async (_contract, tokenId) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight--;
      return { tokenId };
    });

    const result = await runValidate(
      Array.from({ length: MAX_REMEME_TOKEN_IDS }, (_, i) => String(i))
    );

    expect(result.valid).toBe(true);
    expect(result.nfts).toHaveLength(MAX_REMEME_TOKEN_IDS);
    expect(result.nfts[42].tokenId).toBe('42');
    expect(maxInFlight).toBe(REMEME_LOOKUP_CONCURRENCY);
    expect(REMEME_LOOKUP_CONCURRENCY).toBeLessThanOrEqual(5);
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
        metadataError: 'Error fetching metadata for token_id 2: unavailable'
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
});
