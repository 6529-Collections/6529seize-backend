import { SqlExecutor } from '@/sql-executor';
import { WavesIndexNetworkGate } from './chain-id.gates';

type MockDb = Pick<SqlExecutor, 'execute'> & { execute: jest.Mock };

const NETWORK = `0x${'be'.repeat(32)}`;

/** An executor whose data dictionary and state row are as given. */
function aDb({
  table = true,
  row = true,
  network = NETWORK as string | null
}: { table?: boolean; row?: boolean; network?: string | null } = {}): MockDb {
  return {
    execute: jest.fn(async (sql: string) => {
      if (sql.includes('information_schema')) {
        return table ? [{ name: 'waves_chain_index_state' }] : [];
      }
      return row ? [{ network }] : [];
    })
  } as unknown as MockDb;
}

describe('WavesIndexNetworkGate', () => {
  it('is closed without the state table, asking only the data dictionary', async () => {
    const db = aDb({ table: false });
    expect(await new WavesIndexNetworkGate().isOpen(db, null)).toBe(false);
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(db.execute.mock.calls[0][0]).toContain('information_schema');
  });

  it('is closed without the state row', async () => {
    expect(
      await new WavesIndexNetworkGate().isOpen(aDb({ row: false }), null)
    ).toBe(false);
  });

  it('is open on any network when none is expected, read in full or not', async () => {
    for (const network of [NETWORK, `0x${'de'.repeat(32)}`, null]) {
      expect(
        await new WavesIndexNetworkGate().isOpen(aDb({ network }), null)
      ).toBe(true);
    }
  });

  it('is open only on the expected network, compared trimmed and lowercase', async () => {
    const gate = () => new WavesIndexNetworkGate();
    expect(
      await gate().isOpen(
        aDb({ network: ` ${NETWORK.toUpperCase().replace('0X', '0x')} ` }),
        NETWORK
      )
    ).toBe(true);
    expect(
      await gate().isOpen(aDb({ network: `0x${'de'.repeat(32)}` }), NETWORK)
    ).toBe(false);
    expect(await gate().isOpen(aDb({ network: null }), NETWORK)).toBe(false);
  });

  it('keeps a reading for its time, open briefly and closed longer, and for its expected network only', async () => {
    let now = 1_000;
    const gate = new WavesIndexNetworkGate(5_000, 30_000, () => now);
    const db = aDb();
    const other = `0x${'de'.repeat(32)}`;
    expect(await gate.isOpen(db, NETWORK)).toBe(true);
    now += 4_999;
    expect(await gate.isOpen(db, NETWORK)).toBe(true);
    expect(db.execute).toHaveBeenCalledTimes(2);
    now += 1;
    expect(await gate.isOpen(db, NETWORK)).toBe(true);
    expect(db.execute).toHaveBeenCalledTimes(4);
    expect(await gate.isOpen(db, other)).toBe(false);
    expect(db.execute).toHaveBeenCalledTimes(6);
    now += 29_999;
    expect(await gate.isOpen(db, other)).toBe(false);
    expect(db.execute).toHaveBeenCalledTimes(6);
    now += 1;
    expect(await gate.isOpen(db, other)).toBe(false);
    expect(db.execute).toHaveBeenCalledTimes(8);
  });

  it('reads a missing table as closed, and passes other errors on', async () => {
    const missing = {
      execute: jest
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' })
        )
    };
    expect(await new WavesIndexNetworkGate().isOpen(missing, null)).toBe(false);
    const broken = { execute: jest.fn().mockRejectedValue(new Error('boom')) };
    await expect(
      new WavesIndexNetworkGate().isOpen(broken, null)
    ).rejects.toThrow('boom');
  });
});
