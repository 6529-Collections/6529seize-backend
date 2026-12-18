import { UserGroupsService } from './user-groups.service';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { xTdhGrantApiConverter } from '@/api/xtdh/grants/xtdh-grant.api-converter';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { moderationPresentationService } from '@/content-moderation/moderation-presentation.service';
import {
  GroupBeneficiaryGrantMatchMode,
  GroupTdhInclusionStrategy,
  UserGroupEntity
} from '@/entities/IUserGroup';
import { MetricsRecorder } from '@/metrics/MetricsRecorder';
import { RequestContext } from '@/request.context';
import { UserGroupsDb } from '@/user-groups/user-groups.db';
import { xTdhGrantsFinder } from '@/xtdh/xtdh-grants.finder';

jest.mock('@/redis', () => ({
  ...jest.requireActual('@/redis'),
  getRedisClient: jest.fn(),
  waitForRedisReady: jest.fn().mockResolvedValue(true)
}));

const IMPORTED_GROUP_ID = 'bd2e87b2-91c6-4f55-8437-712df53e4194';
const IMPORTED_GROUP_CHAIN_ID = `0x0012a774750ebaf854daf7ca8aba6758929efaf69fe9e2b6a7d6dc839d9b26df`;
const SITE_ONLY_GROUP_ID = 'site-only-group';

function group(id: string): UserGroupEntity {
  return {
    id,
    name: id,
    cic_min: null,
    cic_max: null,
    cic_user: null,
    cic_direction: null,
    rep_min: null,
    rep_max: null,
    rep_user: null,
    rep_direction: null,
    rep_category: null,
    tdh_min: null,
    tdh_max: null,
    tdh_inclusion_strategy: GroupTdhInclusionStrategy.TDH,
    level_min: null,
    level_max: null,
    created_at: new Date(1_000),
    created_by: 'creator',
    visible: true,
    owns_meme: false,
    owns_meme_tokens: null,
    owns_gradient: false,
    owns_gradient_tokens: null,
    owns_nextgen: false,
    owns_nextgen_tokens: null,
    owns_lab: false,
    owns_lab_tokens: null,
    profile_group_id: null,
    excluded_profile_group_id: null,
    is_private: false,
    is_direct_message: false,
    is_beneficiary_of_grant_id: null
  } as unknown as UserGroupEntity;
}

describe('UserGroupsService group chain ids', () => {
  const ctx: RequestContext = {};
  let toChainIds: jest.SpyInstance;
  let service: UserGroupsService;
  let getByIds: jest.Mock;
  let getForExport: jest.Mock;

  beforeEach(() => {
    jest
      .spyOn(identityFetcher, 'getOverviewsByIds')
      .mockResolvedValue({} as never);
    jest
      .spyOn(moderationPresentationService, 'groupNames')
      .mockImplementation(async (groups) =>
        Object.fromEntries(groups.map((it) => [it.id, `name of ${it.id}`]))
      );
    jest.spyOn(xTdhGrantsFinder, 'getGrantsByIds').mockResolvedValue([]);
    jest
      .spyOn(xTdhGrantApiConverter, 'fromXTdhGrantModelsToApiXTdhGrants')
      .mockResolvedValue([]);
    toChainIds = jest
      .spyOn(chainIdResolver, 'toChainIds')
      .mockResolvedValue(
        new Map([[IMPORTED_GROUP_ID, IMPORTED_GROUP_CHAIN_ID]])
      );
    getByIds = jest
      .fn()
      .mockResolvedValue([group(IMPORTED_GROUP_ID), group(SITE_ONLY_GROUP_ID)]);
    getForExport = jest.fn();
    const userGroupsDb = {
      getByIds,
      getByIdWithoutVisibilityCheck: getForExport,
      findIdentityGroupsIdsAndIdentityCountsByGroupIds: jest
        .fn()
        .mockResolvedValue({})
    };
    service = new UserGroupsService(
      userGroupsDb as unknown as UserGroupsDb,
      {} as MetricsRecorder
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([GroupTdhInclusionStrategy.XTDH, GroupTdhInclusionStrategy.BOTH])(
    'normalizes only unused %s selectors and preserves export definitions',
    async (strategy) => {
      const original = Object.freeze({
        ...group(IMPORTED_GROUP_ID),
        tdh_inclusion_strategy: strategy,
        is_private: true,
        rep_min: 25,
        owns_meme: true,
        owns_meme_tokens: '["42"]'
      });
      getByIds.mockResolvedValue([
        original,
        { ...original, id: 'floor', tdh_min: 0 },
        { ...original, id: 'ceiling', tdh_max: 0 },
        { ...original, id: 'range', tdh_min: 10, tdh_max: 20 },
        { ...original, id: 'grant', is_beneficiary_of_grant_id: 'legacy' },
        {
          ...original,
          id: 'mode',
          is_beneficiary_of_grant_match_mode:
            GroupBeneficiaryGrantMatchMode.ALL_TOKENS
        }
      ]);
      getForExport.mockResolvedValue(original);
      const response = await service.getApiGroupsByIds(
        [IMPORTED_GROUP_ID, 'floor', 'ceiling', 'range', 'grant', 'mode'],
        ctx
      );
      const [saved] = await service.findByIdsForExport(
        [IMPORTED_GROUP_ID],
        ctx
      );
      expect(saved.group.tdh.inclusion_strategy).toBe(strategy);
      expect(response[0]).toEqual({
        ...saved,
        group: {
          ...saved.group,
          tdh: { min: null, max: null, inclusion_strategy: 'TDH' }
        }
      });
      expect(
        response.slice(1).map((row) => row.group.tdh.inclusion_strategy)
      ).toEqual(Array(5).fill(strategy));
      expect(response[4].group.is_beneficiary_of_grant_id).toBe('legacy');
      expect(original.tdh_inclusion_strategy).toBe(strategy);
    }
  );

  it('gives each group its chain id, or null while it is not on the chain', async () => {
    const result = await service.getApiGroupsByIds(
      [IMPORTED_GROUP_ID, SITE_ONLY_GROUP_ID],
      ctx
    );

    expect(result.map(({ id, chain_id }) => ({ id, chain_id }))).toEqual([
      { id: IMPORTED_GROUP_ID, chain_id: IMPORTED_GROUP_CHAIN_ID },
      { id: SITE_ONLY_GROUP_ID, chain_id: null }
    ]);
  });

  it('looks the chain ids up once for the whole response', async () => {
    await service.getApiGroupsByIds(
      [IMPORTED_GROUP_ID, SITE_ONLY_GROUP_ID],
      ctx
    );

    expect(toChainIds).toHaveBeenCalledTimes(1);
    expect(toChainIds).toHaveBeenCalledWith(
      'group',
      [IMPORTED_GROUP_ID, SITE_ONLY_GROUP_ID],
      ctx
    );
  });
});
