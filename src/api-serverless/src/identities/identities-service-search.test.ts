import { userGroupsService } from '@/api/community-members/user-groups.service';
import { ApiIdentity } from '@/api/generated/models/ApiIdentity';
import { ApiProfileClassification } from '@/api/generated/models/ApiProfileClassification';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { AuthenticationContext } from '@/auth-context';
import { IdentityEntity } from '@/entities/IIdentity';
import { ProfileClassification } from '@/entities/IProfile';
import { identitiesDb } from '@/identities/identities.db';
import { identityChainIds } from '@/identities/identity-chain-ids';
import { profileWavesDb } from '@/profiles/profile-waves.db';
import { RequestContext } from '@/request.context';
import { validatorBadges } from '@/validators/validator-badges';
import { identitiesService } from './identities.service';

const WALLET = `0x${'a'.repeat(40)}`;

const noFilters = {
  groupSql: null,
  classification: null,
  subclassification: null
};

function entity(
  profileId: string | null,
  other: Partial<IdentityEntity & { ens: string | null }> = {}
): IdentityEntity & { ens?: string | null } {
  const key = profileId ?? 'no-profile';
  return {
    consolidation_key: `consolidation-${key}`,
    profile_id: profileId,
    primary_address: `wallet-${key}`,
    handle: profileId,
    normalised_handle: profileId,
    tdh: 1,
    rep: 2,
    cic: 3,
    level_raw: 0,
    pfp: null,
    banner1: null,
    banner2: null,
    classification: ProfileClassification.PSEUDONYM,
    sub_classification: null,
    xtdh: 0,
    produced_xtdh: 0,
    granted_xtdh: 0,
    xtdh_rate: 0,
    basetdh_rate: 0,
    ...other
  } as IdentityEntity & { ens?: string | null };
}

function apiIdentity(id: string | null): ApiIdentity {
  return {
    id,
    chain_id: null,
    handle: id,
    normalised_handle: id,
    pfp: null,
    cic: 0,
    rep: 0,
    level: 0,
    tdh: 0,
    tdh_rate: 0,
    xtdh: 0,
    xtdh_rate: 0,
    consolidation_key: WALLET,
    display: WALLET,
    primary_wallet: WALLET,
    banner1: null,
    banner2: null,
    classification: ApiProfileClassification.Pseudonym,
    sub_classification: null,
    active_main_stage_submission_ids: [],
    winner_main_stage_drop_ids: [],
    artist_of_prevote_cards: [],
    profile_wave_id: null,
    is_wave_creator: false,
    query: WALLET
  };
}

function searchParam(
  other: Partial<Parameters<typeof identitiesService.searchIdentities>[0]>
) {
  return {
    limit: 10,
    handle: null,
    search: null,
    only_profile_owners: false,
    wave_id: null,
    group_id: null,
    classification: null,
    subclassification: null,
    ...other
  };
}

describe('IdentitiesService.searchIdentities with search', () => {
  const ctx: RequestContext = { timer: undefined };
  let findMatches: jest.SpyInstance;
  let findDisplays: jest.SpyInstance;
  let findByKey: jest.SpyInstance;
  let passingFilters: jest.SpyInstance;
  let groupSql: jest.SpyInstance;
  let listIdentities: jest.SpyInstance;

  beforeEach(() => {
    jest.spyOn(identitiesDb, 'getActiveMainStageDropIds').mockResolvedValue({});
    jest.spyOn(identitiesDb, 'getMainStageWinnerDropIds').mockResolvedValue({});
    jest.spyOn(identitiesDb, 'getArtistOfPrevoteCards').mockResolvedValue({});
    jest
      .spyOn(identitiesDb, 'getWaveCreatorProfileIds')
      .mockResolvedValue(new Set());
    jest
      .spyOn(profileWavesDb, 'findProfileWaveIdsByProfileIds')
      .mockResolvedValue({});
    jest
      .spyOn(identityChainIds, 'findByProfileIds')
      .mockResolvedValue(new Map());
    jest
      .spyOn(validatorBadges, 'getValidatorSinceByProfileIds')
      .mockResolvedValue({});
    findMatches = jest
      .spyOn(identityFetcher, 'findClosestIdentityMatches')
      .mockResolvedValue([]);
    findDisplays = jest
      .spyOn(identitiesDb, 'findConsolidationDisplays')
      .mockResolvedValue({});
    findByKey = jest
      .spyOn(identityFetcher, 'getIdentityAndConsolidationsByIdentityKey')
      .mockResolvedValue(null);
    passingFilters = jest
      .spyOn(identitiesDb, 'findConsolidationKeysPassingTextSearchFilters')
      .mockResolvedValue(new Set());
    groupSql = jest
      .spyOn(userGroupsService, 'getSqlAndParamsByGroupId')
      .mockResolvedValue({ sql: 'with user_groups_view as (x)', params: {} });
    listIdentities = jest
      .spyOn(identitiesDb, 'searchIdentitiesWithDisplays')
      .mockResolvedValue([]);
  });
  afterEach(() => jest.restoreAllMocks());

  it('ranks text matches by level and reads no group when none is asked for', async () => {
    findMatches.mockResolvedValue([entity('gel')]);

    const result = await identitiesService.searchIdentities(
      searchParam({ search: 'GEL', only_profile_owners: true }),
      ctx
    );

    expect(findMatches).toHaveBeenCalledWith({
      param: 'gel',
      onlyProfileOwners: true,
      limit: 10,
      sort: 'level',
      filters: noFilters
    });
    expect(result.map((it) => it.id)).toEqual(['gel']);
    expect(groupSql).not.toHaveBeenCalled();
    expect(listIdentities).not.toHaveBeenCalled();
    expect(findByKey).not.toHaveBeenCalled();
  });

  it('shows the consolidation name, else the matched ENS name, else the wallet', async () => {
    const named = entity('named', { ens: 'named.eth' });
    const byEns = entity(null, { ens: 'match.eth' });
    const bare = entity('bare');
    findMatches.mockResolvedValue([named, byEns, bare]);
    findDisplays.mockResolvedValue({
      [named.consolidation_key]: 'named.eth - other.eth'
    });

    const result = await identitiesService.searchIdentities(
      searchParam({ search: 'name' }),
      ctx
    );

    expect(findDisplays).toHaveBeenCalledWith(
      [named, byEns, bare].map((it) => it.consolidation_key),
      ctx
    );
    expect(result.map((it) => it.display)).toEqual([
      'named.eth - other.eth',
      'match.eth',
      bare.primary_address
    ]);
    expect(result[1]).toMatchObject({
      id: null,
      handle: null,
      primary_wallet: byEns.primary_address,
      is_wave_creator: false
    });
  });

  it('passes the classification filters to the text search', async () => {
    await identitiesService.searchIdentities(
      searchParam({
        search: 'gel',
        classification: ProfileClassification.ORGANIZATION,
        subclassification: 'Museum'
      }),
      ctx
    );

    expect(findMatches.mock.calls[0][0].filters).toEqual({
      groupSql: null,
      classification: ProfileClassification.ORGANIZATION,
      subclassification: 'Museum'
    });
  });

  describe('with a group', () => {
    const member: RequestContext = {
      timer: undefined,
      authenticationContext: AuthenticationContext.fromProfileId('member')
    };
    beforeEach(() => {
      jest
        .spyOn(userGroupsService, 'getGroupsUserIsEligibleFor')
        .mockResolvedValue(['group-1']);
    });

    it('narrows the text search to the group', async () => {
      await identitiesService.searchIdentities(
        searchParam({ search: 'gel', group_id: 'group-1' }),
        member
      );

      expect(groupSql).toHaveBeenCalledWith('group-1', member);
      expect(findMatches.mock.calls[0][0].filters.groupSql).toEqual({
        sql: 'with user_groups_view as (x)',
        params: {}
      });
    });

    it('finds nobody when the group has no membership SQL', async () => {
      groupSql.mockResolvedValue(null);

      const result = await identitiesService.searchIdentities(
        searchParam({ search: WALLET, group_id: 'group-1' }),
        member
      );

      expect(result).toEqual([]);
      expect(findMatches).not.toHaveBeenCalled();
      expect(findByKey).not.toHaveBeenCalled();
    });

    it('refuses a group the caller does not belong to', async () => {
      await expect(
        identitiesService.searchIdentities(
          searchParam({ search: 'gel', group_id: 'group-2' }),
          member
        )
      ).rejects.toThrow('You are not eligible to access this group');
      expect(findMatches).not.toHaveBeenCalled();
    });
  });

  describe('by wallet address', () => {
    it('returns the identity that owns the wallet, looked up in lower case', async () => {
      const owner = apiIdentity('owner');
      findByKey.mockResolvedValue(owner);

      const result = await identitiesService.searchIdentities(
        searchParam({ search: WALLET.toUpperCase().replace('0X', '0x') }),
        ctx
      );

      expect(findByKey).toHaveBeenCalledWith({ identityKey: WALLET }, ctx);
      expect(result).toEqual([owner]);
      expect(findMatches).not.toHaveBeenCalled();
      expect(passingFilters).not.toHaveBeenCalled();
    });

    it('keeps a wallet without a profile unless only profile owners are asked for', async () => {
      const noProfile = apiIdentity(null);
      findByKey.mockResolvedValue(noProfile);

      expect(
        await identitiesService.searchIdentities(
          searchParam({ search: WALLET }),
          ctx
        )
      ).toEqual([noProfile]);
      expect(
        await identitiesService.searchIdentities(
          searchParam({ search: WALLET, only_profile_owners: true }),
          ctx
        )
      ).toEqual([]);
    });

    it('checks the owner against the filters', async () => {
      const owner = apiIdentity('owner');
      findByKey.mockResolvedValue(owner);
      const param = searchParam({
        search: WALLET,
        classification: ProfileClassification.ORGANIZATION
      });

      expect(await identitiesService.searchIdentities(param, ctx)).toEqual([]);
      expect(passingFilters).toHaveBeenCalledWith(
        [owner.consolidation_key],
        { ...noFilters, classification: ProfileClassification.ORGANIZATION },
        ctx
      );

      passingFilters.mockResolvedValue(new Set([owner.consolidation_key]));
      expect(await identitiesService.searchIdentities(param, ctx)).toEqual([
        owner
      ]);
    });
  });

  it('lists identities as before without search', async () => {
    listIdentities.mockResolvedValue([{ ...entity('gel'), display: null }]);
    const param = searchParam({ handle: 'gel' });

    const result = await identitiesService.searchIdentities(param, ctx);

    expect(groupSql).toHaveBeenCalledWith(null, ctx);
    expect(listIdentities).toHaveBeenCalledWith(
      param,
      { sql: 'with user_groups_view as (x)', params: {} },
      ctx
    );
    expect(result.map((it) => it.id)).toEqual(['gel']);
    expect(findMatches).not.toHaveBeenCalled();
  });
});
