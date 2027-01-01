import { AuthenticationContext } from '@/auth-context';
import { ProfileActivityLogType } from '@/entities/IProfileActivityLog';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { identitiesDb } from '@/identities/identities.db';
import {
  identityChainMirrorDb,
  MirrorState
} from '@/identity-chain-mirror/identity-chain-mirror.db';
import { ProfileActivityLogsApiService } from './profile-activity-logs-api.service';

const mockNetworkRatings = jest.fn();
jest.mock('@/identity-chain-mirror/completed-ratings', () => ({
  completedRatings: jest.fn(),
  completedNetworkRatings: () => mockNetworkRatings()
}));

function createService(
  load?: ConstructorParameters<typeof ProfileActivityLogsApiService>[3]
) {
  const profileActivityLogsDb = {
    searchLogs: jest.fn().mockResolvedValue([])
  };
  const userGroupsService = {
    getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue(['viewer-group'])
  };
  const service = new ProfileActivityLogsApiService(
    profileActivityLogsDb as any,
    {} as any,
    userGroupsService as any,
    load
  );
  return { service, profileActivityLogsDb, userGroupsService };
}

function proxyContext(
  actions: ProfileProxyActionType[]
): AuthenticationContext {
  return new AuthenticationContext({
    authenticatedWallet: '0xproxy',
    authenticatedProfileId: 'proxy-profile',
    roleProfileId: 'granting-profile',
    activeProxyActions: actions.map((type) => ({
      id: `${type}-id`,
      type,
      credit_amount: null,
      credit_spent: null
    }))
  });
}

describe('ProfileActivityLogsApiService wave read context', () => {
  beforeEach(() => {
    jest.spyOn(identitiesDb, 'getProfileHandlesByIds').mockResolvedValue({});
  });

  afterEach(() => jest.restoreAllMocks());

  it('includes signed-out mixed and unfiltered global reads, without expanding viewer access', async () => {
    jest.spyOn(identityChainMirrorDb, 'getState').mockResolvedValue({
      chain_id: 'network',
      events_next_height: 3,
      events_rebuild_height: null
    } as MirrorState);
    const window = {
      status: 'completed',
      network: 'network',
      from: 3,
      events: []
    };
    mockNetworkRatings.mockReset().mockResolvedValue(window);
    const profile = jest.fn();
    const { service, profileActivityLogsDb, userGroupsService } =
      createService(profile);
    const display = jest.fn();
    for (const logType of [
      undefined,
      [ProfileActivityLogType.HANDLE_EDIT, ProfileActivityLogType.RATING_EDIT],
      [ProfileActivityLogType.RATING_EDIT]
    ]) {
      const result = await service.getProfileActivityLogsFiltered(
        {
          logType,
          group_id: null,
          order: 'desc',
          includeProfileIdToIncoming: false,
          pageRequest: { page: 1, page_size: 50 }
        },
        { authenticationContext: AuthenticationContext.notAuthenticated() },
        display
      );
      expect(result).toMatchObject({ data: [], next: false });
      expect(profileActivityLogsDb.searchLogs).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ratingActivity: expect.objectContaining({
            window,
            direction: 'network'
          }),
          viewer_eligible_group_ids: []
        }),
        expect.anything()
      );
      expect(display).toHaveBeenLastCalledWith('completed');
    }
    expect(mockNetworkRatings).toHaveBeenCalledTimes(3);
    expect(userGroupsService.getGroupsUserIsEligibleFor).not.toHaveBeenCalled();
    expect(profile).not.toHaveBeenCalled();
  });

  it('does not widen grouped or malformed filters to public chain history', async () => {
    mockNetworkRatings.mockReset();
    const { service } = createService(jest.fn());
    for (const filter of [
      { profileId: '-' },
      { profileId: '' },
      { targetId: '' },
      { group_id: 'group' },
      { activityScope: 'unknown' },
      { ratingMatter: 'other' },
      { logType: [] },
      { logType: [ProfileActivityLogType.HANDLE_EDIT] }
    ]) {
      const display = jest.fn();
      await service.getProfileActivityLogsFiltered(
        {
          group_id: null,
          order: 'desc',
          includeProfileIdToIncoming: false,
          pageRequest: { page: 1, page_size: 50 },
          ...filter
        },
        { authenticationContext: AuthenticationContext.notAuthenticated() },
        display
      );
      expect(display).toHaveBeenCalledWith('finalized');
    }
    expect(mockNetworkRatings).not.toHaveBeenCalled();
  });

  it('distinguishes a completed empty branch from finalized fallback on the next visitor request', async () => {
    const state = jest
      .spyOn(identityChainMirrorDb, 'getState')
      .mockResolvedValue({
        chain_id: 'network',
        events_next_height: 3,
        events_rebuild_height: null
      } as MirrorState);
    const load = jest
      .fn()
      .mockResolvedValueOnce({
        status: 'completed',
        network: 'network',
        from: 3,
        events: []
      })
      .mockResolvedValueOnce({
        status: 'finalized',
        network: 'network',
        from: 3,
        events: []
      });
    const { service, profileActivityLogsDb } = createService(load);
    const display = jest.fn();
    for (let i = 0; i < 2; i++) {
      await service.getProfileActivityLogsFiltered(
        {
          targetId: 'recipient',
          logType: [ProfileActivityLogType.RATING_EDIT],
          includeProfileIdToIncoming: false,
          pageRequest: { page: 1, page_size: 10 },
          order: 'desc',
          group_id: null
        },
        { authenticationContext: AuthenticationContext.notAuthenticated() },
        display
      );
    }
    expect(load.mock.calls).toEqual([['recipient'], ['recipient']]);
    expect(display.mock.calls).toEqual([['completed'], ['finalized']]);
    expect(state).toHaveBeenCalledTimes(1);
    expect(profileActivityLogsDb.searchLogs.mock.calls[0][0]).toMatchObject({
      viewer_eligible_group_ids: [],
      ratingActivity: { direction: 'incoming', profile: 'recipient' }
    });
  });

  it.each([
    { chain_id: 'network', events_next_height: 4, events_rebuild_height: null },
    {
      chain_id: 'relaunch',
      events_next_height: 3,
      events_rebuild_height: null
    },
    { chain_id: 'network', events_next_height: 3, events_rebuild_height: 2 },
    null
  ])(
    'downgrades the header when the mirror moves during the SQL read (%j)',
    async (state) => {
      jest
        .spyOn(identityChainMirrorDb, 'getState')
        .mockResolvedValue(state as MirrorState | null);
      const { service } = createService(async () => ({
        status: 'completed' as const,
        network: 'network',
        from: 3,
        events: []
      }));
      const display = jest.fn();
      await service.getProfileActivityLogsFiltered(
        {
          profileId: 'recipient',
          includeProfileIdToIncoming: true,
          pageRequest: { page: 1, page_size: 10 },
          order: 'desc',
          group_id: null
        },
        { authenticationContext: AuthenticationContext.notAuthenticated() },
        display
      );
      expect(display).toHaveBeenCalledWith('finalized');
    }
  );

  it('omits the internal competition scope without changing retained public activity fields', async () => {
    const { service, profileActivityLogsDb } = createService();
    const createdAt = new Date(1000);
    profileActivityLogsDb.searchLogs.mockResolvedValue([
      {
        id: 'retained-activity',
        profile_id: 'voter',
        target_id: 'drop',
        proxy_id: 'proxy',
        competition_id: 'internal-native-owner',
        type: ProfileActivityLogType.DROP_VOTE_EDIT,
        contents: JSON.stringify({ oldVote: -7, newVote: 13, retained: true }),
        additional_data_1: 'author',
        additional_data_2: 'wave',
        created_at: createdAt
      }
    ] as never);
    const result = await service.getProfileActivityLogsFiltered(
      {
        profileId: 'voter',
        logType: [ProfileActivityLogType.DROP_VOTE_EDIT],
        includeProfileIdToIncoming: false,
        pageRequest: { page: 1, page_size: 10 },
        order: 'desc',
        group_id: null
      },
      { authenticationContext: AuthenticationContext.notAuthenticated() }
    );
    expect(result.data[0]).toMatchObject({
      id: 'retained-activity',
      profile_id: 'voter',
      target_id: 'drop',
      proxy_id: 'proxy',
      created_at: createdAt,
      contents: { oldVote: -7, newVote: 13, retained: true }
    });
    expect(result.data[0]).not.toHaveProperty('competition_id');
  });

  async function searchWith(authenticationContext: AuthenticationContext) {
    const { service, profileActivityLogsDb, userGroupsService } =
      createService();
    await service.getProfileActivityLogsFiltered(
      {
        profileId: 'profile-1',
        logType: [ProfileActivityLogType.DROP_CREATED],
        includeProfileIdToIncoming: false,
        pageRequest: { page: 1, page_size: 10 },
        order: 'desc',
        group_id: null
      },
      { authenticationContext }
    );
    return {
      viewerGroups:
        profileActivityLogsDb.searchLogs.mock.calls[0][0]
          .viewer_eligible_group_ids,
      userGroupsService
    };
  }

  it('searches anonymous requests with no viewer groups', async () => {
    const { viewerGroups, userGroupsService } = await searchWith(
      AuthenticationContext.notAuthenticated()
    );

    expect(viewerGroups).toEqual([]);
    expect(userGroupsService.getGroupsUserIsEligibleFor).not.toHaveBeenCalled();
  });

  it("searches authenticated requests with the viewer's groups", async () => {
    const { viewerGroups, userGroupsService } = await searchWith(
      AuthenticationContext.fromProfileId('viewer-profile')
    );

    expect(viewerGroups).toEqual(['viewer-group']);
    expect(userGroupsService.getGroupsUserIsEligibleFor).toHaveBeenCalledWith(
      'viewer-profile',
      undefined
    );
  });

  it('searches proxy requests without the read waves action as anonymous', async () => {
    const { viewerGroups } = await searchWith(
      proxyContext([ProfileProxyActionType.CREATE_DROP_TO_WAVE])
    );

    expect(viewerGroups).toEqual([]);
  });

  it('searches proxy requests with the read waves action as the granting profile', async () => {
    const { viewerGroups, userGroupsService } = await searchWith(
      proxyContext([ProfileProxyActionType.READ_WAVE])
    );

    expect(viewerGroups).toEqual(['viewer-group']);
    expect(userGroupsService.getGroupsUserIsEligibleFor).toHaveBeenCalledWith(
      'granting-profile',
      undefined
    );
  });
});

describe('ProfileActivityLogsApiService paging', () => {
  beforeEach(() => {
    jest.spyOn(identitiesDb, 'getProfileHandlesByIds').mockResolvedValue({});
  });

  afterEach(() => jest.restoreAllMocks());

  function logs(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      id: `log-${index}`,
      profile_id: 'profile-1',
      target_id: null,
      proxy_id: null,
      type: ProfileActivityLogType.DROP_CREATED,
      contents: JSON.stringify({}),
      additional_data_1: null,
      additional_data_2: null,
      created_at: new Date(1000 - index)
    }));
  }

  it.each([
    // The search finds one entry past the page when another page exists.
    { requested: 2000, found: 501, expectedSize: 500, expectedNext: true },
    { requested: 600, found: 300, expectedSize: 300, expectedNext: false },
    { requested: 300, found: 301, expectedSize: 300, expectedNext: true },
    { requested: 300, found: 120, expectedSize: 120, expectedNext: false }
  ])(
    'returns $expectedSize entries and next $expectedNext for page_size $requested',
    async ({ requested, found, expectedSize, expectedNext }) => {
      const { service, profileActivityLogsDb } = createService();
      profileActivityLogsDb.searchLogs.mockResolvedValue(logs(found) as never);

      const result = await service.getProfileActivityLogsFiltered(
        {
          profileId: 'profile-1',
          includeProfileIdToIncoming: false,
          pageRequest: { page: 1, page_size: requested },
          order: 'desc',
          group_id: null
        },
        { authenticationContext: AuthenticationContext.notAuthenticated() }
      );

      expect(result.data).toHaveLength(expectedSize);
      expect(result.next).toBe(expectedNext);
      expect(
        profileActivityLogsDb.searchLogs.mock.calls[0][0].pageRequest
      ).toEqual({ page: 1, page_size: Math.min(requested, 500) });
    }
  );
});
