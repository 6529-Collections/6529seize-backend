import { waveReadAccessSql } from '@/waves/wave-read-access-sql';
import { withoutHelpBotCreditsSql } from '@/rates/rating-credit';
import { legacyGetView } from '@/competitions/legacy-competition-get-facade';
import {
  dbSupplier,
  LazyDbAccessCompatibleService,
  SqlExecutor
} from '../../../sql-executor';
import { WSConnectionEntity } from '../../../entities/IWSConnection';
import {
  ATTACHMENTS_TABLE,
  DROP_ATTACHMENTS_TABLE,
  DROP_VOTER_STATE_TABLE,
  DROPS_TABLE,
  IDENTITIES_TABLE,
  RATINGS_TABLE,
  TDH_NFT_TABLE,
  WAVE_VOTING_CREDIT_NFTS_TABLE,
  WAVES_TABLE,
  CONTENT_MODERATION_PROFILE_STATES_TABLE,
  PROFILES_TABLE,
  WS_CONNECTIONS_TABLE,
  WS_NOTIFICATION_SUBSCRIPTIONS_TABLE
} from '@/constants';
import { ForbiddenException, CustomApiCompliantException } from '@/exceptions';
import { Logger } from '@/logging';
import { RequestContext } from '../../../request.context';
import { WaveCreditScope, WaveCreditType } from '../../../entities/IWave';
import {
  userGroupsService,
  UserGroupsService
} from '../community-members/user-groups.service';
import { ANON_USER_ID, SocketNotAvailableException } from './ws-shared';
import { randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  recordWebSocketDatabaseSession,
  recordWebSocketSqlPhase,
  recordWebSocketTransactionIsolation,
  WsTransactionDiagnostics
} from '@/api/ws/ws-transaction-diagnostics';
import { WsDiagnosticOperation } from '@/api/ws/ws-operation-diagnostics';
import { broadcastPurposeFilterSql } from '@/ws-delivery/ws-connection-purpose';
import {
  anonymousOnlyOwnWaveSql,
  FollowerAudience,
  followerAudienceConditionSql,
  followerAudienceParams,
  followerAudienceMode,
  FollowerAudienceMode,
  ungroupedFollowerAudienceSql
} from '@/api/ws/ws-audience';

type NotificationSubscription = { identityId: string; jwtExpiry: number };

export interface WaveRecipientOptions {
  /** Typing broadcasts only: include sockets opened with purpose=typing. */
  readonly includeTypingSockets?: boolean;
}

/**
 * Typing-purpose sockets only carry USER_IS_TYPING; every other wave frame
 * reaches the tab through its app socket. Null purpose is a legacy socket.
 */
function purposeFilterSql(
  options: WaveRecipientOptions = {},
  alias = 'ws'
): string {
  return options.includeTypingSockets
    ? '1 = 1'
    : broadcastPurposeFilterSql(alias);
}

/** The `client_version` column is not there (yet, or any more). */
export function isMissingClientVersionColumn(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (
    code === 'ER_BAD_FIELD_ERROR' &&
    (typeof message !== 'string' || message.includes('client_version'))
  );
}

let warnedMissingClientVersionColumn = false;

function warnMissingClientVersionColumnOnce(logger: Logger): void {
  if (warnedMissingClientVersionColumn) return;
  warnedMissingClientVersionColumn = true;
  logger.warn(
    'ws_connections.client_version is missing; registering sockets without the client build until dbMigrationsLoop adds it'
  );
}

/** Test hook: lets each test observe the once-only warning. */
export function resetClientVersionColumnWarningForTests(): void {
  warnedMissingClientVersionColumn = false;
}

export class WsConnectionRepository extends LazyDbAccessCompatibleService {
  private static readonly NOTIFICATION_CLEANUP_SAMPLE_DENOMINATOR = 100;
  private static readonly CONNECTION_LOCK_ATTEMPTS = 3;

  private readonly logger = Logger.get(this.constructor.name);

  constructor(
    sqlExecutorGetter: () => SqlExecutor,
    private readonly userGroupsService: UserGroupsService,
    private readonly shouldCleanupNotificationSubscriptions: () => boolean = () =>
      randomInt(
        WsConnectionRepository.NOTIFICATION_CLEANUP_SAMPLE_DENOMINATOR
      ) === 0
  ) {
    super(sqlExecutorGetter);
  }

  public async save(
    entity: WSConnectionEntity,
    subscriptions: NotificationSubscription[],
    ctx: RequestContext
  ) {
    await this.mutateConnection(
      'REGISTER',
      entity.connection_id,
      subscriptions.length,
      ctx,
      async (transactionContext) => {
        await this.checkSocketProfiles(
          entity.identity_id,
          subscriptions,
          transactionContext
        );
        // The inserted connection row provides the same serialization point used
        // by reauthentication, subscription sync and deletion.
        recordWebSocketSqlPhase('insert_connection');
        // Optional columns are written only when declared, so legacy sockets
        // insert exactly as before.
        const insert = (withClientVersion: boolean) => {
          const columns = [
            'connection_id',
            'jwt_expiry',
            'identity_id',
            'durable_updates',
            ...(entity.purpose ? ['purpose'] : []),
            ...(withClientVersion ? ['client_version'] : [])
          ];
          return this.db.execute(
            `insert into ${WS_CONNECTIONS_TABLE} (${columns.join(', ')}) values (${columns
              .map((column) => `:${column}`)
              .join(', ')})`,
            { ...entity, durable_updates: entity.durable_updates === true },
            {
              wrappedConnection: transactionContext.connection,
              bindInvocationContext: true
            }
          );
        };
        try {
          await insert(!!entity.client_version);
        } catch (error) {
          // Build telemetry must never fail a connect: if the column is
          // missing (a deploy-order slip or a rollback), register without it.
          // A failed statement does not end the transaction.
          if (!entity.client_version || !isMissingClientVersionColumn(error)) {
            throw error;
          }
          warnMissingClientVersionColumnOnce(this.logger);
          await insert(false);
        }
        await this.writeNotificationSubscriptions(
          entity.connection_id,
          subscriptions,
          transactionContext
        );
      }
    );
  }

  /**
   * Records the wave the tab has open (SET_OPEN_WAVE, waves 1.3). Delivery
   * only reads it with WS_AUDIENCE_FOLLOWERS on. Before dbMigrationsLoop has
   * added the column this is a no-op, never an error for the client.
   */
  public async updateOpenWaveId(
    params: { connectionId: string; waveId: string | null },
    ctx: RequestContext
  ): Promise<void> {
    try {
      await this.db.execute(
        `update ${WS_CONNECTIONS_TABLE} set open_wave_id = :waveId where connection_id = :connectionId`,
        params,
        { wrappedConnection: ctx.connection }
      );
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== 'ER_BAD_FIELD_ERROR') throw error;
      this.logger.warn(
        'ws_connections.open_wave_id is missing; ignoring SET_OPEN_WAVE'
      );
    }
  }

  public async updateWaveId(
    params: { connectionId: string; waveId: string | null },
    ctx: RequestContext
  ) {
    await this.db.execute(
      `update ${WS_CONNECTIONS_TABLE} set wave_id = :waveId where connection_id = :connectionId`,
      params,
      { wrappedConnection: ctx.connection }
    );
  }

  public async updateIdentityForConnection(
    params: {
      connectionId: string;
      identityId: string;
      jwtExpiry: number;
    },
    subscriptions: NotificationSubscription[],
    ctx: RequestContext
  ) {
    // Keep this as the sole write path for ws_connections.identity_id. Any
    // future identity update must also replace notification subscriptions so
    // a re-authenticated connection cannot retain another identity's grants.
    await this.mutateConnection(
      'AUTHENTICATE',
      params.connectionId,
      subscriptions.length,
      ctx,
      async (transactionContext) => {
        await this.checkSocketProfiles(
          params.identityId,
          subscriptions,
          transactionContext
        );
        await this.requireConnection(params.connectionId, transactionContext);
        recordWebSocketSqlPhase('update_identity');
        await this.db.execute(
          `update ${WS_CONNECTIONS_TABLE}
         set identity_id = :identityId,
             jwt_expiry = :jwtExpiry
         where connection_id = :connectionId`,
          params,
          {
            wrappedConnection: transactionContext.connection,
            bindInvocationContext: true
          }
        );
        await this.writeNotificationSubscriptions(
          params.connectionId,
          subscriptions,
          transactionContext
        );
      }
    );
  }

  public async deleteByConnectionId(connectionId: string, ctx: RequestContext) {
    await this.mutateConnection(
      'DISCONNECT',
      connectionId,
      undefined,
      ctx,
      async (transactionContext) => {
        // Missing connections may still have legacy orphan grants to remove.
        await this.lockConnection(connectionId, transactionContext);
        await this.deleteNotificationSubscriptions(
          connectionId,
          transactionContext
        );
        recordWebSocketSqlPhase('delete_connection');
        await this.db.execute(
          `delete from ${WS_CONNECTIONS_TABLE} where connection_id = :connectionId`,
          { connectionId },
          {
            wrappedConnection: transactionContext.connection,
            bindInvocationContext: true
          }
        );
      }
    );
  }

  public async replaceNotificationSubscriptions(
    connectionId: string,
    subscriptions: NotificationSubscription[],
    ctx: RequestContext
  ): Promise<void> {
    await this.mutateConnection(
      'SYNC_NOTIFICATION_IDENTITIES',
      connectionId,
      subscriptions.length,
      ctx,
      async (transactionContext) => {
        if (subscriptions.length) {
          await this.checkSocketProfiles(
            null,
            subscriptions,
            transactionContext
          );
        }
        await this.requireConnection(connectionId, transactionContext);
        await this.writeNotificationSubscriptions(
          connectionId,
          subscriptions,
          transactionContext
        );
      }
    );
  }

  private async mutateConnection(
    operation: WsDiagnosticOperation,
    connectionId: string,
    subscriptionCount: number | undefined,
    ctx: RequestContext,
    mutation: (ctx: RequestContext) => Promise<void>
  ): Promise<void> {
    const diagnostics = new WsTransactionDiagnostics(
      operation,
      connectionId,
      ctx.connection ? 'caller' : 'repository',
      subscriptionCount
    );
    // A deadlock aborts the whole transaction. Its owner must replay the whole
    // unit: never retry just our statements inside somebody else's transaction.
    if (ctx.connection) {
      try {
        await diagnostics.runAttempt(1, () => mutation(ctx));
        diagnostics.completed();
      } catch (error) {
        diagnostics.failed(error, false);
        throw error;
      }
      return;
    }
    for (let attempt = 1; ; attempt++) {
      try {
        await diagnostics.runAttempt(attempt, () =>
          // A connection row serializes mutations for that socket. READ COMMITTED
          // avoids locking a shared subscription gap when different sockets have
          // no existing grants to delete before their inserts.
          this.db.executeNativeQueriesInTransaction(
            async (connection) => {
              recordWebSocketTransactionIsolation('READ-COMMITTED');
              await mutation({ ...ctx, connection });
              recordWebSocketSqlPhase('commit');
            },
            { isolationLevel: 'READ COMMITTED' }
          )
        );
        diagnostics.completed();
        return;
      } catch (error) {
        const retryPending =
          attempt < 3 &&
          !!error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'ER_LOCK_DEADLOCK';
        diagnostics.failed(error, retryPending);
        if (!retryPending) {
          throw error;
        }
        await delay(randomInt(10 * attempt, 25 * attempt + 1));
      }
    }
  }

  private async lockConnection(
    connectionId: string,
    ctx: RequestContext,
    attemptsLeft = WsConnectionRepository.CONNECTION_LOCK_ATTEMPTS
  ): Promise<boolean> {
    recordWebSocketSqlPhase('lock_connection');
    const connections = await this.db.execute<{
      connection_id: string;
      diagnostic_session_id?: number;
      diagnostic_isolation?: string;
    }>(
      `select connection_id, connection_id() as diagnostic_session_id,
              @@session.transaction_isolation as diagnostic_isolation
       from ${WS_CONNECTIONS_TABLE}
       where connection_id = :connectionId
       order by identity_id for update`,
      { connectionId },
      { wrappedConnection: ctx.connection, bindInvocationContext: true }
    );
    if (connections.length) {
      recordWebSocketDatabaseSession(connections[0]);
      return true;
    }
    // identity_id is part of the primary key. A waiting READ COMMITTED scan
    // can miss a row moved behind its cursor by another authentication. A
    // writer-bound presence check distinguishes that from an actual deletion;
    // presence alone never authorizes a mutation or orphan-grant cleanup.
    const existing = await this.db.execute<{ connection_id: string }>(
      `select connection_id from ${WS_CONNECTIONS_TABLE}
       where connection_id = :connectionId limit 1`,
      { connectionId },
      { wrappedConnection: ctx.connection, bindInvocationContext: true }
    );
    if (!existing.length) return false;
    if (attemptsLeft > 1) {
      await delay(randomInt(5, 16));
      return this.lockConnection(connectionId, ctx, attemptsLeft - 1);
    }
    // Persistent key churn also makes this socket unavailable for safe control
    // writes. Use the existing close/reconnect recovery, not a new 503 retry
    // contract that WebSocket clients cannot observe as an HTTP response.
    throw new SocketNotAvailableException();
  }

  private async requireConnection(connectionId: string, ctx: RequestContext) {
    // Only a successful FOR UPDATE scan returns true; a presence probe cannot
    // satisfy the ownership requirement for any subsequent mutation.
    if (!(await this.lockConnection(connectionId, ctx))) {
      throw new SocketNotAvailableException();
    }
  }

  // Serialize with the moderator's profile lock even before a first
  // suspension has created a moderation row. Hold through socket commit.
  private async checkSocketProfiles(
    owner: string | null,
    subscriptions: NotificationSubscription[],
    ctx: RequestContext
  ): Promise<void> {
    const ids = new Set(subscriptions.map((row) => row.identityId));
    if (owner && owner !== ANON_USER_ID) ids.add(owner);
    if (!ids.size) return;
    const rows = await this.db.execute<{ status: string | null }>(
      `select m.status from ${PROFILES_TABLE} p
       left join ${CONTENT_MODERATION_PROFILE_STATES_TABLE} m on m.profile_id=p.external_id
       where p.external_id in (:ids) order by p.external_id for share`,
      { ids: Array.from(ids) },
      { wrappedConnection: ctx.connection, bindInvocationContext: true }
    );
    if (rows.some((row) => row.status === 'SUSPENDED')) {
      throw new ForbiddenException('Account suspended');
    }
  }

  private async writeNotificationSubscriptions(
    connectionId: string,
    subscriptions: NotificationSubscription[],
    ctx: RequestContext
  ): Promise<void> {
    await this.deleteNotificationSubscriptions(connectionId, ctx);
    if (!subscriptions.length) {
      return;
    }
    const params: Record<string, string | number> = { connectionId };
    const values = [...subscriptions]
      .sort((left, right) => left.identityId.localeCompare(right.identityId))
      .map(({ identityId, jwtExpiry }, index) => {
        params[`identityId${index}`] = identityId;
        params[`jwtExpiry${index}`] = jwtExpiry;
        return `(:connectionId, :identityId${index}, :jwtExpiry${index})`;
      });
    recordWebSocketSqlPhase('insert_subscriptions');
    await this.db.execute(
      `insert into ${WS_NOTIFICATION_SUBSCRIPTIONS_TABLE}
         (connection_id, identity_id, jwt_expiry)
       values ${values.join(', ')}`,
      params,
      { wrappedConnection: ctx.connection, bindInvocationContext: true }
    );
  }

  async maybeCleanupStaleNotificationSubscriptions(): Promise<void> {
    if (!this.shouldCleanupNotificationSubscriptions()) {
      return;
    }
    const diagnostics = new WsTransactionDiagnostics(
      'CLEANUP',
      undefined,
      'autocommit'
    );
    try {
      await diagnostics.runAttempt(1, async () => {
        recordWebSocketSqlPhase('cleanup_expired');
        await this.db.execute(
          `delete from ${WS_NOTIFICATION_SUBSCRIPTIONS_TABLE}
         where jwt_expiry <= unix_timestamp()
         order by jwt_expiry asc
         limit 1000`,
          undefined,
          { bindInvocationContext: true }
        );
        recordWebSocketSqlPhase('cleanup_orphans');
        await this.db.execute(
          `delete from ${WS_NOTIFICATION_SUBSCRIPTIONS_TABLE}
         where not exists (
           select 1 from ${WS_CONNECTIONS_TABLE} connections
           where connections.connection_id = ${WS_NOTIFICATION_SUBSCRIPTIONS_TABLE}.connection_id
         )
         order by connection_id, identity_id
         limit 1000`,
          undefined,
          { bindInvocationContext: true }
        );
      });
      diagnostics.completed();
    } catch (error) {
      diagnostics.failed(error, false);
      this.logger.warn(
        `Failed to clean stale websocket notification subscriptions: ${String(error)}`
      );
    }
  }

  private async deleteNotificationSubscriptions(
    connectionId: string,
    ctx: RequestContext
  ): Promise<void> {
    recordWebSocketSqlPhase('delete_subscriptions');
    await this.db.execute(
      `delete from ${WS_NOTIFICATION_SUBSCRIPTIONS_TABLE}
       where connection_id = :connectionId`,
      { connectionId },
      { wrappedConnection: ctx.connection, bindInvocationContext: true }
    );
  }

  public async getByConnectionId(
    connectionId: string,
    ctx: RequestContext
  ): Promise<WSConnectionEntity | null> {
    const entity = await this.db.oneOrNull<WSConnectionEntity>(
      `select * from ${WS_CONNECTIONS_TABLE} where connection_id = :connectionId`,
      { connectionId },
      { wrappedConnection: ctx.connection, bindInvocationContext: true }
    );
    // Raw MySQL queries return BOOLEAN/TINYINT as 0/1 rather than ORM booleans.
    return entity
      ? { ...entity, durable_updates: Number(entity.durable_updates) === 1 }
      : null;
  }

  /**
   * Online wave members. Typing-purpose sockets are left out unless
   * `includeTypingSockets` is set (only the typing broadcast does that).
   */
  async getCurrentlyOnlineCommunityMemberConnectionIds(
    params: { groupId: string | null; waveId: string },
    ctx: RequestContext,
    options: WaveRecipientOptions = {}
  ) {
    return this.getWaveRecipients(params.waveId, ctx, false, options);
  }

  async getCurrentlyOnlineCommunityMemberConnectionIdsForSystemBroadcast(
    params: { groupId: string | null; waveId: string },
    ctx: RequestContext,
    options: WaveRecipientOptions = {}
  ) {
    return this.getWaveRecipients(params.waveId, ctx, true, options);
  }

  private async getWaveRecipients(
    waveId: string,
    ctx: RequestContext,
    systemBroadcast: boolean,
    options: WaveRecipientOptions
  ) {
    // Read both current groups: payloads and established subscriptions may be
    // stale after either the parent or child changes its audience.
    const wave = await this.db.oneOrNull<{
      visibility_group_id: string | null;
      parent_wave_id: string | null;
      parent_id: string | null;
      parent_parent_id: string | null;
      parent_group_id: string | null;
      is_direct_message: number | boolean | null;
    }>(
      `select w.visibility_group_id, w.parent_wave_id, p.id as parent_id,
              w.is_direct_message,
              p.parent_wave_id as parent_parent_id,
              p.visibility_group_id as parent_group_id
       from ${legacyGetView(WAVES_TABLE)} w left join ${legacyGetView(WAVES_TABLE)} p on p.id = w.parent_wave_id
       where w.id = :waveId`,
      { waveId },
      { wrappedConnection: ctx.connection }
    );
    // A parent that is itself a subwave would exceed the supported depth.
    if (
      !wave ||
      (wave.parent_wave_id && (!wave.parent_id || wave.parent_parent_id))
    ) {
      return [];
    }
    const getRecipients = (
      groupId: string | null,
      audience: FollowerAudience | null = null
    ) =>
      systemBroadcast
        ? this.getGroupRecipientsForSystemBroadcast(
            { groupId, waveId, audience },
            ctx,
            options
          )
        : this.getGroupRecipients({ groupId, waveId, audience }, ctx, options);
    // Waves 1.3: the narrower audience, except for typing (its own rules)
    // and DMs (every member always gets the frame). The parent-group pass
    // below stays a pure visibility check.
    const mode = followerAudienceMode();
    const audience =
      mode && !options.includeTypingSockets && !wave.is_direct_message
        ? await this.findFollowerAudience(
            { waveId, parentWaveId: wave.parent_wave_id, mode },
            ctx
          )
        : null;
    const recipients = await getRecipients(wave.visibility_group_id, audience);
    if (
      !wave.parent_group_id ||
      wave.parent_group_id === wave.visibility_group_id
    ) {
      return recipients;
    }
    const parentRecipients = await getRecipients(wave.parent_group_id);
    const permitted = new Set(
      parentRecipients.map((recipient) => recipient.connectionId)
    );
    return recipients.filter((recipient) =>
      permitted.has(recipient.connectionId)
    );
  }

  /**
   * The waves whose followers are this wave's audience (waves 1.3): the wave,
   * its parent, and its subwaves. One indexed read (waves.parent_wave_id).
   */
  private async findFollowerAudience(
    {
      waveId,
      parentWaveId,
      mode
    }: {
      waveId: string;
      parentWaveId: string | null;
      mode: FollowerAudienceMode;
    },
    ctx: RequestContext
  ): Promise<FollowerAudience> {
    const subwaves = parentWaveId
      ? []
      : await this.db.execute<{ id: string }>(
          `select id from ${legacyGetView(WAVES_TABLE)} where parent_wave_id = :waveId`,
          { waveId },
          { wrappedConnection: ctx.connection }
        );
    return {
      waveId,
      followTargets: [
        waveId,
        ...(parentWaveId ? [parentWaveId] : []),
        ...subwaves.map((it) => it.id)
      ],
      mode,
      anonymousIdentityId: ANON_USER_ID
    };
  }

  /**
   * Returns the given drop ids that every reader of `waveId` can also read:
   * each visibility group required by the drop's wave or parent wave must
   * also be required by `waveId` or its parent. Missing drops and invalid
   * wave hierarchies (on either side, as in getWaveRecipients) are excluded.
   */
  async findDropIdsReadableByWaveAudience(
    { waveId, dropIds }: { waveId: string; dropIds: string[] },
    ctx: RequestContext
  ): Promise<Set<string>> {
    if (!dropIds.length) {
      return new Set();
    }
    const rows = await this.db.execute<{ drop_id: string }>(
      `select d.id as drop_id
       from ${legacyGetView(DROPS_TABLE)} d
       join ${legacyGetView(WAVES_TABLE)} qw on qw.id = d.wave_id
       left join ${legacyGetView(WAVES_TABLE)} qp on qp.id = qw.parent_wave_id
       join ${legacyGetView(WAVES_TABLE)} rw on rw.id = :waveId
       left join ${legacyGetView(WAVES_TABLE)} rp on rp.id = rw.parent_wave_id
       where d.id in (:dropIds)
         and (rw.parent_wave_id is null
           or (rp.id is not null and rp.parent_wave_id is null))
         and (qw.parent_wave_id is null
           or (qp.id is not null and qp.parent_wave_id is null))
         and (qw.visibility_group_id is null
           or qw.visibility_group_id in (rw.visibility_group_id, rp.visibility_group_id))
         and (qp.visibility_group_id is null
           or qp.visibility_group_id in (rw.visibility_group_id, rp.visibility_group_id))`,
      { waveId, dropIds },
      { wrappedConnection: ctx.connection }
    );
    return new Set(rows.map((row) => row.drop_id));
  }

  /**
   * Returns the subset of waveIds whose details may be sent to any audience:
   * the wave is public and not a direct message, and when it is a subwave its
   * parent exists, is a top-level wave, and is public and not a direct message
   * too. Unknown ids are never returned.
   */
  async findWaveIdsShowableToAnyAudience(
    waveIds: string[],
    ctx: RequestContext
  ): Promise<Set<string>> {
    if (!waveIds.length) {
      return new Set();
    }
    const rows = await this.db.execute<{ wave_id: string }>(
      `select w.id as wave_id
       from ${legacyGetView(WAVES_TABLE)} w
       left join ${legacyGetView(WAVES_TABLE)} p on p.id = w.parent_wave_id
       where w.id in (:waveIds)
         and w.visibility_group_id is null
         and coalesce(w.is_direct_message, false) = false
         and (w.parent_wave_id is null
           or (p.id is not null
             and p.parent_wave_id is null
             and p.visibility_group_id is null
             and coalesce(p.is_direct_message, false) = false))`,
      { waveIds },
      { wrappedConnection: ctx.connection }
    );
    return new Set(rows.map((row) => row.wave_id));
  }

  /**
   * Joins online connections to the visibility-checked group membership query.
   * Ungrouped waves reach signed-in sockets as before; anonymous sockets get
   * only the wave they subscribed to or declared open.
   */
  private async getGroupRecipients(
    {
      groupId,
      waveId,
      audience = null
    }: {
      groupId: string | null;
      waveId: string;
      audience?: FollowerAudience | null;
    },
    ctx: RequestContext,
    options: WaveRecipientOptions = {}
  ): Promise<
    { connectionId: string; profileId: string | null; wave_id: string | null }[]
  > {
    ctx.timer?.start(
      `${this.constructor.name}->getCurrentlyOnlineCommunityMemberConnectionIds`
    );
    if (groupId === null) {
      const result = await this.db
        .execute<{
          connection_id: string;
          profile_id: string | null;
          wave_id: string | null;
        }>(
          audience
            ? ungroupedFollowerAudienceSql({
                table: WS_CONNECTIONS_TABLE,
                purposeFilter: purposeFilterSql(options),
                mode: audience.mode
              })
            : `select
        ws.connection_id as connection_id,
        ws.identity_id as profile_id,
        ws.wave_id as wave_id
      from ${WS_CONNECTIONS_TABLE} ws
      where (ws.wave_id = :waveId or ws.wave_id is null)
        and ${anonymousOnlyOwnWaveSql('ws', ':waveId', ':anonymousIdentityId')}
        and ${purposeFilterSql(options)}`,
          audience
            ? followerAudienceParams(audience)
            : { waveId, anonymousIdentityId: ANON_USER_ID }
        )
        .then((res) =>
          res.map((it) => ({
            connectionId: it.connection_id,
            wave_id: it.wave_id,
            profileId: it.profile_id === ANON_USER_ID ? null : it.profile_id
          }))
        );
      ctx?.timer?.stop(
        `${this.constructor.name}->getCurrentlyOnlineCommunityMemberConnectionIds`
      );
      return result;
    }
    const viewResult = await this.userGroupsService.getSqlAndParamsByGroupId(
      groupId,
      ctx,
      { forOnlineRecipients: true }
    );
    if (viewResult === null) {
      ctx?.timer?.stop(
        `${this.constructor.name}->getCurrentlyOnlineCommunityMemberConnectionIds`
      );
      return [];
    }
    const sql = `
      ${viewResult.sql} 
      select
        ws.connection_id as connection_id,
        ws.identity_id as profile_id,
        ws.wave_id as wave_id
      from ${WS_CONNECTIONS_TABLE} ws
      join ${UserGroupsService.GENERATED_VIEW} cm
      on ws.identity_id = cm.profile_id
      where ${purposeFilterSql(options)}${
        audience
          ? `\n        and ${followerAudienceConditionSql(audience.mode, 'ws')}`
          : ''
      }
    `;
    const sqlParams = audience
      ? { ...viewResult.params, ...followerAudienceParams(audience) }
      : viewResult.params;
    const result = await this.db
      .execute<{
        connection_id: string;
        profile_id: string | null;
        wave_id: string | null;
      }>(sql, sqlParams)
      .then((res) =>
        res.map((it) => ({
          connectionId: it.connection_id,
          wave_id: it.wave_id,
          profileId: it.profile_id === ANON_USER_ID ? null : it.profile_id
        }))
      );
    ctx?.timer?.stop(
      `${this.constructor.name}->getCurrentlyOnlineCommunityMemberConnectionIds`
    );
    return result;
  }

  /**
   * Selects online members for trusted broadcasts, independent of caller visibility.
   * Missing groups yield no recipients; ungrouped waves use the regular path.
   */
  private async getGroupRecipientsForSystemBroadcast(
    params: {
      groupId: string | null;
      waveId: string;
      audience?: FollowerAudience | null;
    },
    ctx: RequestContext,
    options: WaveRecipientOptions = {}
  ): Promise<
    { connectionId: string; profileId: string | null; wave_id: string | null }[]
  > {
    if (params.groupId === null) {
      return await this.getGroupRecipients(params, ctx, options);
    }
    const audience = params.audience ?? null;
    const viewResult =
      await this.userGroupsService.getSqlAndParamsByGroupIdForSystemBroadcast(
        params.groupId,
        ctx,
        { forOnlineRecipients: true }
      );
    if (viewResult === null) {
      return [];
    }
    const sql = `
      ${viewResult.sql} 
      select
        ws.connection_id as connection_id,
        ws.identity_id as profile_id,
        ws.wave_id as wave_id
      from ${WS_CONNECTIONS_TABLE} ws
      join ${UserGroupsService.GENERATED_VIEW} cm
      on ws.identity_id = cm.profile_id
      where ${purposeFilterSql(options)}${
        audience
          ? `\n        and ${followerAudienceConditionSql(audience.mode, 'ws')}`
          : ''
      }
    `;
    const sqlParams = audience
      ? { ...viewResult.params, ...followerAudienceParams(audience) }
      : viewResult.params;
    const result = await this.db
      .execute<{
        connection_id: string;
        profile_id: string | null;
        wave_id: string | null;
      }>(sql, sqlParams)
      .then((res) =>
        res.map((it) => ({
          connectionId: it.connection_id,
          wave_id: it.wave_id,
          profileId: it.profile_id === ANON_USER_ID ? null : it.profile_id
        }))
      );
    return result;
  }

  async getCreditLeftForProfilesForTdhBasedWave({
    profileIds,
    waveId,
    dropId
  }: {
    profileIds: string[];
    waveId: string;
    dropId?: string;
  }): Promise<Record<string, number>> {
    if (!profileIds.length) {
      return {};
    }
    const waveProps = await this.db.oneOrNull<{
      credit_type: WaveCreditType;
      credit_scope: WaveCreditScope;
    }>(
      `select voting_credit_type as credit_type, voting_credit_scope as credit_scope
         from ${legacyGetView(WAVES_TABLE)}
         where id = :waveId`,
      { waveId }
    );
    if (!waveProps) {
      return profileIds.reduce(
        (acc, profileId) => {
          acc[profileId] = 0;
          return acc;
        },
        {} as Record<string, number>
      );
    }
    const creditSpentFilter =
      waveProps.credit_scope === WaveCreditScope.DROP && dropId
        ? `wave_id = :waveId and drop_id = :dropId`
        : `wave_id = :waveId`;
    switch (waveProps.credit_type) {
      // xTDH is retired: XTDH and TDH_PLUS_XTDH waves credit TDH alone. Votes
      // cast against a larger credit leave none, never a negative amount, as
      // in the API's vote range.
      case WaveCreditType.TDH:
      case WaveCreditType.XTDH:
      case WaveCreditType.TDH_PLUS_XTDH: {
        const res = await this.db.execute<{
          profile_id: string;
          credit_left: number;
        }>(
          `
            with given_votes as (
              select voter_id as profile_id, sum(abs(votes)) as credit_spent
              from ${legacyGetView(DROP_VOTER_STATE_TABLE)}
              where ${creditSpentFilter} and voter_id in (:profileIds)
              group by 1
            ),
            profile_credit as (
              select i.profile_id as profile_id, MAX(i.tdh) as total_credit
              from ${IDENTITIES_TABLE} i
              where i.profile_id in (:profileIds)
              group by i.profile_id
            )
            select pc.profile_id as profile_id,
                   greatest(pc.total_credit - ifnull(v.credit_spent, 0), 0) as credit_left
            from profile_credit pc
            left join given_votes v on v.profile_id = pc.profile_id
          `,
          { waveId, dropId, profileIds }
        );
        return profileIds.reduce(
          (acc, profileId) => {
            acc[profileId] =
              res.find((row) => row.profile_id === profileId)?.credit_left ?? 0;
            return acc;
          },
          {} as Record<string, number>
        );
      }
      case WaveCreditType.CARD_SET_TDH: {
        const configuredCardCount = await this.db
          .oneOrNull<{ cnt: number }>(
            `
              select count(*) as cnt
              from ${legacyGetView(WAVE_VOTING_CREDIT_NFTS_TABLE)}
              where wave_id = :waveId
            `,
            { waveId }
          )
          .then((row) => row?.cnt ?? 0);
        if (!configuredCardCount) {
          throw new CustomApiCompliantException(
            500,
            `Wave ${waveId} is misconfigured: CARD_SET_TDH requires voting credit nfts [configuredCardCount=${configuredCardCount}]`
          );
        }
        const res = await this.db.execute<{
          profile_id: string;
          credit_left: number;
        }>(
          `
            with given_votes as (
              select voter_id as profile_id, sum(abs(votes)) as credit_spent
              from ${legacyGetView(DROP_VOTER_STATE_TABLE)}
              where ${creditSpentFilter} and voter_id in (:profileIds)
              group by 1
            ),
            profile_consolidation_keys as (
              select distinct profile_id, consolidation_key
              from ${IDENTITIES_TABLE}
              where profile_id in (:profileIds)
            ),
            profile_credit as (
              select p.profile_id as profile_id,
                     coalesce(sum(tn.boosted_tdh), 0) as total_credit
              from profile_consolidation_keys p
              join ${legacyGetView(WAVE_VOTING_CREDIT_NFTS_TABLE)} wvcn
                on wvcn.wave_id = :waveId
              left join ${TDH_NFT_TABLE} tn
                on tn.consolidation_key = p.consolidation_key
               and tn.contract = wvcn.contract
               and tn.id = wvcn.token_id
              group by p.profile_id
            )
            select pc.profile_id as profile_id,
                   pc.total_credit - ifnull(v.credit_spent, 0) as credit_left
            from profile_credit pc
            left join given_votes v on v.profile_id = pc.profile_id
          `,
          { waveId, dropId, profileIds }
        );
        return profileIds.reduce(
          (acc, profileId) => {
            acc[profileId] =
              res.find((row) => row.profile_id === profileId)?.credit_left ?? 0;
            return acc;
          },
          {} as Record<string, number>
        );
      }
      default:
        this.logger.warn(
          `[UNEXPECTED TDH CREDIT TYPE LOOKUP] [waveId=${waveId}] [creditType=${waveProps.credit_type}] [profileIds=${profileIds.join(',')}]`
        );
        return profileIds.reduce(
          (acc, profileId) => {
            acc[profileId] = 0;
            return acc;
          },
          {} as Record<string, number>
        );
    }
  }

  async getCreditLeftForProfilesForRepBasedWave({
    profileIds,
    waveId,
    dropId
  }: {
    profileIds: string[];
    waveId: string;
    dropId?: string;
  }): Promise<Record<string, number>> {
    if (!profileIds.length) {
      return {};
    }
    const waveProps = await this.db.oneOrNull<{
      rep_giver: string | null;
      rep_category: string | null;
      credit_scope: WaveCreditScope;
    }>(
      `select voting_credit_category as rep_category, voting_credit_creditor as rep_giver, voting_credit_scope as credit_scope from ${legacyGetView(WAVES_TABLE)} where id = :waveId`,
      { waveId }
    );
    const rep_giver = waveProps?.rep_giver ?? null;
    const rep_category = waveProps?.rep_category ?? null;
    const creditSpentFilter =
      waveProps?.credit_scope === WaveCreditScope.DROP && dropId
        ? `wave_id = :waveId and drop_id = :dropId`
        : `wave_id = :waveId`;
    const res = await this.db.execute<{
      profile_id: string;
      credit_left: number;
    }>(
      `
        with given_votes as (select voter_id as profile_id, sum(abs(votes)) as credit_spent from ${legacyGetView(DROP_VOTER_STATE_TABLE)}
            where ${creditSpentFilter} and voter_id in (:profileIds)
            group by 1),
        total_reps as (select matter_target_id as profile_id, sum(rating) as rep from ${RATINGS_TABLE} where matter_target_id in (:profileIds) and matter = 'REP' and rating <> 0 ${
          rep_giver ? ` and rater_profile_id = :rep_giver ` : ``
        } ${
          rep_category
            ? ` and matter_category = :rep_category `
            : withoutHelpBotCreditsSql()
        } group by 1) select i.profile_id as profile_id, i.rep - ifnull(v.credit_spent, 0) as credit_left from total_reps i 
             left join given_votes v on v.profile_id = i.profile_id
             where i.profile_id in (:profileIds)
    `,
      { waveId, dropId, profileIds, rep_giver, rep_category }
    );
    return profileIds.reduce(
      (acc, it) => {
        acc[it] = res.find((r) => r.profile_id === it)?.credit_left ?? 0;
        return acc;
      },
      {} as Record<string, number>
    );
  }

  async findAllByWaveId(waveId: string): Promise<WSConnectionEntity[]> {
    return this.db.execute<WSConnectionEntity>(
      `
    select * from ${WS_CONNECTIONS_TABLE} ws
    where wave_id = :waveId and ${purposeFilterSql()}
    `,
      { waveId }
    );
  }

  /**
   * Profiles with a socket subscribed to the wave, of any purpose: that is
   * how a tab says the wave is open. Used only to prioritise inline sends.
   */
  async findProfileIdsViewingWave(
    waveId: string,
    ctx: RequestContext = {}
  ): Promise<Set<string>> {
    const rows = await this.db.execute<{ identity_id: string }>(
      `/* not a broadcast audience */ select distinct identity_id from ${WS_CONNECTIONS_TABLE}
       where wave_id = :waveId and identity_id <> :anonymous`,
      { waveId, anonymous: ANON_USER_ID },
      { wrappedConnection: ctx.connection }
    );
    return new Set(rows.map((row) => row.identity_id));
  }

  async findWaveVisibilityGroupId(
    waveId: string,
    ctx: RequestContext = {}
  ): Promise<string | null | undefined> {
    return this.db
      .oneOrNull<{
        visibility_group_id: string | null;
      }>(
        `select visibility_group_id from ${legacyGetView(WAVES_TABLE)} where id = :waveId`,
        {
          waveId
        },
        { wrappedConnection: ctx.connection }
      )
      .then((row) => row?.visibility_group_id);
  }

  async findConnectionIdsByIdentityId(
    identityId: string,
    ctx: RequestContext = {}
  ): Promise<string[]> {
    if (!identityId || identityId === ANON_USER_ID) {
      return [];
    }
    return this.db
      .execute<{
        connection_id: string;
      }>(
        `select connection_id from ${WS_CONNECTIONS_TABLE} ws
         where identity_id = :identityId and ${purposeFilterSql()}`,
        { identityId },
        { wrappedConnection: ctx.connection }
      )
      .then((res) => res.map((it) => it.connection_id));
  }

  /** Primary (identity-authenticated) connections with an unexpired JWT. */
  async findPrimaryConnectionIdsByIdentityIds(
    identityIds: string[]
  ): Promise<{ connectionId: string; identityId: string }[]> {
    const uniqueIdentityIds = Array.from(
      new Set(identityIds.filter((identityId) => !!identityId))
    ).filter((identityId) => identityId !== ANON_USER_ID);
    if (!uniqueIdentityIds.length) {
      return [];
    }
    return this.db
      .execute<{ connection_id: string; identity_id: string }>(
        `select connection_id, identity_id from ${WS_CONNECTIONS_TABLE} ws
         where identity_id in (:identityIds)
           and jwt_expiry > unix_timestamp()
           and ${purposeFilterSql()}`,
        { identityIds: uniqueIdentityIds }
      )
      .then((rows) =>
        rows.map((row) => ({
          connectionId: row.connection_id,
          identityId: row.identity_id
        }))
      );
  }

  async findNotificationConnectionIdsByIdentityIds(
    identityIds: string[],
    ctx: RequestContext = {}
  ): Promise<{ connectionId: string; identityId: string }[]> {
    const uniqueIdentityIds = Array.from(
      new Set(identityIds.filter((identityId) => !!identityId))
    ).filter((identityId) => identityId !== ANON_USER_ID);
    if (!uniqueIdentityIds.length) {
      return [];
    }
    return this.db
      .execute<{ connection_id: string; identity_id: string }>(
        `select distinct recipients.connection_id, recipients.identity_id
         from (
           select connection_id, identity_id
           from ${WS_CONNECTIONS_TABLE} ws
           where identity_id in (:identityIds)
             and jwt_expiry > unix_timestamp()
             and ${purposeFilterSql()}
           union
           select subscriptions.connection_id, subscriptions.identity_id
           from ${WS_NOTIFICATION_SUBSCRIPTIONS_TABLE} subscriptions
           inner join ${WS_CONNECTIONS_TABLE} connections
             on connections.connection_id = subscriptions.connection_id
           where subscriptions.identity_id in (:identityIds)
             and subscriptions.jwt_expiry > unix_timestamp()
             and connections.jwt_expiry > unix_timestamp()
             and ${purposeFilterSql({}, 'connections')}
         ) recipients`,
        { identityIds: uniqueIdentityIds },
        { wrappedConnection: ctx.connection }
      )
      .then((rows) =>
        rows.map((row) => ({
          connectionId: row.connection_id,
          identityId: row.identity_id
        }))
      );
  }

  /** Evaluate current wave eligibility or attachment ownership/access for a queued frame. */
  async canIdentityReadQueuedResource(
    identityId: string | null,
    resource: { waveId: string } | { attachmentId: string }
  ): Promise<boolean> {
    const eligibleGroupIds =
      identityId && identityId !== ANON_USER_ID
        ? await this.userGroupsService.getGroupsUserIsEligibleFor(identityId)
        : [];
    const access = waveReadAccessSql('w', eligibleGroupIds.length > 0);
    const row =
      'waveId' in resource
        ? await this.db.oneOrNull<{ id: string }>(
            `select w.id from ${WAVES_TABLE} w where w.id = :waveId and ${access}`,
            { waveId: resource.waveId, eligibleGroupIds }
          )
        : await this.db.oneOrNull<{ id: string }>(
            `select a.id from ${ATTACHMENTS_TABLE} a where a.id = :attachmentId
           and (a.owner_profile_id = :identityId or exists (
             select 1 from ${DROP_ATTACHMENTS_TABLE} da
             inner join ${WAVES_TABLE} w on w.id = da.wave_id
             where da.attachment_id = a.id and ${access}
           ))`,
            {
              attachmentId: resource.attachmentId,
              identityId,
              eligibleGroupIds
            }
          );
    return row !== null;
  }

  /**
   * Select one delivery audience without changing identity/subscription
   * authorization. It only narrows connection ids its caller already chose,
   * so the caller's audience query owns the typing-purpose filter (typing
   * broadcasts must keep their typing sockets here).
   */
  async filterConnectionIdsByDeliveryMode(
    connectionIds: readonly string[],
    durable: boolean,
    ctx: RequestContext = {}
  ): Promise<string[]> {
    if (!connectionIds.length) return [];
    const rows = await this.db.execute<{ connection_id: string }>(
      `select distinct connection_id /* not a broadcast audience */ from ${WS_CONNECTIONS_TABLE}
       where connection_id in (:connectionIds)
         and durable_updates = :durable`,
      { connectionIds: Array.from(new Set(connectionIds)), durable },
      { wrappedConnection: ctx.connection }
    );
    return rows.map((row) => row.connection_id);
  }

  async findAllConnectionIds(ctx: RequestContext = {}): Promise<string[]> {
    return this.db
      .execute<{ connection_id: string }>(
        `
    select distinct connection_id from ${WS_CONNECTIONS_TABLE} ws
    where ${purposeFilterSql()}
    `,
        {},
        { wrappedConnection: ctx.connection }
      )
      .then((res) => res.map((it) => it.connection_id));
  }
}

export const wsConnectionRepository = new WsConnectionRepository(
  dbSupplier,
  userGroupsService
);
