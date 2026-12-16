import type { DataSource } from 'typeorm';
import { getDataSource } from '@/db';
import { runMigrationBeforeSchemaSync } from './migration-before-schema-sync';

/**
 * Widens `identity_subscriptions.target_id` and `activity_events.target_id`
 * to the 100 characters their entities declare, before the schema sync.
 * The sync would otherwise change their length by dropping each column and
 * adding it back empty.
 */
export async function widenWaveIdColumnsBeforeSchemaSync(
  source: DataSource = getDataSource()
): Promise<void> {
  await runMigrationBeforeSchemaSync(
    '20261212190000-widen-wave-id-columns.js',
    source
  );
}
