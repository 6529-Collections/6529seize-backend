import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService
} from '../sql-executor';
import { NewActivityEvent } from './new-activity-event';
import { ACTIVITY_EVENTS_TABLE } from '@/constants';
import { Time, Timer } from '../time';
import {
  ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH,
  ActivityEventAction,
  ActivityEventTargetType
} from '../entities/IActivityEvent';
import { RequestContext } from '../request.context';
import { Logger } from '@/logging';

const mysql = require('mysql2');

const ACTIVITY_EVENT_ACTIONS_BY_TYPE: Record<
  ActivityEventTargetType,
  ActivityEventAction[]
> = {
  [ActivityEventTargetType.IDENTITY]: [
    ActivityEventAction.WAVE_CREATED,
    ActivityEventAction.DROP_CREATED,
    ActivityEventAction.DROP_REPLIED
  ],
  [ActivityEventTargetType.WAVE]: [ActivityEventAction.DROP_CREATED],
  [ActivityEventTargetType.DROP]: [ActivityEventAction.DROP_REPLIED]
};

export class ActivityRecorder extends LazyDbAccessCompatibleService {
  private readonly logger = Logger.get(ActivityRecorder.name);

  async recordDropCreated(
    {
      drop_id,
      wave_id,
      creator_id,
      visibility_group_id,
      reply_to
    }: {
      drop_id: string;
      wave_id: string;
      creator_id: string;
      visibility_group_id: string | null;
      reply_to: {
        drop_id: string;
        part_id: number;
      } | null;
    },
    connection: ConnectionWrapper<any>,
    timer?: Timer
  ) {
    timer?.start('activityRecorder->recordDropCreated');
    const events: NewActivityEvent[] = [
      {
        target_id: creator_id,
        target_type: ActivityEventTargetType.IDENTITY,
        action: ActivityEventAction.DROP_CREATED,
        drop_id,
        data: { drop_id, wave_id },
        wave_id,
        visibility_group_id,
        action_author_id: creator_id
      }
    ];
    if (reply_to === null) {
      events.push({
        target_id: wave_id,
        target_type: ActivityEventTargetType.WAVE,
        action: ActivityEventAction.DROP_CREATED,
        drop_id,
        data: { drop_id, creator_id },
        wave_id,
        visibility_group_id,
        action_author_id: creator_id
      });
    } else {
      events.push({
        target_id: reply_to.drop_id,
        target_type: ActivityEventTargetType.DROP,
        action: ActivityEventAction.DROP_REPLIED,
        drop_id,
        data: {
          replier_id: creator_id,
          drop_part_id: reply_to.part_id,
          reply_id: drop_id
        },
        wave_id,
        visibility_group_id,
        action_author_id: creator_id
      });
    }
    await this.recordEvents(events, connection);
    timer?.stop('activityRecorder->recordDropCreated');
  }

  async recordWaveCreated(
    {
      wave_id,
      creator_id,
      visibility_group_id
    }: {
      wave_id: string;
      creator_id: string;
      visibility_group_id: string | null;
    },
    { timer, connection }: RequestContext
  ) {
    timer?.start('activityRecorder->recordWaveCreated');
    await this.recordEvent(
      {
        target_id: creator_id,
        target_type: ActivityEventTargetType.IDENTITY,
        action: ActivityEventAction.WAVE_CREATED,
        drop_id: null,
        data: { wave_id },
        wave_id,
        visibility_group_id,
        action_author_id: creator_id
      },
      connection
    );
    timer?.stop('activityRecorder->recordWaveCreated');
  }

  /**
   * Inserts the events. An event about a target whose id the column can't
   * hold (the chain id of a wave or drop made on the 6529 Network) is left
   * out, so the write it belongs to (a new drop) still goes through. Such a
   * target can't be followed until the columns are widened either, so no
   * follower misses the event.
   */
  async recordEvents(
    allEvents: NewActivityEvent[],
    connection?: ConnectionWrapper<any>
  ) {
    this.validateEvents(allEvents);
    const fits = (event: NewActivityEvent) =>
      event.target_id.length <= ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH;
    const events = allEvents.filter(fits);
    for (const event of allEvents.filter((it) => !fits(it))) {
      this.logger.warn(
        `Activity event of drop ${event.drop_id} left out: ${event.target_type} target ${event.target_id} is longer than ${ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH} characters`
      );
    }
    if (!events.length) {
      return;
    }
    const now = Time.currentMillis();
    const sql = `
        insert into ${ACTIVITY_EVENTS_TABLE} (
            target_id,
            target_type,
            action,
            drop_id,
            data,
            visibility_group_id,
            created_at,
            wave_id,
            action_author_id
        ) values ${events
          .map(
            (event) =>
              `(${mysql.escape(event.target_id)}, ${mysql.escape(
                event.target_type
              )}, ${mysql.escape(event.action)}, ${mysql.escape(
                event.drop_id
              )}, ${mysql.escape(JSON.stringify(event.data))}, ${mysql.escape(
                event.visibility_group_id
              )}, ${now}, ${mysql.escape(event.wave_id)}, ${mysql.escape(
                event.action_author_id
              )})`
          )
          .join(', ')}
    `;
    await this.db.execute(
      sql,
      undefined,
      connection ? { wrappedConnection: connection } : undefined
    );
  }

  async recordEvent(
    event: NewActivityEvent,
    connection?: ConnectionWrapper<any>
  ) {
    await this.recordEvents([event], connection);
  }

  private validateEvents(events: NewActivityEvent[]) {
    const invalidEvent = events.find(
      (event) =>
        ACTIVITY_EVENT_ACTIONS_BY_TYPE[event.target_type].indexOf(
          event.action
        ) === -1
    );
    if (invalidEvent) {
      throw new Error(
        `Invalid event action ${invalidEvent.action} for target type ${invalidEvent.target_type}`
      );
    }
  }
}

export const activityRecorder = new ActivityRecorder(dbSupplier);
