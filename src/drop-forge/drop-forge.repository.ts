import { normalizeDistributionAllocations } from '@/api/distributions/api.distributions.service';
import type { AllowlistNormalizedEntry } from '@/entities/IDistribution';
import {
  DROP_FORGE_LAUNCHES_TABLE,
  MEMES_RUNS,
  MEMES_CONTRACT,
  DROP_FORGE_SIGNERS_TABLE,
  DISTRIBUTION_TABLE,
  MINTING_CLAIMS_TABLE,
  DISTRIBUTION_NORMALIZED_TABLE,
  MINTING_MERKLE_ROOTS_TABLE
} from '@/constants';
import { fetchRankedFinalSubscriptions } from '@/api/subscriptions/api.subscriptions.db';
import { DbPoolName } from '@/db-query.options';
import {
  isPendingLaunchReport,
  LaunchRecord,
  LaunchEvent,
  LaunchData,
  LaunchState,
  DistributionRow,
  RankedSubscription,
  LaunchSafetyError,
  LaunchRevisionConflict
} from '@/drop-forge/drop-forge.types';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { NotFoundException } from '@/exceptions';
import { wakeDropForge } from '@/drop-forge/drop-forge.wake';

interface StoredLaunch extends Omit<LaunchRecord, 'data'> {
  data: string | LaunchData;
}
export const launchId = (chain: number, contract: string, claim: number) =>
  `${chain}:${contract.toLowerCase()}:${claim}`;
export function decodeLaunch(row: StoredLaunch): LaunchRecord {
  return {
    ...row,
    revision: Number(row.revision),
    updated_at: Number(row.updated_at),
    data:
      typeof row.data === 'string'
        ? (JSON.parse(row.data) as LaunchData)
        : row.data
  };
}

export class DropForgeRepository {
  async putDraft(
    id: string,
    revision: number,
    data: LaunchData,
    ctx: RequestContext
  ): Promise<LaunchRecord> {
    const timer = 'DropForgeRepository->putDraft';
    ctx.timer?.start(timer);
    try {
      return await sqlExecutor.executeNativeQueriesInTransaction(
        async (connection) => {
          const txCtx = { ...ctx, connection };
          const rows = await sqlExecutor.execute<StoredLaunch>(
            `SELECT * FROM ${DROP_FORGE_LAUNCHES_TABLE} WHERE id = :id FOR UPDATE`,
            { id },
            { wrappedConnection: connection }
          );
          if (
            id === launchId(1, MEMES_CONTRACT, data.claim_id) &&
            (await sqlExecutor.oneOrNull(
              'SELECT token FROM ' +
                MEMES_RUNS +
                ' WHERE token=:token FOR UPDATE',
              { token: data.claim_id },
              { wrappedConnection: connection }
            ))
          )
            throw new LaunchSafetyError('Extension release already armed');
          const existing = rows[0] ? decodeLaunch(rows[0]) : null;
          if ((existing?.revision ?? 0) !== revision)
            throw new LaunchRevisionConflict(
              'Launch revision changed; reload before editing'
            );
          if (existing && existing.state !== 'DRAFT')
            throw new LaunchSafetyError(
              'Only a draft launch can be edited; signed and completed ledgers cannot be reset'
            );
          const record: LaunchRecord = {
            id,
            revision,
            state: 'DRAFT',
            error: null,
            data,
            updated_at: Date.now()
          };
          await this.save(record, txCtx);
          return record;
        }
      );
    } finally {
      ctx.timer?.stop(timer);
    }
  }
  async exists(id: string, ctx: RequestContext): Promise<boolean> {
    const row = await sqlExecutor.oneOrNull<{ id: string }>(
      `SELECT id FROM ${DROP_FORGE_LAUNCHES_TABLE} WHERE id = :id`,
      { id },
      { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
    );
    return row !== null;
  }

  async find(id: string, ctx: RequestContext): Promise<LaunchRecord | null> {
    const timer = 'DropForgeRepository->find';
    ctx.timer?.start(timer);
    try {
      const row = await sqlExecutor.oneOrNull<StoredLaunch>(
        `SELECT * FROM ${DROP_FORGE_LAUNCHES_TABLE} WHERE id = :id`,
        { id },
        { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
      );
      return row ? decodeLaunch(row) : null;
    } finally {
      ctx.timer?.stop(timer);
    }
  }
  async save(
    record: LaunchRecord,
    ctx: RequestContext,
    dispatch = false
  ): Promise<void> {
    const timer = 'DropForgeRepository->save';
    ctx.timer?.start(timer);
    try {
      if (dispatch) {
        if (!ctx.connection)
          throw new LaunchSafetyError('Dispatch requires a transaction');
        await wakeDropForge({ id: record.id, revision: record.revision + 1 });
      }
      record.revision++;
      record.updated_at = Date.now();
      await sqlExecutor.execute(
        `INSERT INTO ${DROP_FORGE_LAUNCHES_TABLE} (id, revision, state, error, data, updated_at, report_pending) VALUES (:id, :revision, :state, :error, :data, :updated_at, :report_pending) ON DUPLICATE KEY UPDATE revision = VALUES(revision), state = VALUES(state), error = VALUES(error), data = VALUES(data), updated_at = VALUES(updated_at), report_pending = VALUES(report_pending)`,
        {
          ...record,
          data: JSON.stringify(record.data),
          report_pending: record.data.events.some(isPendingLaunchReport)
        },
        { wrappedConnection: ctx.connection }
      );
    } finally {
      ctx.timer?.stop(timer);
    }
  }
  async saveConfirmationProgress(
    record: LaunchRecord,
    ctx: RequestContext
  ): Promise<void> {
    if (!ctx.connection)
      throw new LaunchSafetyError(
        'Confirmation progress requires a transaction'
      );
    // The caller holds the launch row lock. Receipt progress should not
    // invalidate the revision used by operator controls.
    await sqlExecutor.execute(
      `UPDATE ${DROP_FORGE_LAUNCHES_TABLE} SET data = :data WHERE id = :id`,
      { id: record.id, data: JSON.stringify(record.data) },
      { wrappedConnection: ctx.connection }
    );
  }
  async change<T>(
    id: string,
    fn: (launch: LaunchRecord, ctx: RequestContext) => T | Promise<T>,
    parentCtx: RequestContext,
    dispatch = false
  ): Promise<T> {
    if (!parentCtx.connection)
      return sqlExecutor.executeNativeQueriesInTransaction((connection) =>
        this.change(id, fn, { ...parentCtx, connection }, dispatch)
      );
    const timer = 'DropForgeRepository->change';
    parentCtx.timer?.start(timer);
    try {
      const connection = parentCtx.connection;
      const ctx = parentCtx;
      const row = await sqlExecutor.oneOrNull<StoredLaunch>(
        `SELECT * FROM ${DROP_FORGE_LAUNCHES_TABLE} WHERE id = :id FOR UPDATE`,
        { id },
        { wrappedConnection: connection }
      );
      if (!row) throw new NotFoundException('Launch not found');
      const record = decodeLaunch(row);
      const result = await fn(record, ctx);
      record.updated_at = Date.now();
      await this.save(record, ctx, dispatch);
      return result;
    } finally {
      parentCtx.timer?.stop(timer);
    }
  }
  async active(now: number, ctx: RequestContext): Promise<LaunchRecord[]> {
    const timer = 'DropForgeRepository->active';
    ctx.timer?.start(timer);
    try {
      const rows = await sqlExecutor.execute<StoredLaunch>(
        `SELECT eligible.id, eligible.revision, eligible.state, eligible.error, eligible.data, eligible.updated_at
         FROM (
           SELECT launches.*,
             (SELECT actions.action_due
              FROM JSON_TABLE(launches.data, '$.actions[*]' COLUMNS (
                action_index FOR ORDINALITY,
                action_state VARCHAR(16) PATH '$.state',
                action_due BIGINT PATH '$.due',
                window_reported INT PATH '$.window_reported' NULL ON EMPTY
              )) actions
              WHERE actions.action_state NOT IN ('CONFIRMED', 'SKIPPED') AND COALESCE(actions.window_reported, 0) = 0
              ORDER BY actions.action_due LIMIT 1) AS next_due
           FROM ${DROP_FORGE_LAUNCHES_TABLE} launches
           WHERE (launches.state IN ('ARMED','RUNNING') OR JSON_SEARCH(launches.data, 'one', 'PENDING', NULL, '$.manual_transactions[*].state') IS NOT NULL) AND launches.report_pending = 0
         ) eligible
         WHERE (eligible.next_due IS NULL AND NOT EXISTS (
           SELECT 1 FROM JSON_TABLE(eligible.data, '$.actions[*]' COLUMNS (
             action_state VARCHAR(16) PATH '$.state'
           )) unfinished WHERE unfinished.action_state NOT IN ('CONFIRMED', 'SKIPPED')
         )) OR eligible.next_due <= :now OR JSON_SEARCH(eligible.data, 'one', 'PENDING', NULL, '$.manual_transactions[*].state') IS NOT NULL
         ORDER BY eligible.next_due ASC, eligible.id ASC LIMIT 20`,
        { now },
        { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
      );
      return rows.map(decodeLaunch);
    } finally {
      ctx.timer?.stop(timer);
    }
  }
  async reporting(ctx: RequestContext): Promise<LaunchRecord[]> {
    const timer = 'DropForgeRepository->reporting';
    ctx.timer?.start(timer);
    try {
      const rows = await sqlExecutor.execute<StoredLaunch>(
        `SELECT * FROM ${DROP_FORGE_LAUNCHES_TABLE} WHERE report_pending = 1 ORDER BY updated_at ASC LIMIT 20`,
        {},
        { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
      );
      return rows.map(decodeLaunch);
    } finally {
      ctx.timer?.stop(timer);
    }
  }
  async wallet<T>(
    id: string,
    fn: (
      pending: { launch_id: string | null; action_id: string | null },
      ctx: RequestContext
    ) => Promise<T>,
    parentCtx: RequestContext
  ): Promise<T> {
    const timer = 'DropForgeRepository->wallet';
    parentCtx.timer?.start(timer);
    try {
      return await sqlExecutor.executeNativeQueriesInTransaction(
        async (connection) => {
          const ctx = { ...parentCtx, connection };
          await sqlExecutor.execute(
            `INSERT INTO ${DROP_FORGE_SIGNERS_TABLE} (id) VALUES (:id) ON DUPLICATE KEY UPDATE id = :id`,
            { id },
            { wrappedConnection: connection }
          );
          const row = await sqlExecutor.oneOrNull<{
            launch_id: string | null;
            action_id: string | null;
          }>(
            `SELECT launch_id, action_id FROM ${DROP_FORGE_SIGNERS_TABLE} WHERE id = :id FOR UPDATE`,
            { id },
            { wrappedConnection: connection }
          );
          if (!row) throw new Error('Signer coordination row missing');
          const result = await fn(row, ctx);
          await sqlExecutor.execute(
            `UPDATE ${DROP_FORGE_SIGNERS_TABLE} SET launch_id = :launch_id, action_id = :action_id WHERE id = :id`,
            { id, ...row },
            { wrappedConnection: connection }
          );
          return result;
        }
      );
    } finally {
      parentCtx.timer?.stop(timer);
    }
  }
  async lockLaunch(id: string, ctx: RequestContext): Promise<LaunchRecord> {
    const timer = 'DropForgeRepository->lockLaunch';
    ctx.timer?.start(timer);
    try {
      const row = await sqlExecutor.oneOrNull<StoredLaunch>(
        `SELECT * FROM ${DROP_FORGE_LAUNCHES_TABLE} WHERE id = :id FOR UPDATE`,
        { id },
        { wrappedConnection: ctx.connection }
      );
      if (!row) throw new NotFoundException('Launch not found');
      return decodeLaunch(row);
    } finally {
      ctx.timer?.stop(timer);
    }
  }
  async assertPrepared(
    data: Pick<LaunchData, 'contract' | 'claim_id' | 'phases'>,
    rows: DistributionRow[],
    ctx: RequestContext
  ): Promise<void> {
    const timer = 'DropForgeRepository->assertPrepared';
    ctx.timer?.start(timer);
    try {
      const parameters = {
        contract: data.contract.toLowerCase(),
        claim: data.claim_id
      };
      const normalized = await sqlExecutor.execute<{
        wallet: string;
        airdrops: number;
        minted: number;
        allowlist: string | AllowlistNormalizedEntry[] | null;
      }>(
        `SELECT wallet, airdrops, minted, allowlist FROM ${DISTRIBUTION_NORMALIZED_TABLE} WHERE contract = :contract AND card_id = :claim`,
        parameters,
        { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
      );
      const expected = normalizeDistributionAllocations(rows);
      const allocated = normalized.filter(
        ({ wallet, airdrops, minted, allowlist }) =>
          expected.has(wallet.toLowerCase()) ||
          Number(airdrops) !== 0 ||
          !Number(minted) ||
          !(
            allowlist === '[]' ||
            (Array.isArray(allowlist) && !allowlist.length)
          )
      );
      if (
        !allocated.length ||
        allocated.length !== expected.size ||
        allocated.some(({ wallet, airdrops, allowlist }) => {
          const key = wallet.toLowerCase();
          const allocation = expected.get(key);
          expected.delete(key);
          const entries =
            typeof allowlist === 'string'
              ? (JSON.parse(allowlist) as AllowlistNormalizedEntry[] | null)
              : allowlist;
          return (
            Number(airdrops) !== allocation?.airdrops ||
            !entries ||
            !sameAllowlist(entries, allocation.allowlist)
          );
        })
      )
        throw new LaunchSafetyError(
          'Finalize the current distribution before arming'
        );
      const roots = await sqlExecutor.execute<{
        phase: string;
        merkle_root: string;
      }>(
        `SELECT phase, merkle_root FROM ${MINTING_MERKLE_ROOTS_TABLE} WHERE contract = :contract AND card_id = :claim`,
        parameters,
        { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
      );
      for (const phase of data.phases) {
        if (
          phase.root !== '0x' + '0'.repeat(64) &&
          roots.find((row) => row.phase === phase.name)?.merkle_root !==
            phase.root
        )
          throw new LaunchSafetyError(
            'Stored minting proofs do not match the prepared distribution'
          );
      }
    } finally {
      ctx.timer?.stop(timer);
    }
  }
  async lockClaim(
    contract: string,
    claim: number,
    ctx: RequestContext
  ): Promise<boolean> {
    if (!ctx.connection) throw new Error('Claim lock requires a transaction');
    const row = await sqlExecutor.oneOrNull(
      `SELECT claim_id FROM ${MINTING_CLAIMS_TABLE} WHERE contract = :contract AND claim_id = :claim FOR UPDATE`,
      { contract: contract.toLowerCase(), claim },
      { wrappedConnection: ctx.connection }
    );
    return row !== null;
  }

  async source(
    contract: string,
    claim: number,
    ctx: RequestContext
  ): Promise<{
    metadata: string;
    edition: number;
    rows: DistributionRow[];
    subscriptions?: RankedSubscription[];
  }> {
    const timer = 'DropForgeRepository->source';
    ctx.timer?.start(timer);
    try {
      const parameters = { contract: contract.toLowerCase(), claim };
      const metadata = await sqlExecutor.oneOrNull<{
        metadata_location: string;
        edition_size: number;
      }>(
        `SELECT metadata_location, edition_size FROM ${MINTING_CLAIMS_TABLE} WHERE contract = :contract AND claim_id = :claim`,
        parameters,
        { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
      );
      if (!metadata?.edition_size)
        throw new NotFoundException(
          'Published claim metadata and edition size are required'
        );
      const rows = await sqlExecutor.execute<DistributionRow>(
        `SELECT phase, wallet, count, count_airdrop, count_allowlist FROM ${DISTRIBUTION_TABLE} WHERE contract = :contract AND card_id = :claim ORDER BY phase, wallet`,
        parameters,
        { wrappedConnection: ctx.connection, forcePool: DbPoolName.WRITE }
      );
      const subscriptions = await fetchRankedFinalSubscriptions(
        contract,
        claim,
        ctx
      );
      return {
        metadata: metadata.metadata_location ?? '',
        edition: Number(metadata.edition_size),
        rows,
        subscriptions
      };
    } finally {
      ctx.timer?.stop(timer);
    }
  }
}
function sameAllowlist(
  stored: AllowlistNormalizedEntry[],
  expected: AllowlistNormalizedEntry[]
): boolean {
  const byPhase = new Map(stored.map((entry) => [entry.phase, entry]));
  return (
    stored.length === expected.length &&
    expected.every((entry) => {
      const saved = byPhase.get(entry.phase);
      return (
        saved?.spots === entry.spots &&
        saved.spots_airdrop === entry.spots_airdrop &&
        saved.spots_allowlist === entry.spots_allowlist
      );
    })
  );
}

export const dropForgeRepository = new DropForgeRepository();
export function addLaunchEvent(
  record: LaunchRecord,
  content: string,
  error = false,
  details?: Pick<
    LaunchEvent,
    | 'audit_only'
    | 'formatted'
    | 'phase_summary'
    | 'phase_incomplete_summary'
    | 'fee_wei'
    | 'airdrop_counts'
    | 'planned_airdrop'
    | 'next_wallet_retry'
    | 'attempt_id'
  >
): void {
  record.data.events.push({
    ...details,
    id: `${record.id}:${record.data.events.length}`,
    content,
    error,
    at: Date.now()
  });
}
export function setLaunchState(
  record: LaunchRecord,
  state: LaunchState,
  message: string
): void {
  if (record.state === state && record.error === message) return;
  if (record.state === 'COMPLETED' || record.state === 'CANCELLED') {
    // Reconciliation can still discover a failure after cancellation, but it
    // must never reopen the terminal ledger for RESUME.
    if (!record.data.events.some((event) => event.content === message))
      addLaunchEvent(record, message, state === 'BLOCKED');
    return;
  }
  record.state = state;
  record.error = state === 'BLOCKED' ? message : null;
  const last = record.data.events.at(-1);
  if (last?.content !== message || !last.error)
    addLaunchEvent(record, message, state === 'BLOCKED');
}
