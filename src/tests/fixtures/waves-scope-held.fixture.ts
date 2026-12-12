import { createHash } from 'node:crypto';
import { WAVES_CHAIN_MIRROR_WAVES_TABLE, WAVES_TABLE } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import {
  CHAIN_WAVES_TABLE_NAME,
  IMPORTED_ORIGIN
} from '@/waves-chain-index/waves-chain-mapping';
import {
  MAIN_STAGE_WAVE_ID_ENV,
  WAVES_FREEZE_AT_ENV,
  WAVES_SWITCH_ON_AT_ENV
} from '@/waves-freeze/waves-freeze';

/**
 * Two of the ways 6529.io's own tables show that the chain holds an
 * imported wave (src/waves-scope/waves-scope-held.ts): the chain index
 * names it, or the chain mirror has a record of writing it. The third, a
 * decision made on the chain, is the decision's own row.
 */
export type ChainHold = 'the index' | 'the mirror';

export const CHAIN_HOLDS: readonly ChainHold[] = ['the index', 'the mirror'];

/** Writes the row `way` reads: the chain holds the imported wave `waveId`. */
export async function holdOnChain(
  waveId: string,
  way: ChainHold
): Promise<void> {
  const chainWaveId = `0x${createHash('sha256').update(waveId).digest('hex')}`;
  await sqlExecutor.execute(
    way === 'the index'
      ? `insert into ${CHAIN_WAVES_TABLE_NAME}
           (wave_id, legacy_id, status, members_only, origin, height, generation, data)
         values (:chainWaveId, :waveId, 'open', false, :origin, 1, 1, '{}')`
      : `insert into ${WAVES_CHAIN_MIRROR_WAVES_TABLE}
           (chain_wave_id, wave_id, updated_at)
         values (:chainWaveId, :waveId, 1)`,
    { chainWaveId, waveId, origin: IMPORTED_ORIGIN }
  );
}

/** Every setting that freezes waves, switches them on or keeps the Main Stage. */
const WAVES_SETTINGS = [
  WAVES_FREEZE_AT_ENV,
  WAVES_SWITCH_ON_AT_ENV,
  MAIN_STAGE_WAVE_ID_ENV,
  'FEATURE_WAVES_FROZEN',
  'FEATURE_WAVES_ON_CHAIN',
  'FEATURE_WAVES_FREEZE_KEEP_MAIN_STAGE'
] as const;

/**
 * For each test of the enclosing describe: waves frozen since `freezeAt`
 * (WAVES_FREEZE_AT), not switched on, and no Main Stage kept running. The
 * settings are put back after each test.
 */
export function wavesFrozenBeforeSwitchOn(freezeAt: number): void {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const name of WAVES_SETTINGS) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    process.env[WAVES_FREEZE_AT_ENV] = new Date(freezeAt).toISOString();
  });
  afterEach(() => {
    for (const name of WAVES_SETTINGS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });
}

/**
 * Two ways the chain mirror rewrites an imported wave's row, each a reason
 * the rule alone keeps the wave on 6529.io: the chain's read group makes
 * it members-only, or the chain closed it (chat off, with no admin group
 * to post in).
 */
export type MirroredPolicy = 'members-only' | 'closed';

export const MIRRORED_POLICIES: readonly MirroredPolicy[] = [
  'members-only',
  'closed'
];

/** Each mirrored policy with each way the chain's hold is read. */
export const HELD_CASES = MIRRORED_POLICIES.flatMap((policy) =>
  CHAIN_HOLDS.map((way) => [policy, way] as const)
);

/**
 * Writes `policy` into the wave's row as the chain mirror does; a
 * members-only wave is read by `readGroupId`. Its chat and admin groups
 * are cleared, so that policy is the wave's only reason to stay.
 */
export async function writeMirroredPolicy(
  waveId: string,
  policy: MirroredPolicy,
  readGroupId: string
): Promise<void> {
  await sqlExecutor.execute(
    `update ${WAVES_TABLE}
        set visibility_group_id = :visibility, chat_enabled = :chatEnabled,
            chat_group_id = null, admin_group_id = null
      where id = :waveId`,
    {
      waveId,
      visibility: policy === 'members-only' ? readGroupId : null,
      chatEnabled: policy === 'members-only'
    }
  );
}
