import 'reflect-metadata';
import {
  CONTENT_MODERATION_PROFILE_BLOCKS_TABLE,
  DROP_REACTIONS_TABLE,
  IDENTITIES_TABLE
} from '@/constants';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { ReactionsDb } from '@/api/drops/reactions.db';
import {
  aRandomIdentityKey,
  anIdentity
} from '@/tests/fixtures/identity.fixture';

describeWithSeed(
  'ReactionsDb',
  [
    { table: DROP_REACTIONS_TABLE, rows: [] },
    {
      table: IDENTITIES_TABLE,
      rows: [
        anIdentity(
          {},
          {
            ...aRandomIdentityKey(),
            profile_id: 'visible-reactor',
            handle: 'visible-reactor'
          }
        )
      ]
    }
  ],
  () => {
    const repo = new ReactionsDb(() => sqlExecutor);
    const ctx: RequestContext = { timer: undefined };

    async function getRows() {
      return await sqlExecutor.execute<{
        profile_id: string;
        drop_id: string;
        wave_id: string;
        reaction: string;
      }>(
        `
          SELECT profile_id, drop_id, wave_id, reaction
          FROM ${DROP_REACTIONS_TABLE}
          ORDER BY id ASC
        `
      );
    }

    async function seedReaction({
      profileId,
      dropId,
      waveId,
      reaction,
      createdAt
    }: {
      profileId: string;
      dropId: string;
      waveId: string;
      reaction: string;
      createdAt: string;
    }) {
      await sqlExecutor.execute(
        `
          INSERT INTO ${DROP_REACTIONS_TABLE}
            (profile_id, drop_id, wave_id, reaction, created_at)
          VALUES
            (:profileId, :dropId, :waveId, :reaction, :createdAt)
        `,
        { profileId, dropId, waveId, reaction, createdAt }
      );
    }

    it('excludes blocked reactors from counts and profiles for the blocker only', async () => {
      await seedReaction({
        profileId: 'blocked-shared',
        dropId: 'drop-1',
        waveId: 'wave-1',
        reaction: ':+1:',
        createdAt: '2026-01-01 00:01:00'
      });
      await seedReaction({
        profileId: 'blocked-only',
        dropId: 'drop-1',
        waveId: 'wave-1',
        reaction: ':fire:',
        createdAt: '2026-01-01 00:02:00'
      });
      await seedReaction({
        profileId: 'visible-reactor',
        dropId: 'drop-1',
        waveId: 'wave-1',
        reaction: ':+1:',
        createdAt: '2026-01-01 00:03:00'
      });
      await sqlExecutor.execute(
        `INSERT INTO ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE}
          (blocker_profile_id, blocked_profile_id, created_at)
          VALUES ('viewer', 'blocked-shared', 1), ('viewer', 'blocked-only', 1)`
      );

      const counts = await repo.getCountersByDropIds(['drop-1'], 'viewer', ctx);
      expect(counts.get('drop-1')?.reactions).toEqual([
        { reaction: ':+1:', count: 1 }
      ]);
      await expect(
        repo.getReactionProfilesByDropId('drop-1', 'viewer', ctx)
      ).resolves.toEqual([{ reaction: ':+1:', profile_id: 'visible-reactor' }]);
      const full = await repo.getByDropIds(['drop-1'], 'viewer', ctx);
      expect(full.get('drop-1')?.reactions).toEqual([
        {
          reaction: ':+1:',
          profiles: [expect.objectContaining({ id: 'visible-reactor' })]
        }
      ]);

      const otherViewer = await repo.getCountersByDropIds(
        ['drop-1'],
        'other',
        ctx
      );
      expect(otherViewer.get('drop-1')?.reactions).toEqual([
        { reaction: ':+1:', count: 2 },
        { reaction: ':fire:', count: 1 }
      ]);
      await expect(
        repo.getReactionProfilesByDropId('drop-1', null, ctx)
      ).resolves.toHaveLength(3);

      await sqlExecutor.execute(
        `DELETE FROM ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE}
          WHERE blocker_profile_id = 'viewer'`
      );
      await expect(
        repo.getReactionProfilesByDropId('drop-1', 'viewer', ctx)
      ).resolves.toHaveLength(3);
    });

    it('inserts a new reaction', async () => {
      const changed = await repo.addReaction(
        'profile-1',
        'drop-1',
        'wave-1',
        ':+1:',
        ctx
      );

      expect(changed).toBe(true);
      await expect(getRows()).resolves.toEqual([
        {
          profile_id: 'profile-1',
          drop_id: 'drop-1',
          wave_id: 'wave-1',
          reaction: ':+1:'
        }
      ]);
    });

    it('treats an identical retry as a no-op', async () => {
      await seedReaction({
        profileId: 'profile-1',
        dropId: 'drop-1',
        waveId: 'wave-1',
        reaction: ':+1:',
        createdAt: '2000-01-01 00:00:00'
      });

      const changed = await repo.addReaction(
        'profile-1',
        'drop-1',
        'wave-1',
        ':+1:',
        ctx
      );

      expect(changed).toBe(false);
      await expect(getRows()).resolves.toEqual([
        {
          profile_id: 'profile-1',
          drop_id: 'drop-1',
          wave_id: 'wave-1',
          reaction: ':+1:'
        }
      ]);
    });

    it('updates the row when the reaction changes', async () => {
      await seedReaction({
        profileId: 'profile-1',
        dropId: 'drop-1',
        waveId: 'wave-1',
        reaction: ':+1:',
        createdAt: '2000-01-01 00:00:00'
      });

      const changed = await repo.addReaction(
        'profile-1',
        'drop-1',
        'wave-1',
        ':white_check_mark:',
        ctx
      );

      expect(changed).toBe(true);
      await expect(getRows()).resolves.toEqual([
        {
          profile_id: 'profile-1',
          drop_id: 'drop-1',
          wave_id: 'wave-1',
          reaction: ':white_check_mark:'
        }
      ]);
    });

    it('deletes an existing reaction', async () => {
      await seedReaction({
        profileId: 'profile-1',
        dropId: 'drop-1',
        waveId: 'wave-1',
        reaction: ':+1:',
        createdAt: '2000-01-01 00:00:00'
      });

      const removed = await repo.removeReaction(
        'profile-1',
        'drop-1',
        'wave-1',
        ctx
      );

      expect(removed).toBe(true);
      await expect(getRows()).resolves.toEqual([]);
    });

    it('treats a duplicate delete as a no-op', async () => {
      const removed = await repo.removeReaction(
        'profile-1',
        'drop-1',
        'wave-1',
        ctx
      );

      expect(removed).toBe(false);
      await expect(getRows()).resolves.toEqual([]);
    });
  }
);
