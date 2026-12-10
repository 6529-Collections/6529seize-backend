import {
  COMPETITION_ENTRIES_TABLE,
  COMPETITION_VOTES_TABLE,
  COMPETITIONS_TABLE,
  DROPS_TABLE,
  VOTING_CREDIT_RELEASES_TABLE,
  VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE
} from '@/constants';
import { stableUuid } from '@/competitions/competition-id';
import { competitionPayloadHash } from '@/competitions/competition-command-identity';
import type { RequestContext } from '@/request.context';
import { dbSupplier, LazyDbAccessCompatibleService } from '@/sql-executor';
import type { VotingCreditReleaseEntity } from '@/entities/IVotingCreditRelease';
import type { VotingCreditsReturnedNotificationData } from './user-notification.types';
import { Logger } from '@/logging';

/**
 * The key of an edit's credit release: the lowercase hex sha256 of the
 * edit's signed message as a JSON string, quotes included
 * (`sha256(JSON.stringify(signature.message))`). The message is the
 * canonical, checked `6529-competition-v1` envelope stored with the
 * revision, and its nonce is single-use, so every edit has one key that any
 * node holding the revision can recompute. The release id is then
 * `uuidv5("credit-release:<entry_id>:edit:<key>", namespace = competition_id)`.
 * Unlike the signature's own encoding (hex case, compact form, s value,
 * contract-wallet wrappers), the message cannot vary.
 */
export function competitionEditReleaseKey(signedMessage: string): string {
  return competitionPayloadHash(signedMessage);
}

/**
 * A credit release's id: the entry's one win-or-deletion release, or an
 * edit's own release keyed by `competitionEditReleaseKey`.
 */
export function creditReleaseId(
  competitionId: string,
  entryId: string,
  editKey?: string
): string {
  return stableUuid(
    competitionId,
    editKey === undefined
      ? `credit-release:${entryId}`
      : `credit-release:${entryId}:edit:${editKey}`
  );
}

export const CREDIT_RETURN_BATCH_SIZE = 100;
export const CREDIT_RETURN_MAX_ATTEMPTS = 10;
export type CreditReturnDeliveryStats = {
  oldest_pending_at: number | null;
  pending_releases: number;
  failed_releases: number;
};
type Recipient = { voter_profile_id: string; amount: number };
type Release = Omit<VotingCreditReleaseEntity, 'context'> & {
  context: VotingCreditReleaseEntity['context'] | string;
};

export class VotingCreditReturnsDb extends LazyDbAccessCompatibleService {
  private readonly logger = Logger.get(this.constructor.name);
  private async query<T>(
    operation: string,
    sql: string,
    params: Record<string, unknown>,
    ctx: RequestContext
  ): Promise<T[]> {
    const name = `${this.constructor.name}->${operation}`;
    ctx.timer?.start(name);
    try {
      return await this.db.execute<T>(sql, params, {
        wrappedConnection: ctx.connection
      });
    } finally {
      ctx.timer?.stop(name);
    }
  }

  /** Caller holds the competition lock. Only ACTIVE entries consume credit;
   * winning and deletion are mutually exclusive releases for this entry ID.
   * A later deletion of a winner must never create another refund notice.
   * An author's edit resets the votes but keeps the entry, so each edit is
   * its own release (`editKey`: `competitionEditReleaseKey` of the edit's
   * signed message, derivable from the stored revision), beside the entry's one
   * win-or-deletion release. The author's own vote gets no edit notice.
   * Never hydrate voters or publish here. */
  public async capture(
    params: {
      competitionId: string;
      entryId: string;
      reason: VotingCreditsReturnedNotificationData['reason'];
      actorId?: string | null;
      occurredAt: number;
      editKey?: string;
    },
    ctx: RequestContext
  ): Promise<void> {
    if (!ctx.connection)
      throw new Error('Credit release requires a transaction');
    const { editKey, ...release } = params;
    if ((release.reason === 'AUTHOR_EDITED') !== (editKey !== undefined))
      throw new Error(
        'An edit release, and only an edit release, has an edit key'
      );
    const values = {
      ...release,
      actorId: release.actorId ?? null,
      releaseId: creditReleaseId(
        release.competitionId,
        release.entryId,
        editKey
      )
    };
    const inserted = await this.query(
      'captureRelease',
      `insert ignore into ${VOTING_CREDIT_RELEASES_TABLE}
       (id,context,after_profile_id,created_at,next_attempt_at,attempts,completed_at)
       select :releaseId,json_object('event_id',:releaseId,'reason',:reason,
         'wave_id',e.wave_id,'competition_id',c.id,'competition_title',c.title,
         'entry_id',e.id,'drop_id',e.drop_id,
         'submission_title',coalesce(nullif(trim(d.title),''),concat('Submission #',d.serial_no)),
         'credit_type',json_unquote(json_extract(c.voting_config,'$.credit_type')),
         'released_at',:occurredAt),'',:occurredAt,:occurredAt,0,null
       from ${COMPETITION_ENTRIES_TABLE} e
       join ${COMPETITIONS_TABLE} c on c.id=e.competition_id
       join ${DROPS_TABLE} d on d.id=e.drop_id
       where e.id=:entryId and e.competition_id=:competitionId and e.status='ACTIVE'
         and json_unquote(json_extract(c.voting_config,'$.credit_scope'))='WAVE'
         and (:reason='WIN' or e.submitter_id=:actorId)
         and exists(select 1 from ${COMPETITION_VOTES_TABLE} v
           where v.competition_id=c.id and v.entry_id=e.id and v.value<>0
             and (:reason<>'AUTHOR_EDITED' or v.voter_profile_id<>e.submitter_id))`,
      values,
      ctx
    );
    // A replay must not repopulate snapshots already consumed by the worker.
    if (this.db.getAffectedRows(inserted) === 0) return;
    await this.query(
      'captureRecipients',
      `insert ignore into ${VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE}
       (release_id,voter_profile_id,amount)
       select r.id,v.voter_profile_id,abs(v.value)
       from ${VOTING_CREDIT_RELEASES_TABLE} r
       join ${COMPETITION_VOTES_TABLE} v on v.competition_id=:competitionId and v.entry_id=:entryId
       where r.id=:releaseId and r.completed_at is null and v.value<>0
         -- The artist is not told about their own edit.
         and (:reason<>'AUTHOR_EDITED' or v.voter_profile_id<>:actorId)`,
      values,
      ctx
    );
  }

  /** Row lock, notification writes, push outbox and cursor commit together.
   * A crash simply rolls back this bounded page. Other jobs can skip its lock. */
  public async processBatch(
    deliver: (
      notifications: {
        recipientId: string;
        data: VotingCreditsReturnedNotificationData;
      }[],
      ctx: RequestContext
    ) => Promise<void>,
    now: number,
    ctx: RequestContext = {}
  ): Promise<boolean> {
    if (ctx.connection)
      throw new Error('Credit-return processing owns its transaction');
    let releaseId: string | undefined;
    try {
      return await this.executeNativeQueriesInTransaction(
        async (connection) => {
          const tx = { ...ctx, connection };
          const [release] = await this.query<Release>(
            'claimRelease',
            `select id,context,after_profile_id,created_at,next_attempt_at,attempts,completed_at,dead_lettered_at
           from ${VOTING_CREDIT_RELEASES_TABLE}
           where completed_at is null and dead_lettered_at is null and next_attempt_at<=:now
           order by next_attempt_at,id limit 1 for update skip locked`,
            { now },
            tx
          );
          if (!release) return false;
          releaseId = release.id;
          const context: VotingCreditReleaseEntity['context'] =
            typeof release.context === 'string'
              ? JSON.parse(release.context)
              : release.context;
          const recipients = await this.query<Recipient>(
            'readRecipients',
            `select voter_profile_id,amount from ${VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE}
           where release_id=:id and voter_profile_id>:afterId
           order by voter_profile_id limit ${CREDIT_RETURN_BATCH_SIZE}`,
            { id: release.id, afterId: release.after_profile_id },
            tx
          );
          await deliver(
            recipients.map((recipient) => ({
              recipientId: recipient.voter_profile_id,
              data: { ...context, amount: Number(recipient.amount) }
            })),
            tx
          );
          if (recipients.length)
            await this.query(
              'deleteDeliveredRecipients',
              `delete from ${VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE} where release_id=:id and voter_profile_id in (:profileIds)`,
              {
                id: release.id,
                profileIds: recipients.map(
                  (recipient) => recipient.voter_profile_id
                )
              },
              tx
            );
          await this.query(
            'advanceRelease',
            `update ${VOTING_CREDIT_RELEASES_TABLE} set after_profile_id=:afterId,
           completed_at=:completedAt,attempts=0 where id=:id`,
            {
              id: release.id,
              afterId:
                recipients.at(-1)?.voter_profile_id ?? release.after_profile_id,
              completedAt:
                recipients.length < CREDIT_RETURN_BATCH_SIZE ? now : null
            },
            tx
          );
          return true;
        },
        { isolationLevel: 'READ COMMITTED' }
      );
    } catch (error) {
      if (releaseId) {
        try {
          await this.query(
            'deferRelease',
            `update ${VOTING_CREDIT_RELEASES_TABLE} set next_attempt_at=:retryAt,
         dead_lettered_at=if(attempts+1>=:maxAttempts,:now,null),
         attempts=attempts+1 where id=:id and completed_at is null`,
            {
              id: releaseId,
              retryAt: now + 60_000,
              now,
              maxAttempts: CREDIT_RETURN_MAX_ATTEMPTS
            },
            ctx
          );
        } catch (deferError) {
          this.logger.error('voting_credit_return_defer_failed', {
            release_id: releaseId,
            error_name:
              deferError instanceof Error ? deferError.name : 'UNKNOWN'
          });
        }
      }
      throw error;
    }
  }

  public async deliveryStats(
    ctx: RequestContext
  ): Promise<CreditReturnDeliveryStats> {
    const [row] = await this.query<CreditReturnDeliveryStats>(
      'deliveryStats',
      `select min(if(dead_lettered_at is null,created_at,null)) as oldest_pending_at,
       coalesce(sum(dead_lettered_at is null),0) as pending_releases,
       coalesce(sum(dead_lettered_at is not null),0) as failed_releases
       from ${VOTING_CREDIT_RELEASES_TABLE} where completed_at is null`,
      {},
      ctx
    );
    return {
      oldest_pending_at:
        row?.oldest_pending_at == null ? null : Number(row.oldest_pending_at),
      pending_releases: Number(row?.pending_releases ?? 0),
      failed_releases: Number(row?.failed_releases ?? 0)
    };
  }

  /** A submission edit made on the chain reset the votes on the version it
   * replaced, so their credit is free: one release per edit, named by the
   * entry and the replaced version, with the voters and amounts the chain
   * mirror read (the author left out). Written once: a replay adds nothing.
   * Like capture, only for an ACTIVE entry whose credit is the wave's.
   * Caller holds the decision's transaction. Never hydrate or publish here. */
  public async captureChainEdit(
    params: {
      competitionId: string;
      entryId: string;
      replacedEntryId: string;
      occurredAt: number;
      recipients: readonly { voterProfileId: string; amount: number }[];
    },
    ctx: RequestContext
  ): Promise<boolean> {
    if (!ctx.connection)
      throw new Error('Credit release requires a transaction');
    const recipients = params.recipients.filter((r) => r.amount > 0);
    if (!recipients.length) return false;
    const releaseId = stableUuid(
      params.competitionId,
      `credit-release:${params.entryId}:chain-edit:${params.replacedEntryId}`
    );
    const inserted = await this.query(
      'captureChainEditRelease',
      `insert ignore into ${VOTING_CREDIT_RELEASES_TABLE}
       (id,context,after_profile_id,created_at,next_attempt_at,attempts,completed_at)
       select :releaseId,json_object('event_id',:releaseId,'reason','AUTHOR_EDITED',
         'wave_id',e.wave_id,'competition_id',c.id,'competition_title',c.title,
         'entry_id',e.id,'drop_id',e.drop_id,
         'submission_title',coalesce(nullif(trim(d.title),''),concat('Submission #',d.serial_no)),
         'credit_type',json_unquote(json_extract(c.voting_config,'$.credit_type')),
         'released_at',:occurredAt),'',:occurredAt,:occurredAt,0,null
       from ${COMPETITION_ENTRIES_TABLE} e
       join ${COMPETITIONS_TABLE} c on c.id=e.competition_id
       join ${DROPS_TABLE} d on d.id=e.drop_id
       where e.id=:entryId and e.competition_id=:competitionId and e.status='ACTIVE'
         and json_unquote(json_extract(c.voting_config,'$.credit_scope'))='WAVE'`,
      {
        releaseId,
        competitionId: params.competitionId,
        entryId: params.entryId,
        occurredAt: params.occurredAt
      },
      ctx
    );
    if (this.db.getAffectedRows(inserted) === 0) return false;
    await this.query(
      'captureChainEditRecipients',
      `insert ignore into ${VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE}
       (release_id,voter_profile_id,amount) values ${recipients
         .map((_, i) => `(:releaseId,:voter${i},:amount${i})`)
         .join(',')}`,
      Object.fromEntries([
        ['releaseId', releaseId],
        ...recipients.flatMap((r, i) => [
          [`voter${i}`, r.voterProfileId],
          [`amount${i}`, r.amount]
        ])
      ]),
      ctx
    );
    return true;
  }
}

export const votingCreditReturnsDb = new VotingCreditReturnsDb(dbSupplier);
