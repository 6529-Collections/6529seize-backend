import { DbPoolName } from '@/db-query.options';
import type { SqlExecutor } from '@/sql-executor';
import type { TrialState, TrialStore } from '../trial-store';

const clock = 'CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000 AS UNSIGNED)';

// Offline adapter. Only the disposable test harness creates these tables.
// The state document contains decimal wei strings. Never cast them to DOUBLE.
export class SqlTrialStore implements TrialStore {
  constructor(private readonly db: SqlExecutor) {}

  async get(wallet: string): Promise<TrialState | null> {
    const row = await this.db.oneOrNull<{ document: string }>(
      `SELECT CAST(r.document AS CHAR CHARACTER SET utf8mb4) AS document
         FROM commitment_trial_heads h
         JOIN commitment_trial_revisions r USING (wallet, revision)
        WHERE h.wallet = :wallet AND h.expires_ms > ${clock}`,
      { wallet },
      { forcePool: DbPoolName.WRITE }
    );
    return row ? JSON.parse(row.document) : null;
  }

  async compareAndSet(
    wallet: string,
    expectedRevision: string | null,
    next: TrialState,
    validUntilMs: number
  ): Promise<boolean> {
    if (
      !Number.isSafeInteger(next.expiresAtMs) ||
      !Number.isSafeInteger(validUntilMs) ||
      (next.commitment &&
        (!next.commitment.simulation || next.commitment.wallet !== wallet))
    ) {
      throw new Error('Invalid trial state');
    }
    const { revision, expiresAtMs } = next;
    const document = JSON.stringify(next);
    return this.db.executeNativeQueriesInTransaction(
      async (wrappedConnection) => {
        const opts = { wrappedConnection };
        // Serialize *first* writers too. MySQL fixes CURRENT_TIMESTAMP at
        // statement start, so check both deadlines in a fresh statement
        // after acquiring the row lock, never in the waiting statement.
        await this.db.execute(
          `INSERT INTO commitment_trial_heads (wallet) VALUES (:wallet)
           ON DUPLICATE KEY UPDATE wallet = :wallet`,
          { wallet },
          opts
        );
        const result = await this.db.execute(
          `UPDATE commitment_trial_heads
              SET revision = :revision, expires_ms = :expiresAtMs
            WHERE wallet = :wallet
              AND IF(expires_ms > ${clock}, revision, NULL) <=> :expectedRevision
              AND ${clock} < :deadline`,
          {
            wallet,
            expectedRevision,
            revision,
            expiresAtMs,
            deadline: Math.min(validUntilMs, expiresAtMs)
          },
          opts
        );
        if (this.db.getAffectedRows(result) !== 1) return false;
        // Revision IDs are single-use, including after reset or expiry.
        // Failure to append the receipt rolls back the head change.
        await this.db.execute(
          `INSERT INTO commitment_trial_revisions (wallet, revision, document)
           VALUES (:wallet, :revision, :document)`,
          { wallet, revision, document },
          opts
        );
        return true;
      },
      { isolationLevel: 'READ COMMITTED' }
    );
  }
}
