import { Contract } from 'ethers';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FoundationAdapter } from '@/nft-links/adapters/foundation';
import { NftLinkResolver } from '@/nft-links/nft-link-resolver';
import { getAdapterFor } from '@/nft-links/adapters/registry';
import { validateLinkUrl } from '@/nft-links/nft-link-resolver.validator';
import { FoundationMediaUnavailableError } from '@/nft-links/foundation-media-unavailable';
import {
  fetchJsonWithTimeout,
  fetchTextWithTimeout,
  HttpError,
  NftLinkHttpTimeoutError
} from '@/nft-links/lib/http';

jest.mock('ethers', () => ({
  ...jest.requireActual('ethers'),
  Contract: jest.fn()
}));
jest.mock('../lib/onchain', () => ({
  getProvider: jest.fn(),
  formatTokenAmount: jest.fn(() => '1')
}));
jest.mock('../lib/http', () => ({
  ...jest.requireActual('../lib/http'),
  fetchJsonWithTimeout: jest.fn(),
  fetchTextWithTimeout: jest.fn()
}));
jest.mock('./registry', () => ({ getAdapterFor: jest.fn() }));

const contract = '0x330e35276fc1f8cd4f6e4039dd0e3ebe7389d86f';
const url = `https://foundation.app/mint/eth/${contract}/1`;
const canonical = validateLinkUrl(url);
const metadataUrl = 'https://example.com/token.json';
const imageUrl = 'https://example.com/artwork.jpg';
const nft = { tokenURI: jest.fn(), name: jest.fn() };
const market = {
  getBuyPrice: jest.fn(),
  getReserveAuctionIdFor: jest.fn()
};
const resolver = new NftLinkResolver();
const revert = () =>
  Object.assign(new Error('execution reverted'), {
    code: 'CALL_EXCEPTION',
    data: '0x'
  });

beforeEach(() => {
  jest.resetAllMocks();
  jest
    .mocked(Contract)
    .mockImplementation(
      (address) => (address === contract ? nft : market) as unknown as Contract
    );
  jest.mocked(getAdapterFor).mockReturnValue(new FoundationAdapter());
  nft.tokenURI.mockResolvedValue(metadataUrl);
  nft.name.mockResolvedValue('Born Again');
  market.getBuyPrice.mockResolvedValue([
    '0x0000000000000000000000000000000000000000',
    BigInt(0)
  ]);
  market.getReserveAuctionIdFor.mockResolvedValue(BigInt(0));
  jest.mocked(fetchJsonWithTimeout).mockResolvedValue({
    name: 'Born Again #1',
    image: imageUrl
  });
});

it.each([url, url.replace('foundation.app', 'www.foundation.app')])(
  'resolves Foundation metadata without ever fetching the marketplace page: %s',
  async (input) => {
    await expect(resolver.resolve(input, {})).resolves.toMatchObject({
      asset: {
        title: 'Born Again #1',
        media: { kind: 'image', imageUrl }
      }
    });
    expect(fetchJsonWithTimeout).toHaveBeenCalledWith(metadataUrl, {
      timeoutMs: 1800
    });
    expect(fetchTextWithTimeout).not.toHaveBeenCalled();
  }
);

it('accepts usable media without a title or collection name', async () => {
  nft.name.mockRejectedValue(new Error('optional name unavailable'));
  jest.mocked(fetchJsonWithTimeout).mockResolvedValue({ image: imageUrl });
  await expect(resolver.resolve(url, {})).resolves.toMatchObject({
    asset: { media: { kind: 'image', imageUrl } }
  });
  expect(fetchTextWithTimeout).not.toHaveBeenCalled();
});

it.each(['utf8', 'percent', 'base64'])(
  'resolves fully on-chain JSON and a raster image without HTTP: %s',
  async (encoding) => {
    const bytes = readFileSync(
      join(__dirname, '../../../scripts/media-fixtures/png')
    );
    const image = `data:image/png;base64,${bytes.toString('base64')}`;
    const json = JSON.stringify({ name: 'Castle in the Sky', image });
    const uri =
      encoding === 'base64'
        ? `data:application/json;base64,${Buffer.from(json).toString('base64')}`
        : `data:application/json;utf8,${encoding === 'percent' ? encodeURIComponent(json) : json}`;
    nft.tokenURI.mockResolvedValue(uri);
    await expect(resolver.resolve(url, {})).resolves.toMatchObject({
      asset: {
        title: 'Castle in the Sky',
        media: { kind: 'image', imageUrl: image }
      }
    });
    expect(fetchJsonWithTimeout).not.toHaveBeenCalled();
    expect(fetchTextWithTimeout).not.toHaveBeenCalled();
  }
);

it.each([
  'data:application/json;utf8,broken',
  'data:application/json;base64,%%%',
  'data:application/json,null',
  'data:application/json,[]',
  'data:text/html,<html></html>',
  `data:application/json,${JSON.stringify({ image: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' })}`
])(
  'classifies unusable inline content without network retries',
  async (uri) => {
    nft.tokenURI.mockResolvedValue(uri);
    await expect(resolver.resolve(url, {})).rejects.toBeInstanceOf(
      FoundationMediaUnavailableError
    );
    expect(fetchJsonWithTimeout).not.toHaveBeenCalled();
    expect(fetchTextWithTimeout).not.toHaveBeenCalled();
  }
);

it('keeps animation metadata and skips empty or non-string image aliases', async () => {
  jest.mocked(fetchJsonWithTimeout).mockResolvedValue({
    image: 123,
    image_url: ' ',
    imageUrl,
    animation_url: 'https://example.com/artwork.mp4'
  });
  await expect(resolver.resolve(url, {})).resolves.toMatchObject({
    asset: {
      media: {
        kind: 'animation',
        imageUrl,
        animationUrl: 'https://example.com/artwork.mp4'
      }
    }
  });
});

it('resolves animation-only metadata without the marketplace', async () => {
  jest.mocked(fetchJsonWithTimeout).mockResolvedValue({
    animation_url: 'https://example.com/artwork.mp4'
  });
  await expect(resolver.resolve(url, {})).resolves.toMatchObject({
    asset: {
      media: {
        kind: 'animation',
        animationUrl: 'https://example.com/artwork.mp4'
      }
    }
  });
  expect(fetchTextWithTimeout).not.toHaveBeenCalled();
});

it('normalizes decentralized media and ignores invalid aliases', async () => {
  jest.mocked(fetchJsonWithTimeout).mockResolvedValue({
    image: 'javascript:alert(1)',
    image_url: 'ipfs://QmQxerY4QNFMsU8Bp6becxzdTdaDb8cnSD4Hx8m2TYCo7y/nft.jpg'
  });
  const result = await resolver.resolve(url, {});
  expect(result.asset.media?.imageUrl).toContain(
    '/ipfs/QmQxerY4QNFMsU8Bp6becxzdTdaDb8cnSD4Hx8m2TYCo7y/nft.jpg'
  );
});

it.each([
  {},
  { name: 'No media' },
  { image: null, animation_url: ' ' },
  { image: 'javascript:alert(1)' },
  { image: 'not-a-url' },
  { image: 'https://user:password@example.com/nft.jpg' }
])(
  'identifies successfully fetched metadata without usable media: %j',
  async (metadata) => {
    jest.mocked(fetchJsonWithTimeout).mockResolvedValue(metadata);
    await expect(resolver.resolve(url, {})).rejects.toMatchObject({
      canonicalId: canonical.canonicalId
    });
    await expect(resolver.resolve(url, {})).rejects.toBeInstanceOf(
      FoundationMediaUnavailableError
    );
    expect(fetchTextWithTimeout).not.toHaveBeenCalled();
  }
);

it.each(['', ' '])(
  'records an empty token URI without a page request',
  async (uri) => {
    nft.tokenURI.mockResolvedValue(uri);
    await expect(resolver.resolve(url, {})).rejects.toBeInstanceOf(
      FoundationMediaUnavailableError
    );
    expect(fetchJsonWithTimeout).not.toHaveBeenCalled();
    expect(fetchTextWithTimeout).not.toHaveBeenCalled();
  }
);

it('handles a confirmed tokenURI revert as unavailable metadata', async () => {
  nft.tokenURI.mockRejectedValue(revert());
  await expect(resolver.resolve(url, {})).rejects.toBeInstanceOf(
    FoundationMediaUnavailableError
  );
});

it.each(['upstream timeout', '0xinvalid', '0x1'])(
  'keeps malformed revert data retryable: %s',
  async (data) => {
    const failure = Object.assign(revert(), { data });
    nft.tokenURI.mockRejectedValue(failure);
    await expect(resolver.resolve(url, {})).rejects.toBe(failure);
    expect(fetchTextWithTimeout).not.toHaveBeenCalled();
  }
);

it.each([
  new Error('RPC transport failed'),
  Object.assign(new Error('RPC timed out'), { code: 'TIMEOUT' }),
  Object.assign(new Error('missing revert data'), {
    code: 'CALL_EXCEPTION',
    data: null
  })
])('propagates RPC failures unchanged: %s', async (failure) => {
  nft.tokenURI.mockRejectedValue(failure);
  await expect(resolver.resolve(url, {})).rejects.toBe(failure);
  expect(fetchTextWithTimeout).not.toHaveBeenCalled();
});

it.each([
  new HttpError(404, metadataUrl, 'gateway 404'),
  new HttpError(429, metadataUrl, 'gateway throttled'),
  new HttpError(503, metadataUrl, 'gateway unavailable'),
  new NftLinkHttpTimeoutError(),
  new SyntaxError('invalid gateway JSON')
])('propagates metadata gateway failures unchanged: %s', async (failure) => {
  jest.mocked(fetchJsonWithTimeout).mockRejectedValue(failure);
  await expect(resolver.resolve(url, {})).rejects.toBe(failure);
  expect(fetchTextWithTimeout).not.toHaveBeenCalled();
});

it.each([null, [], 'not metadata'])(
  'keeps malformed JSON metadata retryable: %j',
  async (metadata) => {
    jest.mocked(fetchJsonWithTimeout).mockResolvedValue(metadata);
    await expect(resolver.resolve(url, {})).rejects.toBeInstanceOf(SyntaxError);
  }
);

it('probes another contract-level candidate after a confirmed revert', async () => {
  nft.tokenURI.mockRejectedValueOnce(revert());
  await expect(
    resolver.resolve(`https://foundation.app/mint/eth/${contract}`, {})
  ).resolves.toMatchObject({ asset: { tokenId: '0' } });
  expect(fetchTextWithTimeout).not.toHaveBeenCalled();
});

it('does not swallow a transport failure during contract-level discovery', async () => {
  const failure = new Error('RPC connection reset');
  nft.tokenURI.mockRejectedValue(failure);
  await expect(
    resolver.resolve(`https://foundation.app/mint/eth/${contract}`, {})
  ).rejects.toBe(failure);
  expect(nft.tokenURI).toHaveBeenCalledTimes(1);
});
