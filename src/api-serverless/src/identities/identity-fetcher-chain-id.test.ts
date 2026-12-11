import { IdentityFetcher } from './identity.fetcher';

const PROFILE_ID = '0f82f1bb-6f1c-4c4b-9d3f-0b1b6b0f7a11';
const CHAIN_ID = '0x' + 'ab'.repeat(32);

/** A fetcher with the given chain ids and a stub profile id lookup. */
function fetcherWith(chainIds: Map<string, string>) {
  const toSiteIds = jest.fn(async () => chainIds);
  const fetcher = new IdentityFetcher(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    () => ({ resolveName: jest.fn() }),
    { findByProfileIds: jest.fn() },
    { toSiteIds }
  );
  const byProfileId = jest
    .spyOn(fetcher as any, 'getIdentityAndConsolidationsByProfileId')
    .mockImplementation(async (id) => ({ id, handle: 'punk6529' }));
  return { fetcher, toSiteIds, byProfileId };
}

describe('IdentityFetcher with an identity chain id', () => {
  it('answers the identity the chain id names, in any case', async () => {
    const { fetcher, toSiteIds, byProfileId } = fetcherWith(
      new Map([[CHAIN_ID, PROFILE_ID]])
    );
    const ctx = {};
    await expect(
      fetcher.getIdentityAndConsolidationsByIdentityKey(
        { identityKey: CHAIN_ID.toUpperCase().replace('0X', '0x') },
        ctx
      )
    ).resolves.toEqual({ id: PROFILE_ID, handle: 'punk6529' });
    expect(toSiteIds).toHaveBeenCalledWith('identity', [CHAIN_ID], ctx);
    expect(byProfileId).toHaveBeenCalledWith(PROFILE_ID, ctx);
  });

  it('answers null for a chain id no identity has', async () => {
    const { fetcher, byProfileId } = fetcherWith(new Map());
    await expect(
      fetcher.getIdentityAndConsolidationsByIdentityKey(
        { identityKey: CHAIN_ID },
        {}
      )
    ).resolves.toBeNull();
    expect(byProfileId).not.toHaveBeenCalled();
  });

  it('keeps a profile id on its own branch', async () => {
    const { fetcher, toSiteIds, byProfileId } = fetcherWith(new Map());
    await fetcher.getIdentityAndConsolidationsByIdentityKey(
      { identityKey: PROFILE_ID },
      {}
    );
    expect(toSiteIds).not.toHaveBeenCalled();
    expect(byProfileId).toHaveBeenCalledWith(PROFILE_ID, {});
  });
});
