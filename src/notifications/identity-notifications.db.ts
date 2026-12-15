import {
  recordWebSocketEvent,
  recordWebSocketEvents,
  withWebSocketMutation
} from '@/websocket-outbox/outbox.db';
import { artistArtworkNotificationVisibleSql } from './artist-artwork-submission.db';
import { DbPoolName } from '@/db-query.options';
import { optionalWaveReadAccessSql } from '@/waves/wave-read-access-sql';
import {
  ViewerGroupsCte,
  viewerGroupsCteSupported
} from '@/waves/viewer-groups-cte';
import { viewerGroupSets } from '@/waves/viewer-group-sets';
import { legacyGetView } from '@/competitions/legacy-competition-get-facade';
import { isActivated } from '@/api/push-notifications/push-notifications.service';
import { PushNotificationOutboxDb } from '@/notifications/push-notification-outbox.db';
import {
  IDENTITIES_TABLE,
  CONTENT_MODERATION_DROP_STATES_TABLE,
  CONTENT_MODERATION_PROFILE_BLOCKS_TABLE,
  DROPS_TABLE,
  IDENTITY_MUTES_TABLE,
  IDENTITY_NOTIFICATIONS_TABLE,
  WAVE_READER_METRICS_TABLE,
  WAVES_TABLE
} from '@/constants';
import {
  IDENTITY_NOTIFICATION_RELATED_DROP_ID_MAX_LENGTH,
  IdentityNotificationCause,
  IdentityNotificationEntity
} from '../entities/IIdentityNotification';
import { Logger } from '../logging';
import { numbers } from '../numbers';
import { RequestContext } from '../request.context';
import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService,
  SqlExecutor
} from '../sql-executor';
import { Time } from '../time';
import {
  identityMutesDb as defaultIdentityMutesDb,
  IdentityMutesDb
} from '@/api/identity-mutes/identity-mutes.db';
import {
  contentModerationDb as defaultContentModerationDb,
  ContentModerationDb
} from '@/content-moderation/content-moderation.db';
import { DropModerationStatus } from '@/entities/IContentModeration';
import {
  profilePreferencesDb as defaultProfilePreferencesDb,
  ProfilePreferencesDb
} from '@/profile-preferences/profile-preferences.db';
import { isNotificationEnabled } from '@/profile-preferences/profile-notification-policy';
import { DEFAULT_PROFILE_PREFERENCES } from '@/entities/IProfilePreferences';
import { anonymousNotificationActorSql } from '@/notifications/anonymous-notification-actor';

type SerializableNotificationInsertRow = Record<string, string | number | null>;

// Keep existing status-change notices out of both the feed and its unread count.
const COMPETITION_NOTIFICATION_VISIBILITY_SQL = `(
  n.cause <> '${IdentityNotificationCause.COMPETITION_LIFECYCLE}'
  OR JSON_UNQUOTE(JSON_EXTRACT(n.additional_data, '$.event_type')) IN (
    'COMPETITION_DECISION_COMPLETED'
  )
)`;

const IDENTITY_NOTIFICATION_INSERT_COLUMNS = [
  'identity_id',
  'additional_identity_id',
  'related_drop_id',
  'related_drop_part_no',
  'related_drop_2_id',
  'related_drop_2_part_no',
  'cause',
  'additional_data',
  'created_at',
  'visibility_group_id',
  'wave_id'
] as const;

type NotificationDropIds = Pick<
  NewIdentityNotification,
  'cause' | 'identity_id' | 'related_drop_id' | 'related_drop_2_id'
>;

const dropIdFits = (dropId: string | null | undefined): boolean =>
  dropId == null ||
  dropId.length <= IDENTITY_NOTIFICATION_RELATED_DROP_ID_MAX_LENGTH;

/**
 * Whether `related_drop_id` and `related_drop_2_id` can hold a notification's
 * drop ids. A drop made on the 6529 Network has its 66-character chain id as
 * its 6529.io id, which they can't hold yet.
 */
export function notificationDropIdsFit(
  notification: Pick<
    NewIdentityNotification,
    'related_drop_id' | 'related_drop_2_id'
  >
): boolean {
  return (
    dropIdFits(notification.related_drop_id) &&
    dropIdFits(notification.related_drop_2_id)
  );
}

/** The WARN for a notification left out, naming only the ids that don't fit. */
export function notificationLeftOutMessage(
  notification: NotificationDropIds
): string {
  const tooLong = [
    notification.related_drop_id,
    notification.related_drop_2_id
  ].filter((dropId) => !dropIdFits(dropId));
  const naming =
    tooLong.length === 1
      ? `drop ${tooLong[0]} is`
      : `drops ${tooLong.join(' and ')} are`;
  return `Notification ${notification.cause} to ${notification.identity_id} left out: ${naming} longer than ${IDENTITY_NOTIFICATION_RELATED_DROP_ID_MAX_LENGTH} characters`;
}

export class IdentityNotificationsDb extends LazyDbAccessCompatibleService {
  private readonly logger = Logger.get(IdentityNotificationsDb.name);

  constructor(
    dbSupplier: () => SqlExecutor,
    private readonly identityMutesDb: Pick<
      IdentityMutesDb,
      'filterMutedNotificationRows'
    > = defaultIdentityMutesDb,
    private readonly contentModerationDb: Pick<
      ContentModerationDb,
      'filterBlockedNotificationRows' | 'filterUnavailableDropNotificationRows'
    > = defaultContentModerationDb,
    private readonly profilePreferencesDb: Pick<
      ProfilePreferencesDb,
      'getMany'
    > = defaultProfilePreferencesDb
  ) {
    super(dbSupplier);
  }

  public async countMentionRecipients(
    identityIds: string[],
    authorId: string,
    connection?: ConnectionWrapper<any>
  ): Promise<number> {
    const rows = await this.filterNotificationRowsForWrite(
      Array.from(new Set(identityIds)).map((identityId) => ({
        identity_id: identityId,
        additional_identity_id: authorId,
        cause: IdentityNotificationCause.IDENTITY_MENTIONED,
        related_drop_id: null,
        related_drop_part_no: null,
        related_drop_2_id: null,
        related_drop_2_part_no: null,
        wave_id: null,
        visibility_group_id: null,
        additional_data: {}
      })),
      connection
    );
    return rows.length;
  }

  private isNotifierActivated() {
    return process.env.USER_NOTIFIER_ACTIVATED === 'true';
  }

  async insertNotification(
    notification: NewIdentityNotification,
    connection?: ConnectionWrapper<any>
  ): Promise<void> {
    if (!connection && this.isNotifierActivated()) {
      return this.db.executeNativeQueriesInTransaction((transaction) =>
        this.insertNotification(notification, transaction)
      );
    }
    if (this.isNotifierActivated()) {
      const [filteredNotification] = await this.filterNotificationRowsForWrite(
        [notification],
        connection
      );
      if (!filteredNotification) {
        return;
      }

      const notificationId = await this.insertNotificationRow(
        this.serializeNotificationInsertRow(
          filteredNotification,
          Time.currentMillis()
        ),
        connection
      );

      if (notificationId) {
        if (isActivated()) {
          await new PushNotificationOutboxDb(() => this.db).enqueue(
            notificationId,
            { connection }
          );
        }
      } else {
        this.logger.error('No notification id returned from insert');
      }
    }
  }

  async insertManyNotifications(
    notifications: NewIdentityNotification[],
    connection?: ConnectionWrapper<any>
  ): Promise<number[]> {
    if (!this.isNotifierActivated() || !notifications.length) {
      return [];
    }

    if (connection) {
      return this.insertManyNotificationsWithConnection(
        notifications,
        connection
      );
    }

    return this.executeNativeQueriesInTransaction((wrappedConnection) =>
      this.insertManyNotificationsWithConnection(
        notifications,
        wrappedConnection
      )
    );
  }

  private async insertManyNotificationsWithConnection(
    notifications: NewIdentityNotification[],
    connection: ConnectionWrapper<any>
  ): Promise<number[]> {
    const unmutedNotifications = await this.filterNotificationRowsForWrite(
      notifications,
      connection
    );
    const insertedIds: number[] = [];
    const chunkSize = 1000;
    for (let i = 0; i < unmutedNotifications.length; i += chunkSize) {
      const chunk = unmutedNotifications.slice(i, i + chunkSize);
      const createdAt = Time.currentMillis();
      const rows = chunk.map((notification) =>
        this.serializeNotificationInsertRow(notification, createdAt)
      );
      await this.db.bulkInsert(
        IDENTITY_NOTIFICATIONS_TABLE,
        rows,
        [...IDENTITY_NOTIFICATION_INSERT_COLUMNS],
        undefined,
        { connection }
      );
      const firstInsertId = await this.getLastInsertId(connection);
      const chunkIds = await this.findInsertedNotificationIds(
        rows,
        firstInsertId,
        connection
      );
      if (chunkIds.length !== rows.length) {
        this.logger.error(
          `Expected ${rows.length} inserted notification ids, found ${chunkIds.length}`
        );
      }
      insertedIds.push(...chunkIds);
    }

    const profileIds = Array.from(
      new Set(unmutedNotifications.map((n) => n.identity_id))
    );
    await recordWebSocketEvents(
      profileIds.map((profileId) => ({ type: 'identity', profileId })),
      { connection },
      this.db
    );
    return insertedIds;
  }

  private async filterMutedNotificationRowsForWrite<
    T extends {
      readonly identity_id: string;
      readonly additional_identity_id: string | null;
    }
  >(notifications: T[], connection?: ConnectionWrapper<any>): Promise<T[]> {
    try {
      return await this.identityMutesDb.filterMutedNotificationRows(
        notifications,
        connection,
        { allowPendingCompetitionEntry: true }
      );
    } catch (error) {
      this.logger.error(
        'Failed to filter muted notification rows; inserting unfiltered notifications',
        error
      );
      return notifications;
    }
  }

  /**
   * Leaves out, with a WARN each, the notifications naming a drop whose id
   * `related_drop_id` or `related_drop_2_id` can't hold: a drop made on the
   * 6529 Network, whose 6529.io id is its 66-character chain id. The write
   * they belong to (a reply, a quote, a reaction or a boost) still goes
   * through.
   */
  private withStorableDropIds<T extends NewIdentityNotification>(
    notifications: T[]
  ): T[] {
    return notifications.filter((notification) => {
      if (notificationDropIdsFit(notification)) {
        return true;
      }
      this.logger.warn(notificationLeftOutMessage(notification));
      return false;
    });
  }

  private async filterNotificationRowsForWrite<
    T extends NewIdentityNotification
  >(notifications: T[], connection?: ConnectionWrapper<any>): Promise<T[]> {
    const storable = this.withStorableDropIds(notifications);
    if (!storable.length) return [];
    const unmuted = await this.filterMutedNotificationRowsForWrite(
      storable,
      connection
    );
    if (!unmuted.length) return [];
    let available: T[];
    try {
      const unblocked =
        await this.contentModerationDb.filterBlockedNotificationRows(
          unmuted,
          connection,
          { allowPendingCompetitionEntry: true }
        );
      available =
        await this.contentModerationDb.filterUnavailableDropNotificationRows(
          unblocked,
          connection
        );
    } catch (error) {
      this.logger.error(
        'Failed to apply content moderation on notification write',
        error
      );
      throw error;
    }
    if (!available.length) return [];
    try {
      const preferences = await this.profilePreferencesDb.getMany(
        Array.from(
          new Set(available.map((notification) => notification.identity_id))
        ),
        connection
      );
      return available.filter((notification) =>
        isNotificationEnabled(
          notification.cause,
          preferences.get(notification.identity_id) ??
            DEFAULT_PROFILE_PREFERENCES
        )
      );
    } catch (error) {
      this.logger.error(
        'Failed to filter notification rows by profile preferences; inserting unfiltered notifications',
        error
      );
      return available;
    }
  }

  private serializeNotificationInsertRow(
    notification: NewIdentityNotification,
    createdAt: number
  ): SerializableNotificationInsertRow {
    return {
      identity_id: notification.identity_id,
      additional_identity_id: notification.additional_identity_id,
      related_drop_id: notification.related_drop_id,
      related_drop_part_no: notification.related_drop_part_no,
      related_drop_2_id: notification.related_drop_2_id,
      related_drop_2_part_no: notification.related_drop_2_part_no,
      cause: notification.cause,
      additional_data: JSON.stringify(notification.additional_data),
      created_at: createdAt,
      visibility_group_id: notification.visibility_group_id,
      wave_id: notification.wave_id
    };
  }

  private async insertNotificationRow(
    row: SerializableNotificationInsertRow,
    connection?: ConnectionWrapper<any>
  ): Promise<number | null> {
    return withWebSocketMutation(
      this.db,
      { connection },
      async ({ connection }) => {
        const mutationResult = await (async () => {
          const result = await this.db.execute(
            `
        insert into ${IDENTITY_NOTIFICATIONS_TABLE} (
          ${IDENTITY_NOTIFICATION_INSERT_COLUMNS.map((column) => `\`${column}\``).join(', ')}
        ) values (
          ${IDENTITY_NOTIFICATION_INSERT_COLUMNS.map((column) => `:${column}`).join(', ')}
        )
      `,
            row,
            connection ? { wrappedConnection: connection } : undefined
          );
          return this.extractInsertId(result);
        })();
        if (typeof row.identity_id !== 'string')
          throw new Error('Invalid notification identity');
        await recordWebSocketEvent(
          { type: 'identity', profileId: row.identity_id },
          { connection },
          this.db
        );
        return mutationResult;
      }
    );
  }

  private async findInsertedNotificationIds(
    rows: SerializableNotificationInsertRow[],
    firstInsertId: number,
    connection: ConnectionWrapper<any>
  ): Promise<number[]> {
    const params: Record<string, string | number | null> = {
      firstInsertId
    };
    const rowClauses = rows.map((row, rowIndex) => {
      const columnClauses = IDENTITY_NOTIFICATION_INSERT_COLUMNS.map(
        (column) => {
          const paramName = `${column}_${rowIndex}`;
          params[paramName] = row[column];
          if (column === 'additional_data') {
            return `\`${column}\` <=> CAST(:${paramName} AS JSON)`;
          }
          return `\`${column}\` <=> :${paramName}`;
        }
      );
      return `(${columnClauses.join(' AND ')})`;
    });

    const insertedRows = await this.db.execute<{ id: number }>(
      `
        select id
        from ${IDENTITY_NOTIFICATIONS_TABLE}
        where id >= :firstInsertId
          and (${rowClauses.join(' OR ')})
        order by id asc
      `,
      params,
      { wrappedConnection: connection }
    );
    return insertedRows.map((row) => Number(row.id));
  }

  private extractInsertId(result: any): number | null {
    const candidates = Array.isArray(result)
      ? [result[2], result[0]?.insertId, result[0]?.id]
      : [result?.insertId, result?.id];
    for (const candidate of candidates) {
      const parsed = Number(candidate);
      if (Number.isInteger(parsed) && parsed > 0) {
        return parsed;
      }
    }
    return null;
  }

  async updateNotificationReadAt(
    {
      id,
      identity_id,
      readAt
    }: { id: number; identity_id: string; readAt: number | null },
    connection?: ConnectionWrapper<any>
  ) {
    return withWebSocketMutation(
      this.db,
      { connection },
      async ({ connection }) => {
        const mutationResult = await (async () => {
          await this.db.execute(
            `
        update ${IDENTITY_NOTIFICATIONS_TABLE}
        set read_at = :read_at
        where 
          id = :id 
          and identity_id = :identity_id
      `,
            {
              id,
              identity_id,
              read_at: readAt
            },
            connection ? { wrappedConnection: connection } : undefined
          );
        })();
        await recordWebSocketEvent(
          { type: 'identity', profileId: identity_id },
          { connection },
          this.db
        );
        return mutationResult;
      }
    );
  }

  async markAllNotificationsAsRead(identity_id: string, ctx: RequestContext) {
    return withWebSocketMutation(this.db, ctx, async (ctx) => {
      const mutationResult = await (async () => {
        ctx.timer?.start(
          `${this.constructor.name}->markAllNotificationsAsRead`
        );
        await this.db.execute(
          `
        update ${IDENTITY_NOTIFICATIONS_TABLE}
        set read_at = :read_at
        where 
          identity_id = :identity_id
          and read_at is null
      `,
          {
            identity_id,
            read_at: Time.currentMillis()
          },
          { wrappedConnection: ctx.connection }
        );
        ctx.timer?.stop(`${this.constructor.name}->markAllNotificationsAsRead`);
      })();
      await recordWebSocketEvent(
        { type: 'identity', profileId: identity_id },
        ctx,
        this.db
      );
      return mutationResult;
    });
  }

  /** Marks the wave's unread notifications read; returns how many changed. */
  async markWaveNotificationsAsRead(
    waveId: string,
    identityId: string,
    ctx: RequestContext
  ): Promise<number> {
    return withWebSocketMutation(this.db, ctx, async (ctx) => {
      const mutationResult = await (async () => {
        ctx.timer?.start(
          `${this.constructor.name}->markWaveNotificationsAsRead`
        );
        const result = await this.db.execute(
          `
        update ${IDENTITY_NOTIFICATIONS_TABLE}
        set read_at = :read_at
        where 
          wave_id = :wave_id 
          and identity_id = :identity_id 
          and read_at is null
      `,
          {
            wave_id: waveId,
            identity_id: identityId,
            read_at: Time.currentMillis()
          },
          { wrappedConnection: ctx.connection }
        );
        ctx.timer?.stop(
          `${this.constructor.name}->markWaveNotificationsAsRead`
        );
        return this.db.getAffectedRows(result);
      })();
      await recordWebSocketEvent(
        { type: 'identity', profileId: identityId },
        ctx,
        this.db
      );
      return mutationResult;
    });
  }

  /**
   * Marks a wave's unread notifications read and returns how many changed.
   * A non-locking check first skips the UPDATE, and the next-key locks it
   * would take on this reader's notification range, when nothing is unread.
   * The count is advisory: two concurrent marks may split it. It only gates
   * the badge refresh and IDENTITY_NOTIFICATIONS_CHANGED.
   */
  async markUnreadWaveNotificationsAsRead(
    waveId: string,
    identityId: string,
    ctx: RequestContext
  ): Promise<number> {
    const timer = `${this.constructor.name}->markUnreadWaveNotificationsAsRead`;
    ctx.timer?.start(timer);
    try {
      const unread = await this.db.oneOrNull<{ found: number }>(
        `
          select 1 as found from ${IDENTITY_NOTIFICATIONS_TABLE}
          where wave_id = :wave_id
            and identity_id = :identity_id
            and read_at is null
          limit 1
        `,
        { wave_id: waveId, identity_id: identityId },
        ctx.connection
          ? { wrappedConnection: ctx.connection }
          : { forcePool: DbPoolName.WRITE }
      );
      if (!unread) return 0;
      const result = await this.db.execute(
        `
          update ${IDENTITY_NOTIFICATIONS_TABLE}
          set read_at = :read_at
          where wave_id = :wave_id
            and identity_id = :identity_id
            and read_at is null
        `,
        {
          wave_id: waveId,
          identity_id: identityId,
          read_at: Time.currentMillis()
        },
        { wrappedConnection: ctx.connection }
      );
      return this.db.getAffectedRows(result);
    } finally {
      ctx.timer?.stop(timer);
    }
  }

  /**
   * The viewer's groups as one shared table (see viewerGroupsCte), so a
   * notification read inlines them once instead of three times: the
   * notification's own visibility, its wave and the wave's parent. Undefined
   * without groups, or while the compared columns' collation differs.
   */
  private async sharedViewerGroups(
    groupIds: string[]
  ): Promise<ViewerGroupsCte | undefined> {
    if (!groupIds.length) return undefined;
    const supported = await viewerGroupsCteSupported(this.db, [
      IDENTITY_NOTIFICATIONS_TABLE,
      WAVES_TABLE,
      legacyGetView(WAVES_TABLE)
    ]);
    return supported
      ? viewerGroupSets.source(this.db, 'ntf_viewer_groups', groupIds)
      : undefined;
  }

  async findNotifications(
    param: {
      identity_id: string;
      id_less_than: number | null;
      limit: number;
      eligible_group_ids: string[];
      cause: string | null;
      cause_exclude: string | null;
      unread_only: boolean;
    },
    connection?: ConnectionWrapper<any>
  ): Promise<IdentityNotificationDeserialized[]> {
    const causes = param.cause?.split(',').map((it) => it.trim());
    const causesExclude = param.cause_exclude
      ?.split(',')
      .map((it) => it.trim());
    const groups = await this.sharedViewerGroups(param.eligible_group_ids);
    return this.db
      .execute<IdentityNotificationEntity>(
        `
        ${groups ? `WITH ${groups.cteSql}` : ''}
        SELECT n.* FROM ${IDENTITY_NOTIFICATIONS_TABLE} n
        LEFT JOIN ${WAVE_READER_METRICS_TABLE} r
          ON r.wave_id = n.wave_id
          AND r.reader_id = n.identity_id
        LEFT JOIN ${IDENTITY_MUTES_TABLE} m
          ON m.muter_id = n.identity_id
          AND m.muted_identity_id = n.additional_identity_id
        LEFT JOIN ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE} b
          ON b.blocker_profile_id = n.identity_id
          AND b.blocked_profile_id = n.additional_identity_id
        LEFT JOIN ${CONTENT_MODERATION_DROP_STATES_TABLE} d1
          ON d1.drop_id = n.related_drop_id
        LEFT JOIN ${CONTENT_MODERATION_DROP_STATES_TABLE} d2
          ON d2.drop_id = n.related_drop_2_id
        LEFT JOIN ${DROPS_TABLE} rd1
          ON rd1.id = n.related_drop_id
        LEFT JOIN ${DROPS_TABLE} rd2
          ON rd2.id = n.related_drop_2_id
        WHERE n.identity_id = :identity_id ${
          param.id_less_than === null ? `` : `AND n.id < :id_less_than`
        }
        AND (
          n.additional_identity_id IS NULL
          OR EXISTS (
            SELECT 1
            FROM ${IDENTITIES_TABLE} i
            WHERE i.profile_id = n.additional_identity_id
          )
        )
        AND (n.visibility_group_id IS NULL ${
          param.eligible_group_ids.length
            ? ` OR n.visibility_group_id IN (${groups?.setSql ?? ':eligible_group_ids'}) `
            : ``
        })
        AND ${optionalWaveReadAccessSql('n.wave_id', param.eligible_group_ids.length > 0, 'eligible_group_ids', groups?.setSql)}
        ${causes ? ` AND n.cause IN (:causes)` : ``}
        ${causesExclude ? ` AND n.cause NOT IN (:causesExclude)` : ``}
        ${param.unread_only ? ` AND n.read_at IS NULL` : ``}
        AND ${COMPETITION_NOTIFICATION_VISIBILITY_SQL}
        AND ${artistArtworkNotificationVisibleSql('n')}
        AND COALESCE(r.muted, FALSE) = FALSE
        AND (m.id IS NULL OR ${anonymousNotificationActorSql('n')})
        AND (b.id IS NULL OR ${anonymousNotificationActorSql('n')})
        AND (
          d1.status IS NULL
          OR d1.status = '${DropModerationStatus.VISIBLE}'
          OR rd1.author_id = n.identity_id
        )
        AND (
          d2.status IS NULL
          OR d2.status = '${DropModerationStatus.VISIBLE}'
          OR rd2.author_id = n.identity_id
        )
        ORDER BY n.id DESC LIMIT :limit
      `,
        { ...param, causes, causesExclude, ...groups?.params },
        connection ? { wrappedConnection: connection } : undefined
      )
      .then((results) =>
        results.map((it) => ({
          ...it,
          additional_data: JSON.parse(it.additional_data),
          related_drop_part_no: numbers.parseIntOrNull(
            it.related_drop_part_no?.toString()
          ),
          related_drop_2_part_no: numbers.parseIntOrNull(
            it.related_drop_2_part_no?.toString()
          ),
          created_at: parseInt(it.created_at.toString()),
          read_at: numbers.parseIntOrNull(it.read_at?.toString()),
          id: parseInt(it.id.toString())
        }))
      );
  }

  async countUnreadNotificationsForIdentity(
    identity_id: string,
    eligibleGroupIds: string[],
    connection?: ConnectionWrapper<any>,
    options?: {
      enabledCauses?: IdentityNotificationCause[];
      excludedCauses?: IdentityNotificationCause[];
      forcePool?: DbPoolName;
    }
  ): Promise<number> {
    const enabledCauses = options?.enabledCauses;
    const hasEnabledCauses =
      enabledCauses !== undefined && enabledCauses.length > 0;
    const causeClause = hasEnabledCauses
      ? ` AND n.cause IN (:enabledCauses)`
      : '';
    const excludedCauses = options?.excludedCauses;
    const hasExcludedCauses = !!excludedCauses?.length;
    const excludeCauseClause = hasExcludedCauses
      ? ` AND n.cause NOT IN (:excludedCauses)`
      : '';

    const queryParams: {
      identity_id: string;
      eligibleGroupIds: string[];
      enabledCauses?: IdentityNotificationCause[];
      excludedCauses?: IdentityNotificationCause[];
    } = {
      identity_id,
      eligibleGroupIds
    };
    if (hasEnabledCauses) {
      queryParams.enabledCauses = enabledCauses;
    }
    if (hasExcludedCauses) {
      queryParams.excludedCauses = excludedCauses;
    }

    const queryOptions = connection
      ? { wrappedConnection: connection }
      : undefined;
    const groups = await this.sharedViewerGroups(eligibleGroupIds);

    return this.db
      .oneOrNull<{ cnt: number }>(
        `
        ${groups ? `WITH ${groups.cteSql}` : ''}
        SELECT COUNT(*) AS cnt
        FROM ${IDENTITY_NOTIFICATIONS_TABLE} n
        LEFT JOIN ${WAVE_READER_METRICS_TABLE} r
          ON r.wave_id = n.wave_id
          AND r.reader_id = n.identity_id
        LEFT JOIN ${IDENTITY_MUTES_TABLE} m
          ON m.muter_id = n.identity_id
          AND m.muted_identity_id = n.additional_identity_id
        LEFT JOIN ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE} b
          ON b.blocker_profile_id = n.identity_id
          AND b.blocked_profile_id = n.additional_identity_id
        LEFT JOIN ${CONTENT_MODERATION_DROP_STATES_TABLE} d1
          ON d1.drop_id = n.related_drop_id
        LEFT JOIN ${CONTENT_MODERATION_DROP_STATES_TABLE} d2
          ON d2.drop_id = n.related_drop_2_id
        LEFT JOIN ${DROPS_TABLE} rd1
          ON rd1.id = n.related_drop_id
        LEFT JOIN ${DROPS_TABLE} rd2
          ON rd2.id = n.related_drop_2_id
        WHERE (
          (
            n.identity_id = :identity_id
            AND n.read_at IS NULL
            AND (n.visibility_group_id IS NULL ${
              eligibleGroupIds.length
                ? ` OR n.visibility_group_id IN (${groups?.setSql ?? ':eligibleGroupIds'}) `
                : ``
            })
            AND ${optionalWaveReadAccessSql('n.wave_id', eligibleGroupIds.length > 0, 'eligibleGroupIds', groups?.setSql)}
            AND COALESCE(r.muted, FALSE) = FALSE
            AND (m.id IS NULL OR ${anonymousNotificationActorSql('n')})
            AND (b.id IS NULL OR ${anonymousNotificationActorSql('n')})
            AND (
              d1.status IS NULL
              OR d1.status = '${DropModerationStatus.VISIBLE}'
              OR rd1.author_id = n.identity_id
            )
            AND (
              d2.status IS NULL
              OR d2.status = '${DropModerationStatus.VISIBLE}'
              OR rd2.author_id = n.identity_id
            )
          )
        )${causeClause}${excludeCauseClause}
        AND ${COMPETITION_NOTIFICATION_VISIBILITY_SQL}
        AND ${artistArtworkNotificationVisibleSql('n')}
      `,
        { ...queryParams, ...groups?.params },
        options?.forcePool
          ? { ...queryOptions, forcePool: options.forcePool }
          : queryOptions
      )
      .then((it) => it?.cnt ?? 0);
  }

  async updateIdentityIdsInNotifications(
    sourceIdentity: string,
    target: string,
    connectionHolder: ConnectionWrapper<any>
  ) {
    await this.db.execute(
      `update ${IDENTITY_NOTIFICATIONS_TABLE} set identity_id = :target where identity_id = :sourceIdentity`,
      { sourceIdentity, target },
      { wrappedConnection: connectionHolder }
    );
    await this.db.execute(
      `update ${IDENTITY_NOTIFICATIONS_TABLE} set additional_identity_id = :target where additional_identity_id = :sourceIdentity`,
      { sourceIdentity, target },
      { wrappedConnection: connectionHolder }
    );
  }

  async findIdentitiesNotifiedForDropCreation(
    waveId: string,
    dropId: string,
    connection?: ConnectionWrapper<any>
  ): Promise<string[]> {
    return this.db
      .execute<{
        identity_id: string;
      }>(
        `
          select distinct identity_id
          from ${IDENTITY_NOTIFICATIONS_TABLE}
          where wave_id = :waveId
            and related_drop_id = :dropId
            and cause in (:causes)
        `,
        {
          waveId,
          dropId,
          causes: [
            IdentityNotificationCause.DROP_REPLIED,
            IdentityNotificationCause.DROP_QUOTED,
            IdentityNotificationCause.IDENTITY_MENTIONED,
            IdentityNotificationCause.ALL_DROPS
          ]
        },
        { wrappedConnection: connection }
      )
      .then((it) => it.map((it) => it.identity_id));
  }
}

export type NewIdentityNotification = Omit<
  IdentityNotificationDeserialized,
  'id' | 'created_at' | 'read_at'
>;

export interface IdentityNotificationDeserialized extends Omit<
  IdentityNotificationEntity,
  'additional_data'
> {
  readonly additional_data: any;
}

export const identityNotificationsDb = new IdentityNotificationsDb(dbSupplier);
