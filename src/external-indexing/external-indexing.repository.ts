import { dbSupplier, LazyDbAccessCompatibleService } from '../sql-executor';
import { RequestContext } from '../request.context';
import { EXTERNAL_INDEXED_CONTRACTS_TABLE } from '@/constants';
import {
  ExternalIndexedContractEntity,
  IndexedContractStatus
} from '../entities/IExternalIndexedContract';
import { Time } from '../time';

export class ExternalIndexingRepository extends LazyDbAccessCompatibleService {
  public async upsertOrSelectCollection(
    {
      chain,
      contract
    }: {
      chain: number;
      contract: string;
    },
    ctx: RequestContext
  ): Promise<ExternalIndexedContractEntity> {
    const timerKey = `${this.constructor.name}->upsertOrSelectCollection`;
    ctx.timer?.start(timerKey);
    try {
      const partition = `${chain}:${contract.toLowerCase()}`;
      const now_ms = Time.currentMillis();

      await this.db.execute(
        `
      INSERT INTO ${EXTERNAL_INDEXED_CONTRACTS_TABLE} (
        \`partition\`,
        chain,
        contract,
        status,
        last_indexed_block,
        safe_head_block,
        last_event_time,
        indexed_since_block,
        lag_blocks,
        lag_seconds,
        snapshot_lock_owner,
        snapshot_lock_at,
        snapshot_target_block,
        created_at,
        updated_at
      ) VALUES (
        :partition,
        :chain,
        :contract_lc,
        '${IndexedContractStatus.WAITING_FOR_SNAPSHOTTING}',
        0,
        0,
        :now_ms,
        0,
        0,
        0,
        NULL,
        NULL,
        NULL,
        :now_ms,
        :now_ms
      )
      ON DUPLICATE KEY UPDATE
        \`partition\` = \`partition\`
      `,
        {
          partition,
          chain,
          contract_lc: contract.toLowerCase(),
          now_ms
        },
        { wrappedConnection: ctx.connection }
      );

      return (await this.db.oneOrNull<ExternalIndexedContractEntity>(
        `
      SELECT
        *
      FROM ${EXTERNAL_INDEXED_CONTRACTS_TABLE}
      WHERE \`partition\` = :partition
      LIMIT 1
      `,
        { partition },
        { wrappedConnection: ctx.connection }
      ))!;
    } finally {
      ctx.timer?.stop(timerKey);
    }
  }
}

export const externalIndexingRepository = new ExternalIndexingRepository(
  dbSupplier
);
