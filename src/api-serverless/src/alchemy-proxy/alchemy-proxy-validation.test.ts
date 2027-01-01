import fc from 'fast-check';
import {
  contractLookupCacheKey,
  ownerNftsLookupCacheKey,
  parseOwnerNftsQuery,
  tokenMetadataCacheKey,
  tokenMetadataRequestSchema
} from './alchemy-proxy.validation';

const ADDRESS = '0x0000000000000000000000000000000000000001';

describe('tokenMetadataCacheKey', () => {
  it('has a fixed length regardless of the request size', () => {
    fc.assert(
      fc.property(
        fc.array(fc.nat().map(String), { maxLength: 100 }),
        (tokenIds) => {
          const key = tokenMetadataCacheKey({
            address: ADDRESS,
            tokenIds,
            chain: 'ethereum'
          });
          expect(key).toMatch(/^alchemy-token-metadata:[0-9a-f]{64}$/);
        }
      )
    );
  });

  it('ignores body fields the handler does not read', () => {
    const base = { address: ADDRESS, tokenIds: ['1'] };
    const a = tokenMetadataRequestSchema.validate(base).value;
    const b = tokenMetadataRequestSchema.validate({
      ...base,
      unrelated: 'x'.repeat(1000)
    }).value;
    expect(tokenMetadataCacheKey(a)).toBe(tokenMetadataCacheKey(b));
  });

  it('treats numeric and string token ids alike', () => {
    const a = tokenMetadataRequestSchema.validate({
      address: ADDRESS,
      tokenIds: [1]
    }).value;
    const b = tokenMetadataRequestSchema.validate({
      address: ADDRESS,
      tokenIds: ['1']
    }).value;
    expect(a?.tokenIds).toEqual(['1']);
    expect(tokenMetadataCacheKey(a)).toBe(tokenMetadataCacheKey(b));
  });

  it('distinguishes different requests', () => {
    const key = (tokenIds: string[]) =>
      tokenMetadataCacheKey({ address: ADDRESS, tokenIds, chain: 'ethereum' });
    expect(key(['1'])).not.toBe(key(['2']));
    expect(key(['1', '2'])).not.toBe(key(['2', '1']));
  });

  it('returns null without a validated request', () => {
    expect(tokenMetadataCacheKey(undefined)).toBeNull();
  });

  it('does not split the cache by address casing', () => {
    const checksummed = '0x52908400098527886E0F7030069857D2E4169EE7';
    const key = (body: object) =>
      tokenMetadataCacheKey(tokenMetadataRequestSchema.validate(body).value);
    expect(key({ address: checksummed.toLowerCase(), tokenIds: ['1'] })).toBe(
      key({ address: checksummed, tokenIds: ['1'] })
    );
    expect(
      key({ tokens: [{ contract: checksummed.toLowerCase(), tokenId: '1' }] })
    ).toBe(key({ tokens: [{ contract: checksummed, tokenId: '1' }] }));
    expect(
      tokenMetadataRequestSchema.validate({
        tokens: [{ contract: checksummed.toLowerCase(), tokenId: '1' }]
      }).value?.tokens?.[0].contract
    ).toBe(checksummed);
  });

  it('does not split the cache by chain name', () => {
    const key = (chain: string) =>
      tokenMetadataCacheKey({ address: ADDRESS, tokenIds: ['1'], chain });
    expect(key('anything')).toBe(key('ethereum'));
  });
});

describe('parseOwnerNftsQuery', () => {
  const query = { chainId: '1', contract: ADDRESS, owner: ADDRESS };

  it('keeps the existing messages for missing parameters', () => {
    expect(parseOwnerNftsQuery({ ...query, chainId: 'x' })).toEqual({
      error: 'chainId is required'
    });
    expect(parseOwnerNftsQuery({ chainId: '1', contract: ADDRESS })).toEqual({
      error: 'contract and owner are required'
    });
  });

  it('accepts only mainnet and Sepolia', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 2 ** 31 }), (chainId) => {
        const result = parseOwnerNftsQuery({
          ...query,
          chainId: String(chainId)
        });
        const supported = chainId === 1 || chainId === 11155111;
        expect(result.lookup !== undefined).toBe(supported);
        if (!supported) {
          expect(result.error).toBe('Unsupported chainId');
        }
      })
    );
  });

  it('lowercases addresses and owner names', () => {
    const mixedCase = '0x52908400098527886E0F7030069857D2E4169EE7';
    expect(
      parseOwnerNftsQuery({
        ...query,
        chainId: '11155111',
        contract: mixedCase,
        owner: 'Some.ETH',
        pageKey: 'Next'
      }).lookup
    ).toEqual({
      network: 'eth-sepolia',
      contract: mixedCase.toLowerCase(),
      owner: 'some.eth',
      pageKey: 'Next'
    });
  });
});

describe('lookup cache keys', () => {
  it('returns null without a validated lookup', () => {
    expect(contractLookupCacheKey(undefined)).toBeNull();
    expect(ownerNftsLookupCacheKey(undefined)).toBeNull();
  });

  it('has a fixed-length owner NFTs key for any page key', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 1024 }), (pageKey) => {
        const key = ownerNftsLookupCacheKey({
          network: 'eth-mainnet' as never,
          contract: ADDRESS,
          owner: ADDRESS,
          pageKey
        });
        expect(key).toMatch(/^alchemy-owner-nfts:[0-9a-f]{64}$/);
      })
    );
  });
});
