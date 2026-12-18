import {
  CHAIN_POLL_METADATA_KEY,
  CHAIN_POLL_METADATA_KEYS
} from '@/drops/chain-poll-pointer';
import { inSequence } from '@/db/in-sequence';
import { collapsedDropReplyExistsSql } from '@/drops/collapsed-drop-reply.sql';
import {
  competitionVoteActivityLogsSql,
  profileActivityWithVoteHistorySql
} from '@/competitions/competition-vote-activity-history';
import {
  recordWebSocketEvent,
  withWebSocketMutation
} from '@/websocket-outbox/outbox.db';
import {
  publicCompetitionDropSql,
  competitionAnonymityViewerId
} from '@/competitions/competition-anonymity';
import {
  DropSearchCursor,
  GLOBAL_SEARCH_QUERY_BUDGET_MS
} from './drop-search-cursor';
import {
  isLegacyCompetitionGetFacadeScope,
  legacyGetView,
  withoutLegacyCompetitionGetFacade
} from '@/competitions/legacy-competition-get-facade';
import {
  legacyAuthorWaveParticipationSql,
  legacyParticipantCandidatesCte
} from '@/competitions/legacy-typed-drops';
import { PushNotificationCancellationsDb } from '@/notifications/push-notification-cancellations.db';
import { waveReadAccessSql } from '@/waves/wave-read-access-sql';
import { isQueryTimeout } from '@/db/query-timeout';
import {
  forgetWaveLogIndex,
  isMissingHintedIndex,
  waveLogIndexUsable,
  waveLogsByTypeSql
} from '@/drops/wave-log-index';
import { sqlInListBytes } from '@/db/sql-in-list-chunks';
import {
  ViewerGroupsCte,
  viewerGroupsCteSupported,
  viewerGroupsWorthSharing
} from '@/waves/viewer-groups-cte';
import { viewerGroupSets } from '@/waves/viewer-group-sets';
import {
  userGroupsService,
  UserGroupsService
} from '../api-serverless/src/community-members/user-groups.service';
import { ApiDropSearchStrategy } from '../api-serverless/src/generated/models/ApiDropSearchStrategy';
import { PageSortDirection } from '../api-serverless/src/page-request';
import { assertUnreachable } from '../assertions';
import { collections } from '../collections';
import {
  ACTIVITY_EVENTS_TABLE,
  ART_CURATION_TOKEN_WATCH_DROPS_TABLE,
  ART_CURATION_TOKEN_WATCHES_TABLE,
  DELETED_DROPS_TABLE,
  DROP_BOOSTS_TABLE,
  DROP_CURATIONS_TABLE,
  DROP_MEDIA_UPLOADS_TABLE,
  DROP_MEDIA_TABLE,
  DROP_MENTIONED_GROUPS_TABLE,
  DROP_MENTIONED_WAVES_TABLE,
  DROP_METADATA_TABLE,
  DROP_NFT_LINKS_TABLE,
  DROP_RANK_TABLE,
  DROP_REAL_VOTER_VOTE_IN_TIME_TABLE,
  DROP_REFERENCED_NFTS_TABLE,
  DROP_RELATIONS_TABLE,
  DROP_VOTER_STATE_TABLE,
  DROPS_MENTIONS_TABLE,
  DROPS_PARTS_TABLE,
  DROPS_TABLE,
  COMPETITION_ENTRIES_TABLE,
  COMPETITIONS_TABLE,
  IDENTITIES_TABLE,
  IDENTITY_SUBSCRIPTIONS_TABLE,
  NFT_LINKS_TABLE,
  PROFILE_WAVES_TABLE,
  PROFILES_TABLE,
  PROFILES_ACTIVITY_LOGS_TABLE,
  RATINGS_TABLE,
  TDH_NFT_TABLE,
  WAVE_CURATIONS_TABLE,
  WAVE_DROPPER_METRICS_TABLE,
  WAVE_LEADERBOARD_ENTRIES_TABLE,
  WAVE_METRICS_TABLE,
  WAVE_VOTING_CREDIT_NFTS_TABLE,
  WAVES_DECISION_WINNER_DROPS_TABLE,
  WAVES_TABLE,
  WINNER_DROP_VOTER_VOTES_TABLE
} from '@/constants';
import { ActivityEventTargetType } from '../entities/IActivityEvent';
import { DeletedDropEntity } from '../entities/IDeletedDrop';
import {
  DropBoostEntity,
  DropEntity,
  DropGroupMentionEntity,
  DropMediaEntity,
  DropMentionedWaveEntity,
  DropMentionEntity,
  DropMetadataEntity,
  DropPartEntity,
  DropReferencedNftEntity,
  DropType
} from '../entities/IDrop';
import { DropRelationEntity } from '../entities/IDropRelation';
import { DropVoterStateEntity } from '../entities/IDropVoterState';
import {
  ProfileActivityLog,
  ProfileActivityLogType
} from '../entities/IProfileActivityLog';
import { WaveCreditScope, WaveCreditType, WaveEntity } from '../entities/IWave';
import { WaveDecisionWinnerDropWithSaleEntity } from '@/entities/IWaveDecision';
import { WinnerDropVoterVoteEntity } from '../entities/IWinnerDropVoterVote';
import { DropGroupMention } from '@/entities/IWaveGroupNotificationSubscription';
import { RequestContext } from '../request.context';
import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService
} from '../sql-executor';
import { Time, Timer } from '../time';
import { DbPoolName } from '@/db-query.options';
import { invalidateWaveUnreadCacheForWaveAfterCommit } from '@/api/waves/wave-unread-cache';

const mysql = require('mysql2');

/** Upper bound for reading a whole wave's activity logs. */
export const WAVE_LOG_QUERY_BUDGET_MS = 5000;
const PAL_TARGET_TYPE_CREATED_AT_INDEX = 'idx_pal_target_type_created_at';

const RECENT_DROP_SEARCH_WINDOW_DAYS = 2;
const RECENT_DROP_SEARCH_BUDGET_MS = 2200;
const DROP_SEARCH_WAVE_DATE_INDEX = 'idx_drop_wave_created_at';
const DROP_SEARCH_PREFIX_MATCH_SQL =
  'MATCH(p.content) AGAINST (:term IN BOOLEAN MODE) > 0';
const DROP_SEARCH_PHRASE_MATCH_SQL = String.raw`LOWER(p.content) LIKE LOWER(CONCAT('%', :likeTerm, '%')) ESCAPE '\\'`;

interface DropSearchParams {
  wave_id?: string;
  group_ids_user_is_eligible_for?: string[];
  cursor?: DropSearchCursor;
  term?: string;
  author_id?: string;
  after?: number;
  before?: number;
  limit: number;
  offset: number;
}

export type CurationDropEntity = DropEntity & {
  readonly drop_priority_order: number | null;
};

export interface DropReplyPreview {
  readonly id: string;
  readonly serial_no: number;
  readonly drop_type: DropType;
  readonly content: string | null;
  readonly author_handle: string | null;
  readonly author_pfp: string | null;
}

export interface AuthorWaveParticipation {
  readonly is_participant: boolean;
  readonly is_winner: boolean;
}

export interface ReleaseNoteDropReference {
  readonly id: string;
  readonly serial_no: number;
  readonly content: string | null;
  readonly run_number: string | null;
  readonly deployed_at: string | null;
}

export interface WaveSearchAuthor {
  readonly id: string;
  readonly handle: string;
  readonly pfp: string | null;
}

export type AuthorWaveParticipationByWave = Record<
  string,
  Record<string, AuthorWaveParticipation>
>;

export class DropsDb extends LazyDbAccessCompatibleService {
  private getDropEntitySelectFields(alias: string): string {
    return [
      'serial_no',
      'id',
      'wave_id',
      'author_id',
      'created_at',
      'updated_at',
      'title',
      'parts_count',
      'reply_to_drop_id',
      'reply_to_part_id',
      'drop_type',
      'signature',
      'hide_link_preview',
      'collapse_replies'
    ]
      .map((column) => `${alias}.${column} as ${column}`)
      .join(', ');
  }

  async getDropsByIds(
    ids: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<DropEntity[]> {
    if (!ids.length) {
      return [];
    }
    return this.db.execute(
      `select * from ${DROPS_TABLE} where id in (:ids)`,
      {
        ids
      },
      connection ? { wrappedConnection: connection } : undefined
    );
  }

  /**
   * The serial of the drop before `serialNo` in the wave, or null (waves 1.5
   * gap marker). It reads the primary so it sees the drop just committed, and
   * uses idx_drop_wave_serial_no.
   */
  async findPreviousSerialNo(
    { waveId, serialNo }: { waveId: string; serialNo: number },
    ctx: RequestContext
  ): Promise<number | null> {
    const row = await this.db.oneOrNull<{ prev: number | string | null }>(
      `select max(serial_no) as prev from ${DROPS_TABLE}
       where wave_id = :waveId and serial_no < :serialNo`,
      { waveId, serialNo },
      { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
    );
    const prev = row?.prev;
    return prev === null || prev === undefined ? null : Number(prev);
  }

  async findAuthorWaveParticipationByDropContexts(
    dropContexts: Pick<DropEntity, 'wave_id' | 'author_id'>[],
    ctx: RequestContext
  ): Promise<AuthorWaveParticipationByWave> {
    if (!dropContexts.length) {
      return {};
    }

    ctx.timer?.start(
      `${this.constructor.name}->findAuthorWaveParticipationByDropContexts`
    );
    try {
      const authorIdsByWave = new Map<string, Set<string>>();
      for (const dropContext of dropContexts) {
        const authorIds = authorIdsByWave.get(dropContext.wave_id) ?? new Set();
        authorIds.add(dropContext.author_id);
        authorIdsByWave.set(dropContext.wave_id, authorIds);
      }

      const result: AuthorWaveParticipationByWave = {};
      const authorIds = new Set<string>();
      for (const [waveId, waveAuthorIds] of Array.from(
        authorIdsByWave.entries()
      )) {
        result[waveId] = {};
        for (const authorId of Array.from(waveAuthorIds)) {
          authorIds.add(authorId);
          result[waveId][authorId] = {
            is_participant: false,
            is_winner: false
          };
        }
      }

      type ParticipationRow = {
        wave_id: string;
        author_id: string;
        is_participant: number;
        is_winner: number;
      };
      const waveIds = Array.from(authorIdsByWave.keys());
      // Inside the legacy GET facade, drop_type comes from competition
      // entries. Reading legacy_get_drops for it scans every drop by the
      // authors in the waves, so read base tables with the view's rows.
      const rows = isLegacyCompetitionGetFacadeScope()
        ? await withoutLegacyCompetitionGetFacade(() =>
            this.db.execute<ParticipationRow>(
              legacyAuthorWaveParticipationSql({
                waveIds: ':wave_ids',
                authorIds: ':author_ids'
              }),
              { wave_ids: waveIds, author_ids: Array.from(authorIds) },
              { wrappedConnection: ctx.connection }
            )
          )
        : await this.db.execute<ParticipationRow>(
            `
          select wave_id,
                 author_id,
                 max(case when drop_type = :participant_type then 1 else 0 end) as is_participant,
                 max(case when drop_type = :winner_type then 1 else 0 end) as is_winner
          from ${DROPS_TABLE}
          where wave_id in (:wave_ids)
            and author_id in (:author_ids)
            and drop_type in (:participant_type, :winner_type)
          group by wave_id, author_id
        `,
            {
              wave_ids: waveIds,
              author_ids: Array.from(authorIds),
              participant_type: DropType.PARTICIPATORY,
              winner_type: DropType.WINNER
            },
            { wrappedConnection: ctx.connection }
          );

      for (const row of rows) {
        const requestedParticipation = result[row.wave_id]?.[row.author_id];
        if (!requestedParticipation) {
          continue;
        }
        result[row.wave_id][row.author_id] = {
          is_participant: Boolean(row.is_participant),
          is_winner: Boolean(row.is_winner)
        };
      }
      return result;
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->findAuthorWaveParticipationByDropContexts`
      );
    }
  }

  async findWaveCompetitionDropsByAuthor(
    {
      wave_id,
      author_id,
      drop_type,
      limit,
      offset
    }: {
      readonly wave_id: string;
      readonly author_id: string;
      readonly drop_type: DropType.PARTICIPATORY | DropType.WINNER;
      readonly limit: number;
      readonly offset: number;
    },
    ctx: RequestContext
  ): Promise<DropEntity[]> {
    const timerLabel = `${this.constructor.name}->findWaveCompetitionDropsByAuthor`;
    ctx.timer?.start(timerLabel);
    try {
      return await this.db.execute<DropEntity>(
        `
          select *
          from ${DROPS_TABLE} d
          where wave_id = :wave_id
            and author_id = :author_id
            and ${publicCompetitionDropSql('d', 'anonymityViewerId')}
            and drop_type = :drop_type
          order by created_at asc, serial_no asc, id asc
          limit :limit offset :offset
        `,
        {
          wave_id,
          author_id,
          drop_type,
          limit,
          offset,
          anonymityViewerId: competitionAnonymityViewerId(ctx) ?? null
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerLabel);
    }
  }

  async findWaveChatDropsByAuthorForUpdate(
    {
      waveId,
      authorId
    }: {
      readonly waveId: string;
      readonly authorId: string;
    },
    ctx: RequestContext
  ): Promise<DropEntity[]> {
    if (!ctx.connection) {
      throw new Error(
        'findWaveChatDropsByAuthorForUpdate requires a connection'
      );
    }
    const timerName = `${this.constructor.name}->findWaveChatDropsByAuthorForUpdate`;
    ctx.timer?.start(timerName);
    try {
      return await this.db.execute<DropEntity>(
        `
          select *
          from ${DROPS_TABLE}
          where wave_id = :waveId
            and author_id = :authorId
            and drop_type = :dropType
          order by serial_no asc, id asc
          for update
        `,
        {
          waveId,
          authorId,
          dropType: DropType.CHAT
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerName);
    }
  }

  async getDropPartOnes(
    dropIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, DropPartEntity>> {
    if (!dropIds.length) {
      return {};
    }
    ctx.timer?.start(`${this.constructor.name}->getDropPartOnes`);
    try {
      const rows = await this.db.execute<DropPartEntity>(
        `
        select *
        from ${DROPS_PARTS_TABLE}
        where drop_id in (:dropIds)
          and drop_part_id = 1
      `,
        { dropIds },
        { wrappedConnection: ctx.connection }
      );
      return rows.reduce(
        (acc, row) => {
          acc[row.drop_id] = row;
          return acc;
        },
        {} as Record<string, DropPartEntity>
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getDropPartOnes`);
    }
  }

  async getDropPartOneMedia(
    dropIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, DropMediaEntity[]>> {
    if (!dropIds.length) {
      return {};
    }
    ctx.timer?.start(`${this.constructor.name}->getDropPartOneMedia`);
    try {
      const rows = await this.db.execute<DropMediaEntity>(
        `
        select dm.*,
               CASE
                 WHEN dm.media_upload_id IS NULL THEN 'ready'
                 ELSE COALESCE(dmu.status, 'failed')
               END as media_status,
               dmu.error_reason as media_error,
               dmu.width as media_width,
               dmu.height as media_height,
               dmu.thumbhash as media_thumbhash
        from ${DROP_MEDIA_TABLE} dm
             left join ${DROP_MEDIA_UPLOADS_TABLE} dmu on dmu.id = dm.media_upload_id
        where dm.drop_id in (:dropIds)
          and dm.drop_part_id = 1
        order by dm.id asc
      `,
        { dropIds },
        { wrappedConnection: ctx.connection }
      );
      return rows.reduce(
        (acc, row) => {
          const media = acc[row.drop_id] ?? [];
          media.push(row);
          acc[row.drop_id] = media;
          return acc;
        },
        {} as Record<string, DropMediaEntity[]>
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getDropPartOneMedia`);
    }
  }

  async findDropPartByDropIdAndPartNo(
    dropId: string,
    partNo: number,
    ctx: RequestContext
  ): Promise<DropPartEntity | null> {
    const timerKey = `${this.constructor.name}->findDropPartByDropIdAndPartNo`;
    ctx.timer?.start(timerKey);
    try {
      return await this.db.oneOrNull<DropPartEntity>(
        `
        select *
        from ${DROPS_PARTS_TABLE}
        where drop_id = :dropId
          and drop_part_id = :partNo
      `,
        { dropId, partNo },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async findDropPartMedia(
    dropId: string,
    partNo: number,
    ctx: RequestContext
  ): Promise<DropMediaEntity[]> {
    const timerKey = `${this.constructor.name}->findDropPartMedia`;
    ctx.timer?.start(timerKey);
    try {
      return await this.db.execute<DropMediaEntity>(
        `
        select dm.*,
               CASE
                 WHEN dm.media_upload_id IS NULL THEN 'ready'
                 ELSE COALESCE(dmu.status, 'failed')
               END as media_status,
               dmu.error_reason as media_error,
               dmu.width as media_width,
               dmu.height as media_height,
               dmu.thumbhash as media_thumbhash
        from ${DROP_MEDIA_TABLE} dm
             left join ${DROP_MEDIA_UPLOADS_TABLE} dmu on dmu.id = dm.media_upload_id
        where dm.drop_id = :dropId
          and dm.drop_part_id = :partNo
        order by dm.id asc
      `,
        { dropId, partNo },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async getReplyPreviewsByDropIds(
    dropIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, DropReplyPreview>> {
    if (!dropIds.length) {
      return {};
    }
    ctx.timer?.start(`${this.constructor.name}->getReplyPreviewsByDropIds`);
    try {
      const rows = await this.db.execute<DropReplyPreview>(
        `
        select
          d.id,
          d.serial_no,
          d.drop_type,
          dp.content,
          i.handle as author_handle,
          i.pfp as author_pfp
        from ${DROPS_TABLE} d
        left join ${DROPS_PARTS_TABLE} dp
          on dp.drop_id = d.id
          and dp.drop_part_id = 1
        left join ${IDENTITIES_TABLE} i
          on i.profile_id = d.author_id
        where d.id in (:dropIds)
      `,
        { dropIds },
        { wrappedConnection: ctx.connection }
      );
      return rows.reduce(
        (acc, row) => {
          acc[row.id] = row;
          return acc;
        },
        {} as Record<string, DropReplyPreview>
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getReplyPreviewsByDropIds`);
    }
  }

  private getVisibleWaveFilterSql(groupIdsUserIsEligibleFor: string[]): string {
    return waveReadAccessSql(
      'w',
      groupIdsUserIsEligibleFor.length > 0,
      'groupsUserIsEligibleFor'
    );
  }

  async insertDrop(
    newDropEntity: NewDropEntity,
    connection: ConnectionWrapper<any>,
    options: { deferMetrics?: boolean } = {}
  ) {
    const dropId = newDropEntity.id;
    const waveId = newDropEntity.wave_id;
    const replyToDropId = newDropEntity.reply_to_drop_id;
    const newDropSerialNo = newDropEntity.serial_no;
    const hideLinkPreview = newDropEntity.hide_link_preview ?? false;
    await this.db.execute(
      `insert into ${DROPS_TABLE} (id,
                                   author_id,
                                   drop_type,
                                   wave_id,
                                   created_at,
                                   updated_at,
                                   title,
                                   parts_count,
                                   signature,
                                   is_additional_action_promised,
                                   hide_link_preview,
                                   collapse_replies,
                                   reply_to_drop_id,
                                   reply_to_part_id${
                                     newDropSerialNo !== null
                                       ? `, serial_no`
                                       : ``
                                   })
       values (:id,
               :author_id,
               :drop_type,
               :wave_id,
               :created_at,
               :updated_at,
               :title,
               :parts_count,
               :signature,
               :is_additional_action_promised,
               :hide_link_preview,
               :collapse_replies,
               :reply_to_drop_id,
               :reply_to_part_id
            ${newDropSerialNo !== null ? `, :serial_no` : ``})`,

      {
        ...newDropEntity,
        hide_link_preview: hideLinkPreview,
        collapse_replies: newDropEntity.collapse_replies ?? false
      },
      { wrappedConnection: connection }
    );
    if (replyToDropId) {
      const serialNo = await this.db
        .oneOrNull<{
          serial_no: number;
        }>(
          `select serial_no from ${DROPS_TABLE} where id = :id and wave_id = :wave_id`,
          { id: dropId, wave_id: waveId },
          { wrappedConnection: connection }
        )
        .then((it) => {
          if (!it) {
            throw new Error(`Drop ${dropId} serial number was not found`);
          }
          return it.serial_no;
        });
      const existingDropRelations = await this.db.execute<DropRelationEntity>(
        `select * from ${DROP_RELATIONS_TABLE} where child_id = :child_id and wave_id = :wave_id`,
        {
          child_id: replyToDropId,
          wave_id: waveId
        },
        { wrappedConnection: connection }
      );
      const newRelations: Omit<DropRelationEntity, 'id'>[] =
        existingDropRelations.map((it) => ({
          ...it,
          id: undefined,
          child_id: dropId,
          child_serial_no: serialNo,
          waveId: waveId
        }));
      newRelations.push({
        parent_id: replyToDropId,
        child_id: dropId,
        child_serial_no: serialNo,
        wave_id: waveId
      });
      await this.db.execute(
        `delete from ${DROP_RELATIONS_TABLE} where child_id = :id`,
        { id: dropId },
        { wrappedConnection: connection }
      );
      const insertRelationsSql = `
          insert into ${DROP_RELATIONS_TABLE} (parent_id,
                                               child_id,
                                               child_serial_no,
                                               wave_id)
          values ${newRelations
            .map(
              (relation) =>
                `(${mysql.escape(relation.parent_id)}, ${mysql.escape(
                  relation.child_id
                )}, ${mysql.escape(relation.child_serial_no)}, ${mysql.escape(
                  relation.wave_id
                )})`
            )
            .join(', ')}
      `;
      await this.db.execute(
        insertRelationsSql,
        {},
        { wrappedConnection: connection }
      );
    }
    if (!options.deferMetrics) {
      await this.applyInsertedDropMetricsDelta(newDropEntity, { connection });
    }
    // Every drop insert (API, bots, alerts) moves the wave's cached unread
    // summaries once its transaction commits.
    await invalidateWaveUnreadCacheForWaveAfterCommit(waveId, connection);
  }

  async applyInsertedDropMetricsDelta(
    drop: Pick<DropEntity, 'wave_id' | 'author_id' | 'drop_type'>,
    ctx: RequestContext
  ) {
    // These shared rows serialize concurrent drops in the same wave. Call this
    // at the transaction tail so their locks are released as soon as possible.
    // Keep wave before dropper metrics in insert and delete paths to avoid lock
    // order inversion.
    const timerName = `${this.constructor.name}->applyInsertedDropMetricsDelta`;
    ctx.timer?.start(timerName);
    try {
      const now = Time.currentMillis();
      const chatDropsDelta = drop.drop_type === DropType.CHAT ? 1 : 0;
      const participatoryDropsDelta =
        drop.drop_type === DropType.PARTICIPATORY ? 1 : 0;
      await this.db.execute(
        `
          insert into ${WAVE_METRICS_TABLE}
          (wave_id, drops_count, subscribers_count, participatory_drops_count, latest_drop_timestamp)
          values (:waveId, :chatDropsDelta, 0, :participatoryDropsDelta, :now)
          on duplicate key update drops_count = (drops_count + :chatDropsDelta),
                                  participatory_drops_count = (participatory_drops_count + :participatoryDropsDelta),
                                  latest_drop_timestamp = :now
        `,
        {
          waveId: drop.wave_id,
          chatDropsDelta,
          participatoryDropsDelta,
          now
        },
        { wrappedConnection: ctx.connection }
      );
      await this.db.execute(
        `
          insert into ${WAVE_DROPPER_METRICS_TABLE}
          (wave_id, dropper_id, drops_count, participatory_drops_count, latest_drop_timestamp)
          values (:waveId, :dropperId, :chatDropsDelta, :participatoryDropsDelta, :now)
          on duplicate key update drops_count = (drops_count + :chatDropsDelta),
                                  participatory_drops_count = (participatory_drops_count + :participatoryDropsDelta),
                                  latest_drop_timestamp = :now
        `,
        {
          waveId: drop.wave_id,
          dropperId: drop.author_id,
          chatDropsDelta,
          participatoryDropsDelta,
          now
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerName);
    }
  }

  async insertMentions(
    mentions: Omit<DropMentionEntity, 'id'>[],
    connection: ConnectionWrapper<any>
  ) {
    for (const mention of mentions) {
      await this.db.execute(
        `insert into ${DROPS_MENTIONS_TABLE} (drop_id,
                                              mentioned_profile_id,
                                              handle_in_content,
                                              wave_id)
         values (:drop_id,
                 :mentioned_profile_id,
                 :handle_in_content,
                 :wave_id)`,
        mention,
        { wrappedConnection: connection }
      );
    }
  }

  async insertMentionedWaves(
    mentionedWaves: Omit<DropMentionedWaveEntity, 'id'>[],
    ctx: RequestContext
  ) {
    const distinctEntities = collections.distinctBy(
      mentionedWaves,
      (w) => `${w.wave_id}-${w.drop_id}-${w.wave_name_in_content}`
    );
    ctx.timer?.start(`${this.constructor.name}->insertMentionedWaves`);
    try {
      await this.db.bulkInsert(
        DROP_MENTIONED_WAVES_TABLE,
        distinctEntities,
        ['wave_id', 'drop_id', 'wave_name_in_content'],
        ctx
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->insertMentionedWaves`);
    }
  }

  async insertDropGroupMentions(
    mentions: DropGroupMentionEntity[],
    ctx: RequestContext
  ) {
    const distinctEntities = collections.distinctBy(
      mentions,
      (mention) => `${mention.drop_id}-${mention.mentioned_group}`
    );
    if (!distinctEntities.length) {
      return;
    }
    ctx.timer?.start(`${this.constructor.name}->insertDropGroupMentions`);
    try {
      await this.db.bulkInsert(
        DROP_MENTIONED_GROUPS_TABLE,
        distinctEntities,
        ['drop_id', 'mentioned_group'],
        ctx
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->insertDropGroupMentions`);
    }
  }

  async insertReferencedNfts(
    references: Omit<DropReferencedNftEntity, 'id'>[],
    connection: ConnectionWrapper<any>,
    timer?: Timer
  ) {
    timer?.start('dropsDb->insertReferencedNfts');
    await inSequence(
      references.map(
        (reference) => () =>
          this.db.execute(
            `insert into ${DROP_REFERENCED_NFTS_TABLE} (drop_id,
                                                      contract,
                                                      token,
                                                      name,
                                                      wave_id)
           values (:drop_id,
                   :contract,
                   :token,
                   :name,
                   :wave_id)`,
            reference,
            { wrappedConnection: connection }
          )
      )
    );
    timer?.stop('dropsDb->insertReferencedNfts');
  }

  async insertDropMetadata(
    metadatas: Omit<DropMetadataEntity, 'id'>[],
    connection: ConnectionWrapper<any>,
    timer?: Timer
  ) {
    timer?.start(`dropsDb->insertDropMetadata`);
    await inSequence(
      metadatas.map(
        (metadata) => () =>
          this.db.execute(
            `insert into ${DROP_METADATA_TABLE} (drop_id,
                                               data_key,
                                               data_value,
                                               wave_id)
           values (:drop_id,
                   :data_key,
                   :data_value,
                   :wave_id)`,
            metadata,
            { wrappedConnection: connection }
          )
      )
    );
    timer?.stop(`dropsDb->insertDropMetadata`);
  }

  async findDropById(
    id: string,
    connection?: ConnectionWrapper<any>,
    forUpdate = false
  ): Promise<DropEntity | null> {
    const opts = connection ? { wrappedConnection: connection } : {};
    return this.db.oneOrNull<DropEntity>(
      `
        select d.* from ${DROPS_TABLE} d where d.id = :id ${forUpdate ? 'for update' : ''}
        `,
      {
        id
      },
      opts
    );
  }

  /** A saved-post receipt may identify only a publicly readable drop. */
  async findPublicDropReceipt(
    id: string,
    connection: ConnectionWrapper<any>
  ): Promise<Pick<DropEntity, 'id' | 'wave_id' | 'author_id'> | null> {
    return this.db.oneOrNull<Pick<DropEntity, 'id' | 'wave_id' | 'author_id'>>(
      `select d.id, d.wave_id, d.author_id
         from ${DROPS_TABLE} d
         join ${WAVES_TABLE} w on w.id = d.wave_id
         left join ${WAVES_TABLE} p on p.id = w.parent_wave_id
        where d.id = :id
          and ${waveReadAccessSql('w', false)}
          and w.is_direct_message = 0
          and (w.parent_wave_id is null or p.is_direct_message = 0)`,
      { id },
      { wrappedConnection: connection }
    );
  }

  async findDropByIdWithEligibilityCheck(
    id: string,
    group_ids_user_is_eligible_for: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<DropEntity | null> {
    const opts = connection ? { wrappedConnection: connection } : {};
    return this.db.oneOrNull<DropEntity>(
      `
        select d.* from ${DROPS_TABLE} d
         join waves w on d.wave_id = w.id and ${waveReadAccessSql('w', group_ids_user_is_eligible_for.length > 0, 'group_ids_user_is_eligible_for')}
         where d.id = :id
        `,
      {
        id,
        group_ids_user_is_eligible_for
      },
      opts
    );
  }

  /**
   * The drops among `ids` the caller may read: the same wave read rule as
   * findDropByIdWithEligibilityCheck, for several ids in one query.
   */
  async findDropsByIdsWithEligibilityCheck(
    ids: string[],
    group_ids_user_is_eligible_for: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<DropEntity[]> {
    if (!ids.length) {
      return [];
    }
    const opts = connection ? { wrappedConnection: connection } : {};
    return this.db.execute<DropEntity>(
      `
        select d.* from ${DROPS_TABLE} d
         join waves w on d.wave_id = w.id and ${waveReadAccessSql('w', group_ids_user_is_eligible_for.length > 0, 'group_ids_user_is_eligible_for')}
         where d.id in (:ids)
        `,
      {
        ids,
        group_ids_user_is_eligible_for
      },
      opts
    );
  }

  async findDropByIdWithoutEligibilityCheck(
    id: string,
    connection?: ConnectionWrapper<any>
  ): Promise<DropEntity | null> {
    const opts = connection ? { wrappedConnection: connection } : {};
    return this.db
      .execute(
        `
        select d.* from ${DROPS_TABLE} d
         where d.id = :id
        `,
        {
          id
        },
        opts
      )
      .then((it) => it[0] ?? null);
  }

  async findLatestDrops(
    {
      amount,
      serial_no_less_than,
      group_ids_user_is_eligible_for,
      group_id,
      wave_id,
      curation_id,
      curation_name,
      author_id,
      include_replies,
      drop_type,
      ids,
      serial_nos,
      contains_media,
      public_only = false
    }: {
      group_id: string | null;
      group_ids_user_is_eligible_for: string[];
      serial_no_less_than: number | null;
      amount: number;
      wave_id: string | null;
      curation_id?: string | null;
      curation_name?: string | null;
      author_id: string | null;
      include_replies: boolean;
      drop_type: DropType | null;
      ids: string[] | null;
      serial_nos: number[] | null;
      contains_media: boolean;
      public_only?: boolean;
    },
    ctx: RequestContext
  ): Promise<DropEntity[]> {
    const serialNoLessThan = serial_no_less_than ?? Number.MAX_SAFE_INTEGER;
    // Public-only scope must ignore viewer membership for both wave and parent visibility.
    const includeEligibleGroups =
      !public_only && group_ids_user_is_eligible_for.length > 0;
    if (
      group_id === null &&
      !wave_id &&
      !curation_id &&
      !curation_name &&
      !author_id &&
      !drop_type &&
      !ids?.length &&
      !serial_nos?.length
    ) {
      return this.findUnfilteredLatestDrops({
        amount,
        serialNoLessThan,
        includeEligibleGroups,
        group_ids_user_is_eligible_for,
        include_replies,
        contains_media,
        public_only
      });
    }
    const sqlAndParams = await userGroupsService.getSqlAndParamsByGroupId(
      group_id,
      ctx
    );
    if (!sqlAndParams) {
      return [];
    }
    const curationFilter = curation_id
      ? `and exists (
          select 1 from ${DROP_CURATIONS_TABLE} dc
          where dc.drop_id = d.id and dc.curation_id = :curation_id
        )`
      : '';
    const curationJoin = curation_name
      ? `join ${DROP_CURATIONS_TABLE} dc on dc.drop_id = d.id and dc.wave_id = d.wave_id
         join ${WAVE_CURATIONS_TABLE} wc on wc.id = dc.curation_id and wc.name = :curation_name`
      : '';
    const sql = `${sqlAndParams.sql} select d.* from ${DROPS_TABLE} d
         ${curationJoin}
         join ${
           UserGroupsService.GENERATED_VIEW
         } cm on cm.profile_id = d.author_id
         join ${legacyGetView(WAVES_TABLE)} w on d.wave_id = w.id and ${waveReadAccessSql('w', includeEligibleGroups, 'groupsUserIsEligibleFor')} ${wave_id ? `and w.id = :wave_id` : ``}
         ${public_only ? 'and coalesce(w.is_direct_message, false) = false' : ''}
         where ${
           drop_type ? ` d.drop_type = :drop_type and ` : ``
         } d.serial_no < :serialNoLessThan ${
           !include_replies && !serial_nos?.length
             ? `and reply_to_drop_id is null`
             : ``
         } ${author_id ? ` and d.author_id = :author_id and ${publicCompetitionDropSql('d', 'anonymityViewerId')} ` : ``}${
           ids?.length ? ` and d.id in (:ids) ` : ``
         }${serial_nos?.length ? ` and d.serial_no in (:serial_nos) ` : ``}${
           contains_media
             ? ` and exists (select 1 from ${DROP_MEDIA_TABLE} dm where dm.drop_id = d.id) `
             : ``
         } ${group_id ? `and ${publicCompetitionDropSql('d', 'anonymityViewerId')}` : ''} ${curationFilter} order by d.serial_no desc limit ${amount}`;
    const params: Record<string, any> = {
      ...sqlAndParams.params,
      serialNoLessThan,
      anonymityViewerId: competitionAnonymityViewerId(ctx) ?? null,
      groupsUserIsEligibleFor: group_ids_user_is_eligible_for,
      author_id,
      wave_id,
      curation_id: curation_id ?? null,
      curation_name: curation_name ?? null,
      drop_type,
      ids,
      serial_nos
    };
    return this.db.execute<DropEntity>(sql, params);
  }

  /**
   * findLatestDrops without a wave, group, author, type, curation, id or
   * serial filter. It returns the same rows as the single query, in two steps:
   * the serial numbers are read from the base tables in primary key order
   * (outside the legacy GET facade, whose views are one row per base row for
   * every column read here, so the index hint is kept), then the rows are read
   * by serial number in the caller's scope, as the single query reads them.
   * The identities check is the null group's membership join (every identity).
   */
  private async findUnfilteredLatestDrops({
    amount,
    serialNoLessThan,
    includeEligibleGroups,
    group_ids_user_is_eligible_for,
    include_replies,
    contains_media,
    public_only
  }: {
    amount: number;
    serialNoLessThan: number;
    includeEligibleGroups: boolean;
    group_ids_user_is_eligible_for: string[];
    include_replies: boolean;
    contains_media: boolean;
    public_only: boolean;
  }): Promise<DropEntity[]> {
    const rows = await withoutLegacyCompetitionGetFacade(() =>
      this.db.execute<{ serial_no: number }>(
        `select d.serial_no
         from ${DROPS_TABLE} d force index (PRIMARY)
         where d.serial_no < :serialNoLessThan
           ${include_replies ? '' : 'and d.reply_to_drop_id is null'}
           ${
             contains_media
               ? `and exists (select 1 from ${DROP_MEDIA_TABLE} dm where dm.drop_id = d.id)`
               : ''
           }
           and exists (
             select 1 from ${IDENTITIES_TABLE} i where i.profile_id = d.author_id
           )
           and exists (
             select 1 from ${WAVES_TABLE} w
             where w.id = d.wave_id
               and ${waveReadAccessSql('w', includeEligibleGroups, 'groupsUserIsEligibleFor')}
               ${public_only ? 'and coalesce(w.is_direct_message, false) = false' : ''}
           )
         order by d.serial_no desc
         limit :amount`,
        {
          serialNoLessThan,
          amount,
          groupsUserIsEligibleFor: group_ids_user_is_eligible_for
        }
      )
    );
    return this.findDropsBySerialNosNewestFirst(
      rows.map((row) => row.serial_no)
    );
  }

  /**
   * Full rows by serial number, newest first, in the caller's GET scope.
   * The serial-number query in findUnfilteredLatestDrops is the only visibility gate; this read must not be used on its own.
   */
  private async findDropsBySerialNosNewestFirst(
    serialNos: number[]
  ): Promise<DropEntity[]> {
    if (!serialNos.length) {
      return [];
    }
    return this.db.execute<DropEntity>(
      `select d.* from ${DROPS_TABLE} d
       where d.serial_no in (:serialNos)
       order by d.serial_no desc`,
      { serialNos }
    );
  }

  async findLightDropIdsByWave(
    {
      limit,
      min_serial_no,
      max_serial_no,
      group_ids_user_is_eligible_for,
      wave_id,
      older_first
    }: {
      limit: number;
      min_serial_no: number | null;
      max_serial_no: number | null;
      group_ids_user_is_eligible_for: string[];
      wave_id: string;
      older_first: boolean;
    },
    ctx: RequestContext
  ): Promise<LightDropIdRow[]> {
    const timerLabel = `${this.constructor.name}->findLatestLightDropIdsByWave`;
    ctx.timer?.start(timerLabel);
    const maxSerialNo = max_serial_no ?? Number.MAX_SAFE_INTEGER;
    const minSerialNo = min_serial_no ?? 0;
    const visibleWaveFilter = this.getVisibleWaveFilterSql(
      group_ids_user_is_eligible_for
    );
    try {
      return await this.db.execute<LightDropIdRow>(
        `select d.id, d.serial_no
         from ${DROPS_TABLE} d FORCE INDEX (idx_drop_wave_serial_no)
         where d.wave_id = :wave_id
           and d.serial_no <= :maxSerialNo
           and d.serial_no >= :minSerialNo
           and exists (
             select 1
             from ${legacyGetView(WAVES_TABLE)} w
             where w.id = :wave_id
               and (${visibleWaveFilter})
               and (d.reply_to_drop_id is null or w.chat_replies_collapsed = false)
           )
         order by d.serial_no ${older_first ? 'asc' : 'desc'}
         limit :limit`,
        {
          limit,
          maxSerialNo,
          minSerialNo,
          groupsUserIsEligibleFor: group_ids_user_is_eligible_for,
          wave_id
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerLabel);
    }
  }

  async findVisibleLightDropIds(
    {
      limit,
      older_first,
      min_serial_no,
      max_serial_no,
      group_ids_user_is_eligible_for
    }: {
      limit: number;
      older_first: boolean;
      min_serial_no: number | null;
      max_serial_no: number | null;
      group_ids_user_is_eligible_for: string[];
    },
    ctx: RequestContext
  ): Promise<LightDropIdRow[]> {
    const timerLabel = `${this.constructor.name}->findLatestVisibleLightDropIds`;
    ctx.timer?.start(timerLabel);
    const minSerialNo = min_serial_no ?? 0;
    const maxSerialNo = max_serial_no ?? Number.MAX_SAFE_INTEGER;
    const visibleWaveFilter = this.getVisibleWaveFilterSql(
      group_ids_user_is_eligible_for
    );
    try {
      // Base tables, outside the legacy GET facade: its views would drop the
      // index hint, and they are one row per base row for the columns read.
      return await withoutLegacyCompetitionGetFacade(() =>
        this.db.execute<LightDropIdRow>(
          `select d.id, d.serial_no
         from ${DROPS_TABLE} d FORCE INDEX (PRIMARY)
         where d.serial_no <= :maxSerialNo and d.serial_no >= :minSerialNo
           and exists (
             select 1
             from ${WAVES_TABLE} w
             where w.id = d.wave_id
               and (${visibleWaveFilter})
           )
         order by d.serial_no ${older_first ? 'asc' : 'desc'}
         limit :limit`,
          {
            limit,
            minSerialNo,
            maxSerialNo,
            groupsUserIsEligibleFor: group_ids_user_is_eligible_for
          },
          { wrappedConnection: ctx.connection }
        )
      );
    } finally {
      ctx.timer?.stop(timerLabel);
    }
  }

  async findVisibleDrops(
    {
      limit,
      offset,
      parent_drop_id,
      serial_nos,
      ids,
      group_ids_user_is_eligible_for
    }: {
      limit: number;
      offset: number;
      parent_drop_id: string | null;
      serial_nos: number[] | null;
      ids: string[] | null;
      group_ids_user_is_eligible_for: string[];
    },
    ctx: RequestContext
  ): Promise<DropEntity[]> {
    const timerLabel = `${this.constructor.name}->findVisibleDrops`;
    ctx.timer?.start(timerLabel);
    try {
      // The wave and its parent each check the groups: shared once that and
      // the inlined id lists would reach the pinning size. Only lookups by
      // ids or serials share: those are driven by the drops' keys. Without
      // them the scan is driven by the index range the inlined list builds
      // on visibility_group_id, which a shared table would lose.
      const groups =
        ids?.length || serial_nos?.length
          ? await this.sharedViewerGroups(
              'vd_viewer_groups',
              group_ids_user_is_eligible_for,
              sqlInListBytes(ids ?? []) + sqlInListBytes(serial_nos ?? [])
            )
          : undefined;
      const visibleWaveFilter = waveReadAccessSql(
        'w',
        group_ids_user_is_eligible_for.length > 0,
        'groupsUserIsEligibleFor',
        groups?.setSql
      );
      return await this.db.execute<DropEntity>(
        `${groups ? `with ${groups.cteSql} ` : ''}select d.*
         from ${DROPS_TABLE} d
         ${
           parent_drop_id
             ? `join ${DROP_RELATIONS_TABLE} dr on dr.child_id = d.id and dr.parent_id = :parent_drop_id`
             : ``
         }
         where ${
           parent_drop_id || serial_nos?.length || ids?.length
             ? ``
             : `d.reply_to_drop_id is null and`
         }
          ${serial_nos?.length ? `d.serial_no in (:serial_nos) and` : ``}
          ${ids?.length ? `d.id in (:ids) and` : ``}
           exists (
             select 1
             from ${legacyGetView(WAVES_TABLE)} w
             where w.id = d.wave_id
               and (${visibleWaveFilter})
           )
         order by d.serial_no desc
         limit :limit offset :offset`,
        {
          limit,
          offset,
          parent_drop_id,
          serial_nos,
          ids,
          groupsUserIsEligibleFor: group_ids_user_is_eligible_for,
          ...groups?.params
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerLabel);
    }
  }

  /**
   * Hydrates light drops by id. Drops in waves the viewer cannot read are
   * left out whatever ids are passed in.
   */
  async findLightDropsByIds(
    dropIds: string[],
    groupIdsUserIsEligibleFor: string[],
    ctx: RequestContext
  ): Promise<DropWithMediaAndPart[]> {
    if (!dropIds.length) {
      return [];
    }

    const timerLabel = `${this.constructor.name}->findLightDropsByIds`;
    ctx.timer?.start(timerLabel);
    try {
      const dropFields = this.getDropEntitySelectFields('d');
      const visibleWaveFilter = this.getVisibleWaveFilterSql(
        groupIdsUserIsEligibleFor
      );
      return await this.db.execute<DropWithMediaAndPart>(
        `select ${dropFields},
    dp.drop_part_id as part_drop_part_id,
    dp.content as part_content,
    dp.quoted_drop_id as part_quoted_drop_id,
    dm.medias_json as medias_json,
    w.name as wave_name,
    COALESCE(i.handle, '') as author,
    d.is_additional_action_promised as is_additional_action_promised
    from ${DROPS_TABLE} d
         left join ${DROPS_PARTS_TABLE} dp on dp.drop_id = d.id and dp.drop_part_id = 1
         LEFT JOIN (
            SELECT  drop_id,
                    JSON_ARRAYAGG(
                            -- Layout hints (waves R11-2) merge in only when known:
                            -- JSON_MERGE_PATCH drops keys whose value is null.
                            JSON_MERGE_PATCH(
                              JSON_OBJECT(
                                    'url',       url,
                                    'mime_type', mime_type,
                                    'media_upload_id', media_upload_id,
                                    'media_status', CASE
                                      WHEN media_upload_id IS NULL THEN 'ready'
                                      ELSE COALESCE(media_status, 'failed')
                                    END,
                                    'media_error', media_error
                              ),
                              JSON_OBJECT(
                                    'width', IF(media_width > 0 AND media_height > 0, media_width, NULL),
                                    'height', IF(media_width > 0 AND media_height > 0, media_height, NULL),
                                    'thumbhash', media_thumbhash
                              )
                            )
                    ) AS medias_json
            FROM    (
              SELECT dm.*, dmu.status as media_status, dmu.error_reason as media_error,
                     dmu.width as media_width, dmu.height as media_height,
                     dmu.thumbhash as media_thumbhash
              FROM ${DROP_MEDIA_TABLE} dm
                   left join ${DROP_MEDIA_UPLOADS_TABLE} dmu on dmu.id = dm.media_upload_id
            ) drop_media_with_uploads
            WHERE   drop_part_id = 1
              and drop_id in (:dropIds)
            GROUP BY drop_id
        ) dm ON dm.drop_id = d.id
         join ${legacyGetView(WAVES_TABLE)} w on d.wave_id = w.id
         join ${IDENTITIES_TABLE} i on i.profile_id = d.author_id
         where d.id in (:dropIds)
           and (${visibleWaveFilter})
         order by d.serial_no desc`,
        { dropIds, groupsUserIsEligibleFor: groupIdsUserIsEligibleFor },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerLabel);
    }
  }

  async findLatestDropsSimple(
    {
      amount,
      serial_no_limit,
      search_strategy,
      wave_id,
      curation_id,
      drop_type,
      exclude_replies = false,
      respect_drop_reply_collapse = false
    }: {
      serial_no_limit: number | null;
      search_strategy: string;
      amount: number;
      wave_id: string;
      curation_id?: string | null;
      drop_type: DropType | null;
      exclude_replies?: boolean;
      respect_drop_reply_collapse?: boolean;
    },
    ctx: RequestContext
  ): Promise<DropEntity[]> {
    ctx.timer?.start('dropsDb->findLatestDropsSimple');
    const curationFilter = curation_id
      ? `and exists (
          select 1 from ${DROP_CURATIONS_TABLE} dc
          where dc.drop_id = d.id and dc.curation_id = :curation_id
        )`
      : '';
    // Curations are explicit selections. Only the main timeline opts into placement.
    let replyFilter = '';
    if (exclude_replies) {
      replyFilter = 'and d.reply_to_drop_id is null';
    } else if (respect_drop_reply_collapse && !curation_id) {
      replyFilter = `and (d.reply_to_drop_id is null or not ${collapsedDropReplyExistsSql()})`;
    }
    const filters = `${curationFilter} ${replyFilter}`;
    const sqlForOlder = `(select d.* from ${DROPS_TABLE} d where ${
      drop_type ? ` drop_type = :drop_type and ` : ``
    } d.wave_id = :wave_id and d.serial_no < :serial_no_limit ${filters} order by d.serial_no desc limit ${amount})`;
    const sqlForNewer = `(select d.* from ${DROPS_TABLE} d where ${
      drop_type ? ` drop_type = :drop_type and ` : ``
    } d.wave_id = :wave_id and d.serial_no > :serial_no_limit ${filters} order by d.serial_no asc limit ${amount})`;
    const sqlForThis = `(select d.* from ${DROPS_TABLE} d where ${
      drop_type ? ` drop_type = :drop_type and ` : ``
    } d.wave_id = :wave_id and d.serial_no = :serial_no_limit ${filters})`;
    const sql = `with dr_results as (${[
      search_strategy === ApiDropSearchStrategy.Newer ||
      search_strategy === ApiDropSearchStrategy.Both
        ? sqlForNewer
        : undefined,
      search_strategy === ApiDropSearchStrategy.Both ? sqlForThis : undefined,
      search_strategy === ApiDropSearchStrategy.Older ||
      search_strategy === ApiDropSearchStrategy.Both
        ? sqlForOlder
        : undefined
    ]
      .filter((it) => !!it)
      .join(' union all ')}) select * from dr_results order by serial_no desc`;
    const params = {
      wave_id,
      curation_id: curation_id ?? null,
      drop_type,
      serial_no_limit: serial_no_limit ?? Number.MAX_SAFE_INTEGER
    };
    const results = await this.db.execute<DropEntity>(sql, params, {
      wrappedConnection: ctx.connection
    });
    ctx.timer?.stop('dropsDb->findLatestDropsSimple');
    return results;
  }

  async findDropIdsInWaveRange(
    {
      wave_id,
      min_serial_no,
      max_serial_no,
      limit,
      group_ids_user_is_eligible_for,
      respect_drop_reply_collapse = false
    }: {
      wave_id: string;
      min_serial_no: number;
      max_serial_no: number;
      limit: number;
      group_ids_user_is_eligible_for: string[];
      respect_drop_reply_collapse?: boolean;
    },
    ctx: RequestContext
  ): Promise<{ id: string; serial_no: number }[]> {
    const sql = `select d.id, d.serial_no
      from ${DROPS_TABLE} d
      join ${legacyGetView(WAVES_TABLE)} w on d.wave_id = w.id and ${waveReadAccessSql('w', group_ids_user_is_eligible_for.length > 0, 'groupsUserIsEligibleFor')}
      where d.wave_id = :wave_id
        and d.serial_no >= :min_serial_no
        and d.serial_no <= :max_serial_no
        and (d.reply_to_drop_id is null or (w.chat_replies_collapsed = false ${
          respect_drop_reply_collapse
            ? `and not ${collapsedDropReplyExistsSql()}`
            : ''
        }))
      order by d.serial_no asc
      limit :limit`;
    return this.db.execute(
      sql,
      {
        wave_id,
        min_serial_no,
        max_serial_no,
        limit,
        groupsUserIsEligibleFor: group_ids_user_is_eligible_for
      },
      { wrappedConnection: ctx.connection }
    );
  }

  async findLatestDropRepliesSimple(
    {
      amount,
      drop_id,
      serial_no_limit,
      search_strategy,
      curation_id,
      drop_type
    }: {
      amount: number;
      drop_id: string;
      serial_no_limit: number | null;
      search_strategy: string;
      curation_id?: string | null;
      drop_type: DropType | null;
    },
    ctx: RequestContext
  ): Promise<DropEntity[]> {
    ctx.timer?.start('dropsDb->findLatestDropRepliesSimple');
    const curationFilter = curation_id
      ? `and exists (
          select 1 from ${DROP_CURATIONS_TABLE} dc
          where dc.drop_id = d.id and dc.curation_id = :curation_id
        )`
      : '';
    const sqlForOlder = `(select d.* from ${DROPS_TABLE} d join ${DROP_RELATIONS_TABLE} r on d.id = r.child_id where ${
      drop_type ? ` drop_type = :drop_type and ` : ``
    } r.parent_id = :drop_id and serial_no < :serial_no_limit ${curationFilter} order by d.serial_no desc limit ${amount})`;
    const sqlForNewer = `(select d.* from ${DROPS_TABLE} d join ${DROP_RELATIONS_TABLE} r on d.id = r.child_id where ${
      drop_type ? ` drop_type = :drop_type and ` : ``
    } r.parent_id = :drop_id and serial_no > :serial_no_limit ${curationFilter} order by d.serial_no asc limit ${amount})`;
    const sqlForThis = `select d.* from ${DROPS_TABLE} d join ${DROP_RELATIONS_TABLE} r on d.id = r.child_id where ${
      drop_type ? ` drop_type = :drop_type and ` : ``
    } r.parent_id = :drop_id and serial_no = :serial_no_limit ${curationFilter}`;
    const sql = `with dr_results as (${[
      search_strategy === ApiDropSearchStrategy.Newer ||
      search_strategy === ApiDropSearchStrategy.Both
        ? sqlForNewer
        : undefined,
      search_strategy === ApiDropSearchStrategy.Both ? sqlForThis : undefined,
      search_strategy === ApiDropSearchStrategy.Older ||
      search_strategy === ApiDropSearchStrategy.Both
        ? sqlForOlder
        : undefined
    ]
      .filter((it) => !!it)
      .join(' union all ')}) select * from dr_results order by serial_no desc`;
    const params = {
      drop_id,
      curation_id: curation_id ?? null,
      drop_type,
      serial_no_limit: serial_no_limit ?? Number.MAX_SAFE_INTEGER
    };
    const results = await this.db.execute<DropEntity>(sql, params, {
      wrappedConnection: ctx.connection
    });
    ctx.timer?.stop('dropsDb->findLatestDropRepliesSimple');
    return results;
  }

  async findDropsByCurationPriorityOrder(
    param: {
      wave_id: string;
      curation_id: string;
      limit: number;
      offset: number;
    },
    ctx: RequestContext
  ): Promise<CurationDropEntity[]> {
    try {
      ctx.timer?.start(
        `${this.constructor.name}->findDropsByCurationPriorityOrder`
      );
      const dropFields = this.getDropEntitySelectFields('d');
      return await this.db.execute<CurationDropEntity>(
        `
        select ${dropFields},
          dc.priority_order as drop_priority_order,
          d.is_additional_action_promised as is_additional_action_promised
        from ${DROP_CURATIONS_TABLE} dc
        join ${DROPS_TABLE} d on d.id = dc.drop_id
        where dc.wave_id = :wave_id
          and d.wave_id = :wave_id
          and dc.curation_id = :curation_id
        order by
          (dc.priority_order is null) asc,
          dc.priority_order desc,
          d.created_at asc,
          d.id asc
        limit :limit offset :offset
      `,
        param,
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->findDropsByCurationPriorityOrder`
      );
    }
  }

  async findCuratedProfileWaveDrops(
    param: {
      limit: number;
      offset: number;
    },
    ctx: RequestContext
  ): Promise<DropEntity[]> {
    // The GET facade rewrites only tables after FROM or JOIN, so the drops
    // table after STRAIGHT_JOIN is chosen here, as the facade would.
    const projectedDrops = isLegacyCompetitionGetFacadeScope()
      ? legacyGetView(DROPS_TABLE)
      : DROPS_TABLE;
    try {
      ctx.timer?.start(`${this.constructor.name}->findCuratedProfileWaveDrops`);
      // Resolve each profile wave's curation once, then read only that
      // curation's drops. STRAIGHT_JOIN keeps that order: started from the
      // drops by wave instead, it reads every drop in every profile wave.
      return await this.db.execute<DropEntity>(
        `
        select d.*
        from (
          select
            pw.wave_id,
            coalesce(
              (
                select selected_curation.id
                from ${WAVE_CURATIONS_TABLE} selected_curation
                where selected_curation.id = pw.profile_curation_id
                  and selected_curation.wave_id = pw.wave_id
              ),
              (
                select fallback_curation.id
                from ${WAVE_CURATIONS_TABLE} fallback_curation
                where fallback_curation.wave_id = pw.wave_id
                order by fallback_curation.created_at asc, fallback_curation.id asc
                limit 1
              )
            ) as curation_id
          from ${PROFILE_WAVES_TABLE} pw
          join ${legacyGetView(WAVES_TABLE)} w on w.id = pw.wave_id
          where ${waveReadAccessSql('w', false)}
            and coalesce(w.is_direct_message, false) = false
        ) profile_curation
        straight_join ${DROP_CURATIONS_TABLE} dc
          on dc.wave_id = profile_curation.wave_id
          and dc.curation_id = profile_curation.curation_id
        straight_join ${projectedDrops} d
          on d.id = dc.drop_id
          and d.wave_id = profile_curation.wave_id
        order by d.serial_no desc
        limit :limit offset :offset
      `,
        param,
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->findCuratedProfileWaveDrops`);
    }
  }

  async findMentionsByDropIds(
    dropIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<DropMentionEntity[]> {
    if (dropIds.length === 0) {
      return [];
    }
    return this.db.execute(
      `select * from ${DROPS_MENTIONS_TABLE} where drop_id in (:dropIds)`,
      { dropIds },
      connection ? { wrappedConnection: connection } : undefined
    );
  }

  async findMentionedWavesByDropIds(
    dropIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<DropMentionedWaveEntity[]> {
    if (dropIds.length === 0) {
      return [];
    }
    return this.db.execute(
      `select * from ${DROP_MENTIONED_WAVES_TABLE} where drop_id in (:dropIds)`,
      { dropIds },
      connection ? { wrappedConnection: connection } : undefined
    );
  }

  async findDropGroupMentionsByDropIds(
    dropIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<DropGroupMentionEntity[]> {
    if (dropIds.length === 0) {
      return [];
    }
    return this.db.execute(
      `select * from ${DROP_MENTIONED_GROUPS_TABLE} where drop_id in (:dropIds)`,
      { dropIds },
      connection ? { wrappedConnection: connection } : undefined
    );
  }

  async getDropGroupMentions(
    dropId: string,
    connection?: ConnectionWrapper<any>
  ): Promise<DropGroupMention[]> {
    return this.findDropGroupMentionsByDropIds([dropId], connection).then(
      (rows) => rows.map((row) => row.mentioned_group)
    );
  }

  async findReferencedNftsByDropIds(
    dropIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<DropReferencedNftEntity[]> {
    if (dropIds.length === 0) {
      return [];
    }
    return this.db.execute(
      `select * from ${DROP_REFERENCED_NFTS_TABLE} where drop_id in (:dropIds)`,
      { dropIds },
      connection ? { wrappedConnection: connection } : undefined
    );
  }

  async findMetadataByDropIds(
    dropIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<DropMetadataEntity[]> {
    if (dropIds.length === 0) {
      return [];
    }
    // A poll's reserved pointer rows (chain-poll-pointer.ts) are never shown.
    // Keys compared exactly (the cast), as the mirror reads them: the
    // column's collation ignores case and accents, and any other spelling is
    // ordinary metadata.
    return this.db.execute(
      `select * from ${DROP_METADATA_TABLE}
        where drop_id in (:dropIds)
          and cast(data_key as binary) not in (:reservedKeys)`,
      { dropIds, reservedKeys: CHAIN_POLL_METADATA_KEYS },
      connection ? { wrappedConnection: connection } : undefined
    );
  }

  /**
   * Whether the drop names a poll made on the 6529 chain
   * (chain-poll-pointer.ts), by the reserved key exactly (the cast), as the
   * mirror reads it.
   */
  async hasChainPollPointer(dropId: string, ctx: RequestContext) {
    const row = await this.db.oneOrNull<{ drop_id: string }>(
      `select drop_id from ${DROP_METADATA_TABLE}
        where drop_id = :dropId and data_key = :key
          and cast(data_key as binary) = :key
        limit 1`,
      { dropId, key: CHAIN_POLL_METADATA_KEY },
      { wrappedConnection: ctx.connection }
    );
    return row !== null;
  }

  async findMetadataByDropId(
    dropId: string,
    ctx: RequestContext
  ): Promise<DropMetadataEntity[]> {
    const timerKey = `${this.constructor.name}->findMetadataByDropId`;
    ctx.timer?.start(timerKey);
    try {
      return await this.db.execute<DropMetadataEntity>(
        `select * from ${DROP_METADATA_TABLE}
          where drop_id = :dropId
            and cast(data_key as binary) not in (:reservedKeys)
          order by id asc`,
        { dropId, reservedKeys: CHAIN_POLL_METADATA_KEYS },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async findDropIdByMetadata(
    {
      waveId,
      dataKey,
      dataValue
    }: { waveId: string; dataKey: string; dataValue: string },
    ctx: RequestContext
  ): Promise<string | null> {
    const result = await this.db.execute<{ drop_id: string }>(
      `select drop_id
       from ${DROP_METADATA_TABLE}
       where wave_id = :waveId
         and data_key = :dataKey
         and data_value = :dataValue
       limit 1`,
      { waveId, dataKey, dataValue },
      { wrappedConnection: ctx.connection }
    );
    return result[0]?.drop_id ?? null;
  }

  async findReleaseNoteDropBySourceSha(
    {
      waveId,
      authorId,
      repository,
      sha,
      commitUrl
    }: {
      waveId: string;
      authorId: string;
      repository: string;
      sha: string;
      commitUrl: string;
    },
    ctx: RequestContext
  ): Promise<ReleaseNoteDropReference | null> {
    if (
      !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repository) ||
      !/^[a-f0-9]{40}$/.test(sha)
    ) {
      throw new Error('Invalid release-note source repository or SHA');
    }
    const expectedCommitUrl = `https://github.com/${repository}/commit/${sha}`;
    if (commitUrl !== expectedCommitUrl) {
      throw new Error(
        'Release-note source commit URL does not match its identity'
      );
    }
    const escapedCommitUrl = commitUrl.replace(/[\\%_]/g, String.raw`\$&`);
    const metadataMatch = `
      exists (
        select 1 from ${DROP_METADATA_TABLE} repository_metadata
        where repository_metadata.drop_id = d.id
          and repository_metadata.data_key = 'release_note_repository'
          and repository_metadata.data_value = :repository
      )
      and exists (
        select 1 from ${DROP_METADATA_TABLE} sha_metadata
        where sha_metadata.drop_id = d.id
          and sha_metadata.data_key = 'release_note_sha'
          and sha_metadata.data_value = :sha
      )`;
    const result = await this.db.execute<ReleaseNoteDropReference>(
      String.raw`select d.id,
              d.serial_no,
              dp.content,
              (
                select run_metadata.data_value
                from ${DROP_METADATA_TABLE} run_metadata
                where run_metadata.drop_id = d.id
                  and run_metadata.data_key = 'release_note_run_number'
                limit 1
              ) as run_number,
              (
                select deployed_metadata.data_value
                from ${DROP_METADATA_TABLE} deployed_metadata
                where deployed_metadata.drop_id = d.id
                  and deployed_metadata.data_key = 'release_note_deployed_at'
                limit 1
              ) as deployed_at
       from ${DROPS_TABLE} d
       join ${DROPS_PARTS_TABLE} dp
         on dp.drop_id = d.id and dp.drop_part_id = 1
       where d.wave_id = :waveId
         and d.author_id = :authorId
         and (
           (${metadataMatch})
           or (
             dp.content like '### Frontend Deploy %'
             and dp.content like :commitUrlPattern escape '\\'
           )
         )
       order by case when ${metadataMatch} then 0 else 1 end,
                d.serial_no desc
       limit 1`,
      {
        waveId,
        authorId,
        repository,
        sha,
        commitUrlPattern: `%${escapedCommitUrl}%`
      },
      { wrappedConnection: ctx.connection }
    );
    return result[0] ?? null;
  }

  async findDropIdsWithMetadata(
    dropIds: string[],
    ctx: RequestContext
  ): Promise<Set<string>> {
    if (!dropIds.length) {
      return new Set<string>();
    }
    const timerKey = `${this.constructor.name}->findDropIdsWithMetadata`;
    ctx.timer?.start(timerKey);
    try {
      const result = await this.db.execute<{ drop_id: string }>(
        `select distinct drop_id from ${DROP_METADATA_TABLE} where drop_id in (:dropIds)`,
        { dropIds },
        { wrappedConnection: ctx.connection }
      );
      return new Set(result.map((it) => it.drop_id));
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async findIdentityNominationWaveIdsByProfileIds(
    profileIds: string[],
    ctx: RequestContext
  ): Promise<string[]> {
    if (!profileIds.length) {
      return [];
    }
    ctx.timer?.start(
      `${this.constructor.name}->findIdentityNominationWaveIdsByProfileIds`
    );
    try {
      const result = await this.db.execute<{ wave_id: string }>(
        `
          select distinct d.wave_id as wave_id
          from ${DROPS_TABLE} d
          join ${DROP_METADATA_TABLE} dm on dm.drop_id = d.id
          where dm.data_key = 'identity'
            and dm.data_value in (:profileIds)
            and exists(select 1 from ${COMPETITION_ENTRIES_TABLE} e where e.drop_id=d.id and e.status='ACTIVE')
            and not exists(
              select 1
              from ${legacyGetView(WAVES_DECISION_WINNER_DROPS_TABLE)} wd
              where wd.drop_id = d.id
                and wd.wave_id = d.wave_id
            )
        `,
        { profileIds },
        { wrappedConnection: ctx.connection }
      );
      return result.map((it) => it.wave_id);
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->findIdentityNominationWaveIdsByProfileIds`
      );
    }
  }

  async findIdentityNominationDropsForWave(
    {
      waveId,
      profileId,
      excludeDropId
    }: {
      waveId: string;
      profileId: string;
      excludeDropId?: string | null;
    },
    ctx: RequestContext
  ): Promise<IdentityNominationDrop[]> {
    ctx.timer?.start(
      `${this.constructor.name}->findIdentityNominationDropsForWave`
    );
    try {
      const result = await this.db.execute<
        Omit<IdentityNominationDrop, 'has_won'> & { has_won: number }
      >(
        `
          select d.id as drop_id,
                 d.author_id as author_id,
                 d.wave_id as wave_id,
                 dm.data_value as nominated_profile_id,
                 d.created_at as created_at,
                 d.serial_no as serial_no,
                 case
                     when exists(
                       select 1
                       from ${legacyGetView(WAVES_DECISION_WINNER_DROPS_TABLE)} wd
                       where wd.drop_id = d.id and wd.wave_id = d.wave_id
                     ) then 1
                     else 0
                 end as has_won
          from ${DROPS_TABLE} d
          join ${DROP_METADATA_TABLE} dm
            on dm.drop_id = d.id
           and dm.data_key = 'identity'
          where d.wave_id = :waveId
            and dm.data_value = :profileId
            and d.drop_type in ('${DropType.PARTICIPATORY}', '${DropType.WINNER}')
            ${excludeDropId ? `and d.id <> :excludeDropId` : ``}
          order by d.created_at asc, d.serial_no asc, d.id asc
        `,
        { waveId, profileId, excludeDropId },
        { wrappedConnection: ctx.connection }
      );
      return result.map((it) => ({
        ...it,
        has_won: !!it.has_won
      }));
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->findIdentityNominationDropsForWave`
      );
    }
  }

  async updateIdentityNominationProfileId(
    {
      waveId,
      sourceProfileId,
      targetProfileId
    }: {
      waveId: string;
      sourceProfileId: string;
      targetProfileId: string;
    },
    ctx: RequestContext
  ): Promise<void> {
    ctx.timer?.start(
      `${this.constructor.name}->updateIdentityNominationProfileId`
    );
    try {
      await this.db.execute(
        `
          update ${DROP_METADATA_TABLE} dm
          join ${DROPS_TABLE} d on d.id = dm.drop_id
          set data_value = :targetProfileId
          where dm.data_key = 'identity'
            and d.wave_id = :waveId
            and dm.data_value = :sourceProfileId
            and exists(select 1 from ${COMPETITION_ENTRIES_TABLE} e where e.drop_id=d.id and e.status='ACTIVE')
            and not exists(
              select 1
              from ${legacyGetView(WAVES_DECISION_WINNER_DROPS_TABLE)} wd
              where wd.drop_id = d.id
                and wd.wave_id = d.wave_id
            )
        `,
        { waveId, sourceProfileId, targetProfileId },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->updateIdentityNominationProfileId`
      );
    }
  }

  async insertDropMedia(
    media: Omit<DropMediaEntity, 'id'>[],
    connection: ConnectionWrapper<any>,
    timer?: Timer
  ) {
    timer?.start(`dropsDb->insertDropMedia`);
    await inSequence(
      media.map(
        (medium) => () =>
          this.db.execute(
            `insert into ${DROP_MEDIA_TABLE} (drop_id, drop_part_id, url, mime_type, media_upload_id, wave_id)
           values (:drop_id, :drop_part_id, :url, :mime_type, :media_upload_id, :wave_id)`,
            medium,
            { wrappedConnection: connection }
          )
      )
    );
    timer?.stop(`dropsDb->insertDropMedia`);
  }

  async getDropMedia(
    dropIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<Record<string, DropMediaEntity[]>> {
    if (!dropIds.length) {
      return {};
    }
    const dbResult: DropMediaEntity[] = await this.db.execute(
      `select dm.*,
              CASE
                WHEN dm.media_upload_id IS NULL THEN 'ready'
                ELSE COALESCE(dmu.status, 'failed')
              END as media_status,
              dmu.error_reason as media_error,
              dmu.width as media_width,
              dmu.height as media_height,
              dmu.thumbhash as media_thumbhash
       from ${DROP_MEDIA_TABLE} dm
            left join ${DROP_MEDIA_UPLOADS_TABLE} dmu on dmu.id = dm.media_upload_id
       where dm.drop_id in (:dropIds)`,
      { dropIds },
      connection ? { wrappedConnection: connection } : undefined
    );
    return dropIds.reduce(
      (acc, it) => {
        acc[it] = dbResult.filter((r) => r.drop_id === it);
        return acc;
      },
      {} as Record<string, DropMediaEntity[]>
    );
  }

  async getQuoteIds(
    dropIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<string[]> {
    if (!dropIds.length) {
      return [];
    }
    const dbResult = await this.db.execute<{ quoted_drop_id: string }>(
      `select dp.quoted_drop_id as quoted_drop_id from ${DROPS_PARTS_TABLE} dp join ${DROPS_TABLE} d on d.id = dp.drop_id where d.id in (:dropIds) and dp.quoted_drop_id is not null`,
      { dropIds },
      { wrappedConnection: connection }
    );
    return dbResult.map((r) => r.quoted_drop_id);
  }

  async getDropsParts(
    dropIds: string[],
    connection: ConnectionWrapper<any> | undefined
  ): Promise<Record<string, DropPartEntity[]>> {
    if (!dropIds.length) {
      return {};
    }
    return this.db
      .execute(
        `select * from ${DROPS_PARTS_TABLE} where drop_id in (:dropIds) order by drop_part_id asc`,
        {
          dropIds
        },
        connection ? { wrappedConnection: connection } : undefined
      )
      .then((it: DropPartEntity[]) => {
        return it.reduce(
          (acc, part) => {
            if (!acc[part.drop_id]) {
              acc[part.drop_id] = [];
            }
            acc[part.drop_id].push(part);
            return acc;
          },
          {} as Record<string, DropPartEntity[]>
        );
      });
  }

  async insertDropParts(
    parts: DropPartEntity[],
    connection: ConnectionWrapper<any>,
    timer?: Timer
  ) {
    timer?.start(`dropsDb->insertDropParts`);
    await inSequence(
      parts.map(
        (part) => () =>
          this.db.execute(
            `insert into ${DROPS_PARTS_TABLE} (drop_id, drop_part_id, content, quoted_drop_id, quoted_drop_part_id,
                                             wave_id)
           values (:drop_id, :drop_part_id, :content, :quoted_drop_id, :quoted_drop_part_id, :wave_id)`,
            part,
            { wrappedConnection: connection }
          )
      )
    );
    timer?.stop(`dropsDb->insertDropParts`);
  }

  async findWaveByIdOrNull(
    id: string,
    connection?: ConnectionWrapper<any>
  ): Promise<WaveEntity | null> {
    return this.db.oneOrNull<WaveEntity>(
      `select * from ${legacyGetView(WAVES_TABLE)} where id = :id`,
      { id },
      connection ? { wrappedConnection: connection } : undefined
    );
  }

  public async deleteDropParts(dropId: string, ctx: RequestContext) {
    ctx.timer?.start('dropsDb->deleteDropParts');
    await this.db.execute(
      `delete from ${DROPS_PARTS_TABLE} where drop_id = :dropId`,
      { dropId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('dropsDb->deleteDropParts');
  }

  public async deleteDropMentions(dropId: string, ctx: RequestContext) {
    ctx.timer?.start('dropsDb->deleteDropMentions');
    await this.db.execute(
      `delete from ${DROPS_MENTIONS_TABLE} where drop_id = :dropId`,
      { dropId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('dropsDb->deleteDropMentions');
  }

  public async deleteDropMentionedWaves(dropId: string, ctx: RequestContext) {
    ctx.timer?.start('dropsDb->deleteDropMentionedWaves');
    await this.db.execute(
      `delete from ${DROP_MENTIONED_WAVES_TABLE} where drop_id = :dropId`,
      { dropId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('dropsDb->deleteDropMentionedWaves');
  }

  public async deleteDropGroupMentions(dropId: string, ctx: RequestContext) {
    ctx.timer?.start('dropsDb->deleteDropGroupMentions');
    await this.db.execute(
      `delete from ${DROP_MENTIONED_GROUPS_TABLE} where drop_id = :dropId`,
      { dropId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('dropsDb->deleteDropGroupMentions');
  }

  public async deleteDropGroupMentionsByWaveId(
    waveId: string,
    ctx: RequestContext
  ) {
    ctx.timer?.start('dropsDb->deleteDropGroupMentionsByWaveId');
    await this.db.execute(
      `delete from ${DROP_MENTIONED_GROUPS_TABLE}
       where drop_id in (
         select id from ${DROPS_TABLE} where wave_id = :waveId
       )`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('dropsDb->deleteDropGroupMentionsByWaveId');
  }

  public async deleteDropMedia(dropId: string, ctx: RequestContext) {
    ctx.timer?.start('dropsDb->deleteDropMedia');
    await this.db.execute(
      `delete from ${DROP_MEDIA_TABLE} where drop_id = :dropId`,
      { dropId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('dropsDb->deleteDropMedia');
  }

  public async deleteDropReferencedNfts(dropId: string, ctx: RequestContext) {
    ctx.timer?.start('dropsDb->deleteDropReferencedNfts');
    await this.db.execute(
      `delete from ${DROP_REFERENCED_NFTS_TABLE} where drop_id = :dropId`,
      { dropId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('dropsDb->deleteDropReferencedNfts');
  }

  public async deleteDropMetadata(dropId: string, ctx: RequestContext) {
    ctx.timer?.start('dropsDb->deleteDropMetadata');
    await this.db.execute(
      `delete from ${DROP_METADATA_TABLE} where drop_id = :dropId`,
      { dropId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('dropsDb->deleteDropMetadata');
  }

  /** With `causes`, only notifications of those causes are removed. */
  public async deleteDropNotifications(
    dropId: string,
    ctx: RequestContext,
    causes?: readonly string[]
  ) {
    ctx.timer?.start('dropsDb->deleteDropNotifications');
    const cancellations = new PushNotificationCancellationsDb(() => this.db);
    await cancellations.cancelAndDelete('drop', [dropId], ctx, causes);
    ctx.timer?.stop('dropsDb->deleteDropNotifications');
  }

  public async deleteDropFeedItems(dropId: string, ctx: RequestContext) {
    ctx.timer?.start('dropsDb->deleteDropFeedItems');
    await this.db.execute(
      `delete from ${ACTIVITY_EVENTS_TABLE} where drop_id = :dropId or (target_type = 'DROP' and target_id = :dropId)`,
      { dropId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('dropsDb->deleteDropFeedItems');
  }

  public async deleteDropEntity(dropId: string, ctx: RequestContext) {
    ctx.timer?.start('dropsDb->deleteDropEntity');
    await this.db.execute(
      `delete from ${DROPS_TABLE} where id = :dropId`,
      { dropId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('dropsDb->deleteDropEntity');
  }

  private metricsDropSource(): string {
    return `select d.wave_id,d.author_id,d.created_at,
      case when e.id is null then d.drop_type
        when c.legacy_wave_id=c.wave_id and e.status='ACTIVE' then 'PARTICIPATORY'
        when c.legacy_wave_id=c.wave_id and e.status='WINNER' then 'WINNER'
        else 'COMPETITION' end as drop_type
      from ${DROPS_TABLE} d left join ${COMPETITION_ENTRIES_TABLE} e on e.drop_id=d.id
      left join ${COMPETITIONS_TABLE} c on c.id=e.competition_id`;
  }

  public async resyncParticipatoryDropCountsForWaves(
    waveIds: string[],
    ctx: RequestContext
  ) {
    if (!waveIds.length) {
      return;
    }
    ctx.timer?.start('dropsDb->resyncParticipatoryDropCountsForWaves');
    await Promise.all([
      this.db.execute(
        `
            update ${WAVE_DROPPER_METRICS_TABLE}
                left join (select wave_id, author_id, count(*) participatory_drops_count
                           from (${this.metricsDropSource()}) metrics_drop
                           where drop_type = 'PARTICIPATORY' and wave_id in (:waveIds)
                           group by wave_id, author_id) actual on ${WAVE_DROPPER_METRICS_TABLE}.wave_id = actual.wave_id and
                                                                  ${WAVE_DROPPER_METRICS_TABLE}.dropper_id = actual.author_id
            set ${WAVE_DROPPER_METRICS_TABLE}.participatory_drops_count = ifnull(actual.participatory_drops_count, 0)
            where ${WAVE_DROPPER_METRICS_TABLE}.wave_id in (:waveIds)
              and ${WAVE_DROPPER_METRICS_TABLE}.participatory_drops_count <> ifnull(actual.participatory_drops_count, 0)
        `,
        { waveIds },
        { wrappedConnection: ctx.connection }
      ),
      this.db.execute(
        `
        update ${WAVE_METRICS_TABLE}
                left join (select wave_id, count(*) participatory_drops_count
                           from (${this.metricsDropSource()}) metrics_drop
                           where drop_type = 'PARTICIPATORY' and wave_id in (:waveIds)
                           group by wave_id) actual on ${WAVE_METRICS_TABLE}.wave_id = actual.wave_id
            set ${WAVE_METRICS_TABLE}.participatory_drops_count = ifnull(actual.participatory_drops_count, 0)
            where ${WAVE_METRICS_TABLE}.wave_id in (:waveIds)
              and ${WAVE_METRICS_TABLE}.participatory_drops_count <> ifnull(actual.participatory_drops_count, 0)
        `,
        { waveIds },
        { wrappedConnection: ctx.connection }
      )
    ]);
    ctx.timer?.stop('dropsDb->resyncParticipatoryDropCountsForWaves');
  }

  public async resyncDropCountsForWaves(
    waveIds: string[],
    ctx: RequestContext,
    options: { forcePool?: DbPoolName } = {}
  ) {
    if (!waveIds.length) {
      return;
    }
    ctx.timer?.start('dropsDb->resyncDropCountsForWaves');
    try {
      const queryOptions = options.forcePool
        ? {
            wrappedConnection: ctx.connection,
            forcePool: options.forcePool
          }
        : { wrappedConnection: ctx.connection };
      await Promise.all([
        this.db.execute(
          `
          update ${WAVE_DROPPER_METRICS_TABLE} wdm
            left join (
              select
                wave_id,
                author_id,
                sum(case when drop_type = 'CHAT' then 1 else 0 end) drops_count,
                sum(case when drop_type = 'PARTICIPATORY' then 1 else 0 end) participatory_drops_count,
                max(created_at) latest_drop_timestamp
              from (${this.metricsDropSource()}) metrics_drop
              where wave_id in (:waveIds)
              group by wave_id, author_id
            ) actual on wdm.wave_id = actual.wave_id and wdm.dropper_id = actual.author_id
          set wdm.drops_count = ifnull(actual.drops_count, 0),
              wdm.participatory_drops_count = ifnull(actual.participatory_drops_count, 0),
              wdm.latest_drop_timestamp = ifnull(actual.latest_drop_timestamp, 0)
          where wdm.wave_id in (:waveIds)
            and (
              wdm.drops_count <> ifnull(actual.drops_count, 0)
              or wdm.participatory_drops_count <> ifnull(actual.participatory_drops_count, 0)
              or wdm.latest_drop_timestamp <> ifnull(actual.latest_drop_timestamp, 0)
            )
        `,
          { waveIds },
          queryOptions
        ),
        this.db.execute(
          `
          update ${WAVE_METRICS_TABLE} wm
            left join (
              select
                wave_id,
                sum(case when drop_type = 'CHAT' then 1 else 0 end) drops_count,
                sum(case when drop_type = 'PARTICIPATORY' then 1 else 0 end) participatory_drops_count,
                max(created_at) latest_drop_timestamp
              from (${this.metricsDropSource()}) metrics_drop
              where wave_id in (:waveIds)
              group by wave_id
            ) actual on wm.wave_id = actual.wave_id
          set wm.drops_count = ifnull(actual.drops_count, 0),
              wm.participatory_drops_count = ifnull(actual.participatory_drops_count, 0),
              wm.latest_drop_timestamp = ifnull(actual.latest_drop_timestamp, 0)
          where wm.wave_id in (:waveIds)
            and (
              wm.drops_count <> ifnull(actual.drops_count, 0)
              or wm.participatory_drops_count <> ifnull(actual.participatory_drops_count, 0)
              or wm.latest_drop_timestamp <> ifnull(actual.latest_drop_timestamp, 0)
            )
        `,
          { waveIds },
          queryOptions
        )
      ]);
    } finally {
      ctx.timer?.stop('dropsDb->resyncDropCountsForWaves');
    }
  }

  public async applyDeletedDropMetricsDelta(
    drop: Pick<DropEntity, 'wave_id' | 'author_id' | 'drop_type'>,
    ctx: RequestContext
  ) {
    ctx.timer?.start('dropsDb->applyDeletedDropMetricsDelta');
    try {
      // Mirrors applyInsertedDropMetricsDelta: CHAT increments drops_count,
      // PARTICIPATORY increments participatory_drops_count, and WINNER only
      // affects latest_drop_timestamp.
      // This keeps DELETE fast; the async full resync is the authoritative repair
      // for stale counters, retries, and races.
      const chatDropsDelta = drop.drop_type === DropType.CHAT ? 1 : 0;
      const participatoryDropsDelta =
        drop.drop_type === DropType.PARTICIPATORY ? 1 : 0;
      await this.db.execute(
        `
          update ${WAVE_METRICS_TABLE} wm
          set wm.drops_count = greatest(wm.drops_count - :chatDropsDelta, 0),
              wm.participatory_drops_count = greatest(
                wm.participatory_drops_count - :participatoryDropsDelta,
                0
              ),
              wm.latest_drop_timestamp = (
                select ifnull(max(d.created_at), 0)
                from ${DROPS_TABLE} d
                where d.wave_id = :waveId
              )
          where wm.wave_id = :waveId
        `,
        {
          waveId: drop.wave_id,
          chatDropsDelta,
          participatoryDropsDelta
        },
        { wrappedConnection: ctx.connection }
      );
      await this.db.execute(
        `
          update ${WAVE_DROPPER_METRICS_TABLE} wdm
          set wdm.drops_count = greatest(wdm.drops_count - :chatDropsDelta, 0),
              wdm.participatory_drops_count = greatest(
                wdm.participatory_drops_count - :participatoryDropsDelta,
                0
              ),
              wdm.latest_drop_timestamp = (
                select ifnull(max(d.created_at), 0)
                from ${DROPS_TABLE} d
                where d.wave_id = :waveId
                  and d.author_id = :dropperId
              )
          where wdm.wave_id = :waveId
            and wdm.dropper_id = :dropperId
        `,
        {
          waveId: drop.wave_id,
          dropperId: drop.author_id,
          chatDropsDelta,
          participatoryDropsDelta
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop('dropsDb->applyDeletedDropMetricsDelta');
    }
  }

  public async deleteDropSubscriptions(dropId: string, ctx: RequestContext) {
    ctx.timer?.start('dropsDb->deleteDropSubscriptions');
    await this.db.execute(
      `delete from ${IDENTITY_SUBSCRIPTIONS_TABLE} where target_id = :dropId and target_type = :targetType`,
      { dropId, targetType: ActivityEventTargetType.DROP },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('dropsDb->deleteDropSubscriptions');
  }

  async insertDeletedDrop(param: DeletedDropEntity, ctx: RequestContext) {
    ctx.timer?.start('dropsDb->insertDeletedDrop');
    await this.db.execute(
      `insert into ${DELETED_DROPS_TABLE} (id, wave_id, author_id, created_at, deleted_at)
       values (:id, :wave_id, :author_id, :created_at, :deleted_at)`,
      param,
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('dropsDb->insertDeletedDrop');
  }

  async findDeletedDrops(
    dropIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<Record<string, DeletedDropEntity>> {
    if (!dropIds.length) {
      return {};
    }
    return this.db
      .execute<DeletedDropEntity>(
        `select * from ${DELETED_DROPS_TABLE} where id in (:dropIds)`,
        { dropIds },
        connection ? { wrappedConnection: connection } : undefined
      )
      .then((result) =>
        result.reduce(
          (acc, it) => {
            acc[it.id] = it;
            return acc;
          },
          {} as Record<string, DeletedDropEntity>
        )
      );
  }

  async getTraceForDrop(
    dropId: string,
    ctx: RequestContext
  ): Promise<{ drop_id: string; is_deleted: boolean }[]> {
    ctx.timer?.start('dropsDb->getTraceForDrop');
    const dbResult = await this.db.execute<{
      drop_id: string;
      created_at: number;
      // `dd.id is not null` is a BIGINT expression in MySQL, so the driver
      // returns 0 or 1 here, not a boolean.
      is_deleted: number | boolean;
    }>(
      `
      select
        distinct
        dr.parent_id as drop_id,
        ifnull(d.created_at, dd.created_at) as created_at,
        dd.id is not null as is_deleted
      from ${DROP_RELATIONS_TABLE} dr
      left join ${DELETED_DROPS_TABLE} dd on dr.parent_id = dd.id
      left join ${DROPS_TABLE} d on dr.parent_id = d.id
      where dr.child_id = :dropId
      order by 2
      `,
      { dropId }
    );
    const trace: { drop_id: string; is_deleted: boolean }[] = dbResult.map(
      (entity) => ({
        drop_id: entity.drop_id,
        is_deleted: Number(entity.is_deleted) === 1
      })
    );
    trace.push({ drop_id: dropId, is_deleted: false });
    ctx.timer?.stop('dropsDb->getTraceForDrop');
    return trace;
  }

  /** `drops`: the source of the wave's drops, aliased `d`. */
  private getLeaderboardDropPricesCteSql(
    drops: string = `${DROPS_TABLE} d`
  ): string {
    return `
      drop_prices as (
        select
          d.id as drop_id,
          max(nl.price) as drop_price
        from ${drops}
        left join ${DROP_NFT_LINKS_TABLE} dnl on dnl.drop_id = d.id
        left join ${NFT_LINKS_TABLE} nl
          on nl.canonical_id = dnl.canonical_id
          and nl.price is not null
          and (
            :price_currency is null
            or upper(nl.price_currency) = upper(:price_currency)
          )
        where d.wave_id = :wave_id
          and d.drop_type = '${DropType.PARTICIPATORY}'
        group by d.id
      )
    `;
  }

  private getLeaderboardPriceFilterSql(dropPriceField: string): string {
    return `
      (:min_price is null or ${dropPriceField} >= :min_price)
      and (:max_price is null or ${dropPriceField} <= :max_price)
    `;
  }

  private hasLeaderboardPriceBounds(params: {
    min_price?: number | null;
    max_price?: number | null;
  }): boolean {
    return params.min_price != null || params.max_price != null;
  }

  private getLeaderboardPriceSqlParts(
    hasPriceBounds: boolean,
    drops?: string
  ): {
    withClause: string;
    cteClause: string;
    joinClause: string;
    filterClause: string;
  } {
    if (!hasPriceBounds) {
      return {
        withClause: '',
        cteClause: '',
        joinClause: '',
        filterClause: ''
      };
    }
    return {
      withClause: `with ${this.getLeaderboardDropPricesCteSql(drops)}`,
      cteClause: `, ${this.getLeaderboardDropPricesCteSql(drops)}`,
      joinClause: `left join drop_prices dp on dp.drop_id = d.id`,
      filterClause: `and ${this.getLeaderboardPriceFilterSql('dp.drop_price')}`
    };
  }

  private getLeaderboardPriceSqlParams(
    params: {
      price_currency?: string | null;
      min_price?: number | null;
      max_price?: number | null;
    },
    hasPriceBounds: boolean
  ): {
    price_currency?: string | null;
    min_price?: number | null;
    max_price?: number | null;
  } {
    if (!hasPriceBounds) {
      return {};
    }
    return {
      price_currency: params.price_currency ?? null,
      min_price: params.min_price ?? null,
      max_price: params.max_price ?? null
    };
  }

  private getLeaderboardAdditionalActionPromiseFilterSql(params: {
    is_additional_action_promised?: boolean | null;
  }): string {
    if (params.is_additional_action_promised == null) {
      return '';
    }
    return `and d.is_additional_action_promised = :is_additional_action_promised`;
  }

  private getLeaderboardAdditionalActionPromiseSqlParams(params: {
    is_additional_action_promised?: boolean | null;
  }): { is_additional_action_promised?: boolean } {
    if (params.is_additional_action_promised == null) {
      return {};
    }
    return {
      is_additional_action_promised: params.is_additional_action_promised
    };
  }

  private getLeaderboardUnvotedByMeSqlParts(
    params: Pick<LeaderboardParams, 'unvoted_by_me'>,
    voterId: string | null
  ): {
    joinClause: string;
    filterClause: string;
    sqlParams: { voter_id?: string };
  } {
    if (!params.unvoted_by_me) {
      return {
        joinClause: '',
        filterClause: '',
        sqlParams: {}
      };
    }
    if (!voterId) {
      throw new Error(
        'voter_id must be provided when unvoted_by_me is enabled'
      );
    }
    return {
      joinClause: `left join ${legacyGetView(DROP_VOTER_STATE_TABLE)} dvs
        on dvs.drop_id = d.id
       and dvs.wave_id = :wave_id
       and dvs.voter_id = :voter_id`,
      filterClause: `and ifnull(dvs.votes, 0) = 0`,
      sqlParams: {
        voter_id: voterId
      }
    };
  }

  async findWeightedLeaderboardDrops(
    params: LeaderboardParams,
    ctx: RequestContext,
    voterId: string | null = null
  ): Promise<DropEntity[]> {
    ctx.timer?.start(`${this.constructor.name}->findWeightedLeaderboardDrops`);
    const orderBy = getVoteOrRankLeaderboardOrderBy({
      sortByVote: params.sort === LeaderboardSort.REALTIME_VOTE,
      sortOrder: params.sort_direction,
      voteColumn: 'r.vote',
      timestampColumn: 'r.timestamp',
      rankColumn: 'r.rnk',
      dropIdColumn: 'r.drop_id'
    });
    const hasPriceBounds = this.hasLeaderboardPriceBounds(params);
    const priceSql = this.getLeaderboardPriceSqlParts(hasPriceBounds);
    const unvotedByMeSql = this.getLeaderboardUnvotedByMeSqlParts(
      params,
      voterId
    );
    const curationFilter = params.curation_id
      ? `and exists (
          select 1 from ${DROP_CURATIONS_TABLE} dc
          where dc.drop_id = d.id and dc.curation_id = :curation_id
        )`
      : '';
    const additionalActionPromiseFilter =
      this.getLeaderboardAdditionalActionPromiseFilterSql(params);
    const sql = `
        with ddata as (
            select
                we.drop_id as drop_id,
                cast(ifnull(we.vote, 0) as signed) as vote,
                cast(ifnull(we.timestamp, d.created_at) as signed) as timestamp from ${DROPS_TABLE} d
                                                                                         left join ${legacyGetView(WAVE_LEADERBOARD_ENTRIES_TABLE)} we on d.id = we.drop_id
            where we.wave_id = :wave_id
              and d.drop_type = 'PARTICIPATORY'
              ${curationFilter}
              ${additionalActionPromiseFilter}
        ),
             dranks as (
                 select drop_id, rnk, vote, timestamp from (select drop_id,
                                                        vote,
                                                        timestamp,
                                                        RANK() OVER (ORDER BY vote DESC, timestamp ASC) AS rnk
                                                 from ddata) drop_ranks
             )${priceSql.cteClause}
        select d.* from dranks r
        join ${DROPS_TABLE} d on d.id = r.drop_id
        ${unvotedByMeSql.joinClause}
        ${priceSql.joinClause}
        where 1 = 1
        ${unvotedByMeSql.filterClause}
        ${priceSql.filterClause}
        order by ${orderBy} limit :page_size offset :offset
    `;
    const sqlParams = {
      wave_id: params.wave_id,
      curation_id: params.curation_id,
      ...unvotedByMeSql.sqlParams,
      ...this.getLeaderboardPriceSqlParams(params, hasPriceBounds),
      ...this.getLeaderboardAdditionalActionPromiseSqlParams(params),
      page_size: params.page_size,
      offset: params.page_size * (params.page - 1)
    };
    const results = await this.db.execute<DropEntity>(sql, sqlParams, {
      wrappedConnection: ctx.connection
    });
    ctx.timer?.stop(`${this.constructor.name}->findWeightedLeaderboardDrops`);
    return results;
  }

  async findWeightedLeaderboardDropsOrderedByPrediction(
    params: LeaderboardParams,
    ctx: RequestContext,
    voterId: string | null = null
  ): Promise<DropEntity[]> {
    ctx.timer?.start(
      `${this.constructor.name}->findWeightedLeaderboardDropsOrderedByPrediction`
    );
    const unvotedByMeSql = this.getLeaderboardUnvotedByMeSqlParts(
      params,
      voterId
    );
    const curationFilter = params.curation_id
      ? `and exists (
          select 1 from ${DROP_CURATIONS_TABLE} dc
          where dc.drop_id = d.id and dc.curation_id = :curation_id
        )`
      : '';
    const additionalActionPromiseFilter =
      this.getLeaderboardAdditionalActionPromiseFilterSql(params);
    const hasPriceBounds = this.hasLeaderboardPriceBounds(params);
    const priceSql = this.getLeaderboardPriceSqlParts(hasPriceBounds);
    const sql = `
        ${priceSql.withClause}
        select d.* from ${legacyGetView(WAVE_LEADERBOARD_ENTRIES_TABLE)} r
        join ${DROPS_TABLE} d on d.id = r.drop_id
        ${unvotedByMeSql.joinClause}
        ${priceSql.joinClause}
        where d.drop_type = '${DropType.PARTICIPATORY}'
          and d.wave_id = :wave_id
          ${curationFilter}
          ${additionalActionPromiseFilter}
          ${unvotedByMeSql.filterClause}
          ${priceSql.filterClause}
        order by r.vote_on_decision_time ${params.sort_direction} limit :page_size offset :offset
    `;
    const sqlParams = {
      wave_id: params.wave_id,
      curation_id: params.curation_id,
      ...unvotedByMeSql.sqlParams,
      ...this.getLeaderboardPriceSqlParams(params, hasPriceBounds),
      ...this.getLeaderboardAdditionalActionPromiseSqlParams(params),
      page_size: params.page_size,
      offset: params.page_size * (params.page - 1)
    };
    const results = await this.db.execute<DropEntity>(sql, sqlParams, {
      wrappedConnection: ctx.connection
    });
    ctx.timer?.stop(
      `${this.constructor.name}->findWeightedLeaderboardDropsOrderedByPrediction`
    );
    return results;
  }

  async findWeightedLeaderboardDropsOrderedByTrend(
    params: LeaderboardParams,
    ctx: RequestContext,
    voterId: string | null = null
  ): Promise<DropEntity[]> {
    ctx.timer?.start(
      `${this.constructor.name}->findWeightedLeaderboardDropsOrderedByTrend`
    );
    const unvotedByMeSql = this.getLeaderboardUnvotedByMeSqlParts(
      params,
      voterId
    );
    const curationFilter = params.curation_id
      ? `and exists (
          select 1 from ${DROP_CURATIONS_TABLE} dc
          where dc.drop_id = d.id and dc.curation_id = :curation_id
        )`
      : '';
    const additionalActionPromiseFilter =
      this.getLeaderboardAdditionalActionPromiseFilterSql(params);
    const hasPriceBounds = this.hasLeaderboardPriceBounds(params);
    const priceSql = this.getLeaderboardPriceSqlParts(hasPriceBounds);
    const sql = `
        ${priceSql.withClause}
        select d.* from ${legacyGetView(WAVE_LEADERBOARD_ENTRIES_TABLE)} r
        join ${DROPS_TABLE} d on d.id = r.drop_id
        ${unvotedByMeSql.joinClause}
        ${priceSql.joinClause}
        where d.wave_id = :wave_id
          and d.drop_type = '${DropType.PARTICIPATORY}'
          ${curationFilter}
          ${additionalActionPromiseFilter}
          ${unvotedByMeSql.filterClause}
          ${priceSql.filterClause}
        order by (r.vote_on_decision_time - r.vote) ${params.sort_direction} limit :page_size offset :offset
    `;
    const sqlParams = {
      wave_id: params.wave_id,
      curation_id: params.curation_id,
      ...unvotedByMeSql.sqlParams,
      ...this.getLeaderboardPriceSqlParams(params, hasPriceBounds),
      ...this.getLeaderboardAdditionalActionPromiseSqlParams(params),
      page_size: params.page_size,
      offset: params.page_size * (params.page - 1)
    };
    const results = await this.db.execute<DropEntity>(sql, sqlParams, {
      wrappedConnection: ctx.connection
    });
    ctx.timer?.stop(
      `${this.constructor.name}->findWeightedLeaderboardDropsOrderedByTrend`
    );
    return results;
  }

  async findWaveParticipationDropsOrderedByCreatedAt(
    params: {
      offset: number;
      wave_id: string;
      limit: number;
      sort_order: PageSortDirection;
      unvoted_by_me: boolean;
      voter_id?: string | null;
      curation_id?: string | null;
      price_currency?: string | null;
      min_price?: number | null;
      max_price?: number | null;
      is_additional_action_promised?: boolean | null;
    },
    ctx: RequestContext
  ): Promise<DropEntity[]> {
    ctx.timer?.start(
      `${this.constructor.name}->findWaveParticipationDropsOrderedByCreatedAt`
    );
    const hasPriceBounds = this.hasLeaderboardPriceBounds(params);
    const priceSql = this.getLeaderboardPriceSqlParts(hasPriceBounds);
    const unvotedByMeSql = this.getLeaderboardUnvotedByMeSqlParts(
      params,
      params.voter_id ?? null
    );
    const curationFilter = params.curation_id
      ? `and exists (
          select 1 from ${DROP_CURATIONS_TABLE} dc
          where dc.drop_id = d.id and dc.curation_id = :curation_id
        )`
      : '';
    const additionalActionPromiseFilter =
      this.getLeaderboardAdditionalActionPromiseFilterSql(params);
    const sql = `
      ${priceSql.withClause}
      select d.*
      from ${DROPS_TABLE} d
      ${unvotedByMeSql.joinClause}
      ${priceSql.joinClause}
      where d.wave_id = :wave_id
        and d.drop_type = '${DropType.PARTICIPATORY}'
        ${curationFilter}
        ${additionalActionPromiseFilter}
        ${unvotedByMeSql.filterClause}
        ${priceSql.filterClause}
      order by d.created_at ${params.sort_order} limit :limit offset :offset
    `;
    const results = await this.db.execute<DropEntity>(
      sql,
      {
        wave_id: params.wave_id,
        ...unvotedByMeSql.sqlParams,
        curation_id: params.curation_id ?? null,
        ...this.getLeaderboardPriceSqlParams(params, hasPriceBounds),
        ...this.getLeaderboardAdditionalActionPromiseSqlParams(params),
        limit: params.limit,
        offset: params.offset
      },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop(
      `${this.constructor.name}->findWaveParticipationDropsOrderedByCreatedAt`
    );
    return results;
  }

  async findWaveParticipationDropsOrderedByNftPrice(
    params: {
      offset: number;
      wave_id: string;
      limit: number;
      sort_order: PageSortDirection;
      unvoted_by_me: boolean;
      voter_id?: string | null;
      curation_id?: string | null;
      price_currency?: string | null;
      min_price?: number | null;
      max_price?: number | null;
      is_additional_action_promised?: boolean | null;
    },
    ctx: RequestContext
  ): Promise<DropEntity[]> {
    ctx.timer?.start(
      `${this.constructor.name}->findWaveParticipationDropsOrderedByNftPrice`
    );
    const unvotedByMeSql = this.getLeaderboardUnvotedByMeSqlParts(
      params,
      params.voter_id ?? null
    );
    const curationFilter = params.curation_id
      ? `and exists (
          select 1 from ${DROP_CURATIONS_TABLE} dc
          where dc.drop_id = d.id and dc.curation_id = :curation_id
        )`
      : '';
    const additionalActionPromiseFilter =
      this.getLeaderboardAdditionalActionPromiseFilterSql(params);
    const sql = `
      with ${this.getLeaderboardDropPricesCteSql()}
      select d.*
      from ${DROPS_TABLE} d
      ${unvotedByMeSql.joinClause}
      left join drop_prices dp on d.id = dp.drop_id
      where d.wave_id = :wave_id
        and d.drop_type = '${DropType.PARTICIPATORY}'
        ${curationFilter}
        ${additionalActionPromiseFilter}
        ${unvotedByMeSql.filterClause}
        and ${this.getLeaderboardPriceFilterSql('dp.drop_price')}
      order by
        (dp.drop_price is null) asc,
        dp.drop_price ${params.sort_order},
        d.created_at desc,
        d.id desc
      limit :limit offset :offset
    `;
    const results = await this.db.execute<DropEntity>(
      sql,
      {
        wave_id: params.wave_id,
        ...unvotedByMeSql.sqlParams,
        curation_id: params.curation_id ?? null,
        price_currency: params.price_currency ?? null,
        min_price: params.min_price ?? null,
        max_price: params.max_price ?? null,
        ...this.getLeaderboardAdditionalActionPromiseSqlParams(params),
        limit: params.limit,
        offset: params.offset
      },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop(
      `${this.constructor.name}->findWaveParticipationDropsOrderedByNftPrice`
    );
    return results;
  }

  async findRealtimeLeaderboardDrops(
    params: {
      offset: number;
      limit: number;
      wave_id: string;
      sort_order: PageSortDirection;
      sort_by_realtime_vote: boolean;
      unvoted_by_me: boolean;
      voter_id?: string | null;
      curation_id?: string | null;
      price_currency?: string | null;
      min_price?: number | null;
      max_price?: number | null;
      is_additional_action_promised?: boolean | null;
    },
    ctx: RequestContext
  ): Promise<DropEntity[]> {
    ctx.timer?.start(`${this.constructor.name}->findLeaderboardDrops`);
    const orderBy = getVoteOrRankLeaderboardOrderBy({
      sortByVote: params.sort_by_realtime_vote,
      sortOrder: params.sort_order,
      voteColumn: 'r.vote',
      timestampColumn: 'r.timestamp',
      rankColumn: 'r.rnk',
      dropIdColumn: 'r.drop_id'
    });
    const hasPriceBounds = this.hasLeaderboardPriceBounds(params);
    const priceSql = this.getLeaderboardPriceSqlParts(hasPriceBounds);
    const unvotedByMeSql = this.getLeaderboardUnvotedByMeSqlParts(
      params,
      params.voter_id ?? null
    );
    const curationFilter = params.curation_id
      ? `and exists (
          select 1 from ${DROP_CURATIONS_TABLE} dc
          where dc.drop_id = d.id and dc.curation_id = :curation_id
        )`
      : '';
    const additionalActionPromiseFilter =
      this.getLeaderboardAdditionalActionPromiseFilterSql(params);
    const sql = `
    with ddata as (select d.id                                    as drop_id,
                      cast(ifnull(r.vote, 0) as signed)         as vote,
                      cast(ifnull(r.last_increased, d.created_at) as signed) as timestamp
               from ${DROPS_TABLE} d
                        left join ${legacyGetView(DROP_RANK_TABLE)} r ON r.drop_id = d.id
               where d.wave_id = :wave_id
                 and d.drop_type = '${DropType.PARTICIPATORY}'
                 ${curationFilter}
                 ${additionalActionPromiseFilter}),
      dranks as (
            select drop_id, rnk, vote, timestamp from (select drop_id,
                                                 vote,
                                                 timestamp,
                                                 RANK() OVER (ORDER BY vote DESC, timestamp ASC) AS rnk
                                          from ddata) drop_ranks
          )${priceSql.cteClause}
      select d.* from dranks r
      join ${DROPS_TABLE} d on d.id = r.drop_id
      ${unvotedByMeSql.joinClause}
      ${priceSql.joinClause}
      where 1 = 1
      ${unvotedByMeSql.filterClause}
      ${priceSql.filterClause}
      order by ${orderBy} limit :limit offset :offset
    `;
    const sqlParams = {
      wave_id: params.wave_id,
      ...unvotedByMeSql.sqlParams,
      curation_id: params.curation_id ?? null,
      ...this.getLeaderboardPriceSqlParams(params, hasPriceBounds),
      ...this.getLeaderboardAdditionalActionPromiseSqlParams(params),
      limit: params.limit,
      offset: params.offset
    };
    const results = await this.db.execute<DropEntity>(sql, sqlParams, {
      wrappedConnection: ctx.connection
    });
    ctx.timer?.stop(`${this.constructor.name}->findLeaderboardDrops`);
    return results;
  }

  async findRealtimeLeaderboardDropsOrderedByUsersVotesOrCreationTime(
    params: {
      offset: number;
      limit: number;
      wave_id: string;
      voter_id: string;
      sort_order: PageSortDirection;
      unvoted_by_me: boolean;
      curation_id?: string | null;
      price_currency?: string | null;
      min_price?: number | null;
      max_price?: number | null;
      is_additional_action_promised?: boolean | null;
    },
    ctx: RequestContext
  ): Promise<DropEntity[]> {
    ctx.timer?.start(
      `${this.constructor.name}->findRealtimeLeaderboardDropsOrderedByUsersVotes`
    );
    const orderBy = getVoteLeaderboardOrderBy({
      sortOrder: params.sort_order,
      voteColumn: 'r.vote',
      timestampColumn: 'r.timestamp',
      dropIdColumn: 'r.drop_id'
    });
    const hasPriceBounds = this.hasLeaderboardPriceBounds(params);
    const priceSql = this.getLeaderboardPriceSqlParts(hasPriceBounds);
    const unvotedByMeSql = this.getLeaderboardUnvotedByMeSqlParts(
      params,
      params.voter_id
    );
    const curationFilter = params.curation_id
      ? `and exists (
          select 1 from ${DROP_CURATIONS_TABLE} dc
          where dc.drop_id = d.id and dc.curation_id = :curation_id
        )`
      : '';
    const additionalActionPromiseFilter =
      this.getLeaderboardAdditionalActionPromiseFilterSql(params);
    const sql = `
    with
      v_vot_tim as (select drop_id, max(timestamp) as timestamp from ${legacyGetView(DROP_REAL_VOTER_VOTE_IN_TIME_TABLE)} where wave_id = :wave_id and voter_id = :voter_id group by 1),
      v_vot_as as (select dv.* from ${legacyGetView(DROP_REAL_VOTER_VOTE_IN_TIME_TABLE)} dv join v_vot_tim on v_vot_tim.timestamp = dv.timestamp and v_vot_tim.drop_id = dv.drop_id where dv.voter_id = :voter_id),
      ddata as (select d.id                                    as drop_id,
                      cast(ifnull(r.vote, 0) as signed)         as vote,
                      cast(ifnull(r.timestamp, d.created_at) as signed) as timestamp
               from ${DROPS_TABLE} d
                        left join v_vot_as r ON r.drop_id = d.id
               where d.wave_id = :wave_id
                 and d.drop_type = '${DropType.PARTICIPATORY}'
                 ${curationFilter}
                 ${additionalActionPromiseFilter}),
      dranks as (
            select drop_id, rnk, vote, timestamp from (select drop_id,
                                                 vote,
                                                 timestamp,
                                                 RANK() OVER (ORDER BY vote DESC, timestamp ASC) AS rnk
                                          from ddata) drop_ranks
          )${priceSql.cteClause}
      select d.* from dranks r
      join ${DROPS_TABLE} d on d.id = r.drop_id
      ${unvotedByMeSql.joinClause}
      ${priceSql.joinClause}
      where 1 = 1
        ${
          params.unvoted_by_me ? unvotedByMeSql.filterClause : 'and r.vote <> 0'
        }
        ${priceSql.filterClause}
      order by ${orderBy} limit :limit offset :offset
    `;
    const sqlParams = {
      wave_id: params.wave_id,
      voter_id: params.voter_id,
      curation_id: params.curation_id ?? null,
      ...this.getLeaderboardPriceSqlParams(params, hasPriceBounds),
      ...this.getLeaderboardAdditionalActionPromiseSqlParams(params),
      limit: params.limit,
      offset: params.offset
    };
    const results = await this.db.execute<DropEntity>(sql, sqlParams, {
      wrappedConnection: ctx.connection
    });
    ctx.timer?.stop(
      `${this.constructor.name}->findRealtimeLeaderboardDropsOrderedByUsersVotes`
    );
    return results;
  }

  async countParticipatoryDrops(
    params: LeaderboardParams,
    ctx: RequestContext,
    voterId: string | null = null
  ): Promise<number> {
    ctx.timer?.start(`${this.constructor.name}->countLeaderboardDrops`);
    const hasPriceBounds = this.hasLeaderboardPriceBounds(params);
    // The view's participatory drops of the wave, read by candidate id
    // instead of walking every drop of the wave through the view.
    const participantDrops = `participant_candidates pc
        join ${legacyGetView(DROPS_TABLE)} d on d.id = pc.id`;
    const priceSql = this.getLeaderboardPriceSqlParts(
      hasPriceBounds,
      participantDrops
    );
    const unvotedByMeSql = this.getLeaderboardUnvotedByMeSqlParts(
      params,
      voterId
    );
    const curationFilter = params.curation_id
      ? `and exists (
          select 1 from ${DROP_CURATIONS_TABLE} dc
          where dc.drop_id = d.id and dc.curation_id = :curation_id
        )`
      : '';
    const additionalActionPromiseFilter =
      this.getLeaderboardAdditionalActionPromiseFilterSql(params);
    const countSql = `
        with ${legacyParticipantCandidatesCte('= :wave_id')}${priceSql.cteClause}
        select count(*) as cnt from ${participantDrops}
        ${unvotedByMeSql.joinClause}
        ${priceSql.joinClause}
        where d.wave_id = :wave_id and d.drop_type = :drop_type
        ${curationFilter}
          ${additionalActionPromiseFilter}
          ${unvotedByMeSql.filterClause}
          ${priceSql.filterClause}
        `;
    // Outside the facade rewrite: see legacyParticipantCandidatesCte.
    const count = await withoutLegacyCompetitionGetFacade(() =>
      this.db.oneOrNull<{ cnt: number }>(
        countSql,
        {
          wave_id: params.wave_id,
          drop_type: DropType.PARTICIPATORY,
          ...unvotedByMeSql.sqlParams,
          curation_id: params.curation_id,
          ...this.getLeaderboardAdditionalActionPromiseSqlParams(params),
          ...this.getLeaderboardPriceSqlParams(params, hasPriceBounds)
        },
        { wrappedConnection: ctx.connection }
      )
    ).then((it) => it?.cnt ?? 0);
    ctx.timer?.stop(`${this.constructor.name}->countLeaderboardDrops`);
    return count;
  }

  /**
   * Shared logs scoped to a drop use the (target_id, type, created_at) index.
   * Whole-wave queries retain a time budget across both activity sources.
   *
   * A whole-wave read that asks for more than vote edits has no index that
   * gives both the wave and the order: left alone, it reads and sorts every
   * log of the wave. Once the (wave, type, created_at) index exists, such a
   * read takes each type's first offset + limit rows from an index instead.
   */
  async findDropLogEntities(
    param: DropLogsQueryParams,
    ctx: RequestContext
  ): Promise<ProfileActivityLog[]> {
    ctx.timer?.start(`${this.constructor.name}->findDropLogs`);
    try {
      const byType = await this.findWaveLogsByType(param, ctx);
      if (byType) return byType;
      const includesVotes = param.log_types.includes(
        ProfileActivityLogType.DROP_VOTE_EDIT
      );
      const source = includesVotes
        ? param.log_types.length === 1
          ? `(${competitionVoteActivityLogsSql}) activity`
          : `${profileActivityWithVoteHistorySql} activity`
        : PROFILES_ACTIVITY_LOGS_TABLE;
      const dropSource = includesVotes
        ? source
        : `${source} force index (${PAL_TARGET_TYPE_CREATED_AT_INDEX})`;
      return await this.db.execute<ProfileActivityLog>(
        param.drop_id
          ? `select * from ${dropSource}
             where target_id = :drop_id and additional_data_2 = :wave_id and type in (:log_types)
             order by created_at ${param.sort_direction} limit :limit offset :offset`
          : `select /*+ MAX_EXECUTION_TIME(${WAVE_LOG_QUERY_BUDGET_MS}) */ * from ${source}
             where additional_data_2 = :wave_id and type in (:log_types)
             order by created_at ${param.sort_direction} limit :limit offset :offset`,
        param,
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->findDropLogs`);
    }
  }

  /**
   * The per-type read of a whole wave's logs, or undefined when it does not
   * apply: a drop's logs and vote-only reads already follow an index, and the
   * wave index may not be built yet. If the index went away under a running
   * process, the caller's scanned read answers and the index is looked for
   * again later.
   */
  private async findWaveLogsByType(
    param: DropLogsQueryParams,
    ctx: RequestContext
  ): Promise<ProfileActivityLog[] | undefined> {
    const readsLogTable = param.log_types.some(
      (type) => type !== ProfileActivityLogType.DROP_VOTE_EDIT
    );
    if (param.drop_id || !readsLogTable) return undefined;
    if (!(await waveLogIndexUsable(this.db))) return undefined;
    const { sql, params } = waveLogsByTypeSql(param, WAVE_LOG_QUERY_BUDGET_MS);
    try {
      return await this.db.execute<ProfileActivityLog>(sql, params, {
        wrappedConnection: ctx.connection
      });
    } catch (error) {
      if (!isMissingHintedIndex(error)) throw error;
      forgetWaveLogIndex();
      return undefined;
    }
  }

  async findDropVoteEditLogEntities(
    {
      wave_id,
      drop_id,
      offset,
      limit,
      sort_direction,
      voteActivitySource = 'history'
    }: {
      wave_id: string;
      drop_id: string;
      offset: number;
      limit: number;
      sort_direction: PageSortDirection;
      voteActivitySource?: 'history' | 'legacy-snapshot';
    },
    ctx: RequestContext
  ): Promise<ProfileActivityLog[]> {
    const timerKey = `${this.constructor.name}->findDropVoteEditLogEntities`;
    ctx.timer?.start(timerKey);
    try {
      const source =
        voteActivitySource === 'legacy-snapshot'
          ? `${PROFILES_ACTIVITY_LOGS_TABLE} force index (${PAL_TARGET_TYPE_CREATED_AT_INDEX})`
          : `(${competitionVoteActivityLogsSql}) activity`;
      return await this.db.execute<ProfileActivityLog>(
        `
        select *
        from ${source}
        where target_id = :drop_id
          and type = :log_type
          and additional_data_2 = :wave_id
        order by created_at ${sort_direction}
        limit :limit offset :offset
      `,
        {
          wave_id,
          drop_id,
          log_type: ProfileActivityLogType.DROP_VOTE_EDIT,
          limit,
          offset
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async findVotersInfo(
    params: DropVotersStatsParams,
    ctx: RequestContext
  ): Promise<DropVotersInfoFromDb[]> {
    ctx.timer?.start(`${this.constructor.name}->findVotersInfo`);
    let order_by = '';
    switch (params.sort) {
      case DropVotersStatsSort.ABSOLUTE: {
        order_by = 'absolute_votes_summed';
        break;
      }
      case DropVotersStatsSort.POSITIVE: {
        order_by = 'positive_votes_summed';
        break;
      }
      case DropVotersStatsSort.NEGATIVE:
        order_by = 'negative_votes_summed';
        break;
      default: {
        assertUnreachable(params.sort);
      }
    }
    const sql = `
    with voter_stats as (
      select
          voter_id,
          sum(votes) as votes_summed,
          sum(case when votes > 0 then votes else 0 end) as positive_votes_summed,
          sum(case when votes < 0 then votes else 0 end) as negative_votes_summed,
          sum(abs(votes)) as absolute_votes_summed,
          max(votes) as max_vote,
          min(votes) as min_vote,
          avg(votes) as average_vote,
          count(*) as different_drops_voted
      from ${legacyGetView(DROP_VOTER_STATE_TABLE)} where
        wave_id = :wave_id ${params.drop_id ? ` and drop_id = :drop_id ` : ``}
        and votes <> 0
        group by voter_id
    ) select * from voter_stats
      order by ${order_by} ${
        params.sort_direction
      } limit :page_size offset :offset
    `;
    const sqlParams = {
      ...params,
      offset: params.page_size * (params.page - 1)
    };
    const result = await this.db.execute<DropVotersInfoFromDb>(sql, sqlParams, {
      wrappedConnection: ctx.connection
    });
    ctx.timer?.stop(`${this.constructor.name}->findVotersInfo`);
    return result;
  }

  async countVoters(
    params: DropVotersStatsParams,
    ctx: RequestContext
  ): Promise<number> {
    ctx.timer?.start(`${this.constructor.name}->findVotersInfo`);
    const sql = `
      select
          count(distinct voter_id) as cnt
      from ${legacyGetView(DROP_VOTER_STATE_TABLE)} where
        wave_id = :wave_id ${params.drop_id ? ` and drop_id = :drop_id ` : ``}
        and votes <> 0
    `;
    const sqlParams = {
      ...params
    };
    const result = await this.db
      .oneOrNull<{ cnt: number }>(sql, sqlParams, {
        wrappedConnection: ctx.connection
      })
      .then((it) => it?.cnt ?? 0);
    ctx.timer?.stop(`${this.constructor.name}->findVotersInfo`);
    return result;
  }

  async findDropVotersByAbsoluteVote(
    params: DropVotersByAbsoluteVoteParams,
    ctx: RequestContext
  ): Promise<DropVoterVoteFromDb[]> {
    const timerKey = `${this.constructor.name}->findDropVotersByAbsoluteVote`;
    ctx.timer?.start(timerKey);
    try {
      return await this.db.execute<DropVoterVoteFromDb>(
        `
        select voter_id, votes as vote
        from ${legacyGetView(DROP_VOTER_STATE_TABLE)}
        where wave_id = :wave_id
          and drop_id = :drop_id
          and votes <> 0
        order by abs(votes) ${params.sort_direction}
        limit :page_size offset :offset
      `,
        {
          ...params,
          offset: params.page_size * (params.page - 1)
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async findAllDropVotersByVoteDesc(
    params: Pick<DropVotersByAbsoluteVoteParams, 'wave_id' | 'drop_id'>,
    ctx: RequestContext
  ): Promise<DropVoterVoteFromDb[]> {
    const timerKey = `${this.constructor.name}->findAllDropVotersByVoteDesc`;
    ctx.timer?.start(timerKey);
    try {
      return await this.db.execute<DropVoterVoteFromDb>(
        `
        select voter_id, votes as vote
        from ${legacyGetView(DROP_VOTER_STATE_TABLE)}
        where wave_id = :wave_id
          and drop_id = :drop_id
          and votes <> 0
        order by votes desc
      `,
        params,
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async countDropVotersByAbsoluteVote(
    params: Pick<DropVotersByAbsoluteVoteParams, 'wave_id' | 'drop_id'>,
    ctx: RequestContext
  ): Promise<number> {
    const timerKey = `${this.constructor.name}->countDropVotersByAbsoluteVote`;
    ctx.timer?.start(timerKey);
    try {
      return await this.db
        .oneOrNull<{ cnt: number }>(
          `
          select count(*) as cnt
          from ${legacyGetView(DROP_VOTER_STATE_TABLE)}
          where wave_id = :wave_id
            and drop_id = :drop_id
            and votes <> 0
        `,
          params,
          { wrappedConnection: ctx.connection }
        )
        .then((it) => it?.cnt ?? 0);
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async getWinDecisionsForDrops(
    dropIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, WaveDecisionWinnerDropWithSaleEntity>> {
    if (!dropIds.length) {
      return {};
    }
    ctx.timer?.start(`${this.constructor.name}->getWinDecisionsForDrops`);
    const entities = await this.db.execute<
      Omit<WaveDecisionWinnerDropWithSaleEntity, 'prizes'> & { prizes: string }
    >(
      `select
          wd.*,
          acw.trigger_time as sale_time,
          case
            when acw.trigger_time is null then null
            else acw.trigger_price
          end as sale_price,
          case
            when acw.trigger_time is null then null
            else acw.trigger_price_currency
          end as sale_price_currency
        from ${legacyGetView(WAVES_DECISION_WINNER_DROPS_TABLE)} wd
        left join ${ART_CURATION_TOKEN_WATCH_DROPS_TABLE} acwd
          on acwd.drop_id = wd.drop_id
        left join ${ART_CURATION_TOKEN_WATCHES_TABLE} acw
          on acw.id = acwd.watch_id
        where wd.drop_id in (:dropIds)`,
      { dropIds },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop(`${this.constructor.name}->getWinDecisionsForDrops`);
    return entities.reduce(
      (acc, it) => {
        acc[it.drop_id] = { ...it, prizes: JSON.parse(it.prizes) };
        return acc;
      },
      {} as Record<string, WaveDecisionWinnerDropWithSaleEntity>
    );
  }

  async findWaveIdByDropId(
    dropId: string,
    ctx: RequestContext
  ): Promise<string | null> {
    return await this.db
      .oneOrNull<{
        wave_id: string;
      }>(
        `select wave_id from ${DROPS_TABLE} where id = :dropId`,
        { dropId },
        { wrappedConnection: ctx.connection }
      )
      .then((it) => it?.wave_id ?? null);
  }

  async findDropIdsOfWavesWhereNegativeVotesAreNotAllowed(
    dropIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<string[]> {
    if (!dropIds.length) {
      return [];
    }
    const results = await this.db.execute<{ id: string }>(
      `
      select d.id from ${DROPS_TABLE} d join ${legacyGetView(WAVES_TABLE)} w on w.id = d.wave_id where w.forbid_negative_votes and d.id in (:dropIds)
    `,
      { dropIds },
      { wrappedConnection: connection }
    );
    return results.map((it) => it.id);
  }

  async getWinnerDropVoters(
    {
      drop_id,
      page_size,
      page,
      direction
    }: {
      drop_id: string;
      page: number;
      page_size: number;
      direction: PageSortDirection;
    },
    ctx: RequestContext
  ): Promise<WinnerDropVoterVoteEntity[]> {
    const params = {
      limit: page_size,
      offset: page_size * (page - 1),
      dropId: drop_id
    };
    return await this.db.execute<WinnerDropVoterVoteEntity>(
      `select * from ${legacyGetView(WINNER_DROP_VOTER_VOTES_TABLE)} where drop_id = :dropId order by abs(votes) ${direction} limit :limit offset :offset`,
      params,
      { wrappedConnection: ctx.connection }
    );
  }

  async countWinnerDropVoters(
    dropId: string,
    ctx: RequestContext
  ): Promise<number> {
    return await this.db
      .oneOrNull<{
        cnt: number;
      }>(
        `select count(*) as cnt from ${legacyGetView(WINNER_DROP_VOTER_VOTES_TABLE)} where drop_id = :dropId`,
        { dropId },
        { wrappedConnection: ctx.connection }
      )
      .then((res) => res?.cnt ?? 0);
  }

  async getAllWinnerDropVotersByVoteDesc(
    dropId: string,
    ctx: RequestContext
  ): Promise<WinnerDropVoterVoteEntity[]> {
    const timerKey = `${this.constructor.name}->getAllWinnerDropVotersByVoteDesc`;
    ctx.timer?.start(timerKey);
    try {
      return await this.db.execute<WinnerDropVoterVoteEntity>(
        `select * from ${legacyGetView(WINNER_DROP_VOTER_VOTES_TABLE)} where drop_id = :dropId and votes <> 0 order by votes desc`,
        { dropId },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async searchDropsInWave(
    param: DropSearchParams,
    ctx: RequestContext
  ): Promise<DropEntity[]> {
    try {
      ctx.timer?.start(`${this.constructor.name}->searchDropsInWave`);
      const normalizedTerm = param.term?.trim().replace(/\s+/g, ' ');
      const filters: string[] = [];
      const queryParams: Record<string, string | number | string[]> = {
        limit: param.limit,
        offset: param.offset
      };
      if (param.wave_id) {
        filters.push('d.wave_id = :wave_id');
        queryParams.wave_id = param.wave_id;
      } else {
        const groups = param.group_ids_user_is_eligible_for ?? [];
        filters.push(`EXISTS (
          SELECT 1 FROM ${legacyGetView(WAVES_TABLE)} search_wave
          WHERE search_wave.id = d.wave_id
            AND (search_wave.is_direct_message = false OR search_wave.visibility_group_id IS NOT NULL)
            AND ${waveReadAccessSql('search_wave', groups.length > 0, 'searchGroups')}
        )`);
        if (groups.length) queryParams.searchGroups = groups;
      }

      if (param.cursor) {
        filters.push(
          '(d.created_at < :cursorCreatedAt OR (d.created_at = :cursorCreatedAt AND d.id < :cursorId))'
        );
        queryParams.cursorCreatedAt = param.cursor.created_at;
        queryParams.cursorId = param.cursor.id;
      }

      if (normalizedTerm) {
        const booleanPrefixQuery = normalizedTerm
          .replace(/[+\-><()~*:"@]/g, ' ')
          .split(/\s+/)
          .filter(Boolean)
          .map((token) => `+${token}*`)
          .join(' ');
        if (!booleanPrefixQuery) {
          return [];
        }
        const likeTerm = normalizedTerm.replace(/[\\%_]/g, '\\$&');
        const recentPage = await this.tryRecentPublicDropSearch(
          param,
          { term: booleanPrefixQuery, likeTerm },
          ctx
        );
        if (recentPage) return recentPage;

        filters.push(`EXISTS (
          SELECT 1
          FROM ${DROPS_PARTS_TABLE} p
          WHERE p.drop_id = d.id
            AND ${DROP_SEARCH_PREFIX_MATCH_SQL}
            AND ${DROP_SEARCH_PHRASE_MATCH_SQL}
        )`);
        queryParams.term = booleanPrefixQuery;
        queryParams.likeTerm = likeTerm;
      }

      if (param.author_id) {
        filters.push('d.author_id = :author_id');
        filters.push(publicCompetitionDropSql('d', 'anonymityViewerId'));
        queryParams.author_id = param.author_id;
        queryParams.anonymityViewerId = competitionAnonymityViewerId(ctx) ?? '';
      }
      if (param.after !== undefined) {
        filters.push('d.created_at >= :after');
        queryParams.after = param.after;
      }
      if (param.before !== undefined) {
        filters.push('d.created_at < :before');
        queryParams.before = param.before;
      }

      return this.db.execute<DropEntity>(
        `
        SELECT ${param.wave_id ? '' : `/*+ MAX_EXECUTION_TIME(${GLOBAL_SEARCH_QUERY_BUDGET_MS}) */`}
            d.*
        FROM ${DROPS_TABLE} d
        WHERE ${filters.join('\n          AND ')}
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT :limit OFFSET :offset
      `,
        queryParams,
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->searchDropsInWave`);
    }
  }

  private async tryRecentPublicDropSearch(
    search: DropSearchParams,
    text: { term: string; likeTerm: string },
    ctx: RequestContext
  ): Promise<DropEntity[] | undefined> {
    if (
      search.wave_id ||
      search.group_ids_user_is_eligible_for?.length ||
      search.author_id ||
      search.cursor ||
      search.after !== undefined ||
      search.before !== undefined ||
      search.offset !== 0
    ) {
      return undefined;
    }

    const timerKey = `${this.constructor.name}->tryRecentPublicDropSearch`;
    const projectedDrops = isLegacyCompetitionGetFacadeScope()
      ? legacyGetView(DROPS_TABLE)
      : DROPS_TABLE;
    try {
      ctx.timer?.start(timerKey);
      // The covering index includes the InnoDB primary key (serial_no).
      // A separate skip scan seeks to the date cutoff for each wave prefix.
      // CASE keeps MATCH as a predicate on the parts read by primary key.
      const recentPage = await withoutLegacyCompetitionGetFacade(() =>
        this.db.execute<DropEntity>(
          `SELECT /*+ MAX_EXECUTION_TIME(${RECENT_DROP_SEARCH_BUDGET_MS}) */ projected.*
          FROM (
            SELECT /*+ NO_MERGE(recent_drops) */ DISTINCT d.id, d.created_at
            FROM (
              SELECT /*+ SKIP_SCAN(candidate ${DROP_SEARCH_WAVE_DATE_INDEX}) */
                candidate.serial_no, candidate.wave_id
              FROM ${DROPS_TABLE} candidate FORCE INDEX (${DROP_SEARCH_WAVE_DATE_INDEX})
              WHERE candidate.created_at >= :recentSince
            ) recent_drops
            STRAIGHT_JOIN (
              SELECT DISTINCT w.id
              FROM ${WAVES_TABLE} w
              WHERE w.is_direct_message = FALSE
                AND ${waveReadAccessSql('w', false)}
            ) readable_waves ON readable_waves.id = recent_drops.wave_id
            STRAIGHT_JOIN ${DROPS_TABLE} d ON d.serial_no = recent_drops.serial_no
            STRAIGHT_JOIN ${DROPS_PARTS_TABLE} p
              FORCE INDEX (PRIMARY, idx_drop_part_content_fulltext)
              ON p.drop_id = d.id
            WHERE CASE
              WHEN ${DROP_SEARCH_PHRASE_MATCH_SQL}
                THEN ${DROP_SEARCH_PREFIX_MATCH_SQL}
              ELSE FALSE
            END
            ORDER BY d.created_at DESC, d.id DESC
            LIMIT :limit
          ) page_ids
          JOIN ${projectedDrops} projected ON projected.id = page_ids.id
          ORDER BY page_ids.created_at DESC, page_ids.id DESC`,
          {
            ...text,
            limit: search.limit,
            recentSince: Time.daysAgo(RECENT_DROP_SEARCH_WINDOW_DAYS).toMillis()
          },
          { wrappedConnection: ctx.connection }
        )
      );
      // The API includes the lookahead row in the limit. A full recent page
      // sorts ahead of every match omitted by the cutoff.
      return recentPage.length === search.limit ? recentPage : undefined;
    } catch (error) {
      // The full search can run when a named index changes or the recent read times out.
      const missingHintedIndex =
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'ER_KEY_DOES_NOT_EXITS';
      if (!missingHintedIndex && !isQueryTimeout(error)) throw error;
      return undefined;
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async searchDropsContainingPhraseInWave(
    param: {
      wave_id: string;
      term: string;
      limit: number;
      offset: number;
    },
    ctx: RequestContext
  ): Promise<DropEntity[]> {
    return this.searchDropsInWave(param, ctx);
  }

  async searchWaveAuthors(
    param: { wave_id: string; handle: string; limit: number },
    ctx: RequestContext
  ): Promise<WaveSearchAuthor[]> {
    const normalizedHandle = param.handle
      .trim()
      .toLowerCase()
      .replace(/[\\%_]/g, String.raw`\$&`);
    return this.db.execute<WaveSearchAuthor>(
      String.raw`SELECT DISTINCT
          p.external_id AS id,
          p.handle,
          p.pfp_url AS pfp
       FROM ${PROFILES_TABLE} p
       INNER JOIN ${DROPS_TABLE} d ON d.author_id = p.external_id
       WHERE d.wave_id = :wave_id
         AND ${publicCompetitionDropSql('d', 'anonymityViewerId')}
         AND p.normalised_handle LIKE CONCAT(:handle, '%') ESCAPE '\\'
       ORDER BY handle ASC
       LIMIT :limit`,
      {
        wave_id: param.wave_id,
        handle: normalizedHandle,
        limit: param.limit,
        anonymityViewerId: competitionAnonymityViewerId(ctx) ?? null
      },
      { wrappedConnection: ctx.connection }
    );
  }

  public async countBoostsOfGivenDrops(
    dropIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, number>> {
    try {
      ctx.timer?.start(`${this.constructor.name}->countBoostsOfGivenDrops`);
      if (!dropIds.length) {
        return {};
      }
      const res = await this.db.execute<{ drop_id: string; cnt: number }>(
        `
          select drop_id, count(*) as cnt from ${DROP_BOOSTS_TABLE} where drop_id in (:dropIds) group by 1
        `,
        { dropIds },
        { wrappedConnection: ctx.connection }
      );
      return res.reduce(
        (acc, it) => {
          acc[it.drop_id] = +it.cnt;
          return acc;
        },
        {} as Record<string, number>
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->countBoostsOfGivenDrops`);
    }
  }

  /**
   * Thread sizes for drops with collapsed replies. drop_relations
   * lists every ancestor, so this counts the whole thread under each drop.
   * Drops without replies are omitted.
   */
  public async countCollapsedRepliesOfGivenDrops(
    dropIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, number>> {
    const timerKey = `${this.constructor.name}->countCollapsedRepliesOfGivenDrops`;
    try {
      ctx.timer?.start(timerKey);
      if (!dropIds.length) {
        return {};
      }
      const res = await this.db.execute<{ drop_id: string; cnt: number }>(
        `
          select r.parent_id as drop_id, count(*) as cnt
          from ${DROP_RELATIONS_TABLE} r
          join ${legacyGetView(WAVES_TABLE)} w on w.id = r.wave_id
          join ${DROPS_TABLE} root on root.id = r.parent_id
          join ${DROPS_TABLE} d on d.id = r.child_id
          where r.parent_id in (:dropIds)
            and (w.chat_replies_collapsed = true or
              (root.collapse_replies = true and root.reply_to_drop_id is null))
          group by r.parent_id
        `,
        { dropIds },
        { wrappedConnection: ctx.connection }
      );
      return res.reduce(
        (acc, it) => {
          acc[it.drop_id] = +it.cnt;
          return acc;
        },
        {} as Record<string, number>
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async whichOfGivenDropsAreBoostedByIdentity(
    dropIds: string[],
    identityId: string,
    ctx: RequestContext
  ): Promise<Set<string>> {
    try {
      ctx.timer?.start(
        `${this.constructor.name}->whichOfGivenDropsAreBoostedByIdentity`
      );
      if (!dropIds.length) {
        return new Set<string>();
      }
      const res = await this.db.execute<{ drop_id: string }>(
        `
          select drop_id from ${DROP_BOOSTS_TABLE} where booster_id = :identityId and drop_id in (:dropIds)
        `,
        { dropIds, identityId },
        { wrappedConnection: ctx.connection }
      );
      return collections.toSet(res.map((it) => it.drop_id));
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->whichOfGivenDropsAreBoostedByIdentity`
      );
    }
  }

  /**
   * The viewer's groups as one shared table (see viewerGroupsCte), so a
   * statement inlines them once instead of once per visibility check.
   */
  private async sharedViewerGroups(
    name: string,
    groupIds: readonly string[],
    otherInlinedBytes = 0
  ): Promise<ViewerGroupsCte | undefined> {
    // Share only when two inlined copies (plus the statement's other inlined
    // lists) would reach the pinning size; below that the inlined list is
    // the cheaper plan.
    if (!viewerGroupsWorthSharing(groupIds, 2, otherInlinedBytes))
      return undefined;
    const supported = await viewerGroupsCteSupported(this.db, [
      WAVES_TABLE,
      legacyGetView(WAVES_TABLE)
    ]);
    return supported
      ? viewerGroupSets.source(this.db, name, groupIds)
      : undefined;
  }

  public async findBoostedDrops(
    {
      wave_id,
      eligibile_groups,
      limit,
      offset,
      booster_id,
      author_id,
      min_boosts,
      order_by,
      count_only_boosts_after,
      order
    }: {
      wave_id: string | null;
      eligibile_groups: string[];
      limit: number;
      offset: number;
      booster_id: string | null;
      author_id: string | null;
      min_boosts: number | null;
      order_by:
        | 'last_boosted_at'
        | 'first_boosted_at'
        | 'drop_created_at'
        | 'boosts';
      count_only_boosts_after: number;
      order: 'ASC' | 'DESC';
    },
    ctx: RequestContext
  ): Promise<DropEntity[]> {
    try {
      ctx.timer?.start(`${this.constructor.name}->findBoostedDrops`);
      const groups = await this.sharedViewerGroups(
        'bd_viewer_groups',
        eligibile_groups
      );
      const aggregateSql = `
        select
          d.id as drop_id,
          d.created_at as drop_created_at,
          count(*) as boosts,
          min(p.boosted_at) as first_boosted_at,
          max(p.boosted_at) as last_boosted_at,
          sum(if(p.booster_id = :booster_id or :booster_id is null, 1, 0)) as includes_booster
        from ${DROPS_TABLE} d
        JOIN ${DROP_BOOSTS_TABLE} p on p.drop_id = d.id
        join ${legacyGetView(WAVES_TABLE)} w on w.id = d.wave_id
        where p.boosted_at > :count_only_boosts_after
        and ${waveReadAccessSql('w', eligibile_groups.length > 0, 'eligibile_groups', groups?.setSql)}
        ${author_id ? ` and d.author_id = :author_id and ${publicCompetitionDropSql('d', 'anonymityViewerId')} ` : ''}
        ${wave_id ? ` and d.wave_id = :wave_id ` : ''}
        group by 1, 2
      `;
      const sql = `
        with ${groups ? `${groups.cteSql},` : ''} boosts_aggregate as (${aggregateSql}) select d.* from boosts_aggregate a
        join ${DROPS_TABLE} d on a.drop_id = d.id
        where a.includes_booster > 0
        ${min_boosts !== null ? ` and a.boosts >= :min_boosts ` : ''}
        order by ${order_by} ${order} limit :limit offset :offset
      `;
      return await this.db.execute<DropEntity>(
        sql,
        {
          wave_id,
          eligibile_groups,
          limit,
          offset,
          booster_id,
          author_id,
          anonymityViewerId: competitionAnonymityViewerId(ctx) ?? null,
          min_boosts,
          order_by,
          count_only_boosts_after,
          order,
          ...groups?.params
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->findBoostedDrops`);
    }
  }

  public async countBoostedDrops(
    {
      wave_id,
      booster_id,
      author_id,
      eligibile_groups,
      min_boosts,
      count_only_boosts_after
    }: {
      wave_id: string | null;
      eligibile_groups: string[];
      booster_id: string | null;
      author_id: string | null;
      min_boosts: number | null;
      count_only_boosts_after: number;
    },
    ctx: RequestContext
  ): Promise<number> {
    try {
      ctx.timer?.start(`${this.constructor.name}->countBoostedDrops`);
      const groups = await this.sharedViewerGroups(
        'bd_viewer_groups',
        eligibile_groups
      );
      const aggregateSql = `
        select
          d.id as drop_id,
          d.created_at as drop_created_at,
          count(*) as boosts,
          min(p.boosted_at) as first_boosted_at,
          max(p.boosted_at) as last_boosted_at,
          sum(if(p.booster_id = :booster_id or :booster_id is null, 1, 0)) as includes_booster
        from ${DROPS_TABLE} d
        join ${DROP_BOOSTS_TABLE} p on p.drop_id = d.id
        join ${legacyGetView(WAVES_TABLE)} w on w.id = d.wave_id
        where p.boosted_at > :count_only_boosts_after
        and ${waveReadAccessSql('w', eligibile_groups.length > 0, 'eligibile_groups', groups?.setSql)}
        ${author_id ? ` and d.author_id = :author_id and ${publicCompetitionDropSql('d', 'anonymityViewerId')} ` : ''}
        ${wave_id ? ` and d.wave_id = :wave_id ` : ''}
        group by 1, 2
      `;
      const sql = `
        with ${groups ? `${groups.cteSql},` : ''} boosts_aggregate as (${aggregateSql}) select count(a.drop_id) as cnt from boosts_aggregate a
        where a.includes_booster > 0
        ${min_boosts !== null ? ` and a.boosts >= :min_boosts ` : ''}
      `;
      const res = await this.db.oneOrNull<{ cnt: number }>(
        sql,
        {
          wave_id,
          booster_id,
          author_id,
          anonymityViewerId: competitionAnonymityViewerId(ctx) ?? null,
          min_boosts,
          eligibile_groups,
          count_only_boosts_after,
          ...groups?.params
        },
        { wrappedConnection: ctx.connection }
      );
      return res?.cnt ?? 0;
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->countBoostedDrops`);
    }
  }

  async boostDrop(
    {
      drop_id,
      booster_id,
      wave_id
    }: { drop_id: string; booster_id: string; wave_id: string },
    ctx: RequestContext
  ) {
    return withWebSocketMutation(this.db, ctx, async (ctx) => {
      const mutationResult = await (async () => {
        await this.db.execute(
          `insert into ${DROP_BOOSTS_TABLE} (drop_id, booster_id, wave_id, boosted_at) values (:drop_id, :booster_id, :wave_id, :boosted_at) on duplicate key update booster_id = values(booster_id)`,
          {
            drop_id,
            booster_id,
            boosted_at: Time.currentMillis(),
            wave_id
          },
          { wrappedConnection: ctx.connection }
        );
      })();
      await recordWebSocketEvent(
        { type: 'drop', dropId: drop_id, updateType: 'DROP_UPDATE' },
        ctx,
        this.db
      );
      return mutationResult;
    });
  }

  async deleteDropBoost(
    { drop_id, booster_id }: { drop_id: string; booster_id: string },
    ctx: RequestContext
  ) {
    return withWebSocketMutation(this.db, ctx, async (ctx) => {
      const mutationResult = await (async () => {
        await this.db.execute(
          `delete from ${DROP_BOOSTS_TABLE} where drop_id = :drop_id and booster_id = :booster_id`,
          { drop_id, booster_id },
          { wrappedConnection: ctx.connection }
        );
      })();
      await recordWebSocketEvent(
        { type: 'drop', dropId: drop_id, updateType: 'DROP_UPDATE' },
        ctx,
        this.db
      );
      return mutationResult;
    });
  }

  async findDropBoostsByDropId(
    dropId: string,
    ctx: RequestContext
  ): Promise<DropBoostEntity[]> {
    const timerKey = `${this.constructor.name}->findDropBoostsByDropId`;
    ctx.timer?.start(timerKey);
    try {
      return await this.db.execute<DropBoostEntity>(
        `
        select *
        from ${DROP_BOOSTS_TABLE}
        where drop_id = :dropId
        order by boosted_at desc
      `,
        { dropId },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async findCollapsedReplyRoots(
    replyIds: string[],
    ctx: RequestContext,
    includeWaveWide = false
  ): Promise<Record<string, { id: string; serial_no: number }>> {
    if (!replyIds.length) return {};
    const timer = `${this.constructor.name}->findCollapsedReplyRoots`;
    ctx.timer?.start(timer);
    try {
      const roots = await this.db.execute<{
        child_id: string;
        id: string;
        serial_no: number;
      }>(
        `select r.child_id, root.id, root.serial_no
         from ${DROP_RELATIONS_TABLE} r
         join ${DROPS_TABLE} root
           on root.id = r.parent_id
           and root.wave_id = r.wave_id
           and root.reply_to_drop_id is null
         ${includeWaveWide ? `join ${legacyGetView(WAVES_TABLE)} w on w.id = r.wave_id` : ''}
         where r.child_id in (:replyIds)
           and (root.collapse_replies = true${includeWaveWide ? ' or w.chat_replies_collapsed = true' : ''})`,
        { replyIds },
        { wrappedConnection: ctx.connection }
      );
      return Object.fromEntries(
        roots.map(({ child_id, id, serial_no }) => [
          child_id,
          { id, serial_no }
        ])
      );
    } finally {
      ctx.timer?.stop(timer);
    }
  }

  async hasDropReplies(dropId: string, ctx: RequestContext): Promise<boolean> {
    const replies = await this.db.execute(
      `select 1
       from ${DROP_RELATIONS_TABLE} r
       join ${DROPS_TABLE} d on d.id = r.child_id
       where r.parent_id = :dropId
       limit 1`,
      { dropId },
      { wrappedConnection: ctx.connection }
    );
    return replies.length > 0;
  }

  async setDropReplyCollapse(
    {
      dropId,
      waveId,
      collapseReplies
    }: {
      dropId: string;
      waveId: string;
      collapseReplies: boolean;
    },
    ctx: RequestContext
  ): Promise<boolean> {
    const timer = `${this.constructor.name}->setDropReplyCollapse`;
    ctx.timer?.start(timer);
    try {
      const result = await this.db.execute(
        `update ${DROPS_TABLE}
         set collapse_replies = :collapseReplies
         where id = :dropId and collapse_replies <> :collapseReplies`,
        { dropId, collapseReplies },
        { wrappedConnection: ctx.connection }
      );
      const changed = this.db.getAffectedRows(result) > 0;
      if (changed && ctx.connection) {
        await invalidateWaveUnreadCacheForWaveAfterCommit(
          waveId,
          ctx.connection
        );
      }
      return changed;
    } finally {
      ctx.timer?.stop(timer);
    }
  }

  async updateHideLinkPreview(
    {
      drop_id,
      hide_link_preview
    }: {
      drop_id: string;
      hide_link_preview: boolean;
    },
    ctx: RequestContext
  ): Promise<boolean> {
    return withWebSocketMutation(this.db, ctx, async (ctx) => {
      const mutationResult = await (async () => {
        ctx.timer?.start(`${this.constructor.name}->updateHideLinkPreview`);
        const result = await this.db.execute(
          `update ${DROPS_TABLE}
       set hide_link_preview = :hide_link_preview
       where id = :drop_id
         and not (hide_link_preview <=> :hide_link_preview)`,
          { drop_id, hide_link_preview },
          { wrappedConnection: ctx.connection }
        );
        ctx.timer?.stop(`${this.constructor.name}->updateHideLinkPreview`);
        return this.db.getAffectedRows(result) > 0;
      })();
      if (mutationResult)
        await recordWebSocketEvent(
          { type: 'drop', dropId: drop_id, updateType: 'DROP_UPDATE' },
          ctx,
          this.db
        );
      return mutationResult;
    });
  }

  async getDropAuthorHandle(
    dropId: string,
    ctx: RequestContext
  ): Promise<string | null> {
    return await this.db
      .oneOrNull<{ handle: string }>(
        `
        select i.handle as handle from ${DROPS_TABLE} d
        join ${IDENTITIES_TABLE} i on i.profile_id = d.author_id
        where d.id = :dropId
      `,
        { dropId },
        { wrappedConnection: ctx.connection }
      )
      .then((it) => it?.handle ?? null);
  }
}

export interface DropVotersInfoFromDb {
  readonly voter_id: string;
  readonly votes_summed: number;
  readonly positive_votes_summed: number;
  readonly negative_votes_summed: number;
  readonly absolute_votes_summed: number;
  readonly max_vote: number;
  readonly min_vote: number;
  readonly average_vote: number;
  readonly different_drops_voted: number;
}

export interface DropVoterVoteFromDb {
  readonly voter_id: string;
  readonly vote: number;
}

export interface DropVotersByAbsoluteVoteParams {
  readonly wave_id: string;
  readonly drop_id: string;
  readonly page_size: number;
  readonly page: number;
  readonly sort_direction: PageSortDirection;
}

export interface ProfileOverVoteAmountInWave extends TotalGivenVotesInWave {
  profile_id: string;
  credit_limit: number;
}

export interface TotalGivenVotesInWave {
  readonly wave_id: string;
  readonly drop_id: string | null;
  readonly credit_scope: WaveCreditScope;
  readonly total_given_votes: number;
}

export type NewDropEntity = Omit<DropEntity, 'serial_no'> & {
  serial_no: number | null;
};

export enum LeaderboardSort {
  RANK = 'RANK',
  REALTIME_VOTE = 'REALTIME_VOTE',
  MY_REALTIME_VOTE = 'MY_REALTIME_VOTE',
  CREATED_AT = 'CREATED_AT',
  PRICE = 'PRICE',
  RATING_PREDICTION = 'RATING_PREDICTION',
  TREND = 'TREND'
}

export interface LeaderboardParams {
  readonly wave_id: string;
  readonly page_size: number;
  readonly page: number;
  readonly sort_direction: PageSortDirection;
  readonly sort: LeaderboardSort;
  readonly curation_id: string | null;
  readonly unvoted_by_me: boolean;
  readonly is_additional_action_promised: boolean | null;
  readonly price_currency: string | null;
  readonly min_price: number | null;
  readonly max_price: number | null;
}

export interface DropLogsQueryParams {
  readonly wave_id: string;
  readonly offset: number;
  readonly limit: number;
  readonly drop_id: string | null;
  readonly log_types: string[];
  readonly sort_direction: PageSortDirection;
}

export enum DropVotersStatsSort {
  ABSOLUTE = 'ABSOLUTE',
  POSITIVE = 'POSITIVE',
  NEGATIVE = 'NEGATIVE'
}

export interface DropVotersStatsParams {
  readonly wave_id: string;
  readonly drop_id: string | null;
  readonly page_size: number;
  readonly page: number;
  readonly sort_direction: PageSortDirection;
  readonly sort: DropVotersStatsSort;
}

export interface LightDropIdRow {
  readonly id: string;
  readonly serial_no: number;
}

function getVoteOrRankLeaderboardOrderBy({
  sortByVote,
  sortOrder,
  voteColumn,
  timestampColumn,
  rankColumn,
  dropIdColumn
}: {
  readonly sortByVote: boolean;
  readonly sortOrder: PageSortDirection;
  readonly voteColumn: string;
  readonly timestampColumn: string;
  readonly rankColumn: string;
  readonly dropIdColumn: string;
}): string {
  if (!sortByVote) {
    return `${rankColumn} ${sortOrder}, ${dropIdColumn} ASC`;
  }
  return getVoteLeaderboardOrderBy({
    sortOrder,
    voteColumn,
    timestampColumn,
    dropIdColumn
  });
}

function getVoteLeaderboardOrderBy({
  sortOrder,
  voteColumn,
  timestampColumn,
  dropIdColumn
}: {
  readonly sortOrder: PageSortDirection;
  readonly voteColumn: string;
  readonly timestampColumn: string;
  readonly dropIdColumn: string;
}): string {
  return `${voteColumn} ${sortOrder}, ${timestampColumn} ${reverseSortDirection(
    sortOrder
  )}, ${dropIdColumn} ASC`;
}

function reverseSortDirection(sortOrder: PageSortDirection): PageSortDirection {
  switch (sortOrder) {
    case PageSortDirection.ASC:
      return PageSortDirection.DESC;
    case PageSortDirection.DESC:
      return PageSortDirection.ASC;
    default:
      return assertUnreachable(sortOrder);
  }
}

export type DropWithMediaAndPart = DropEntity & {
  part_drop_part_id: number | null;
  part_content: string | null;
  part_quoted_drop_id: string | null;
  medias_json: string | null;
  wave_name: string;
  author: string;
};

export interface IdentityNominationDrop {
  readonly drop_id: string;
  readonly author_id: string;
  readonly wave_id: string;
  readonly nominated_profile_id: string;
  readonly created_at: number;
  readonly serial_no: number;
  readonly has_won: boolean;
}

export const dropsDb = new DropsDb(dbSupplier);
