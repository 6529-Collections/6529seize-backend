import 'reflect-metadata';
import {
  ACTIVITY_EVENTS_TABLE,
  IDENTITY_NOTIFICATIONS_TABLE,
  IDENTITY_SUBSCRIPTIONS_TABLE
} from '@/constants';
import {
  ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH,
  ActivityEventTargetType
} from '@/entities/IActivityEvent';
import { IDENTITY_NOTIFICATION_RELATED_DROP_ID_MAX_LENGTH } from '@/entities/IIdentityNotification';
import { IDENTITY_SUBSCRIPTION_TARGET_ID_MAX_LENGTH } from '@/entities/IIdentitySubscription';
import { Logger } from '@/logging';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { ActivityRecorder, activityRecorder } from './activity.recorder';

/** A wave made on the 6529 Network: its 6529.io id is its chain id. */
const CHAIN_WAVE = `0x${'ab'.repeat(32)}`;
const DROP = '0c9a3a52-55d4-4b0e-8a39-2c5c1d2f7b10';

describeWithSeed(
  'activity and subscriptions for a wave made on the 6529 Network',
  [
    { table: ACTIVITY_EVENTS_TABLE, rows: [] },
    { table: IDENTITY_NOTIFICATIONS_TABLE, rows: [] },
    { table: IDENTITY_SUBSCRIPTIONS_TABLE, rows: [] }
  ],
  () => {
    beforeEach(() => {
      jest
        .spyOn(Logger.get(ActivityRecorder.name), 'warn')
        .mockImplementation(() => undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    it('stores a drop posted in it, with the author event and the wave event', async () => {
      await sqlExecutor.executeNativeQueriesInTransaction((connection) =>
        activityRecorder.recordDropCreated(
          {
            drop_id: DROP,
            wave_id: CHAIN_WAVE,
            creator_id: 'alice',
            visibility_group_id: null,
            reply_to: null
          },
          connection
        )
      );
      const rows = await sqlExecutor.execute<{
        target_id: string;
        target_type: string;
        wave_id: string;
      }>(
        `select target_id, target_type, wave_id from ${ACTIVITY_EVENTS_TABLE}
         where drop_id = :drop order by id`,
        { drop: DROP }
      );
      expect(rows).toEqual([
        {
          target_id: 'alice',
          target_type: ActivityEventTargetType.IDENTITY,
          wave_id: CHAIN_WAVE
        },
        {
          target_id: CHAIN_WAVE,
          target_type: ActivityEventTargetType.WAVE,
          wave_id: CHAIN_WAVE
        }
      ]);
    });

    it("refuses a target id longer than the entities' limits, as the code assumes", async () => {
      const tooLongForEvents = 'x'.repeat(
        ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH + 1
      );
      await expect(
        sqlExecutor.execute(
          `insert into ${ACTIVITY_EVENTS_TABLE}
             (target_id, target_type, action, drop_id, data, created_at, wave_id)
           values (:target, 'WAVE', 'DROP_CREATED', :drop, '{}', 1, :wave)`,
          { target: tooLongForEvents, drop: DROP, wave: CHAIN_WAVE }
        )
      ).rejects.toThrow(/too long|ER_DATA_TOO_LONG/i);

      const tooLongForFollows = 'x'.repeat(
        IDENTITY_SUBSCRIPTION_TARGET_ID_MAX_LENGTH + 1
      );
      await expect(
        sqlExecutor.execute(
          `insert into ${IDENTITY_SUBSCRIPTIONS_TABLE}
             (subscriber_id, target_id, target_type, target_action, wave_id)
           values ('alice', :target, 'WAVE', 'DROP_CREATED', :wave)`,
          { target: tooLongForFollows, wave: CHAIN_WAVE }
        )
      ).rejects.toThrow(/too long|ER_DATA_TOO_LONG/i);

      const tooLongForNotifications = 'x'.repeat(
        IDENTITY_NOTIFICATION_RELATED_DROP_ID_MAX_LENGTH + 1
      );
      await expect(
        sqlExecutor.execute(
          `insert into ${IDENTITY_NOTIFICATIONS_TABLE}
             (identity_id, related_drop_id, related_drop_2_id, cause,
              additional_data, created_at)
           values ('alice', :drop, :replied, 'DROP_REPLIED', '{}', 1)`,
          { drop: DROP, replied: tooLongForNotifications }
        )
      ).rejects.toThrow(/too long|ER_DATA_TOO_LONG/i);
    });

    it('lets a person join it and leave it: the subscription row holds its id', async () => {
      await sqlExecutor.execute(
        `insert into ${IDENTITY_SUBSCRIPTIONS_TABLE}
           (subscriber_id, target_id, target_type, target_action, wave_id)
         values ('alice', :wave, 'WAVE', 'DROP_CREATED', :wave)`,
        { wave: CHAIN_WAVE }
      );
      const joined = () =>
        sqlExecutor.execute(
          `select target_id from ${IDENTITY_SUBSCRIPTIONS_TABLE}
           where subscriber_id = 'alice'`
        );
      await expect(joined()).resolves.toEqual([{ target_id: CHAIN_WAVE }]);

      await sqlExecutor.execute(
        `delete from ${IDENTITY_SUBSCRIPTIONS_TABLE}
         where subscriber_id = :s and target_id = :t`,
        { s: 'alice', t: CHAIN_WAVE }
      );
      await expect(joined()).resolves.toEqual([]);
    });
  }
);
