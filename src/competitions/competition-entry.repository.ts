import { assembleLegacyDropContent } from '@/competitions/competition-entry-content-source';
import { anonymousCompetitionEntrySql } from '@/competitions/competition-anonymity';
import {
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE,
  COMPETITION_VOTES_TABLE,
  COMPETITION_VOTE_HISTORY_TABLE,
  COMPETITION_SCORE_HISTORY_TABLE,
  COMPETITION_SCORE_RESETS_TABLE,
  COMPETITION_ENTRY_RUNTIME_TABLE,
  CONTENT_MODERATION_ITEMS_TABLE,
  COMPETITION_LEADERBOARD_ENTRIES_TABLE,
  COMPETITIONS_TABLE,
  COMPETITION_OUTBOX_TABLE,
  DROPS_TABLE,
  DROPS_PARTS_TABLE,
  DROP_MEDIA_TABLE,
  DROP_METADATA_TABLE,
  DROP_REFERENCED_NFTS_TABLE,
  DROPS_MENTIONS_TABLE,
  DROP_MENTIONED_WAVES_TABLE,
  DROP_ATTACHMENTS_TABLE,
  DROP_MENTIONED_GROUPS_TABLE
} from '@/constants';
import { CompetitionEntry } from '@/competitions/competition.types';
import { CompetitionEntryStatus } from '@/entities/ICompetition';
import { DropEntity, DropPartEntity, DropMediaEntity } from '@/entities/IDrop';
import { CreateOrUpdateDropModel } from '@/drops/create-or-update-drop.model';
import { RequestContext } from '@/request.context';
import { dbSupplier, LazyDbAccessCompatibleService } from '@/sql-executor';
import { competitionConflict } from '@/competitions/competition-command.repository';
import { moderationFingerprint } from '@/content-moderation/moderation-review.types';
import { withoutLegacyCompetitionGetFacade } from '@/competitions/legacy-competition-get-facade';
import { DbPoolName } from '@/db-query.options';
import { COMPETITION_OUTBOX_CREATED_ENTRY_INDEX } from '@/entities/ICompetitionRuntime';
import { Time } from '@/time';
import { Logger } from '@/logging';

export type CompetitionEntryContent = Pick<
  CreateOrUpdateDropModel,
  | 'wave_id'
  | 'title'
  | 'parts'
  | 'metadata'
  | 'referenced_nfts'
  | 'mentioned_waves'
  | 'mentioned_groups'
  | 'reply_to'
  | 'hide_link_preview'
> & { readonly mentioned_users: Array<{ handle: string; profile_id: string }> };
export type NativeDropEntry = CompetitionEntry & {
  readonly signed: boolean;
  readonly legacy_origin?: boolean;
};

/** How long a process waits before looking for a missing created-entry index again. */
export const CREATED_ENTRY_INDEX_RECHECK_MS = 60_000;

/**
 * An entry of a migrated (legacy) competition is legacy-origin unless the
 * outbox holds the event that created it natively. The two JSON comparisons
 * decide that. With the created-entry index, `event.created_entry_id=e.id`
 * comes first: MySQL then reads that one event through
 * (created_entry_id, competition_id) instead of decoding every outbox row of
 * the competition. created_entry_id is the event's competition_entry_id when
 * its event_type is COMPETITION_ENTRY_CREATED (the same comparison as below)
 * and NULL otherwise, so the extra equality matches every row the JSON
 * comparisons match, and those comparisons still decide. Both forms return
 * the same value.
 */
function legacyOriginSql(useCreatedEntryIndex: boolean): string {
  const createdEntryLookup = useCreatedEntryIndex
    ? 'event.created_entry_id=e.id and '
    : '';
  return `c.legacy_wave_id is not null and not exists(select 1 from ${COMPETITION_OUTBOX_TABLE} event where ${createdEntryLookup}event.competition_id=c.id and json_unquote(json_extract(event.event,'$.competition_entry_id'))=e.id and json_unquote(json_extract(event.event,'$.event_type'))='COMPETITION_ENTRY_CREATED')`;
}

export class CompetitionEntryRepository extends LazyDbAccessCompatibleService {
  private readonly logger = Logger.get(this.constructor.name);
  private createdEntryIndex = {
    usable: false,
    checkedAt: Number.NEGATIVE_INFINITY
  };

  /**
   * Whether the outbox's created-entry index is there to use. dbMigrationsLoop
   * adds the created_entry_id column and builds the index online; until both
   * exist (and the column compares with competition_entries.id without a
   * collation conflict), the origin check keeps its JSON-only form, so this
   * code can deploy before or after the migration. A usable index is
   * remembered for the process; a missing one is looked for again at most
   * once a minute, on the read pool, outside the caller's transaction. The
   * check only picks the faster form, so a failed check counts as "not
   * usable" and never fails the caller.
   */
  private async createdEntryIndexUsable(): Promise<boolean> {
    if (this.createdEntryIndex.usable) return true;
    const now = Time.currentMillis();
    if (now - this.createdEntryIndex.checkedAt < CREATED_ENTRY_INDEX_RECHECK_MS)
      return false;
    this.createdEntryIndex = { usable: false, checkedAt: now };
    try {
      const usable = await this.createdEntryIndexVisible();
      this.createdEntryIndex = { usable, checkedAt: now };
      // Once per process: shows when a running API starts using the index.
      if (usable)
        this.logger.info('competition_outbox_created_entry_index_in_use');
      return usable;
    } catch (error) {
      this.logger.warn('competition_outbox_created_entry_index_check_failed', {
        error: error instanceof Error ? error.message : String(error)
      });
      return false;
    }
  }

  private async createdEntryIndexVisible(): Promise<boolean> {
    const rows = await this.db.execute<{ usable: number }>(
      `select 1 as usable from information_schema.statistics s
       join information_schema.columns created on created.table_schema=s.table_schema and created.table_name=s.table_name and created.column_name=s.column_name
       join information_schema.columns entry on entry.table_schema=s.table_schema and entry.table_name=:entriesTable and entry.column_name='id'
       where s.table_schema=database() and s.table_name=:outboxTable and s.index_name=:index
         and s.seq_in_index=1 and s.column_name='created_entry_id' and s.is_visible='YES'
         and created.collation_name=entry.collation_name
       limit 1`,
      {
        entriesTable: COMPETITION_ENTRIES_TABLE,
        outboxTable: COMPETITION_OUTBOX_TABLE,
        index: COMPETITION_OUTBOX_CREATED_ENTRY_INDEX.name
      },
      { forcePool: DbPoolName.READ }
    );
    return rows.length > 0;
  }

  private async rows<T>(
    name: string,
    sql: string,
    params: Record<string, unknown>,
    ctx: RequestContext
  ): Promise<T[]> {
    const timer = `${this.constructor.name}->${name}`;
    ctx.timer?.start(timer);
    try {
      return await this.db.execute<T>(sql, params, {
        wrappedConnection: ctx.connection
      });
    } finally {
      ctx.timer?.stop(timer);
    }
  }

  public async findNominationCompetitionIds(
    profileIds: readonly string[],
    ctx: RequestContext
  ): Promise<string[]> {
    if (!profileIds.length) return [];
    const rows = await this.rows<{ id: string }>(
      'findNominationCompetitionIds',
      `select distinct c.id from ${COMPETITIONS_TABLE} c join ${COMPETITION_ENTRIES_TABLE} e on e.competition_id=c.id
       join ${DROP_METADATA_TABLE} metadata on metadata.drop_id=e.drop_id and metadata.data_key='identity'
       where json_unquote(json_extract(c.participation_config,'$.submission_type'))='IDENTITY'
         and e.status in ('ACTIVE','WINNER') and metadata.data_value in (:profileIds) order by c.id`,
      { profileIds },
      ctx
    );
    return rows.map((row) => row.id);
  }

  public async rewriteNominationProfile(
    competitionId: string,
    source: string,
    target: string,
    ctx: RequestContext
  ): Promise<void> {
    await this.rows(
      'rewriteNominationProfile',
      `update ${DROP_METADATA_TABLE} metadata join ${COMPETITION_ENTRIES_TABLE} e on e.drop_id=metadata.drop_id
       set metadata.data_value=:target where e.competition_id=:competitionId and e.status='ACTIVE'
       and metadata.data_key='identity' and metadata.data_value=:source`,
      { competitionId, source, target },
      ctx
    );
  }

  public async listNominations(
    competitionId: string,
    profileId: string,
    ctx: RequestContext
  ): Promise<
    Array<{
      drop_id: string;
      author_id: string;
      wave_id: string;
      nominated_profile_id: string;
      created_at: number;
      serial_no: number;
      has_won: boolean;
    }>
  > {
    const rows = await this.rows<{
      drop_id: string;
      author_id: string;
      wave_id: string;
      nominated_profile_id: string;
      created_at: number;
      serial_no: number;
      has_won: boolean;
    }>(
      'listNominations',
      `select e.drop_id,e.submitter_id as author_id,e.wave_id,metadata.data_value as nominated_profile_id,e.submitted_at as created_at,d.serial_no,e.status='WINNER' as has_won
       from ${COMPETITION_ENTRIES_TABLE} e join ${DROPS_TABLE} d on d.id=e.drop_id
       join ${DROP_METADATA_TABLE} metadata on metadata.drop_id=e.drop_id and metadata.data_key='identity'
       where e.competition_id=:competitionId and e.status in ('ACTIVE','WINNER') and metadata.data_value=:profileId
       order by e.submitted_at,d.serial_no,e.id`,
      { competitionId, profileId },
      ctx
    );
    return rows.map((row) => ({
      ...row,
      created_at: Number(row.created_at),
      serial_no: Number(row.serial_no),
      has_won: Boolean(row.has_won)
    }));
  }

  public async nominationTallies(
    dropIds: readonly string[],
    ctx: RequestContext
  ): Promise<
    Record<string, { tally: number; total_number_of_voters: number }>
  > {
    if (!dropIds.length) return {};
    const rows = await this.rows<{
      drop_id: string;
      tally: number;
      total_number_of_voters: number;
    }>(
      'nominationTallies',
      `select e.drop_id,sum(v.value) as tally,count(distinct v.voter_profile_id) as total_number_of_voters
       from ${COMPETITION_ENTRIES_TABLE} e join ${COMPETITION_VOTES_TABLE} v on v.competition_id=e.competition_id and v.entry_id=e.id
       where e.drop_id in (:dropIds) and e.status='ACTIVE' and v.value<>0 group by e.drop_id`,
      { dropIds },
      ctx
    );
    return Object.fromEntries(
      dropIds.map((dropId) => {
        const row = rows.find((item) => item.drop_id === dropId);
        return [
          dropId,
          {
            tally: Number(row?.tally ?? 0),
            total_number_of_voters: Number(row?.total_number_of_voters ?? 0)
          }
        ];
      })
    );
  }

  public async findDropEntries(
    dropId: string,
    ctx: RequestContext
  ): Promise<NativeDropEntry[]> {
    return this.findEntries(dropId, false, ctx);
  }

  private async findEntries(
    dropId: string,
    currentRead: boolean,
    ctx: RequestContext
  ): Promise<NativeDropEntry[]> {
    const legacyOrigin = legacyOriginSql(await this.createdEntryIndexUsable());
    const rows = await withoutLegacyCompetitionGetFacade(() =>
      this.rows<NativeDropEntry>(
        'findDropEntries',
        `select e.*, ${legacyOrigin} as legacy_origin, exists(select 1 from ${COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE} v where v.entry_id=e.id and v.signature is not null) as signed
       from ${COMPETITION_ENTRIES_TABLE} e join ${COMPETITIONS_TABLE} c on c.id=e.competition_id
       where e.drop_id=:dropId order by e.competition_id,e.id${currentRead ? ' for update' : ''}`,
        { dropId },
        ctx
      )
    );
    return rows.map((row) => ({
      ...row,
      signed: Boolean(row.signed),
      legacy_origin: Boolean(row.legacy_origin),
      config_version: Number(row.config_version),
      submitted_at: Number(row.submitted_at)
    }));
  }

  /** Competition-before-drop order matches entry commands and decision workers. */
  public async lockDropMemberships(
    dropId: string,
    ctx: RequestContext
  ): Promise<NativeDropEntry[]> {
    if (!ctx.connection)
      throw new Error('Drop membership mutation requires a transaction');
    const initial = await this.findDropEntries(dropId, ctx);
    const ids = Array.from(
      new Set(initial.map((entry) => entry.competition_id))
    ).sort((a, b) => a.localeCompare(b));
    for (const id of ids)
      await this.rows(
        'lockCompetition',
        `select id from ${COMPETITIONS_TABLE} where id=:id for update`,
        { id },
        ctx
      );
    await this.rows(
      'lockDrop',
      `select id from ${DROPS_TABLE} where id=:dropId for update`,
      { dropId },
      ctx
    );
    // A locking read sees a membership committed while we waited for the drop,
    // even if a legacy caller already established a repeatable-read snapshot.
    const current = await this.findEntries(dropId, true, ctx);
    if (current.some((entry) => !ids.includes(entry.competition_id)))
      competitionConflict('Decision membership changed. Retry the drop change');
    return current;
  }

  public async assertDropAvailable(
    dropId: string,
    competitionId: string,
    ctx: RequestContext
  ): Promise<void> {
    const occupied = await this.rows<{ id: string }>(
      'assertDropAvailable',
      `select e.id from ${COMPETITION_ENTRIES_TABLE} e join ${COMPETITIONS_TABLE} c on c.id=e.competition_id
       where e.drop_id=:dropId limit 1`,
      { dropId, competitionId },
      ctx
    );
    if (occupied.length)
      competitionConflict('A decision drop belongs to exactly one decision');
  }

  public async countActive(
    competitionId: string,
    profileId: string,
    ctx: RequestContext
  ): Promise<number> {
    const [row] = await this.rows<{ count: number }>(
      'countActive',
      `select count(*) as count from ${COMPETITION_ENTRIES_TABLE} where competition_id=:competitionId and submitter_id=:profileId and status='ACTIVE'`,
      { competitionId, profileId },
      ctx
    );
    return Number(row?.count ?? 0);
  }

  public async countActiveByCompetitionIds(
    competitionIds: readonly string[],
    profileId: string,
    ctx: RequestContext
  ): Promise<Record<string, number>> {
    if (!competitionIds.length) return {};
    const rows = await this.rows<{ competition_id: string; count: number }>(
      'countActiveByCompetitionIds',
      `select competition_id, count(*) as count from ${COMPETITION_ENTRIES_TABLE}
       where competition_id in (:competitionIds) and submitter_id=:profileId and status='ACTIVE'
       group by competition_id`,
      { competitionIds, profileId },
      ctx
    );
    return Object.fromEntries(
      rows.map((row) => [row.competition_id, Number(row.count)])
    );
  }

  public async findNominationStatuses(
    competitionId: string,
    profileId: string,
    excludedEntryId: string | null,
    ctx: RequestContext
  ): Promise<CompetitionEntryStatus[]> {
    const rows = await this.rows<{ status: CompetitionEntryStatus }>(
      'findNominationStatuses',
      `select distinct e.status from ${COMPETITION_ENTRIES_TABLE} e
       join ${COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE} v on v.entry_id=e.id
         and v.version=(select max(newest.version) from ${COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE} newest where newest.entry_id=e.id)
       join json_table(v.content,'$.metadata[*]' columns(data_key varchar(500) path '$.data_key', data_value varchar(500) path '$.data_value')) m
       where e.competition_id=:competitionId and (:excludedEntryId is null or e.id<>:excludedEntryId)
         and m.data_key='identity' and m.data_value=:profileId`,
      { competitionId, profileId, excludedEntryId },
      ctx
    );
    return rows.map((row) => row.status);
  }

  public async insert(
    entry: CompetitionEntry,
    ctx: RequestContext
  ): Promise<void> {
    await this.rows(
      'insert',
      `insert into ${COMPETITION_ENTRIES_TABLE}
      (id,wave_id,competition_id,drop_id,submitter_id,status,config_version,submitted_at,\`rank\`,won_at,decision_id)
      values (:id,:wave_id,:competition_id,:drop_id,:submitter_id,:status,:config_version,:submitted_at,:rank,:won_at,:decision_id)`,
      entry,
      ctx
    );
  }

  public async deleteEntry(
    entryId: string,
    ctx: RequestContext
  ): Promise<void> {
    if (!ctx.connection)
      throw new Error('Entry deletion requires a transaction');
    // Keep accepted history attributable after membership disappears. Public
    // content reads still require the live entry; signed revisions stay stored.
    await this.rows(
      'retainVoteHistoryContext',
      `update ${COMPETITION_VOTE_HISTORY_TABLE} history
       join ${COMPETITION_ENTRIES_TABLE} entry on entry.id=history.entry_id
       set history.drop_id=coalesce(history.drop_id,entry.drop_id),
         history.submitter_id=coalesce(history.submitter_id,entry.submitter_id)
       where entry.id=:entryId and (history.drop_id is null or history.submitter_id is null)`,
      { entryId },
      ctx
    );
    for (const table of [
      COMPETITION_LEADERBOARD_ENTRIES_TABLE,
      COMPETITION_VOTES_TABLE,
      COMPETITION_ENTRY_RUNTIME_TABLE
    ]) {
      await this.rows(
        'deleteEntryData',
        `delete from ${table} where entry_id=:entryId`,
        { entryId },
        ctx
      );
    }
    // Keep the anonymity decision after content deletion: historical activity
    // still references the drop and must not reveal a losing author later.
    await this.rows(
      'retainAnonymousEntry',
      `update ${COMPETITION_ENTRIES_TABLE} e join ${COMPETITIONS_TABLE} c on c.id=e.competition_id
       set e.status='WITHDRAWN', e.withdrawn_at=coalesce(e.withdrawn_at,:now)
       where e.id=:entryId and ${anonymousCompetitionEntrySql('e', 'c')}`,
      { entryId, now: Date.now() },
      ctx
    );
    await this.rows(
      'deleteEntry',
      `delete e from ${COMPETITION_ENTRIES_TABLE} e left join ${COMPETITIONS_TABLE} c on c.id=e.competition_id
       where e.id=:entryId and not coalesce(${anonymousCompetitionEntrySql('e', 'c')}, false)`,
      { entryId },
      ctx
    );
  }

  public async voteHistoryReset(
    competitionId: string,
    entryId: string,
    ctx: RequestContext
  ): Promise<{
    vote_history_sequence: number;
    aggregate_history_sequence: number;
    voter_history_sequence: number;
  }> {
    const [row] = await this.rows<{
      vote_history_sequence: number;
      aggregate_history_sequence: number;
      voter_history_sequence: number;
    }>(
      'voteHistoryReset',
      `select (select coalesce(max(sequence),0) from ${COMPETITION_VOTE_HISTORY_TABLE} where competition_id=:competitionId and entry_id=:entryId) as vote_history_sequence,
       coalesce(max(case when kind='AGGREGATE' and mutation_sequence is null then sequence end),0) as aggregate_history_sequence,
       coalesce(max(case when kind='VOTER' and mutation_sequence is null then sequence end),0) as voter_history_sequence
       from ${COMPETITION_SCORE_HISTORY_TABLE} where competition_id=:competitionId and entry_id=:entryId`,
      { competitionId, entryId },
      ctx
    );
    return {
      vote_history_sequence: Number(row?.vote_history_sequence ?? 0),
      aggregate_history_sequence: Number(row?.aggregate_history_sequence ?? 0),
      voter_history_sequence: Number(row?.voter_history_sequence ?? 0)
    };
  }

  /**
   * The author's edit inside the entry's edit window resets the entry's
   * votes: they count as never cast, so each voter's credit is free again
   * (spending is read from the live votes) and the entry's realtime rating
   * restarts. The vote history stays for audit; the returned sequences mark
   * where the entry's score history restarts (COMPETITION_ENTRY_UPDATED).
   * Caller holds the decision lock, in the edit's transaction.
   */
  public async resetEntryVotes(
    competitionId: string,
    entryId: string,
    ctx: RequestContext
  ): Promise<{
    votes_reset: number;
    vote_history_sequence: number;
    aggregate_history_sequence: number;
    voter_history_sequence: number;
  }> {
    if (!ctx.connection)
      throw new Error('Entry vote reset requires a transaction');
    const [counted] = await this.rows<{ votes: number }>(
      'countEntryVotes',
      `select count(*) as votes from ${COMPETITION_VOTES_TABLE}
       where competition_id=:competitionId and entry_id=:entryId and value<>0`,
      { competitionId, entryId },
      ctx
    );
    const history = await this.voteHistoryReset(competitionId, entryId, ctx);
    const params = { competitionId, entryId };
    await this.rows(
      'resetEntryVotes',
      `delete from ${COMPETITION_VOTES_TABLE} where competition_id=:competitionId and entry_id=:entryId`,
      params,
      ctx
    );
    await this.rows(
      'resetEntryRuntime',
      `delete from ${COMPETITION_ENTRY_RUNTIME_TABLE} where competition_id=:competitionId and entry_id=:entryId`,
      params,
      ctx
    );
    return { votes_reset: Number(counted?.votes ?? 0), ...history };
  }

  /**
   * Whether this vote is the voter's first on the entry since an edit reset
   * a vote they had on it: they held a non-zero vote at the latest reset
   * and have voted nothing on the entry since. Caller holds the decision lock.
   */
  public async isFirstVoteSinceReset(
    competitionId: string,
    entryId: string,
    voterProfileId: string,
    ctx: RequestContext
  ): Promise<boolean> {
    const rows = await this.rows<{ restored: number }>(
      'isFirstVoteSinceReset',
      `select 1 as restored from ${COMPETITION_SCORE_RESETS_TABLE} r
       where r.competition_id=:competitionId and r.entry_id=:entryId
         and coalesce((select h.value from ${COMPETITION_VOTE_HISTORY_TABLE} h
           where h.competition_id=r.competition_id and h.entry_id=r.entry_id
             and h.voter_profile_id=:voterProfileId
             and h.sequence<=r.vote_history_sequence
           order by h.sequence desc limit 1),0)<>0
         and not exists(select 1 from ${COMPETITION_VOTE_HISTORY_TABLE} h
           where h.competition_id=r.competition_id and h.entry_id=r.entry_id
             and h.voter_profile_id=:voterProfileId
             and h.sequence>r.vote_history_sequence)`,
      { competitionId, entryId, voterProfileId },
      ctx
    );
    return rows.length > 0;
  }

  public async saveContent(
    entry: CompetitionEntry,
    content: CompetitionEntryContent,
    actorId: string,
    signature:
      | {
          message: string;
          signature: string;
          payload?: unknown;
          content?: unknown;
        }
      | undefined,
    ctx: RequestContext & { competitionContentObservedAt?: number },
    /** How many votes the author's edit reset (edit revisions only). */
    votesReset: number | null = null
  ): Promise<number> {
    const [version] = await this.rows<{ version: number }>(
      'nextContentVersion',
      `select coalesce(max(version),0)+1 as version from ${COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE} where entry_id=:entryId`,
      { entryId: entry.id },
      ctx
    );
    await this.rows(
      'saveContent',
      // votes_reset is written only by edits, so other revisions keep
      // working while the column is being added by schema sync.
      `insert into ${COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE} (entry_id,version,competition_id,drop_id,content,signature_message,signature,signed_payload,signed_content,actor_id,created_at${votesReset === null ? '' : ',votes_reset'})
      values (:entryId,:version,:competitionId,:dropId,:content,:message,:signature,:payload,:signedContent,:actorId,:now${votesReset === null ? '' : ',:votesReset'})`,
      {
        entryId: entry.id,
        version: Number(version.version),
        competitionId: entry.competition_id,
        dropId: entry.drop_id,
        content: JSON.stringify(content),
        message: signature?.message ?? null,
        signature: signature?.signature ?? null,
        payload:
          signature?.payload === undefined
            ? null
            : JSON.stringify(signature.payload),
        signedContent:
          signature?.content === undefined
            ? null
            : JSON.stringify(signature.content),
        actorId,
        now: ctx.competitionContentObservedAt ?? Date.now(),
        votesReset
      },
      ctx
    );
    return Number(version.version);
  }

  public async getContent(
    entryId: string,
    ctx: RequestContext
  ): Promise<CompetitionEntryContent | null> {
    const [row] = await this.rows<{
      content: CompetitionEntryContent | string;
    }>(
      'getContent',
      `select content from ${COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE} where entry_id=:entryId order by version desc limit 1`,
      { entryId },
      ctx
    );
    if (!row) return null;
    return typeof row.content === 'string'
      ? (JSON.parse(row.content) as CompetitionEntryContent)
      : row.content;
  }

  public async isContentSuppressed(
    dropId: string,
    content: CompetitionEntryContent,
    ctx: RequestContext
  ): Promise<boolean> {
    // The shared drop may since have been edited. Its current visibility alone
    // cannot authorize publishing an older entry-owned revision.
    const revision = moderationFingerprint({
      title: content.title,
      parts: content.parts.map((part) => ({ content: part.content }))
    });
    const rows = await this.rows<{ id: string }>(
      'isContentSuppressed',
      `select id from ${CONTENT_MODERATION_ITEMS_TABLE}
       where subject_type='DROP' and (subject_id=:dropId or published_subject_id=:dropId)
       and json_unquote(json_extract(scope,'$.published_revision'))=:revision
       and (suppressed=true or \`override\`='BLOCK') limit 1`,
      { dropId, revision },
      ctx
    );
    return rows.length > 0;
  }

  public async loadDropContent(
    drop: DropEntity,
    ctx: RequestContext
  ): Promise<CompetitionEntryContent> {
    const params = { dropId: drop.id };
    const parts = await this.rows<DropPartEntity>(
      'contentParts',
      `select * from ${DROPS_PARTS_TABLE} where drop_id=:dropId order by drop_part_id`,
      params,
      ctx
    );
    const media = await this.rows<DropMediaEntity>(
      'contentMedia',
      `select * from ${DROP_MEDIA_TABLE} where drop_id=:dropId order by id`,
      params,
      ctx
    );
    const attachments = await this.rows<{
      drop_part_id: number;
      attachment_id: string;
    }>(
      'contentAttachments',
      `select drop_part_id,attachment_id from ${DROP_ATTACHMENTS_TABLE} where drop_id=:dropId order by drop_part_id,attachment_id`,
      params,
      ctx
    );
    const metadata = await this.rows<
      CompetitionEntryContent['metadata'][number]
    >(
      'contentMetadata',
      `select data_key,data_value from ${DROP_METADATA_TABLE} where drop_id=:dropId order by id`,
      params,
      ctx
    );
    const referenced_nfts = await this.rows<
      CompetitionEntryContent['referenced_nfts'][number]
    >(
      'contentNfts',
      `select contract,token,name from ${DROP_REFERENCED_NFTS_TABLE} where drop_id=:dropId order by id`,
      params,
      ctx
    );
    const mentioned_users = await this.rows<{
      handle: string;
      profile_id: string;
    }>(
      'contentMentions',
      `select handle_in_content as handle, mentioned_profile_id as profile_id from ${DROPS_MENTIONS_TABLE} where drop_id=:dropId order by id`,
      params,
      ctx
    );
    const mentioned_waves = await this.rows<
      CompetitionEntryContent['mentioned_waves'][number]
    >(
      'contentWaveMentions',
      `select wave_id,wave_name_in_content from ${DROP_MENTIONED_WAVES_TABLE} where drop_id=:dropId order by id`,
      params,
      ctx
    );
    const groups = await this.rows<{
      mentioned_group: CompetitionEntryContent['mentioned_groups'][number];
    }>(
      'contentGroups',
      `select mentioned_group from ${DROP_MENTIONED_GROUPS_TABLE} where drop_id=:dropId order by mentioned_group`,
      params,
      ctx
    );
    return assembleLegacyDropContent(drop, {
      parts,
      media,
      attachments,
      metadata,
      referenced_nfts,
      mentioned_users,
      mentioned_waves,
      groups
    });
  }
}

export const competitionEntryRepository = new CompetitionEntryRepository(
  dbSupplier
);
