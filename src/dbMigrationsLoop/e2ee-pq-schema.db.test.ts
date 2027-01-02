import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { env } from '@/env';
import { describeWithSeed } from '@/tests/_setup/seed';
import { synchronizeSchemaBounded } from '@/db/bounded-schema-sync';
import { allowPqChatStatement, PQ_CHAT_ENTITIES } from './e2ee-pq-schema';

describeWithSeed('chat approval schema upgrade', [], () => {
  it('upgrades the old device table and has an empty second plan', async () => {
    const database = env.getStringOrThrow('DB_NAME');
    if (!/^test_jest_worker_\d+$/.test(database)) {
      throw new Error('Requires an isolated Jest worker');
    }
    const source = new DataSource({
      type: 'mysql',
      host: env.getStringOrThrow('DB_HOST'),
      port: env.getIntOrThrow('DB_PORT'),
      username: env.getStringOrThrow('DB_USER'),
      password: env.getStringOrThrow('DB_PASS'),
      database,
      entities: PQ_CHAT_ENTITIES,
      synchronize: false,
      charset: 'utf8mb4'
    });
    await source.initialize();
    const apply = () =>
      synchronizeSchemaBounded(source, {
        destructiveGuardMode: 'block',
        allowStatement: allowPqChatStatement
      });
    try {
      await source.query(
        'DROP TABLE e2ee_pq_requests, e2ee_pq_identity_revisions, e2ee_pq_enrolments, e2ee_pq_grants'
      );
      await source.query(
        'ALTER TABLE e2ee_devices DROP COLUMN pq_approval_public_key, DROP COLUMN pq_approval_key_signature, DROP COLUMN pq_approval_announced_at, DROP COLUMN pq_revoked_at'
      );
      expect((await apply()).applied).toBeGreaterThan(0);
      expect((await apply()).planned).toBe(0);
    } finally {
      await source.destroy();
    }
  });
});
