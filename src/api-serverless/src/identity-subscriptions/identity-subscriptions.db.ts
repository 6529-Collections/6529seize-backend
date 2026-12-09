import { waveReadAccessSql } from '@/waves/wave-read-access-sql';
import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService
} from '../../../sql-executor';
import { IdentitySubscriptionEntity } from '../../../entities/IIdentitySubscription';
import {
  ActivityEventAction,
  ActivityEventTargetType
} from '../../../entities/IActivityEvent';
import { DropGroupMention } from '@/entities/IWaveGroupNotificationSubscription';
import {
  DROPS_TABLE,
  IDENTITIES_TABLE,
  IDENTITY_SUBSCRIPTIONS_TABLE,
  WAVE_METRICS_TABLE,
  WAVE_GROUP_NOTIFICATION_SUBSCRIPTIONS_TABLE,
  WAVE_READER_METRICS_TABLE,
  WAVES_TABLE
} from '@/constants';
import {
  IncomingIdentitySubscriptionsParams,
  OutgoingIdentitySubscriptionsParams
} from './identity-subscriptions.handlers';
import { Timer } from '../../../time';
import { RequestContext } from '@/request.context';
import {
  GroupMembershipSql,
  namespaceMembershipParams
} from '@/user-groups/user-groups.db';
import {
  chunkSqlInListValues,
  querySqlInListChunks,
  SQL_IN_LIST_CHUNK_BYTES
} from '@/db/sql-in-list-chunks';

const WAVE_SUBSCRIPTIONS_RESYNC_CHUNK = 200;

export type SubscriberEligibility = readonly GroupMembershipSql[] | null;

function subscriberEligibilitySql(eligibility: SubscriberEligibility): {
  clause: string;
  params: Record<string, unknown>;
} {
  if (eligibility === null) return { clause: 'and false', params: {} };
  const params: Record<string, unknown> = {};
  const clauses = eligibility.map((membership, index) => {
    const namespace = `follower_group_${index}`;
    const scoped = namespaceMembershipParams(membership, namespace);
    Object.assign(params, scoped.params);
    return `and exists (
      select 1 from (${scoped.sql}
        select profile_id from user_groups_view) ${namespace}
      where ${namespace}.profile_id = s.subscriber_id
    )`;
  });
  return { clause: clauses.join(' '), params };
}

function coerceDbBoolean(value: boolean | number | string | null): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return value !== 0;
  }
  if (typeof value === 'string') {
    const normalizedValue = value.trim().toLowerCase();
    return normalizedValue === '1' || normalizedValue === 'true';
  }
  return false;
}

export class IdentitySubscriptionsDb extends LazyDbAccessCompatibleService {
  async findWaveFollowerReadGroups(
    waveId: string,
    ctx: RequestContext
  ): Promise<string[] | null> {
    const timerKey = `${this.constructor.name}->findWaveFollowerReadGroups`;
    ctx.timer?.start(timerKey);
    try {
      const wave = await this.db.oneOrNull<{
        visibility_group_id: string | null;
        parent_visibility_group_id: string | null;
      }>(
        `select w.visibility_group_id,
                p.visibility_group_id as parent_visibility_group_id
         from ${WAVES_TABLE} w
         left join ${WAVES_TABLE} p on p.id = w.parent_wave_id
         where w.id = :waveId
           and (w.parent_wave_id is null
             or (p.id is not null and p.parent_wave_id is null))`,
        { waveId },
        ctx.connection ? { wrappedConnection: ctx.connection } : undefined
      );
      return wave
        ? Array.from(
            new Set(
              [
                wave.visibility_group_id,
                wave.parent_visibility_group_id
              ].filter((id): id is string => id !== null)
            )
          )
        : null;
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async addIdentitySubscription(
    identitySubscription: Omit<IdentitySubscriptionEntity, 'id'>,
    connection: ConnectionWrapper<any>,
    timer?: Timer
  ) {
    timer?.start('identitySubscriptionsDb->addIdentitySubscription');
    if (
      identitySubscription.target_type === ActivityEventTargetType.WAVE &&
      identitySubscription.target_action === ActivityEventAction.DROP_CREATED
    ) {
      const waveId = identitySubscription.target_id;
      await this.db.execute(
        `
        insert into ${WAVE_METRICS_TABLE} 
            (wave_id, drops_count, subscribers_count) 
        values (:waveId, 0, 1) 
        on duplicate key update subscribers_count = (subscribers_count + 1);
      `,
        { waveId },
        { wrappedConnection: connection }
      );
    }
    await this.db.execute(
      `
      insert into ${IDENTITY_SUBSCRIPTIONS_TABLE} (subscriber_id, target_id, target_type, target_action, wave_id, subscribed_to_all_drops)
      values (:subscriber_id, :target_id, :target_type, :target_action, :wave_id, :subscribed_to_all_drops)
    `,
      identitySubscription,
      {
        wrappedConnection: connection
      }
    );
    timer?.stop('identitySubscriptionsDb->addIdentitySubscription');
  }

  async findIdentitySubscriptionActionsOfTargets(
    param: {
      subscriber_id: string;
      target_ids: string[];
      target_type: ActivityEventTargetType;
    },
    connection?: ConnectionWrapper<any>
  ): Promise<Record<string, ActivityEventAction[]>> {
    if (!param.target_ids.length) {
      return {};
    }
    return this.db
      .execute<{ target_id: string; target_action: ActivityEventAction }>(
        `
      select target_id, target_action from ${IDENTITY_SUBSCRIPTIONS_TABLE} 
      where subscriber_id = :subscriber_id 
      and target_id in (:target_ids) and target_type = :target_type`,
        param,
        connection ? { wrappedConnection: connection } : undefined
      )
      .then((result) =>
        result.reduce(
          (acc, it) => {
            if (!acc[it.target_id]) {
              acc[it.target_id] = [];
            }
            acc[it.target_id].push(it.target_action);
            return acc;
          },
          {} as Record<string, ActivityEventAction[]>
        )
      );
  }

  async findIdentitySubscriptionActionsOfTarget(
    param: {
      subscriber_id: string;
      target_id: string;
      target_type: ActivityEventTargetType;
    },
    connection?: ConnectionWrapper<any>
  ): Promise<ActivityEventAction[]> {
    return this.db
      .execute<{ target_action: ActivityEventAction }>(
        `
      select target_action from ${IDENTITY_SUBSCRIPTIONS_TABLE} 
      where subscriber_id = :subscriber_id 
      and target_id = :target_id and target_type = :target_type`,
        param,
        connection ? { wrappedConnection: connection } : undefined
      )
      .then((it) => it.map((it) => it.target_action));
  }

  async deleteIdentitySubscription(
    param: {
      subscriber_id: string;
      target_type: ActivityEventTargetType;
      target_id: string;
      target_action: ActivityEventAction;
    },
    connection: ConnectionWrapper<any>
  ) {
    if (
      param.target_type === ActivityEventTargetType.WAVE &&
      param.target_action === ActivityEventAction.DROP_CREATED
    ) {
      const waveId = param.target_id;
      await this.db.execute(
        `
        insert into ${WAVE_METRICS_TABLE} 
            (wave_id, drops_count, subscribers_count) 
        values (:waveId, 0, 1) 
        on duplicate key update subscribers_count = (subscribers_count - 1);
      `,
        { waveId },
        { wrappedConnection: connection }
      );
    }
    await this.db.execute(
      `
      delete from ${IDENTITY_SUBSCRIPTIONS_TABLE}
      where subscriber_id = :subscriber_id
      and target_id = :target_id
      and target_type = :target_type
      and target_action = :target_action
    `,
      param,
      {
        wrappedConnection: connection
      }
    );
  }

  async findSubscriberIdsAndActionsForTarget(
    params: IncomingIdentitySubscriptionsParams,
    eligibility: SubscriberEligibility = [],
    ctx: RequestContext = {},
    excludedSubscriberId: string | null = null
  ): Promise<Record<string, ActivityEventAction[]>> {
    const filter = subscriberEligibilitySql(eligibility);
    return this.db
      .execute<{ id: string; actions: string }>(
        `
      with scr as (select s.subscriber_id as id, group_concat(distinct target_action) as actions,
                    max(i.level_raw) as level_raw
             from ${IDENTITY_SUBSCRIPTIONS_TABLE} s
             join ${IDENTITIES_TABLE} i on i.profile_id = s.subscriber_id
             where s.target_id = :target_id
               and s.target_type = :target_type
               ${filter.clause}
               ${excludedSubscriberId ? 'and s.subscriber_id <> :excludedSubscriberId' : ''}
             group by 1)
      select scr.id, scr.actions from scr
      order by scr.level_raw desc, scr.id asc
      limit :limit offset :offset
    `,
        {
          ...params,
          ...filter.params,
          excludedSubscriberId,
          offset: (params.page - 1) * params.page_size,
          limit: params.page_size
        },
        ctx.connection ? { wrappedConnection: ctx.connection } : undefined
      )
      .then((result) =>
        result.reduce(
          (acc, it) => {
            acc[it.id] = it.actions.split(',') as ActivityEventAction[];
            return acc;
          },
          {} as Record<string, ActivityEventAction[]>
        )
      );
  }

  async findTargetIdsAndActionsForTarget(
    params: OutgoingIdentitySubscriptionsParams,
    eligibleGroupIds: string[]
  ): Promise<Record<string, ActivityEventAction[]>> {
    return this.db
      .execute<{ id: string; actions: string }>(
        `
      with scr as (select s.target_id as id, group_concat(target_action) as actions
             from ${IDENTITY_SUBSCRIPTIONS_TABLE} s
             ${
               params.target_type === ActivityEventTargetType.WAVE
                 ? `join ${WAVES_TABLE} w on s.target_id = w.id and ${waveReadAccessSql('w', eligibleGroupIds.length > 0)}`
                 : ''
             }
          ${
            params.target_type === ActivityEventTargetType.DROP
              ? `join ${DROPS_TABLE} d on s.target_id = d.id
              join ${WAVES_TABLE} w on d.wave_id = w.id and ${waveReadAccessSql('w', eligibleGroupIds.length > 0)}`
              : ''
          }
             where s.subscriber_id = :subscriber_id
               and s.target_type = :target_type
             group by 1)
      select scr.* from scr
      order by scr.id desc
      limit :limit offset :offset
    `,
        {
          ...params,
          eligibleGroupIds,
          offset: (params.page - 1) * params.page_size,
          limit: params.page_size
        }
      )
      .then((result) =>
        result.reduce(
          (acc, it) => {
            acc[it.id] = it.actions.split(',') as ActivityEventAction[];
            return acc;
          },
          {} as Record<string, ActivityEventAction[]>
        )
      );
  }

  async countDistinctSubscriberIdsForTarget(
    params: Omit<IncomingIdentitySubscriptionsParams, 'page' | 'page_size'>,
    eligibility: SubscriberEligibility = [],
    ctx: RequestContext = {},
    excludedSubscriberId: string | null = null
  ): Promise<number> {
    const filter = subscriberEligibilitySql(eligibility);
    return this.db
      .oneOrNull<{
        cnt: number;
      }>(
        `select count(distinct s.subscriber_id) as cnt
         from ${IDENTITY_SUBSCRIPTIONS_TABLE} s
         join ${IDENTITIES_TABLE} i on i.profile_id = s.subscriber_id
         where s.target_id = :target_id and s.target_type = :target_type
         ${excludedSubscriberId ? 'and s.subscriber_id <> :excludedSubscriberId' : ''}
         ${filter.clause}`,
        { ...params, ...filter.params, excludedSubscriberId },
        ctx.connection ? { wrappedConnection: ctx.connection } : undefined
      )
      .then((it) => it?.cnt ?? 0);
  }

  async countTargetIdsAndActionsForTarget(
    params: OutgoingIdentitySubscriptionsParams,
    eligibleGroupIds: string[]
  ): Promise<number> {
    return this.db
      .oneOrNull<{ cnt: number }>(
        `select count(distinct s.target_id) as cnt from ${IDENTITY_SUBSCRIPTIONS_TABLE} s 
        ${
          params.target_type === ActivityEventTargetType.WAVE
            ? `join ${WAVES_TABLE} w on s.target_id = w.id and ${waveReadAccessSql('w', eligibleGroupIds.length > 0)}`
            : ''
        }
          ${
            params.target_type === ActivityEventTargetType.DROP
              ? `join ${DROPS_TABLE} d on s.target_id = d.id
              join ${WAVES_TABLE} w on d.wave_id = w.id and ${waveReadAccessSql('w', eligibleGroupIds.length > 0)}`
              : ''
          }
        where s.subscriber_id = :subscriber_id and s.target_type = :target_type`,
        {
          ...params,
          eligibleGroupIds,
          offset: (params.page - 1) * params.page_size,
          limit: params.page_size
        }
      )
      .then((result) => result?.cnt ?? 0);
  }

  async findWaveSubscribedAllSubscribers(
    waveId: string,
    connection: ConnectionWrapper<any>
  ) {
    return this.db
      .execute<{
        subscriber_id: string;
      }>(
        `select subscriber_id from ${IDENTITY_SUBSCRIPTIONS_TABLE}
         where target_id = :waveId
           and target_type = :target_type
           and target_action = :target_action
           and subscribed_to_all_drops = true`,
        {
          waveId,
          target_type: ActivityEventTargetType.WAVE,
          target_action: ActivityEventAction.DROP_CREATED
        },
        { wrappedConnection: connection }
      )
      .then((it) => it.map((it) => it.subscriber_id));
  }

  async findWaveFollowersEligibleForDropNotifications(
    {
      waveId,
      authorId,
      mentionedGroups
    }: {
      waveId: string;
      authorId: string;
      mentionedGroups: DropGroupMention[];
    },
    connection?: ConnectionWrapper<any>
  ): Promise<
    {
      identity_id: string;
      subscribed_to_all_drops: boolean;
      has_group_mention: boolean;
    }[]
  > {
    const hasMentionedGroups = mentionedGroups.length > 0;
    return this.db
      .execute<{
        identity_id: string;
        subscribed_to_all_drops: boolean | number | string | null;
        has_group_mention: boolean | number | string | null;
      }>(
        `
      select
        s.subscriber_id as identity_id,
        s.subscribed_to_all_drops as subscribed_to_all_drops,
        max(case when g.identity_id is null then false else true end) as has_group_mention
      from ${IDENTITY_SUBSCRIPTIONS_TABLE} s
      left join ${WAVE_READER_METRICS_TABLE} r
        on r.wave_id = s.target_id
       and r.reader_id = s.subscriber_id
      ${
        hasMentionedGroups
          ? `left join ${WAVE_GROUP_NOTIFICATION_SUBSCRIPTIONS_TABLE} g
               on g.identity_id = s.subscriber_id
              and g.wave_id = s.target_id
              and g.mentioned_group in (:mentionedGroups)`
          : `left join ${WAVE_GROUP_NOTIFICATION_SUBSCRIPTIONS_TABLE} g
               on 1 = 0`
      }
      where s.target_id = :waveId
        and s.target_type = :targetType
        and s.target_action = :targetAction
        and s.subscriber_id <> :authorId
        and coalesce(r.muted, false) = false
      group by s.subscriber_id, s.subscribed_to_all_drops
      `,
        {
          waveId,
          authorId,
          mentionedGroups,
          targetType: ActivityEventTargetType.WAVE,
          targetAction: ActivityEventAction.DROP_CREATED
        },
        { wrappedConnection: connection }
      )
      .then((rows) =>
        rows.map((row) => ({
          identity_id: row.identity_id,
          subscribed_to_all_drops: coerceDbBoolean(row.subscribed_to_all_drops),
          has_group_mention: coerceDbBoolean(row.has_group_mention)
        }))
      );
  }

  async findMutedWaveReaders(
    waveId: string,
    identityIds: string[],
    connection: ConnectionWrapper<any>
  ): Promise<string[]> {
    if (!identityIds.length) {
      return [];
    }
    return this.db
      .execute<{ reader_id: string }>(
        `select reader_id
         from ${WAVE_READER_METRICS_TABLE}
         where wave_id = :waveId
           and reader_id in (:identityIds)
           and muted = true`,
        { waveId, identityIds },
        { wrappedConnection: connection }
      )
      .then((rows) => rows.map((row) => row.reader_id));
  }

  async updateIdentityIdsInSubscriptions(
    sourceIdentity: string,
    target: string,
    connection: ConnectionWrapper<any>
  ) {
    // Step 1: Delete any rows that would conflict after changing subscriber_id
    await this.db.execute(
      `
      DELETE FROM ${IDENTITY_SUBSCRIPTIONS_TABLE}
      WHERE subscriber_id = :target
        AND target_id IN (
          SELECT target_id FROM (
            SELECT target_id FROM ${IDENTITY_SUBSCRIPTIONS_TABLE}
            WHERE subscriber_id = :sourceIdentity
          ) AS temp
        )
      `,
      { sourceIdentity, target },
      { wrappedConnection: connection }
    );

    // Step 2: Update subscriber_id from sourceIdentity → target
    await this.db.execute(
      `
      UPDATE ${IDENTITY_SUBSCRIPTIONS_TABLE}
      SET subscriber_id = :target
      WHERE subscriber_id = :sourceIdentity
      `,
      { sourceIdentity, target },
      { wrappedConnection: connection }
    );

    // Step 3: Delete any rows that would conflict after changing target_id (only where target_type = 'IDENTITY')
    await this.db.execute(
      `
      DELETE FROM ${IDENTITY_SUBSCRIPTIONS_TABLE}
      WHERE target_id = :target
        AND target_type = '${ActivityEventTargetType.IDENTITY}'
        AND subscriber_id IN (
          SELECT subscriber_id FROM (
            SELECT subscriber_id FROM ${IDENTITY_SUBSCRIPTIONS_TABLE}
            WHERE target_id = :sourceIdentity
              AND target_type = '${ActivityEventTargetType.IDENTITY}'
          ) AS temp
        )
      `,
      { sourceIdentity, target },
      { wrappedConnection: connection }
    );

    // Step 4: Update target_id from sourceIdentity → target (only where target_type = 'IDENTITY')
    await this.db.execute(
      `
      UPDATE ${IDENTITY_SUBSCRIPTIONS_TABLE}
      SET target_id = :target
      WHERE target_id = :sourceIdentity
        AND target_type = '${ActivityEventTargetType.IDENTITY}'
      `,
      { sourceIdentity, target },
      { wrappedConnection: connection }
    );
  }

  /** Waves any of these identities follows for new drops. */
  async findFollowedWaveIds(
    subscriberIds: string[],
    connection: ConnectionWrapper<any>
  ): Promise<string[]> {
    const rows = await querySqlInListChunks(
      subscriberIds,
      (ids) =>
        this.db.execute<{ wave_id: string }>(
          `
            select distinct target_id as wave_id
            from ${IDENTITY_SUBSCRIPTIONS_TABLE}
            where target_type = 'WAVE' and target_action = 'DROP_CREATED'
              and subscriber_id in (:ids)
          `,
          { ids },
          { wrappedConnection: connection }
        ),
      { sequential: true }
    );
    return Array.from(new Set(rows.map((row) => row.wave_id)));
  }

  /**
   * Recounts the subscribers of these waves only, so a profile merge locks
   * the merged profiles' waves rather than every wave_metrics row.
   */
  async resyncWaveSubscriptionsMetrics(
    waveIds: string[],
    connection?: ConnectionWrapper<any>
  ) {
    // The list appears twice in each statement.
    const chunks = chunkSqlInListValues(
      waveIds,
      SQL_IN_LIST_CHUNK_BYTES / 2,
      WAVE_SUBSCRIPTIONS_RESYNC_CHUNK
    );
    for (const ids of chunks) {
      await this.db.execute(
        `
          update ${WAVE_METRICS_TABLE}
          inner join (select target_id as wave_id, count(distinct subscriber_id) as followers_count
                      from ${IDENTITY_SUBSCRIPTIONS_TABLE}
                      where target_type = 'WAVE' and target_action = 'DROP_CREATED'
                        and target_id in (:ids)
                      group by 1) x on x.wave_id = ${WAVE_METRICS_TABLE}.wave_id
          set ${WAVE_METRICS_TABLE}.subscribers_count = x.followers_count
          where ${WAVE_METRICS_TABLE}.wave_id in (:ids)
            and ${WAVE_METRICS_TABLE}.subscribers_count <> x.followers_count
        `,
        { ids },
        { wrappedConnection: connection }
      );
    }
  }

  async getWaveSubscription(
    identityId: string,
    waveId: string,
    connection?: ConnectionWrapper<any>
  ): Promise<boolean> {
    return this.getWaveSubscriptionState(identityId, waveId, connection).then(
      (it) => it.subscribed_to_all_drops
    );
  }

  async getWaveSubscriptionState(
    identityId: string,
    waveId: string,
    connection?: ConnectionWrapper<any>
  ): Promise<{ is_following: boolean; subscribed_to_all_drops: boolean }> {
    return this.db
      .oneOrNull<{
        subscribed_to_all_drops: boolean | number | string | null;
      }>(
        `select subscribed_to_all_drops
         from ${IDENTITY_SUBSCRIPTIONS_TABLE}
         where subscriber_id = :identityId
           and target_id = :waveId
           and target_type = :target_type
           and target_action = :target_action`,
        {
          identityId,
          waveId,
          target_type: ActivityEventTargetType.WAVE,
          target_action: ActivityEventAction.DROP_CREATED
        },
        connection ? { wrappedConnection: connection } : undefined
      )
      .then((it) => ({
        is_following: it !== null,
        subscribed_to_all_drops: coerceDbBoolean(
          it?.subscribed_to_all_drops ?? false
        )
      }));
  }

  async subscribeToAllDrops(
    identityId: string,
    waveId: string,
    connection?: ConnectionWrapper<any>
  ) {
    await this.db.execute(
      `update ${IDENTITY_SUBSCRIPTIONS_TABLE}
       set subscribed_to_all_drops = true
       where subscriber_id = :identityId
         and target_id = :waveId
         and target_type = :target_type
         and target_action = :target_action`,
      {
        identityId,
        waveId,
        target_type: ActivityEventTargetType.WAVE,
        target_action: ActivityEventAction.DROP_CREATED
      },
      { wrappedConnection: connection }
    );
  }

  async unsubscribeFromAllDrops(
    identityId: string,
    waveId: string,
    connection?: ConnectionWrapper<any>
  ) {
    await this.db.execute(
      `update ${IDENTITY_SUBSCRIPTIONS_TABLE}
       set subscribed_to_all_drops = false
       where subscriber_id = :identityId
         and target_id = :waveId
         and target_type = :target_type
         and target_action = :target_action`,
      {
        identityId,
        waveId,
        target_type: ActivityEventTargetType.WAVE,
        target_action: ActivityEventAction.DROP_CREATED
      },
      { wrappedConnection: connection }
    );
  }
}

export const identitySubscriptionsDb = new IdentitySubscriptionsDb(dbSupplier);
