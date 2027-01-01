import { ApiProfileMin } from '@/api/generated/models/ApiProfileMin';
import { mapWaveCurationGroups } from '@/api/waves/wave-curation-groups.mapper';
import { UserGroupEntity } from '@/entities/IUserGroup';

const CHAIN_ID = `0x${'12'.repeat(32)}`;

function group(overrides: Partial<UserGroupEntity> = {}): UserGroupEntity {
  return {
    id: 'group-1',
    created_by: 'creator',
    created_at: new Date(1_000),
    is_private: false,
    is_direct_message: false,
    ...overrides
  } as UserGroupEntity;
}

function map(
  groups: UserGroupEntity[],
  {
    chainIds = new Map<string, string>(),
    groupIdsUserIsEligibleFor = [] as string[],
    authenticatedUserId = null as string | null
  } = {}
) {
  return mapWaveCurationGroups({
    groups,
    displayNames: Object.fromEntries(
      groups.map((it) => [it.id, `name of ${it.id}`])
    ),
    chainIds,
    profiles: { creator: { id: 'creator' } as ApiProfileMin },
    groupIdsUserIsEligibleFor,
    authenticatedUserId
  });
}

describe('mapWaveCurationGroups', () => {
  it('gives a group on the chain its chain id', () => {
    const result = map([group()], {
      chainIds: new Map([['group-1', CHAIN_ID]])
    });

    expect(result['group-1']).toEqual({
      id: 'group-1',
      chain_id: CHAIN_ID,
      name: 'name of group-1',
      author: { id: 'creator' },
      created_at: 1_000,
      is_hidden: false,
      is_direct_message: false
    });
  });

  it('gives null to a group that is not on the chain', () => {
    const result = map([group()]);

    expect(result['group-1'].chain_id).toBeNull();
  });

  it('shows a hidden private group without its id or chain id', () => {
    const result = map([group({ is_private: true })], {
      chainIds: new Map([['group-1', CHAIN_ID]]),
      authenticatedUserId: 'reader'
    });

    expect(result['group-1']).toEqual({ chain_id: null, is_hidden: true });
  });

  it('shows a private group to its members and its creator', () => {
    const chainIds = new Map([['group-1', CHAIN_ID]]);
    const privateGroup = group({ is_private: true });

    expect(
      map([privateGroup], {
        chainIds,
        groupIdsUserIsEligibleFor: ['group-1'],
        authenticatedUserId: 'member'
      })['group-1'].chain_id
    ).toBe(CHAIN_ID);
    expect(
      map([privateGroup], { chainIds, authenticatedUserId: 'creator' })[
        'group-1'
      ].chain_id
    ).toBe(CHAIN_ID);
  });
});
