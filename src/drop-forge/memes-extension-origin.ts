import { MEMES_CONTRACT, MEMES_OPERATIONS } from '@/constants';
import { DbPoolName } from '@/db-query.options';
import type { Transaction } from '@/entities/ITransaction';
import { Logger } from '@/logging';
import { sqlExecutor } from '@/sql-executor';

const logger = Logger.get('MEMES_ORIGIN');
const isMeme = (t: Transaction) =>
  t.contract.toLowerCase() === MEMES_CONTRACT.toLowerCase();

// A claim alone does not establish origin. Both cursors must retry a block
// containing an ambiguous mint until the original send hash is recovered.
export async function legacyAirdrops(
  rows: Transaction[]
): Promise<Transaction[]> {
  const tokens = Array.from(
    new Set(rows.filter(isMeme).map((t) => t.token_id))
  );
  if (!tokens.length) return rows;
  const origins = await sqlExecutor.execute<{
    token: number;
    tx_hash: string | null;
    block_hash: string | null;
  }>(
    'SELECT token,tx_hash,block_hash FROM ' +
      MEMES_OPERATIONS +
      " WHERE step='initialize' AND token IN (:tokens)",
    { tokens },
    { forcePool: DbPoolName.WRITE }
  );
  const byToken = new Map(origins.map((o) => [Number(o.token), o]));
  const legacy = rows.filter((t) => {
    if (!isMeme(t)) return true;
    const origin = byToken.get(Number(t.token_id));
    if (!origin) return true;
    if (origin.block_hash) return false;
    if (!origin.tx_hash)
      throw new Error(
        'Resolve ambiguous Memes initialization before redemption for card ' +
          t.token_id
      );
    return origin.tx_hash.toLowerCase() !== t.transaction.toLowerCase();
  });
  if (legacy.length !== rows.length)
    logger.info(
      'Extension mint rows excluded from automatic redemption: ' +
        (rows.length - legacy.length)
    );
  return legacy;
}
