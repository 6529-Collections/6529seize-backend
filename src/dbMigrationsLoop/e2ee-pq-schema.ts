import type { PlannedSchemaStatement } from '@/db/schema-sync-plan-check';
import {
  E2eeDeviceEntity,
  E2eePqEnrolmentEntity,
  E2eePqGrantEntity,
  E2eePqIdentityRevisionEntity,
  E2eePqRequestEntity
} from '@/entities/IE2ee';

export const PQ_CHAT_ENTITIES = [
  E2eeDeviceEntity,
  E2eePqEnrolmentEntity,
  E2eePqGrantEntity,
  E2eePqRequestEntity,
  E2eePqIdentityRevisionEntity
];

const newTables = new Set([
  'e2ee_pq_enrolments',
  'e2ee_pq_grants',
  'e2ee_pq_requests',
  'e2ee_pq_identity_revisions'
]);

const deviceColumns = new Set([
  'pq_approval_public_key',
  'pq_approval_key_signature',
  'pq_approval_announced_at',
  'pq_revoked_at'
]);
const revisionColumns = new Set([
  'observed_revision',
  'observed_at_ms',
  'primary_observed_revision',
  'primary_observed_at_ms',
  'observed_primary_hash'
]);

/** Accept only the additive TypeORM plan for chat approval. No triggers. */
export function allowPqChatStatement({
  query,
  parameters
}: PlannedSchemaStatement): boolean {
  if (parameters?.length || query.includes(';')) return false;
  const create = /^CREATE TABLE `(\w+)` \(/.exec(query);
  if (create) return newTables.has(create[1]);
  const add =
    /^ALTER TABLE `(\w+)` ADD `(\w+)` (?:varchar\(\d+\)|bigint(?: UNSIGNED)?) NULL(?: DEFAULT NULL)?$/i.exec(
      query
    );
  if (!add) return false;
  const [, table, column] = add;
  return (
    (table === 'e2ee_devices' && deviceColumns.has(column)) ||
    (table === 'e2ee_pq_identity_revisions' && revisionColumns.has(column))
  );
}
