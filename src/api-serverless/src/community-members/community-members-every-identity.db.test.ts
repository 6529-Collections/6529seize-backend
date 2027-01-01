import fc from 'fast-check';
import { mock } from 'ts-jest-mocker';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { anIdentity, withIdentities } from '@/tests/fixtures/identity.fixture';
import { ApiCommunityMembersSortOption } from '@/api/generated/models/ApiCommunityMembersSortOption';
import { PageSortDirection } from '@/api/page-request';
import {
  CommunityMemberFromDb,
  CommunityMembersDb
} from './community-members.db';
import { CommunityMembersQuery } from './community-members.types';
import { UserGroupsService } from './user-groups.service';

const IDENTITY_COUNT = 23;

// Scores repeat on purpose (most members share a level in production), so
// the order within a score is only settled by the key.
const identities = Array.from({ length: IDENTITY_COUNT }, (_, index) => {
  const id = String(index).padStart(2, '0');
  return anIdentity(
    {
      level_raw: index % 4,
      tdh: (index * 7) % 5,
      rep: (index % 3) - 1,
      cic: index % 2,
      xtdh: (index * 3) % 6,
      xtdh_rate: index % 5,
      basetdh_rate: (index * 2) % 7,
      produced_xtdh: index % 4,
      granted_xtdh: index % 3
    },
    {
      consolidation_key: `key-${id}`,
      profile_id: `profile-${id}`,
      primary_address: `0xaddress${id}`,
      // Three members share each handle prefix, and no two share a handle.
      handle: `${['alice', 'bob', 'carol'][index % 3]}${id}`
    }
  );
});

const allKeys = identities
  .map((identity) => identity.consolidation_key)
  .sort((a, b) => a.localeCompare(b));

function memberQuery(
  overrides: Partial<CommunityMembersQuery>
): CommunityMembersQuery {
  return {
    group_id: null,
    param: null,
    page: 1,
    page_size: 5,
    sort: ApiCommunityMembersSortOption.Level,
    sort_direction: PageSortDirection.DESC,
    ...overrides
  };
}

function makeRepositories() {
  const everyIdentity = new CommunityMembersDb(
    () => sqlExecutor,
    new UserGroupsService(mock(), mock())
  );
  // The same members through a view the list does not recognise as every
  // identity, so it runs the general group query.
  const throughView = new CommunityMembersDb(() => sqlExecutor, {
    getSqlAndParamsByGroupId: async () => ({
      sql: 'with user_groups_view as (select i.* from identities i)',
      params: {}
    })
  } as unknown as UserGroupsService);
  return { everyIdentity, throughView };
}

async function allPages(
  db: CommunityMembersDb,
  query: CommunityMembersQuery
): Promise<CommunityMemberFromDb[]> {
  const rows: CommunityMemberFromDb[] = [];
  for (let page = 1; (page - 1) * query.page_size < IDENTITY_COUNT; page++) {
    rows.push(...(await db.getCommunityMembers({ ...query, page }, {})));
  }
  return rows;
}

// Every sort option is also the name of the row field it orders by.
function sortValue(
  row: CommunityMemberFromDb,
  sort: ApiCommunityMembersSortOption
): string | number {
  const value = (row as unknown as Record<string, unknown>)[sort];
  return sort === ApiCommunityMembersSortOption.Display
    ? String(value)
    : Number(value);
}

function compareRows(
  a: CommunityMemberFromDb,
  b: CommunityMemberFromDb,
  sort: ApiCommunityMembersSortOption
): number {
  const left = sortValue(a, sort);
  const right = sortValue(b, sort);
  if (left !== right) {
    return left < right ? -1 : 1;
  }
  return a.consolidation_key.localeCompare(b.consolidation_key);
}

function expectOrdered(
  rows: CommunityMemberFromDb[],
  sort: ApiCommunityMembersSortOption,
  direction: PageSortDirection
) {
  const sign = direction === PageSortDirection.ASC ? 1 : -1;
  for (let i = 1; i < rows.length; i++) {
    expect(sign * compareRows(rows[i - 1], rows[i], sort)).toBeLessThan(0);
  }
}

const sortCases = Object.values(ApiCommunityMembersSortOption).flatMap((sort) =>
  Object.values(PageSortDirection).map(
    (direction) => [sort, direction] as const
  )
);

describeWithSeed(
  'Community members list of every identity',
  [withIdentities(identities)],
  () => {
    it('ignores retired balances and rates in both member query paths', async () => {
      const { everyIdentity, throughView } = makeRepositories();
      for (const repository of [everyIdentity, throughView]) {
        const rows = await allPages(
          repository,
          memberQuery({
            sort: ApiCommunityMembersSortOption.CombinedTdh,
            sort_direction: PageSortDirection.DESC
          })
        );
        expect(rows).toHaveLength(IDENTITY_COUNT);
        for (const row of rows) {
          expect(row).toMatchObject({
            combined_tdh: row.tdh,
            combined_tdh_rate: row.tdh_rate,
            xtdh: 0,
            xtdh_rate: 0,
            xtdh_incoming: 0,
            xtdh_outgoing: 0
          });
        }
      }
    });

    it.each(sortCases)(
      'pages every member exactly once in %s %s order',
      async (sort, sort_direction) => {
        const { everyIdentity } = makeRepositories();

        const rows = await allPages(
          everyIdentity,
          memberQuery({ sort, sort_direction })
        );

        expect(
          rows
            .map((row) => row.consolidation_key)
            .sort((a, b) => a.localeCompare(b))
        ).toEqual(allKeys);
        expectOrdered(rows, sort, sort_direction);
      }
    );

    it('pages every member exactly once at any page size', async () => {
      const { everyIdentity } = makeRepositories();

      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 1, max: IDENTITY_COUNT + 2 }),
          fc.constantFrom(...Object.values(ApiCommunityMembersSortOption)),
          fc.constantFrom(...Object.values(PageSortDirection)),
          async (page_size, sort, sort_direction) => {
            const rows = await allPages(
              everyIdentity,
              memberQuery({ page_size, sort, sort_direction })
            );
            expect(rows.map((row) => row.consolidation_key)).toHaveLength(
              IDENTITY_COUNT
            );
            expect(new Set(rows.map((row) => row.consolidation_key)).size).toBe(
              IDENTITY_COUNT
            );
            expectOrdered(rows, sort, sort_direction);
          }
        ),
        { numRuns: 25 }
      );
    });

    it('returns the rows the general group query returns where no scores tie', async () => {
      const { everyIdentity, throughView } = makeRepositories();

      // Handles are unique, so both queries have one possible order.
      for (const page of [1, 2, 5]) {
        const query = memberQuery({
          page,
          sort: ApiCommunityMembersSortOption.Display,
          sort_direction: PageSortDirection.ASC
        });
        const rows = await everyIdentity.getCommunityMembers(query, {});
        expect(rows).toEqual(await throughView.getCommunityMembers(query, {}));
        expect(rows.length).toBeGreaterThan(0);
      }
    });

    it('searches and counts like the general group query', async () => {
      const { everyIdentity, throughView } = makeRepositories();
      const query = memberQuery({
        param: ' ALICE ',
        page_size: 4,
        page: 2,
        sort: ApiCommunityMembersSortOption.Display,
        sort_direction: PageSortDirection.DESC
      });

      const rows = await everyIdentity.getCommunityMembers(query, {});

      expect(rows).toEqual(await throughView.getCommunityMembers(query, {}));
      expect(rows.map((row) => row.display)).toEqual([
        'alice09',
        'alice06',
        'alice03',
        'alice00'
      ]);
      expect(await everyIdentity.countCommunityMembers(query, {})).toBe(8);
      expect(await throughView.countCommunityMembers(query, {})).toBe(8);
    });

    it('returns nothing past the last page', async () => {
      const { everyIdentity } = makeRepositories();

      expect(
        await everyIdentity.getCommunityMembers(memberQuery({ page: 6 }), {})
      ).toEqual([]);
    });
  }
);
