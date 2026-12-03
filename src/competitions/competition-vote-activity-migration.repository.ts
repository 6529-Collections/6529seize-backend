import {
  COMPETITION_VOTE_ACTIVITY_MIGRATION_TABLE,
  COMPETITION_VOTE_HISTORY_TABLE,
  PROFILES_ACTIVITY_LOGS_TABLE
} from '@/constants';
import { DbPoolName } from '@/db-query.options';
import { RequestContext } from '@/request.context';
import {
  dbSupplier,
  LazyDbAccessCompatibleService,
  SqlExecutor
} from '@/sql-executor';
import { isMissingTableError } from '@/waves-chain-index/waves-chain-mapping';

const migrationId = 'competition-vote-activity';
const batchSize = 1000;
const enabledReaders = new WeakSet<SqlExecutor>();

const initialState = {
  after_log_id: '',
  backfill_complete: false,
  reads_enabled: false,
  writes_retired: false
};

type MigrationState = typeof initialState;

const legacyRecord = `json_object(
  'contents', cast(p.contents as char),
  'competition_id', p.competition_id
)`;

// Only the ID the writer actually generated matches. Distinct votes can have
// the same user, values and second-precision log time.
const exactHistoryLink = `
  h.sequence = case when p.id regexp ':[0-9]{1,19}$'
    then cast(substring_index(p.id, ':', -1) as unsigned) end
  and p.id = concat(h.competition_id, ':', h.sequence)
  and h.activity_only = 0`;

export class CompetitionVoteActivityMigrationRepository extends LazyDbAccessCompatibleService {
  private async query<T>(
    sql: string,
    params: Record<string, unknown>,
    ctx: RequestContext
  ): Promise<T[]> {
    return await this.db.execute<T>(
      sql,
      params,
      ctx.connection
        ? { wrappedConnection: ctx.connection }
        : { forcePool: DbPoolName.WRITE }
    );
  }

  private async state(
    lock: boolean,
    ctx: RequestContext
  ): Promise<MigrationState> {
    const [row] = await this.query<MigrationState>(
      `select after_log_id, backfill_complete, reads_enabled, writes_retired
       from ${COMPETITION_VOTE_ACTIVITY_MIGRATION_TABLE}
       where id = :id ${lock ? 'for update' : ''}`,
      { id: migrationId },
      ctx
    );
    return row
      ? {
          after_log_id: row.after_log_id,
          backfill_complete: Boolean(row.backfill_complete),
          reads_enabled: Boolean(row.reads_enabled),
          writes_retired: Boolean(row.writes_retired)
        }
      : initialState;
  }

  public status(ctx: RequestContext): Promise<MigrationState> {
    return this.state(false, ctx);
  }

  public async readsHistory(ctx: RequestContext): Promise<boolean> {
    // The reader switch is permanent. A cached false could leave an old reader
    // behind when writes stop, and a transaction must use its own snapshot.
    const cacheable = !ctx.connection;
    if (cacheable && enabledReaders.has(this.db)) return true;
    try {
      const enabled = (await this.status(ctx)).reads_enabled;
      if (enabled && cacheable) enabledReaders.add(this.db);
      return enabled;
    } catch (error) {
      // The waves export can target a restore from before the migration.
      if (isMissingTableError(error)) return false;
      throw error;
    }
  }

  public async backfillNext(): Promise<number> {
    return this.db.executeNativeQueriesInTransaction(
      async (connection) => {
        const ctx = { connection };
        await this.query(
          `insert ignore into ${COMPETITION_VOTE_ACTIVITY_MIGRATION_TABLE} (id)
         values (:id)`,
          { id: migrationId },
          ctx
        );
        const state = await this.state(true, ctx);
        if (state.backfill_complete) return 0;
        // Scanning by primary key bounds each transaction even if there are no
        // vote edits in a large stretch of the shared log.
        const page = await this.query<{ id: string; type: string }>(
          `select id, type from ${PROFILES_ACTIVITY_LOGS_TABLE} force index (PRIMARY)
         where id > :afterId order by id limit :limit`,
          { afterId: state.after_log_id, limit: batchSize },
          ctx
        );
        const voteIds = page
          .filter(({ type }) => type === 'DROP_VOTE_EDIT')
          .map(({ id }) => id);
        if (voteIds.length) await this.copyPage(voteIds, ctx);
        await this.query(
          `update ${COMPETITION_VOTE_ACTIVITY_MIGRATION_TABLE}
         set after_log_id = :afterId, backfill_complete = :complete
         where id = :id`,
          {
            id: migrationId,
            afterId: page[page.length - 1]?.id ?? state.after_log_id,
            complete: page.length < batchSize
          },
          ctx
        );
        return page.length;
      },
      { isolationLevel: 'READ COMMITTED' }
    );
  }

  private async copyPage(ids: string[], ctx: RequestContext): Promise<void> {
    // Copy and verify the same set of source rows even if a live writer adds a
    // log inside this page's key range. Those new votes already have history.
    const selected = "p.id in (:ids) and p.type = 'DROP_VOTE_EDIT'";
    const params = { ids };
    await this.query(
      `update ${PROFILES_ACTIVITY_LOGS_TABLE} p force index (PRIMARY)
       straight_join ${COMPETITION_VOTE_HISTORY_TABLE} h on ${exactHistoryLink}
       set h.legacy_activity_id = p.id,
           h.legacy_activity = ${legacyRecord},
           h.activity_wave_id = p.additional_data_2,
           h.activity_created_at = p.created_at,
           h.activity_profile_id = p.profile_id,
           h.activity_target_id = p.target_id,
           h.activity_proxy_id = p.proxy_id,
           h.activity_author_id = p.additional_data_1,
           h.drop_id = coalesce(h.drop_id, p.target_id),
           h.submitter_id = coalesce(h.submitter_id, left(p.additional_data_1, 100))
       where ${selected}`,
      params,
      ctx
    );
    await this.query(
      `insert into ${COMPETITION_VOTE_HISTORY_TABLE}
       (activity_only, legacy_activity_id, legacy_activity, activity_wave_id,
        activity_created_at, activity_profile_id, activity_target_id,
        activity_proxy_id, activity_author_id, competition_id, voter_profile_id, drop_id,
        submitter_id, proxy_id, contents)
       select 1, p.id, ${legacyRecord}, p.additional_data_2, p.created_at,
         p.profile_id, p.target_id, p.proxy_id, p.additional_data_1,
         p.competition_id, p.profile_id, p.target_id, left(p.additional_data_1, 100),
         p.proxy_id, p.contents
       from ${PROFILES_ACTIVITY_LOGS_TABLE} p force index (PRIMARY)
       left join ${COMPETITION_VOTE_HISTORY_TABLE} h on h.legacy_activity_id = p.id
       where ${selected} and h.sequence is null`,
      params,
      ctx
    );
    const [missing] = await this.query<{ count: number | string }>(
      `select count(*) as count
       from ${PROFILES_ACTIVITY_LOGS_TABLE} p force index (PRIMARY)
       left join ${COMPETITION_VOTE_HISTORY_TABLE} h on h.legacy_activity_id = p.id
       where ${selected} and (
         h.sequence is null
         or not (h.legacy_activity <=> ${legacyRecord})
         or not (h.activity_wave_id <=> p.additional_data_2)
         or not (h.activity_created_at <=> p.created_at)
         or not (h.activity_profile_id <=> p.profile_id)
         or not (h.activity_target_id <=> p.target_id)
         or not (h.activity_proxy_id <=> p.proxy_id)
         or not (h.activity_author_id <=> p.additional_data_1)
       )`,
      params,
      ctx
    );
    if (Number(missing.count) > 0) {
      throw new Error(
        'Competition vote activity backfill did not match its source'
      );
    }
  }

  public async advance(
    action: 'enable-reads' | 'retire-writes' | 'resume-writes',
    reader: Pick<SqlExecutor, 'oneOrNull'> = this.db
  ): Promise<void> {
    if (action !== 'resume-writes') {
      await this.requireReadPoolReady(action, reader);
    }
    await this.db.executeNativeQueriesInTransaction(async (connection) => {
      const ctx = { connection };
      const state = await this.state(true, ctx);
      if (!state.backfill_complete) {
        throw new Error(
          'Complete the competition vote activity backfill first'
        );
      }
      if (action === 'retire-writes' && !state.reads_enabled) {
        throw new Error('Enable competition vote activity history reads first');
      }
      await this.query(
        `update ${COMPETITION_VOTE_ACTIVITY_MIGRATION_TABLE}
         set reads_enabled = :readsEnabled, writes_retired = :writesRetired
         where id = :id`,
        {
          id: migrationId,
          readsEnabled: action === 'enable-reads' || state.reads_enabled,
          writesRetired:
            action === 'retire-writes' ||
            (action === 'enable-reads' && state.writes_retired)
        },
        ctx
      );
    });
  }

  private async requireReadPoolReady(
    action: 'enable-reads' | 'retire-writes',
    reader: Pick<SqlExecutor, 'oneOrNull'>
  ): Promise<void> {
    const state = await reader.oneOrNull<MigrationState>(
      `select backfill_complete, reads_enabled
       from ${COMPETITION_VOTE_ACTIVITY_MIGRATION_TABLE} where id = :id`,
      { id: migrationId },
      { forcePool: DbPoolName.READ }
    );
    if (!state?.backfill_complete) {
      throw new Error(
        'Wait for the vote activity backfill to reach the read pool'
      );
    }
    if (action === 'retire-writes' && !state.reads_enabled) {
      throw new Error('Wait for enabled history reads to reach the read pool');
    }
  }
}

export const competitionVoteActivityMigrationRepository =
  new CompetitionVoteActivityMigrationRepository(dbSupplier);
