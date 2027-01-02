import { allowPqChatStatement } from './e2ee-pq-schema';

it.each([
  ['CREATE TABLE `e2ee_pq_requests` (`id` varchar(66) NOT NULL)', true],
  [
    'ALTER TABLE `e2ee_devices` ADD `pq_approval_public_key` varchar(66) NULL',
    true
  ],
  ['ALTER TABLE `e2ee_devices` ADD `pq_revoked_at` bigint NULL', true],
  [
    'ALTER TABLE `e2ee_pq_identity_revisions` ADD `observed_at_ms` bigint UNSIGNED NULL',
    true
  ],
  ['ALTER TABLE `e2ee_devices` ADD `other` bigint NULL', false],
  ['ALTER TABLE `e2ee_devices` DROP COLUMN `pq_revoked_at`', false],
  ['CREATE TABLE `other` (`id` int)', false],
  ['ALTER TABLE `profiles` ADD `pq_revoked_at` bigint NULL', false]
])('checks the chat schema statement %s', (query, expected) => {
  expect(allowPqChatStatement({ query })).toBe(expected);
});
