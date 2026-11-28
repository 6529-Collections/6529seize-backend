import { mock } from 'ts-jest-mocker';
import { IDENTITIES_TABLE, PROFILE_GROUPS_TABLE } from '@/constants';
import { IdentityEntity } from '@/entities/IIdentity';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { anIdentity, withIdentities } from '@/tests/fixtures/identity.fixture';
import { ApiCommunityMembersSortOption } from '@/api/generated/models/ApiCommunityMembersSortOption';
import { ApiGroupBeneficiaryGrantMatchMode } from '@/api/generated/models/ApiGroupBeneficiaryGrantMatchMode';
import { ApiGroupDescription } from '@/api/generated/models/ApiGroupDescription';
import { ApiGroupFull } from '@/api/generated/models/ApiGroupFull';
import { ApiGroupTdhInclusionStrategy } from '@/api/generated/models/ApiGroupTdhInclusionStrategy';
import { PageSortDirection } from '@/api/page-request';
import { CommunityMembersDb } from './community-members.db';
import { CommunityMembersQuery } from './community-members.types';
import { UserGroupsService } from './user-groups.service';

const MEMBER_COUNT = 20;
const GROUP_ID = 'tied-members';
const IDENTITY_GROUP_ID = 'tied-identities';

function fakeAddress(n: number): string {
  return `0x${n.toString(16).padStart(40, '0')}`;
}

// Nine members at level 0, five at 500, the rest apart.
function levelRaw(i: number): number {
  if (i < 9) {
    return 0;
  }
  return i < 14 ? 500 : 1000 + i;
}

// Twenty made-up members with large ties on every tested sort. Keys and
// profile ids are spread so that neither follows the insertion order or
// the other.
const members: IdentityEntity[] = Array.from(
  { length: MEMBER_COUNT },
  (_, i) => {
    const address = fakeAddress(((i * 7) % MEMBER_COUNT) + 1);
    const profile = String(((i * 13) % MEMBER_COUNT) + 1).padStart(2, '0');
    return anIdentity(
      {
        level_raw: levelRaw(i),
        rep: i % 3 === 0 ? 5 : 0,
        tdh: i % 4 === 0 ? 100 : 0,
        xtdh: 0
      },
      {
        consolidation_key: address,
        primary_address: address,
        profile_id: `profile-${profile}`,
        handle: `member-${profile}`
      }
    );
  }
);
// Every member but four belongs to the identity group.
const groupMembers = members.filter((_, i) => i % 5 !== 4);

const sorts: [
  ApiCommunityMembersSortOption,
  (member: IdentityEntity) => number
][] = [
  [ApiCommunityMembersSortOption.Level, (member) => member.level_raw],
  [ApiCommunityMembersSortOption.Rep, (member) => member.rep],
  [
    ApiCommunityMembersSortOption.CombinedTdh,
    (member) => member.tdh + member.xtdh
  ]
];

const cases = sorts.flatMap(([sort, score]) =>
  Object.values(PageSortDirection).map(
    (direction) => [sort, direction, score] as const
  )
);

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : Number(a > b);
}

/** The order the endpoint promises: the sort value, then the key, both in the sort's direction. */
function expectedKeys(
  rows: IdentityEntity[],
  direction: PageSortDirection,
  score: (member: IdentityEntity) => number
): string[] {
  const sign = direction === PageSortDirection.ASC ? 1 : -1;
  return [...rows]
    .sort(
      (a, b) =>
        sign *
        (score(a) - score(b) ||
          compareKeys(a.consolidation_key, b.consolidation_key))
    )
    .map((member) => member.consolidation_key);
}

function groupRules(): ApiGroupDescription {
  return {
    rep: {
      min: null,
      max: null,
      user_identity: null,
      direction: null,
      category: null
    },
    cic: { min: null, max: null, user_identity: null, direction: null },
    level: { min: null, max: null },
    tdh: {
      min: null,
      max: null,
      inclusion_strategy: ApiGroupTdhInclusionStrategy.Tdh
    },
    owns_nfts: [],
    identity_group_id: IDENTITY_GROUP_ID,
    identity_group_identities_count: groupMembers.length,
    excluded_identity_group_id: null,
    excluded_identity_group_identities_count: 0,
    is_beneficiary_of_grant_id: null,
    is_beneficiary_of_grant_match_mode:
      ApiGroupBeneficiaryGrantMatchMode.AnyToken,
    is_beneficiary_of_grant: null
  };
}

function communityMembersDb(): CommunityMembersDb {
  const service = new UserGroupsService(mock(), mock());
  jest.spyOn(service, 'getByIdOrThrow').mockImplementation(async () =>
    Object.assign(new ApiGroupFull(), {
      visible: true,
      group: groupRules()
    })
  );
  return new CommunityMembersDb(() => sqlExecutor, service);
}

function query(
  sort: ApiCommunityMembersSortOption,
  direction: PageSortDirection,
  groupId: string | null
): CommunityMembersQuery {
  return {
    group_id: groupId,
    param: null,
    page: 1,
    page_size: 50,
    sort,
    sort_direction: direction
  };
}

/** Every page in turn, until a short one. */
async function readAllPages(
  db: CommunityMembersDb,
  search: CommunityMembersQuery,
  pageSize: number
): Promise<string[]> {
  const keys: string[] = [];
  for (let page = 1; page <= MEMBER_COUNT + 1; page++) {
    const rows = await db.getCommunityMembers(
      { ...search, page, page_size: pageSize },
      {}
    );
    keys.push(...rows.map((row) => row.consolidation_key));
    if (rows.length < pageSize) {
      return keys;
    }
  }
  throw new Error('paging did not end');
}

/** Deletes the identities and inserts them again, last first. */
async function refillIdentitiesReversed(): Promise<void> {
  await sqlExecutor.execute(`delete from ${IDENTITIES_TABLE}`);
  for (const member of [...members].reverse()) {
    const columns = Object.keys(member);
    await sqlExecutor.execute(
      `insert into ${IDENTITIES_TABLE} (${columns.join(', ')}) values (${columns
        .map((column) => `:${column}`)
        .join(', ')})`,
      member
    );
  }
}

describeWithSeed(
  'Community members order on tied sort values',
  [
    withIdentities(members),
    {
      table: PROFILE_GROUPS_TABLE,
      rows: groupMembers.map((member) => ({
        profile_group_id: IDENTITY_GROUP_ID,
        profile_id: member.profile_id
      }))
    }
  ],
  () => {
    afterEach(() => jest.restoreAllMocks());

    it.each(cases)(
      'returns tied rows in key order before and after a refill (%s %s)',
      async (sort, direction, score) => {
        const db = communityMembersDb();
        const expected = expectedKeys(members, direction, score);
        const search = query(sort, direction, null);

        const before = await db.getCommunityMembers(search, {});
        await refillIdentitiesReversed();
        const after = await db.getCommunityMembers(search, {});

        expect(before.map((row) => row.consolidation_key)).toEqual(expected);
        expect(after.map((row) => row.consolidation_key)).toEqual(expected);
      }
    );

    it.each(cases)(
      'pages through ties larger than the page without repeats or gaps (%s %s)',
      async (sort, direction, score) => {
        const db = communityMembersDb();
        const search = query(sort, direction, null);

        const keys = await readAllPages(db, search, 4);

        expect(keys).toEqual(expectedKeys(members, direction, score));
        expect(new Set(keys).size).toBe(MEMBER_COUNT);
        expect(await db.countCommunityMembers(search, {})).toBe(MEMBER_COUNT);
      }
    );

    it.each(cases)(
      'pages through ties in an identity group the same way (%s %s)',
      async (sort, direction, score) => {
        const db = communityMembersDb();
        const search = query(sort, direction, GROUP_ID);

        const keys = await readAllPages(db, search, 3);

        expect(keys).toEqual(expectedKeys(groupMembers, direction, score));
        expect(new Set(keys).size).toBe(groupMembers.length);
      }
    );
  }
);
