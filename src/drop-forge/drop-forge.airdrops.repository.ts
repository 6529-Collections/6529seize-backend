import { DROP_FORGE_AIRDROPS_TABLE as table } from '@/constants';
import { DbPoolName } from '@/db-query.options';
import { sqlExecutor } from '@/sql-executor';
import type { RequestContext } from '@/request.context';
import type { ApiDropForgeAirdropBatch as Batch } from '@/api/generated/models/ApiDropForgeAirdropBatch';

export type AirdropAttempt = {
  id: string;
  wallet: string;
  nonce: number;
  batches: Batch[];
  hash?: string;
  submission?: { nonce: number; digest: string };
  replacement_hash?: string;
  confirmed?: boolean;
};

function options(ctx: RequestContext) {
  if (!ctx.connection)
    throw new Error('Airdrop reservation requires a transaction');
  return { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE };
}

// Call under the same signer lock used for automatic dispatch. No Launch row
// or configured signing key is necessary for a manual-only claim.
export const airdropAttempts = {
  async list(
    launchId: string,
    ctx: RequestContext,
    mode: 'lock' | 'snapshot' = 'lock'
  ): Promise<AirdropAttempt[]> {
    const rows = await sqlExecutor.execute<AirdropAttempt>(
      `SELECT id,wallet,nonce,batches,hash,confirmed,submission,replacement_hash FROM ${table} WHERE launch_id=:launchId${mode === 'lock' ? ' FOR UPDATE' : ''}`,
      { launchId },
      mode === 'lock'
        ? options(ctx)
        : { forcePool: DbPoolName.WRITE, wrappedConnection: ctx.connection }
    );
    return rows.map((row) => ({
      ...row,
      hash: row.hash ?? undefined,
      replacement_hash: row.replacement_hash ?? undefined,
      submission:
        typeof row.submission === 'string'
          ? JSON.parse(row.submission)
          : (row.submission ?? undefined),
      batches:
        typeof row.batches === 'string' ? JSON.parse(row.batches) : row.batches
    }));
  },
  async insert(
    launchId: string,
    chainId: number,
    attempt: AirdropAttempt,
    ctx: RequestContext
  ) {
    await sqlExecutor.execute(
      `INSERT INTO ${table} (id,launch_id,chain_id,wallet,nonce,batches) VALUES (:id,:launchId,:chainId,:wallet,:nonce,:batches)`,
      {
        ...attempt,
        launchId,
        chainId,
        batches: JSON.stringify(attempt.batches)
      },
      options(ctx)
    );
  },
  async record(id: string, hash: string, ctx: RequestContext) {
    await sqlExecutor.execute(
      `UPDATE ${table} SET hash=:hash WHERE id=:id AND hash IS NULL`,
      { id, hash },
      options(ctx)
    );
  },
  async rememberSubmission(
    id: string,
    submission: NonNullable<AirdropAttempt['submission']>,
    ctx: RequestContext
  ) {
    await sqlExecutor.execute(
      `UPDATE ${table} SET submission=:submission WHERE id=:id AND submission IS NULL`,
      { id, submission: JSON.stringify(submission) },
      options(ctx)
    );
  },
  async candidate(id: string, hash: string, ctx: RequestContext) {
    await sqlExecutor.execute(
      `UPDATE ${table} SET replacement_hash=:hash WHERE id=:id AND confirmed=0`,
      { id, hash },
      options(ctx)
    );
  },
  async adopt(id: string, hash: string, ctx: RequestContext) {
    await sqlExecutor.execute(
      `UPDATE ${table} SET hash=:hash, replacement_hash=NULL WHERE id=:id AND confirmed=0`,
      { id, hash },
      options(ctx)
    );
  },
  async confirm(id: string, ctx: RequestContext) {
    await sqlExecutor.execute(
      `UPDATE ${table} SET confirmed=1, replacement_hash=NULL WHERE id=:id`,
      { id },
      options(ctx)
    );
  },
  async release(id: string, ctx: RequestContext) {
    await sqlExecutor.execute(
      `DELETE FROM ${table} WHERE id=:id AND confirmed=0`,
      { id },
      options(ctx)
    );
  }
};
