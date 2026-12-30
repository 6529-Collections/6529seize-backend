import { DbPoolName } from '@/db-query.options';
import type { SqlExecutor } from '@/sql-executor';
import { txHashOf } from '@/tests/fixtures/nft-transfer-log.fixture';
import { StateAuditDb } from './state-audit.db';

function fixture() {
  const execute = jest.fn().mockResolvedValue([]);
  const db = new StateAuditDb(() => ({ execute }) as unknown as SqlExecutor);
  return { db, execute };
}

it('reads disjoint out-of-window batches on the read pool and sorts normalized IDs numerically', async () => {
  const { db, execute } = fixture();
  const hashes = Array.from({ length: 251 }, (_, i) => txHashOf(i));
  const row = {
    transaction: hashes[0],
    contract: 'c',
    block: 99,
    from_address: 'a',
    to_address: 'b',
    token_count: 1
  };
  execute.mockResolvedValueOnce([]).mockResolvedValueOnce([
    { ...row, token_id: '10' },
    { ...row, token_id: '9' }
  ]);
  const rows = await db.readLedgerRows('c', 100, 110, [
    ...hashes,
    hashes[0].toUpperCase()
  ]);
  expect(rows.map((r) => r.token_id)).toEqual(['9', '10']);
  expect(execute).toHaveBeenCalledTimes(3);
  [hashes.slice(0, 250), hashes.slice(250)].forEach((batch, i) => {
    expect(execute).toHaveBeenNthCalledWith(
      i + 2,
      expect.stringContaining('transaction IN (:hashes)'),
      { contract: 'c', fromBlock: 100, toBlock: 110, hashes: batch },
      { forcePool: DbPoolName.READ }
    );
    expect(execute.mock.calls[i + 1][0]).toContain(
      'block < :fromBlock OR block > :toBlock'
    );
  });
});

it('avoids empty hash queries and checks pending owners on the read pool', async () => {
  const { db, execute } = fixture();
  await db.readLedgerRows('c', 100, 110, []);
  expect(execute).toHaveBeenCalledTimes(1);
  execute.mockResolvedValueOnce([{ wallet: 'a' }]);
  expect(await db.hasPendingOwners(['a'])).toBe(true);
  expect(execute).toHaveBeenLastCalledWith(
    expect.stringContaining("consumer = 'owners' AND wallet IN (:wallets)"),
    { wallets: ['a'] },
    { forcePool: DbPoolName.READ }
  );
});
