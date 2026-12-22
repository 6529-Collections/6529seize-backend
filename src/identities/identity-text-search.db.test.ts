import 'reflect-metadata';
import {
  ADDRESS_CONSOLIDATION_KEY,
  ENS_TABLE,
  IDENTITIES_TABLE
} from '@/constants';
import { IdentityEntity } from '@/entities/IIdentity';
import { ProfileClassification } from '@/entities/IProfile';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed, Seed } from '@/tests/_setup/seed';
import { anIdentity, withIdentities } from '@/tests/fixtures/identity.fixture';
import {
  aTdhConsolidation,
  withTdhConsolidations
} from '@/tests/fixtures/tdh_consolidation.fixture';
import { IdentitiesDb, IdentityTextSearchFilters } from './identities.db';

const wallet = (digit: string) => `0x${digit.repeat(40)}`;

function identity(
  handle: string,
  digit: string,
  other: Partial<IdentityEntity> = {}
): IdentityEntity {
  return anIdentity(other, {
    consolidation_key: wallet(digit),
    profile_id: `profile-${handle.toLowerCase()}`,
    primary_address: wallet(digit),
    handle
  });
}

const gel = identity('Gel', '1', { level_raw: 10 });
const gelato = identity('Gelato', '2', {
  level_raw: 50,
  classification: ProfileClassification.ORGANIZATION,
  sub_classification: 'Museum'
});
const myGel = identity('MyGel', '3', { level_raw: 90 });
const other = identity('Other', '4', { level_raw: 70 });
const walletWithoutProfile: IdentityEntity = {
  ...identity('unused', '5', { level_raw: 5 }),
  profile_id: null,
  handle: null,
  normalised_handle: null
};
// Two handles that differ only where the first has `_`.
const iceCream = identity('Ice_Cream', '6', { level_raw: 20 });
const iceXCream = identity('IceXCream', '7', { level_raw: 30 });
const identities = [
  gel,
  gelato,
  myGel,
  other,
  walletWithoutProfile,
  iceCream,
  iceXCream
];

const withConsolidationKeys: Seed = {
  table: ADDRESS_CONSOLIDATION_KEY,
  rows: identities.map((it) => ({
    address: it.primary_address,
    consolidation_key: it.consolidation_key
  }))
};

const withEnsNames: Seed = {
  table: ENS_TABLE,
  rows: [
    { wallet: other.primary_address, display: 'gelfan.eth' },
    { wallet: walletWithoutProfile.primary_address, display: 'gelwallet.eth' },
    { wallet: iceCream.primary_address, display: 'ice_shop.eth' },
    { wallet: iceXCream.primary_address, display: 'icexshop.eth' }
  ].map((it) => ({ ...it, created_at: new Date() }))
};

const withConsolidationDisplays = withTdhConsolidations([
  {
    ...aTdhConsolidation([gelato.primary_address]),
    consolidation_display: 'gelato.eth'
  }
]);

const noFilters: IdentityTextSearchFilters = {
  groupSql: null,
  classification: null,
  subclassification: null
};

/** A group view that holds exactly the given profiles. */
function groupOf(...members: IdentityEntity[]): IdentityTextSearchFilters {
  return {
    ...noFilters,
    groupSql: {
      sql: `with user_groups_view as (
        select * from ${IDENTITIES_TABLE} where profile_id in (:groupProfileIds)
      )`,
      params: { groupProfileIds: members.map((it) => it.profile_id) }
    }
  };
}

describeWithSeed(
  'IdentitiesDb text search',
  [
    withIdentities(identities),
    withConsolidationKeys,
    withEnsNames,
    withConsolidationDisplays
  ],
  () => {
    const repo = new IdentitiesDb(() => sqlExecutor);
    const ctx: RequestContext = { timer: undefined };
    const handlesOf = (rows: IdentityEntity[]) => rows.map((it) => it.handle);

    it('finds handles that contain the text, best bucket first', async () => {
      const rows = await repo.searchCommunityMembersWhereHandleLike({
        handle: 'gel',
        limit: 10,
        sortByLevel: true
      });

      expect(handlesOf(rows)).toEqual(['Gel', 'Gelato', 'MyGel']);
    });

    it('narrows handle matches by classification and subclassification', async () => {
      const rows = await repo.searchCommunityMembersWhereHandleLike({
        handle: 'gel',
        limit: 10,
        sortByLevel: true,
        filters: {
          ...noFilters,
          classification: ProfileClassification.ORGANIZATION,
          subclassification: 'Museum'
        }
      });

      expect(handlesOf(rows)).toEqual(['Gelato']);
    });

    it('narrows handle matches to the members of a group', async () => {
      const rows = await repo.searchCommunityMembersWhereHandleLike({
        handle: 'gel',
        limit: 10,
        sortByLevel: true,
        filters: groupOf(gel, other)
      });

      expect(handlesOf(rows)).toEqual(['Gel']);
    });

    it('finds identities by ENS name, wallets without a profile included', async () => {
      const rows = await repo.searchCommunityMembersWhereEnsLike({
        ensCandidate: 'gel',
        onlyProfileOwners: false,
        limit: 10,
        sortByLevel: true
      });

      expect(
        rows.map((it) => ({ profile_id: it.profile_id, ens: it.ens }))
      ).toEqual([
        { profile_id: other.profile_id, ens: 'gelfan.eth' },
        { profile_id: null, ens: 'gelwallet.eth' }
      ]);
    });

    it('leaves wallets without a profile out of ENS matches when asked', async () => {
      const rows = await repo.searchCommunityMembersWhereEnsLike({
        ensCandidate: 'gel',
        onlyProfileOwners: true,
        limit: 10,
        sortByLevel: true
      });

      expect(rows.map((it) => it.ens)).toEqual(['gelfan.eth']);
    });

    it('narrows ENS matches to the members of a group', async () => {
      const inGroup = await repo.searchCommunityMembersWhereEnsLike({
        ensCandidate: 'gel',
        onlyProfileOwners: false,
        limit: 10,
        sortByLevel: true,
        filters: groupOf(gel, other)
      });
      const outOfGroup = await repo.searchCommunityMembersWhereEnsLike({
        ensCandidate: 'gel',
        onlyProfileOwners: false,
        limit: 10,
        sortByLevel: true,
        filters: groupOf(gel)
      });

      expect(inGroup.map((it) => it.ens)).toEqual(['gelfan.eth']);
      expect(outOfGroup).toEqual([]);
    });

    it('matches `_` and `%` in the text as themselves', async () => {
      const handleScan = (handle: string) =>
        repo
          .searchCommunityMembersWhereHandleLike({
            handle,
            limit: 10,
            sortByLevel: true
          })
          .then(handlesOf);
      const ensScan = (ensCandidate: string) =>
        repo
          .searchCommunityMembersWhereEnsLike({
            ensCandidate,
            onlyProfileOwners: false,
            limit: 10,
            sortByLevel: true
          })
          .then((rows) => rows.map((it) => it.ens));

      expect(await handleScan('ice_c')).toEqual(['Ice_Cream']);
      expect(await handleScan('ice_cream')).toEqual(['Ice_Cream']);
      expect(await handleScan('___')).toEqual([]);
      expect(await handleScan('%%%')).toEqual([]);
      expect(await ensScan('ice_s')).toEqual(['ice_shop.eth']);
      expect(await ensScan('___')).toEqual([]);
      expect(await ensScan('%%%')).toEqual([]);
    });

    it('reads quotes and SQL comment marks in the text as text', async () => {
      const text = `' or 1=1 -- `;

      expect(
        await repo.searchCommunityMembersWhereHandleLike({
          handle: text,
          limit: 10,
          sortByLevel: true
        })
      ).toEqual([]);
      expect(
        await repo.searchCommunityMembersWhereEnsLike({
          ensCandidate: text,
          onlyProfileOwners: false,
          limit: 10,
          sortByLevel: true
        })
      ).toEqual([]);
    });

    it('tells which consolidations pass the filters', async () => {
      const keys = [gel, gelato, walletWithoutProfile].map(
        (it) => it.consolidation_key
      );

      const byClassification =
        await repo.findConsolidationKeysPassingTextSearchFilters(
          keys,
          { ...noFilters, classification: ProfileClassification.ORGANIZATION },
          ctx
        );
      const byGroup = await repo.findConsolidationKeysPassingTextSearchFilters(
        keys,
        groupOf(gel, other),
        ctx
      );

      expect(Array.from(byClassification)).toEqual([gelato.consolidation_key]);
      expect(Array.from(byGroup)).toEqual([gel.consolidation_key]);
      expect(
        await repo.findConsolidationKeysPassingTextSearchFilters(
          [],
          noFilters,
          ctx
        )
      ).toEqual(new Set());
    });

    it('reads the display names of the consolidations that have one', async () => {
      const displays = await repo.findConsolidationDisplays(
        [gel.consolidation_key, gelato.consolidation_key],
        ctx
      );

      expect(displays).toEqual({ [gelato.consolidation_key]: 'gelato.eth' });
      expect(await repo.findConsolidationDisplays([], ctx)).toEqual({});
    });
  }
);
