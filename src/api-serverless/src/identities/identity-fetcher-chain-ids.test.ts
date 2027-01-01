import { ChainIdOutputContext } from '@/chain-ids/chain-id-output';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { IdentityEntity } from '@/entities/IIdentity';
import { profileWavesDb } from '@/profiles/profile-waves.db';
import { IdentityChainIds } from '@/identities/identity-chain-ids';
import { IdentityFetcher } from './identity.fetcher';

jest.mock('@/identity-chain-mirror/chain-identity-reads', () => ({
  identityReadsFromChain: jest.fn(() => false),
  chainIdentityReads: {}
}));

const ON_CHAIN = 'aaaaaaaa-0000-4000-8000-000000000001';
const OFF_CHAIN = 'aaaaaaaa-0000-4000-8000-000000000002';
const ARCHIVED = 'aaaaaaaa-0000-4000-8000-000000000003';
const ON_CHAIN_ID = `0x${'0c'.repeat(32)}`;
const ARCHIVED_CHAIN_ID = `0x${'a3'.repeat(32)}`;

function identity(profileId: string): IdentityEntity {
  return {
    profile_id: profileId,
    consolidation_key: `0x${'1'.repeat(40)}`,
    primary_address: `0x${'1'.repeat(40)}`,
    handle: `handle-${profileId.slice(-1)}`,
    normalised_handle: `handle-${profileId.slice(-1)}`,
    tdh: 0,
    basetdh_rate: 0,
    xtdh: 0,
    xtdh_rate: 0,
    produced_xtdh: 0,
    granted_xtdh: 0,
    rep: 0,
    cic: 0,
    level_raw: 0,
    pfp: null,
    banner1: null,
    banner2: null,
    classification: null,
    sub_classification: null
  } as unknown as IdentityEntity;
}

function createFetcher(
  chainIdsFinder?: ConstructorParameters<typeof IdentityFetcher>[5]
) {
  const identitiesDb = {
    getIdentitiesByIds: jest
      .fn()
      .mockResolvedValue([identity(ON_CHAIN), identity(OFF_CHAIN)]),
    getIdentitiesForOverviewsByIds: jest.fn().mockResolvedValue([
      {
        id: ON_CHAIN,
        handle: 'on',
        primary_address: '0xon',
        level_raw: 0,
        classification: null
      }
    ]),
    getNewestVersionHandlesOfArchivedProfiles: jest.fn().mockResolvedValue([
      {
        external_id: ARCHIVED,
        handle: 'archived',
        banner1: null,
        banner2: null,
        classification: null,
        sub_classification: null,
        primary_address: '0xarchived'
      }
    ]),
    getIdentityByProfileId: jest.fn().mockResolvedValue(identity(ON_CHAIN)),
    getConsolidationInfoForAddress: jest.fn().mockResolvedValue([]),
    getWalletsTdhs: jest.fn().mockResolvedValue({}),
    getPrediscoveredEnsNames: jest.fn().mockResolvedValue([]),
    getActiveMainStageDropIds: jest.fn().mockResolvedValue({}),
    getMainStageWinnerDropIds: jest.fn().mockResolvedValue({}),
    getArtistOfPrevoteCards: jest.fn().mockResolvedValue({}),
    getWaveCreatorProfileIds: jest.fn().mockResolvedValue(new Set())
  };
  const findByProfileIds = jest.fn(
    async (ids: Iterable<string | null | undefined>) =>
      new Map(
        Array.from(ids)
          .filter((id): id is string => id === ON_CHAIN || id === ARCHIVED)
          .map((id) => [id, id === ON_CHAIN ? ON_CHAIN_ID : ARCHIVED_CHAIN_ID])
      )
  );
  const fetcher = new IdentityFetcher(
    identitiesDb as never,
    {} as never,
    {} as never,
    {} as never,
    () => ({ resolveName: jest.fn() }),
    chainIdsFinder ?? { findByProfileIds }
  );
  return { fetcher, findByProfileIds, identitiesDb };
}

describe('IdentityFetcher chain ids', () => {
  beforeEach(() => {
    jest
      .spyOn(profileWavesDb, 'findProfileWaveIdsByProfileIds')
      .mockResolvedValue({});
    jest
      .spyOn(profileWavesDb, 'findProfileWaveMinsByProfileIds')
      .mockResolvedValue({});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('fills the profile mins of a batch, archived ones too, from one lookup', async () => {
    const { fetcher, findByProfileIds } = createFetcher();
    const ids = [ON_CHAIN, OFF_CHAIN, ARCHIVED];
    const ctx = {};

    const profiles = await fetcher.getOverviewsByIds(ids, ctx);

    expect(profiles[ON_CHAIN].chain_id).toBe(ON_CHAIN_ID);
    expect(profiles[OFF_CHAIN].chain_id).toBeNull();
    expect(profiles[ARCHIVED].archived).toBe(true);
    expect(profiles[ARCHIVED].chain_id).toBe(ARCHIVED_CHAIN_ID);
    expect(findByProfileIds).toHaveBeenCalledTimes(1);
    expect(findByProfileIds).toHaveBeenCalledWith(ids, ctx);
  });

  it('keeps the chain ids when drop-resolved profiles reuse the batch', async () => {
    const { fetcher, findByProfileIds } = createFetcher();
    const ctx = {};
    const profiles = await fetcher.getOverviewsByIds(
      [ON_CHAIN, OFF_CHAIN],
      ctx
    );
    (fetcher as any).cicDb = {
      getLatestBiosByProfileIds: jest.fn().mockResolvedValue([])
    };
    (fetcher as any).ratingsDb = {
      getTopAbsoluteRepCategoriesByTargetIds: jest.fn().mockResolvedValue([])
    };

    const resolved = await fetcher.getDropResolvedIdentitiesByIds(
      { ids: [ON_CHAIN, OFF_CHAIN], baseProfilesById: profiles },
      ctx
    );

    expect(resolved[ON_CHAIN].chain_id).toBe(ON_CHAIN_ID);
    expect(resolved[OFF_CHAIN].chain_id).toBeNull();
    expect(findByProfileIds).toHaveBeenCalledTimes(1);
  });

  it('fills the identity overviews of a batch, unknown ones too, from one lookup', async () => {
    const { fetcher, findByProfileIds } = createFetcher();
    const ids = [ON_CHAIN, OFF_CHAIN];

    const overviews = await fetcher.getApiIdentityOverviewsByIds(ids, {});

    expect(overviews[ON_CHAIN].chain_id).toBe(ON_CHAIN_ID);
    expect(overviews[OFF_CHAIN].chain_id).toBeNull();
    expect(overviews[OFF_CHAIN].primary_address).toBe('UNKNOWN');
    expect(findByProfileIds).toHaveBeenCalledTimes(1);
  });

  it('fills a single identity looked up by its profile id', async () => {
    const { fetcher, findByProfileIds } = createFetcher();

    const found = await fetcher.getIdentityAndConsolidationsByIdentityKey(
      { identityKey: ON_CHAIN },
      {}
    );

    expect(found?.id).toBe(ON_CHAIN);
    expect(found?.chain_id).toBe(ON_CHAIN_ID);
    expect(findByProfileIds).toHaveBeenCalledTimes(1);
    expect(findByProfileIds).toHaveBeenCalledWith([ON_CHAIN], {});
  });
});

describe('IdentityFetcher when the chain id lookup fails', () => {
  const failure = new Error('resolver down');

  function createFailingFetcher() {
    jest.spyOn(chainIdResolver, 'toChainIds').mockRejectedValue(failure);
    const created = createFetcher(new IdentityChainIds());
    (created.fetcher as any).cicDb = {
      getLatestBiosByProfileIds: jest.fn().mockResolvedValue([])
    };
    (created.fetcher as any).ratingsDb = {
      getTopAbsoluteRepCategoriesByTargetIds: jest.fn().mockResolvedValue([])
    };
    return created;
  }

  beforeEach(() => {
    jest
      .spyOn(profileWavesDb, 'findProfileWaveIdsByProfileIds')
      .mockResolvedValue({});
    jest
      .spyOn(profileWavesDb, 'findProfileWaveMinsByProfileIds')
      .mockResolvedValue({});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('still reads an identity, with a null chain id', async () => {
    const { fetcher } = createFailingFetcher();

    const found = await fetcher.getIdentityAndConsolidationsByIdentityKey(
      { identityKey: ON_CHAIN },
      {}
    );

    expect(found?.id).toBe(ON_CHAIN);
    expect(found?.chain_id).toBeNull();
  });

  it('still reads profiles, with null chain ids', async () => {
    const { fetcher } = createFailingFetcher();

    const profiles = await fetcher.getOverviewsByIds([ON_CHAIN, ARCHIVED], {});

    expect(profiles[ON_CHAIN].chain_id).toBeNull();
    expect(profiles[ARCHIVED].chain_id).toBeNull();
  });

  it('still reads drop authors, v1 and v2, with null chain ids', async () => {
    const { fetcher } = createFailingFetcher();

    const authors = await fetcher.getDropResolvedIdentitiesByIds(
      { ids: [ON_CHAIN] },
      {}
    );
    const authorsV2 = await fetcher.getDropResolvedIdentityProfilesV2ByIds(
      { ids: [ON_CHAIN] },
      {}
    );

    expect(authors[ON_CHAIN].handle).toBe('handle-1');
    expect(authors[ON_CHAIN].chain_id).toBeNull();
    expect(authorsV2[ON_CHAIN].handle).toBe('on');
    expect(authorsV2[ON_CHAIN].chain_id).toBeNull();
  });

  it('fails the read under a strict context', async () => {
    const { fetcher } = createFailingFetcher();
    const strict: ChainIdOutputContext = { strictChainIdOutputs: true };

    await expect(fetcher.getOverviewsByIds([ON_CHAIN], strict)).rejects.toBe(
      failure
    );
    await expect(
      fetcher.getIdentityAndConsolidationsByIdentityKey(
        { identityKey: ON_CHAIN },
        strict
      )
    ).rejects.toBe(failure);
  });
});
