import {
  MEMES_CONTRACT,
  CHAIN_TDH_CARD,
  CHAIN_TDH_DAY,
  IDENTITY_CHAIN_PRINCIPALS_TABLE
} from '@/constants';
import { ProfileClassification } from '@/entities/IProfile';
import { IdentitiesDb } from './identities.db';

describe('IdentitiesDb', () => {
  it('lists identities by raw level without a handle predicate', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new IdentitiesDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.searchIdentitiesWithDisplays(
      {
        handle: null,
        limit: 20,
        classification: null,
        subclassification: null
      },
      null,
      { timer: undefined }
    );

    const [sql, params] = execute.mock.calls[0];
    expect(sql).not.toContain('where');
    expect(sql).not.toContain('i.normalised_handle like :likeHandle');
    expect(sql).toContain('i.level_raw desc');
    expect(params).toEqual({ limit: 20 });
  });

  it('applies classification filters without requiring a handle', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new IdentitiesDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.searchIdentitiesWithDisplays(
      {
        handle: null,
        limit: 20,
        classification: ProfileClassification.COLLECTION,
        subclassification: 'Generative Art'
      },
      null,
      { timer: undefined }
    );

    const [sql, params] = execute.mock.calls[0];
    expect(sql).not.toContain('i.normalised_handle like :likeHandle');
    expect(sql).toContain('where i.classification = :classification');
    expect(sql).toContain('i.sub_classification = :subclassification');
    expect(sql).toContain('i.level_raw desc');
    expect(params).toEqual({
      limit: 20,
      classification: ProfileClassification.COLLECTION,
      subclassification: 'Generative Art'
    });
  });

  it('filters handle matches and ranks level within relevance buckets', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new IdentitiesDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.searchIdentitiesWithDisplays(
      {
        handle: 'Gel',
        limit: 10,
        classification: ProfileClassification.ORGANIZATION,
        subclassification: 'Arts & Culture: Museum'
      },
      {
        sql: 'with user_groups_view as (select * from eligible_profiles)',
        params: { eligibilityGroupId: 'group-1' }
      },
      { timer: undefined }
    );

    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain(
      'join user_groups_view ug on i.profile_id = ug.profile_id'
    );
    expect(sql).toContain('i.normalised_handle like :likeHandle');
    expect(sql).toContain('i.classification = :classification');
    expect(sql).toContain('i.sub_classification = :subclassification');
    expect(sql).toContain('(i.normalised_handle = :handle) desc');
    expect(sql).toContain('(i.normalised_handle like :prefixHandle) desc');
    expect(sql).toContain('i.level_raw desc');
    expect(sql).toContain('i.normalised_handle asc');
    expect(sql).toContain('i.profile_id asc');
    expect(params).toEqual({
      eligibilityGroupId: 'group-1',
      limit: 10,
      likeHandle: '%gel%',
      prefixHandle: 'gel%',
      handle: 'gel',
      classification: ProfileClassification.ORGANIZATION,
      subclassification: 'Arts & Culture: Museum'
    });
  });

  it('orders handle candidates by relevance bucket and raw level when requested', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new IdentitiesDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.searchCommunityMembersWhereHandleLike({
      handle: 'gel',
      limit: 30,
      sortByLevel: true
    });

    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain("i.normalised_handle not like 'id-0x%'");
    expect(sql).toContain('i.normalised_handle = lower(:handle) then 300');
    expect(sql).toContain(
      "i.normalised_handle like concat(lower(:handleLike), '%') then 200"
    );
    expect(sql).toContain(
      "when i.normalised_handle not like 'id-0x%' then 100"
    );
    expect(sql).toContain(
      "when lower(e.display) like concat('%', lower(:handleLike), '%') then 50"
    );
    expect(sql).toContain('i.level_raw desc');
    expect(sql).toContain('i.normalised_handle asc');
    expect(sql).toContain('i.profile_id asc');
    expect(params).toEqual({ handle: 'gel', handleLike: 'gel', limit: 30 });
  });

  it('orders profile-owner ENS candidates by raw level when requested', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new IdentitiesDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.searchCommunityMembersWhereEnsLike({
      ensCandidate: 'gel.eth',
      limit: 30,
      onlyProfileOwners: true,
      sortByLevel: true
    });

    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain('i.level_raw desc');
    expect(sql).toContain('lower(e.display) asc');
    expect(sql).toContain('i.profile_id asc');
    expect(sql).toContain('and i.profile_id is not null');
    expect(params).toEqual({ ensLike: 'gel.eth', limit: 30 });
  });

  it('adds the group view and the classification filters to both text scans', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new IdentitiesDb(
      () =>
        ({
          execute
        }) as any
    );
    const filters = {
      groupSql: {
        sql: 'with user_groups_view as (select 1)',
        params: { groupParam: 'g' }
      },
      classification: ProfileClassification.ORGANIZATION,
      subclassification: 'Museum'
    };

    await repo.searchCommunityMembersWhereHandleLike({
      handle: 'gel',
      limit: 30,
      sortByLevel: true,
      onlyProfileOwners: true,
      filters
    });
    await repo.searchCommunityMembersWhereEnsLike({
      ensCandidate: 'gel',
      limit: 30,
      onlyProfileOwners: false,
      sortByLevel: true,
      filters
    });

    const [[handleSql, handleParams], [ensSql, ensParams]] = execute.mock.calls;
    for (const sql of [handleSql, ensSql]) {
      expect(sql.trim().startsWith('with user_groups_view as (select 1)')).toBe(
        true
      );
      expect(sql).toContain(
        'join user_groups_view ug on i.profile_id = ug.profile_id'
      );
      expect(sql).toContain('and i.classification = :classification');
      expect(sql).toContain('and i.sub_classification = :subclassification');
    }
    expect(handleSql).toContain('and i.profile_id is not null');
    expect(ensSql).not.toContain('and i.profile_id is not null');
    const filterParams = {
      groupParam: 'g',
      classification: ProfileClassification.ORGANIZATION,
      subclassification: 'Museum'
    };
    expect(handleParams).toEqual({
      ...filterParams,
      handle: 'gel',
      handleLike: 'gel',
      limit: 30
    });
    expect(ensParams).toEqual({
      ...filterParams,
      ensLike: 'gel',
      limit: 30
    });
  });

  it('leaves the text scans unfiltered without filters', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new IdentitiesDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.searchCommunityMembersWhereHandleLike({
      handle: 'gel',
      limit: 30
    });
    await repo.searchCommunityMembersWhereEnsLike({
      ensCandidate: 'gel',
      limit: 30,
      onlyProfileOwners: false
    });

    for (const [sql] of execute.mock.calls) {
      expect(sql).not.toContain('user_groups_view');
      expect(sql).not.toContain(':classification');
      expect(sql).not.toContain(':subclassification');
      expect(sql).not.toContain('i.profile_id is not null');
    }
  });

  it('loads card-set voting credits through the published daily principal', async () => {
    const execute = jest.fn().mockResolvedValue([
      {
        contract: MEMES_CONTRACT.toLowerCase(),
        token_id: 1,
        boosted_tdh: 7
      }
    ]);
    const repo = new IdentitiesDb(
      () =>
        ({
          execute
        }) as any
    );

    const result = await repo.getSingleNftVotingCreditsByProfileId(
      'profile-1',
      [{ contract: MEMES_CONTRACT.toLowerCase(), tokenId: 1 }],
      { timer: undefined }
    );

    expect(result).toEqual({
      [`${MEMES_CONTRACT.toLowerCase()}:1`]: 7
    });
    expect(execute).toHaveBeenCalledTimes(1);
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain(CHAIN_TDH_DAY);
    expect(sql).toContain(IDENTITY_CHAIN_PRINCIPALS_TABLE);
    expect(sql).toContain(CHAIN_TDH_CARD);
    expect(sql).not.toContain('consolidation_key');
    expect(params.profileId).toBe('profile-1');
    expect(JSON.parse(params.cards)).toEqual([
      { contract: MEMES_CONTRACT.toLowerCase(), tokenId: 1 }
    ]);
    execute.mockResolvedValueOnce([]);
    await expect(
      repo.getSingleNftVotingCreditsByProfileId(
        'profile-1',
        [{ contract: MEMES_CONTRACT, tokenId: 1 }],
        {}
      )
    ).rejects.toThrow('Daily TDH is unavailable');
  });

  it('searches wave mentions by indexed handle prefix and level', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new IdentitiesDb(
      () =>
        ({
          execute
        }) as any
    );

    await repo.searchWaveMentionCandidates(
      {
        handle: 'Ali',
        limit: 5,
        excludedProfileId: 'profile-me'
      },
      null,
      { timer: undefined }
    );

    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain('force index (identity_normalised_handle_idx)');
    expect(sql).toMatch(/i\.pfp,\s+i\.level_raw\s+from/);
    expect(sql).toContain('i.normalised_handle like :mentionHandlePrefix');
    expect(sql).toContain('i.level_raw desc');
    expect(sql).toContain('i.profile_id <> :mentionExcludedProfileId');
    expect(sql).not.toContain('join user_groups_view');
    expect(params).toMatchObject({
      mentionHandlePrefix: 'ali%',
      mentionExcludedProfileId: 'profile-me',
      mentionLimit: 5
    });
  });

  it('restricts wave mention candidates to the supplied eligibility view', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new IdentitiesDb(
      () =>
        ({
          execute
        }) as any
    );
    const eligibility = {
      sql: 'with user_groups_view as (select * from eligible_profiles)',
      params: { eligibilityGroupId: 'group-1' }
    };

    await repo.searchWaveMentionCandidates(
      { handle: 'ali', limit: 5, excludedProfileId: null },
      eligibility,
      { timer: undefined }
    );

    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain(eligibility.sql);
    expect(sql).toContain(
      'join user_groups_view ug on ug.profile_id = i.profile_id'
    );
    expect(sql).not.toContain('i.profile_id <> :mentionExcludedProfileId');
    expect(params).toMatchObject({
      eligibilityGroupId: 'group-1',
      mentionHandlePrefix: 'ali%',
      mentionLimit: 5
    });
  });

  it('excludes the acting profile when an eligibility view is supplied', async () => {
    const execute = jest.fn().mockResolvedValue([]);
    const repo = new IdentitiesDb(
      () =>
        ({
          execute
        }) as any
    );
    const eligibility = {
      sql: 'with user_groups_view as (select * from eligible_profiles)',
      params: { eligibilityGroupId: 'group-1' }
    };

    await repo.searchWaveMentionCandidates(
      { handle: 'ali', limit: 5, excludedProfileId: 'profile-me' },
      eligibility,
      { timer: undefined }
    );

    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain(
      'join user_groups_view ug on ug.profile_id = i.profile_id'
    );
    expect(sql).toContain('i.profile_id <> :mentionExcludedProfileId');
    expect(params).toMatchObject({
      eligibilityGroupId: 'group-1',
      mentionHandlePrefix: 'ali%',
      mentionExcludedProfileId: 'profile-me',
      mentionLimit: 5
    });
  });
});
