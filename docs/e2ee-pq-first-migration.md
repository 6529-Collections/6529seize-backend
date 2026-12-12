# First enrollment migration

Keep first enrollment disabled and obtain database owner approval before any schema or trigger action.

## Order and checks

1. Review the exact migration plan with `SCHEMA_SYNC_DESTRUCTIVE_GUARD=block` using the [schema plan check](schema-sync-plan-check.md). The added TypeORM entities in `IE2ee.ts` create `e2ee_pq_requests` and `e2ee_pq_identity_revisions` with their keys and indexes. Stop on unrelated changes. Both tables are EXEMPT from rebuild and must be preserved with the existing enrollment records.
2. The schema synchronizer does not install the guards. Have the database owner review the nine individual statements produced by `PQ_REQUEST_GUARDS.map(g => g.sql)` in `src/e2ee/e2ee-pq-request-guards.ts`. They track primary changes and consolidation membership movements, including a change immediately reversed. Install each reviewed statement with a durable definer in the same schema as the source tables. Keep the API gate closed on any partial installation.
3. On the API writer connection verify that `information_schema.tables` exposes both new tables and `profiles`, `identities`, `address_consolidation_keys` as InnoDB in `database()`. The API must already see all nine entries in `information_schema.triggers` for that schema. Each must have the expected trigger name, source table, AFTER timing, INSERT, UPDATE or DELETE event, exact `ACTION_STATEMENT` and nonnull `CREATED`. Invisible, missing or changed definitions disable first enrollment. Do not grant the API additional privileges. Review the deployment separately if the existing runtime account cannot see this metadata.
4. Before any opt-in, review existing source writers and database replication or rebuild procedures. The counters require transactional DML on all three source tables. Table replacement, TRUNCATE, restore, out-of-band changes to the counters, foreign-key cascades and omitted trigger execution cannot be inferred from the final membership rows. Stop enrollment, drain concurrent writes and freeze outstanding proposals under owner supervision before any operation that may interrupt this history. Do not resume a request across a restore.
5. Deploy the compatible API before clients, verify disabled negotiation and legacy write rejection, and leave the rollout decision to the owner. Existing bindings, grants, backup and revocation remain protected. A notice alone never publishes a binding.

## Rollback

Turn off new requests and confirmations. Keep authenticated inspection and objections available. Preserve request payloads, snapshots, receipts, objections, revision counters, trigger definitions and existing bindings. A read-only fallback must leave the additive schema intact. Never re-enable a legacy first enrollment or wallet reset writer. If a guard is lost or changed, retain evidence, freeze pending requests and require fresh proposals after an owner-approved repair.
