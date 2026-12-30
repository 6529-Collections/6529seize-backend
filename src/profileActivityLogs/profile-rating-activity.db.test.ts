import 'reflect-metadata';
import type { CompletedRatingEvent } from '@/identity-chain-mirror/completed-ratings';
import { ProfileActivityLogType } from '@/entities/IProfileActivityLog';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import {
  IDENTITY_CHAIN_MIRROR_STATE_TABLE,
  IDENTITY_CHAIN_RATING_EVENTS_TABLE,
  PROFILES_ACTIVITY_LOGS_TABLE
} from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { ProfileActivityLogsDb } from './profile-activity-logs.db';
import type { ProfileNicActivityPosition } from './profile-nic-activity.query';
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
    it('pages through dense ledger seconds without dropping ties or repeating NIC edits', async () => {
      const db = new ProfileActivityLogsDb(
        () => sqlExecutor,
        userGroupsService
      );
      // Ten edits per block, two blocks in each displayed second. A five-row
      // prefix alone cannot preserve the hash order on either side.
      await sqlExecutor.execute(
        `insert into ${IDENTITY_CHAIN_RATING_EVENTS_TABLE}
         (height, block_time_ms, rater_principal, target_principal,
          rater_profile_id, target_profile_id, matter, matter_category,
          old_rating, new_rating, total_after, origin, source, created_at)
         with recursive edits(n) as (
           select 0 union all select n + 1 from edits where n < 599
         )
         select (n div 10) + 1, ((n div 10) + 2) * 500,
           if(n % 2, 'bob', concat('peer-',n)),
           if(n % 2, concat('peer-',n), 'bob'),
           if(n % 2, 'bob', concat('peer-',n)),
           if(n % 2, concat('peer-',n), 'bob'),
           'CIC', '', 0, 1, 1, 'OPERATION', 'FEED', 1
         from edits`
      );
      await sqlExecutor.execute(
        `update ${IDENTITY_CHAIN_MIRROR_STATE_TABLE}
         set events_next_height = 61 where id = 'identity'`
      );
      const ratingActivity: RatingActivity = {
        profile: 'bob',
        direction: 'all',
        matter: 'CIC',
        window: {
          status: 'finalized',
          network: 'network',
          from: 61,
          events: []
        }
      };
      const reference = await sqlExecutor.execute<{ expected_id: string }>(
        `select concat('rating-',sha2(json_array('network',height,rater_profile_id,
            target_profile_id,matter,matter_category),256)) as expected_id
         from ${IDENTITY_CHAIN_RATING_EVENTS_TABLE}
         order by block_time_ms div 1000 desc, expected_id desc`
      );
      const ids = reference.map((row) => row.expected_id);
      expect(ids).toHaveLength(600);
      for (const order of ['asc', 'desc'] as const) {
        const rows = await db.searchLogs(
          {
            profile_id: 'bob',
            group_id: null,
            viewer_eligible_group_ids: [],
            includeProfileIdToIncoming: true,
            order,
            pageRequest: { page_size: 4, page: 2 },
            ratingActivity
          },
          {}
        );
        const ordered = order === 'desc' ? ids : [...ids].reverse();
        expect(rows.map((row) => row.id)).toEqual(ordered.slice(4, 9));
        const globalRows = await db.searchLogs(
          {
            group_id: null,
            viewer_eligible_group_ids: [],
            includeProfileIdToIncoming: false,
            order,
            pageRequest: { page_size: 4, page: 2 },
            ratingActivity: {
              ...ratingActivity,
              profile: null,
              direction: 'network'
            }
          },
          {}
        );
        expect(globalRows.map((row) => row.id)).toEqual(ordered.slice(4, 9));
      }

      let after: ProfileNicActivityPosition | null = null;
      for (let offset = 0; offset < 25; offset += 5) {
        const page = await db.searchNicLogs(
          { profileId: 'bob', direction: 'all', types: [], size: 5, after },
          [],
          {},
          ratingActivity
        );
        expect(page.logs.map((row) => row.id)).toEqual(
          ids.slice(offset, offset + 5)
        );
        expect(page.nextPosition?.id).toBe(ids[offset + 4]);
        after = page.nextPosition;
      }
    });

    it('merges global activity once, keeps visibility filters and replaces the provisional branch', async () => {
      const db = new ProfileActivityLogsDb(
        () => sqlExecutor,
        userGroupsService
      );
      await sqlExecutor.execute(
        `insert into ${PROFILES_ACTIVITY_LOGS_TABLE}
         (id,profile_id,target_id,type,contents,additional_data_1,created_at) values
         ('recent','carol',null,'HANDLE_EDIT','{}',null,'1970-01-01 00:00:12'),
         ('old','dan',null,'HANDLE_EDIT','{}',null,'1970-01-01 00:00:10'),
         ('hidden','eve','missing-wave','RATING_EDIT','{}','WAVE_REP','1970-01-01 00:00:15'),
         ('vote','fred','drop','DROP_VOTE_EDIT','{}',null,'1970-01-01 00:00:14')`
      );
      const event: CompletedRatingEvent = {
        height: 9,
        block_time_ms: 11000,
        rater_profile_id: 'alice',
        target_profile_id: 'bob',
        rater_principal: 'principal-a',
        target_principal: 'principal-b',
        blockRoot: 'root',
        txId: 'tx',
        proxy_grant: null,
        matter: 'REP',
        matter_category: 'art',
        old_rating: 100,
        new_rating: 0,
        total_after: 0,
        origin: 'OPERATION',
        by_import: false,
        writer: 'tx:RATING_SET'
      };
      const read = (
        events: CompletedRatingEvent[],
        page = 1,
        type?: ProfileActivityLogType[]
      ) =>
        db.searchLogs(
          {
            group_id: null,
            viewer_eligible_group_ids: [],
            includeProfileIdToIncoming: false,
            order: 'desc',
            type,
            pageRequest: { page_size: 2, page },
            ratingActivity: {
              profile: null,
              direction: 'network',
              window: {
                status: 'completed',
                network: 'network',
                from: 9,
                events
              }
            }
          },
          {}
        );
      const mixed = [
        ProfileActivityLogType.HANDLE_EDIT,
        ProfileActivityLogType.RATING_EDIT
      ];
      const projected = await read([event]);
      expect(projected).toMatchObject([
        { id: 'recent' },
        { type: 'RATING_EDIT', profile_id: 'alice', target_id: 'bob' },
        { id: 'old' }
      ]);
      const id = projected[1].id;
      expect(JSON.parse(projected[1].contents).new_rating).toBe(0);
      expect(await read([event], 1, mixed)).toEqual(projected);
      expect(await read([event], 2, mixed)).toEqual(projected.slice(2));
      expect(
        (await read([event], 1, [ProfileActivityLogType.RATING_EDIT])).map(
          (row) => row.id
        )
      ).toEqual([id]);
      const replacement = await read([
        { ...event, blockRoot: 'replacement', new_rating: 2 }
      ]);
      expect(JSON.parse(replacement[1].contents).new_rating).toBe(2);
      expect((await read([])).map((row) => row.id)).toEqual(['recent', 'old']);
      expect(await read([event])).toEqual(projected);

      await sqlExecutor.execute(
        `update ${IDENTITY_CHAIN_MIRROR_STATE_TABLE} set events_next_height=10 where id='identity'`
      );
      expect((await read([event])).map((row) => row.id)).toEqual([
        'recent',
        'old'
      ]);
      await sqlExecutor.execute(
        `insert into ${IDENTITY_CHAIN_RATING_EVENTS_TABLE}
         (height,block_time_ms,rater_principal,target_principal,rater_profile_id,target_profile_id,
          matter,matter_category,old_rating,new_rating,total_after,origin,source,created_at)
         values (9,11000,'principal-a','principal-b','alice','bob','REP','art',100,0,0,'OPERATION','FEED',1)`
      );
      expect((await read([event])).map((row) => row.id)).toEqual([
        'recent',
        id,
        'old'
      ]);
    });

    it('keeps the global prefix bounded when chain rows straddle the final page', async () => {
      const db = new ProfileActivityLogsDb(
        () => sqlExecutor,
        userGroupsService
      );
      await sqlExecutor.execute(
        `insert into ${PROFILES_ACTIVITY_LOGS_TABLE} (id, profile_id,type,contents,created_at)
        with recursive seq(n) as (select 1 union all select n+1 from seq where n < 1000)
        select concat('site-',n),'carol','HANDLE_EDIT','{}',date_add('1970-01-01 00:00:00',interval n second)
        from seq`
      );
      await sqlExecutor.execute(
        `insert into ${IDENTITY_CHAIN_RATING_EVENTS_TABLE}
         (height,block_time_ms,rater_principal,target_principal,rater_profile_id,target_profile_id,
          matter,matter_category,old_rating,new_rating,total_after,origin,source,created_at)
         values (8,1001000,'principal-a','principal-b','alice','bob','CIC','',0,2,2,'OPERATION','FEED',1)`
      );
      for (const type of [
        undefined,
        [ProfileActivityLogType.RATING_EDIT, ProfileActivityLogType.HANDLE_EDIT]
      ]) {
        const read = (page: number) =>
          db.searchLogs(
            {
              group_id: null,
              viewer_eligible_group_ids: [],
              includeProfileIdToIncoming: false,
              order: 'desc',
              type,
              pageRequest: { page_size: 50, page },
              ratingActivity: {
                profile: null,
                direction: 'network',
                window: {
                  status: 'completed',
                  network: 'network',
                  from: 9,
                  events: []
                }
              }
            },
            {}
          );
        const previous = await read(19);
        const last = await read(20);
        expect(previous).toHaveLength(51);
        expect(last).toHaveLength(50);
        expect(previous[50].id).toBe(last[0].id);
        expect(last[49].id).toBe('site-2');
        expect(await read(21)).toEqual([]);
        expect(await read(Number.MAX_SAFE_INTEGER)).toEqual([]);
      }
    });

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
