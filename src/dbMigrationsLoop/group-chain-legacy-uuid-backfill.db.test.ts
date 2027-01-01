import 'reflect-metadata';
import { USER_GROUPS_TABLE } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  aUserGroup,
  withUserGroups
} from '@/tests/fixtures/user-group.fixture';
import { UserGroupsDb } from '@/user-groups/user-groups.db';
import {
  groupShortIdOf,
  legacyUuidOfGroupId
} from '@/waves-chain-mirror/waves-chain-mirror.ids';
import { backfillGroupChainLegacyUuids } from './group-chain-legacy-uuid-backfill';

const U_ONE = '2a6e2a4c-1d3b-4c5a-8e7f-9a0b1c2d3e41';
const U_SHARED = '2a6e2a4c-1d3b-4c5a-8e7f-9a0b1c2d3e42';
const U_KEPT = '2a6e2a4c-1d3b-4c5a-8e7f-9a0b1c2d3e43';
const SHORT_ID_GROUP = `Group-${groupShortIdOf(U_ONE)}`;
const HASHED_GROUP = 'a-group-without-a-short-id';
const NATIVE_GROUP = `0x${'c1'.repeat(32)}`;
const FILLED_GROUP = `filled-${groupShortIdOf(U_ONE)}`;
const DM_GROUP = 'a-direct-message-group';
const SHARED_A = `shared-a-${groupShortIdOf(U_SHARED)}`;
const SHARED_B = `shared-b-${groupShortIdOf(U_SHARED)}`;

const group = (
  id: string,
  chain_legacy_uuid: string | null,
  is_direct_message = false
) => aUserGroup({ is_direct_message, chain_legacy_uuid }, { id, name: id });

async function uuids(): Promise<Record<string, string | null>> {
  const rows = await sqlExecutor.execute<{
    id: string;
    chain_legacy_uuid: string | null;
  }>(`select id, chain_legacy_uuid from ${USER_GROUPS_TABLE}`);
  return Object.fromEntries(rows.map((r) => [r.id, r.chain_legacy_uuid]));
}

describeWithSeed(
  'backfillGroupChainLegacyUuids',
  withUserGroups([
    group(SHORT_ID_GROUP, null),
    group(HASHED_GROUP, null),
    group(NATIVE_GROUP, null),
    group(FILLED_GROUP, U_KEPT),
    group(DM_GROUP, null, true),
    group(SHARED_A, null),
    group(SHARED_B, null)
  ]),
  () => {
    it('fills every group not made on the chain, and is safe to rerun', async () => {
      const report = await backfillGroupChainLegacyUuids(60_000, sqlExecutor);
      expect(report).toEqual({
        completed: true,
        filled: 5,
        remaining: 0,
        shared_uuid_groups: 2
      });
      expect(await uuids()).toEqual({
        [SHORT_ID_GROUP]: U_ONE,
        [HASHED_GROUP]: legacyUuidOfGroupId(HASHED_GROUP),
        [NATIVE_GROUP]: null,
        [FILLED_GROUP]: U_KEPT,
        [DM_GROUP]: legacyUuidOfGroupId(DM_GROUP),
        [SHARED_A]: U_SHARED,
        [SHARED_B]: U_SHARED
      });
      expect(await backfillGroupChainLegacyUuids(60_000, sqlExecutor)).toEqual({
        completed: true,
        filled: 0,
        remaining: 0,
        shared_uuid_groups: 2
      });
    });

    it('pauses at its deadline and reports what remains', async () => {
      let t = 0;
      const report = await backfillGroupChainLegacyUuids(
        0,
        sqlExecutor,
        () => t++
      );
      expect(report).toEqual({
        completed: false,
        filled: 0,
        remaining: 5,
        shared_uuid_groups: 0
      });
    });
  }
);

describeWithSeed('UserGroupsDb.save chain_legacy_uuid', [], () => {
  const repo = new UserGroupsDb(() => sqlExecutor);

  it('writes the derived UUID of a 6529.io group and none for a chain group', async () => {
    const { is_pure_profile_group: _pure, ...imported } = group(
      SHORT_ID_GROUP,
      'ignored'
    );
    const { is_pure_profile_group: _alsoPure, ...native } = group(
      NATIVE_GROUP,
      'ignored'
    );
    await repo.executeNativeQueriesInTransaction(async (connection) => {
      await repo.save(imported, connection);
      await repo.save(native, connection);
    });
    expect(await uuids()).toEqual({
      [SHORT_ID_GROUP]: U_ONE,
      [NATIVE_GROUP]: null
    });
  });
});
