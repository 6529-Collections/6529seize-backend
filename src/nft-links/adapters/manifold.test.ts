import fetch from '@/http/request-once';
import { SingleHopFixture } from '@/tests/fixtures/single-hop-response';
import { Interface, JsonRpcProvider } from 'ethers';
import { getProvider } from '@/nft-links/lib/onchain';
import {
  NftLinkResolutionDeadlineError,
  withNftLinkResolutionBudget
} from '@/nft-links/resolution-budget';
import { ManifoldAdapter } from './manifold';
import { getAdapterFor } from './registry';
import { NftLinkResolver } from '../nft-link-resolver';
import { validateLinkUrl } from '../nft-link-resolver.validator';
import { routePublicNetworkToFixtures } from '@/tests/fixtures/public-network-fixture';

jest.mock('@/http/request-once', () => ({
  ...jest.requireActual('@/http/request-once'),
  __esModule: true,
  default: jest.fn()
}));
jest.mock('./registry', () => ({ getAdapterFor: jest.fn() }));
jest.mock('@/nft-links/lib/onchain', () => ({
  ...jest.requireActual('@/nft-links/lib/onchain'),
  getProvider: jest.fn()
}));

const viewUrl = 'https://app.manifold.xyz/?id=1234567';
const canonical = validateLinkUrl(viewUrl);
const apiUrl =
  'https://apps.api.manifoldxyz.dev/public/instance/data?id=1234567';
const imageUrl = 'https://example.com/synthetic-token.png';
const token = {
  name: 'Synthetic selected token',
  description: 'Synthetic description',
  image: imageUrl
};
const tokenIdentity = {
  contractAddress: '0x81a167d3217e566191d8bffb6df0dbaf1c48639c',
  tokenId: '11',
  spec: 'ERC721'
};
const tokenUriInterface = new Interface([
  'function tokenURI(uint256 tokenId) view returns (string)'
]);
const call = jest.fn();

function serveInstance(data: unknown) {
  jest.mocked(fetch).mockImplementation(async (url) => {
    if (String(url) !== apiUrl) {
      return new SingleHopFixture('', { status: 404, url: String(url) });
    }
    return new SingleHopFixture(JSON.stringify(data), {
      status: 200,
      url: apiUrl
    });
  });
}

async function resolveInstance(data: unknown) {
  serveInstance(data);
  return new ManifoldAdapter().resolveFast(canonical);
}

describe('Manifold instance metadata through the real adapter and resolver', () => {
  let restoreNetwork: () => void;
  beforeAll(() => {
    restoreNetwork = routePublicNetworkToFixtures();
  });
  afterAll(() => restoreNetwork());
  beforeEach(() => {
    jest.mocked(fetch).mockReset();
    jest.mocked(getAdapterFor).mockReturnValue(new ManifoldAdapter());
    call.mockReset();
    jest
      .mocked(getProvider)
      .mockClear()
      .mockReturnValue({ call } as unknown as JsonRpcProvider);
  });

  it('resolves the Alien tokenAsset response without a claim CTA or webpage fallback', async () => {
    const url = 'https://manifold.xyz/@cuttle/id/3474276592';
    const assetImage =
      'https://arweave.net/kbDa-llHdkVtJ5CIUlNoZEVcx6JyPDRwpaurGade6Jg';
    jest.mocked(fetch).mockResolvedValueOnce(
      new SingleHopFixture(
        JSON.stringify({
          id: 3474276592,
          appName: '1 of 1 Token',
          name: 'Wrong root title',
          image: 'https://example.com/wrong.png',
          publicData: {
            tokenId: '200',
            tokenAsset: {
              name: 'Alien',
              description: '八腕一墨',
              image: assetImage
            },
            mintPrice: {
              value: '1000000000000000000',
              currency: 'ETH',
              decimals: 18
            }
          }
        }),
        { status: 200 }
      )
    );
    const card = await new NftLinkResolver().resolve(url, {});
    expect(card.asset).toMatchObject({
      title: 'Alien',
      description: '八腕一墨',
      media: {
        kind: 'image',
        imageUrl:
          'https://media.6529.io/arweave/kbDa-llHdkVtJ5CIUlNoZEVcx6JyPDRwpaurGade6Jg'
      }
    });
    expect(card.market).toEqual({
      saleType: 'UNKNOWN',
      cta: { label: 'View on Manifold', url }
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(jest.mocked(fetch).mock.calls[0][0]).toBe(
      'https://apps.api.manifoldxyz.dev/public/instance/data?id=3474276592'
    );
  });

  it.each([undefined, 7654321, '01234567'])(
    'rejects unbound tokenAsset ID %s',
    async (id) => {
      await expect(
        resolveInstance({ id, publicData: { tokenAsset: token } })
      ).rejects.toThrow('Invalid Manifold instance response');
    }
  );

  it.each([null, [], 'invalid'])(
    'rejects malformed tokenAsset %j instead of falling back to claim metadata',
    async (tokenAsset) => {
      await expect(
        resolveInstance({
          id: 1234567,
          image: imageUrl,
          publicData: { tokenAsset, asset: token }
        })
      ).rejects.toThrow('Invalid Manifold token asset');
    }
  );

  it('normalizes tokenAsset media aliases and retains animation metadata', async () => {
    const result = await resolveInstance({
      id: '1234567',
      publicData: {
        tokenAsset: {
          name: 'Animated token',
          image_url:
            'ipfs://QmYwAPJzv5CZsnAzt8auVTL6rQJ8K8Y1YwecqHHU1Q6iCk/image.png',
          animation: 'https://example.com/art.mp4'
        }
      }
    });
    expect(result?.patch.asset?.media).toEqual({
      kind: 'animation',
      imageUrl:
        'https://media.6529.io/ipfs/QmYwAPJzv5CZsnAzt8auVTL6rQJ8K8Y1YwecqHHU1Q6iCk/image.png',
      animationUrl: 'https://example.com/art.mp4'
    });
    expect(result?.patch.market?.saleType).toBe('UNKNOWN');
  });

  it('rejects unsafe tokenAsset URLs as media candidates', async () => {
    const result = await resolveInstance({
      id: 1234567,
      publicData: {
        tokenAsset: {
          image: 'https://user:password@example.com/image.png',
          animation_url: 'javascript:alert(1)'
        }
      }
    });
    expect(result?.patch.asset?.media).toBeUndefined();
  });

  it('resolves claim asset metadata without fetching a failing page', async () => {
    serveInstance({
      id: 1234567,
      publicData: {
        asset: { ...token, animation_url: 'https://example.com/video.mp4' },
        mintPrice: { value: '0', currency: 'ETH', decimals: 18 }
      }
    });
    const card = await new NftLinkResolver().resolve(viewUrl, {});
    expect(card.asset).toMatchObject({
      title: token.name,
      description: token.description,
      media: {
        kind: 'animation',
        imageUrl,
        animationUrl: 'https://example.com/video.mp4'
      }
    });
    expect(card.market.saleType).toBe('CLAIM');
    expect(card.market.price).toEqual({ amount: '0.0', currency: 'ETH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 7654321])(
    'rejects unbound claim asset ID %s',
    async (id) => {
      await expect(
        resolveInstance({ id, publicData: { asset: token } })
      ).rejects.toThrow('Invalid Manifold instance response');
    }
  );

  it('normalizes claim asset image aliases and ignores invalid animation', async () => {
    const cid = 'QmYwAPJzv5CZsnAzt8auVTL6rQJ8K8Y1YwecqHHU1Q6iCk';
    const result = await resolveInstance({
      id: 1234567,
      publicData: {
        asset: {
          name: token.name,
          image_url: `ipfs://${cid}/image.png`,
          animation: 'javascript:alert(1)'
        }
      }
    });
    expect(result?.patch.asset?.media).toEqual({
      kind: 'image',
      imageUrl: `https://media.6529.io/ipfs/${cid}/image.png`
    });
  });

  it.each([undefined, '7000'])(
    'allows a slow slug lookup and metadata fetch with timeout %s',
    async (override) => {
      const previous = process.env.MANIFOLD_TIMEOUT_MS;
      if (override) process.env.MANIFOLD_TIMEOUT_MS = override;
      else delete process.env.MANIFOLD_TIMEOUT_MS;
      jest.useFakeTimers();
      try {
        const slugUrl = 'https://app.manifold.xyz/c/synthetic-claim';
        jest.mocked(fetch).mockImplementation(
          (url, options) =>
            new Promise((resolve, reject) => {
              options?.signal?.addEventListener('abort', () =>
                reject(new Error('aborted'))
              );
              setTimeout(
                () =>
                  resolve(
                    new SingleHopFixture(
                      String(url) === slugUrl
                        ? '<script>{"instanceId":1234567}</script>'
                        : JSON.stringify({
                            id: 1234567,
                            publicData: { asset: token }
                          }),
                      { status: 200, url: String(url) }
                    )
                  ),
                override ? 5500 : 2000
              );
            })
        );
        const pending = new ManifoldAdapter().resolveFast(
          validateLinkUrl(slugUrl)
        );
        const assertion = expect(pending).resolves.toMatchObject({
          patch: { asset: { title: token.name } }
        });
        await jest.advanceTimersByTimeAsync(override ? 11000 : 4000);
        await assertion;
        expect(fetch).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
        if (previous === undefined) delete process.env.MANIFOLD_TIMEOUT_MS;
        else process.env.MANIFOLD_TIMEOUT_MS = previous;
      }
    }
  );

  it('resolves selected-token title and media without fetching a failing OG page', async () => {
    serveInstance({
      id: 1234567,
      name: 'Unverified root title must not replace the selected token',
      image: 'https://example.com/wrong-product.png',
      publicData: {
        network: 1,
        selectedToken: { ...token, ...tokenIdentity },
        listingType: 'synthetic-auction',
        mintPrice: {
          value: '1000000000000000000',
          currency: 'ETH',
          decimals: 18
        }
      }
    });
    const card = await new NftLinkResolver().resolve(viewUrl, {});
    expect(card.asset).toMatchObject({
      title: token.name,
      description: token.description,
      media: { kind: 'image', imageUrl }
    });
    expect(card.market).toEqual({
      saleType: 'UNKNOWN',
      cta: { label: 'View on Manifold', url: canonical.viewUrl }
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(jest.mocked(fetch).mock.calls[0][0]).toBe(apiUrl);
    expect(getProvider).not.toHaveBeenCalled();
  });

  it.each([token.name, ''])(
    'recovers missing selected-token media from tokenURI with listing title %j',
    async (name) => {
      const arweaveId = 'o7Tj5RqgFEwpt4cQ33Rm_huvCssDAhI5DXjQjYQcNMw';
      const metadataUrl = `https://media.6529.io/arweave/${arweaveId}`;
      const animationUrl = 'https://example.com/token-animation.mp4';
      call.mockResolvedValue(
        tokenUriInterface.encodeFunctionResult('tokenURI', [
          `https://arweave.net/${arweaveId}`
        ])
      );
      jest
        .mocked(fetch)
        .mockResolvedValueOnce(
          new SingleHopFixture(
            JSON.stringify({
              id: 1234567,
              publicData: {
                network: 1,
                listingType: 'auction',
                selectedToken: { ...tokenIdentity, name, image: '' }
              }
            }),
            { status: 200, url: apiUrl }
          )
        )
        .mockResolvedValueOnce(
          new SingleHopFixture(
            JSON.stringify({
              image_url: imageUrl,
              animation_url: animationUrl
            }),
            { status: 200, url: metadataUrl }
          )
        );

      const card = await new NftLinkResolver().resolve(viewUrl, {});

      expect(card.asset.title).toBe(name || undefined);
      expect(card.asset.media).toEqual({
        kind: 'animation',
        imageUrl,
        animationUrl
      });
      expect(card.market.saleType).toBe('UNKNOWN');
      expect(getProvider).toHaveBeenCalledWith('eth');
      expect(call).toHaveBeenCalledWith({
        to: tokenIdentity.contractAddress,
        data: tokenUriInterface.encodeFunctionData('tokenURI', [BigInt(11)])
      });
      expect(jest.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
        apiUrl,
        metadataUrl
      ]);
    }
  );

  it.each([
    { network: 137, selectedToken: tokenIdentity },
    { network: 1, selectedToken: { ...tokenIdentity, spec: 'ERC1155' } },
    { network: 1, selectedToken: { ...tokenIdentity, contractAddress: 'eth' } },
    {
      network: 1,
      selectedToken: { ...tokenIdentity, tokenId: '9'.repeat(78) }
    },
    { network: 1, selectedToken: { ...tokenIdentity, tokenId: -1 } },
    { network: 1, selectedToken: { ...tokenIdentity, tokenId: 11.5 } }
  ])(
    'skips RPC for an unsupported selected-token identity %j',
    async (data) => {
      const result = await resolveInstance({ id: 1234567, publicData: data });
      expect(result?.patch.asset?.media).toBeUndefined();
      expect(getProvider).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps Open Graph eligible when the selected-token RPC read fails', async () => {
    call.mockRejectedValue(new Error('tokenURI reverted'));
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        new SingleHopFixture(
          JSON.stringify({
            id: 1234567,
            publicData: {
              network: 1,
              selectedToken: { ...tokenIdentity, name: token.name }
            }
          }),
          { status: 200, url: apiUrl }
        )
      )
      .mockResolvedValueOnce(
        new SingleHopFixture(
          `<meta property="og:image" content="${imageUrl}">`,
          {
            status: 200,
            url: canonical.viewUrl
          }
        )
      );

    const card = await new NftLinkResolver().resolve(viewUrl, {});

    expect(card.asset.media?.imageUrl).toBe(imageUrl);
    expect(call).toHaveBeenCalledTimes(1);
    expect(jest.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
      apiUrl,
      canonical.viewUrl
    ]);
  });

  it.each(['rejects', 'succeeds'])(
    'propagates budget expiry when tokenURI %s after the deadline',
    async (result) => {
      const timeoutMs = 5_000;
      let now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
      serveInstance({
        id: 1234567,
        publicData: {
          network: 1,
          selectedToken: { ...tokenIdentity, name: token.name }
        }
      });
      call.mockImplementation(async () => {
        now += timeoutMs;
        if (result === 'rejects') throw new Error('RPC read timed out');
        return tokenUriInterface.encodeFunctionResult('tokenURI', [
          'https://example.com/metadata.json'
        ]);
      });

      try {
        await expect(
          withNftLinkResolutionBudget(timeoutMs, () =>
            new ManifoldAdapter().resolveFast(canonical)
          )
        ).rejects.toBeInstanceOf(NftLinkResolutionDeadlineError);
        expect(call).toHaveBeenCalledTimes(1);
        expect(jest.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
          apiUrl
        ]);
      } finally {
        clock.mockRestore();
      }
    }
  );

  it.each([1234567, '1234567'])(
    'accepts an exactly matching primitive instance ID %s',
    async (id) => {
      const result = await resolveInstance({
        id,
        publicData: { selectedToken: token }
      });
      expect(result?.patch.asset?.title).toBe(token.name);
    }
  );

  it.each([1234567, 7654321])(
    'binds a slug-discovered ID to the instance response %s',
    async (id) => {
      const slugUrl = 'https://app.manifold.xyz/c/synthetic-claim';
      jest
        .mocked(fetch)
        .mockResolvedValueOnce(
          new SingleHopFixture(
            '<script type="application/json">{"instanceId":1234567}</script>',
            { status: 200, url: slugUrl }
          )
        )
        .mockResolvedValueOnce(
          new SingleHopFixture(
            JSON.stringify({
              id,
              publicData: { selectedToken: token }
            }),
            { status: 200, url: apiUrl }
          )
        );
      const result = new ManifoldAdapter().resolveFast(
        validateLinkUrl(slugUrl)
      );
      if (id === 1234567) {
        await expect(result).resolves.toMatchObject({
          patch: { asset: { title: token.name } }
        });
      } else {
        await expect(result).rejects.toThrow(
          'Invalid Manifold instance response'
        );
      }
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(jest.mocked(fetch).mock.calls[1][0]).toBe(apiUrl);
    }
  );

  it.each([
    undefined,
    null,
    7654321,
    '7654321',
    true,
    {},
    [],
    1234567.5,
    Number.MAX_SAFE_INTEGER + 1,
    '01234567'
  ])(
    'rejects an unbound response ID %j before returning metadata',
    async (id) => {
      serveInstance({ id, publicData: { selectedToken: token } });
      await expect(new NftLinkResolver().resolve(viewUrl, {})).rejects.toThrow(
        'Invalid Manifold instance response'
      );
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  );

  it.each([null, [], 'invalid', 123])(
    'rejects a non-object response %j',
    async (data) => {
      await expect(resolveInstance(data)).rejects.toThrow(
        'Invalid Manifold instance response'
      );
    }
  );

  it.each([null, [], 'invalid', 123])(
    'rejects malformed selected-token objects %j',
    async (selectedToken) => {
      await expect(
        resolveInstance({
          id: 1234567,
          name: 'Must not use legacy claim',
          image: imageUrl,
          publicData: { selectedToken }
        })
      ).rejects.toThrow('Invalid Manifold selected token');
    }
  );

  it('does not coerce non-string metadata or read unverified token identities', async () => {
    const result = await resolveInstance({
      id: 1234567,
      publicData: {
        selectedToken: {
          name: { value: 'not a title' },
          description: 7,
          image: {},
          contractAddress: 'invalid',
          tokenId: {},
          spec: 'unsupported'
        }
      }
    });
    expect(result?.patch.asset).toEqual({
      title: undefined,
      description: undefined,
      media: undefined
    });
    expect(result?.patch.market?.saleType).toBe('UNKNOWN');
  });

  it('normalizes supported decentralized media through the existing resolver', async () => {
    const cid = 'QmYwAPJzv5CZsnAzt8auVTL6rQJ8K8Y1YwecqHHU1Q6iCk';
    const result = await resolveInstance({
      id: 1234567,
      publicData: {
        selectedToken: { ...token, image: `ipfs://${cid}/image.png` }
      }
    });
    expect(result?.patch.asset?.media?.imageUrl).toBe(
      `https://media.6529.io/ipfs/${cid}/image.png`
    );
  });

  it.each([
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    'file:///tmp/a.png',
    '//example.com/a.png',
    'https://user:password@example.com/a.png',
    'not a url',
    '   '
  ])(
    'omits unsupported or credential-bearing selected-token media %s',
    async (image) => {
      const result = await resolveInstance({
        id: 1234567,
        publicData: { selectedToken: { ...token, image } }
      });
      expect(result?.patch.asset?.media).toBeUndefined();
    }
  );

  it('retains the existing OG fallback when selected-token media is absent', async () => {
    serveInstance({
      id: 1234567,
      publicData: { selectedToken: { name: token.name } }
    });
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        new SingleHopFixture(
          JSON.stringify({
            id: 1234567,
            publicData: { selectedToken: { name: token.name } }
          }),
          { status: 200, url: apiUrl }
        )
      )
      .mockResolvedValueOnce(
        new SingleHopFixture(
          `<meta property="og:image" content="${imageUrl}">`,
          {
            status: 200,
            url: canonical.viewUrl
          }
        )
      );
    const card = await new NftLinkResolver().resolve(viewUrl, {});
    expect(card.asset.media?.imageUrl).toBe(imageUrl);
    expect(card.market.saleType).toBe('UNKNOWN');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: 'Listed token', image: imageUrl },
    { instance: { title: 'Listed token' }, image: imageUrl },
    { data: { title: 'Listed token', imageUrl } }
  ])(
    'retains legacy assets for a listingType-only response without an OG fetch',
    async (legacy) => {
      serveInstance({
        ...legacy,
        publicData: {
          listingType: 'future-product',
          mintPrice: { value: 'invalid', currency: {} }
        }
      });
      const card = await new NftLinkResolver().resolve(viewUrl, {});
      expect(card.asset).toMatchObject({
        title: 'Listed token',
        media: { kind: 'image', imageUrl }
      });
      expect(card.market).toEqual({
        saleType: 'UNKNOWN',
        cta: { label: 'View on Manifold', url: canonical.viewUrl }
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    undefined,
    null,
    {},
    'not an instance id',
    Number.MAX_SAFE_INTEGER + 1
  ])(
    'preserves usable legacy metadata when its ID is missing or unrecognized: %j',
    async (id) => {
      const result = await resolveInstance({
        id,
        name: 'Legacy claim',
        image: imageUrl
      });
      expect(result?.patch.asset?.title).toBe('Legacy claim');
      expect(result?.patch.asset?.media?.imageUrl).toBe(imageUrl);
      expect(result?.patch.market?.saleType).toBe('CLAIM');
    }
  );

  it.each([7654321, '7654321'])(
    'rejects a known mismatching legacy response ID %s',
    async (id) => {
      await expect(
        resolveInstance({ id, name: 'Wrong instance', image: imageUrl })
      ).rejects.toThrow('Invalid Manifold instance response');
    }
  );

  it.each([
    {
      name: 'Legacy claim',
      image: imageUrl,
      description: 'Legacy',
      price: '150',
      currency: 'ETH',
      decimals: 2
    },
    {
      data: {
        title: 'Legacy claim',
        imageUrl,
        description: 'Legacy',
        mintPrice: '150',
        currencySymbol: 'ETH',
        decimals: 2
      }
    },
    {
      instance: { title: 'Legacy claim' },
      image: imageUrl,
      description: 'Legacy',
      publicData: { mintPrice: { value: '150', currency: 'ETH', decimals: 2 } }
    }
  ])(
    'preserves existing claim and edition metadata/price shapes',
    async (legacy) => {
      const result = await resolveInstance({ id: 1234567, ...legacy });
      expect(result?.patch.asset).toEqual({
        title: 'Legacy claim',
        description: 'Legacy',
        media: { kind: 'image', imageUrl }
      });
      expect(result?.patch.market).toEqual({
        saleType: 'CLAIM',
        price: { amount: '1.5', currency: 'ETH' },
        cta: { label: 'Claim', url: canonical.viewUrl }
      });
    }
  );
});
