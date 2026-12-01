import { getTdhForAddress, rememeExists } from '@/db-api';
import { hasSubmissionTdh, validateRememe } from './rememes_validation';

const mockGetContractMetadata = jest.fn();
const mockGetNftMetadataBatch = jest.fn();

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
  Network: {
    ETH_MAINNET: 'eth-mainnet'
  }
}));

jest.mock('@/api/seize-settings', () => ({
  seizeSettings: () => ({
    rememes_submission_tdh_threshold: 100
  })
}));

const CONTRACT = '0x52908400098527886E0F7030069857D2E4169EE7';

const getTdhForAddressMock = getTdhForAddress as jest.MockedFunction<
  typeof getTdhForAddress
>;
const rememeExistsMock = rememeExists as jest.MockedFunction<
  typeof rememeExists
>;

describe('validateRememe', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('returns an invalid response when token metadata fetch fails', async () => {
    mockGetContractMetadata.mockResolvedValue({
      address: CONTRACT,
      contractDeployer: '0xdeployer'
    });
    mockGetNftMetadataBatch.mockRejectedValue(
      new Error('metadata unavailable')
    );

    const req: any = {
      body: {
        contract: CONTRACT,
        token_ids: ['1'],
        references: [1]
      }
    };
    const next = jest.fn();

    await validateRememe(req, {}, next);

    expect(req.validatedBody).toEqual({
      valid: false,
      contract: {
        address: CONTRACT,
        contractDeployer: '0xdeployer'
      },
      nfts: [
        {
          metadataError:
            'Error fetching metadata for token_id 1: metadata unavailable'
        }
      ]
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('uses the request contract when Alchemy contract metadata has no address', async () => {
    mockGetContractMetadata.mockResolvedValue({
      contractDeployer: '0xdeployer',
      tokenType: 'ERC721'
    });
    mockGetNftMetadataBatch.mockResolvedValue({
      nfts: [{ tokenId: '1', raw: { metadata: {} } }]
    });
    rememeExistsMock.mockResolvedValue(false);

    const req: any = {
      body: {
        contract: CONTRACT,
        token_ids: ['1'],
        references: [1]
      }
    };

    await validateRememe(req, {}, jest.fn());

    expect(req.validatedBody.contract).toEqual({
      address: CONTRACT,
      contractDeployer: '0xdeployer',
      tokenType: 'ERC721'
    });
    expect(req.validatedBody.valid).toBe(true);
  });
});

describe('hasSubmissionTdh', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('accepts addresses at or above the TDH threshold', async () => {
    getTdhForAddressMock.mockResolvedValue(100);

    await expect(hasSubmissionTdh('0xabc')).resolves.toBe(true);

    expect(getTdhForAddressMock).toHaveBeenCalledWith('0xabc');
  });

  it('rejects addresses below the TDH threshold', async () => {
    getTdhForAddressMock.mockResolvedValue(99);

    await expect(hasSubmissionTdh('0xabc')).resolves.toBe(false);
  });
});
