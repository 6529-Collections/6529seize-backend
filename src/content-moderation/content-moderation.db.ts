import { recordWebSocketEvent } from '@/websocket-outbox/outbox.db';
import { afterCommitAwaited } from '@/db/after-commit';
import {
  ADDRESS_CONSOLIDATION_KEY,
  DEVICE_GRANTS_TABLE,
  IDENTITIES_TABLE,
  WALLET_AUTH_SESSIONS_TABLE,
  WALLET_CONNECTION_SHARES_TABLE,
  WS_CONNECTIONS_TABLE,
  WS_NOTIFICATION_SUBSCRIPTIONS_TABLE,
  ATTACHMENTS_TABLE,
  CONTENT_MODERATION_AUDIT_LOG_TABLE,
  CONTENT_MODERATION_DROP_STATES_TABLE,
  CONTENT_MODERATION_HIDDEN_DROPS_TABLE,
  CONTENT_MODERATION_PRE_PUBLICATION_CHECKS_TABLE,
  CONTENT_MODERATION_PROFILE_BLOCKS_TABLE,
  CONTENT_MODERATION_PROFILE_STATES_TABLE,
  CONTENT_MODERATION_REPORTS_TABLE,
  CONTENT_MODERATION_ROLES_TABLE,
  COMPETITIONS_TABLE,
  COMPETITION_ENTRIES_TABLE,
  DROPS_PARTS_TABLE,
  DROPS_TABLE,
  DROP_ATTACHMENTS_TABLE,
  DROP_MEDIA_TABLE,
  IDENTITY_SUBSCRIPTIONS_TABLE,
  PROFILES_TABLE,
  WAVES_TABLE
} from '@/constants';
import {
  ContentModerationRecommendation,
  ContentReportReason,
  ContentReportStatus,
  DropModerationStatus,
  ModeratedProfileStatus,
  PrePublicationCheckOutcome
} from '@/entities/IContentModeration';
import { BadRequestException, NotFoundException } from '@/exceptions';
import { RequestContext } from '@/request.context';
import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService
} from '@/sql-executor';
import { Time } from '@/time';
import { randomUUID } from 'node:crypto';
import { env } from '@/env';
import { ActivityEventTargetType } from '@/entities/IActivityEvent';
import type { ApiContentModerationBlockActivityItemActionEnum } from '@/api/generated/models/ApiContentModerationBlockActivityItem';
import { anonymousCompetitionEntrySql } from '@/competitions/competition-anonymity';
import { DbPoolName } from '@/db-query.options';
import {
  querySqlInListChunks,
  SQL_IN_LIST_CHUNK_BYTES,
  sqlInListBytes
} from '@/db/sql-in-list-chunks';
import {
  anonymousNotificationActorDropId,
  findAnonymousNotificationActorPairs,
  NotificationActorWriteOptions
} from '@/notifications/anonymous-notification-actor';
import { invalidateWaveUnreadCacheForReaderAfterCommit } from '@/api/waves/wave-unread-cache';

const REPORT_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const DEFAULT_REPORTS_PER_HOUR = 100;

export interface DropViewerModerationContext {
  readonly author_blocked: boolean;
  readonly drop_hidden: boolean;
  readonly report_status?: ContentReportStatus;
}

export interface DropModerationContext {
  readonly status: DropModerationStatus;
  readonly can_view: boolean;
}

export interface ContentModerationPresentation {
  readonly viewer: DropViewerModerationContext;
  readonly moderation: DropModerationContext;
}

export interface ModerationReportRow {
  readonly id: string;
  readonly drop_id: string;
  readonly reporter_profile_id: string;
  readonly author_profile_id: string;
  readonly reason: ContentReportReason;
  readonly notes: string | null;
  readonly content_snapshot: Record<string, unknown>;
  readonly status: ContentReportStatus;
  readonly ai_recommendation: ContentModerationRecommendation | null;
  readonly ai_category: string | null;
  readonly ai_confidence: number | null;
  readonly ai_rationale: string | null;
  readonly ai_evidence: unknown[] | null;
  readonly ai_policy_version: string | null;
  readonly ai_assessed_at: number | null;
  readonly created_at: number;
  readonly resolved_by_profile_id: string | null;
  readonly resolution_reason: string | null;
  readonly resolved_at: number | null;
}

type ModerationQueueReportRow = ModerationReportRow & {
  readonly drop_deleted: number;
  readonly author_handle: string | null;
  readonly author_pfp: string | null;
  readonly reporter_handle: string | null;
  readonly reporter_pfp: string | null;
  readonly author_status: ModeratedProfileStatus;
  readonly recommendation_rank: number;
  readonly sort_timestamp: number;
};

export type ModerationQueueItemRow = ModerationReportRow & {
  readonly drop_deleted: boolean;
  readonly author_handle: string | null;
  readonly author_pfp: string | null;
  readonly reporter_handle: string | null;
  readonly reporter_pfp: string | null;
  readonly author_status: ModeratedProfileStatus;
  readonly report_count: number;
  readonly cursor: string;
};

export interface UserModerationReportRow {
  readonly id: string;
  readonly drop_id: string;
  readonly author_profile_id: string;
  readonly author_handle: string | null;
  readonly author_pfp: string | null;
  readonly reason: ContentReportReason;
  readonly notes: string | null;
  readonly status: ContentReportStatus;
  readonly created_at: number;
  readonly resolved_at: number | null;
  readonly drop_status: DropModerationStatus;
  readonly reported_content: ReporterVisibleContentSnapshot;
  readonly cursor: string;
}

interface BlockActivityCursor {
  readonly createdAt: number;
  readonly auditId: string;
}

interface BlockActivityDbRow {
  readonly id: string;
  readonly action: ApiContentModerationBlockActivityItemActionEnum;
  readonly blocker_profile_id: string;
  readonly blocker_handle: string | null;
  readonly blocker_pfp: string | null;
  readonly blocked_profile_id: string;
  readonly blocked_handle: string | null;
  readonly blocked_pfp: string | null;
  readonly created_at: number;
}

export interface BlockActivityItemRow extends BlockActivityDbRow {
  readonly cursor: string;
}

export interface ReporterVisibleContentSnapshot {
  readonly wave_id: string | null;
  readonly wave_name: string | null;
  readonly wave_picture: string | null;
  readonly wave_is_direct_message: boolean;
  readonly title: string | null;
  readonly parts: ReporterVisibleContentPart[];
}

export interface ReporterVisibleContentPart {
  readonly part_no: number;
  readonly content: string | null;
  readonly media: Array<{
    readonly url: string;
    readonly mime_type: string;
  }>;
  readonly attachments: Array<{
    readonly original_file_name: string;
    readonly kind: string;
    readonly declared_mime: string;
    readonly detected_mime: string | null;
    readonly size_bytes: number | null;
    readonly ipfs_url: string | null;
  }>;
}

type UserModerationReportDbRow = Omit<
  UserModerationReportRow,
  'cursor' | 'reported_content'
> & {
  readonly content_snapshot: Record<string, unknown> | string;
  readonly wave_name: string | null;
  readonly wave_picture: string | null;
  readonly wave_is_direct_message: boolean | number;
};

type ModerationQueueCursor = {
  readonly recommendationRank: number;
  readonly createdAt: number;
  readonly reportId: string;
};

type UserModerationReportCursor = {
  readonly createdAt: number;
  readonly reportId: string;
};

export type ModerationReportsView = 'OPEN' | 'RESOLVED';

export interface ModeratedProfileListItem {
  readonly profile_id: string;
  readonly handle: string | null;
  readonly pfp: string | null;
  readonly status: ModeratedProfileStatus;
  readonly updated_by_profile_id: string;
  readonly reason: string | null;
  readonly updated_at: number;
  readonly cursor: string;
}

export interface ContentModerationCounts {
  readonly open_report_count: number;
  readonly resolved_report_count: number;
  readonly suspended_profile_count: number;
}

export interface AiModerationAssessment {
  readonly recommendation: ContentModerationRecommendation;
  readonly category: string;
  readonly confidence: number;
  readonly rationale: string;
  readonly evidence: unknown[];
  readonly policyVersion: string;
}

export interface PrePublicationCheckRecord {
  readonly itemId?: string | null;
  readonly dropId: string;
  readonly authorProfileId: string;
  readonly operation: 'CREATE' | 'UPDATE';
  readonly deterministicGateVersion: string;
  readonly contentFingerprint: string;
  readonly deterministicSignal: string | null;
  readonly outcome: PrePublicationCheckOutcome;
  readonly evaluatorVersion: string | null;
  readonly evaluatorResult: Record<string, unknown> | null;
}

function getInsertIdFromWriteResult(result: unknown): number {
  if (result != null && typeof result === 'object' && 'insertId' in result) {
    return Number((result as { insertId?: unknown }).insertId ?? 0);
  }
  if (!Array.isArray(result)) {
    return 0;
  }
  const third = result[2] as unknown;
  return typeof third === 'number' ? third : 0;
}

export class ContentModerationDb extends LazyDbAccessCompatibleService {
  async blockProfile(
    blockerProfileId: string,
    blockedProfileId: string,
    ctx: RequestContext
  ): Promise<void> {
    if (blockerProfileId === blockedProfileId) {
      throw new BadRequestException(`You can't block your own profile`);
    }
    await this.withTransaction(ctx.connection, async (connection) => {
      await this.assertProfileExists(blockedProfileId, connection);
      const insertResult = await this.db.execute(
        `
          insert into ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE} (
            blocker_profile_id,
            blocked_profile_id,
            created_at
          ) values (
            :blockerProfileId,
            :blockedProfileId,
            :createdAt
          )
          on duplicate key update created_at = created_at
        `,
        {
          blockerProfileId,
          blockedProfileId,
          createdAt: Time.currentMillis()
        },
        this.connectionOptions(connection)
      );
      // The unique block relationship makes concurrent duplicate requests a
      // no-op update. Only the connection that inserted the row records the
      // transition; insertId remains zero for the no-op even when the MySQL
      // connection's FOUND_ROWS flag reports one affected row.
      const transitionedToBlocked =
        getInsertIdFromWriteResult(insertResult) > 0;
      await this.db.execute(
        `
          delete from ${IDENTITY_SUBSCRIPTIONS_TABLE}
          where subscriber_id = :blockerProfileId
            and target_id = :blockedProfileId
            and target_type = :targetType
        `,
        {
          blockerProfileId,
          blockedProfileId,
          targetType: ActivityEventTargetType.IDENTITY
        },
        this.connectionOptions(connection)
      );
      if (transitionedToBlocked) {
        await this.insertAudit(
          {
            actorProfileId: blockerProfileId,
            action: 'PROFILE_BLOCKED',
            targetProfileId: blockedProfileId,
            previousState: 'UNBLOCKED',
            newState: 'BLOCKED'
          },
          connection
        );
        // The blocked author's drops leave the blocker's unread counts in
        // every wave.
        await invalidateWaveUnreadCacheForReaderAfterCommit(
          blockerProfileId,
          connection
        );
      }
    });
  }

  async isProfileBlocked(
    blockerProfileId: string,
    blockedProfileId: string,
    connection?: ConnectionWrapper<any>
  ): Promise<boolean> {
    const row = await this.db.oneOrNull<{ id: string }>(
      `
        select id
        from ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE}
        where blocker_profile_id = :blockerProfileId
          and blocked_profile_id = :blockedProfileId
      `,
      { blockerProfileId, blockedProfileId },
      this.connectionOptions(connection)
    );
    return row !== null;
  }

  async unblockProfile(
    blockerProfileId: string,
    blockedProfileId: string,
    ctx: RequestContext
  ): Promise<void> {
    await this.withTransaction(ctx.connection, async (connection) => {
      const deleteResult = await this.db.execute(
        `
        delete from ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE}
        where blocker_profile_id = :blockerProfileId
          and blocked_profile_id = :blockedProfileId
      `,
        { blockerProfileId, blockedProfileId },
        this.connectionOptions(connection)
      );
      if (this.db.getAffectedRows(deleteResult) > 0) {
        await this.insertAudit(
          {
            actorProfileId: blockerProfileId,
            action: 'PROFILE_UNBLOCKED',
            targetProfileId: blockedProfileId,
            previousState: 'BLOCKED',
            newState: 'UNBLOCKED'
          },
          connection
        );
        await invalidateWaveUnreadCacheForReaderAfterCommit(
          blockerProfileId,
          connection
        );
      }
    });
  }

  async listBlockedProfiles(
    blockerProfileId: string,
    connection?: ConnectionWrapper<any>
  ): Promise<
    Array<{
      profile_id: string;
      handle: string | null;
      pfp: string | null;
      blocked_at: number;
    }>
  > {
    return await this.db.execute(
      `
        select
          b.blocked_profile_id as profile_id,
          p.handle,
          p.pfp_url as pfp,
          b.created_at as blocked_at
        from ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE} b
        left join ${PROFILES_TABLE} p on p.external_id = b.blocked_profile_id
        where b.blocker_profile_id = :blockerProfileId
        order by b.created_at desc
      `,
      { blockerProfileId },
      this.connectionOptions(connection)
    );
  }

  async getBlockActivity(
    {
      limit,
      before,
      include_unblocks = false
    }: {
      readonly limit: number;
      readonly before?: string | null;
      readonly include_unblocks?: boolean;
    },
    connection?: ConnectionWrapper<any>
  ): Promise<BlockActivityItemRow[]> {
    const cursor = before ? this.decodeBlockActivityCursor(before) : null;
    const rows = await this.db.execute<BlockActivityDbRow>(
      `
        select
          audit.id,
          audit.action,
          audit.actor_profile_id as blocker_profile_id,
          blocker.handle as blocker_handle,
          blocker.pfp_url as blocker_pfp,
          audit.target_profile_id as blocked_profile_id,
          blocked.handle as blocked_handle,
          blocked.pfp_url as blocked_pfp,
          audit.created_at
        from ${CONTENT_MODERATION_AUDIT_LOG_TABLE} audit
        left join ${PROFILES_TABLE} blocker
          on blocker.external_id = audit.actor_profile_id
        left join ${PROFILES_TABLE} blocked
          on blocked.external_id = audit.target_profile_id
        where (
            (
              audit.action = 'PROFILE_BLOCKED'
              and audit.previous_state = 'UNBLOCKED'
              and audit.new_state = 'BLOCKED'
            )
            or (
              :includeUnblocks = true
              and audit.action = 'PROFILE_UNBLOCKED'
              and audit.previous_state = 'BLOCKED'
              and audit.new_state = 'UNBLOCKED'
            )
          )
          and audit.actor_profile_id is not null
          and audit.target_profile_id is not null
          and (
            :beforeCreatedAt is null
            or audit.created_at < :beforeCreatedAt
            or (
              audit.created_at = :beforeCreatedAt
              and audit.id < cast(:beforeAuditId as unsigned)
            )
          )
        order by audit.created_at desc, audit.id desc
        limit :limit
      `,
      {
        limit,
        includeUnblocks: include_unblocks,
        beforeCreatedAt: cursor?.createdAt ?? null,
        beforeAuditId: cursor?.auditId ?? null
      },
      this.connectionOptions(connection)
    );
    return rows.map((row) => ({
      ...row,
      created_at: Number(row.created_at),
      cursor: this.encodeBlockActivityCursor({
        createdAt: Number(row.created_at),
        auditId: row.id
      })
    }));
  }

  async hideDrop(
    profileId: string,
    dropId: string,
    ctx: RequestContext
  ): Promise<void> {
    await this.withTransaction(ctx.connection, async (connection) => {
      await this.assertDropExists(dropId, connection);
      const existing = await this.db.oneOrNull<{ id: string }>(
        `
        select id
        from ${CONTENT_MODERATION_HIDDEN_DROPS_TABLE}
        where profile_id = :profileId
          and drop_id = :dropId
      `,
        { profileId, dropId },
        this.connectionOptions(connection)
      );
      await this.db.execute(
        `
        insert into ${CONTENT_MODERATION_HIDDEN_DROPS_TABLE} (
          profile_id,
          drop_id,
          created_at
        ) values (
          :profileId,
          :dropId,
          :createdAt
        )
        on duplicate key update created_at = values(created_at)
      `,
        { profileId, dropId, createdAt: Time.currentMillis() },
        this.connectionOptions(connection)
      );
      await this.insertAudit(
        {
          actorProfileId: profileId,
          action: 'DROP_HIDDEN',
          targetDropId: dropId,
          previousState: existing ? 'HIDDEN' : 'SHOWN',
          newState: 'HIDDEN'
        },
        connection
      );
    });
  }

  async unhideDrop(
    profileId: string,
    dropId: string,
    ctx: RequestContext
  ): Promise<void> {
    await this.withTransaction(ctx.connection, async (connection) => {
      const existing = await this.db.oneOrNull<{ id: string }>(
        `
        select id
        from ${CONTENT_MODERATION_HIDDEN_DROPS_TABLE}
        where profile_id = :profileId
          and drop_id = :dropId
      `,
        { profileId, dropId },
        this.connectionOptions(connection)
      );
      await this.db.execute(
        `
        delete from ${CONTENT_MODERATION_HIDDEN_DROPS_TABLE}
        where profile_id = :profileId
          and drop_id = :dropId
      `,
        { profileId, dropId },
        this.connectionOptions(connection)
      );
      await this.insertAudit(
        {
          actorProfileId: profileId,
          action: 'DROP_UNHIDDEN',
          targetDropId: dropId,
          previousState: existing ? 'HIDDEN' : 'SHOWN',
          newState: 'SHOWN'
        },
        connection
      );
    });
  }

  async getPresentations(
    drops: ReadonlyArray<{ id: string; author_id: string }>,
    viewerProfileId: string | null,
    connection?: ConnectionWrapper<any>
  ): Promise<Record<string, ContentModerationPresentation>> {
    if (!drops.length) {
      return {};
    }
    const dropIds = Array.from(new Set(drops.map((drop) => drop.id)));
    const authorIds = Array.from(new Set(drops.map((drop) => drop.author_id)));
    const options = this.connectionOptions(connection);
    // Every row below belongs to one listed drop or author, so chunked reads
    // return exactly the single-statement rows. Report rows keep their
    // newest-first order per drop because a drop never spans two chunks.
    const [stateRows, blockedRows, hiddenRows, reportRows] = await Promise.all([
      this.inListChunks(dropIds, connection, (chunk) =>
        this.db.execute<{ drop_id: string; status: DropModerationStatus }>(
          `
            select drop_id, status
            from ${CONTENT_MODERATION_DROP_STATES_TABLE}
            where drop_id in (:dropIds)
          `,
          { dropIds: chunk },
          options
        )
      ),
      viewerProfileId
        ? this.inListChunks(authorIds, connection, (chunk) =>
            this.db.execute<{ blocked_profile_id: string }>(
              `
                select blocked_profile_id
                from ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE}
                where blocker_profile_id = :viewerProfileId
                  and blocked_profile_id in (:authorIds)
              `,
              { viewerProfileId, authorIds: chunk },
              options
            )
          )
        : Promise.resolve([]),
      viewerProfileId
        ? this.inListChunks(dropIds, connection, (chunk) =>
            this.db.execute<{ drop_id: string }>(
              `
                select drop_id
                from ${CONTENT_MODERATION_HIDDEN_DROPS_TABLE}
                where profile_id = :viewerProfileId
                  and drop_id in (:dropIds)
              `,
              { viewerProfileId, dropIds: chunk },
              options
            )
          )
        : Promise.resolve([]),
      viewerProfileId
        ? this.inListChunks(dropIds, connection, (chunk) =>
            this.db.execute<{
              drop_id: string;
              status: ContentReportStatus;
              created_at: number;
              id: string;
            }>(
              `
                select drop_id, status, created_at, id
                from ${CONTENT_MODERATION_REPORTS_TABLE}
                where reporter_profile_id = :viewerProfileId
                  and drop_id in (:dropIds)
                order by created_at desc, id desc
              `,
              { viewerProfileId, dropIds: chunk },
              options
            )
          )
        : Promise.resolve([])
    ]);
    const states = new Map(stateRows.map((row) => [row.drop_id, row.status]));
    const blocked = new Set(blockedRows.map((row) => row.blocked_profile_id));
    const anonymousDropIds = await this.findUnrevealedAnonymousDropIds(
      drops
        .filter((drop) => blocked.has(drop.author_id))
        .map((drop) => drop.id),
      connection
    );
    const hidden = new Set(hiddenRows.map((row) => row.drop_id));
    const latestReportStatuses = reportRows.reduce<
      Map<string, ContentReportStatus>
    >((acc, row) => {
      if (!acc.has(row.drop_id)) {
        acc.set(row.drop_id, row.status);
      }
      return acc;
    }, new Map());
    return drops.reduce<Record<string, ContentModerationPresentation>>(
      (acc, drop) => {
        const status = states.get(drop.id) ?? DropModerationStatus.VISIBLE;
        const reportStatus = latestReportStatuses.get(drop.id);
        acc[drop.id] = {
          viewer: {
            author_blocked:
              blocked.has(drop.author_id) && !anonymousDropIds.has(drop.id),
            drop_hidden: hidden.has(drop.id),
            ...(reportStatus !== undefined &&
            reportStatus !== ContentReportStatus.WITHDRAWN
              ? { report_status: reportStatus }
              : {})
          },
          moderation: {
            status,
            can_view:
              status === DropModerationStatus.VISIBLE ||
              viewerProfileId === drop.author_id
          }
        };
        return acc;
      },
      {}
    );
  }

  async filterBlockedNotificationRows<
    T extends {
      readonly identity_id: string;
      readonly additional_identity_id: string | null;
      readonly cause?: string;
      readonly related_drop_id?: string | null;
    }
  >(
    notifications: T[],
    connection?: ConnectionWrapper<any>,
    options: NotificationActorWriteOptions = {}
  ): Promise<T[]> {
    const blockerIds = Array.from(
      new Set(notifications.map((row) => row.identity_id))
    );
    const actorIds = Array.from(
      new Set(
        notifications
          .map((row) => row.additional_identity_id)
          .filter((id): id is string => id !== null)
      )
    );
    if (!blockerIds.length || !actorIds.length) {
      return notifications;
    }
    const rows = await this.findBlockedProfilePairs(
      blockerIds,
      actorIds,
      connection
    );
    const blockedPairs = new Set(
      rows.map((row) => `${row.blocker_profile_id}:${row.blocked_profile_id}`)
    );
    const anonymousActorPairs = await findAnonymousNotificationActorPairs(
      notifications.filter(
        (notification) =>
          notification.additional_identity_id !== null &&
          blockedPairs.has(
            `${notification.identity_id}:${notification.additional_identity_id}`
          )
      ),
      this.db,
      connection,
      options
    );
    return notifications.filter((notification) => {
      const actorId = notification.additional_identity_id;
      const anonymousDropId = anonymousNotificationActorDropId(notification);
      return (
        actorId === null ||
        !blockedPairs.has(`${notification.identity_id}:${actorId}`) ||
        (anonymousDropId !== null &&
          anonymousActorPairs.has(`${anonymousDropId}:${actorId}`))
      );
    });
  }

  async findBlockedProfilePairs(
    blockerIds: readonly string[],
    actorIds: readonly string[],
    connection?: ConnectionWrapper<any>,
    forcePool?: DbPoolName
  ) {
    if (!blockerIds.length || !actorIds.length) return [];
    // Each row is one (blocker, blocked) pair: querying every pair of chunks
    // returns exactly the single-statement rows. Usually one side is short
    // (one recipient's page, or one actor's fan-out); it then stays whole and
    // the other side gets the rest of the budget, so no pair product arises.
    const [blockerBudget, actorBudget] = this.pairChunkBudgets(
      sqlInListBytes(blockerIds),
      sqlInListBytes(actorIds)
    );
    return await this.inListChunks(
      actorIds,
      connection,
      (actorChunk) =>
        this.inListChunks(
          blockerIds,
          connection,
          (blockerChunk) =>
            this.db.execute<{
              blocker_profile_id: string;
              blocked_profile_id: string;
            }>(
              `
                select blocker_profile_id, blocked_profile_id
                from ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE}
                where blocker_profile_id in (:blockerIds)
                  and blocked_profile_id in (:actorIds)
              `,
              { blockerIds: blockerChunk, actorIds: actorChunk },
              forcePool
                ? { ...this.connectionOptions(connection), forcePool }
                : this.connectionOptions(connection)
            ),
          blockerBudget
        ),
      actorBudget
    );
  }

  async getViewerContextsForDrop(
    input: {
      dropId: string;
      authorProfileId: string;
      viewerProfileIds: string[];
    },
    connection?: ConnectionWrapper<any>
  ): Promise<Record<string, DropViewerModerationContext>> {
    const viewerProfileIds = Array.from(new Set(input.viewerProfileIds));
    if (!viewerProfileIds.length) {
      return {};
    }
    const [blockRows, hiddenRows] = await Promise.all([
      this.inListChunks(viewerProfileIds, connection, (chunk) =>
        this.db.execute<{ blocker_profile_id: string }>(
          `
            select blocker_profile_id
            from ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE}
            where blocker_profile_id in (:viewerProfileIds)
              and blocked_profile_id = :authorProfileId
          `,
          { ...input, viewerProfileIds: chunk },
          this.connectionOptions(connection)
        )
      ),
      this.inListChunks(viewerProfileIds, connection, (chunk) =>
        this.db.execute<{ profile_id: string }>(
          `
            select profile_id
            from ${CONTENT_MODERATION_HIDDEN_DROPS_TABLE}
            where profile_id in (:viewerProfileIds)
              and drop_id = :dropId
          `,
          { ...input, viewerProfileIds: chunk },
          this.connectionOptions(connection)
        )
      )
    ]);
    const blockers = new Set(blockRows.map((row) => row.blocker_profile_id));
    const hiders = new Set(hiddenRows.map((row) => row.profile_id));
    const anonymousDropIds = await this.findUnrevealedAnonymousDropIds(
      blockers.size ? [input.dropId] : [],
      connection
    );
    return viewerProfileIds.reduce<Record<string, DropViewerModerationContext>>(
      (acc, profileId) => {
        acc[profileId] = {
          author_blocked:
            blockers.has(profileId) && !anonymousDropIds.has(input.dropId),
          drop_hidden: hiders.has(profileId)
        };
        return acc;
      },
      {}
    );
  }

  /** Account blocks must not become an oracle for an unrevealed entry owner. */
  private async findUnrevealedAnonymousDropIds(
    dropIds: string[],
    connection?: ConnectionWrapper<unknown>
  ): Promise<Set<string>> {
    if (!dropIds.length) return new Set();
    const rows = await this.inListChunks(dropIds, connection, (chunk) =>
      this.db.execute<{ drop_id: string }>(
        `select distinct entry.drop_id from ${COMPETITION_ENTRIES_TABLE} entry
         join ${COMPETITIONS_TABLE} competition on competition.id = entry.competition_id
         where entry.drop_id in (:dropIds)
           and ${anonymousCompetitionEntrySql('entry', 'competition')}`,
        { dropIds: chunk },
        { wrappedConnection: connection, forcePool: DbPoolName.WRITE }
      )
    );
    return new Set(rows.map((row) => row.drop_id));
  }

  async filterUnavailableDropNotificationRows<
    T extends {
      readonly identity_id: string;
      readonly related_drop_id: string | null;
      readonly related_drop_2_id: string | null;
    }
  >(notifications: T[], connection?: ConnectionWrapper<any>): Promise<T[]> {
    const dropIds = Array.from(
      new Set(
        notifications
          .flatMap((row) => [row.related_drop_id, row.related_drop_2_id])
          .filter((id): id is string => id !== null)
      )
    );
    if (!dropIds.length) {
      return notifications;
    }
    const rows = await this.inListChunks(dropIds, connection, (chunk) =>
      this.db.execute<{
        drop_id: string;
        author_id: string | null;
      }>(
        `
          select s.drop_id, d.author_id
          from ${CONTENT_MODERATION_DROP_STATES_TABLE} s
          left join ${DROPS_TABLE} d on d.id = s.drop_id
          where s.drop_id in (:dropIds)
            and s.status <> '${DropModerationStatus.VISIBLE}'
        `,
        { dropIds: chunk },
        this.connectionOptions(connection)
      )
    );
    const unavailableAuthors = new Map(
      rows.map((row) => [row.drop_id, row.author_id])
    );
    const canAccess = (dropId: string | null, viewerProfileId: string) => {
      if (dropId === null || !unavailableAuthors.has(dropId)) {
        return true;
      }
      return unavailableAuthors.get(dropId) === viewerProfileId;
    };
    return notifications.filter(
      (row) =>
        canAccess(row.related_drop_id, row.identity_id) &&
        canAccess(row.related_drop_2_id, row.identity_id)
    );
  }

  async createReport(
    input: {
      dropId: string;
      reporterProfileId: string;
      authorProfileId: string;
      reason: ContentReportReason;
      notes: string | null;
      contentSnapshot: Record<string, unknown>;
    },
    ctx: RequestContext
  ): Promise<ModerationReportRow> {
    const id = randomUUID();
    const now = Time.currentMillis();
    await this.db.execute(
      `
        insert into ${CONTENT_MODERATION_REPORTS_TABLE} (
          id,
          drop_id,
          reporter_profile_id,
          author_profile_id,
          reason,
          notes,
          content_snapshot,
          status,
          created_at
        ) values (
          :id,
          :dropId,
          :reporterProfileId,
          :authorProfileId,
          :reason,
          :notes,
          cast(:contentSnapshot as json),
          :status,
          :createdAt
        )
      `,
      {
        ...input,
        id,
        contentSnapshot: JSON.stringify(input.contentSnapshot),
        status: ContentReportStatus.OPEN,
        createdAt: now
      },
      this.connectionOptions(ctx.connection)
    );
    await this.insertAudit(
      {
        actorProfileId: input.reporterProfileId,
        action: 'CONTENT_REPORTED',
        targetDropId: input.dropId,
        targetProfileId: input.authorProfileId,
        newState: ContentReportStatus.OPEN,
        reason: input.reason,
        metadata: { report_id: id }
      },
      ctx.connection
    );
    return {
      id,
      drop_id: input.dropId,
      reporter_profile_id: input.reporterProfileId,
      author_profile_id: input.authorProfileId,
      reason: input.reason,
      notes: input.notes,
      content_snapshot: input.contentSnapshot,
      status: ContentReportStatus.OPEN,
      ai_recommendation: null,
      ai_category: null,
      ai_confidence: null,
      ai_rationale: null,
      ai_evidence: null,
      ai_policy_version: null,
      ai_assessed_at: null,
      created_at: now,
      resolved_by_profile_id: null,
      resolution_reason: null,
      resolved_at: null
    };
  }

  async createReportWithViewerActions(
    input: {
      readonly dropId: string;
      readonly reporterProfileId: string;
      readonly authorProfileId: string;
      readonly reason: ContentReportReason;
      readonly notes: string | null;
      readonly contentSnapshot: Record<string, unknown>;
      readonly hideDrop: boolean;
      readonly blockAuthor: boolean;
    },
    ctx: RequestContext
  ): Promise<ModerationReportRow> {
    return this.withTransaction(ctx.connection, async (connection) => {
      const transactionContext: RequestContext = { ...ctx, connection };
      await this.assertReportAllowed(input, connection);
      // Recheck the earlier snapshot under a live-post lock: deletion must wait
      // for this report to commit, and an already-deleted post cannot receive
      // a late report after its existing reports have been resolved.
      await this.assertDropExists(input.dropId, connection, true);
      const report = await this.createReport(input, transactionContext);
      if (input.blockAuthor) {
        await this.blockProfile(
          input.reporterProfileId,
          input.authorProfileId,
          transactionContext
        );
      }
      if (input.hideDrop) {
        await this.hideDrop(
          input.reporterProfileId,
          input.dropId,
          transactionContext
        );
      }
      return report;
    });
  }

  async withdrawOpenReport(
    reporterProfileId: string,
    dropId: string,
    ctx: RequestContext
  ): Promise<DropModerationStatus> {
    return this.withTransaction(ctx.connection, async (connection) => {
      const report = await this.db.oneOrNull<{ id: string }>(
        `
          select id
          from ${CONTENT_MODERATION_REPORTS_TABLE}
          where reporter_profile_id = :reporterProfileId
            and drop_id = :dropId
            and status = '${ContentReportStatus.OPEN}'
          order by created_at desc, id desc
          limit 1
          for update
        `,
        { reporterProfileId, dropId },
        this.connectionOptions(connection)
      );
      if (!report) {
        throw new NotFoundException('No open report was found for this post');
      }

      const withdrawnAt = Time.currentMillis();
      await this.db.execute(
        `
          update ${CONTENT_MODERATION_REPORTS_TABLE}
          set status = '${ContentReportStatus.WITHDRAWN}',
              resolved_by_profile_id = null,
              resolution_reason = null,
              resolved_at = :withdrawnAt
          where id = :reportId
            and status = '${ContentReportStatus.OPEN}'
        `,
        { reportId: report.id, withdrawnAt },
        this.connectionOptions(connection)
      );
      await this.insertAudit(
        {
          actorProfileId: reporterProfileId,
          action: 'CONTENT_REPORT_WITHDRAWN',
          targetDropId: dropId,
          previousState: ContentReportStatus.OPEN,
          newState: ContentReportStatus.WITHDRAWN,
          metadata: { report_id: report.id }
        },
        connection
      );

      const anotherOpenReport = await this.db.oneOrNull<{ id: string }>(
        `
          select id
          from ${CONTENT_MODERATION_REPORTS_TABLE}
          where drop_id = :dropId
            and status = '${ContentReportStatus.OPEN}'
          limit 1
        `,
        { dropId },
        this.connectionOptions(connection)
      );
      const current = await this.ensureAndLockDropState(dropId, connection);
      if (
        !anotherOpenReport &&
        current.status === DropModerationStatus.AI_QUARANTINED &&
        current.updated_by_profile_id === null
      ) {
        await this.writeDropModerationStatus(
          {
            dropId,
            status: DropModerationStatus.VISIBLE,
            actorProfileId: reporterProfileId,
            reason: null,
            action: 'AI_QUARANTINE_WITHDRAWN',
            previousStatus: current.status
          },
          connection
        );
        return DropModerationStatus.VISIBLE;
      }
      return current.status;
    });
  }

  async saveReportAssessment(
    reportId: string,
    assessment: AiModerationAssessment,
    connection?: ConnectionWrapper<any>
  ): Promise<void> {
    const assessedAt = Time.currentMillis();
    await this.db.execute(
      `
        update ${CONTENT_MODERATION_REPORTS_TABLE}
        set ai_recommendation = :recommendation,
            ai_category = :category,
            ai_confidence = :confidence,
            ai_rationale = :rationale,
            ai_evidence = cast(:evidence as json),
            ai_policy_version = :policyVersion,
            ai_assessed_at = :assessedAt
        where id = :reportId
      `,
      {
        reportId,
        ...assessment,
        evidence: JSON.stringify(assessment.evidence),
        assessedAt
      },
      this.connectionOptions(connection)
    );
  }

  async getModerationQueue(
    {
      limit,
      before,
      view = 'OPEN',
      case_id
    }: {
      limit: number;
      before?: string | null;
      view?: ModerationReportsView;
      case_id?: string;
    },
    connection?: ConnectionWrapper<any>
  ): Promise<ModerationQueueItemRow[]> {
    if (case_id !== undefined && !/^[a-f0-9]{64}$/.test(case_id))
      throw new BadRequestException('Invalid review case');
    const cursor = before ? this.decodeModerationQueueCursor(before) : null;
    const isResolved = view === 'RESOLVED';
    const recommendationRankSql = isResolved
      ? '0'
      : `
          case r.ai_recommendation
            when '${ContentModerationRecommendation.URGENT_QUARANTINE}' then 0
            when '${ContentModerationRecommendation.NEEDS_HUMAN_REVIEW}' then 1
            else 2
          end
        `;
    const sortTimestampSql = isResolved
      ? 'coalesce(r.resolved_at, r.created_at)'
      : 'r.created_at';
    const reportStatusSql = isResolved
      ? `r.status in ('${ContentReportStatus.RESOLVED_ALLOWED}', '${ContentReportStatus.RESOLVED_REMOVED}', '${ContentReportStatus.RESOLVED_DELETED}')`
      : `r.status = '${ContentReportStatus.OPEN}'`;
    const rows = await this.db.execute<ModerationQueueReportRow>(
      `
        select
          r.*,
          not exists(select 1 from ${DROPS_TABLE} d where d.id = r.drop_id) as drop_deleted,
          p.handle as author_handle,
          p.pfp_url as author_pfp,
          reporter.handle as reporter_handle,
          reporter.pfp_url as reporter_pfp,
          coalesce(ps.status, '${ModeratedProfileStatus.ACTIVE}') as author_status,
          ${recommendationRankSql} as recommendation_rank,
          ${sortTimestampSql} as sort_timestamp
        from ${CONTENT_MODERATION_REPORTS_TABLE} r
        left join ${PROFILES_TABLE} p
          on p.external_id = r.author_profile_id
        left join ${PROFILES_TABLE} reporter
          on reporter.external_id = r.reporter_profile_id
        left join ${CONTENT_MODERATION_PROFILE_STATES_TABLE} ps
          on ps.profile_id = r.author_profile_id
        where ${reportStatusSql}
          ${case_id ? "and sha2(concat('DROP:',r.drop_id),256)=:caseId" : ''}
          and (
            :beforeRank is null
            or ${recommendationRankSql} > :beforeRank
            or (
              ${recommendationRankSql} = :beforeRank
              and ${sortTimestampSql} < :beforeCreatedAt
            )
            or (
              ${recommendationRankSql} = :beforeRank
              and ${sortTimestampSql} = :beforeCreatedAt
              and r.id < :beforeReportId
            )
          )
        order by
          recommendation_rank,
          sort_timestamp desc,
          r.id desc
        limit :limit
      `,
      {
        limit,
        ...(case_id ? { caseId: case_id } : {}),
        beforeRank: cursor?.recommendationRank ?? null,
        beforeCreatedAt: cursor?.createdAt ?? null,
        beforeReportId: cursor?.reportId ?? null
      },
      this.connectionOptions(connection)
    );
    if (!rows.length) {
      return [];
    }
    const dropIds = Array.from(new Set(rows.map((row) => row.drop_id)));
    const countRows = await this.db.execute<{
      drop_id: string;
      report_count: number;
    }>(
      `
        select drop_id, count(*) as report_count
        from ${CONTENT_MODERATION_REPORTS_TABLE}
        where ${reportStatusSql.replace('r.status', 'status')}
          and drop_id in (:dropIds)
        group by drop_id
      `,
      { dropIds },
      this.connectionOptions(connection)
    );
    const reportCounts = new Map(
      countRows.map((row) => [row.drop_id, Number(row.report_count)])
    );
    return rows.map((row) => {
      const parsed = this.parseReportJson(row);
      const {
        recommendation_rank: recommendationRank,
        sort_timestamp: sortTimestamp,
        ...report
      } = parsed;
      return {
        ...report,
        drop_deleted: Boolean(report.drop_deleted),
        report_count: reportCounts.get(report.drop_id) ?? 0,
        cursor: this.encodeModerationQueueCursor({
          recommendationRank,
          createdAt: Number(sortTimestamp),
          reportId: report.id
        })
      };
    });
  }

  async getReportsForProfile(
    reporterProfileId: string,
    {
      limit,
      before
    }: {
      readonly limit: number;
      readonly before?: string | null;
    },
    connection?: ConnectionWrapper<any>
  ): Promise<UserModerationReportRow[]> {
    const cursor = before
      ? this.decodeUserModerationReportCursor(before)
      : null;
    const rows = await this.db.execute<UserModerationReportDbRow>(
      `
        select
          r.id,
          r.drop_id,
          r.author_profile_id,
          author.handle as author_handle,
          author.pfp_url as author_pfp,
          r.reason,
          r.notes,
          r.content_snapshot,
          wave.name as wave_name,
          wave.picture as wave_picture,
          coalesce(wave.is_direct_message, false) as wave_is_direct_message,
          r.status,
          r.created_at,
          r.resolved_at,
          coalesce(ds.status, '${DropModerationStatus.VISIBLE}') as drop_status
        from ${CONTENT_MODERATION_REPORTS_TABLE} r
        left join ${PROFILES_TABLE} author
          on author.external_id = r.author_profile_id
        left join ${CONTENT_MODERATION_DROP_STATES_TABLE} ds
          on ds.drop_id = r.drop_id
        left join ${WAVES_TABLE} wave
          on wave.id = json_unquote(json_extract(r.content_snapshot, '$.wave_id'))
        where r.reporter_profile_id = :reporterProfileId
          and (
            :beforeCreatedAt is null
            or r.created_at < :beforeCreatedAt
            or (
              r.created_at = :beforeCreatedAt
              and r.id < :beforeReportId
            )
          )
        order by r.created_at desc, r.id desc
        limit :limit
      `,
      {
        reporterProfileId,
        limit,
        beforeCreatedAt: cursor?.createdAt ?? null,
        beforeReportId: cursor?.reportId ?? null
      },
      this.connectionOptions(connection)
    );

    return rows.map((row) => {
      const {
        content_snapshot: contentSnapshot,
        wave_name: waveName,
        wave_picture: wavePicture,
        wave_is_direct_message: waveIsDirectMessage,
        ...report
      } = row;
      return {
        ...report,
        created_at: Number(report.created_at),
        resolved_at:
          report.resolved_at === null ? null : Number(report.resolved_at),
        reported_content: this.toReporterVisibleContent(contentSnapshot, {
          name: waveName,
          picture: wavePicture,
          isDirectMessage: Boolean(waveIsDirectMessage)
        }),
        cursor: this.encodeUserModerationReportCursor({
          createdAt: Number(report.created_at),
          reportId: report.id
        })
      };
    });
  }

  async getAuditHistoryForDrops(
    dropIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<Record<string, Array<Record<string, unknown>>>> {
    if (!dropIds.length) {
      return {};
    }
    const rows = await this.db.execute<
      Record<string, unknown> & { target_drop_id: string }
    >(
      `
        select
          audit.*,
          actor.handle as actor_handle,
          actor.pfp_url as actor_pfp
        from ${CONTENT_MODERATION_AUDIT_LOG_TABLE} audit
        left join ${PROFILES_TABLE} actor
          on actor.external_id = audit.actor_profile_id
        where audit.target_drop_id in (:dropIds)
        order by audit.created_at asc, audit.id asc
      `,
      { dropIds: Array.from(new Set(dropIds)) },
      this.connectionOptions(connection)
    );
    return rows.reduce<Record<string, Array<Record<string, unknown>>>>(
      (acc, row) => {
        const history = acc[row.target_drop_id] ?? [];
        history.push(row);
        acc[row.target_drop_id] = history;
        return acc;
      },
      {}
    );
  }

  /** Distinct profiles with an open report on the drop. */
  async countOpenReportersForDrop(
    dropId: string,
    connection?: ConnectionWrapper<any>
  ): Promise<number> {
    const row = await this.db.oneOrNull<{ reporter_count: number }>(
      `
        select count(distinct reporter_profile_id) as reporter_count
        from ${CONTENT_MODERATION_REPORTS_TABLE}
        where drop_id = :dropId
          and status = :openStatus
      `,
      { dropId, openStatus: ContentReportStatus.OPEN },
      this.connectionOptions(connection)
    );
    return Number(row?.reporter_count ?? 0);
  }

  async tryAiQuarantineForOpenReport(
    input: {
      reportId: string;
      dropId: string;
      reason: string;
    },
    ctx: RequestContext
  ): Promise<boolean> {
    return this.withTransaction(ctx.connection, async (connection) => {
      const current = await this.ensureAndLockDropState(
        input.dropId,
        connection
      );
      const report = await this.db.oneOrNull<{ status: ContentReportStatus }>(
        `
          select status
          from ${CONTENT_MODERATION_REPORTS_TABLE}
          where id = :reportId
          for update
        `,
        { reportId: input.reportId },
        this.connectionOptions(connection)
      );
      if (
        report?.status !== ContentReportStatus.OPEN ||
        current.status !== DropModerationStatus.VISIBLE
      ) {
        return false;
      }
      await this.writeDropModerationStatus(
        {
          dropId: input.dropId,
          status: DropModerationStatus.AI_QUARANTINED,
          actorProfileId: null,
          reason: input.reason,
          action: 'AI_QUARANTINED',
          previousStatus: current.status
        },
        connection
      );
      return true;
    });
  }

  async applyModeratorDropDecision(
    input: {
      dropId: string;
      status: DropModerationStatus;
      actorProfileId: string;
      reason: string | null;
      action: string;
      reportStatus: ContentReportStatus | null;
    },
    ctx: RequestContext
  ): Promise<void> {
    await this.withTransaction(ctx.connection, async (connection) => {
      const current = await this.ensureAndLockDropState(
        input.dropId,
        connection
      );
      await this.writeDropModerationStatus(
        { ...input, previousStatus: current.status },
        connection
      );
      if (input.reportStatus !== null) {
        await this.resolveOpenReportsForDrop(
          {
            dropId: input.dropId,
            status: input.reportStatus,
            moderatorProfileId: input.actorProfileId,
            reason: input.reason
          },
          connection
        );
      }
    });
  }

  private async ensureAndLockDropState(
    dropId: string,
    connection: ConnectionWrapper<any>
  ): Promise<{
    status: DropModerationStatus;
    updated_by_profile_id: string | null;
  }> {
    await this.assertDropExists(dropId, connection, true);
    await this.db.execute(
      `
        insert into ${CONTENT_MODERATION_DROP_STATES_TABLE} (
          drop_id,
          status,
          updated_by_profile_id,
          reason,
          updated_at
        ) values (
          :dropId,
          '${DropModerationStatus.VISIBLE}',
          null,
          null,
          :updatedAt
        )
        on duplicate key update drop_id = values(drop_id)
      `,
      { dropId, updatedAt: Time.currentMillis() },
      this.connectionOptions(connection)
    );
    return this.getLockedDropState(dropId, connection);
  }

  private async getLockedDropState(
    dropId: string,
    connection: ConnectionWrapper<any>
  ): Promise<{
    status: DropModerationStatus;
    updated_by_profile_id: string | null;
  }> {
    const current = await this.db.oneOrNull<{
      status: DropModerationStatus;
      updated_by_profile_id: string | null;
    }>(
      `
        select status, updated_by_profile_id
        from ${CONTENT_MODERATION_DROP_STATES_TABLE}
        where drop_id = :dropId
        for update
      `,
      { dropId },
      this.connectionOptions(connection)
    );
    return (
      current ?? {
        status: DropModerationStatus.VISIBLE,
        updated_by_profile_id: null
      }
    );
  }

  private async writeDropModerationStatus(
    input: {
      dropId: string;
      status: DropModerationStatus;
      actorProfileId: string | null;
      reason: string | null;
      action: string;
      previousStatus: DropModerationStatus;
    },
    connection: ConnectionWrapper<any>
  ): Promise<void> {
    await this.db.execute(
      `
        insert into ${CONTENT_MODERATION_DROP_STATES_TABLE} (
          drop_id,
          status,
          updated_by_profile_id,
          reason,
          updated_at
        ) values (
          :dropId,
          :status,
          :actorProfileId,
          :reason,
          :updatedAt
        )
        on duplicate key update
          status = values(status),
          updated_by_profile_id = values(updated_by_profile_id),
          reason = values(reason),
          updated_at = values(updated_at)
      `,
      { ...input, updatedAt: Time.currentMillis() },
      this.connectionOptions(connection)
    );
    await this.insertAudit(
      {
        actorProfileId: input.actorProfileId,
        action: input.action,
        targetDropId: input.dropId,
        previousState: input.previousStatus,
        newState: input.status,
        reason: input.reason
      },
      connection
    );
    await recordWebSocketEvent(
      {
        type: 'drop',
        dropId: input.dropId,
        updateType: 'DROP_UPDATE',
        reason: 'CONTENT_MODERATION'
      },
      { connection },
      this.db
    );
  }

  async resolveOpenReportsForDrop(
    input: {
      dropId: string;
      status: ContentReportStatus;
      moderatorProfileId: string;
      reason: string | null;
    },
    connection?: ConnectionWrapper<any>
  ): Promise<void> {
    await this.db.execute(
      `
        update ${CONTENT_MODERATION_REPORTS_TABLE}
        set status = :status,
            resolved_by_profile_id = :moderatorProfileId,
            resolution_reason = :reason,
            resolved_at = :resolvedAt
        where drop_id = :dropId
          and status = '${ContentReportStatus.OPEN}'
      `,
      { ...input, resolvedAt: Time.currentMillis() },
      this.connectionOptions(connection)
    );
  }

  async setProfileStatus(
    input: {
      profileId: string;
      status: ModeratedProfileStatus;
      moderatorProfileId: string;
      reason: string | null;
    },
    ctx: RequestContext
  ): Promise<void> {
    await this.withTransaction(ctx.connection, async (connection) => {
      await this.assertProfileExists(input.profileId, connection, true);
      const previous = await this.getProfileStatus(input.profileId, connection);
      if (
        previous === ModeratedProfileStatus.ACTIVE &&
        input.status === ModeratedProfileStatus.ACTIVE
      ) {
        return;
      }
      await this.db.execute(
        `
        insert into ${CONTENT_MODERATION_PROFILE_STATES_TABLE} (
          profile_id,
          status,
          updated_by_profile_id,
          reason,
          updated_at
        ) values (
          :profileId,
          :status,
          :moderatorProfileId,
          :reason,
          floor(unix_timestamp(current_timestamp(3)) * 1000)
        )
        on duplicate key update
          status = values(status),
          updated_by_profile_id = values(updated_by_profile_id),
          reason = values(reason),
          updated_at = values(updated_at)
      `,
        { ...input },
        this.connectionOptions(connection)
      );
      if (input.status === ModeratedProfileStatus.SUSPENDED) {
        await this.endProfileAccess(input.profileId, connection);
      }
      await this.insertAudit(
        {
          actorProfileId: input.moderatorProfileId,
          action:
            input.status === ModeratedProfileStatus.SUSPENDED
              ? 'PROFILE_SUSPENDED'
              : 'PROFILE_REINSTATED',
          targetProfileId: input.profileId,
          previousState: previous,
          newState: input.status,
          reason: input.reason
        },
        connection
      );
    });
  }

  private async endProfileAccess(
    profileId: string,
    connection: ConnectionWrapper<any>
  ): Promise<void> {
    const options = this.connectionOptions(connection);
    const wallets = `select a.address from ${ADDRESS_CONSOLIDATION_KEY} a
      join ${IDENTITIES_TABLE} i on i.consolidation_key = a.consolidation_key
      where i.profile_id = :profileId`;
    const matches = `(address in (${wallets}) or role = :profileId)`;
    // role is not indexed. Discover IDs with consistent reads, then take
    // write locks only on the matching primary keys. The live status check
    // also covers credentials created concurrently with the transaction.
    const sessions = await this.db.execute<{ id: string }>(
      `select id from ${WALLET_AUTH_SESSIONS_TABLE}
       where revoked_at is null and expires_at > utc_timestamp(3) and ${matches}`,
      { profileId },
      options
    );
    if (sessions.length) {
      await this.db.execute(
        `update ${WALLET_AUTH_SESSIONS_TABLE} set revoked_at = utc_timestamp(3)
         where id in (:ids) and revoked_at is null`,
        { ids: sessions.map((row) => row.id) },
        options
      );
    }
    const shares = await this.db.execute<{ id: string }>(
      `select id from ${WALLET_CONNECTION_SHARES_TABLE}
       where consumed_at is null and expires_at > utc_timestamp(3) and ${matches}`,
      { profileId },
      options
    );
    if (shares.length) {
      await this.db.execute(
        `update ${WALLET_CONNECTION_SHARES_TABLE} set consumed_at = utc_timestamp(3)
         where id in (:ids) and consumed_at is null`,
        { ids: shares.map((row) => row.id) },
        options
      );
    }
    await this.db.execute(
      `update ${DEVICE_GRANTS_TABLE} set revoked_at = :now
       where revoked_at is null and wallet in (${wallets})`,
      { profileId, now: Time.currentMillis() },
      options
    );
    // Current reads include registrations committed while the moderation
    // transaction waited for the profile lock, even under repeatable read.
    const sockets = new Set<string>();
    for (const table of [
      WS_CONNECTIONS_TABLE,
      WS_NOTIFICATION_SUBSCRIPTIONS_TABLE
    ]) {
      const rows = await this.db.execute<{ connection_id: string }>(
        `select connection_id from ${table} where identity_id = :profileId for update`,
        { profileId },
        options
      );
      for (const row of rows) sockets.add(row.connection_id);
    }
    if (!sockets.size) return;
    const ids = Array.from(sockets);
    await this.db.execute(
      `delete from ${WS_NOTIFICATION_SUBSCRIPTIONS_TABLE} where connection_id in (:ids)`,
      { ids },
      options
    );
    await this.db.execute(
      `delete from ${WS_CONNECTIONS_TABLE} where connection_id in (:ids)`,
      { ids },
      options
    );
    await afterCommitAwaited(connection, async () => {
      const { appWebSockets } = await import('@/api/ws/ws');
      const closed = await Promise.allSettled(
        ids.map((connectionId) =>
          appWebSockets.closeUnavailableConnection(connectionId)
        )
      );
      if (closed.some((result) => result.status === 'rejected')) {
        // The after-commit runner reports failures without rolling back.
        throw new Error('Suspension socket cleanup incomplete');
      }
    });
  }

  async getProfileStatus(
    profileId: string,
    connection?: ConnectionWrapper<any>
  ): Promise<ModeratedProfileStatus> {
    const row = await this.db.oneOrNull<{ status: ModeratedProfileStatus }>(
      `
        select status
        from ${CONTENT_MODERATION_PROFILE_STATES_TABLE}
        where profile_id = :profileId
      `,
      { profileId },
      this.connectionOptions(connection)
    );
    return row?.status ?? ModeratedProfileStatus.ACTIVE;
  }

  async getExistingProfileStatus(
    profileId: string,
    connection?: ConnectionWrapper<any>
  ): Promise<ModeratedProfileStatus> {
    await this.assertProfileExists(profileId, connection);
    return this.getProfileStatus(profileId, connection);
  }

  async hasOpenReports(connection?: ConnectionWrapper<any>): Promise<boolean> {
    return (
      (await this.db.oneOrNull<{ has_open_report: number }>(
        `
          select 1 as has_open_report
          from ${CONTENT_MODERATION_REPORTS_TABLE}
          where status = '${ContentReportStatus.OPEN}'
          limit 1
        `,
        {},
        this.connectionOptions(connection)
      )) !== null
    );
  }

  async getModerationCounts(
    connection?: ConnectionWrapper<any>
  ): Promise<ContentModerationCounts> {
    const [reportCounts, suspendedProfiles] = await Promise.all([
      this.db.oneOrNull<{
        open_report_count: number;
        resolved_report_count: number;
      }>(
        `
          select
            sum(case when status = '${ContentReportStatus.OPEN}' then 1 else 0 end) as open_report_count,
            sum(case when status in (
              '${ContentReportStatus.RESOLVED_ALLOWED}',
              '${ContentReportStatus.RESOLVED_REMOVED}',
              '${ContentReportStatus.RESOLVED_DELETED}'
            ) then 1 else 0 end) as resolved_report_count
          from ${CONTENT_MODERATION_REPORTS_TABLE}
        `,
        {},
        this.connectionOptions(connection)
      ),
      this.db.oneOrNull<{ suspended_profile_count: number }>(
        `
          select count(*) as suspended_profile_count
          from ${CONTENT_MODERATION_PROFILE_STATES_TABLE}
          where status = '${ModeratedProfileStatus.SUSPENDED}'
        `,
        {},
        this.connectionOptions(connection)
      )
    ]);
    return {
      open_report_count: Number(reportCounts?.open_report_count ?? 0),
      resolved_report_count: Number(reportCounts?.resolved_report_count ?? 0),
      suspended_profile_count: Number(
        suspendedProfiles?.suspended_profile_count ?? 0
      )
    };
  }

  async getSuspendedProfiles(
    { limit, before }: { limit: number; before?: string | null },
    connection?: ConnectionWrapper<any>
  ): Promise<ModeratedProfileListItem[]> {
    const cursor = before ? this.decodeModeratedProfileCursor(before) : null;
    const rows = await this.db.execute<
      Omit<ModeratedProfileListItem, 'cursor'>
    >(
      `
        select
          s.profile_id,
          p.handle,
          p.pfp_url as pfp,
          s.status,
          s.updated_by_profile_id,
          s.reason,
          s.updated_at
        from ${CONTENT_MODERATION_PROFILE_STATES_TABLE} s
        left join ${PROFILES_TABLE} p on p.external_id = s.profile_id
        where s.status = '${ModeratedProfileStatus.SUSPENDED}'
          and (
            :beforeUpdatedAt is null
            or s.updated_at < :beforeUpdatedAt
            or (
              s.updated_at = :beforeUpdatedAt
              and s.profile_id < :beforeProfileId
            )
          )
        order by s.updated_at desc, s.profile_id desc
        limit :limit
      `,
      {
        limit,
        beforeUpdatedAt: cursor?.updatedAt ?? null,
        beforeProfileId: cursor?.profileId ?? null
      },
      this.connectionOptions(connection)
    );
    return rows.map((row) => ({
      ...row,
      updated_at: Number(row.updated_at),
      cursor: this.encodeModeratedProfileCursor({
        updatedAt: Number(row.updated_at),
        profileId: row.profile_id
      })
    }));
  }

  async isModerator(
    profileId: string,
    seedProfileIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<boolean> {
    if (seedProfileIds.includes(profileId)) {
      return true;
    }
    return (
      (await this.db.oneOrNull<{ profile_id: string }>(
        `
          select profile_id
          from ${CONTENT_MODERATION_ROLES_TABLE}
          where profile_id = :profileId
        `,
        { profileId },
        this.connectionOptions(connection)
      )) !== null
    );
  }

  async countRecentMatchingDrops(
    input: {
      authorProfileId: string;
      contentFingerprint: string;
      since: number;
      excludeDropId: string | null;
    },
    connection?: ConnectionWrapper<any>
  ): Promise<number> {
    const row = await this.db.oneOrNull<{ match_count: number }>(
      `
        select count(*) as match_count
        from ${CONTENT_MODERATION_PRE_PUBLICATION_CHECKS_TABLE}
        where author_profile_id = :authorProfileId
          and created_at >= :since
          and content_fingerprint = :contentFingerprint
          and (:excludeDropId is null or drop_id <> :excludeDropId)
      `,
      input,
      this.connectionOptions(connection)
    );
    return Number(row?.match_count ?? 0);
  }

  /** Pre-publication checks for a profile that called the model evaluator. */
  async countRecentEvaluatorInvocations(
    input: { authorProfileId: string; since: number },
    connection?: ConnectionWrapper<any>
  ): Promise<number> {
    const row = await this.db.oneOrNull<{ invocation_count: number }>(
      `
        select count(*) as invocation_count
        from ${CONTENT_MODERATION_PRE_PUBLICATION_CHECKS_TABLE}
        where author_profile_id = :authorProfileId
          and created_at >= :since
          and evaluator_version is not null
      `,
      input,
      this.connectionOptions(connection)
    );
    return Number(row?.invocation_count ?? 0);
  }

  async recordPrePublicationCheck(
    input: PrePublicationCheckRecord,
    connection?: ConnectionWrapper<any>
  ): Promise<void> {
    await this.db.execute(
      `
        insert into ${CONTENT_MODERATION_PRE_PUBLICATION_CHECKS_TABLE} (
          id,
          drop_id,
          author_profile_id,
          operation,
          deterministic_gate_version,
          content_fingerprint,
          deterministic_signal,
          outcome,
          evaluator_version,
          evaluator_result,
          item_id,
          created_at
        ) values (
          :id,
          :dropId,
          :authorProfileId,
          :operation,
          :deterministicGateVersion,
          :contentFingerprint,
          :deterministicSignal,
          :outcome,
          :evaluatorVersion,
          cast(:evaluatorResult as json),
          :itemId,
          :createdAt
        )
      `,
      {
        id: randomUUID(),
        ...input,
        itemId: input.itemId ?? null,
        evaluatorResult: input.evaluatorResult
          ? JSON.stringify(input.evaluatorResult)
          : null,
        createdAt: Time.currentMillis()
      },
      this.connectionOptions(connection)
    );
  }

  async deleteExpiredPrePublicationChecks(
    olderThan: number,
    batchSize: number,
    connection?: ConnectionWrapper<any>
  ): Promise<number> {
    const result = await this.db.execute(
      `
        delete from ${CONTENT_MODERATION_PRE_PUBLICATION_CHECKS_TABLE}
        where created_at < :olderThan
        order by created_at asc
        limit :batchSize
      `,
      { olderThan, batchSize },
      this.connectionOptions(connection)
    );
    const affectedRows =
      result && typeof result === 'object' && !Array.isArray(result)
        ? (result as { affectedRows?: unknown }).affectedRows
        : undefined;
    if (affectedRows !== undefined) {
      return Number(affectedRows);
    }
    return Array.isArray(result) && typeof result[1] === 'number'
      ? result[1]
      : 0;
  }

  private async assertReportAllowed(
    input: {
      readonly dropId: string;
      readonly reporterProfileId: string;
    },
    connection: ConnectionWrapper<any>
  ): Promise<void> {
    const reporter = await this.db.oneOrNull<{ external_id: string }>(
      `
        select external_id
        from ${PROFILES_TABLE}
        where external_id = :reporterProfileId
        for update
      `,
      { reporterProfileId: input.reporterProfileId },
      this.connectionOptions(connection)
    );
    if (!reporter) {
      throw new NotFoundException(
        `Profile ${input.reporterProfileId} not found`
      );
    }
    const existing = await this.db.oneOrNull<{ id: string }>(
      `
        select id
        from ${CONTENT_MODERATION_REPORTS_TABLE}
        where reporter_profile_id = :reporterProfileId
          and drop_id = :dropId
          and status <> '${ContentReportStatus.WITHDRAWN}'
        limit 1
      `,
      input,
      this.connectionOptions(connection)
    );
    if (existing) {
      throw new BadRequestException('You have already reported this post');
    }
    const configuredLimit =
      env.getIntOrNull('CONTENT_MODERATION_REPORTS_PER_HOUR') ??
      DEFAULT_REPORTS_PER_HOUR;
    const reportsPerHour = Math.max(1, configuredLimit);
    const recent = await this.db.oneOrNull<{ report_count: number }>(
      `
        select count(*) as report_count
        from ${CONTENT_MODERATION_REPORTS_TABLE}
        where reporter_profile_id = :reporterProfileId
          and created_at >= :since
      `,
      {
        reporterProfileId: input.reporterProfileId,
        since: Time.currentMillis() - REPORT_RATE_LIMIT_WINDOW_MS
      },
      this.connectionOptions(connection)
    );
    if (Number(recent?.report_count ?? 0) >= reportsPerHour) {
      throw new BadRequestException(
        'Too many reports were submitted. Please try again later.'
      );
    }
  }

  private async assertDropExists(
    dropId: string,
    connection?: ConnectionWrapper<any>,
    lockForUpdate = false
  ): Promise<void> {
    const row = await this.db.oneOrNull<{ id: string }>(
      `
        select id
        from ${DROPS_TABLE}
        where id = :dropId
        ${lockForUpdate ? 'for update' : ''}
      `,
      { dropId },
      this.connectionOptions(connection)
    );
    if (!row) {
      throw new NotFoundException(`Drop ${dropId} not found`);
    }
  }

  private async assertProfileExists(
    profileId: string,
    connection?: ConnectionWrapper<any>,
    lock = false
  ): Promise<void> {
    const row = await this.db.oneOrNull<{ external_id: string }>(
      `select external_id from ${PROFILES_TABLE} where external_id = :profileId${lock ? ' for update' : ''}`,
      { profileId },
      this.connectionOptions(connection)
    );
    if (!row) {
      throw new NotFoundException(`Profile ${profileId} not found`);
    }
  }

  async getDropSnapshot(
    dropId: string,
    connection?: ConnectionWrapper<any>
  ): Promise<{
    drop_id: string;
    author_profile_id: string;
    wave_id: string;
    title: string | null;
    parts: Array<{
      part_no: number;
      content: string | null;
      media: Array<{
        url: string;
        mime_type: string;
        media_upload_id: string | null;
      }>;
      attachments: Array<{
        id: string;
        original_file_name: string;
        kind: string;
        declared_mime: string;
        detected_mime: string | null;
        status: string;
        size_bytes: number | null;
        sha256: string | null;
        verdict: string | null;
        ipfs_url: string | null;
      }>;
    }>;
    reply_to_drop_id: string | null;
  }> {
    const drop = await this.db.oneOrNull<{
      id: string;
      author_id: string;
      wave_id: string;
      title: string | null;
      reply_to_drop_id: string | null;
    }>(
      `
        select id, author_id, wave_id, title, reply_to_drop_id
        from ${DROPS_TABLE}
        where id = :dropId
      `,
      { dropId },
      this.connectionOptions(connection)
    );
    if (!drop) {
      throw new NotFoundException(`Drop ${dropId} not found`);
    }
    const [parts, media, attachments] = await Promise.all([
      this.db.execute<{
        drop_part_id: number;
        content: string | null;
      }>(
        `
          select drop_part_id, content
          from ${DROPS_PARTS_TABLE}
          where drop_id = :dropId
          order by drop_part_id asc
        `,
        { dropId },
        this.connectionOptions(connection)
      ),
      this.db.execute<{
        drop_part_id: number;
        url: string;
        mime_type: string;
        media_upload_id: string | null;
      }>(
        `
          select drop_part_id, url, mime_type, media_upload_id
          from ${DROP_MEDIA_TABLE}
          where drop_id = :dropId
          order by id asc
        `,
        { dropId },
        this.connectionOptions(connection)
      ),
      this.db.execute<{
        drop_part_id: number;
        id: string;
        original_file_name: string;
        kind: string;
        declared_mime: string;
        detected_mime: string | null;
        status: string;
        size_bytes: number | null;
        sha256: string | null;
        verdict: string | null;
        ipfs_url: string | null;
      }>(
        `
          select
            da.drop_part_id,
            a.id,
            a.original_file_name,
            a.kind,
            a.declared_mime,
            a.detected_mime,
            a.status,
            a.size_bytes,
            a.sha256,
            a.verdict,
            a.ipfs_url
          from ${DROP_ATTACHMENTS_TABLE} da
          join ${ATTACHMENTS_TABLE} a on a.id = da.attachment_id
          where da.drop_id = :dropId
          order by da.drop_part_id asc, a.id asc
        `,
        { dropId },
        this.connectionOptions(connection)
      )
    ]);
    return {
      drop_id: drop.id,
      author_profile_id: drop.author_id,
      wave_id: drop.wave_id,
      title: drop.title,
      parts: parts.map((part) => ({
        part_no: Number(part.drop_part_id),
        content: part.content,
        media: media
          .filter(
            (item) => Number(item.drop_part_id) === Number(part.drop_part_id)
          )
          .map((item) => ({
            url: item.url,
            mime_type: item.mime_type,
            media_upload_id: item.media_upload_id
          })),
        attachments: attachments
          .filter(
            (item) => Number(item.drop_part_id) === Number(part.drop_part_id)
          )
          .map((item) => ({
            id: item.id,
            original_file_name: item.original_file_name,
            kind: item.kind,
            declared_mime: item.declared_mime,
            detected_mime: item.detected_mime,
            status: item.status,
            size_bytes:
              item.size_bytes === null ? null : Number(item.size_bytes),
            sha256: item.sha256,
            verdict: item.verdict,
            ipfs_url: item.ipfs_url
          }))
      })),
      reply_to_drop_id: drop.reply_to_drop_id
    };
  }

  private async insertAudit(
    input: {
      actorProfileId: string | null;
      action: string;
      targetDropId?: string | null;
      targetProfileId?: string | null;
      previousState?: string | null;
      newState?: string | null;
      reason?: string | null;
      metadata?: Record<string, unknown> | null;
    },
    connection?: ConnectionWrapper<any>
  ): Promise<void> {
    await this.db.execute(
      `
        insert into ${CONTENT_MODERATION_AUDIT_LOG_TABLE} (
          created_at,
          actor_profile_id,
          action,
          target_drop_id,
          target_profile_id,
          previous_state,
          new_state,
          reason,
          metadata
        ) values (
          :createdAt,
          :actorProfileId,
          :action,
          :targetDropId,
          :targetProfileId,
          :previousState,
          :newState,
          :reason,
          cast(:metadata as json)
        )
      `,
      {
        createdAt: Time.currentMillis(),
        actorProfileId: input.actorProfileId,
        action: input.action,
        targetDropId: input.targetDropId ?? null,
        targetProfileId: input.targetProfileId ?? null,
        previousState: input.previousState ?? null,
        newState: input.newState ?? null,
        reason: input.reason ?? null,
        metadata: input.metadata ? JSON.stringify(input.metadata) : null
      },
      this.connectionOptions(connection)
    );
  }

  private parseReportJson<T extends ModerationReportRow>(row: T): T {
    const parse = <V>(value: V | string): V => {
      if (typeof value === 'string') {
        return JSON.parse(value) as V;
      }
      return value;
    };
    return {
      ...row,
      content_snapshot: parse(row.content_snapshot),
      ai_evidence: row.ai_evidence === null ? null : parse(row.ai_evidence),
      ai_confidence:
        row.ai_confidence === null ? null : Number(row.ai_confidence)
    };
  }

  private toReporterVisibleContent(
    value: Record<string, unknown> | string,
    wave: {
      readonly name: string | null;
      readonly picture: string | null;
      readonly isDirectMessage: boolean;
    }
  ): ReporterVisibleContentSnapshot {
    const parsed =
      typeof value === 'string'
        ? (JSON.parse(value) as Record<string, unknown>)
        : value;
    const parts = Array.isArray(parsed.parts) ? parsed.parts : [];
    return {
      wave_id: typeof parsed.wave_id === 'string' ? parsed.wave_id : null,
      wave_name: wave.name,
      wave_picture: wave.picture,
      wave_is_direct_message: wave.isDirectMessage,
      title: typeof parsed.title === 'string' ? parsed.title : null,
      parts: parts.flatMap((part, index) => {
        if (!part || typeof part !== 'object' || Array.isArray(part)) {
          return [];
        }
        const record = part as Record<string, unknown>;
        const media = Array.isArray(record.media) ? record.media : [];
        const attachments = Array.isArray(record.attachments)
          ? record.attachments
          : [];
        return [
          {
            part_no:
              typeof record.part_no === 'number' ? record.part_no : index + 1,
            content: typeof record.content === 'string' ? record.content : null,
            media: media.flatMap((item) => {
              if (!item || typeof item !== 'object' || Array.isArray(item)) {
                return [];
              }
              const mediaRecord = item as Record<string, unknown>;
              if (
                typeof mediaRecord.url !== 'string' ||
                typeof mediaRecord.mime_type !== 'string'
              ) {
                return [];
              }
              return [
                {
                  url: mediaRecord.url,
                  mime_type: mediaRecord.mime_type
                }
              ];
            }),
            attachments: attachments.flatMap((item) => {
              if (!item || typeof item !== 'object' || Array.isArray(item)) {
                return [];
              }
              const attachment = item as Record<string, unknown>;
              if (
                typeof attachment.original_file_name !== 'string' ||
                typeof attachment.kind !== 'string' ||
                typeof attachment.declared_mime !== 'string'
              ) {
                return [];
              }
              return [
                {
                  original_file_name: attachment.original_file_name,
                  kind: attachment.kind,
                  declared_mime: attachment.declared_mime,
                  detected_mime:
                    typeof attachment.detected_mime === 'string'
                      ? attachment.detected_mime
                      : null,
                  size_bytes:
                    typeof attachment.size_bytes === 'number'
                      ? attachment.size_bytes
                      : null,
                  ipfs_url:
                    typeof attachment.ipfs_url === 'string'
                      ? attachment.ipfs_url
                      : null
                }
              ];
            })
          }
        ];
      })
    };
  }

  private encodeModerationQueueCursor(cursor: ModerationQueueCursor): string {
    return `${cursor.recommendationRank}.${cursor.createdAt}.${cursor.reportId}`;
  }

  private encodeBlockActivityCursor(cursor: BlockActivityCursor): string {
    return `${cursor.createdAt}.${cursor.auditId}`;
  }

  private decodeBlockActivityCursor(value: string): BlockActivityCursor {
    const match = /^(\d+)\.(\d+)$/.exec(value);
    const createdAt = Number(match?.[1]);
    const auditId = match?.[2];
    if (
      !match ||
      !Number.isSafeInteger(createdAt) ||
      createdAt < 0 ||
      !auditId
    ) {
      throw new BadRequestException('Invalid block activity cursor');
    }
    return { createdAt, auditId };
  }

  private decodeModerationQueueCursor(value: string): ModerationQueueCursor {
    const match =
      /^([0-2])\.(\d+)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
        value
      );
    const recommendationRank = Number(match?.[1]);
    const createdAt = Number(match?.[2]);
    const reportId = match?.[3];
    if (
      !match ||
      !Number.isSafeInteger(recommendationRank) ||
      !Number.isSafeInteger(createdAt) ||
      createdAt < 0 ||
      !reportId
    ) {
      throw new BadRequestException('Invalid moderation queue cursor');
    }
    return { recommendationRank, createdAt, reportId };
  }

  private encodeUserModerationReportCursor(
    cursor: UserModerationReportCursor
  ): string {
    return `${cursor.createdAt}.${cursor.reportId}`;
  }

  private decodeUserModerationReportCursor(
    value: string
  ): UserModerationReportCursor {
    const match =
      /^(\d+)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
        value
      );
    const createdAt = Number(match?.[1]);
    const reportId = match?.[2];
    if (
      !match ||
      !Number.isSafeInteger(createdAt) ||
      createdAt < 0 ||
      !reportId
    ) {
      throw new BadRequestException('Invalid user report cursor');
    }
    return { createdAt, reportId };
  }

  private encodeModeratedProfileCursor(input: {
    updatedAt: number;
    profileId: string;
  }): string {
    return `${input.updatedAt}.${input.profileId}`;
  }

  private decodeModeratedProfileCursor(value: string): {
    updatedAt: number;
    profileId: string;
  } {
    const match = /^(\d+)\.(.+)$/.exec(value);
    const updatedAt = Number(match?.[1]);
    const profileId = match?.[2]?.trim();
    if (
      !match ||
      !Number.isSafeInteger(updatedAt) ||
      updatedAt < 0 ||
      !profileId
    ) {
      throw new BadRequestException('Invalid moderation profile cursor');
    }
    return { updatedAt, profileId };
  }

  private connectionOptions(connection?: ConnectionWrapper<any>) {
    return connection ? { wrappedConnection: connection } : undefined;
  }

  /** Per-list budgets for a statement with two IN lists. */
  private pairChunkBudgets(
    firstBytes: number,
    secondBytes: number
  ): [number, number] {
    const half = SQL_IN_LIST_CHUNK_BYTES / 2;
    if (firstBytes <= half)
      return [firstBytes || 1, SQL_IN_LIST_CHUNK_BYTES - firstBytes];
    if (secondBytes <= half)
      return [SQL_IN_LIST_CHUNK_BYTES - secondBytes, secondBytes || 1];
    return [half, half];
  }

  /**
   * Splits a per-row IN-list read so no statement exceeds the RDS Proxy pinning
   * size. Chunks run one at a time on a caller-owned connection.
   */
  private inListChunks<R>(
    values: readonly string[],
    connection: ConnectionWrapper<unknown> | undefined,
    query: (chunk: string[]) => Promise<R[]>,
    maxBytes = SQL_IN_LIST_CHUNK_BYTES
  ): Promise<R[]> {
    return querySqlInListChunks(values, query, {
      maxBytes,
      sequential: !!connection
    });
  }

  private async withTransaction<T>(
    connection: ConnectionWrapper<any> | undefined,
    executable: (connection: ConnectionWrapper<any>) => Promise<T>
  ): Promise<T> {
    return connection
      ? executable(connection)
      : this.executeNativeQueriesInTransaction(executable);
  }
}

export const contentModerationDb = new ContentModerationDb(dbSupplier);
