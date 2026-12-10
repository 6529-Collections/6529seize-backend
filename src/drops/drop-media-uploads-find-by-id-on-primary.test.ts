import { DbPoolName } from '@/db-query.options';
import { DropMediaUploadsDb } from '@/drops/drop-media-uploads.db';
import { SqlExecutor } from '@/sql-executor';

describe('DropMediaUploadsDb.findByIdOnPrimary', () => {
  function dbReturning(rows: unknown[]) {
    const execute = jest.fn().mockResolvedValue(rows);
    const db = new DropMediaUploadsDb(
      () => ({ execute }) as unknown as SqlExecutor
    );
    return { db, execute };
  }

  it('reads the upload by primary key on the primary, never the replica', async () => {
    const row = { id: 'media-1', status: 'ready' };
    const { db, execute } = dbReturning([row]);

    await expect(db.findByIdOnPrimary('media-1')).resolves.toBe(row);

    expect(execute).toHaveBeenCalledWith(
      expect.stringMatching(/where id = :id$/),
      { id: 'media-1' },
      { forcePool: DbPoolName.WRITE }
    );
  });

  it('returns null for an unknown upload', async () => {
    const { db } = dbReturning([]);

    await expect(db.findByIdOnPrimary('missing')).resolves.toBeNull();
  });
});
