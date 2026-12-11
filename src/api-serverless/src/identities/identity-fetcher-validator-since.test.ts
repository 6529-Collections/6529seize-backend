import { IdentityEntity } from '@/entities/IIdentity';
import { profileWavesDb } from '@/profiles/profile-waves.db';
import { IdentityFetcher } from './identity.fetcher';

jest.mock('@/identity-chain-mirror/chain-identity-reads', () => ({
  identityReadsFromChain: jest.fn(() => false),
  chainIdentityReads: {}
}));

const VALIDATOR = 'bbbbbbbb-0000-4000-8000-000000000001';
const OTHER = 'bbbbbbbb-0000-4000-8000-000000000002';
const ARCHIVED = 'bbbbbbbb-0000-4000-8000-000000000003';
const SINCE = Date.UTC(2026, 10, 13);

function identity(profileId: string): IdentityEntity {
  return {
    profile_id: profileId,
    consolidation_key: `0x${'2'.repeat(40)}`,
    primary_address: `0x${'2'.repeat(40)}`,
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

function overviewRow(id: string) {
  return {
    id,
    handle: `handle-${id.slice(-1)}`,
    primary_address: `0x${id.slice(-1).repeat(40)}`,
    level_raw: 0,
    classification: null
  };
}

function createFetcher() {
  const identitiesDb = {
    getIdentitiesByIds: jest
      .fn()
      .mockResolvedValue([identity(VALIDATOR), identity(OTHER)]),
    getIdentitiesForOverviewsByIds: jest
      .fn()
      .mockResolvedValue([overviewRow(VALIDATOR), overviewRow(OTHER)]),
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
    getIdentityByProfileId: jest.fn().mockResolvedValue(identity(VALIDATOR)),
    getConsolidationInfoForAddress: jest.fn().mockResolvedValue([]),
    getWalletsTdhs: jest.fn().mockResolvedValue({}),
    getPrediscoveredEnsNames: jest.fn().mockResolvedValue([]),
    getActiveMainStageDropIds: jest.fn().mockResolvedValue({}),
    getMainStageWinnerDropIds: jest.fn().mockResolvedValue({}),
    getArtistOfPrevoteCards: jest.fn().mockResolvedValue({}),
    getWaveCreatorProfileIds: jest.fn().mockResolvedValue(new Set())
  };
  const validators = {
    getValidatorSinceByProfileIds: jest.fn(
      async (
        ids: ReadonlyArray<string | null | undefined>
      ): Promise<Record<string, number>> =>
        ids.includes(VALIDATOR) ? { [VALIDATOR]: SINCE } : {}
    )
  };
  const fetcher = new IdentityFetcher(
    identitiesDb as never,
    {} as never,
    {
      getLatestBiosByProfileIds: jest.fn().mockResolvedValue([])
    } as never,
    {
      getTopAbsoluteRepCategoriesByTargetIds: jest.fn().mockResolvedValue([])
    } as never,
    () => ({ resolveName: jest.fn() }),
    { findByProfileIds: jest.fn(async () => new Map()) },
    undefined,
    validators
  );
  return { fetcher, validators };
}

describe('IdentityFetcher validator_since', () => {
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

  it('is on a validator profile min and left out of the others', async () => {
    const { fetcher } = createFetcher();

    const profiles = await fetcher.getOverviewsByIds(
      [VALIDATOR, OTHER, ARCHIVED],
      {}
    );

    expect(profiles[VALIDATOR].validator_since).toBe(SINCE);
    expect(profiles[OTHER]).not.toHaveProperty('validator_since');
    expect(profiles[ARCHIVED]).not.toHaveProperty('validator_since');
  });

  it('is in a validator overview badges and left out of the others', async () => {
    const { fetcher } = createFetcher();

    const overviews = await fetcher.getApiIdentityOverviewsByIds(
      [VALIDATOR, OTHER],
      {}
    );

    expect(overviews[VALIDATOR].badges.validator_since).toBe(SINCE);
    expect(overviews[OTHER].badges).not.toHaveProperty('validator_since');
  });

  it('is on a validator identity', async () => {
    const { fetcher } = createFetcher();

    const found = await fetcher.getIdentityAndConsolidationsByIdentityKey(
      { identityKey: VALIDATOR },
      {}
    );

    expect(found?.validator_since).toBe(SINCE);
  });

  it('rides along on drop authors, v1 and v2', async () => {
    const { fetcher } = createFetcher();

    const authors = await fetcher.getDropResolvedIdentitiesByIds(
      { ids: [VALIDATOR, OTHER] },
      {}
    );
    const authorsV2 = await fetcher.getDropResolvedIdentityProfilesV2ByIds(
      { ids: [VALIDATOR, OTHER] },
      {}
    );

    expect(authors[VALIDATOR].validator_since).toBe(SINCE);
    expect(authors[OTHER]).not.toHaveProperty('validator_since');
    expect(authorsV2[VALIDATOR].badges.validator_since).toBe(SINCE);
    expect(authorsV2[OTHER].badges).not.toHaveProperty('validator_since');
  });
});
