import 'reflect-metadata';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import { IDENTITY_CHAIN_MIRROR_STATE_TABLE } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { ProfileActivityLogsDb } from './profile-activity-logs.db';
import { RatingActivity } from './profile-rating-activity';

describeWithSeed(
  'profile activity completed block',
  {
    table: IDENTITY_CHAIN_MIRROR_STATE_TABLE,
    rows: [
      {
        id: 'identity',
        chain_id: 'network',
        events_next_height: 9,
        updated_at: 100
      }
    ]
  },
  () => {
    it('merges projected text with indexed site and mirror columns and drops a stale projection', async () => {
      const db = new ProfileActivityLogsDb(
        () => sqlExecutor,
        userGroupsService
      );
      const ratingActivity: RatingActivity = {
        profile: 'bob',
        direction: 'incoming',
        window: {
          status: 'completed',
          network: 'network',
          from: 9,
          events: [
            {
              height: 9,
              block_time_ms: 11000,
              rater_profile_id: 'alice',
              target_profile_id: 'bob',
              rater_principal: 'principal-a',
              target_principal: 'principal-b',
              blockRoot: 'root',
              txId: 'tx',
              proxy_grant: null,
              matter: 'CIC',
              matter_category: '',
              old_rating: 100,
              new_rating: -17,
              total_after: 500,
              origin: 'OPERATION',
              by_import: false,
              writer: 'tx:RATING_SET'
            }
          ]
        }
      };
      const read = () =>
        db.searchLogs(
          {
            target_id: 'bob',
            group_id: null,
            viewer_eligible_group_ids: [],
            includeProfileIdToIncoming: false,
            order: 'desc',
            pageRequest: { page_size: 10, page: 1 },
            ratingActivity
          },
          {}
        );
      const rows = await read();
      expect(rows).toMatchObject([
        { profile_id: 'alice', target_id: 'bob', type: 'RATING_EDIT' }
      ]);
      const page = await db.searchNicLogs(
        {
          profileId: 'bob',
          direction: 'incoming',
          types: [],
          size: 10,
          after: null
        },
        [],
        {},
        { ...ratingActivity, matter: 'CIC' }
      );
      expect(page.logs.map((row) => row.id)).toEqual([rows[0].id]);
      await sqlExecutor.execute(
        `update ${IDENTITY_CHAIN_MIRROR_STATE_TABLE} set events_next_height=10 where id='identity'`
      );
      expect(await read()).toEqual([]);
    });
  }
);
