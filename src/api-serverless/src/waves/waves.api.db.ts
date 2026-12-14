import {
  recordWebSocketEvent,
  recordWebSocketEvents,
  withWebSocketMutation
} from '@/websocket-outbox/outbox.db';
import { PushNotificationCancellationsDb } from '@/notifications/push-notification-cancellations.db';
import {
  ACTIVITY_EVENTS_TABLE,
  DROP_BOOSTS_TABLE,
  DROP_MEDIA_TABLE,
  DROP_MENTIONED_WAVES_TABLE,
  DROP_METADATA_TABLE,
  DROP_REFERENCED_NFTS_TABLE,
  DROP_RELATIONS_TABLE,
  DROPS_MENTIONS_TABLE,
  DROPS_PARTS_TABLE,
  DROPS_TABLE,
  CONTENT_MODERATION_PROFILE_BLOCKS_TABLE,
  COMPETITIONS_TABLE,
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_PAUSES_TABLE,
  IDENTITY_MUTES_TABLE,
  IDENTITY_NOTIFICATIONS_TABLE,
  IDENTITY_SUBSCRIPTIONS_TABLE,
  NFTS_TABLE,
  OFFICIAL_WAVES_TABLE,
  PINNED_WAVES_TABLE,
  PROFILE_GROUPS_TABLE,
  PROFILES_TABLE,
  USER_GROUPS_TABLE,
  WAVE_DROPPER_METRICS_TABLE,
  WAVE_CHAT_DROP_COOLDOWNS_TABLE,
  WAVE_METRICS_TABLE,
  WAVE_OUTCOME_DISTRIBUTION_ITEMS_TABLE,
  WAVE_OUTCOMES_TABLE,
  WAVE_READER_METRICS_TABLE,
  WAVE_VOTING_CREDIT_NFTS_TABLE,
  WAVES_ARCHIVE_TABLE,
  WAVES_DECISION_PAUSES_TABLE,
  WAVES_DECISIONS_TABLE,
  WAVES_TABLE
} from '@/constants';
import { Logger } from '@/logging';
import { ForbiddenException } from '@/exceptions';
import {
  chunkSqlInListValues,
  querySqlInListChunks,
  SQL_IN_LIST_CHUNK_BYTES,
  sqlInListBytes
} from '@/db/sql-in-list-chunks';
import {
  groupWaveVotingCreditNftsByContract,
  waveVotingCreditNftKey,
  WaveVotingCreditNft
} from '@/waves/wave-voting-credit-nfts';
import {
  ActivityEventAction,
  ActivityEventTargetType
} from '../../../entities/IActivityEvent';
import { DropType } from '../../../entities/IDrop';
import {
  WaveDecisionPauseEntity,
  WaveEntity,
  WaveOutcomeDistributionItemEntity,
  WaveOutcomeEntity
} from '../../../entities/IWave';
import { WaveDropperMetricEntity } from '../../../entities/IWaveDropperMetric';
import { WaveChatDropCooldownEntity } from '@/entities/IWaveChatDropCooldown';
import { WaveMetricEntity } from '../../../entities/IWaveMetric';
import { WaveReaderMetricEntity } from '../../../entities/IWaveReaderMetric';
import { RequestContext } from '../../../request.context';
import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService
} from '../../../sql-executor';
import { Time, Timer } from '../../../time';
import {
  userGroupsService,
  UserGroupsService
} from '../community-members/user-groups.service';
import { ApiWavesPinFilter } from '../generated/models/ApiWavesPinFilter';
import { ApiDmUnreadConversationState } from '../generated/models/ApiDmUnreadConversationState';
import { ApiWaveScoreSort } from '../generated/models/ApiWaveScoreSort';
import { ApiWaveVisibilityTier } from '../generated/models/ApiWaveVisibilityTier';
import {
  invalidateWaveUnreadCacheForReaderWaveAfterCommit,
  invalidateWaveUnreadCacheForWaveAfterCommit,
  readWaveUnreadSummaryCache,
  WaveUnreadSummary,
  withInFlightWaveUnreadSummaryCacheMiss,
  writeWaveUnreadSummaryCache
} from './wave-unread-cache';
import {
  withFollowedSubwaveOverviewContextCache,
  withInFlightFollowedSubwaveUnreadRead
} from './wave-followed-subwave-overview-cache';
import {
  WaveOverviewCandidate,
  withWaveOverviewCandidateCache
} from './wave-overview-candidate-cache';
import { compareCacheStrings } from './wave-cache-key';
import { buildWaveNameSearchSql } from '@/api/waves/wave-name-search';
import { competitionRepository } from '@/competitions/competition.repository';
import { competitionCommandRepository } from '@/competitions/competition-command.repository';
import { DbPoolName } from '@/db-query.options';
import {
  anonymousCompetitionEntrySql,
  competitionAnonymityViewerId,
  publicCompetitionDropSql
} from '@/competitions/competition-anonymity';

import { serializeWaveHubConfiguration } from '@/waves/wave-hub-configuration';
import {
  withoutLegacyCompetitionGetFacade,
  legacyGetView,
  waveHubSelectColumns
} from '@/competitions/legacy-competition-get-facade';
import {
  legacyParticipatoryDropCountSql,
  legacyParticipatoryDropExistsSql
} from '@/competitions/legacy-typed-drops';
import {
  ViewerGroupsCte,
  viewerGroupsCteBytes,
  viewerGroupsCteSupported,
  viewerGroupsWorthSharing
} from '@/waves/viewer-groups-cte';
import { viewerGroupSets } from '@/waves/viewer-group-sets';
import { toChainIdsForOutput } from '@/chain-ids/chain-id-output';
import { chainIdOf } from '@/waves-chain-mirror/waves-chain-mirror.ids';

const logger = Logger.get('WAVES_API_DB');

/**
 * Smallest inlined candidate list per copy in a follow-candidate chunk, so a
 * request runs at most twice the groupless number of chunks.
 */
const FOLLOW_CANDIDATE_MIN_LIST_BYTES = SQL_IN_LIST_CHUNK_BYTES / 4;

type WaveHubConfiguration = Pick<
  WaveEntity,
  'hub_participation_config' | 'hub_voting_config'
>;

type RawWaveHubConfiguration = {
  [Field in keyof WaveHubConfiguration]: WaveHubConfiguration[Field] | string;
};

type RawWaveEntity = Omit<
  WaveEntity,
  | 'participation_required_media'
  | 'participation_required_metadata'
  | 'decisions_strategy'
> & {
  participation_required_media: string;
  participation_required_metadata: string;
  decisions_strategy: string;
};

type RawWaveEntityWithLastDropTime = RawWaveEntity & {
  last_drop_time: number;
};

type WaveEntityWithLastDropTime = WaveEntity & {
  last_drop_time: number;
};

type WaveVotingCreditNftRow = {
  wave_id: string;
  contract: string;
  token_id: number;
};

type WaveChatDropCooldownPolicyRow = {
  wave_id: string;
  chat_slow_mode_cooldown_ms: number | string | null;
  latest_drop_timestamp: number | string | null;
  stored_next_drop_timestamp: number | string | null;
  stored_created_at: number | string | null;
  stored_updated_at: number | string | null;
};

type FollowedSubwaveActivityRow = {
  parent_wave_id: string;
  followed_subwaves_count: number | string;
  latest_followed_subwave_activity_timestamp: number | string | null;
};

type FollowedSubwaveUnreadRow = {
  parent_wave_id: string;
  followed_subwave_unread_drops: number | string;
  first_followed_subwave_unread_drop_serial_no: number | string | null;
};

type WaveUnreadSummaryRow = {
  wave_id: string;
  unread_drops_count: number | string;
  first_unread_drop_serial_no: number | string | null;
};

type WaveReadPositionRow = {
  wave_id: string;
  latest_read_timestamp: number | string;
  chat_replies_collapsed: boolean | number | string;
};

interface WaveReadPosition {
  readonly waveId: string;
  readonly latestReadTimestamp: number;
  readonly chatRepliesCollapsed: boolean;
}

/**
 * Waves per unread-count statement. Each wave is one UNION ALL branch of at
 * most about 700 bytes once its UUIDs are inlined, so 20 keep a statement
 * below the RDS Proxy pinning size (PROXY_PIN_STATEMENT_BYTES): about 14 KB.
 */
export const UNREAD_COUNT_WAVES_PER_STATEMENT = 20;

/**
 * Waves per hot-wave count statement. Below MySQL's eq_range_index_dive_limit
 * (200), so the optimizer estimates each wave's range from the index itself
 * and reads only the drops since the cutoff.
 */
export const HOT_WAVE_COUNT_WAVES_PER_STATEMENT = 100;

/** A wave reaches the hot list with drops from at least this many authors. */
export const HOT_WAVE_MIN_AUTHORS = 3;

type HotWaveCountRow = {
  wave_id: string;
  drop_count: number | string;
  author_count: number | string;
};

/**
 * Wave ids in the order MySQL's utf8mb4_0900_ai_ci sorts them: wave ids are
 * UUIDs or 0x chain ids, whose characters sort the same in that collation as
 * their lower case does by code point.
 */
function compareWaveIds(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

type WaveOverviewCandidateRow = {
  wave_id: string;
  tier_rank: number | string;
  sort_val: number | string;
  latest_drop_timestamp: number | string;
};

type WaveIdRow = {
  wave_id: string;
};

type RawProfileWaveActivityRow = {
  wave_id: string;
  wave_name: string;
  wave_picture: string | null;
  is_private: number | string;
  total_drops_count: number | string;
  target_latest_post_timestamp: number | string | null;
};

type RawCreatedProfileWaveActivityRow = RawProfileWaveActivityRow & {
  has_qualifying_post: number | string;
  wave_serial_no: number | string;
};

export interface CreatedProfileWaveActivityCursor {
  readonly hasQualifyingPost: number;
  readonly latestPostTimestamp: number;
  readonly waveSerialNo: number;
  readonly waveId: string;
}

export interface RecentProfileWaveActivityCursor {
  readonly latestPostTimestamp: number;
  readonly waveId: string;
}

export interface ProfileWaveActivityDbItem {
  readonly waveId: string;
  readonly waveName: string;
  readonly wavePicture: string | null;
  readonly isPrivate: boolean;
  readonly totalDropsCount: number;
  readonly latestPostTimestamp: number | null;
}

export interface CreatedProfileWaveActivityDbItem extends ProfileWaveActivityDbItem {
  readonly hasQualifyingPost: boolean;
  readonly waveSerialNo: number;
}

export interface RecentProfileWaveActivityDbItem extends ProfileWaveActivityDbItem {
  readonly latestPostTimestamp: number;
}

type UnreadDmDropsCountRow = {
  count: number | string;
};

type DmUnreadConversationStateRow = {
  reader_id: string;
  wave_id: string;
  unread_count: number | string;
  first_unread_drop_serial_no: number | string | null;
  latest_drop_serial_no: number | string | null;
  latest_read_serial_no: number | string;
  unread_state_version: number | string;
};

export interface FollowedSubwaveOverviewContext {
  readonly followed_subwaves_count: number;
  readonly latest_followed_subwave_activity_timestamp: number | null;
  /**
   * Unread drops across visible subwaves the profile follows and has not
   * muted. Unfollowed or muted subwaves contribute nothing.
   */
  readonly subwave_unread_drops: number;
  /**
   * Followed subwaves are folded into (hidden behind) their parent container,
   * so this is the same followed-and-unmuted unread total as
   * `subwave_unread_drops`. Kept for API compatibility.
   */
  readonly hidden_followed_subwave_unread_drops: number;
  readonly first_hidden_followed_subwave_unread_drop_serial_no: number | null;
}

export enum WaveSubwavesSort {
  NAME = 'NAME',
  CREATED_AT = 'CREATED_AT'
}

export interface WaveMentionOverview {
  id: string;
  name: string;
  picture: string | null;
  visibility_group_id: string | null;
  participation_group_id: string | null;
  chat_group_id: string | null;
  admin_group_id: string | null;
  voting_group_id: string | null;
  is_direct_message: boolean | null;
}

function profileWaveActivityTimestampSql(): string {
  return `(case when exists (
    select 1 from ${COMPETITION_ENTRIES_TABLE} private_activity_entry
    join ${COMPETITIONS_TABLE} private_activity_competition
      on private_activity_competition.id = private_activity_entry.competition_id
    where private_activity_entry.wave_id = w.id
      and private_activity_entry.submitter_id = :profileId
      and private_activity_entry.submitter_id <> coalesce(:anonymityViewerId, '')
      and ${anonymousCompetitionEntrySql('private_activity_entry', 'private_activity_competition')}
  ) then coalesce((
    select max(public_activity_drop.created_at) from ${DROPS_TABLE} public_activity_drop
    where public_activity_drop.wave_id = w.id
      and public_activity_drop.author_id = :profileId
      and ${publicCompetitionDropSql('public_activity_drop', 'anonymityViewerId')}
  ), 0) else coalesce(wdm.latest_drop_timestamp, 0) end)`;
}

export interface StoredWaveReadWatermark {
  readonly latest_read_timestamp: number;
  readonly latest_read_serial_no: number | null;
  readonly version: number;
}

export interface WaveReadWatermark {
  readonly latest_read_serial_no: number;
  readonly latest_read_timestamp: number;
  readonly version: number;
}

export interface WaveReadWatermarkChange {
  /** True only when the stored watermark moved. */
  readonly changed: boolean;
  readonly watermark: WaveReadWatermark | null;
}

function isWatermarkAtOrPast(
  stored: StoredWaveReadWatermark | null,
  drop: { serial_no: number; created_at: number }
): boolean {
  return (
    stored !== null &&
    stored.latest_read_serial_no !== null &&
    stored.latest_read_serial_no >= drop.serial_no &&
    stored.latest_read_timestamp >= drop.created_at
  );
}

function toReadWatermark(
  stored: StoredWaveReadWatermark | null
): WaveReadWatermark | null {
  return stored
    ? {
        latest_read_serial_no: stored.latest_read_serial_no ?? 0,
        latest_read_timestamp: stored.latest_read_timestamp,
        version: stored.version
      }
    : null;
}

/**
 * A community_groups profile_group_id (utf8mb4) compared with a
 * profile_groups id (utf8mb3_bin until #2355). See
 * getBlockedOneToOneDirectMessageExpression.
 */
function profileGroupsIdComparand(utf8mb4Expression: string): string {
  return `convert(${utf8mb4Expression} using utf8mb3)`;
}

interface PinnedWavePosition {
  readonly wave_id: string;
  readonly position: number | null;
}

export class WavesApiDb extends LazyDbAccessCompatibleService {
  private getWaveScoreSortColumn(sort: ApiWaveScoreSort): string {
    switch (sort) {
      case ApiWaveScoreSort.Quality:
        return 'wm.wave_quality_score';
      case ApiWaveScoreSort.Hotness:
        return 'wm.wave_hotness_score';
      case ApiWaveScoreSort.Rep:
        return 'wm.wave_rep_sort_score';
      case ApiWaveScoreSort.Balanced:
        return 'wm.wave_visibility_score';
    }
  }

  private getOverviewCandidateLimit({
    offset,
    limit
  }: {
    offset: number;
    limit: number;
  }): number | null {
    const needed = offset + limit;
    if (needed > 500) {
      return null;
    }
    return Math.min(Math.max(needed * 5, 250), 1_000);
  }

  private parseWaveOverviewCandidates(
    rows: WaveOverviewCandidateRow[]
  ): WaveOverviewCandidate[] {
    return rows.map((row) => ({
      waveId: row.wave_id,
      tierRank: Number(row.tier_rank),
      sortVal: Number(row.sort_val),
      latestDropTimestamp: Number(row.latest_drop_timestamp)
    }));
  }

  private sortRecentlyDroppedCandidates(
    candidates: WaveOverviewCandidate[]
  ): WaveOverviewCandidate[] {
    return [...candidates].sort((left, right) => {
      const sortDiff = right.sortVal - left.sortVal;
      return sortDiff || this.compareWaveIdsDesc(left.waveId, right.waveId);
    });
  }

  private sortScoredCandidates(
    candidates: WaveOverviewCandidate[]
  ): WaveOverviewCandidate[] {
    return [...candidates].sort((left, right) => {
      const tierDiff = left.tierRank - right.tierRank;
      const scoreDiff = right.sortVal - left.sortVal;
      const activityDiff = right.latestDropTimestamp - left.latestDropTimestamp;
      return (
        tierDiff ||
        scoreDiff ||
        activityDiff ||
        this.compareWaveIdsDesc(left.waveId, right.waveId)
      );
    });
  }

  private compareWaveIdsDesc(left: string, right: string): number {
    if (left === right) {
      return 0;
    }
    return left > right ? -1 : 1;
  }

  private getWaveVisibilityFilter(
    alias: string,
    groupIds: readonly string[],
    groupIdsParamName: string,
    // A subquery over the same group ids, used instead of the inlined list.
    groupSetSql?: string
  ): string {
    return `(${alias}.visibility_group_id is null ${
      groupIds.length
        ? `or ${alias}.visibility_group_id in (${groupSetSql ?? `:${groupIdsParamName}`})`
        : ``
    })`;
  }

  /**
   * The viewer's groups as one shared table (see viewerGroupsCte), so a
   * statement inlines them once instead of once per visibility check.
   * Undefined to inline them: without groups, while the compared columns'
   * collation differs, or when `gate` says inlining `copies` lists (plus the
   * statement's other inlined lists) stays below the pinning size (see
   * viewerGroupsWorthSharing). Without `gate`, any groups are shared.
   */
  private async sharedViewerGroups(
    name: string,
    groupIds: readonly string[],
    gate?: { readonly copies: number; readonly otherInlinedBytes?: number }
  ): Promise<ViewerGroupsCte | undefined> {
    if (!groupIds.length) return undefined;
    if (
      gate &&
      !viewerGroupsWorthSharing(groupIds, gate.copies, gate.otherInlinedBytes)
    )
      return undefined;
    const supported = await viewerGroupsCteSupported(this.db, [
      WAVES_TABLE,
      legacyGetView(WAVES_TABLE)
    ]);
    return supported
      ? viewerGroupSets.source(this.db, name, groupIds)
      : undefined;
  }

  /**
   * The viewer's stored group set (viewerGroupSets.stored) for a statement
   * that inlines one copy of the groups. Undefined keeps the inlined list,
   * the better plan, unless that list (plus the statement's other inlined
   * lists) would pass the pinning size and the set is readable.
   */
  private async storedViewerGroups(
    name: string,
    groupIds: readonly string[],
    otherInlinedBytes: number
  ): Promise<ViewerGroupsCte | undefined> {
    if (!viewerGroupsWorthSharing(groupIds, 1, otherInlinedBytes))
      return undefined;
    const supported = await viewerGroupsCteSupported(this.db, [
      WAVES_TABLE,
      legacyGetView(WAVES_TABLE)
    ]);
    return supported
      ? viewerGroupSets.stored(this.db, name, groupIds)
      : undefined;
  }

  private getWaveAndParentVisibilityFilter(
    waveAlias: string,
    parentAlias: string,
    groupIds: readonly string[],
    groupIdsParamName: string,
    groupSetSql?: string
  ): string {
    return `${this.getWaveVisibilityFilter(
      waveAlias,
      groupIds,
      groupIdsParamName,
      groupSetSql
    )} and (${waveAlias}.parent_wave_id is null or (${parentAlias}.id is not null and ${parentAlias}.parent_wave_id is null and ${this.getWaveVisibilityFilter(
      parentAlias,
      groupIds,
      groupIdsParamName,
      groupSetSql
    )}))`;
  }

  /** `with <shared groups> ` for a statement, or nothing. */
  private withViewerGroups(groups: ViewerGroupsCte | undefined): string {
    return groups ? `with ${groups.cteSql} ` : '';
  }

  private getSortedEligibleGroups(eligibleGroups: readonly string[]): string[] {
    return [...eligibleGroups].sort(compareCacheStrings);
  }

  private hasScoredOverviewFilters(param: {
    min_visibility_score?: number;
    min_quality_score?: number;
    min_hotness_score?: number;
    min_rep_sort_score?: number;
    visibility_tier?: ApiWaveVisibilityTier;
  }): boolean {
    return (
      param.min_visibility_score !== undefined ||
      param.min_quality_score !== undefined ||
      param.min_hotness_score !== undefined ||
      param.min_rep_sort_score !== undefined ||
      param.visibility_tier !== undefined
    );
  }

  private async findVisibleWavesByOrderedCandidateIds({
    candidateIds,
    eligibleGroups
  }: {
    candidateIds: string[];
    eligibleGroups: string[];
  }): Promise<WaveEntity[]> {
    if (!candidateIds.length) {
      return [];
    }
    // Candidate caches are only a ranking hint; this final DB read applies
    // the current request's visibility groups before any wave is returned.
    const visibleWaves = await this.findWavesByIdsEligibleForRead(
      candidateIds,
      eligibleGroups
    );
    const wavesById = new Map(visibleWaves.map((wave) => [wave.id, wave]));
    const orderedWaves: WaveEntity[] = [];
    candidateIds.forEach((id) => {
      const wave = wavesById.get(id);
      if (wave) {
        orderedWaves.push(wave);
      }
    });
    return orderedWaves;
  }

  private async findPinnedCandidateWaveIds({
    authenticated_user_id,
    waveIds
  }: {
    authenticated_user_id: string | null;
    waveIds: string[];
  }): Promise<Set<string>> {
    if (!authenticated_user_id || !waveIds.length) {
      return new Set();
    }
    // Candidate windows hold up to 1,000 wave ids; keep each statement small.
    const rows = await querySqlInListChunks(waveIds, (chunk) =>
      this.db.execute<WaveIdRow>(
        `
          select wave_id
          from ${PINNED_WAVES_TABLE}
          where profile_id = :authenticated_user_id
            and wave_id in (:waveIds)
        `,
        { authenticated_user_id, waveIds: chunk }
      )
    );
    return new Set(rows.map((row) => row.wave_id));
  }

  private async findMutedCandidateWaveIds({
    authenticated_user_id,
    waveIds,
    connection
  }: {
    authenticated_user_id: string | null;
    waveIds: string[];
    connection?: ConnectionWrapper<any>;
  }): Promise<Set<string>> {
    if (!authenticated_user_id || !waveIds.length) {
      return new Set();
    }
    const sql = `
        select w.id as wave_id
        from ${legacyGetView(WAVES_TABLE)} w
        left join ${WAVE_READER_METRICS_TABLE} wrm
          on wrm.wave_id = w.id
         and wrm.reader_id = :authenticated_user_id
        where w.id in (:waveIds)
          and (
            coalesce(wrm.muted, false) = true
            or ${this.getBlockedOneToOneDirectMessageExpression(
              'w',
              'authenticated_user_id'
            )}
          )
      `;
    const options = connection ? { wrappedConnection: connection } : undefined;
    const rows = await querySqlInListChunks(
      waveIds,
      (chunk) =>
        this.db.execute<WaveIdRow>(
          sql,
          { authenticated_user_id, waveIds: chunk },
          options
        ),
      { sequential: !!connection }
    );
    return new Set(rows.map((row) => row.wave_id));
  }

  private getBlockedOneToOneDirectMessageExpression(
    waveAlias: string,
    readerIdParam: string
  ): string {
    // STOPGAP until profile_groups moves to the schema collation (#2355):
    // its ids are utf8mb3_bin and community_groups' are utf8mb4, so a plain
    // column comparison converts the profile_groups side and scans the whole
    // table per DM wave (5 s for a reader with blocks and 50 DMs). Converting
    // the community_groups side keeps the profile_groups index lookup. The ids
    // are ASCII, so the conversion is lossless. No explicit COLLATE: this form
    // also uses the index after the migration (utf8mb3 is then converted up),
    // so it is correct and fast in both states; remove it after #2355 runs.
    const dmProfileGroupId = profileGroupsIdComparand(
      'dm_group.profile_group_id'
    );
    return `(
      ${waveAlias}.is_direct_message = true
      and ${waveAlias}.chat_group_id is not null
      and exists (
        select 1
        from ${USER_GROUPS_TABLE} dm_group
        join ${PROFILE_GROUPS_TABLE} blocked_member
          on blocked_member.profile_group_id = ${dmProfileGroupId}
        join ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE} profile_block
          on profile_block.blocker_profile_id = :${readerIdParam}
         and profile_block.blocked_profile_id = blocked_member.profile_id
        where dm_group.id = ${waveAlias}.chat_group_id
          and exists (
            select 1
            from ${PROFILE_GROUPS_TABLE} reader_member
            where reader_member.profile_group_id = ${dmProfileGroupId}
              and reader_member.profile_id = :${readerIdParam}
          )
          and 2 = (
            select count(distinct dm_member.profile_id)
            from ${PROFILE_GROUPS_TABLE} dm_member
            where dm_member.profile_group_id = ${dmProfileGroupId}
          )
      )
    )`;
  }

  private async findFollowedCandidateWaveIds({
    authenticated_user_id,
    waveIds,
    eligibleGroups
  }: {
    authenticated_user_id: string | null;
    waveIds: string[];
    eligibleGroups: string[];
  }): Promise<Set<string>> {
    if (!authenticated_user_id || !waveIds.length) {
      return new Set();
    }
    // Each chunk also inlines the candidate list twice, at least
    // FOLLOW_CANDIDATE_MIN_LIST_BYTES per copy.
    const groups = await this.sharedViewerGroups(
      'fc_viewer_groups',
      eligibleGroups,
      { copies: 2, otherInlinedBytes: 2 * FOLLOW_CANDIDATE_MIN_LIST_BYTES }
    );
    const sql = `
        ${this.withViewerGroups(groups)}
        select target_id as wave_id
        from ${IDENTITY_SUBSCRIPTIONS_TABLE}
        where subscriber_id = :authenticated_user_id
          and target_id in (:waveIds)
          and target_type = :wave_target_type
          and target_action = :drop_created_action
        union
        select distinct child.parent_wave_id as wave_id
        from ${legacyGetView(WAVES_TABLE)} child
          join ${legacyGetView(WAVES_TABLE)} parent
            on parent.id = child.parent_wave_id
           and parent.parent_wave_id is null
          join ${IDENTITY_SUBSCRIPTIONS_TABLE} child_follow
            on child_follow.subscriber_id = :authenticated_user_id
           and child_follow.target_id = child.id
           and child_follow.target_type = :wave_target_type
           and child_follow.target_action = :drop_created_action
        where child.parent_wave_id in (:waveIds)
          and ${this.getWaveVisibilityFilter(
            'child',
            eligibleGroups,
            'eligibleGroups',
            groups?.setSql
          )}
          and ${this.getWaveVisibilityFilter(
            'parent',
            eligibleGroups,
            'eligibleGroups',
            groups?.setSql
          )}
      `;
    // Each row depends on one candidate id, so per-chunk results union
    // exactly. Every chunk inlines the candidate list twice and also carries
    // the groups (two checks), so the groups take their bytes out of the
    // list budget first. The floor caps the chunk count at twice the
    // groupless one; above it, very large group sets still pin.
    const groupBytes = groups
      ? viewerGroupsCteBytes(groups, 2)
      : 2 * sqlInListBytes(eligibleGroups);
    const maxBytes = Math.max(
      FOLLOW_CANDIDATE_MIN_LIST_BYTES,
      (SQL_IN_LIST_CHUNK_BYTES - groupBytes) / 2
    );
    const rows = await querySqlInListChunks(
      waveIds,
      (chunk) =>
        this.db.execute<WaveIdRow>(sql, {
          authenticated_user_id,
          waveIds: chunk,
          eligibleGroups,
          wave_target_type: ActivityEventTargetType.WAVE,
          drop_created_action: ActivityEventAction.DROP_CREATED,
          ...groups?.params
        }),
      { maxBytes }
    );
    return new Set(rows.map((row) => row.wave_id));
  }

  private applyPinnedCandidateFilter({
    candidates,
    pinned,
    pinnedWaveIds,
    authenticated_user_id
  }: {
    candidates: WaveOverviewCandidate[];
    pinned: ApiWavesPinFilter | null;
    pinnedWaveIds: Set<string>;
    authenticated_user_id: string | null;
  }): WaveOverviewCandidate[] {
    if (!authenticated_user_id) {
      return candidates;
    }
    if (pinned === ApiWavesPinFilter.Pinned) {
      return candidates.filter((candidate) =>
        pinnedWaveIds.has(candidate.waveId)
      );
    }
    if (pinned === ApiWavesPinFilter.NotPinned) {
      return candidates.filter(
        (candidate) => !pinnedWaveIds.has(candidate.waveId)
      );
    }
    return candidates;
  }

  private async findRecentlyDroppedToWaveCandidates(
    param: {
      eligibleGroups: string[];
      direct_message?: boolean;
    },
    candidateLimit: number
  ): Promise<WaveOverviewCandidate[]> {
    return await withWaveOverviewCandidateCache({
      keyParts: {
        kind: 'recently-dropped-to-waves',
        candidateLimit,
        direct_message: param.direct_message,
        eligibleGroups: this.getSortedEligibleGroups(param.eligibleGroups)
      },
      getValue: async () => {
        const rows = await this.db.execute<WaveOverviewCandidateRow>(
          `
            select
              w.id as wave_id,
              0 as tier_rank,
              coalesce(wm.latest_drop_timestamp, 0) as sort_val,
              coalesce(wm.latest_drop_timestamp, 0) as latest_drop_timestamp
            from ${legacyGetView(WAVES_TABLE)} w
              join ${WAVE_METRICS_TABLE} wm on wm.wave_id = w.id
            where w.parent_wave_id is null
              ${
                param.direct_message !== undefined
                  ? `and w.is_direct_message = :direct_message`
                  : ``
              }
              and ${this.getWaveVisibilityFilter(
                'w',
                param.eligibleGroups,
                'eligibleGroups'
              )}
            order by sort_val desc, w.id desc
            limit :candidateLimit
          `,
          { ...param, candidateLimit }
        );
        return this.parseWaveOverviewCandidates(rows);
      }
    });
  }

  private async findScoredRecentlyDroppedToWaveCandidates(
    param: {
      eligibleGroups: string[];
      direct_message?: boolean;
      score_sort: ApiWaveScoreSort;
      min_visibility_score?: number;
      min_quality_score?: number;
      min_hotness_score?: number;
      min_rep_sort_score?: number;
      visibility_tier?: ApiWaveVisibilityTier;
    },
    candidateLimit: number
  ): Promise<WaveOverviewCandidate[]> {
    const scoreColumn = this.getWaveScoreSortColumn(param.score_sort);
    const filters = [
      param.min_visibility_score !== undefined
        ? `wm.wave_visibility_score >= :min_visibility_score`
        : null,
      param.min_quality_score !== undefined
        ? `wm.wave_quality_score >= :min_quality_score`
        : null,
      param.min_hotness_score !== undefined
        ? `wm.wave_hotness_score >= :min_hotness_score`
        : null,
      param.min_rep_sort_score !== undefined
        ? `wm.wave_rep_sort_score >= :min_rep_sort_score`
        : null,
      param.visibility_tier !== undefined
        ? `wm.wave_visibility_tier = :visibility_tier`
        : null
    ]
      .filter((filter): filter is string => !!filter)
      .join(' and ');
    const scoreFilters = filters ? `and ${filters}` : ``;
    return await withWaveOverviewCandidateCache({
      keyParts: {
        kind: 'scored-recently-dropped-to-waves',
        candidateLimit,
        direct_message: param.direct_message,
        eligibleGroups: this.getSortedEligibleGroups(param.eligibleGroups),
        score_sort: param.score_sort,
        min_visibility_score: param.min_visibility_score,
        min_quality_score: param.min_quality_score,
        min_hotness_score: param.min_hotness_score,
        min_rep_sort_score: param.min_rep_sort_score,
        visibility_tier: param.visibility_tier
      },
      getValue: async () => {
        const rows = await this.db.execute<WaveOverviewCandidateRow>(
          `
            select
              w.id as wave_id,
              wm.wave_visibility_rank as tier_rank,
              ${scoreColumn} as sort_val,
              coalesce(wm.latest_drop_timestamp, 0) as latest_drop_timestamp
            from ${legacyGetView(WAVES_TABLE)} w
              join ${WAVE_METRICS_TABLE} wm on wm.wave_id = w.id
            where w.parent_wave_id is null
              ${
                param.direct_message !== undefined
                  ? `and w.is_direct_message = :direct_message`
                  : ``
              }
              and ${this.getWaveVisibilityFilter(
                'w',
                param.eligibleGroups,
                'eligibleGroups'
              )}
              ${scoreFilters}
            order by
              tier_rank asc,
              sort_val desc,
              latest_drop_timestamp desc,
              w.id desc
            limit :candidateLimit
          `,
          { ...param, candidateLimit }
        );
        return this.parseWaveOverviewCandidates(rows);
      }
    });
  }

  private async findVisibleCandidatePageOrFallback({
    pageCandidates,
    eligibleGroups
  }: {
    pageCandidates: WaveOverviewCandidate[];
    eligibleGroups: string[];
  }): Promise<WaveEntity[] | null> {
    const candidateIds = pageCandidates.map((candidate) => candidate.waveId);
    const waves = await this.findVisibleWavesByOrderedCandidateIds({
      candidateIds,
      eligibleGroups
    });
    if (waves.length === candidateIds.length) {
      return waves;
    }
    // Eligible groups are part of the candidate cache key. A mismatch here
    // means stale or visibility-changed rows, so fall back to legacy SQL.
    logger.info('[WAVE_OVERVIEW_CANDIDATE_FALLBACK]', {
      event: 'wave_overview_candidate_fallback',
      reason: 'visibility_mismatch',
      candidate_count: candidateIds.length,
      visible_count: waves.length,
      eligible_group_count: eligibleGroups.length
    });
    return null;
  }

  private async findRecentlyDroppedToWavesFromCandidates(param: {
    authenticated_user_id: string | null;
    only_waves_followed_by_authenticated_user: boolean;
    offset: number;
    limit: number;
    eligibleGroups: string[];
    direct_message?: boolean;
    pinned: ApiWavesPinFilter | null;
  }): Promise<WaveEntity[] | null> {
    if (param.only_waves_followed_by_authenticated_user) {
      return null;
    }
    const candidateLimit = this.getOverviewCandidateLimit(param);
    if (candidateLimit === null) {
      return null;
    }
    const candidates = await this.findRecentlyDroppedToWaveCandidates(
      param,
      candidateLimit
    );
    if (!candidates.length) {
      return [];
    }
    const candidateIds = candidates.map((candidate) => candidate.waveId);
    const [pinnedWaveIds, mutedWaveIds] = await Promise.all([
      this.findPinnedCandidateWaveIds({
        authenticated_user_id: param.authenticated_user_id,
        waveIds: candidateIds
      }),
      this.findMutedCandidateWaveIds({
        authenticated_user_id: param.authenticated_user_id,
        waveIds: candidateIds
      })
    ]);
    if (mutedWaveIds.size > 0 && candidates.length >= candidateLimit) {
      return null;
    }
    const filteredCandidates = this.applyPinnedCandidateFilter({
      candidates,
      pinned: param.pinned,
      pinnedWaveIds,
      authenticated_user_id: param.authenticated_user_id
    });
    const orderedCandidates = this.sortRecentlyDroppedCandidates(
      filteredCandidates.map((candidate) =>
        mutedWaveIds.has(candidate.waveId)
          ? { ...candidate, sortVal: 0 }
          : candidate
      )
    );
    const pageCandidates = orderedCandidates.slice(
      param.offset,
      param.offset + param.limit
    );
    const needsCompleteCandidateWindow = pageCandidates.length < param.limit;
    if (needsCompleteCandidateWindow && candidates.length >= candidateLimit) {
      return null;
    }
    return await this.findVisibleCandidatePageOrFallback({
      pageCandidates,
      eligibleGroups: param.eligibleGroups
    });
  }

  private async findScoredRecentlyDroppedToWavesFromCandidates(param: {
    authenticated_user_id: string | null;
    only_waves_followed_by_authenticated_user: boolean;
    offset: number;
    limit: number;
    eligibleGroups: string[];
    direct_message?: boolean;
    pinned: ApiWavesPinFilter | null;
    score_sort: ApiWaveScoreSort;
    exclude_followed: boolean;
    min_visibility_score?: number;
    min_quality_score?: number;
    min_hotness_score?: number;
    min_rep_sort_score?: number;
    visibility_tier?: ApiWaveVisibilityTier;
  }): Promise<WaveEntity[] | null> {
    if (param.only_waves_followed_by_authenticated_user) {
      return null;
    }
    if (param.authenticated_user_id && this.hasScoredOverviewFilters(param)) {
      return null;
    }
    const candidateLimit = this.getOverviewCandidateLimit(param);
    if (candidateLimit === null) {
      return null;
    }
    const candidates = await this.findScoredRecentlyDroppedToWaveCandidates(
      param,
      candidateLimit
    );
    if (!candidates.length) {
      return [];
    }
    const candidateIds = candidates.map((candidate) => candidate.waveId);
    const [pinnedWaveIds, mutedWaveIds, followedWaveIds] = await Promise.all([
      this.findPinnedCandidateWaveIds({
        authenticated_user_id: param.authenticated_user_id,
        waveIds: candidateIds
      }),
      this.findMutedCandidateWaveIds({
        authenticated_user_id: param.authenticated_user_id,
        waveIds: candidateIds
      }),
      param.exclude_followed
        ? this.findFollowedCandidateWaveIds({
            authenticated_user_id: param.authenticated_user_id,
            waveIds: candidateIds,
            eligibleGroups: param.eligibleGroups
          })
        : Promise.resolve(new Set<string>())
    ]);
    if (mutedWaveIds.size > 0 && candidates.length >= candidateLimit) {
      return null;
    }
    const filteredCandidates = this.applyPinnedCandidateFilter({
      candidates,
      pinned: param.pinned,
      pinnedWaveIds,
      authenticated_user_id: param.authenticated_user_id
    }).filter(
      (candidate) =>
        !param.exclude_followed || !followedWaveIds.has(candidate.waveId)
    );
    const orderedCandidates = this.sortScoredCandidates(
      filteredCandidates.map((candidate) =>
        mutedWaveIds.has(candidate.waveId)
          ? { ...candidate, tierRank: 999, sortVal: 0 }
          : candidate
      )
    );
    const pageCandidates = orderedCandidates.slice(
      param.offset,
      param.offset + param.limit
    );
    const needsCompleteCandidateWindow = pageCandidates.length < param.limit;
    if (needsCompleteCandidateWindow && candidates.length >= candidateLimit) {
      return null;
    }
    return await this.findVisibleCandidatePageOrFallback({
      pageCandidates,
      eligibleGroups: param.eligibleGroups
    });
  }

  private toNullableNumber(
    value: number | string | null | undefined
  ): number | null {
    return value === null || value === undefined ? null : Number(value);
  }

  private toActivityTimestamp(
    value: number | string | null | undefined
  ): number | null {
    const numericValue = this.toNullableNumber(value);
    return numericValue !== null && numericValue > 0 ? numericValue : null;
  }

  private getFollowedSubwaveActivitySelect({
    groupIds,
    identityParamName,
    eligibleGroupsParamName,
    parentWaveIdsParamName,
    groupSetSql
  }: {
    groupIds: readonly string[];
    identityParamName: string;
    eligibleGroupsParamName: string;
    parentWaveIdsParamName?: string;
    groupSetSql?: string;
  }): string {
    return `
      select
        child.parent_wave_id,
        count(distinct child.id) as followed_subwaves_count,
        max(
          case
            when coalesce(parent_wrm.muted, false) = true then 0
            when coalesce(child_wrm.muted, false) = true then 0
            else coalesce(child_wm.latest_drop_timestamp, 0)
          end
        ) as latest_followed_subwave_activity_timestamp
      from ${legacyGetView(WAVES_TABLE)} child
      join ${legacyGetView(WAVES_TABLE)} parent
        on parent.id = child.parent_wave_id
       and parent.parent_wave_id is null
      join ${IDENTITY_SUBSCRIPTIONS_TABLE} child_follow
        on child_follow.subscriber_id = :${identityParamName}
       and child_follow.target_id = child.id
       and child_follow.target_type = :wave_target_type
       and child_follow.target_action = :drop_created_action
      left join ${WAVE_METRICS_TABLE} child_wm
        on child_wm.wave_id = child.id
      left join ${WAVE_READER_METRICS_TABLE} parent_wrm
        on parent_wrm.wave_id = parent.id
       and parent_wrm.reader_id = :${identityParamName}
      left join ${WAVE_READER_METRICS_TABLE} child_wrm
        on child_wrm.wave_id = child.id
       and child_wrm.reader_id = :${identityParamName}
      where ${this.getWaveVisibilityFilter(
        'child',
        groupIds,
        eligibleGroupsParamName,
        groupSetSql
      )}
        and ${this.getWaveVisibilityFilter(
          'parent',
          groupIds,
          eligibleGroupsParamName,
          groupSetSql
        )}
        ${
          parentWaveIdsParamName
            ? `and child.parent_wave_id in (:${parentWaveIdsParamName})`
            : ``
        }
      group by child.parent_wave_id
    `;
  }

  private getFollowedSubwaveActivityCte({
    groupIds,
    identityParamName,
    eligibleGroupsParamName,
    groupSetSql
  }: {
    groupIds: readonly string[];
    identityParamName: string;
    eligibleGroupsParamName: string;
    groupSetSql?: string;
  }): string {
    return `
      followed_subwave_activity as (
        ${this.getFollowedSubwaveActivitySelect({
          groupIds,
          identityParamName,
          eligibleGroupsParamName,
          groupSetSql
        })}
      )
    `;
  }

  private resolveWaveChatDropCooldownPolicy(
    row: Pick<
      WaveChatDropCooldownPolicyRow,
      'chat_slow_mode_cooldown_ms' | 'latest_drop_timestamp'
    >
  ): {
    cooldownMs: number | null;
    latestDropTimestamp: number | null;
    nextDropTimestamp: number;
  } {
    const cooldownMs = this.toNullableNumber(row.chat_slow_mode_cooldown_ms);
    const latestDropTimestamp = this.toNullableNumber(
      row.latest_drop_timestamp
    );
    const nextDropTimestamp =
      latestDropTimestamp !== null && cooldownMs !== null && cooldownMs > 0
        ? latestDropTimestamp + cooldownMs
        : 0;
    return { cooldownMs, latestDropTimestamp, nextDropTimestamp };
  }

  private parseWaveEntity(entity: RawWaveEntity): WaveEntity {
    return {
      ...entity,
      participation_signature_required: Boolean(
        entity.participation_signature_required
      ),
      voting_signature_required: Boolean(entity.voting_signature_required),
      forbid_negative_votes: Boolean(entity.forbid_negative_votes),
      participation_required_media: JSON.parse(
        entity.participation_required_media
      ),
      participation_required_metadata: JSON.parse(
        entity.participation_required_metadata
      ),
      decisions_strategy: entity.decisions_strategy
        ? JSON.parse(entity.decisions_strategy)
        : null
    };
  }

  private parseProfileWaveActivityRow(
    row: RawProfileWaveActivityRow
  ): ProfileWaveActivityDbItem {
    const parsedTimestamp = Number(row.target_latest_post_timestamp ?? 0);
    return {
      waveId: row.wave_id,
      waveName: row.wave_name,
      wavePicture: row.wave_picture,
      isPrivate: Number(row.is_private) === 1,
      totalDropsCount: Number(row.total_drops_count),
      latestPostTimestamp: parsedTimestamp > 0 ? parsedTimestamp : null
    };
  }

  private parseWaveEntityWithLastDropTime(
    entity: RawWaveEntityWithLastDropTime
  ): WaveEntityWithLastDropTime {
    return {
      ...this.parseWaveEntity(entity),
      last_drop_time: entity.last_drop_time
    };
  }

  /**
   * A wave's hub row. `withoutMetrics` reads waves alone (last_drop_time
   * 0), for a reader that must not depend on wave_metrics.
   */
  public async findWaveHubById(
    id: string,
    forUpdate: boolean,
    ctx: RequestContext,
    options: { readonly withoutMetrics?: boolean } = {}
  ): Promise<WaveEntityWithLastDropTime | null> {
    const timerName = `${this.constructor.name}->findWaveHubById`;
    ctx.timer?.start(timerName);
    try {
      if (forUpdate && !ctx.connection) {
        throw new Error('Locking a wave requires a transaction');
      }
      const row = await withoutLegacyCompetitionGetFacade(() =>
        this.db.oneOrNull<RawWaveEntityWithLastDropTime>(
          options.withoutMetrics
            ? `select ${waveHubSelectColumns()}, 0 as last_drop_time
         from ${WAVES_TABLE} w
         where w.id=:id ${forUpdate ? 'for update' : ''}`
            : `select ${waveHubSelectColumns()}, coalesce(wm.latest_drop_timestamp,0) as last_drop_time
         from ${WAVES_TABLE} w
         left join ${WAVE_METRICS_TABLE} wm on wm.wave_id=w.id
         where w.id=:id ${forUpdate ? 'for update' : ''}`,
          { id },
          ctx.connection ? { wrappedConnection: ctx.connection } : undefined
        )
      );
      return row ? this.parseWaveEntityWithLastDropTime(row) : null;
    } finally {
      ctx.timer?.stop(timerName);
    }
  }

  public async findWaveById(
    id: string,
    connection?: ConnectionWrapper<any>
  ): Promise<WaveEntityWithLastDropTime | null> {
    return this.db
      .oneOrNull<RawWaveEntityWithLastDropTime>(
        `SELECT w.*, COALESCE(wm.latest_drop_timestamp, 0) as last_drop_time
         FROM ${legacyGetView(WAVES_TABLE)} w
         LEFT JOIN ${WAVE_METRICS_TABLE} wm ON wm.wave_id = w.id
         WHERE w.id = :id`,
        { id },
        connection ? { wrappedConnection: connection } : undefined
      )
      .then((it) => (it ? this.parseWaveEntityWithLastDropTime(it) : null));
  }

  public async findWaveByIdForUpdate(
    id: string,
    ctx: RequestContext
  ): Promise<WaveEntity | null> {
    const connection = ctx.connection;
    if (!connection) {
      throw new Error('findWaveByIdForUpdate requires a connection');
    }
    const timerKey = `${this.constructor.name}->findWaveByIdForUpdate`;
    ctx.timer?.start(timerKey);
    try {
      return await this.db
        .oneOrNull<RawWaveEntity>(
          `SELECT w.*
           FROM ${legacyGetView(WAVES_TABLE)} w
           WHERE w.id = :id
           FOR UPDATE`,
          { id },
          { wrappedConnection: connection }
        )
        .then((it) => (it ? this.parseWaveEntity(it) : null));
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async findWavesByIds(
    ids: string[],
    groupIdsUserIsEligibleFor: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<WaveEntity[]> {
    if (!ids.length) {
      return [];
    }
    const groups = await this.sharedViewerGroups(
      'wi_viewer_groups',
      groupIdsUserIsEligibleFor,
      { copies: 2, otherInlinedBytes: sqlInListBytes(ids) }
    );
    const visibilityFilter = this.getWaveAndParentVisibilityFilter(
      'w',
      'pw',
      groupIdsUserIsEligibleFor,
      'groupIdsUserIsEligibleFor',
      groups?.setSql
    );
    return this.db
      .execute<RawWaveEntity>(
        `${this.withViewerGroups(groups)}SELECT w.*
         FROM ${legacyGetView(WAVES_TABLE)} w
         LEFT JOIN ${legacyGetView(WAVES_TABLE)} pw ON pw.id = w.parent_wave_id
         WHERE w.id in (:ids)
           and ${visibilityFilter}`,
        { ids, groupIdsUserIsEligibleFor, ...groups?.params },
        connection ? { wrappedConnection: connection } : undefined
      )
      .then((res) => res.map((it) => this.parseWaveEntity(it)));
  }

  public async findWavesByIdsEligibleForRead(
    ids: string[],
    groupIdsUserIsEligibleFor: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<WaveEntityWithLastDropTime[]> {
    if (!ids.length) {
      return [];
    }
    const groups = await this.sharedViewerGroups(
      'wr_viewer_groups',
      groupIdsUserIsEligibleFor,
      { copies: 2, otherInlinedBytes: sqlInListBytes(ids) }
    );
    const visibilityFilter = this.getWaveAndParentVisibilityFilter(
      'w',
      'pw',
      groupIdsUserIsEligibleFor,
      'groupIdsUserIsEligibleFor',
      groups?.setSql
    );
    return this.db
      .execute<RawWaveEntityWithLastDropTime>(
        `${this.withViewerGroups(groups)}SELECT w.*, COALESCE(wm.latest_drop_timestamp, 0) as last_drop_time
         FROM ${legacyGetView(WAVES_TABLE)} w
         LEFT JOIN ${legacyGetView(WAVES_TABLE)} pw ON pw.id = w.parent_wave_id
         LEFT JOIN ${WAVE_METRICS_TABLE} wm ON wm.wave_id = w.id
         WHERE w.id in (:ids)
           and ${visibilityFilter}`,
        { ids, groupIdsUserIsEligibleFor, ...groups?.params },
        connection ? { wrappedConnection: connection } : undefined
      )
      .then((res) => res.map((it) => this.parseWaveEntityWithLastDropTime(it)));
  }

  public async findWaveMentionOverviewsByIds(
    ids: string[],
    groupIdsUserIsEligibleFor: string[],
    ctx: RequestContext
  ): Promise<Record<string, WaveMentionOverview>> {
    if (!ids.length) {
      return {};
    }
    ctx.timer?.start(`${this.constructor.name}->findWaveMentionOverviewsByIds`);
    try {
      const rows = await this.db.execute<WaveMentionOverview>(
        `
        select
          w.id,
          w.name,
          w.picture,
          w.visibility_group_id,
          w.participation_group_id,
          w.chat_group_id,
          w.admin_group_id,
          w.voting_group_id,
          w.is_direct_message
        from ${legacyGetView(WAVES_TABLE)} w
        left join ${legacyGetView(WAVES_TABLE)} pw on pw.id = w.parent_wave_id
        where w.id in (:ids)
          and ${this.getWaveAndParentVisibilityFilter(
            'w',
            'pw',
            groupIdsUserIsEligibleFor,
            'groupIdsUserIsEligibleFor'
          )}
      `,
        { ids, groupIdsUserIsEligibleFor },
        { wrappedConnection: ctx.connection }
      );
      return rows.reduce(
        (acc, row) => {
          acc[row.id] = row;
          return acc;
        },
        {} as Record<string, WaveMentionOverview>
      );
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->findWaveMentionOverviewsByIds`
      );
    }
  }

  public async findOfficialWaves(
    eligibleGroups: string[],
    ctx: RequestContext
  ): Promise<WaveEntity[]> {
    const timerKey = `${this.constructor.name}->findOfficialWaves`;
    ctx.timer?.start(timerKey);
    try {
      const rows = await this.db.execute<RawWaveEntity>(
        `
          select w.*
          from ${OFFICIAL_WAVES_TABLE} ow
            join ${legacyGetView(WAVES_TABLE)} w on w.id = ow.wave_id
            left join ${legacyGetView(WAVES_TABLE)} parent on parent.id = w.parent_wave_id
          where ${this.getWaveAndParentVisibilityFilter(
            'w',
            'parent',
            eligibleGroups,
            'eligibleGroups'
          )}
          order by w.serial_no desc, w.id asc
        `,
        { eligibleGroups },
        ctx.connection ? { wrappedConnection: ctx.connection } : undefined
      );
      return rows.map((row) => this.parseWaveEntity(row));
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async findWaveHubConfigurationForUpdate(
    waveId: string,
    ctx: RequestContext
  ): Promise<WaveHubConfiguration> {
    if (!ctx.connection)
      throw new Error(
        'findWaveHubConfigurationForUpdate requires a connection'
      );
    const timerKey = `${this.constructor.name}->findWaveHubConfigurationForUpdate`;
    ctx.timer?.start(timerKey);
    try {
      const configuration = await withoutLegacyCompetitionGetFacade(() =>
        this.db.oneOrNull<RawWaveHubConfiguration>(
          `select hub_participation_config,hub_voting_config from ${WAVES_TABLE} where id=:waveId for update`,
          { waveId },
          { wrappedConnection: ctx.connection }
        )
      );
      if (!configuration) throw new Error(`Wave ${waveId} no longer exists`);
      return {
        hub_participation_config:
          typeof configuration.hub_participation_config === 'string'
            ? JSON.parse(configuration.hub_participation_config)
            : configuration.hub_participation_config,
        hub_voting_config:
          typeof configuration.hub_voting_config === 'string'
            ? JSON.parse(configuration.hub_voting_config)
            : configuration.hub_voting_config
      };
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async insertWave(
    wave: InsertWaveEntity,
    ctx: RequestContext,
    options?: { preserveHubConfigurationFrom: WaveHubConfiguration }
  ) {
    const connection = ctx.connection;
    if (!connection) {
      throw new Error('insertWave requires a connection');
    }
    ctx.timer?.start('waveApiDb->insertWave');
    const columns = [
      'id',
      'name',
      'parent_wave_id',
      'picture',
      'description_drop_id',
      'created_at',
      'updated_at',
      'created_by',
      'admin_group_id',
      'visibility_group_id',
      'chat_group_id',
      'chat_enabled',
      'chat_slow_mode_cooldown_ms',
      'chat_links_disabled',
      'chat_replies_open',
      'chat_replies_collapsed',
      'admin_drop_deletion_enabled',
      'is_direct_message',
      'hub_participation_config',
      'hub_voting_config'
    ];
    const preserved = options?.preserveHubConfigurationFrom;
    const parameters = {
      ...wave,
      ...(preserved
        ? {
            hub_participation_config:
              preserved.hub_participation_config == null
                ? null
                : JSON.stringify(preserved.hub_participation_config),
            hub_voting_config:
              preserved.hub_voting_config == null
                ? null
                : JSON.stringify(preserved.hub_voting_config)
          }
        : serializeWaveHubConfiguration(wave))
    };
    if (wave.serial_no !== null) columns.push('serial_no');
    await this.db.execute(
      `insert into ${WAVES_TABLE} (${columns.join(',')}) values (${columns.map((column) => `:${column}`).join(',')})`,
      parameters,
      { wrappedConnection: connection }
    );
    const serial = wave.serial_no ?? (await this.getLastInsertId(connection));
    const archiveColumns = [
      'archival_entry_created_at',
      ...columns.filter((column) => column !== 'serial_no'),
      'serial_no'
    ];
    await this.db.execute(
      `insert into ${WAVES_ARCHIVE_TABLE} (${archiveColumns.join(',')}) values (${archiveColumns.map((column) => `:${column}`).join(',')})`,
      {
        ...parameters,
        serial_no: serial,
        archival_entry_created_at: Time.currentMillis()
      },
      { wrappedConnection: connection }
    );
    // Edits replace the row: chat_replies_collapsed feeds unread summaries.
    await this.invalidateUnreadForWaveAfterCommit(wave.id, ctx);
    ctx.timer?.stop('waveApiDb->insertWave');
  }

  public async findWaveVotingCreditNftsByWaveIds(
    waveIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<Record<string, WaveVotingCreditNft[]>> {
    if (!waveIds.length) {
      return {};
    }
    return this.db
      .execute<WaveVotingCreditNftRow>(
        `
          SELECT wave_id, contract, token_id
          FROM ${legacyGetView(WAVE_VOTING_CREDIT_NFTS_TABLE)}
          WHERE wave_id IN (:waveIds)
          ORDER BY contract, token_id
        `,
        { waveIds },
        connection ? { wrappedConnection: connection } : undefined
      )
      .then((rows) =>
        rows.reduce(
          (acc, row) => {
            const creditNfts = acc[row.wave_id] ?? [];
            creditNfts.push({
              contract: row.contract,
              tokenId: Number(row.token_id)
            });
            acc[row.wave_id] = creditNfts;
            return acc;
          },
          {} as Record<string, WaveVotingCreditNft[]>
        )
      );
  }

  public async findExistingCardSetCreditNftKeys(
    creditNfts: readonly WaveVotingCreditNft[],
    ctx: RequestContext
  ): Promise<Set<string>> {
    const timerKey = `${this.constructor.name}->findExistingCardSetCreditNftKeys`;
    ctx.timer?.start(timerKey);
    try {
      const queryOptions = ctx.connection
        ? { wrappedConnection: ctx.connection }
        : undefined;
      const groupedCreditNfts = groupWaveVotingCreditNftsByContract(creditNfts);
      if (!groupedCreditNfts.length) {
        return new Set<string>();
      }
      const queryParams: Record<string, string | readonly number[]> = {};
      const whereClauses = groupedCreditNfts.map(
        ({ contract, tokenIds }, index) => {
          const contractParam = `contract${index}`;
          const tokenIdsParam = `tokenIds${index}`;
          queryParams[contractParam] = contract;
          queryParams[tokenIdsParam] = tokenIds;
          return `(contract = :${contractParam} AND id IN (:${tokenIdsParam}))`;
        }
      );
      const rows = await this.db.execute<{
        contract: string;
        token_id: number;
      }>(
        `
          SELECT contract, id AS token_id
          FROM ${NFTS_TABLE}
          WHERE ${whereClauses.join(' OR ')}
        `,
        queryParams,
        queryOptions
      );
      return new Set(
        rows.map((row) =>
          waveVotingCreditNftKey(row.contract, Number(row.token_id))
        )
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async findActiveTdhVotingWaves(
    params: {
      readonly eligibleGroups: string[];
      readonly mainStageWaveId: string | null;
      readonly now: number;
      readonly limit: number;
      readonly offset: number;
    },
    ctx: RequestContext
  ): Promise<{
    waves: (WaveEntity & { activeSubmissionCount?: number })[];
    count: number;
  }> {
    const timerName = `${this.constructor.name}->findActiveTdhVotingWaves`;
    ctx.timer?.start(timerName);
    try {
      // Always the inlined group list: this scan is driven by the index
      // range it builds on visibility_group_id. A shared table would turn it
      // into a full scan of waves, which costs more than a pinned session.
      const from = `from ${legacyGetView(WAVES_TABLE)} w
        left join ${legacyGetView(WAVES_TABLE)} parent on parent.id = w.parent_wave_id`;
      const where = `where coalesce(w.is_direct_message, false) = false
          and coalesce(parent.is_direct_message, false) = false
          and w.type in ('RANK', 'APPROVE')
          and w.voting_credit_type in ('TDH', 'TDH_PLUS_XTDH', 'CARD_SET_TDH')
          and (w.voting_period_start is null or w.voting_period_start <= :now)
          and (w.voting_period_end is null or w.voting_period_end > :now)
          and (w.next_decision_time is null or w.next_decision_time > :now)
          and (w.type <> 'RANK' or w.decisions_strategy is null or w.next_decision_time is not null)
          and (w.type <> 'APPROVE' or w.max_winners is null or
            (select count(*) from ${legacyGetView(WAVES_DECISIONS_TABLE)} d where d.wave_id = w.id) < w.max_winners)
          and ${this.getWaveAndParentVisibilityFilter('w', 'parent', params.eligibleGroups, 'eligibleGroups')}`;
      const options = { wrappedConnection: ctx.connection };
      return await withoutLegacyCompetitionGetFacade(async () => {
        const counts = await this.db.execute<{ count: number }>(
          `select count(*) as count ${from} ${where}`,
          params,
          options
        );
        const count = Number(counts[0]?.count ?? 0);
        // Avoid a deep-offset sort when the requested page is already past the end.
        if (params.offset >= count) return { waves: [], count };
        // Sort on entry existence, then count submissions for the approval
        // waves on the materialized page.
        // Null-safe equality gives every wave the same priority without a configured Main Stage.
        const waves = await this.db.execute<
          RawWaveEntity & { active_submission_count: number | string | null }
        >(
          `select votes.*,
             case when votes.type = 'APPROVE' then ${legacyParticipatoryDropCountSql('votes.id')}
             end as active_submission_count
           from (
             select w.*, (w.id <=> :mainStageWaveId) as is_main_stage,
               ${legacyParticipatoryDropExistsSql('w.id')} as has_active_entries,
               coalesce(wm.wave_rep_total, 0) as total_wave_rep
             ${from}
             left join ${WAVE_METRICS_TABLE} wm on wm.wave_id = w.id
             ${where}
             order by is_main_stage desc, has_active_entries desc, total_wave_rep desc, w.id asc
             limit :limit offset :offset
           ) votes
           order by votes.is_main_stage desc, votes.has_active_entries desc,
                    votes.total_wave_rep desc, votes.id asc`,
          params,
          options
        );
        return {
          waves: waves.map(({ active_submission_count, ...wave }) => ({
            ...this.parseWaveEntity(wave),
            ...(active_submission_count === null
              ? {}
              : { activeSubmissionCount: Number(active_submission_count) })
          })),
          count
        };
      });
    } finally {
      ctx.timer?.stop(timerName);
    }
  }

  async searchWaves(
    searchParams: SearchWavesParams,
    groupsUserIsEligibleFor: string[],
    ctx: RequestContext
  ): Promise<WaveEntity[]> {
    const nameSearch = searchParams.name
      ? buildWaveNameSearchSql(searchParams.name)
      : undefined;
    if (nameSearch === null) return [];
    if (
      searchParams.group_id &&
      !groupsUserIsEligibleFor.includes(searchParams.group_id)
    ) {
      return [];
    }
    const sqlAndParams = await userGroupsService.getSqlAndParamsByGroupId(
      searchParams.group_id ?? null,
      ctx
    );
    if (!sqlAndParams) {
      return [];
    }
    const serialNoLessThan =
      searchParams.serial_no_less_than ?? Number.MAX_SAFE_INTEGER;
    const offset = searchParams.offset ?? 0;
    const fromAndWhere = `from ${legacyGetView(WAVES_TABLE)} w
           left join ${legacyGetView(WAVES_TABLE)} parent on parent.id = w.parent_wave_id
	         join ${
             UserGroupsService.GENERATED_VIEW
           } cm on cm.profile_id = w.created_by
         where ${searchParams.author ? ` w.created_by = :author and ` : ``}
         ${nameSearch ? `${nameSearch.candidateFilter} and ` : ''} ${
           searchParams.direct_message !== undefined
             ? ` w.is_direct_message = :direct_message and `
             : ``
         }${this.getWaveAndParentVisibilityFilter(
           'w',
           'parent',
           groupsUserIsEligibleFor,
           'groupsUserIsEligibleFor'
         )} and w.serial_no < :serialNoLessThan`;
    // Keep the materialized candidate rows small and normalize each name once.
    // MySQL's unlimited LIMIT prevents merging/condition pushdown from repeating
    // REGEXP_REPLACE. Fetch full wave details only after ranking and pagination.
    const selection = nameSearch
      ? `select w.* from (
          select id, serial_no, ${nameSearch.rank} as name_rank,
            CHAR_LENGTH(normalized_name) as name_length
          from (
            select w.id, w.name, w.serial_no,
              REGEXP_REPLACE(w.name, :searchPunctuation, '') as normalized_name
            ${fromAndWhere}
            limit 18446744073709551615
          ) candidates
          where ${nameSearch.filter}
          order by name_rank, name_length, serial_no desc
          limit :limit offset :offset
        ) search_matches
        join ${legacyGetView(WAVES_TABLE)} w on w.id = search_matches.id
        order by search_matches.name_rank, search_matches.name_length, w.serial_no desc`
      : `select w.* ${fromAndWhere} order by w.serial_no desc limit :limit offset :offset`;
    const sql = `${sqlAndParams.sql} ${selection}`;
    const params: Record<string, unknown> = {
      ...sqlAndParams.params,
      ...nameSearch?.params,
      groupsUserIsEligibleFor,
      serialNoLessThan,
      offset,
      limit: searchParams.limit,
      author: searchParams.author,
      direct_message: searchParams.direct_message
    };
    return this.db
      .execute<
        Omit<
          WaveEntity,
          | 'participation_required_media'
          | 'participation_required_metadata'
          | 'decisions_strategy'
        > & {
          participation_required_media: string;
          participation_required_metadata: string;
          decisions_strategy: string;
        }
      >(sql, params)
      .then((it) =>
        it.map((wave) => ({
          ...wave,
          participation_required_media: JSON.parse(
            wave.participation_required_media
          ),
          participation_required_metadata: JSON.parse(
            wave.participation_required_metadata
          ),
          decisions_strategy: wave.decisions_strategy
            ? JSON.parse(wave.decisions_strategy)
            : null
        }))
      );
  }

  async getWavesByDropIds(
    dropIds: string[],
    connection?: ConnectionWrapper<any>
  ): Promise<Record<string, WaveEntityWithLastDropTime>> {
    if (dropIds.length === 0) {
      return {};
    }
    return this.db
      .execute<
        RawWaveEntityWithLastDropTime & {
          drop_id: string;
        }
      >(
        `
        select 
          d.id as drop_id, 
          w.*,
          COALESCE(wm.latest_drop_timestamp, 0) as last_drop_time
        from ${DROPS_TABLE} d
        join ${legacyGetView(WAVES_TABLE)} w on w.id = d.wave_id
        left join ${WAVE_METRICS_TABLE} wm on wm.wave_id = w.id
        where d.id in (:dropIds)
        `,
        {
          dropIds
        },
        connection ? { wrappedConnection: connection } : undefined
      )
      .then((it) =>
        it.reduce<Record<string, WaveEntityWithLastDropTime>>(
          (acc, wave) => {
            acc[wave.drop_id] = this.parseWaveEntityWithLastDropTime(wave);
            delete (acc[wave.drop_id] as any).drop_id;
            return acc;
          },
          {} as Record<string, WaveEntityWithLastDropTime>
        )
      );
  }

  /**
   * The chain ids of imported waves, by 6529.io wave id (the chain id
   * resolver's); a wave the chain index has no import row of is left out,
   * and so is a wave made on the chain.
   */
  async findChainIdsOfImportedWaves(
    waveIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, string>> {
    const ids = waveIds.filter((id) => !chainIdOf(id));
    if (!ids.length) return {};
    return Object.fromEntries(await toChainIdsForOutput('wave', ids, ctx));
  }

  async findVisibleParentWavesByChildWaveIds(
    childWaveIds: string[],
    groupIdsUserIsEligibleFor: string[],
    ctx: RequestContext
  ): Promise<Record<string, WaveEntity>> {
    if (!childWaveIds.length) {
      return {};
    }
    const timerKey = `${this.constructor.name}->findVisibleParentWavesByChildWaveIds`;
    ctx.timer?.start(timerKey);
    try {
      const groups = await this.storedViewerGroups(
        'vp_viewer_groups',
        groupIdsUserIsEligibleFor,
        sqlInListBytes(childWaveIds)
      );
      const rows = await this.db.execute<
        RawWaveEntity & { child_wave_id: string }
      >(
        `${this.withViewerGroups(groups)}
          select child.id as child_wave_id, parent.*
          from ${legacyGetView(WAVES_TABLE)} child
          join ${legacyGetView(WAVES_TABLE)} parent on parent.id = child.parent_wave_id
          where child.id in (:childWaveIds)
            and parent.parent_wave_id is null
            and ${this.getWaveVisibilityFilter(
              'parent',
              groupIdsUserIsEligibleFor,
              'groupIdsUserIsEligibleFor',
              groups?.setSql
            )}
        `,
        { childWaveIds, groupIdsUserIsEligibleFor, ...groups?.params },
        { wrappedConnection: ctx.connection }
      );
      return rows.reduce(
        (acc, row) => {
          const { child_wave_id, ...parent } = row;
          acc[child_wave_id] = this.parseWaveEntity(parent);
          return acc;
        },
        {} as Record<string, WaveEntity>
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async findWaveIdsWithCompetitions(
    waveIds: string[],
    ctx: RequestContext
  ): Promise<Set<string>> {
    if (!waveIds.length) {
      return new Set<string>();
    }
    const timerKey = `${this.constructor.name}->findWaveIdsWithCompetitions`;
    ctx.timer?.start(timerKey);
    try {
      const rows = await this.db.execute<{ wave_id: string }>(
        `select distinct wave_id from ${COMPETITIONS_TABLE}
         where wave_id in (:waveIds)`,
        { waveIds },
        { wrappedConnection: ctx.connection }
      );
      return new Set(rows.map((row) => row.wave_id));
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async findWaveIdsWithVisibleSubwaves(
    waveIds: string[],
    groupIdsUserIsEligibleFor: string[],
    ctx: RequestContext
  ): Promise<Set<string>> {
    if (!waveIds.length) {
      return new Set<string>();
    }
    const timerKey = `${this.constructor.name}->findWaveIdsWithVisibleSubwaves`;
    ctx.timer?.start(timerKey);
    try {
      const groups = await this.storedViewerGroups(
        'vs_viewer_groups',
        groupIdsUserIsEligibleFor,
        sqlInListBytes(waveIds)
      );
      const rows = await this.db.execute<{ wave_id: string }>(
        `${this.withViewerGroups(groups)}
          select distinct w.parent_wave_id as wave_id
          from ${legacyGetView(WAVES_TABLE)} w
          join ${legacyGetView(WAVES_TABLE)} parent
            on parent.id = w.parent_wave_id
           and parent.parent_wave_id is null
          where w.parent_wave_id in (:waveIds)
            and ${this.getWaveVisibilityFilter(
              'w',
              groupIdsUserIsEligibleFor,
              'groupIdsUserIsEligibleFor',
              groups?.setSql
            )}
        `,
        { waveIds, groupIdsUserIsEligibleFor, ...groups?.params },
        { wrappedConnection: ctx.connection }
      );
      return new Set(rows.map((row) => row.wave_id));
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async findFollowedSubwaveOverviewContextsByParentWaveId(
    {
      identityId,
      parentWaveIds,
      eligibleGroups
    }: {
      identityId: string;
      parentWaveIds: string[];
      eligibleGroups: string[];
    },
    ctx: RequestContext
  ): Promise<Record<string, FollowedSubwaveOverviewContext>> {
    if (!parentWaveIds.length) {
      return {};
    }
    const timerKey = `${this.constructor.name}->findFollowedSubwaveOverviewContextsByParentWaveId`;
    ctx.timer?.start(timerKey);
    try {
      // Both statements check child and parent visibility: two copies of the
      // group list each, or one shared table.
      const groups = await this.sharedViewerGroups(
        'fs_viewer_groups',
        eligibleGroups
      );
      const withGroups = groups ? `with ${groups.cteSql}` : '';
      const followedSubwaveActivityByParentWaveId =
        await withFollowedSubwaveOverviewContextCache({
          identityId,
          parentWaveIds,
          eligibleGroups,
          cacheable: ctx.connection === undefined,
          getValue: async () => {
            // Activity and unread aggregates use only unchanged wave/drop fields.
            const activityRows = await withoutLegacyCompetitionGetFacade(() =>
              this.db.execute<FollowedSubwaveActivityRow>(
                `
                  ${withGroups}
                  ${this.getFollowedSubwaveActivitySelect({
                    groupIds: eligibleGroups,
                    identityParamName: 'identityId',
                    eligibleGroupsParamName: 'eligibleGroups',
                    parentWaveIdsParamName: 'parentWaveIds',
                    groupSetSql: groups?.setSql
                  })}
                `,
                {
                  identityId,
                  parentWaveIds,
                  eligibleGroups,
                  wave_target_type: ActivityEventTargetType.WAVE,
                  drop_created_action: ActivityEventAction.DROP_CREATED,
                  ...groups?.params
                },
                { wrappedConnection: ctx.connection }
              )
            );

            return activityRows.reduce(
              (acc, row) => {
                acc[row.parent_wave_id] = {
                  followed_subwaves_count: Number(row.followed_subwaves_count),
                  latest_followed_subwave_activity_timestamp:
                    this.toActivityTimestamp(
                      row.latest_followed_subwave_activity_timestamp
                    )
                };
                return acc;
              },
              {} as Record<
                string,
                {
                  followed_subwaves_count: number;
                  latest_followed_subwave_activity_timestamp: number | null;
                }
              >
            );
          }
        });

      const unreadRows = await withInFlightFollowedSubwaveUnreadRead({
        identityId,
        parentWaveIds,
        eligibleGroups,
        getValue: async () => {
          // Unread is not persistently cached. Equivalent concurrent reads are
          // coalesced only until this query settles, so read, follow and mute
          // changes are visible on the next request.
          //
          // Only followed, unmuted subwaves count: parents can hold bot feed
          // subwaves most parent followers never follow, and counting those
          // would pin the parent "N new" pill at a meaningless high value.
          // The follow join uses the unique (subscriber_id, target_id,
          // target_type, target_action) index, so it also prunes drop scans
          // for unfollowed subwaves.
          return withoutLegacyCompetitionGetFacade(() =>
            this.db.execute<FollowedSubwaveUnreadRow>(
              `
              ${withGroups}
              select
                child.parent_wave_id,
                count(d.id) as followed_subwave_unread_drops,
                min(d.serial_no) as first_followed_subwave_unread_drop_serial_no
              from ${legacyGetView(WAVES_TABLE)} child
              join ${legacyGetView(WAVES_TABLE)} parent
                on parent.id = child.parent_wave_id
               and parent.parent_wave_id is null
              left join ${WAVE_READER_METRICS_TABLE} parent_reader
                on parent_reader.wave_id = parent.id
               and parent_reader.reader_id = :identityId
              join ${IDENTITY_SUBSCRIPTIONS_TABLE} child_follow
                on child_follow.subscriber_id = :identityId
               and child_follow.target_id = child.id
               and child_follow.target_type = :waveTargetType
               and child_follow.target_action = :dropCreatedAction
              join ${WAVE_READER_METRICS_TABLE} child_reader
                on child_reader.wave_id = child.id
               and child_reader.reader_id = :identityId
               and child_reader.latest_read_timestamp is not null
               and coalesce(child_reader.muted, false) = false
              join ${DROPS_TABLE} d
                on d.wave_id = child.id
               and d.created_at > child_reader.latest_read_timestamp
               and d.author_id != :identityId
              left join ${IDENTITY_MUTES_TABLE} muted_author
                on muted_author.muter_id = :identityId
               and muted_author.muted_identity_id = d.author_id
              left join ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE} blocked_author
                on blocked_author.blocker_profile_id = :identityId
               and blocked_author.blocked_profile_id = d.author_id
              where child.parent_wave_id in (:parentWaveIds)
                and coalesce(parent_reader.muted, false) = false
                and muted_author.id is null
                and blocked_author.id is null
                and ${this.getWaveVisibilityFilter(
                  'child',
                  eligibleGroups,
                  'eligibleGroups',
                  groups?.setSql
                )}
                and ${this.getWaveVisibilityFilter(
                  'parent',
                  eligibleGroups,
                  'eligibleGroups',
                  groups?.setSql
                )}
              group by child.parent_wave_id
            `,
              {
                identityId,
                parentWaveIds,
                eligibleGroups,
                waveTargetType: ActivityEventTargetType.WAVE,
                dropCreatedAction: ActivityEventAction.DROP_CREATED,
                ...groups?.params
              },
              { wrappedConnection: ctx.connection }
            )
          );
        }
      });

      const result = Object.entries(
        followedSubwaveActivityByParentWaveId
      ).reduce(
        (acc, [parentWaveId, activity]) => {
          acc[parentWaveId] = {
            ...activity,
            subwave_unread_drops: 0,
            hidden_followed_subwave_unread_drops: 0,
            first_hidden_followed_subwave_unread_drop_serial_no: null
          };
          return acc;
        },
        {} as Record<string, FollowedSubwaveOverviewContext>
      );

      for (const row of unreadRows) {
        // The activity read may be served from its short-lived cache, so a
        // just-followed subwave can have unread rows before activity catches up.
        const existing = result[row.parent_wave_id] ?? {
          followed_subwaves_count: 0,
          latest_followed_subwave_activity_timestamp: null,
          subwave_unread_drops: 0,
          hidden_followed_subwave_unread_drops: 0,
          first_hidden_followed_subwave_unread_drop_serial_no: null
        };
        const followedSubwaveUnreadDrops = Number(
          row.followed_subwave_unread_drops
        );
        result[row.parent_wave_id] = {
          ...existing,
          subwave_unread_drops: followedSubwaveUnreadDrops,
          hidden_followed_subwave_unread_drops: followedSubwaveUnreadDrops,
          first_hidden_followed_subwave_unread_drop_serial_no:
            this.toNullableNumber(
              row.first_followed_subwave_unread_drop_serial_no
            )
        };
      }

      return result;
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async findSubwaves(
    {
      parentWaveId,
      eligibleGroups,
      limit,
      offset,
      sort
    }: {
      parentWaveId: string;
      eligibleGroups: string[];
      limit: number;
      offset: number;
      sort: WaveSubwavesSort;
    },
    ctx: RequestContext
  ): Promise<WaveEntity[]> {
    const timerKey = `${this.constructor.name}->findSubwaves`;
    ctx.timer?.start(timerKey);
    try {
      const orderBy =
        sort === WaveSubwavesSort.CREATED_AT
          ? `w.created_at desc, w.id asc`
          : `lower(w.name) asc, w.name asc, w.id asc`;
      const rows = await this.db.execute<RawWaveEntity>(
        `
          select w.*
          from ${legacyGetView(WAVES_TABLE)} w
          left join ${legacyGetView(WAVES_TABLE)} parent on parent.id = w.parent_wave_id
          where w.parent_wave_id = :parentWaveId
            and ${this.getWaveAndParentVisibilityFilter(
              'w',
              'parent',
              eligibleGroups,
              'eligibleGroups'
            )}
          order by ${orderBy}
          limit :limit offset :offset
        `,
        { parentWaveId, eligibleGroups, limit, offset },
        { wrappedConnection: ctx.connection }
      );
      return rows.map((row) => this.parseWaveEntity(row));
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async findSubwaveIdsByParentWaveId(
    parentWaveId: string,
    ctx: RequestContext
  ): Promise<string[]> {
    const timerKey = `${this.constructor.name}->findSubwaveIdsByParentWaveId`;
    ctx.timer?.start(timerKey);
    try {
      const rows = await this.db.execute<{ id: string }>(
        `
          select id
          from ${legacyGetView(WAVES_TABLE)}
          where parent_wave_id = :parentWaveId
          order by id asc
        `,
        { parentWaveId },
        { wrappedConnection: ctx.connection }
      );
      return rows.map((row) => row.id);
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async getWavesContributorsOverviews(
    waveIds: string[],
    { connection, timer }: RequestContext
  ): Promise<
    Record<string, { contributor_identity: string; contributor_pfp: string }[]>
  > {
    if (waveIds.length === 0) {
      return {};
    }
    timer?.start('wavesApiDb->getWavesContributorsOverviews');
    // Reads only wave_id and author_id, which the legacy GET facade's drops
    // view leaves unchanged, so it reads the base table: through the view's
    // competition joins this took 832 ms on the main stage wave, against
    // 29 ms here.
    const result = await withoutLegacyCompetitionGetFacade(() =>
      this.db.execute<{
        wave_id: string;
        contributor_identity: string;
        contributor_pfp: string;
      }>(
        `WITH distinct_authors AS (
            SELECT DISTINCT wave_id, author_id
            FROM drops
            WHERE wave_id IN (:waveIds)),
              authors_with_levels AS (
                  SELECT
                      da.wave_id,
                      i.profile_id,
                      i.primary_address,
                      i.pfp,
                      i.level_raw
                  FROM distinct_authors da
                           JOIN identities i
                                ON i.profile_id = da.author_id
                  WHERE i.pfp IS NOT NULL
              ),
              ranked AS (
                  SELECT
                      wave_id,
                      pfp                  AS contributor_pfp,
                      primary_address      AS contributor_identity,
                      ROW_NUMBER() OVER (PARTITION BY wave_id ORDER BY level_raw DESC) AS rn
                  FROM authors_with_levels
              )
         SELECT wave_id, contributor_pfp, contributor_identity
         FROM ranked
         WHERE rn <= 5
         ORDER BY wave_id, rn`,
        {
          waveIds
        },
        connection ? { wrappedConnection: connection } : undefined
      )
    ).then((it) =>
      it.reduce<
        Record<
          string,
          { contributor_identity: string; contributor_pfp: string }[]
        >
      >(
        (acc, wave) => {
          if (!acc[wave.wave_id]) {
            acc[wave.wave_id] = [];
          }
          acc[wave.wave_id].push({
            contributor_identity: wave.contributor_identity,
            contributor_pfp: wave.contributor_pfp
          });
          return acc;
        },
        {} as Record<
          string,
          { contributor_identity: string; contributor_pfp: string }[]
        >
      )
    );
    timer?.stop('wavesApiDb->getWavesContributorsOverviews');
    return result;
  }

  async findMostSubscribedWaves({
    only_waves_followed_by_authenticated_user,
    authenticated_user_id,
    eligibleGroups,
    limit,
    offset,
    direct_message,
    pinned
  }: {
    only_waves_followed_by_authenticated_user: boolean;
    authenticated_user_id: string | null;
    eligibleGroups: string[];
    limit: number;
    offset: number;
    direct_message?: boolean;
    pinned: ApiWavesPinFilter | null;
  }): Promise<WaveEntity[]> {
    if (pinned === ApiWavesPinFilter.Pinned && !authenticated_user_id) {
      return [];
    }
    return this.db
      .execute<
        Omit<
          WaveEntity,
          | 'participation_required_media'
          | 'participation_required_metadata'
          | 'decisions_strategy'
        > & {
          participation_required_media: string;
          participation_required_metadata: string;
          decisions_strategy: string;
        }
      >(
        `
      with subscription_counts as (
        select target_id as wave_id, count(*) as subscribers_count
        from ${IDENTITY_SUBSCRIPTIONS_TABLE}
        where target_type = 'WAVE'
        group by target_id
      ),
      sorted as (
        select w.id as wave_id, sc.subscribers_count
        from subscription_counts sc
          join ${legacyGetView(WAVES_TABLE)} w on w.id = sc.wave_id
          ${
            pinned === ApiWavesPinFilter.Pinned && authenticated_user_id
              ? ` join ${PINNED_WAVES_TABLE} pw on pw.wave_id = w.id and pw.profile_id = :authenticated_user_id `
              : ``
          }
          ${
            pinned === ApiWavesPinFilter.NotPinned && authenticated_user_id
              ? ` left join ${PINNED_WAVES_TABLE} pw on pw.wave_id = w.id and pw.profile_id = :authenticated_user_id `
              : ``
          }
          ${
            only_waves_followed_by_authenticated_user
              ? `join ${IDENTITY_SUBSCRIPTIONS_TABLE} f on f.target_type = 'WAVE' and f.target_action = 'DROP_CREATED' and f.target_id = w.id`
              : ``
          }
        where ${pinned === ApiWavesPinFilter.NotPinned && authenticated_user_id ? ` pw.profile_id is null and ` : ``} ${
          only_waves_followed_by_authenticated_user
            ? `f.subscriber_id = :authenticated_user_id and`
            : ``
        }${
          direct_message !== undefined
            ? ` w.is_direct_message = :direct_message and `
            : ``
        } w.parent_wave_id is null and (w.visibility_group_id is null ${
          eligibleGroups.length
            ? `or w.visibility_group_id in (:eligibleGroups)`
            : ``
        })
        order by sc.subscribers_count desc, sc.wave_id desc
        limit :limit offset :offset
      ), wids as (
      select w.id
      from sorted s
        join ${legacyGetView(WAVES_TABLE)} w on w.id = s.wave_id
        ${
          pinned === ApiWavesPinFilter.Pinned && authenticated_user_id
            ? ` join ${PINNED_WAVES_TABLE} pw on pw.wave_id = w.id and pw.profile_id = :authenticated_user_id `
            : ``
        }
        ${
          pinned === ApiWavesPinFilter.NotPinned && authenticated_user_id
            ? ` left join ${PINNED_WAVES_TABLE} pw on pw.wave_id = w.id and pw.profile_id = :authenticated_user_id `
            : ``
        }
        ${
          only_waves_followed_by_authenticated_user
            ? `join ${IDENTITY_SUBSCRIPTIONS_TABLE} f on f.target_type = 'WAVE' and f.target_action = 'DROP_CREATED' and f.target_id = w.id`
            : ``
        }
      where ${pinned === ApiWavesPinFilter.NotPinned && authenticated_user_id ? ` pw.profile_id is null and ` : ``} ${
        only_waves_followed_by_authenticated_user
          ? `f.subscriber_id = :authenticated_user_id and`
          : ``
      }${
        direct_message !== undefined
          ? ` w.is_direct_message = :direct_message and `
          : ``
      } w.parent_wave_id is null and (w.visibility_group_id is null ${
        eligibleGroups.length
          ? `or w.visibility_group_id in (:eligibleGroups)`
          : ``
      })
      order by s.subscribers_count desc, s.wave_id desc
      limit :limit offset :offset) select w.* from wids join ${legacyGetView(WAVES_TABLE)} w on w.id = wids.id
        `,
        {
          limit,
          offset,
          eligibleGroups,
          authenticated_user_id,
          direct_message
        }
      )
      .then((res) =>
        res.map((it) => ({
          ...it,
          participation_required_media: JSON.parse(
            it.participation_required_media
          ),
          participation_required_metadata: JSON.parse(
            it.participation_required_metadata
          ),
          decisions_strategy: it.decisions_strategy
            ? JSON.parse(it.decisions_strategy)
            : null
        }))
      );
  }

  async findFavouriteWavesOfIdentity(
    {
      identityId,
      eligibleGroups,
      limit,
      offset
    }: {
      identityId: string;
      eligibleGroups: string[];
      limit: number;
      offset: number;
    },
    ctx: RequestContext
  ): Promise<WaveEntity[]> {
    try {
      ctx.timer?.start(
        `${this.constructor.name}->findFavouriteWavesOfIdentity`
      );
      return await this.db
        .execute<RawWaveEntity>(
          `
            select w.*
            from ${WAVE_DROPPER_METRICS_TABLE} wdm
              join ${legacyGetView(WAVES_TABLE)} w on w.id = wdm.wave_id
            where wdm.dropper_id = :identityId
              and wdm.drops_count > 0
              and w.is_direct_message = false
              and w.parent_wave_id is null
              and (
                w.visibility_group_id is null
                ${
                  eligibleGroups.length
                    ? `or w.visibility_group_id in (:eligibleGroups)`
                    : ``
                }
              )
            order by
              wdm.drops_count desc,
              wdm.latest_drop_timestamp desc,
              w.id desc
            limit :limit offset :offset
          `,
          {
            identityId,
            eligibleGroups,
            limit,
            offset
          },
          ctx.connection ? { wrappedConnection: ctx.connection } : undefined
        )
        .then((result) => result.map((it) => this.parseWaveEntity(it)));
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->findFavouriteWavesOfIdentity`);
    }
  }

  public async findCreatedProfileWaveActivity(
    {
      profileId,
      eligibleGroups,
      limit,
      cursor
    }: {
      readonly profileId: string;
      readonly eligibleGroups: string[];
      readonly limit: number;
      readonly cursor: CreatedProfileWaveActivityCursor | null;
    },
    ctx: RequestContext
  ): Promise<CreatedProfileWaveActivityDbItem[]> {
    const timerKey = `${this.constructor.name}->findCreatedProfileWaveActivity`;
    ctx.timer?.start(timerKey);
    try {
      const latestPostTimestamp = profileWaveActivityTimestampSql();
      const hasQualifyingPost = `case when ${latestPostTimestamp} > 0 then 1 else 0 end`;
      const cursorFilter = cursor
        ? `and (
            ${hasQualifyingPost} < :cursorHasQualifyingPost
            or (
              ${hasQualifyingPost} = :cursorHasQualifyingPost
              and ${latestPostTimestamp} < :cursorLatestPostTimestamp
            )
            or (
              ${hasQualifyingPost} = :cursorHasQualifyingPost
              and ${latestPostTimestamp} = :cursorLatestPostTimestamp
              and w.serial_no < :cursorWaveSerialNo
            )
            or (
              ${hasQualifyingPost} = :cursorHasQualifyingPost
              and ${latestPostTimestamp} = :cursorLatestPostTimestamp
              and w.serial_no = :cursorWaveSerialNo
              and w.id < :cursorWaveId
            )
          )`
        : '';
      const rows = await this.db.execute<RawCreatedProfileWaveActivityRow>(
        `
          select
            w.id as wave_id,
            w.name as wave_name,
            w.picture as wave_picture,
            case
              when w.visibility_group_id is not null
                or parent.visibility_group_id is not null
              then 1 else 0
            end as is_private,
            coalesce(wm.drops_count, 0) as total_drops_count,
            ${latestPostTimestamp} as target_latest_post_timestamp,
            ${hasQualifyingPost} as has_qualifying_post,
            w.serial_no as wave_serial_no
          from ${legacyGetView(WAVES_TABLE)} w
          left join ${WAVE_DROPPER_METRICS_TABLE} wdm
            on wdm.wave_id = w.id
            and wdm.dropper_id = :profileId
          left join ${WAVE_METRICS_TABLE} wm on wm.wave_id = w.id
          left join ${legacyGetView(WAVES_TABLE)} parent on parent.id = w.parent_wave_id
          where w.created_by = :profileId
            and (w.is_direct_message = false or w.is_direct_message is null)
            and (
              w.parent_wave_id is null
              or parent.is_direct_message = false
              or parent.is_direct_message is null
            )
            and ${this.getWaveAndParentVisibilityFilter(
              'w',
              'parent',
              eligibleGroups,
              'eligibleGroups'
            )}
            ${cursorFilter}
          order by
            has_qualifying_post desc,
            target_latest_post_timestamp desc,
            w.serial_no desc,
            w.id desc
          limit :limit
        `,
        {
          profileId,
          anonymityViewerId: competitionAnonymityViewerId(ctx),
          eligibleGroups,
          limit,
          cursorHasQualifyingPost: cursor?.hasQualifyingPost,
          cursorLatestPostTimestamp: cursor?.latestPostTimestamp,
          cursorWaveSerialNo: cursor?.waveSerialNo,
          cursorWaveId: cursor?.waveId
        },
        ctx.connection ? { wrappedConnection: ctx.connection } : undefined
      );
      return rows.map((row) => ({
        ...this.parseProfileWaveActivityRow(row),
        hasQualifyingPost: Number(row.has_qualifying_post) === 1,
        waveSerialNo: Number(row.wave_serial_no)
      }));
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  public async findRecentProfileWaveActivity(
    {
      profileId,
      eligibleGroups,
      limit,
      cursor
    }: {
      readonly profileId: string;
      readonly eligibleGroups: string[];
      readonly limit: number;
      readonly cursor: RecentProfileWaveActivityCursor | null;
    },
    ctx: RequestContext
  ): Promise<RecentProfileWaveActivityDbItem[]> {
    const timerKey = `${this.constructor.name}->findRecentProfileWaveActivity`;
    ctx.timer?.start(timerKey);
    try {
      const latestPostTimestamp = profileWaveActivityTimestampSql();
      const cursorFilter = cursor
        ? `and (
            ${latestPostTimestamp} < :cursorLatestPostTimestamp
            or (
              ${latestPostTimestamp} = :cursorLatestPostTimestamp
              and wdm.wave_id < :cursorWaveId
            )
          )`
        : '';
      const rows = await this.db.execute<RawProfileWaveActivityRow>(
        `
          select
            w.id as wave_id,
            w.name as wave_name,
            w.picture as wave_picture,
            case
              when w.visibility_group_id is not null
                or parent.visibility_group_id is not null
              then 1 else 0
            end as is_private,
            coalesce(wm.drops_count, 0) as total_drops_count,
            ${latestPostTimestamp} as target_latest_post_timestamp
          from ${WAVE_DROPPER_METRICS_TABLE} wdm
          join ${legacyGetView(WAVES_TABLE)} w on w.id = wdm.wave_id
          left join ${WAVE_METRICS_TABLE} wm on wm.wave_id = w.id
          left join ${legacyGetView(WAVES_TABLE)} parent on parent.id = w.parent_wave_id
          where wdm.dropper_id = :profileId
            and ${latestPostTimestamp} > 0
            and (w.is_direct_message = false or w.is_direct_message is null)
            and (
              w.parent_wave_id is null
              or parent.is_direct_message = false
              or parent.is_direct_message is null
            )
            and ${this.getWaveAndParentVisibilityFilter(
              'w',
              'parent',
              eligibleGroups,
              'eligibleGroups'
            )}
            ${cursorFilter}
          order by target_latest_post_timestamp desc, wdm.wave_id desc
          limit :limit
        `,
        {
          profileId,
          anonymityViewerId: competitionAnonymityViewerId(ctx),
          eligibleGroups,
          limit,
          cursorLatestPostTimestamp: cursor?.latestPostTimestamp,
          cursorWaveId: cursor?.waveId
        },
        ctx.connection ? { wrappedConnection: ctx.connection } : undefined
      );
      return rows.map((row) => {
        const item = this.parseProfileWaveActivityRow(row);
        if (item.latestPostTimestamp === null) {
          throw new Error('Recent profile wave activity requires a timestamp');
        }
        return {
          ...item,
          latestPostTimestamp: item.latestPostTimestamp
        };
      });
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async findWavesMetricsByWaveIds(
    waveIds: string[],
    { connection, timer }: RequestContext
  ): Promise<Record<string, WaveMetricEntity>> {
    if (!waveIds.length) {
      return {};
    }
    timer?.start('wavesApiDb->findWavesMetricsByWaveIds');
    const result = await this.db
      .execute<WaveMetricEntity>(
        `select * from ${WAVE_METRICS_TABLE} where wave_id in (:waveIds)`,
        { waveIds },
        { wrappedConnection: connection }
      )
      .then((results) => {
        const existingMetricsByWaveId = results.reduce(
          (acc, metric) => {
            acc[metric.wave_id] = metric;
            return acc;
          },
          {} as Record<string, WaveMetricEntity>
        );
        return waveIds.reduce(
          (acc, waveId) => {
            acc[waveId] = existingMetricsByWaveId[waveId] ?? {
              wave_id: waveId,
              subscribers_count: 0,
              drops_count: 0,
              participatory_drops_count: 0,
              latest_drop_timestamp: 0,
              wave_rep_total: 0,
              wave_rep_positive: 0,
              wave_rep_negative: 0,
              wave_rep_contributor_count: 0,
              wave_rep_positive_contributor_count: 0,
              wave_rep_negative_contributor_count: 0,
              wave_score_version: 'wave-score-v1',
              wave_visibility_tier: 'EXPLORATION_NEUTRAL',
              wave_visibility_rank: 2,
              wave_quality_score: 0,
              wave_hotness_score: 0,
              wave_rep_sort_score: 50,
              wave_visibility_score: 0,
              wave_creator_score: 0,
              wave_level_weighted_participation_score: 0,
              wave_trusted_diversity_score: 0,
              wave_rep_component_score: 50,
              wave_trusted_subscription_score: 0,
              wave_recent_trusted_activity_score: 0,
              wave_single_actor_penalty: 0,
              wave_low_trust_flood_penalty: 0,
              wave_cross_post_pressure: 0,
              wave_cross_post_penalty: 0,
              wave_negative_rep_penalty: 0,
              wave_safety_multiplier: 1,
              wave_score_calculated_at: 0
            };
            return acc;
          },
          {} as Record<string, WaveMetricEntity>
        );
      });
    timer?.stop('wavesApiDb->findWavesMetricsByWaveIds');
    return result;
  }

  async findWaveDropperMetricsByWaveIds(
    params: { dropperId: string; waveIds: string[] },
    { connection, timer }: RequestContext
  ): Promise<Record<string, WaveDropperMetricEntity>> {
    if (!params.waveIds.length) {
      return {};
    }
    timer?.start('wavesApiDb->findWaveDropperMetricsByWaveIds');
    const result = await this.db
      .execute<WaveDropperMetricEntity>(
        `select * from ${WAVE_DROPPER_METRICS_TABLE} where wave_id in (:waveIds) and dropper_id = :dropperId`,
        params,
        { wrappedConnection: connection }
      )
      .then((results) =>
        params.waveIds.reduce(
          (acc, waveId) => {
            acc[waveId] = results.find((it) => it.wave_id === waveId) ?? {
              wave_id: waveId,
              dropper_id: params.dropperId,
              drops_count: 0,
              participatory_drops_count: 0,
              latest_drop_timestamp: 0
            };
            return acc;
          },
          {} as Record<string, WaveDropperMetricEntity>
        )
      );
    timer?.stop('wavesApiDb->findWaveDropperMetricsByWaveIds');
    return result;
  }

  async findWaveChatDropCooldownsByWaveIds(
    params: { profileId: string; waveIds: string[] },
    ctx: RequestContext
  ): Promise<Record<string, WaveChatDropCooldownEntity>> {
    if (!params.waveIds.length) {
      return {};
    }
    const timerKey = `${this.constructor.name}->findWaveChatDropCooldownsByWaveIds`;
    ctx.timer?.start(timerKey);
    try {
      const queryOptions = ctx.connection
        ? { wrappedConnection: ctx.connection }
        : undefined;
      const now = Time.currentMillis();
      const rows = await this.db.execute<WaveChatDropCooldownPolicyRow>(
        `select w.id as wave_id,
                w.chat_slow_mode_cooldown_ms,
                max(d.created_at) as latest_drop_timestamp,
                c.next_drop_timestamp as stored_next_drop_timestamp,
                c.created_at as stored_created_at,
                c.updated_at as stored_updated_at
         from ${legacyGetView(WAVES_TABLE)} w
         left join ${DROPS_TABLE} d
           on d.wave_id = w.id
          and d.author_id = :profileId
          and d.drop_type = :dropType
         left join ${WAVE_CHAT_DROP_COOLDOWNS_TABLE} c
           on c.wave_id = w.id
          and c.profile_id = :profileId
         where w.id in (:waveIds)
         group by w.id,
                  w.chat_slow_mode_cooldown_ms,
                  c.next_drop_timestamp,
                  c.created_at,
                  c.updated_at`,
        {
          waveIds: Array.from(new Set(params.waveIds)),
          profileId: params.profileId,
          dropType: DropType.CHAT
        },
        queryOptions
      );
      const result: Record<string, WaveChatDropCooldownEntity> = {};
      const updatePromises: Promise<unknown>[] = [];
      for (const row of rows) {
        const policy = this.resolveWaveChatDropCooldownPolicy(row);
        const storedNextDropTimestamp = this.toNullableNumber(
          row.stored_next_drop_timestamp
        );
        const hasStoredRow = storedNextDropTimestamp !== null;
        const storedRowDrifted =
          hasStoredRow && storedNextDropTimestamp !== policy.nextDropTimestamp;
        if (storedRowDrifted) {
          updatePromises.push(
            this.db.execute(
              `update ${WAVE_CHAT_DROP_COOLDOWNS_TABLE}
               set next_drop_timestamp = :nextDropTimestamp,
                   updated_at = :now
               where wave_id = :waveId and profile_id = :profileId`,
              {
                waveId: row.wave_id,
                profileId: params.profileId,
                nextDropTimestamp: policy.nextDropTimestamp,
                now
              },
              queryOptions
            )
          );
        }
        if (!hasStoredRow && policy.nextDropTimestamp <= now) {
          continue;
        }
        result[row.wave_id] = {
          wave_id: row.wave_id,
          profile_id: params.profileId,
          next_drop_timestamp: policy.nextDropTimestamp,
          created_at:
            this.toNullableNumber(row.stored_created_at) ??
            policy.latestDropTimestamp ??
            now,
          updated_at: storedRowDrifted
            ? now
            : (this.toNullableNumber(row.stored_updated_at) ??
              policy.latestDropTimestamp ??
              now)
        };
      }
      await Promise.all(updatePromises);

      return result;
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async reserveWaveChatDropCooldown(
    params: {
      waveId: string;
      profileId: string;
      now: number;
      cooldownMs: number;
    },
    ctx: RequestContext
  ): Promise<number | null> {
    const connection = ctx.connection;
    if (!connection) {
      throw new Error('reserveWaveChatDropCooldown requires a connection');
    }
    const timerKey = `${this.constructor.name}->reserveWaveChatDropCooldown`;
    ctx.timer?.start(timerKey);
    try {
      await this.db.execute(
        `insert ignore into ${WAVE_CHAT_DROP_COOLDOWNS_TABLE}
         (wave_id, profile_id, next_drop_timestamp, created_at, updated_at)
         values (:waveId, :profileId, 0, :now, :now)`,
        params,
        { wrappedConnection: connection }
      );
      const existing = await this.db.oneOrNull<WaveChatDropCooldownEntity>(
        `select * from ${WAVE_CHAT_DROP_COOLDOWNS_TABLE}
         where wave_id = :waveId and profile_id = :profileId
         for update`,
        params,
        { wrappedConnection: connection }
      );
      if (!existing) {
        throw new Error('Failed to lock wave chat drop cooldown row');
      }
      const wavePolicy = await this.db.oneOrNull<{
        chat_slow_mode_cooldown_ms: number | null;
      }>(
        `select chat_slow_mode_cooldown_ms
         from ${legacyGetView(WAVES_TABLE)}
         where id = :waveId
         for update`,
        params,
        { wrappedConnection: connection }
      );
      if (!wavePolicy) {
        throw new Error(`Wave ${params.waveId} not found`);
      }
      const latestDrop = await this.db.oneOrNull<{
        latest_drop_timestamp: number | null;
      }>(
        `select created_at as latest_drop_timestamp
         from ${DROPS_TABLE}
         where wave_id = :waveId
           and author_id = :profileId
           and drop_type = :dropType
         order by created_at desc
         limit 1
         for update`,
        { ...params, dropType: DropType.CHAT },
        { wrappedConnection: connection }
      );
      const policy = this.resolveWaveChatDropCooldownPolicy({
        chat_slow_mode_cooldown_ms: wavePolicy.chat_slow_mode_cooldown_ms,
        latest_drop_timestamp: latestDrop?.latest_drop_timestamp ?? null
      });
      const existingNextDropTimestamp = Number(existing.next_drop_timestamp);
      const blockedUntil = policy.nextDropTimestamp;
      let nextDropTimestamp: number;
      if (blockedUntil > params.now) {
        nextDropTimestamp = blockedUntil;
      } else if (policy.cooldownMs !== null && policy.cooldownMs > 0) {
        nextDropTimestamp = params.now + policy.cooldownMs;
      } else {
        nextDropTimestamp = 0;
      }
      if (existingNextDropTimestamp !== nextDropTimestamp) {
        await this.db.execute(
          `update ${WAVE_CHAT_DROP_COOLDOWNS_TABLE}
           set next_drop_timestamp = :nextDropTimestamp,
               updated_at = :now
           where wave_id = :waveId and profile_id = :profileId`,
          { ...params, nextDropTimestamp },
          { wrappedConnection: connection }
        );
      }
      if (blockedUntil > params.now) {
        return blockedUntil;
      }
      return null;
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async findById(
    wave_id: string,
    connection?: ConnectionWrapper<any>,
    forcePool?: DbPoolName
  ): Promise<WaveEntity | null> {
    return this.db
      .oneOrNull<RawWaveEntity>(
        `
        select * from ${legacyGetView(WAVES_TABLE)} where id = :wave_id`,
        { wave_id },
        { wrappedConnection: connection, forcePool }
      )
      .then((it) => (it ? this.parseWaveEntity(it) : null));
  }

  async deleteWave(waveId: string, ctx: RequestContext) {
    ctx.timer?.start('wavesApiDb->deleteWave');
    await this.db.execute(
      `delete from ${WAVES_TABLE} where id = :waveId`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('wavesApiDb->deleteWave');
  }

  async deleteWaveMetrics(waveId: string, ctx: RequestContext) {
    ctx.timer?.start('wavesApiDb->deleteWaveMetrics');
    await this.db.execute(
      `delete from ${WAVE_METRICS_TABLE} where wave_id = :waveId`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('wavesApiDb->deleteWaveMetrics');
  }

  async deleteDropPartsByWaveId(waveId: string, ctx: RequestContext) {
    ctx.timer?.start('wavesApiDb->deleteDropPartsByWaveId');
    await this.db.execute(
      `delete from ${DROPS_PARTS_TABLE} where wave_id = :waveId`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('wavesApiDb->deleteDropPartsByWaveId');
  }

  async deleteDropMentionsByWaveId(waveId: string, ctx: RequestContext) {
    ctx.timer?.start('wavesApiDb->deleteDropMentionsByWaveId');
    await this.db.execute(
      `delete from ${DROPS_MENTIONS_TABLE} where wave_id = :waveId`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('wavesApiDb->deleteDropMentionsByWaveId');
  }

  async deleteDropMentionedWavesByWaveId(waveId: string, ctx: RequestContext) {
    ctx.timer?.start('wavesApiDb->deleteDropMentionedWavesByWaveId');
    await this.db.execute(
      `delete from ${DROP_MENTIONED_WAVES_TABLE} where wave_id = :waveId`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('wavesApiDb->deleteDropMentionedWavesByWaveId');
  }

  public async deleteDropMediaByWaveId(waveId: string, ctx: RequestContext) {
    ctx.timer?.start('wavesApiDb->deleteDropMediaByWaveId');
    await this.db.execute(
      `delete from ${DROP_MEDIA_TABLE} where wave_id = :waveId`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('wavesApiDb->deleteDropMediaByWaveId');
  }

  public async deleteDropReferencedNftsByWaveId(
    waveId: string,
    ctx: RequestContext
  ) {
    ctx.timer?.start('wavesApiDb->deleteDropReferencedNftsByWaveId');
    await this.db.execute(
      `delete from ${DROP_REFERENCED_NFTS_TABLE} where wave_id = :waveId`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('wavesApiDb->deleteDropReferencedNftsByWaveId');
  }

  public async deleteDropMetadataByWaveId(waveId: string, ctx: RequestContext) {
    ctx.timer?.start('wavesApiDb->deleteDropMetadataByWaveId');
    await this.db.execute(
      `delete from ${DROP_METADATA_TABLE} where wave_id = :waveId`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('wavesApiDb->deleteDropMetadataByWaveId');
  }

  public async deleteDropNotificationsByWaveId(
    waveId: string,
    ctx: RequestContext
  ) {
    ctx.timer?.start('wavesApiDb->deleteDropNotificationsByWaveId');
    await new PushNotificationCancellationsDb(() => this.db).cancelAndDelete(
      'wave',
      [waveId],
      ctx
    );
    ctx.timer?.stop('wavesApiDb->deleteDropNotificationsByWaveId');
  }

  public async deleteDropFeedItemsByWaveId(
    waveId: string,
    ctx: RequestContext
  ) {
    ctx.timer?.start('wavesApiDb->deleteDropFeedItemsByWaveId');
    await this.db.execute(
      `delete from ${ACTIVITY_EVENTS_TABLE} where wave_id = :waveId`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('wavesApiDb->deleteDropFeedItemsByWaveId');
  }

  public async deleteDropSubscriptionsByWaveId(
    waveId: string,
    ctx: RequestContext
  ) {
    ctx.timer?.start('wavesApiDb->deleteDropSubscriptionsByWaveId');
    await this.db.execute(
      `delete from ${IDENTITY_SUBSCRIPTIONS_TABLE} where wave_id = :waveId`,
      { waveId, targetType: ActivityEventTargetType.DROP },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('wavesApiDb->deleteDropSubscriptionsByWaveId');
  }

  public async deleteDropEntitiesByWaveId(waveId: string, ctx: RequestContext) {
    ctx.timer?.start('wavesApiDb->deleteDropEntitiesByWaveId');
    await this.db.execute(
      `delete from ${DROPS_TABLE} where wave_id = :waveId`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('wavesApiDb->deleteDropEntitiesByWaveId');
  }

  async updateVisibilityInFeedEntities(
    param: {
      waveId: string;
      newVisibilityGroupId: string | null;
    },
    ctx: RequestContext
  ) {
    ctx.timer?.start('wavesApiDb->updateVisibilityInFeedEntities');
    await this.db.execute(
      `update ${ACTIVITY_EVENTS_TABLE}
       set visibility_group_id = :newVisibilityGroupId
       where wave_id = :waveId`,
      param,
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('wavesApiDb->updateVisibilityInFeedEntities');
  }

  async updateVisibilityInNotifications(
    param: { waveId: string; newVisibilityGroupId: string | null },
    ctx: RequestContext
  ) {
    ctx.timer?.start('wavesApiDb->updateVisibilityInNotifications');
    await this.db.execute(
      `update ${IDENTITY_NOTIFICATIONS_TABLE}
       set visibility_group_id = :newVisibilityGroupId
       where wave_id = :waveId`,
      param,
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('wavesApiDb->updateVisibilityInNotifications');
  }

  async deleteDropRelations(waveId: string, ctx: RequestContext) {
    ctx.timer?.start('wavesApiDb->deleteDropRelations');
    await this.db.execute(
      `delete from ${DROP_RELATIONS_TABLE} where wave_id = :waveId`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop('wavesApiDb->deleteDropRelations');
  }

  async updateDescriptionDropId(
    param: {
      newDescriptionDropId: string;
      waveId: string;
    },
    connection: ConnectionWrapper<any>
  ) {
    await this.db.execute(
      `update ${WAVES_TABLE}
       set description_drop_id = :newDescriptionDropId
       where id = :waveId`,
      param,
      { wrappedConnection: connection }
    );
  }

  /**
   * Hot waves: public root waves with drops from at least
   * HOT_WAVE_MIN_AUTHORS authors since the cutoff, most drops first.
   *
   * Three steps, so the drops scan gets each wave id as a constant and reads
   * only the drops since the cutoff (a range on idx_drop_wave_created_at).
   * Joined to the waves in one statement, MySQL read every drop of every
   * public wave on each call (about 3.5 s in production in December 2026).
   */
  async findHotWaves(
    {
      cutoffTimestamp,
      limit,
      offset = 0,
      authenticated_user_id,
      exclude_followed
    }: {
      cutoffTimestamp: number;
      limit: number;
      offset?: number;
      authenticated_user_id: string | null;
      exclude_followed: boolean;
    },
    ctx: RequestContext = {}
  ): Promise<WaveEntity[]> {
    return await Timer.timed(
      ctx.timer,
      `${this.constructor.name}->findHotWaves`,
      async () => {
        const candidateIds = await this.findHotWaveCandidateIds(
          { cutoffTimestamp, authenticated_user_id, exclude_followed },
          ctx
        );
        const counts = await this.countHotWaveDropsSince(
          candidateIds,
          cutoffTimestamp,
          ctx
        );
        const pageIds = counts
          .filter((count) => count.authorCount >= HOT_WAVE_MIN_AUTHORS)
          .sort(
            (a, b) =>
              b.dropCount - a.dropCount || compareWaveIds(a.waveId, b.waveId)
          )
          .slice(offset, offset + limit)
          .map((count) => count.waveId);
        if (!pageIds.length) {
          return [];
        }
        const rows = await this.db.execute<RawWaveEntity>(
          `select w.* from ${legacyGetView(WAVES_TABLE)} w where w.id in (:waveIds)`,
          { waveIds: pageIds },
          ctx.connection ? { wrappedConnection: ctx.connection } : undefined
        );
        const wavesById = new Map(
          rows.map((row) => [row.id, this.parseWaveEntity(row)])
        );
        return pageIds.flatMap((id) => {
          const wave = wavesById.get(id);
          return wave ? [wave] : [];
        });
      }
    );
  }

  /**
   * The public root waves (not followed, with exclude_followed) whose
   * latest drop is at or after the cutoff. Every drop insert sets its
   * wave's latest_drop_timestamp to the insert time, and a deletion sets it
   * to the newest drop left, so every wave with a drop since the cutoff is
   * here. An API post writes it after its commit; if that write fails,
   * waveDropMetricsRefreshLoop recounts the wave within a minute, and a
   * rebuild recounts after it finishes. Until then the wave is not listed.
   */
  private async findHotWaveCandidateIds(
    {
      cutoffTimestamp,
      authenticated_user_id,
      exclude_followed
    }: {
      readonly cutoffTimestamp: number;
      readonly authenticated_user_id: string | null;
      readonly exclude_followed: boolean;
    },
    ctx: RequestContext
  ): Promise<string[]> {
    // visibility_group_id, chat_group_id and parent_wave_id are the same in
    // the base table and in its legacy GET view.
    const rows = await withoutLegacyCompetitionGetFacade(() =>
      this.db.execute<{ id: string }>(
        `select w.id
         from ${WAVE_METRICS_TABLE} wm
         join ${WAVES_TABLE} w on w.id = wm.wave_id
         ${
           exclude_followed
             ? `left join ${IDENTITY_SUBSCRIPTIONS_TABLE} f
                 on f.subscriber_id = :authenticated_user_id
                and f.target_id = w.id
                and f.target_type = :wave_target_type
                and f.target_action = :drop_created_action`
             : ``
         }
         where wm.latest_drop_timestamp >= :cutoffTimestamp
           and w.visibility_group_id is null
           and w.chat_group_id is null
           and w.parent_wave_id is null
           ${exclude_followed ? `and f.id is null` : ``}`,
        {
          cutoffTimestamp,
          authenticated_user_id,
          wave_target_type: ActivityEventTargetType.WAVE,
          drop_created_action: ActivityEventAction.DROP_CREATED
        },
        ctx.connection ? { wrappedConnection: ctx.connection } : undefined
      )
    );
    return rows.map((row) => row.id);
  }

  /**
   * Each listed wave with drops since the cutoff: its drop and distinct
   * author counts. Each statement lists its wave ids as constants beside
   * the cutoff, a range on idx_drop_wave_created_at per wave. One statement
   * at a time, on at most one pooled connection.
   */
  private async countHotWaveDropsSince(
    waveIds: string[],
    cutoffTimestamp: number,
    ctx: RequestContext
  ): Promise<{ waveId: string; dropCount: number; authorCount: number }[]> {
    const chunks = chunkSqlInListValues(
      waveIds,
      SQL_IN_LIST_CHUNK_BYTES,
      HOT_WAVE_COUNT_WAVES_PER_STATEMENT
    );
    const rows = await chunks.reduce<Promise<HotWaveCountRow[]>>(
      (previous, chunk) =>
        previous.then(async (counted) =>
          counted.concat(
            await withoutLegacyCompetitionGetFacade(() =>
              this.db.execute<HotWaveCountRow>(
                `select d.wave_id as wave_id,
                        count(*) as drop_count,
                        count(distinct d.author_id) as author_count
                 from ${DROPS_TABLE} d
                 where d.wave_id in (:waveIds)
                   and d.created_at >= :cutoffTimestamp
                 group by d.wave_id`,
                { waveIds: chunk, cutoffTimestamp },
                ctx.connection
                  ? { wrappedConnection: ctx.connection }
                  : undefined
              )
            )
          )
        ),
      Promise.resolve([])
    );
    return rows.map((row) => ({
      waveId: row.wave_id,
      dropCount: Number(row.drop_count),
      authorCount: Number(row.author_count)
    }));
  }

  public async findAllRootWaveIds(
    {
      identityId,
      eligibleGroups
    }: {
      readonly identityId: string | null;
      readonly eligibleGroups: string[];
    },
    ctx: RequestContext
  ): Promise<string[]> {
    // Include quiet waves without metrics and pinned waves. Capture every ID in
    // one query so activity cannot move a wave across a pagination boundary.
    const rows = await withoutLegacyCompetitionGetFacade(() =>
      this.db.execute<{ id: string }>(
        `select w.id from ${legacyGetView(WAVES_TABLE)} w
         left join ${WAVE_METRICS_TABLE} wm on wm.wave_id = w.id
         left join ${WAVE_READER_METRICS_TABLE} wrm
           on wrm.wave_id = w.id and wrm.reader_id = :identityId
         where w.parent_wave_id is null and w.is_direct_message = false
           and ${this.getWaveVisibilityFilter('w', eligibleGroups, 'eligibleGroups')}
         order by case when coalesce(wrm.muted, false) then 0
           else coalesce(wm.latest_drop_timestamp, 0) end desc, w.id desc`,
        { identityId, eligibleGroups },
        ctx.connection ? { wrappedConnection: ctx.connection } : undefined
      )
    );
    return rows.map((row) => row.id);
  }

  public async findJoinedRootWaveIds(
    {
      identityId,
      eligibleGroups,
      waveIds
    }: {
      readonly identityId: string;
      readonly eligibleGroups: string[];
      readonly waveIds?: string[];
    },
    ctx: RequestContext
  ): Promise<string[]> {
    if (waveIds?.length === 0) return [];
    const timerKey = `${this.constructor.name}->findJoinedRootWaveIds`;
    ctx.timer?.start(timerKey);
    try {
      // The root visibility check keeps the inlined list (its index range
      // drives the scan); the followed-subwave activity's two checks share
      // the groups once three inlined copies would reach the pinning size.
      const groups = await this.sharedViewerGroups(
        'jr_viewer_groups',
        eligibleGroups,
        { copies: 3, otherInlinedBytes: sqlInListBytes(waveIds ?? []) }
      );
      // Membership and activity use base wave data, not competition projections.
      const rows = await withoutLegacyCompetitionGetFacade(() =>
        this.db.execute<{ id: string }>(
          `with ${groups ? `${groups.cteSql},` : ''} ${this.getFollowedSubwaveActivityCte(
            {
              groupIds: eligibleGroups,
              identityParamName: 'identityId',
              eligibleGroupsParamName: 'eligibleGroups',
              groupSetSql: groups?.setSql
            }
          )}
          select w.id
          from ${legacyGetView(WAVES_TABLE)} w
          left join ${WAVE_METRICS_TABLE} wm on wm.wave_id = w.id
          left join ${WAVE_READER_METRICS_TABLE} wrm
            on wrm.wave_id = w.id and wrm.reader_id = :identityId
          left join followed_subwave_activity fsa on fsa.parent_wave_id = w.id
          where w.parent_wave_id is null and w.is_direct_message = false
            and ${this.getWaveVisibilityFilter('w', eligibleGroups, 'eligibleGroups')}
            ${waveIds ? 'and w.id in (:waveIds)' : ''}
            and (
              exists (
                select 1 from ${IDENTITY_SUBSCRIPTIONS_TABLE} f
                where f.subscriber_id = :identityId and f.target_id = w.id
                  and f.target_type = :wave_target_type
                  and f.target_action = :drop_created_action
              ) or fsa.parent_wave_id is not null
            )
          order by greatest(
            case when coalesce(wrm.muted, false) then 0
              else coalesce(wm.latest_drop_timestamp, 0) end,
            coalesce(fsa.latest_followed_subwave_activity_timestamp, 0)
          ) desc, w.id desc`,
          {
            identityId,
            eligibleGroups,
            waveIds,
            wave_target_type: ActivityEventTargetType.WAVE,
            drop_created_action: ActivityEventAction.DROP_CREATED,
            ...groups?.params
          },
          ctx.connection ? { wrappedConnection: ctx.connection } : undefined
        )
      );
      return rows.map((row) => row.id);
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async findRecentlyDroppedToWaves(param: {
    authenticated_user_id: string | null;
    only_waves_followed_by_authenticated_user: boolean;
    offset: number;
    limit: number;
    eligibleGroups: string[];
    direct_message?: boolean;
    pinned: ApiWavesPinFilter | null;
  }): Promise<WaveEntity[]> {
    if (
      param.pinned === ApiWavesPinFilter.Pinned &&
      !param.authenticated_user_id
    ) {
      return [];
    }
    const candidateResult =
      await this.findRecentlyDroppedToWavesFromCandidates(param);
    if (candidateResult !== null) {
      return candidateResult;
    }
    const useFollowedSubwaveActivity =
      !!param.authenticated_user_id &&
      param.only_waves_followed_by_authenticated_user;
    const effectivelyMuted = param.authenticated_user_id
      ? `(coalesce(wrm.muted, false) = true or ${this.getBlockedOneToOneDirectMessageExpression(
          'w',
          'authenticated_user_id'
        )})`
      : 'false';
    const rootSortExpr = param.authenticated_user_id
      ? `CASE WHEN ${effectivelyMuted} THEN 0 ELSE wm.latest_drop_timestamp END`
      : `wm.latest_drop_timestamp`;
    const sortExpr = useFollowedSubwaveActivity
      ? `GREATEST(${rootSortExpr}, COALESCE(fsa.latest_followed_subwave_activity_timestamp, 0))`
      : rootSortExpr;
    // The root visibility check keeps the inlined list (its index range
    // drives the scan); the followed-subwave activity's two checks share the
    // groups once three inlined copies would reach the pinning size.
    const groups = useFollowedSubwaveActivity
      ? await this.sharedViewerGroups(
          'ov_viewer_groups',
          param.eligibleGroups,
          {
            copies: 3
          }
        )
      : undefined;
    const viewerGroupsCteSql = groups ? `${groups.cteSql},` : ``;
    const followedSubwaveActivityCte = useFollowedSubwaveActivity
      ? `${this.getFollowedSubwaveActivityCte({
          groupIds: param.eligibleGroups,
          identityParamName: 'authenticated_user_id',
          eligibleGroupsParamName: 'eligibleGroups',
          groupSetSql: groups?.setSql
        })},`
      : ``;
    const sql = `with ${viewerGroupsCteSql} ${followedSubwaveActivityCte} wids as (select w.id, ${sortExpr} as sort_val from ${legacyGetView(WAVES_TABLE)} w
    ${
      param.pinned === ApiWavesPinFilter.Pinned && param.authenticated_user_id
        ? ` join ${PINNED_WAVES_TABLE} pw on pw.wave_id = w.id and pw.profile_id = :authenticated_user_id `
        : ``
    }
   ${
     param.pinned === ApiWavesPinFilter.NotPinned && param.authenticated_user_id
       ? ` left join ${PINNED_WAVES_TABLE} pw on pw.wave_id = w.id and pw.profile_id = :authenticated_user_id `
       : ``
   }
    ${
      param.only_waves_followed_by_authenticated_user
        ? `left join ${IDENTITY_SUBSCRIPTIONS_TABLE} f
             on f.subscriber_id = :authenticated_user_id
            and f.target_type = :wave_target_type
            and f.target_action = :drop_created_action
            and f.target_id = w.id`
        : ``
    }
    ${
      useFollowedSubwaveActivity
        ? `left join followed_subwave_activity fsa on fsa.parent_wave_id = w.id`
        : ``
    }
    join ${WAVE_METRICS_TABLE} wm on wm.wave_id = w.id 
    ${
      param.authenticated_user_id
        ? `left join ${WAVE_READER_METRICS_TABLE} wrm on wrm.wave_id = w.id and wrm.reader_id = :authenticated_user_id`
        : ``
    }
     where
     ${param.pinned === ApiWavesPinFilter.NotPinned && param.authenticated_user_id ? ` pw.profile_id is null and ` : ``}
    ${
      param.only_waves_followed_by_authenticated_user
        ? `(${useFollowedSubwaveActivity ? `f.id is not null or fsa.parent_wave_id is not null` : `f.id is not null`}) and`
        : ``
    }
     ${
       param.direct_message !== undefined
         ? ` w.is_direct_message = :direct_message and `
         : ``
     }
     w.parent_wave_id is null and
     (w.visibility_group_id is null ${
       param.eligibleGroups.length
         ? `or w.visibility_group_id in (:eligibleGroups)`
         : ``
     }) order by sort_val desc, w.id desc limit :limit offset :offset) select w.* from ${legacyGetView(WAVES_TABLE)} w join wids on w.id = wids.id order by wids.sort_val desc, w.id desc`;
    return this.db
      .execute<
        Omit<
          WaveEntity,
          | 'participation_required_media'
          | 'participation_required_metadata'
          | 'decisions_strategy'
        > & {
          participation_required_media: string;
          participation_required_metadata: string;
          decisions_strategy: string;
        }
      >(sql, {
        ...param,
        wave_target_type: ActivityEventTargetType.WAVE,
        drop_created_action: ActivityEventAction.DROP_CREATED,
        ...groups?.params
      })
      .then((res) =>
        res.map((it) => ({
          ...it,
          participation_required_media: JSON.parse(
            it.participation_required_media
          ),
          participation_required_metadata: JSON.parse(
            it.participation_required_metadata
          ),
          decisions_strategy: it.decisions_strategy
            ? JSON.parse(it.decisions_strategy)
            : null
        }))
      );
  }

  async findScoredRecentlyDroppedToWaves(param: {
    authenticated_user_id: string | null;
    only_waves_followed_by_authenticated_user: boolean;
    offset: number;
    limit: number;
    eligibleGroups: string[];
    direct_message?: boolean;
    pinned: ApiWavesPinFilter | null;
    score_sort: ApiWaveScoreSort;
    exclude_followed: boolean;
    min_visibility_score?: number;
    min_quality_score?: number;
    min_hotness_score?: number;
    min_rep_sort_score?: number;
    visibility_tier?: ApiWaveVisibilityTier;
  }): Promise<WaveEntity[]> {
    if (
      param.only_waves_followed_by_authenticated_user &&
      param.exclude_followed
    ) {
      throw new Error(
        'Cannot request followed-only waves and exclude-followed waves together'
      );
    }
    if (
      param.pinned === ApiWavesPinFilter.Pinned &&
      !param.authenticated_user_id
    ) {
      return [];
    }
    const candidateResult =
      await this.findScoredRecentlyDroppedToWavesFromCandidates(param);
    if (candidateResult !== null) {
      return candidateResult;
    }
    const useFollowedSubwaveActivity =
      !!param.authenticated_user_id &&
      (param.only_waves_followed_by_authenticated_user ||
        param.exclude_followed);
    const effectivelyMuted = param.authenticated_user_id
      ? `(coalesce(wrm.muted, false) = true or ${this.getBlockedOneToOneDirectMessageExpression(
          'w',
          'authenticated_user_id'
        )})`
      : 'false';
    const applyMutedScoreFloor = (column: string) =>
      param.authenticated_user_id
        ? `CASE WHEN ${effectivelyMuted} THEN 0 ELSE ${column} END`
        : column;
    const scoreColumn = this.getWaveScoreSortColumn(param.score_sort);
    const tierRankExpr = param.authenticated_user_id
      ? `CASE WHEN ${effectivelyMuted} THEN 999 ELSE wm.wave_visibility_rank END`
      : `wm.wave_visibility_rank`;
    const scoreExpr = applyMutedScoreFloor(scoreColumn);
    const visibilityScoreExpr = applyMutedScoreFloor(
      `wm.wave_visibility_score`
    );
    const qualityScoreExpr = applyMutedScoreFloor(`wm.wave_quality_score`);
    const hotnessScoreExpr = applyMutedScoreFloor(`wm.wave_hotness_score`);
    const repSortScoreExpr = applyMutedScoreFloor(`wm.wave_rep_sort_score`);
    const visibilityTierExpr = param.authenticated_user_id
      ? `CASE WHEN ${effectivelyMuted} THEN NULL ELSE wm.wave_visibility_tier END`
      : `wm.wave_visibility_tier`;
    const latestActivityExpr =
      useFollowedSubwaveActivity &&
      param.only_waves_followed_by_authenticated_user
        ? `GREATEST(${applyMutedScoreFloor('wm.latest_drop_timestamp')}, COALESCE(fsa.latest_followed_subwave_activity_timestamp, 0))`
        : `wm.latest_drop_timestamp`;
    const filters = [
      param.min_visibility_score !== undefined
        ? `${visibilityScoreExpr} >= :min_visibility_score`
        : null,
      param.min_quality_score !== undefined
        ? `${qualityScoreExpr} >= :min_quality_score`
        : null,
      param.min_hotness_score !== undefined
        ? `${hotnessScoreExpr} >= :min_hotness_score`
        : null,
      param.min_rep_sort_score !== undefined
        ? `${repSortScoreExpr} >= :min_rep_sort_score`
        : null,
      param.visibility_tier !== undefined
        ? `${visibilityTierExpr} = :visibility_tier`
        : null
    ]
      .filter((it): it is string => !!it)
      .join(' and ');
    const scoreFilters = filters ? `and ${filters}` : ``;
    // The root visibility check keeps the inlined list (its index range
    // drives the scan); the followed-subwave activity's two checks share the
    // groups once three inlined copies would reach the pinning size.
    const groups = useFollowedSubwaveActivity
      ? await this.sharedViewerGroups(
          'ov_viewer_groups',
          param.eligibleGroups,
          {
            copies: 3,
            // This statement's own text runs about 2 KB past the 4 KB the
            // in-list budget leaves for it; keep a margin for optional filters.
            otherInlinedBytes: 3_000
          }
        )
      : undefined;
    const viewerGroupsCteSql = groups ? `${groups.cteSql},` : ``;
    const followedSubwaveActivityCte = useFollowedSubwaveActivity
      ? `${this.getFollowedSubwaveActivityCte({
          groupIds: param.eligibleGroups,
          identityParamName: 'authenticated_user_id',
          eligibleGroupsParamName: 'eligibleGroups',
          groupSetSql: groups?.setSql
        })},`
      : ``;
    const sql = `with ${viewerGroupsCteSql} ${followedSubwaveActivityCte} wids as (
      select
        w.id,
        ${tierRankExpr} as tier_rank,
        ${scoreExpr} as sort_val,
        ${latestActivityExpr} as latest_drop_timestamp
      from ${legacyGetView(WAVES_TABLE)} w
      ${
        param.pinned === ApiWavesPinFilter.Pinned && param.authenticated_user_id
          ? ` join ${PINNED_WAVES_TABLE} pw on pw.wave_id = w.id and pw.profile_id = :authenticated_user_id `
          : ``
      }
      ${
        param.pinned === ApiWavesPinFilter.NotPinned &&
        param.authenticated_user_id
          ? ` left join ${PINNED_WAVES_TABLE} pw on pw.wave_id = w.id and pw.profile_id = :authenticated_user_id `
          : ``
      }
      ${
        param.only_waves_followed_by_authenticated_user ||
        param.exclude_followed
          ? `left join ${IDENTITY_SUBSCRIPTIONS_TABLE} f
              on f.subscriber_id = :authenticated_user_id
             and f.target_id = w.id
             and f.target_type = :wave_target_type
             and f.target_action = :drop_created_action`
          : ``
      }
      ${
        useFollowedSubwaveActivity
          ? `left join followed_subwave_activity fsa on fsa.parent_wave_id = w.id`
          : ``
      }
      join ${WAVE_METRICS_TABLE} wm on wm.wave_id = w.id
      ${
        param.authenticated_user_id
          ? `left join ${WAVE_READER_METRICS_TABLE} wrm on wrm.wave_id = w.id and wrm.reader_id = :authenticated_user_id`
          : ``
      }
      where
        ${param.pinned === ApiWavesPinFilter.NotPinned && param.authenticated_user_id ? ` pw.profile_id is null and ` : ``}
        ${
          param.only_waves_followed_by_authenticated_user
            ? `(${useFollowedSubwaveActivity ? `f.id is not null or fsa.parent_wave_id is not null` : `f.id is not null`}) and`
            : ``
        }
        ${
          param.exclude_followed
            ? `f.id is null${useFollowedSubwaveActivity ? ` and fsa.parent_wave_id is null` : ``} and`
            : ``
        }
        ${
          param.direct_message !== undefined
            ? ` w.is_direct_message = :direct_message and `
            : ``
        }
        w.parent_wave_id is null
        and (w.visibility_group_id is null ${
          param.eligibleGroups.length
            ? `or w.visibility_group_id in (:eligibleGroups)`
            : ``
        })
        ${scoreFilters}
      order by tier_rank asc, sort_val desc, latest_drop_timestamp desc, w.id desc
      limit :limit offset :offset
    )
    select w.*
    from ${legacyGetView(WAVES_TABLE)} w
      join wids on w.id = wids.id
    order by wids.tier_rank asc, wids.sort_val desc, wids.latest_drop_timestamp desc, w.id desc`;
    return this.db
      .execute<RawWaveEntity>(sql, {
        ...param,
        wave_target_type: ActivityEventTargetType.WAVE,
        drop_created_action: ActivityEventAction.DROP_CREATED,
        ...groups?.params
      })
      .then((res) => res.map((it) => this.parseWaveEntity(it)));
  }

  async findIdentityParticipationDropsCountByWaveId(
    param: {
      identityId: string;
      waveIds: string[];
    },
    ctx: RequestContext
  ): Promise<Record<string, number>> {
    if (!param.waveIds.length) {
      return {};
    }
    ctx.timer?.start(
      `${this.constructor.name}->findIdentityParticipationDropsCountByWaveId`
    );
    const dbresult = await this.db.execute<{ wave_id: string; cnt: number }>(
      `select d.wave_id as wave_id, count(d.id) as cnt from ${DROPS_TABLE} d where d.wave_id in (:waveIds) and d.author_id = :identityId and d.drop_type = '${DropType.PARTICIPATORY}' group by 1`,
      param,
      { wrappedConnection: ctx.connection }
    );
    const result = dbresult.reduce(
      (acc, red) => ({ ...acc, [red.wave_id]: red.cnt }),
      {} as Record<string, number>
    );
    ctx.timer?.stop(
      `${this.constructor.name}->findIdentityParticipationDropsCountByWaveId`
    );
    return result;
  }

  public async findWaveByGroupId(groupId: string, ctx: RequestContext) {
    const result = await this.db.execute<WaveEntity>(
      `SELECT * FROM ${legacyGetView(WAVES_TABLE)} WHERE admin_group_id = :groupId OR chat_group_id = :groupId OR voting_group_id = :groupId OR participation_group_id = :groupId ORDER BY created_at DESC LIMIT 1`,
      { groupId },
      { wrappedConnection: ctx.connection }
    );
    return result.length ? result[0] : null;
  }

  public async findWavesUsingGroupId(
    groupId: string,
    ctx: RequestContext
  ): Promise<WaveEntity[]> {
    if (!ctx.connection) {
      throw new Error('findWavesUsingGroupId requires a connection');
    }
    const timerName = `${this.constructor.name}->findWavesUsingGroupId`;
    ctx.timer?.start(timerName);
    try {
      // Each branch uses its dedicated Wave group index. The outer lock is
      // acquired in Wave-id order and covers exactly the rows whose invariant
      // the group replacement must preserve. Wave updates lock one Wave and
      // only read group rows, so there is no reverse group-row lock dependency.
      return await this.db.execute<WaveEntity>(
        `select waves.*
           from ${legacyGetView(WAVES_TABLE)} waves
           join (
             select id from ${legacyGetView(WAVES_TABLE)} where visibility_group_id = :groupId
             union
             select id from ${legacyGetView(WAVES_TABLE)} where participation_group_id = :groupId
             union
             select id from ${legacyGetView(WAVES_TABLE)} where chat_group_id = :groupId
             union
             select id from ${legacyGetView(WAVES_TABLE)} where admin_group_id = :groupId
             union
             select id from ${legacyGetView(WAVES_TABLE)} where voting_group_id = :groupId
           ) referenced on referenced.id = waves.id
          order by waves.id
          for update`,
        { groupId },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerName);
    }
  }

  async getWavesPauses(
    waveIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, WaveDecisionPauseEntity[]>> {
    if (!waveIds.length) {
      return {};
    }
    const entities = await this.db.execute<WaveDecisionPauseEntity>(
      `select * from ${legacyGetView(WAVES_DECISION_PAUSES_TABLE)} where wave_id in (:waveIds)`,
      { waveIds },
      { wrappedConnection: ctx.connection }
    );
    return entities.reduce(
      (acc, it) => {
        if (!acc[it.wave_id]) {
          acc[it.wave_id] = [];
        }
        acc[it.wave_id].push(it);
        return acc;
      },
      {} as Record<string, WaveDecisionPauseEntity[]>
    );
  }

  async getWavePauses(
    waveId: string,
    ctx: RequestContext
  ): Promise<WaveDecisionPauseEntity[]> {
    return await this.db.execute<WaveDecisionPauseEntity>(
      `select * from ${legacyGetView(WAVES_DECISION_PAUSES_TABLE)} where wave_id = :waveId`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
  }

  async countWaveDecisionsByWaveIds(
    waveIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, number>> {
    if (!waveIds.length) {
      return {};
    }
    const timerLabel = `${this.constructor.name}->countWaveDecisionsByWaveIds`;
    ctx.timer?.start(timerLabel);
    const rows = await this.db.execute<{ wave_id: string; cnt: number }>(
      `select wave_id, count(*) as cnt from ${legacyGetView(WAVES_DECISIONS_TABLE)} where wave_id in (:waveIds) group by 1`,
      { waveIds },
      { wrappedConnection: ctx.connection }
    );
    const result = rows.reduce(
      (acc, row) => ({ ...acc, [row.wave_id]: row.cnt }),
      {} as Record<string, number>
    );
    ctx.timer?.stop(timerLabel);
    return result;
  }

  async deletePause(
    waveId: string,
    id: number,
    connection: ConnectionWrapper<any>
  ) {
    await this.db.execute(
      `delete p from ${COMPETITION_PAUSES_TABLE} p join ${COMPETITIONS_TABLE} c on c.id=p.competition_id where c.legacy_wave_id=:waveId and p.legacy_source_id=:id`,
      { waveId, id },
      { wrappedConnection: connection }
    );
  }

  async insertPause(
    param: {
      startTime: number;
      endTime: number;
      waveId: string;
      reason?: string;
    },
    connection: ConnectionWrapper<any>
  ) {
    const ctx = { connection };
    const owner = await competitionRepository.lockOriginalPrimary(
      param.waveId,
      ctx
    );
    if (!owner) throw new Error('Native primary competition not found');
    await competitionCommandRepository.pause(
      owner.id,
      param.startTime,
      param.endTime,
      param.reason ?? null,
      ctx
    );
  }

  async whichOfWavesArePinnedByGivenProfile(
    param: {
      waveIds: string[];
      profileId?: string | null;
    },
    ctx: RequestContext
  ): Promise<Set<string>> {
    if (!param.profileId || !param.waveIds.length) {
      return new Set<string>();
    }
    const results = await this.db.execute<{ wave_id: string }>(
      `select wave_id from ${PINNED_WAVES_TABLE} where profile_id = :profileId and wave_id in (:waveIds)`,
      param,
      { wrappedConnection: ctx.connection }
    );
    return new Set<string>(results.map((it) => it.wave_id));
  }

  async lockPinnedWaveProfile(profileId: string, ctx: RequestContext) {
    return this.db.oneOrNull<{ external_id: string }>(
      `select external_id from ${PROFILES_TABLE} where external_id = :profileId for update`,
      { profileId },
      { wrappedConnection: ctx.connection }
    );
  }

  async findPinnedWavePositions(profileId: string, ctx: RequestContext) {
    const timerKey = `${this.constructor.name}->findPinnedWavePositions`;
    ctx.timer?.start(timerKey);
    try {
      return await this.db.execute<PinnedWavePosition>(
        `select wave_id, position from ${PINNED_WAVES_TABLE}
         where profile_id = :profileId
         order by position is null, position, wave_id`,
        { profileId },
        { forcePool: DbPoolName.WRITE, wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }

  async findProfilesWithUnorderedPins(limit: number) {
    const rows = await this.db.execute<{ profile_id: string }>(
      `select distinct pins.profile_id from ${PINNED_WAVES_TABLE} pins
       join ${PROFILES_TABLE} p on p.external_id = pins.profile_id
       where pins.position is null
       order by pins.profile_id limit :limit`,
      { limit },
      { forcePool: DbPoolName.WRITE }
    );
    return rows.map((row) => row.profile_id);
  }

  // The caller holds the profile lock. Only pins without a saved position are seeded.
  async initializePinnedWavePositions(
    profileId: string,
    eligibleGroups: string[],
    ctx: RequestContext
  ) {
    const pins = await this.findPinnedWavePositions(profileId, ctx);
    const unorderedIds = pins
      .filter((pin) => pin.position === null)
      .map((pin) => pin.wave_id);
    if (!unorderedIds.length) {
      return pins;
    }

    const groups = await this.sharedViewerGroups(
      'pin_seed_viewer_groups',
      eligibleGroups
    );
    const activity = await this.db.execute<{ wave_id: string }>(
      `with ${groups ? `${groups.cteSql}, ` : ''} followed_subwave_activity as (
         ${this.getFollowedSubwaveActivitySelect({
           groupIds: eligibleGroups,
           identityParamName: 'profileId',
           eligibleGroupsParamName: 'eligibleGroups',
           parentWaveIdsParamName: 'unorderedIds',
           groupSetSql: groups?.setSql
         })}
       )
       select pins.wave_id
       from ${PINNED_WAVES_TABLE} pins
       left join ${WAVE_METRICS_TABLE} wm on wm.wave_id = pins.wave_id
       left join ${WAVE_READER_METRICS_TABLE} reader
         on reader.wave_id = pins.wave_id and reader.reader_id = pins.profile_id
       left join followed_subwave_activity child on child.parent_wave_id = pins.wave_id
       where pins.profile_id = :profileId and pins.wave_id in (:unorderedIds)
       order by coalesce(reader.muted, false),
         greatest(coalesce(wm.latest_drop_timestamp, 0),
                  coalesce(child.latest_followed_subwave_activity_timestamp, 0)) desc,
         pins.wave_id desc`,
      {
        profileId,
        unorderedIds,
        eligibleGroups,
        wave_target_type: ActivityEventTargetType.WAVE,
        drop_created_action: ActivityEventAction.DROP_CREATED,
        ...groups?.params
      },
      { wrappedConnection: ctx.connection }
    );
    // The pin is the driving row, so missing waves or metrics still get a position.
    if (activity.length !== unorderedIds.length) {
      throw new Error(
        'Pinned wave position seed did not cover every unordered pin'
      );
    }
    const positioned = pins.filter((pin) => pin.position !== null);
    const lastPosition = positioned.at(-1)?.position ?? 0;
    const seeded = activity.map(({ wave_id }, index) => ({
      wave_id,
      position: lastPosition + index + 1
    }));
    await this.updatePinnedWavePositions(profileId, seeded, ctx);
    return [...positioned, ...seeded];
  }

  async updatePinnedWavePositions(
    profileId: string,
    positions: readonly PinnedWavePosition[],
    ctx: RequestContext
  ) {
    if (!positions.length) {
      return;
    }
    await this.db.bulkUpsert(
      PINNED_WAVES_TABLE,
      positions.map((pin) => ({ profile_id: profileId, ...pin })),
      ['profile_id', 'wave_id', 'position'],
      ['position'],
      ctx
    );
  }

  async insertPin(
    {
      waveId,
      profileId,
      eligibleGroups
    }: {
      waveId: string;
      profileId: string;
      eligibleGroups: string[];
    },
    ctx: RequestContext
  ) {
    if (!(await this.lockPinnedWaveProfile(profileId, ctx))) {
      throw new ForbiddenException('Please create a profile first');
    }
    const pins = await this.initializePinnedWavePositions(
      profileId,
      eligibleGroups,
      ctx
    );
    const position = (pins.at(-1)?.position ?? 0) + 1;
    await this.db.execute(
      `insert into ${PINNED_WAVES_TABLE} (wave_id, profile_id, position)
       values (:waveId, :profileId, :position)
       on duplicate key update wave_id = :waveId`,
      { waveId, profileId, position },
      { wrappedConnection: ctx.connection }
    );
  }

  async deletePin(
    { waveId, profileId }: { waveId: string; profileId: string },
    ctx: RequestContext
  ) {
    await this.lockPinnedWaveProfile(profileId, ctx);
    await this.db.execute(
      `delete from ${PINNED_WAVES_TABLE} where wave_id = :waveId and profile_id = :profileId`,
      { waveId, profileId },
      { wrappedConnection: ctx.connection }
    );
  }

  async getWavesOutcomes(
    waveIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, WaveOutcomeEntity[]>> {
    try {
      ctx.timer?.start(`${this.constructor.name}->getWaveOutcomes`);
      if (!waveIds.length) {
        return {};
      }
      const dbResult = await this.db.execute<WaveOutcomeEntity>(
        `select * from ${legacyGetView(WAVE_OUTCOMES_TABLE)} where wave_id in (:waveIds)`,
        { waveIds },
        { wrappedConnection: ctx.connection }
      );
      return dbResult.reduce(
        (acc, it) => {
          if (!acc[it.wave_id]) {
            acc[it.wave_id] = [];
          }
          acc[it.wave_id].push(it);
          return acc;
        },
        {} as Record<string, WaveOutcomeEntity[]>
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->getWaveOutcomes`);
    }
  }

  async getWavesOutcomesDistributionItems(
    waveIds: string[],
    ctx: RequestContext
  ): Promise<Record<string, WaveOutcomeDistributionItemEntity[]>> {
    try {
      ctx.timer?.start(
        `${this.constructor.name}->getWavesOutcomesDistributionItems`
      );
      if (!waveIds.length) {
        return {};
      }
      const dbResult = await this.db.execute<WaveOutcomeDistributionItemEntity>(
        `select * from ${legacyGetView(WAVE_OUTCOME_DISTRIBUTION_ITEMS_TABLE)} where wave_id in (:waveIds)`,
        { waveIds },
        { wrappedConnection: ctx.connection }
      );
      return dbResult.reduce(
        (acc, it) => {
          if (!acc[it.wave_id]) {
            acc[it.wave_id] = [];
          }
          acc[it.wave_id].push(it);
          return acc;
        },
        {} as Record<string, WaveOutcomeDistributionItemEntity[]>
      );
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->getWavesOutcomesDistributionItems`
      );
    }
  }

  async findOutcomes(
    param: {
      wave_id: string;
      limit: number;
      offset: number;
      order: 'ASC' | 'DESC';
    },
    ctx: RequestContext
  ): Promise<WaveOutcomeEntity[]> {
    try {
      ctx.timer?.start(`${this.constructor.name}->findOutcomes`);
      return this.db.execute<WaveOutcomeEntity>(
        `
        select * from ${legacyGetView(WAVE_OUTCOMES_TABLE)} where wave_id = :wave_id order by wave_outcome_position ${param.order} limit :limit offset :offset
      `,
        param,
        {
          wrappedConnection: ctx.connection
        }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->findOutcomes`);
    }
  }

  async countOutcomes(
    param: {
      wave_id: string;
    },
    ctx: RequestContext
  ): Promise<number> {
    try {
      ctx.timer?.start(`${this.constructor.name}->countOutcomes`);
      return this.db
        .oneOrNull<{ cnt: number }>(
          `
        select count(*) as cnt from ${legacyGetView(WAVE_OUTCOMES_TABLE)} where wave_id = :wave_id
      `,
          param,
          {
            wrappedConnection: ctx.connection
          }
        )
        .then((it) => it?.cnt ?? 0);
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->countOutcomes`);
    }
  }

  async findOutcomeDistributionItems(
    param: {
      wave_id: string;
      wave_outcome_position: number;
      limit: number;
      offset: number;
      order: 'ASC' | 'DESC';
    },
    ctx: RequestContext
  ): Promise<WaveOutcomeDistributionItemEntity[]> {
    try {
      ctx.timer?.start(
        `${this.constructor.name}->findOutcomeDistributionItems`
      );
      return this.db.execute<WaveOutcomeDistributionItemEntity>(
        `
        select * from ${legacyGetView(WAVE_OUTCOME_DISTRIBUTION_ITEMS_TABLE)} where wave_id = :wave_id and wave_outcome_position = :wave_outcome_position order by wave_outcome_distribution_item_position ${param.order} limit :limit offset :offset
      `,
        param,
        {
          wrappedConnection: ctx.connection
        }
      );
    } finally {
      ctx.timer?.stop(`${this.constructor.name}->findOutcomeDistributionItems`);
    }
  }

  async countOutcomeDistributionItems(
    param: {
      wave_id: string;
      wave_outcome_position: number;
    },
    ctx: RequestContext
  ): Promise<number> {
    try {
      ctx.timer?.start(
        `${this.constructor.name}->countOutcomeDistributionItems`
      );
      return this.db
        .oneOrNull<{ cnt: number }>(
          `
        select count(*) as cnt from ${legacyGetView(WAVE_OUTCOME_DISTRIBUTION_ITEMS_TABLE)} where wave_id = :wave_id and wave_outcome_position = :wave_outcome_position
      `,
          param,
          {
            wrappedConnection: ctx.connection
          }
        )
        .then((it) => it?.cnt ?? 0);
    } finally {
      ctx.timer?.stop(
        `${this.constructor.name}->countOutcomeDistributionItems`
      );
    }
  }

  async findWaveReaderMetricsByWaveIds(
    params: { readerId: string; waveIds: string[] },
    { connection, timer }: RequestContext
  ): Promise<Record<string, WaveReaderMetricEntity>> {
    if (!params.waveIds.length) {
      return {};
    }
    timer?.start('wavesApiDb->findWaveReaderMetricsByWaveIds');
    const [result, effectivelyMutedWaveIds] = await Promise.all([
      this.db.execute<WaveReaderMetricEntity>(
        `select * from ${WAVE_READER_METRICS_TABLE} where wave_id in (:waveIds) and reader_id = :readerId`,
        params,
        { wrappedConnection: connection }
      ),
      this.findMutedCandidateWaveIds({
        authenticated_user_id: params.readerId,
        waveIds: params.waveIds,
        connection
      })
    ]);
    const metricsByWaveId = result
      .map((metric) => ({
        ...metric,
        muted: metric.muted || effectivelyMutedWaveIds.has(metric.wave_id)
      }))
      .reduce(
        (acc, metric) => {
          acc[metric.wave_id] = metric;
          return acc;
        },
        {} as Record<string, WaveReaderMetricEntity>
      );
    const resultByWaveId = params.waveIds.reduce(
      (acc, waveId) => {
        acc[waveId] = metricsByWaveId[waveId] ?? {
          wave_id: waveId,
          reader_id: params.readerId,
          latest_read_timestamp: 0,
          latest_read_serial_no: null,
          unread_state_version: 0,
          muted: effectivelyMutedWaveIds.has(waveId)
        };
        return acc;
      },
      {} as Record<string, WaveReaderMetricEntity>
    );
    timer?.stop('wavesApiDb->findWaveReaderMetricsByWaveIds');
    return resultByWaveId;
  }

  async updateWaveReaderMetricLatestReadTimestamp(
    waveId: string,
    readerId: string,
    ctx: RequestContext
  ) {
    ctx.timer?.start(
      `${this.constructor.name}->updateWaveReaderMetricLatestReadTimestamp`
    );
    const now = Time.now().toMillis();
    await this.db.execute(
      `insert into ${WAVE_READER_METRICS_TABLE} (wave_id, reader_id, latest_read_timestamp)
       values (:waveId, :readerId, :now)
       on duplicate key update latest_read_timestamp = :now`,
      { waveId, readerId, now },
      { wrappedConnection: ctx.connection }
    );
    await this.invalidateUnreadForReaderWaveAfterCommit(readerId, waveId, ctx);
    ctx.timer?.stop(
      `${this.constructor.name}->updateWaveReaderMetricLatestReadTimestamp`
    );
  }

  async markDirectMessageReadThroughSerial(
    param: {
      waveId: string;
      readerId: string;
      readThroughSerialNo?: number;
    },
    ctx: RequestContext
  ): Promise<void> {
    return withWebSocketMutation(this.db, ctx, async (ctx) => {
      const mutationResult = await (async () => {
        const timerLabel = `${this.constructor.name}->markDirectMessageReadThroughSerial`;
        ctx.timer?.start(timerLabel);
        try {
          const serialLimit = Math.max(
            0,
            Math.floor(param.readThroughSerialNo ?? Number.MAX_SAFE_INTEGER)
          );
          const targetDrop = await this.db.oneOrNull<{
            serial_no: number | string;
            created_at: number | string;
          }>(
            `select serial_no, created_at
         from ${DROPS_TABLE}
         where wave_id = :waveId
           and serial_no <= :serialLimit
         order by serial_no desc
         limit 1`,
            { waveId: param.waveId, serialLimit },
            {
              wrappedConnection: ctx.connection,
              forcePool: DbPoolName.WRITE
            }
          );
          if (!targetDrop) {
            return;
          }
          const latestReadSerialNo = Number(targetDrop.serial_no);
          const latestReadTimestamp = Number(targetDrop.created_at);
          await this.db.execute(
            `insert into ${WAVE_READER_METRICS_TABLE}
           (wave_id, reader_id, latest_read_timestamp, latest_read_serial_no, unread_state_version)
         values
           (:waveId, :readerId, :latestReadTimestamp, :latestReadSerialNo, 1)
         on duplicate key update
           unread_state_version = unread_state_version +
             if(
               :latestReadSerialNo > coalesce(
                 latest_read_serial_no,
                 (
                   select max(legacy_drop.serial_no)
                   from ${DROPS_TABLE} legacy_drop
                   where legacy_drop.wave_id = ${WAVE_READER_METRICS_TABLE}.wave_id
                     and legacy_drop.created_at <= ${WAVE_READER_METRICS_TABLE}.latest_read_timestamp
                 ),
                 0
               ),
               1,
               0
             ),
           latest_read_serial_no = greatest(
             coalesce(
               latest_read_serial_no,
               (
                 select max(legacy_drop.serial_no)
                 from ${DROPS_TABLE} legacy_drop
                 where legacy_drop.wave_id = ${WAVE_READER_METRICS_TABLE}.wave_id
                   and legacy_drop.created_at <= ${WAVE_READER_METRICS_TABLE}.latest_read_timestamp
               ),
               0
             ),
             :latestReadSerialNo
           ),
           latest_read_timestamp = greatest(latest_read_timestamp, :latestReadTimestamp)`,
            {
              waveId: param.waveId,
              readerId: param.readerId,
              latestReadTimestamp,
              latestReadSerialNo
            },
            {
              wrappedConnection: ctx.connection,
              forcePool: DbPoolName.WRITE
            }
          );
        } finally {
          ctx.timer?.stop(timerLabel);
        }
      })();
      await recordWebSocketEvent(
        { type: 'dm', profileIds: [param.readerId], waveId: param.waveId },
        ctx,
        this.db
      );
      await this.invalidateUnreadForReaderWaveAfterCommit(
        param.readerId,
        param.waveId,
        ctx
      );
      return mutationResult;
    });
  }

  /** The reader's stored watermark, read on the writer. */
  async findWaveReadWatermark(
    param: { waveId: string; readerId: string },
    ctx: RequestContext
  ): Promise<StoredWaveReadWatermark | null> {
    const row = await this.db.oneOrNull<{
      latest_read_timestamp: number | string;
      latest_read_serial_no: number | string | null;
      unread_state_version: number | string;
    }>(
      `select latest_read_timestamp, latest_read_serial_no, unread_state_version
       from ${WAVE_READER_METRICS_TABLE}
       where wave_id = :waveId and reader_id = :readerId`,
      param,
      ctx.connection
        ? { wrappedConnection: ctx.connection }
        : { forcePool: DbPoolName.WRITE }
    );
    if (!row) return null;
    return {
      latest_read_timestamp: Number(row.latest_read_timestamp),
      latest_read_serial_no:
        row.latest_read_serial_no === null
          ? null
          : Number(row.latest_read_serial_no),
      version: Number(row.unread_state_version)
    };
  }

  private async findLatestDropAtOrBelowSerial(
    param: { waveId: string; serialLimit: number },
    ctx: RequestContext
  ): Promise<{ serial_no: number; created_at: number } | null> {
    // Without a limit, read the tail of (wave_id, serial_no) directly.
    const limited = param.serialLimit < Number.MAX_SAFE_INTEGER;
    const row = await this.db.oneOrNull<{
      serial_no: number | string;
      created_at: number | string;
    }>(
      `select serial_no, created_at
       from ${DROPS_TABLE}
       where wave_id = :waveId
         ${limited ? 'and serial_no <= :serialLimit' : ''}
       order by serial_no desc
       limit 1`,
      param,
      ctx.connection
        ? { wrappedConnection: ctx.connection }
        : { forcePool: DbPoolName.WRITE }
    );
    return row
      ? { serial_no: Number(row.serial_no), created_at: Number(row.created_at) }
      : null;
  }

  /**
   * Marks an ordinary (non-DM) wave read through its latest drop, writing
   * only when that moves the watermark (waves plan 1.7). Unread counts for
   * these waves compare drop `created_at` with `latest_read_timestamp`, so the
   * timestamp keeps its existing meaning ("read at"); the serial and version
   * are kept alongside for READ_STATE.
   */
  async advanceWaveReadWatermark(
    param: { waveId: string; readerId: string },
    ctx: RequestContext
  ): Promise<WaveReadWatermarkChange> {
    const timerLabel = `${this.constructor.name}->advanceWaveReadWatermark`;
    ctx.timer?.start(timerLabel);
    try {
      const [latest, stored] = await Promise.all([
        this.findLatestDropAtOrBelowSerial(
          { waveId: param.waveId, serialLimit: Number.MAX_SAFE_INTEGER },
          ctx
        ),
        this.findWaveReadWatermark(param, ctx)
      ]);
      if (!latest || isWatermarkAtOrPast(stored, latest)) {
        return { changed: false, watermark: toReadWatermark(stored) };
      }
      const now = Time.currentMillis();
      // The version moves only when this write moves the watermark, so a
      // concurrent read that already advanced it leaves the version alone.
      // MySQL applies these assignments in order: the version is computed
      // from the stored values before they change.
      await this.db.execute(
        `insert into ${WAVE_READER_METRICS_TABLE}
           (wave_id, reader_id, latest_read_timestamp, latest_read_serial_no, unread_state_version)
         values
           (:waveId, :readerId, :now, :serialNo, 1)
         on duplicate key update
           unread_state_version = unread_state_version + if(
             coalesce(latest_read_serial_no, -1) < :serialNo
               or latest_read_timestamp < :latestCreatedAt,
             1,
             0
           ),
           latest_read_timestamp = greatest(latest_read_timestamp, :now),
           latest_read_serial_no = greatest(coalesce(latest_read_serial_no, 0), :serialNo)`,
        {
          ...param,
          now,
          serialNo: latest.serial_no,
          latestCreatedAt: latest.created_at
        },
        { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
      );
      await this.invalidateUnreadForReaderWaveAfterCommit(
        param.readerId,
        param.waveId,
        ctx
      );
      const after = await this.findWaveReadWatermark(param, ctx);
      return {
        changed: !!after && (!stored || after.version !== stored.version),
        watermark: toReadWatermark(after)
      };
    } finally {
      ctx.timer?.stop(timerLabel);
    }
  }

  /**
   * DM counterpart of advanceWaveReadWatermark: skips the write when the
   * stored watermark already covers the requested drop, otherwise runs the
   * existing monotonic read-through write.
   */
  async advanceDirectMessageReadWatermark(
    param: { waveId: string; readerId: string; readThroughSerialNo?: number },
    ctx: RequestContext
  ): Promise<WaveReadWatermarkChange> {
    const timerLabel = `${this.constructor.name}->advanceDirectMessageReadWatermark`;
    ctx.timer?.start(timerLabel);
    try {
      const serialLimit = Math.max(
        0,
        Math.floor(param.readThroughSerialNo ?? Number.MAX_SAFE_INTEGER)
      );
      const key = { waveId: param.waveId, readerId: param.readerId };
      const [target, stored] = await Promise.all([
        this.findLatestDropAtOrBelowSerial(
          { waveId: param.waveId, serialLimit },
          ctx
        ),
        this.findWaveReadWatermark(key, ctx)
      ]);
      if (!target || isWatermarkAtOrPast(stored, target)) {
        return { changed: false, watermark: toReadWatermark(stored) };
      }
      await this.markDirectMessageReadThroughSerial(param, ctx);
      const after = await this.findWaveReadWatermark(key, ctx);
      return {
        // A timestamp-only catch-up leaves DM unread counts as they were.
        changed:
          !!after &&
          (!stored ||
            after.version !== stored.version ||
            after.latest_read_serial_no !== stored.latest_read_serial_no),
        watermark: toReadWatermark(after)
      };
    } finally {
      ctx.timer?.stop(timerLabel);
    }
  }

  /**
   * Mark-unread for an ordinary wave: moves the watermark to just before the
   * drop and bumps the version, so READ_STATE can carry it to other devices.
   * This is an absolute set to that drop, as the legacy mark-unread was, not
   * a monotonic move: do not "fix" it to greatest()/least().
   */
  async setWaveReadWatermarkBeforeDrop(
    param: {
      waveId: string;
      readerId: string;
      dropSerialNo: number;
      dropCreatedAt: number;
    },
    ctx: RequestContext
  ): Promise<void> {
    await this.db.execute(
      `insert into ${WAVE_READER_METRICS_TABLE}
         (wave_id, reader_id, latest_read_timestamp, latest_read_serial_no, unread_state_version)
       values
         (:waveId, :readerId, :timestamp, :serialNo, 1)
       on duplicate key update
         latest_read_timestamp = :timestamp,
         latest_read_serial_no = :serialNo,
         unread_state_version = unread_state_version + 1`,
      {
        waveId: param.waveId,
        readerId: param.readerId,
        timestamp: param.dropCreatedAt - 1,
        serialNo: Math.max(0, Math.floor(param.dropSerialNo) - 1)
      },
      { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
    );
  }

  async recordDirectMessageUnreadDrop(
    param: {
      waveId: string;
      recipientIds: string[];
      dropSerialNo: number;
      dropCreatedAt: number;
    },
    ctx: RequestContext
  ): Promise<void> {
    return withWebSocketMutation(this.db, ctx, async (ctx) => {
      const mutationResult = await (async () => {
        const recipientIds = Array.from(new Set(param.recipientIds));
        if (!recipientIds.length) {
          return;
        }
        const timerLabel = `${this.constructor.name}->recordDirectMessageUnreadDrop`;
        ctx.timer?.start(timerLabel);
        try {
          const params: Record<string, string | number> = {
            waveId: param.waveId,
            // Preserve the legacy contract: a reader without metrics starts with
            // the event that creates their row, not the wave's full history.
            latestReadTimestamp: Math.max(0, param.dropCreatedAt - 1),
            latestReadSerialNo: Math.max(0, param.dropSerialNo - 1)
          };
          const values = recipientIds.map((recipientId, index) => {
            params[`recipientId${index}`] = recipientId;
            return `(:waveId, :recipientId${index}, :latestReadTimestamp, :latestReadSerialNo, 1)`;
          });
          await this.db.execute(
            `insert into ${WAVE_READER_METRICS_TABLE}
           (wave_id, reader_id, latest_read_timestamp, latest_read_serial_no, unread_state_version)
         values ${values.join(', ')}
         on duplicate key update
           unread_state_version = unread_state_version + 1`,
            params,
            { wrappedConnection: ctx.connection }
          );
          // New reader rows change who has a summary at all: one wave-wide bump.
          await this.invalidateUnreadForWaveAfterCommit(param.waveId, ctx);
        } finally {
          ctx.timer?.stop(timerLabel);
        }
      })();
      if (param.recipientIds.length)
        await recordWebSocketEvent(
          { type: 'dm', profileIds: param.recipientIds, waveId: param.waveId },
          ctx,
          this.db
        );
      return mutationResult;
    });
  }

  async setWaveReaderMetricLatestReadTimestamp(
    waveId: string,
    readerId: string,
    timestamp: number,
    ctx: RequestContext
  ) {
    ctx.timer?.start(
      `${this.constructor.name}->setWaveReaderMetricLatestReadTimestamp`
    );
    await this.db.execute(
      `insert into ${WAVE_READER_METRICS_TABLE} (wave_id, reader_id, latest_read_timestamp)
       values (:waveId, :readerId, :timestamp)
       on duplicate key update latest_read_timestamp = :timestamp`,
      { waveId, readerId, timestamp },
      { wrappedConnection: ctx.connection }
    );
    await this.invalidateUnreadForReaderWaveAfterCommit(readerId, waveId, ctx);
    ctx.timer?.stop(
      `${this.constructor.name}->setWaveReaderMetricLatestReadTimestamp`
    );
  }

  async setDirectMessageUnreadFromSerial(
    param: {
      waveId: string;
      readerId: string;
      firstUnreadSerialNo: number;
      latestReadTimestamp: number;
    },
    ctx: RequestContext
  ): Promise<void> {
    return withWebSocketMutation(this.db, ctx, async (ctx) => {
      const mutationResult = await (async () => {
        const timerLabel = `${this.constructor.name}->setDirectMessageUnreadFromSerial`;
        ctx.timer?.start(timerLabel);
        try {
          const latestReadSerialNo = Math.max(
            0,
            Math.floor(param.firstUnreadSerialNo) - 1
          );
          await this.db.execute(
            `insert into ${WAVE_READER_METRICS_TABLE}
           (wave_id, reader_id, latest_read_timestamp, latest_read_serial_no, unread_state_version)
         values
           (:waveId, :readerId, :latestReadTimestamp, :latestReadSerialNo, 1)
         on duplicate key update
           latest_read_timestamp = :latestReadTimestamp,
           latest_read_serial_no = :latestReadSerialNo,
           unread_state_version = unread_state_version + 1`,
            {
              waveId: param.waveId,
              readerId: param.readerId,
              latestReadTimestamp: param.latestReadTimestamp,
              latestReadSerialNo
            },
            {
              wrappedConnection: ctx.connection,
              forcePool: DbPoolName.WRITE
            }
          );
        } finally {
          ctx.timer?.stop(timerLabel);
        }
      })();
      await recordWebSocketEvent(
        { type: 'dm', profileIds: [param.readerId], waveId: param.waveId },
        ctx,
        this.db
      );
      await this.invalidateUnreadForReaderWaveAfterCommit(
        param.readerId,
        param.waveId,
        ctx
      );
      return mutationResult;
    });
  }

  async incrementDmUnreadStateVersionsForWaveReaders(
    param: { waveId: string; readerIds: string[] },
    ctx: RequestContext
  ): Promise<string[]> {
    return withWebSocketMutation(this.db, ctx, async (ctx) => {
      const mutationResult = await (async () => {
        const readerIds = Array.from(new Set(param.readerIds));
        if (!readerIds.length) {
          return [];
        }
        const timerLabel = `${this.constructor.name}->incrementDmUnreadStateVersionsForWaveReaders`;
        ctx.timer?.start(timerLabel);
        try {
          const readers = await this.db.execute<{ reader_id: string }>(
            `select r.reader_id
         from ${WAVE_READER_METRICS_TABLE} r
         join ${legacyGetView(WAVES_TABLE)} w
           on w.id = r.wave_id
          and w.is_direct_message = true
         where r.wave_id = :waveId
           and r.reader_id in (:readerIds)`,
            { waveId: param.waveId, readerIds },
            {
              wrappedConnection: ctx.connection,
              forcePool: DbPoolName.WRITE
            }
          );
          if (!readers.length) {
            return [];
          }
          await this.db.execute(
            `update ${WAVE_READER_METRICS_TABLE}
         set unread_state_version = unread_state_version + 1
         where wave_id = :waveId
           and reader_id in (:readerIds)`,
            { waveId: param.waveId, readerIds },
            {
              wrappedConnection: ctx.connection,
              forcePool: DbPoolName.WRITE
            }
          );
          return readers.map((reader) => reader.reader_id);
        } finally {
          ctx.timer?.stop(timerLabel);
        }
      })();
      if (mutationResult.length)
        await recordWebSocketEvent(
          { type: 'dm', profileIds: mutationResult, waveId: param.waveId },
          ctx,
          this.db
        );
      return mutationResult;
    });
  }

  async findDmWaveIdsForReaderWithDropsByAuthor(
    param: {
      readerId: string;
      authorId: string;
      eligibleGroups: string[];
      limit: number;
      afterWaveId?: string;
    },
    ctx: RequestContext
  ): Promise<string[]> {
    const rows = await this.db.execute<{ wave_id: string }>(
      `select r.wave_id
       from ${WAVE_READER_METRICS_TABLE} r
       join ${legacyGetView(WAVES_TABLE)} w
         on w.id = r.wave_id
        and w.is_direct_message = true
       left join ${legacyGetView(WAVES_TABLE)} parent
         on parent.id = w.parent_wave_id
       where r.reader_id = :readerId
         and r.wave_id > :afterWaveId
         and ${this.getWaveAndParentVisibilityFilter(
           'w',
           'parent',
           param.eligibleGroups,
           'eligibleGroups'
         )}
         and exists (
           select 1
           from ${DROPS_TABLE} d
           where d.wave_id = r.wave_id
             and d.author_id = :authorId
         )
       order by r.wave_id asc
       limit :limit`,
      { ...param, afterWaveId: param.afterWaveId ?? '' },
      {
        wrappedConnection: ctx.connection,
        forcePool: DbPoolName.WRITE
      }
    );
    return rows.map((row) => row.wave_id);
  }

  async incrementDmUnreadStateVersionsForReaderWaves(
    param: { readerId: string; waveIds: string[] },
    ctx: RequestContext
  ): Promise<void> {
    return withWebSocketMutation(this.db, ctx, async (ctx) => {
      const waveIds = Array.from(new Set(param.waveIds));
      if (!waveIds.length) return;
      await this.db.execute(
        `update ${WAVE_READER_METRICS_TABLE}
       set unread_state_version = unread_state_version + 1
       where reader_id = :readerId
         and wave_id in (:waveIds)`,
        { readerId: param.readerId, waveIds },
        {
          wrappedConnection: ctx.connection,
          forcePool: DbPoolName.WRITE
        }
      );
      await recordWebSocketEvents(
        waveIds.map((waveId) => ({
          type: 'dm',
          profileIds: [param.readerId],
          waveId
        })),
        ctx,
        this.db
      );
    });
  }

  async insertMissingWaveReaderMetrics(
    param: {
      waveId: string;
      readerIds: string[];
      latestReadTimestamp: number;
    },
    ctx: RequestContext
  ) {
    const readerIds = Array.from(new Set(param.readerIds));
    if (!readerIds.length) {
      return;
    }
    ctx.timer?.start(
      `${this.constructor.name}->insertMissingWaveReaderMetrics`
    );
    await this.db.bulkInsert(
      WAVE_READER_METRICS_TABLE,
      readerIds.map((readerId) => ({
        wave_id: param.waveId,
        reader_id: readerId,
        latest_read_timestamp: param.latestReadTimestamp
      })),
      ['wave_id', 'reader_id', 'latest_read_timestamp'],
      ctx,
      {
        connection: ctx.connection,
        ignoreDuplicates: true
      }
    );
    await this.invalidateUnreadForWaveAfterCommit(param.waveId, ctx);
    ctx.timer?.stop(`${this.constructor.name}->insertMissingWaveReaderMetrics`);
  }

  async findExistingWaveReaderMetricReaderIds(
    param: {
      waveId: string;
      readerIds: string[];
    },
    ctx: RequestContext
  ): Promise<string[]> {
    const readerIds = Array.from(new Set(param.readerIds));
    if (!readerIds.length) {
      return [];
    }
    ctx.timer?.start(
      `${this.constructor.name}->findExistingWaveReaderMetricReaderIds`
    );
    const result = await this.db.execute<{ reader_id: string }>(
      `select reader_id
       from ${WAVE_READER_METRICS_TABLE}
       where wave_id = :waveId
         and reader_id in (:readerIds)`,
      {
        waveId: param.waveId,
        readerIds
      },
      { wrappedConnection: ctx.connection }
    );
    ctx.timer?.stop(
      `${this.constructor.name}->findExistingWaveReaderMetricReaderIds`
    );
    return result.map((row) => row.reader_id);
  }

  async setWaveMuted(
    param: { waveId: string; readerId: string; muted: boolean },
    ctx: RequestContext
  ) {
    return withWebSocketMutation(this.db, ctx, async (ctx) => {
      const mutationResult = await (async () => {
        ctx.timer?.start(`${this.constructor.name}->setWaveMuted`);
        await this.db.execute(
          `insert into ${WAVE_READER_METRICS_TABLE}
         (wave_id, reader_id, muted, latest_read_timestamp, unread_state_version)
       values
         (:waveId, :readerId, :muted, ROUND(UNIX_TIMESTAMP(NOW(3)) * 1000), 1)
       on duplicate key update
         unread_state_version = unread_state_version + if(muted != :muted, 1, 0),
         muted = :muted`,
          param,
          { wrappedConnection: ctx.connection }
        );
        await this.invalidateUnreadForReaderWaveAfterCommit(
          param.readerId,
          param.waveId,
          ctx
        );
        ctx.timer?.stop(`${this.constructor.name}->setWaveMuted`);
      })();
      await recordWebSocketEvent(
        { type: 'dm', profileIds: [param.readerId], waveId: param.waveId },
        ctx,
        this.db
      );
      return mutationResult;
    });
  }

  /**
   * Unread summaries are cached per reader and wave (wave-unread-cache.ts).
   * Writes to their inputs bump a version once the transaction commits.
   */
  private async invalidateUnreadForReaderWaveAfterCommit(
    readerId: string,
    waveId: string,
    ctx: RequestContext
  ): Promise<void> {
    await invalidateWaveUnreadCacheForReaderWaveAfterCommit(
      { identityId: readerId, waveId },
      ctx.connection
    );
  }

  private async invalidateUnreadForWaveAfterCommit(
    waveId: string,
    ctx: RequestContext
  ): Promise<void> {
    await invalidateWaveUnreadCacheForWaveAfterCommit(waveId, ctx.connection);
  }

  async findIdentityUnreadDropsSummaryByWaveId(
    param: {
      identityId: string;
      waveIds: string[];
    },
    ctx: RequestContext
  ): Promise<Record<string, WaveUnreadSummary>> {
    if (!param.waveIds.length) {
      return {};
    }

    const timerLabel = `${this.constructor.name}->findIdentityUnreadDropsSummaryByWaveId`;
    ctx.timer?.start(timerLabel);
    try {
      if (ctx.connection) {
        // Inside a transaction the result can include uncommitted writes:
        // never read or fill the shared cache from it.
        return await this.queryIdentityUnreadDropsSummaries(
          param.identityId,
          param.waveIds,
          ctx.connection
        );
      }
      const {
        cachedByWaveId,
        uncachedWaveIds,
        cacheKeysByWaveId,
        versionedKeysByWaveId
      } = await readWaveUnreadSummaryCache(param.identityId, param.waveIds);
      if (!uncachedWaveIds.length) {
        return cachedByWaveId;
      }

      const dbSummariesByWaveId = await withInFlightWaveUnreadSummaryCacheMiss({
        identityId: param.identityId,
        waveIds: uncachedWaveIds,
        versionedKeysByWaveId,
        getValue: async () => {
          const summariesByWaveId =
            await this.queryIdentityUnreadDropsSummaries(
              param.identityId,
              uncachedWaveIds,
              undefined
            );
          await writeWaveUnreadSummaryCache({
            summariesByWaveId,
            cacheKeysByWaveId
          });
          return summariesByWaveId;
        }
      });

      return { ...cachedByWaveId, ...dbSummariesByWaveId };
    } finally {
      ctx.timer?.stop(timerLabel);
    }
  }

  private async queryIdentityUnreadDropsSummaries(
    identityId: string,
    waveIds: string[],
    connection: ConnectionWrapper<any> | undefined
  ): Promise<Record<string, WaveUnreadSummary>> {
    // Every input below has a cache invalidation (see wave-unread-cache.ts):
    // drops (insert/delete), reader metrics, identity mutes, profile blocks
    // and the wave's chat_replies_collapsed.
    const summariesByWaveId = waveIds.reduce(
      (acc, waveId) => {
        acc[waveId] = {
          unread_drops_count: 0,
          first_unread_drop_serial_no: null
        };
        return acc;
      },
      {} as Record<string, WaveUnreadSummary>
    );
    // Two steps, so each wave's read position reaches the drops scan as a
    // constant: MySQL then reads only the drops after it (a range on
    // idx_drop_wave_created_at). Joined to the reader rows in one statement,
    // it read every drop of every listed wave once two or more were listed.
    const readPositions = await this.findUnmutedWaveReadPositions(
      identityId,
      waveIds,
      connection
    );
    const statements: WaveReadPosition[][] = [];
    for (
      let start = 0;
      start < readPositions.length;
      start += UNREAD_COUNT_WAVES_PER_STATEMENT
    ) {
      statements.push(
        readPositions.slice(start, start + UNREAD_COUNT_WAVES_PER_STATEMENT)
      );
    }
    // One statement at a time, on the caller's transaction connection or on
    // at most one pooled connection at a time (each statement borrows its
    // own, so the two steps share no snapshot outside a transaction). The
    // overview reads run beside other queries on a 10-connection pool, and a
    // count statement for caught-up readers takes a few ms.
    const rows = await statements.reduce<Promise<WaveUnreadSummaryRow[]>>(
      (previous, positions) =>
        previous.then(async (counted) =>
          counted.concat(
            await this.countUnreadDropsAfterReadPositions(
              identityId,
              positions,
              connection
            )
          )
        ),
      Promise.resolve([])
    );
    for (const row of rows) {
      summariesByWaveId[row.wave_id] = {
        unread_drops_count: Number(row.unread_drops_count),
        first_unread_drop_serial_no: this.toNullableNumber(
          row.first_unread_drop_serial_no
        )
      };
    }
    return summariesByWaveId;
  }

  /**
   * The reader's position in each listed wave they have not muted. Reader
   * metrics are the unread baseline source of truth: without a reader row we
   * do not infer unread drops from old wave history.
   */
  private async findUnmutedWaveReadPositions(
    identityId: string,
    waveIds: string[],
    connection: ConnectionWrapper<any> | undefined
  ): Promise<WaveReadPosition[]> {
    const rows = await querySqlInListChunks(
      waveIds,
      (chunk) =>
        withoutLegacyCompetitionGetFacade(() =>
          this.db.execute<WaveReadPositionRow>(
            `
              SELECT r.wave_id AS wave_id,
                     r.latest_read_timestamp AS latest_read_timestamp,
                     w.chat_replies_collapsed AS chat_replies_collapsed
              FROM ${WAVE_READER_METRICS_TABLE} r
              JOIN ${legacyGetView(WAVES_TABLE)} w
                ON w.id = r.wave_id
              WHERE r.reader_id = :identityId
                AND r.wave_id IN (:waveIds)
                AND r.muted = false
            `,
            { identityId, waveIds: chunk },
            { wrappedConnection: connection }
          )
        ),
      { sequential: true }
    );
    return rows.map((row) => ({
      waveId: row.wave_id,
      latestReadTimestamp: Number(row.latest_read_timestamp),
      chatRepliesCollapsed: Boolean(Number(row.chat_replies_collapsed))
    }));
  }

  /**
   * One UNION ALL branch per wave, each with its wave id and read position
   * bound as constants, so each is a range scan from the read position on.
   * A branch always returns one row (a count of 0 when nothing is unread).
   */
  private async countUnreadDropsAfterReadPositions(
    identityId: string,
    readPositions: WaveReadPosition[],
    connection: ConnectionWrapper<any> | undefined
  ): Promise<WaveUnreadSummaryRow[]> {
    const params: Record<string, string | number> = { identityId };
    const branches = readPositions.map((position, index) => {
      params[`waveId${index}`] = position.waveId;
      params[`readAt${index}`] = position.latestReadTimestamp;
      // Collapsed replies live in threads, not the main feed.
      const replyFilter = position.chatRepliesCollapsed
        ? 'AND d.reply_to_drop_id IS NULL'
        : '';
      return `SELECT :waveId${index} AS wave_id, COUNT(*) AS unread_drops_count, MIN(d.serial_no) AS first_unread_drop_serial_no
  FROM ${DROPS_TABLE} d
  LEFT JOIN ${IDENTITY_MUTES_TABLE} im ON im.muter_id = :identityId AND im.muted_identity_id = d.author_id
  LEFT JOIN ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE} profile_block ON profile_block.blocker_profile_id = :identityId AND profile_block.blocked_profile_id = d.author_id
  WHERE d.wave_id = :waveId${index} AND d.created_at > :readAt${index}
  AND d.author_id != :identityId AND im.id IS NULL AND profile_block.id IS NULL ${replyFilter}`;
    });
    return await withoutLegacyCompetitionGetFacade(() =>
      this.db.execute<WaveUnreadSummaryRow>(
        branches.join('\nUNION ALL\n'),
        params,
        { wrappedConnection: connection }
      )
    );
  }

  async findIdentityUnreadDropsCountByWaveId(
    param: {
      identityId: string;
      waveIds: string[];
    },
    ctx: RequestContext
  ): Promise<Record<string, number>> {
    const summaries = await this.findIdentityUnreadDropsSummaryByWaveId(
      param,
      ctx
    );
    return Object.entries(summaries).reduce(
      (acc, [waveId, summary]) => {
        acc[waveId] = summary.unread_drops_count;
        return acc;
      },
      {} as Record<string, number>
    );
  }

  async findFirstUnreadDropSerialNoByWaveId(
    param: {
      identityId: string;
      waveIds: string[];
    },
    ctx: RequestContext
  ): Promise<Record<string, number | null>> {
    const summaries = await this.findIdentityUnreadDropsSummaryByWaveId(
      param,
      ctx
    );
    return Object.entries(summaries).reduce(
      (acc, [waveId, summary]) => {
        acc[waveId] = summary.first_unread_drop_serial_no;
        return acc;
      },
      {} as Record<string, number | null>
    );
  }

  async findDmUnreadConversationStates(
    param: {
      identityId: string;
      eligibleGroups?: string[];
      waveIds?: string[];
    },
    ctx: RequestContext,
    forcePool: DbPoolName = DbPoolName.READ
  ): Promise<ApiDmUnreadConversationState[]> {
    return await this.findDmUnreadConversationStatesForReaders(
      {
        identityIds: [param.identityId],
        eligibleGroups: param.eligibleGroups,
        waveIds: param.waveIds
      },
      ctx,
      forcePool
    );
  }

  async findDmUnreadConversationStatesForIdentities(
    param: {
      identityIds: string[];
      waveIds?: string[];
    },
    ctx: RequestContext,
    forcePool: DbPoolName = DbPoolName.READ
  ): Promise<ApiDmUnreadConversationState[]> {
    return await this.findDmUnreadConversationStatesForReaders(
      param,
      ctx,
      forcePool
    );
  }

  private async findDmUnreadConversationStatesForReaders(
    param: {
      identityIds: string[];
      eligibleGroups?: string[];
      waveIds?: string[];
    },
    ctx: RequestContext,
    forcePool: DbPoolName
  ): Promise<ApiDmUnreadConversationState[]> {
    const identityIds = Array.from(
      new Set(param.identityIds.filter((identityId) => !!identityId))
    );
    if (!identityIds.length) {
      return [];
    }
    const waveIds = param.waveIds
      ? Array.from(new Set(param.waveIds.filter((waveId) => !!waveId)))
      : undefined;
    if (waveIds?.length === 0) {
      return [];
    }
    const timerLabel = `${this.constructor.name}->findDmUnreadConversationStatesForReaders`;
    ctx.timer?.start(timerLabel);
    try {
      const waveFilter = waveIds ? 'and w.id in (:waveIds)' : '';
      const groups = await this.sharedViewerGroups(
        'dm_viewer_groups',
        param.eligibleGroups ?? [],
        {
          copies: 2,
          otherInlinedBytes:
            sqlInListBytes(identityIds) + sqlInListBytes(waveIds ?? [])
        }
      );
      const visibilityFilter = param.eligibleGroups
        ? `and ${this.getWaveAndParentVisibilityFilter(
            'w',
            'parent',
            param.eligibleGroups,
            'eligibleGroups',
            groups?.setSql
          )}`
        : '';
      // Reader state, visibility and drop ordering use only base-table fields.
      const rows = await withoutLegacyCompetitionGetFacade(() =>
        this.db.execute<DmUnreadConversationStateRow>(
          `with ${groups ? `${groups.cteSql},` : ''} dm_reader_state as (
           select r.wave_id,
                  r.reader_id,
                  r.muted,
                  r.unread_state_version,
                  coalesce(
                    r.latest_read_serial_no,
                    (
                      select max(legacy_drop.serial_no)
                      from ${DROPS_TABLE} legacy_drop
                      where legacy_drop.wave_id = r.wave_id
                        and legacy_drop.created_at <= r.latest_read_timestamp
                    ),
                    0
                  ) as latest_read_serial_no
           from ${WAVE_READER_METRICS_TABLE} r
           join ${legacyGetView(WAVES_TABLE)} w
             on w.id = r.wave_id
            and w.is_direct_message = true
           left join ${legacyGetView(WAVES_TABLE)} parent
             on parent.id = w.parent_wave_id
           where r.reader_id in (:identityIds)
             ${waveFilter}
             ${visibilityFilter}
         )
         select state.reader_id,
                state.wave_id,
                sum(
                  case
                    when state.muted = false
                     and d.author_id != state.reader_id
                     and im.id is null
                     and profile_block.id is null
                     and d.serial_no > state.latest_read_serial_no
                    then 1
                    else 0
                  end
                ) as unread_count,
                min(
                  case
                    when state.muted = false
                     and d.author_id != state.reader_id
                     and im.id is null
                     and profile_block.id is null
                     and d.serial_no > state.latest_read_serial_no
                    then d.serial_no
                    else null
                  end
                ) as first_unread_drop_serial_no,
                coalesce(
                  (
                    select max(latest_drop.serial_no)
                    from ${DROPS_TABLE} latest_drop
                    where latest_drop.wave_id = state.wave_id
                  ),
                  0
                ) as latest_drop_serial_no,
                state.latest_read_serial_no,
                state.unread_state_version
         from dm_reader_state state
         left join ${DROPS_TABLE} d
           on d.wave_id = state.wave_id
          and d.serial_no > state.latest_read_serial_no
         left join ${IDENTITY_MUTES_TABLE} im
           on im.muter_id = state.reader_id
          and im.muted_identity_id = d.author_id
         left join ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE} profile_block
           on profile_block.blocker_profile_id = state.reader_id
          and profile_block.blocked_profile_id = d.author_id
         group by state.reader_id,
                  state.wave_id,
                  state.muted,
                  state.latest_read_serial_no,
                  state.unread_state_version`,
          {
            identityIds,
            eligibleGroups: param.eligibleGroups ?? [],
            waveIds: waveIds ?? [],
            ...groups?.params
          },
          {
            wrappedConnection: ctx.connection,
            forcePool
          }
        )
      );
      return rows.map((row) => ({
        profile_id: row.reader_id,
        wave_id: row.wave_id,
        unread_count: Number(row.unread_count),
        first_unread_drop_serial_no: this.toNullableNumber(
          row.first_unread_drop_serial_no
        ),
        latest_drop_serial_no: Number(row.latest_drop_serial_no ?? 0),
        latest_read_serial_no: Number(row.latest_read_serial_no),
        version: Number(row.unread_state_version)
      }));
    } finally {
      ctx.timer?.stop(timerLabel);
    }
  }

  async countIdentityUnreadDmDrops(
    param: {
      identityId: string;
      eligibleGroups: string[];
    },
    ctx: RequestContext
  ): Promise<number> {
    const timerLabel = `${this.constructor.name}->countIdentityUnreadDmDrops`;
    ctx.timer?.start(timerLabel);
    try {
      const row = await this.db.oneOrNull<UnreadDmDropsCountRow>(
        `
          SELECT COUNT(d.id) AS count
          FROM ${DROPS_TABLE} d
          JOIN ${WAVE_READER_METRICS_TABLE} r
            ON r.wave_id = d.wave_id
           AND r.reader_id = :identityId
          JOIN ${legacyGetView(WAVES_TABLE)} w
            ON w.id = d.wave_id
           AND w.is_direct_message = true
          LEFT JOIN ${IDENTITY_MUTES_TABLE} im
            ON im.muter_id = :identityId
           AND im.muted_identity_id = d.author_id
          LEFT JOIN ${CONTENT_MODERATION_PROFILE_BLOCKS_TABLE} profile_block
            ON profile_block.blocker_profile_id = :identityId
           AND profile_block.blocked_profile_id = d.author_id
          LEFT JOIN ${legacyGetView(WAVES_TABLE)} parent
            ON parent.id = w.parent_wave_id
          WHERE d.author_id != :identityId
            AND im.id IS NULL
            AND profile_block.id IS NULL
            AND d.created_at > COALESCE(r.latest_read_timestamp, 0)
            AND r.muted = false
            AND ${this.getWaveAndParentVisibilityFilter(
              'w',
              'parent',
              param.eligibleGroups,
              'eligibleGroups'
            )}
        `,
        { identityId: param.identityId, eligibleGroups: param.eligibleGroups },
        { wrappedConnection: ctx.connection }
      );
      return Number(row?.count ?? 0);
    } finally {
      ctx.timer?.stop(timerLabel);
    }
  }

  async deleteBoosts(waveId: string, ctx: RequestContext) {
    await this.db.execute(
      `DELETE FROM ${DROP_BOOSTS_TABLE} where wave_id = :waveId`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
  }
}

export interface InsertWaveEntity extends Omit<WaveEntity, 'serial_no'> {
  readonly serial_no: number | null;
  readonly is_direct_message: boolean;
  readonly voting_credit_nfts: readonly WaveVotingCreditNft[];
}

export interface SearchWavesParams {
  readonly author?: string;
  readonly name?: string;
  readonly limit: number;
  readonly offset?: number;
  readonly serial_no_less_than?: number;
  readonly group_id?: string;
  readonly direct_message?: boolean;
}

export const wavesApiDb = new WavesApiDb(dbSupplier);
