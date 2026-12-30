import { NetworkMuseumPreparationError } from '@/minting-claims/memes-airdrop-policy';
import {
  DROP_FORGE_JOBS_TABLE,
  DROP_FORGE_PREPARATIONS_TABLE
} from '@/constants';
import { DropForgeJobEntity } from '@/entities/IDropForgeLaunch';
import { LaunchSafetyError } from '@/drop-forge/drop-forge.types';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { NotFoundException } from '@/exceptions';
import { DbPoolName } from '@/db-query.options';
import { PreparationAuthRequired } from '@/drop-forge/drop-forge.preparation-auth';
import { wakeDropForge } from '@/drop-forge/drop-forge.wake';
import { afterCommitMark, dropAfterCommitSince } from '@/db/after-commit';

function storedJobResult(job: DropForgeJobEntity): object | null {
  if (!job.result) return null;
  return typeof job.result === 'string' ? JSON.parse(job.result) : job.result;
}
function retainedAuthorization(
  job: DropForgeJobEntity,
  result: object | null,
  status: string
): string | null {
  if (status !== 'PENDING' || (result as { inputs?: object } | null)?.inputs)
    return null;
  return job.encrypted_auth ?? null;
}

export const resetJobError = 'Distribution reset; process again';

const jobStatusColumns = [
  'id',
  'contract',
  'claim_id',
  'kind',
  'phase_ids',
  'step',
  'status',
  'error',
  'updated_at'
] as const;

export type DropForgeJobStatus = Pick<
  DropForgeJobEntity,
  (typeof jobStatusColumns)[number]
>;

export class DropForgeJobsRepository {
  async reportOne(
    report: (
      job: DropForgeJobEntity,
      ctx: RequestContext
    ) => Promise<{ drop_id: string; pending_push_notification_ids: number[] }>,
    ctx: RequestContext,
    id?: string
  ): Promise<number[]> {
    const timer = 'DropForgeJobsRepository->reportOne';
    ctx.timer?.start(timer);
    try {
      return await sqlExecutor.executeNativeQueriesInTransaction(
        async (connection) => {
          const job = await sqlExecutor.oneOrNull<DropForgeJobEntity>(
            `SELECT * FROM ${DROP_FORGE_JOBS_TABLE} WHERE status <> 'PENDING' AND drop_id IS NULL ${id ? 'AND id = :id' : ''} ORDER BY updated_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
            { id: id ?? null },
            { wrappedConnection: connection }
          );
          if (!job) return [];
          const result = await report(job, { ...ctx, connection });
          await sqlExecutor.execute(
            `UPDATE ${DROP_FORGE_JOBS_TABLE} SET drop_id = :drop_id WHERE id = :id`,
            { id: job.id, drop_id: result.drop_id },
            { wrappedConnection: connection }
          );
          return result.pending_push_notification_ids;
        }
      );
    } finally {
      ctx.timer?.stop(timer);
    }
  }
  async find(id: string, ctx: RequestContext): Promise<DropForgeJobEntity> {
    const timer = 'DropForgeJobsRepository->find';
    ctx.timer?.start(timer);
    try {
      const row = await sqlExecutor.oneOrNull<DropForgeJobEntity>(
        `SELECT * FROM ${DROP_FORGE_JOBS_TABLE} WHERE id = :id`,
        { id },
        { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
      );
      if (!row) throw new NotFoundException('Distribution job not found');
      return row;
    } finally {
      ctx.timer?.stop(timer);
    }
  }
  latest(
    contract: string,
    claim: number,
    plan: string | undefined,
    ctx: RequestContext
  ): Promise<DropForgeJobEntity | null> {
    return this.queryLatest<DropForgeJobEntity>(
      contract,
      claim,
      plan,
      '*',
      ctx
    );
  }
  latestStatus(
    contract: string,
    claim: number,
    plan: string | undefined,
    ctx: RequestContext
  ): Promise<DropForgeJobStatus | null> {
    return this.queryLatest<DropForgeJobStatus>(
      contract,
      claim,
      plan,
      jobStatusColumns.join(', '),
      ctx
    );
  }
  private async queryLatest<T>(
    contract: string,
    claim: number,
    plan: string | undefined,
    columns: string,
    ctx: RequestContext
  ): Promise<T | null> {
    const timer = 'DropForgeJobsRepository->latest';
    ctx.timer?.start(timer);
    try {
      // Pick the ID before loading the row so the sort never carries the results JSON.
      return await sqlExecutor.oneOrNull<T>(
        `SELECT ${columns} FROM ${DROP_FORGE_JOBS_TABLE}
         WHERE id = (
           SELECT id FROM ${DROP_FORGE_JOBS_TABLE}
           WHERE contract = :contract AND claim_id = :claim AND kind = 'PROCESS_ALL'
             AND (error IS NULL OR error <> :resetJobError)
             AND NOT EXISTS (
               SELECT 1 FROM ${DROP_FORGE_PREPARATIONS_TABLE}
               WHERE id = :preparationId AND mode IN ('UNSTARTED', 'MANUAL')
             )
             ${plan ? 'AND plan_id = :plan' : ''}
           ORDER BY updated_at DESC, id DESC LIMIT 1
         )`,
        {
          contract: contract.toLowerCase(),
          claim,
          plan: plan ?? null,
          preparationId: `${contract.toLowerCase()}:${claim}`,
          resetJobError
        },
        { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
      );
    } finally {
      ctx.timer?.stop(timer);
    }
  }
  async create(
    job: DropForgeJobEntity,
    ctx: RequestContext
  ): Promise<DropForgeJobEntity> {
    if (!ctx.connection)
      return sqlExecutor.executeNativeQueriesInTransaction((connection) =>
        this.create(job, { ...ctx, connection })
      );
    const timer = 'DropForgeJobsRepository->create';
    ctx.timer?.start(timer);
    try {
      await sqlExecutor.execute(
        `INSERT IGNORE INTO ${DROP_FORGE_JOBS_TABLE} (id,contract,claim_id,kind,plan_id,phase_id,phase_ids,step,status,updated_at,encrypted_auth) VALUES (:id,:contract,:claim_id,:kind,:plan_id,:phase_id,:phase_ids,0,'PENDING',:updated_at,:encrypted_auth)`,
        {
          ...job,
          encrypted_auth: job.encrypted_auth ?? null,
          phase_ids: job.phase_ids ? JSON.stringify(job.phase_ids) : null
        },
        { wrappedConnection: ctx.connection }
      );
      const saved = await this.find(job.id, ctx);
      if (
        saved.contract !== job.contract ||
        Number(saved.claim_id) !== job.claim_id ||
        saved.kind !== job.kind ||
        saved.plan_id !== job.plan_id ||
        saved.phase_id !== job.phase_id ||
        JSON.stringify(
          typeof saved.phase_ids === 'string'
            ? JSON.parse(saved.phase_ids)
            : (saved.phase_ids ?? null)
        ) !== JSON.stringify(job.phase_ids ?? null)
      )
        throw new LaunchSafetyError(
          'Request ID already belongs to a different preparation job'
        );
      if (saved.error === resetJobError)
        throw new LaunchSafetyError(
          'Distribution was reset; start a new preparation request'
        );
      if (saved.status === 'PENDING') await this.dispatch(saved, ctx);
      return this.find(job.id, ctx);
    } finally {
      ctx.timer?.stop(timer);
    }
  }
  async resumeAuthentication(
    job: DropForgeJobEntity,
    encryptedAuth: string,
    ctx: RequestContext
  ): Promise<DropForgeJobEntity> {
    if (!ctx.connection)
      return sqlExecutor.executeNativeQueriesInTransaction((connection) =>
        this.resumeAuthentication(job, encryptedAuth, { ...ctx, connection })
      );
    await this.dispatch(job, ctx);
    await sqlExecutor.execute(
      `UPDATE ${DROP_FORGE_JOBS_TABLE} SET encrypted_auth = :encrypted_auth, status = 'PENDING', error = NULL, drop_id = NULL, updated_at = :updated_at WHERE id = :id AND status = 'AWAITING_AUTH'`,
      { id: job.id, encrypted_auth: encryptedAuth, updated_at: Date.now() },
      { wrappedConnection: ctx.connection }
    );
    return this.find(job.id, ctx);
  }
  async processOne(
    process: (job: DropForgeJobEntity, ctx: RequestContext) => Promise<object>,
    ctx: RequestContext,
    id?: string
  ): Promise<boolean> {
    const timer = 'DropForgeJobsRepository->processOne';
    ctx.timer?.start(timer);
    try {
      return await sqlExecutor.executeNativeQueriesInTransaction(
        async (connection) => {
          const txCtx = { ...ctx, connection };
          const job = await sqlExecutor.oneOrNull<DropForgeJobEntity>(
            `SELECT * FROM ${DROP_FORGE_JOBS_TABLE} WHERE status = 'PENDING' ${id ? 'AND id = :id' : ''} ORDER BY updated_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
            { id: id ?? null },
            { wrappedConnection: connection }
          );
          if (!job) return false;
          await sqlExecutor.execute('SAVEPOINT drop_forge_job', undefined, {
            wrappedConnection: connection
          });
          const savepointMark = afterCommitMark(connection);
          let status = 'COMPLETED';
          let error: string | null = null;
          let result: object | null = null;
          try {
            result = await process(job, {
              ...txCtx,
              dropForgeJobId: job.id
            } as RequestContext);
          } catch (error_) {
            await sqlExecutor.execute(
              'ROLLBACK TO SAVEPOINT drop_forge_job',
              undefined,
              { wrappedConnection: connection }
            );
            // The step's after-commit work (a shadow phase split) belongs to
            // what the savepoint undid; the job's FAILED row still commits.
            dropAfterCommitSince(connection, savepointMark);
            status =
              error_ instanceof PreparationAuthRequired
                ? 'AWAITING_AUTH'
                : 'FAILED';
            if (status === 'AWAITING_AUTH') result = storedJobResult(job);
            error =
              error_ instanceof LaunchSafetyError ||
              error_ instanceof NetworkMuseumPreparationError
                ? error_.message
                : 'Preparation failed or timed out; retry with a new request ID after checking EMMA and source data';
          }
          const continuing =
            (result as { continue?: boolean } | null)?.continue === true;
          if (continuing && status === 'COMPLETED') status = 'PENDING';
          const encryptedAuth = retainedAuthorization(job, result, status);
          await sqlExecutor.execute(
            `UPDATE ${DROP_FORGE_JOBS_TABLE} SET step = :step, status = :status, error = :error, result = :result, encrypted_auth = :encrypted_auth, updated_at = :updated_at WHERE id = :id`,
            {
              id: job.id,
              status,
              encrypted_auth: encryptedAuth,
              step:
                continuing && status === 'PENDING'
                  ? Number(job.step ?? 0) + 1
                  : Number(job.step ?? 0),
              error,
              result: result ? JSON.stringify(result) : null,
              updated_at: Date.now()
            },
            { wrappedConnection: connection }
          );
          return true;
        }
      );
    } finally {
      ctx.timer?.stop(timer);
    }
  }
  async dispatch(job: DropForgeJobEntity, ctx: RequestContext): Promise<void> {
    const current = await sqlExecutor.oneOrNull<DropForgeJobEntity>(
      `SELECT * FROM ${DROP_FORGE_JOBS_TABLE} WHERE id = :id FOR UPDATE`,
      { id: job.id },
      { wrappedConnection: ctx.connection }
    );
    if (!current) throw new NotFoundException('Distribution job not found');
    const revision = Number(current.dispatch_revision ?? 0) + 1;
    await wakeDropForge({ id: job.id, revision }, true);
    await sqlExecutor.execute(
      `UPDATE ${DROP_FORGE_JOBS_TABLE} SET dispatch_revision = :revision WHERE id = :id`,
      { id: job.id, revision },
      { wrappedConnection: ctx.connection }
    );
  }
}
export const dropForgeJobsRepository = new DropForgeJobsRepository();
