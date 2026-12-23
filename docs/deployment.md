# Deployment

## IPFS infrastructure

IPFS has a separate explicit-dispatch workflow, `Manage IPFS infrastructure`, and
an [operations/recovery runbook](../ops/ipfs/README.md). Its directly maintained
CloudFormation YAML templates are in `ops/ipfs/cloudformation/`; the controller
submits those files without generating templates. It provisions isolated
candidate servers and persistent storage, builds the pinned Kubo/S3 runtime,
and verifies backup/restore before publication. It is not a Lambda service in
`Deploy a service`. No IPFS deployment runs on merge or push. The existing
production server, data bucket, DNS, and shared media distribution remain unchanged;
production changes are disabled in its checked-in policy.

`Adopt existing IPFS resources` is a separate manual workflow for an import-only
production baseline. It audits the existing bucket, server, exclusively used
security group and entire shared CDN against reviewed native-model fingerprints,
prepares an exact four-resource IMPORT change set, then requires a separate execute
dispatch with its ARN. Ownership, template equality and per-resource drift must
pass. Its dedicated service role permits only configuration reads and ownership tags; adoption
adds termination protection and a deny-all update stack policy. Runtime deployment
stays disabled throughout adoption. Its separate import switch is temporarily
enabled only for the authorized operation and reset after verification.
It shares candidate-management concurrency and creates no separate IPFS environment.

IPFS has one shared deployment target, `prod`; there is no separate IPFS staging
environment or staging release phase. The workflow runs only from `main` through
`ipfs-prod`. Local/CI recovery fixtures create no AWS environment. A future
authorized production rollout must validate an unpublished replacement candidate
before traffic handover. No backend Lambda or frontend redeploy is needed.
Active-host updates are rejected. Adoption records ownership without reinstalling
Kubo or changing traffic; runtime replacement still requires a separately reviewed,
validated writer/traffic handover. The runbook distinguishes imported resources
from referenced network, IAM, DNS and host configuration that remain unmanaged.

Agents and developers deploy with ordinary merges and the repository's GitHub
Actions workflows. Use the phase authorized by the user; a staging request does
not authorize production.

Frontend-only, backend-only, and coupled releases use the direct workflows below
without submitting a Coordinator request or waiting for its recording workflow.
Keep existing `.release-coordinator/` run and outbox records as historical evidence.

| Target     | Frontend                                                                       | Backend                                                                                                         |
| ---------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Staging    | Merge into `1a-staging` and push; `Web Deploy - STAGING` starts automatically. | Merge into `1a-staging`, then dispatch `Deploy a service` for each required service with `environment=staging`. |
| Production | Merge into `main`, then dispatch `Web Deploy - PROD`.                          | Merge into `main`, then dispatch `Deploy a service` for each required service with `environment=prod`.          |

Frontend staging retains its existing `ops/**`-only push exclusion. Dispatch
`deploy-staging.yml` on `1a-staging` when an authorized ops-only change needs an
actual deployment.

## Order and completion

- Fetch shared refs before merging; preserve other developers' staging changes
  and resolve conflicts normally. Never force-push a shared branch.
- Read backend `src/config/deploy-services.json` and the change to select the
  required services and dependency order. Dispatch backend services one at a
  time, wait for success, then continue in the same task.
- Deploy backend dependencies before merging/deploying dependent frontend
  changes in each environment. A schema/API change commonly needs
  `dbMigrationsLoop` before `api`, then dependent frontend changes; queues and
  consumers may need their own earlier steps.
- Keep CI, artifact integrity, deployed-version checks, and health checks.
  Successful frontend deployments automatically trigger separate E2E workflows.
  Deployment is complete when build, artifact, live-version, and health checks
  pass. E2E reports separately and does not gate merges, deployments, promotion,
  or release completion. Unrelated PR E2E (for example, Museum tests for a change
  outside Museum) must not delay a release; keep relevant CI checks and report
  the separate E2E status accurately.
- A request that times out writes no API request record. After a deploy or
  a schema change, also watch the `seizeAPI` Errors metric and the API
  Gateway log for "Execution failed due to a timeout error" (queries:
  `ops/skills/api-endpoint-monitoring/references/recipes.md`, "Lambda
  invocations, cold starts and timeouts").
- Coordinate potentially conflicting deployments through GitHub run visibility;
  existing concurrency is repository-scoped. Do not cancel another developer's
  run. Wait for that work to finish when the environment would conflict.

## Workflow dispatch examples

Run these only after the corresponding merge and within the authorized scope.
Select the service needed by the change; `api` below is an example.

```bash
gh workflow run deploy.yml -R 6529-Collections/6529seize-backend \
  --ref 1a-staging -f environment=staging -f service=api

gh workflow run build-upload-deploy-prod.yml \
  -R 6529-Collections/6529seize-frontend --ref main
```

Find the new run by workflow, branch, service, and commit; follow that run to
completion. The workflows resolve and verify the source commit and artifact
identity automatically.

Dispatch backend services one at a time per environment and wait for each run
to finish before dispatching the next. `Deploy a service` allows one running
and one pending run per environment: a newer pending dispatch for the same
environment cancels the older pending one, so a burst of dispatches keeps only
the first and the last. Keep to this until an explicit deployment queue exists.

`.github/workflows/deploy.yml` is generated by
`scripts/generate-deploy-config.mjs`, and CI rejects a workflow that differs from
the generator output. Dependabot therefore skips the actions the generator pins
(`actions/checkout`, `actions/setup-node`, `actions/cache`,
`aws-actions/configure-aws-credentials` and `sarisia/actions-status-discord`).
Bump those pins by hand in the generator, regenerate the workflow with
`6529 run generate:deploy-config`, and update the same actions in the other
workflows in the same change.

Backend dispatches can also supply `expected_source_sha`, the full lowercase
40-character commit SHA reviewed for the release. When supplied, the workflow
rejects a different resolved commit before checkout, builds, or AWS credential
configuration. Release sequencers should always supply this input, because a
branch can move between a caller's check and dispatch. Omitting it preserves
ordinary branch-based dispatch behavior; it does not pin the branch to an
earlier review. Checkout still uses the immutable SHA attached to the run.

Backend production also carries release-note inputs:

- `release_pull_request`: merged PR represented by the deployment;
- `release_group_services`: the complete comma-separated service set, unchanged
  across that PR's sequential deployments;
- `release_note_publish`: `false` until the final service, then `true`;
- `release_note_groups`: per-PR groups when several PRs share the deployment;
- `release_note_opt_out=true`: only when the user explicitly requests that the deployment not
  create a release note, with PR/group metadata omitted and publish left false.

The autonomous bot owns release-note writing and publication. Preserve its
metadata and final signal. CI wave notifications are best effort and use deploy
run IDs to correlate E2E replies.

## Failure and rollback

### Network Wave IDs

Deploy `dbMigrationsLoop` with `db_schema_scope=wave-id-columns` before the
mirror and API accept follows for 66-character IDs. It widens
`identity_subscriptions.target_id` and `activity_events.target_id` to 100
characters. Deploy `waveDecisionExecutionLoop` and let the previous mirror
finish. Then run `dbMigrationsLoop` with `db_schema_scope=wave-creator-follows`
before deploying `api` and `webSocketDeliveryLoop`. This second scope runs
only the two packaged Wave migrations in timestamp order. It rechecks
the widths, then backfills creator follows and counts, including Waves
created during the rollout. Both scopes skip entity sync and maintenance.
The ordinary migration ledger prevents a retry or later
full run from adding back a follow that a creator removed.

Reads continue while MySQL copies each table. Writes to that table wait.
Check both widths and the migration records after the run. If a copy fails,
inspect the lock and column definitions before retrying the same scope.
Keep the wider columns on rollback, since narrowing can destroy IDs.

### Wave score input index

For the author-first Wave Score aggregation, deploy `dbMigrationsLoop` with
`db_schema_scope=wave-score-input-index` before the updated scoring consumers.
This scope adds only `drops(wave_id, author_id, created_at)` as
`idx_drop_wave_author_created`. It requires `ALGORITHM=INPLACE, LOCK=NONE`,
limits metadata-lock waits to two seconds, checks the resulting full-column
visible index, and skips unrelated synchronization, migrations, and maintenance.
If the table is busy or online DDL is unsupported, the deployment fails without
trying a blocking algorithm. Retry after investigating the failure.

The history aggregation uses a MySQL index optimizer hint to select the covering
index when available. MySQL ignores the hint before index installation, so the
old scoring query and the new aggregation both work before and after creation.
Roll back scoring consumers while keeping `dbMigrationsLoop` at an
index-aware revision and retaining the additive index. Full manual schema
synchronization also ensures this index through the same online helper; the
entity marks it `synchronize: false` so TypeORM does not create or drop it itself.

### Wallet-filtered NFT cancellations

Deploy `dbMigrationsLoop` with `db_schema_scope=market-depth-wallet-activity-indexes`
before `api`. This scope creates the maker/time and taker/time indexes on
`market_depth_events` with `ALGORITHM=INPLACE, LOCK=NONE` and a two-second
metadata-lock wait. It checks the full index definitions and makes matching
invisible indexes visible in place, including those from the staging benchmark.
An incompatible definition fails the migration before it changes either index.

Verify both indexes are visible on the database serving API reads before
deploying `api`. Staging uses its single database. In production, allow the
schema change to reach the read replica. Verify the wallet-filtered cancellation
request after deployment and retain the additive indexes during an API rollback.

### Collection-wide NFT activity

Deploy `dbMigrationsLoop` with
`db_schema_scope=market-depth-collection-activity-index`. This scope creates the
contract/time/kind index on `market_depth_events` through the same online helper
as the wallet indexes: `ALGORITHM=INPLACE, LOCK=NONE`, a two-second
metadata-lock wait, a full definition check, and in-place adoption of a matching
invisible index. No service code changes, so `api` needs no deployment. Full
manual schema synchronization also ensures the index.

In production the build reads the whole table: the two wallet indexes took about
eight minutes there, within the 900-second function limit. If the invocation
times out, check the Lambda logs and whether the index exists, then rerun the
scope; it changes nothing when the index is already in place. Verify the plan of
a single-collection listings request on the database serving API reads.

### Filtered token NFT activity

Deploy `dbMigrationsLoop` with
`db_schema_scope=market-depth-token-kind-activity-index` before `api`. This
scope creates `idx_market_depth_events_token_occurred_kind` (the token/time
index plus `kind`) through the same online helper as the other activity
indexes: `ALGORITHM=INPLACE, LOCK=NONE`, a two-second metadata-lock wait, a full
definition check, and in-place adoption of a matching invisible index. Full
manual schema synchronization also ensures the index.

The build reads the whole table, like the collection index above. If the
invocation times out, check the Lambda logs and whether the index exists, then
rerun the scope; it changes nothing when the index is already in place. A
successful run has checked that the index is visible on the writer.

Token activity with an action filter names the index in an optimizer hint.
MySQL ignores the hint while the index is missing, so the old `api` works with
the index and the new `api` still works without it, but slowly. The fallback
raises no error, so verify the index before deploying `api`: on the database
serving API reads,
`SHOW INDEX FROM market_depth_events WHERE Key_name = 'idx_market_depth_events_token_occurred_kind'`
lists its six columns as visible. Staging reads from its single database; in
production, wait for the schema change to reach the read replica. After the
`api` deploy, a token page with `filter=expirations`, which has few matches,
should answer in about a second. Retain the additive index during an API
rollback.

Deploy `dbMigrationsLoop` with
`db_schema_scope=market-depth-kind-first-activity-index` before `api` as well.
Filtered token pages hint both indexes: the token/time/kind index above for the
token's own events and this one for collection-level events, so both must be
visible before `api`; either order works.
It creates `idx_market_depth_events_token_kind_occurred` (`chain_id`,
`contract`, `token_id`, `kind`, `occurred_at`, `event_id`) through the same
helper, with the same rerun guidance. Filtered token pages read their
collection-level events once per kind through this index. Without it, each of
those reads falls back to MySQL's choice and scans the collection-level window,
so check it on the database serving API reads in the same way before `api`, and
retain it during an API rollback. After the `api` deploy, a Gradient token page
with `filter=listings`, which has no collection-level matches, should answer in
about a second.

Full manual schema synchronization ensures all four migration-managed
`market_depth_events` indexes, each a whole-table build of up to several
minutes. On an environment missing more than one, run their dedicated scopes
first; otherwise a `full` run can reach the 900-second limit and need reruns.
After those four, a `full` run ensures the two `transactions` indexes of
[Member list last activity](#member-list-last-activity). Run their dedicated
scope in each environment before its next `full` run as well, so a `full` run
never carries that build or fails on its metadata-lock wait.

### Outgoing profile rating history

Before deploying the profile history API, select `dbMigrationsLoop` with
`db_schema_scope=profile-rating-rater-index`. This scope only ensures
`idx_identity_chain_rating_events_rater` on `identity_chain_rating_events`
in the order `(rater_profile_id, height)`. The existing target index serves
incoming history. Outgoing and combined reads can scan the whole table
without the rater index.

The online helper requests `ALGORITHM=INPLACE, LOCK=NONE` and limits the
metadata lock wait to two seconds. Schedule for available I/O capacity.
A timeout calls for checking active transactions and retrying the scope
after contention clears. A conflicting definition needs inspection. The
scope reports one change for creation or visibility restoration and zero
on repeat. Full schema synchronization also ensures the index.

Verify on the writer and on the API read replica after it catches up.

```sql
SHOW INDEX FROM identity_chain_rating_events
WHERE Key_name = 'idx_identity_chain_rating_events_rater';
```

Expect two visible, ascending, non-unique BTREE entries in the column
order above, with no prefix lengths. Check an outgoing profile request
and confirm the query plan uses the rater index on a selective profile.
Check that the corresponding target index on `(target_profile_id, height)`
and `idx_identity_chain_rating_events_time` on `(block_time_ms)` are
visible. Inspect incoming, outgoing and combined plans. Each direction
can read a height-ordered prefix up to the offset, page size and sentinel.
The time index retrieves ties in the last second of each prefix before
the final sort by timestamp and activity ID. Selective filters and deep
pages can require additional index reads. Check for unexpected full scans
or sorts of the entire ledger.

#### Rollback

Keep this additive index during an API rollback. To reverse a query-plan
regression, first confirm the exact definition above. Skip the change if
already hidden or absent. In a dedicated writer session run the following
and close the session afterward.

```sql
SET SESSION lock_wait_timeout = 2;
ALTER TABLE identity_chain_rating_events
  ALTER INDEX idx_identity_chain_rating_events_rater INVISIBLE,
  ALGORITHM=INPLACE, LOCK=NONE;
```

Verify visibility and the read plan again. Hiding preserves the write
cost. If physical removal is required, first roll back the migration
code that ensures this index. Confirm the same definition again and skip
if absent. Use a new dedicated session and close it afterward.

```sql
SET SESSION lock_wait_timeout = 2;
ALTER TABLE identity_chain_rating_events
  DROP INDEX idx_identity_chain_rating_events_rater,
  ALGORITHM=INPLACE, LOCK=NONE;
```

Verify the index is absent. To restore it, rerun the scoped migration
from the version containing it. Running that scope or a full schema sync
with this version will also re-enable a hidden index.

### DDL on a table the readers scan

Before a DDL on a table that readers scan heavily, even an online
`ADD INDEX`:

- Run it at the table's quietest hour.
- If the new code works without the new index, deploy it before the DDL,
  so that it leaves the scan soon after the build.
- Otherwise, accept a slow window and say so in the PR.

After the DDL commits, every Aurora reader reads the table from storage
again for a few minutes. Statements that scan many of its rows are much
slower until the readers' caches refill. Creating the index invisible and
showing it later, or running `ANALYZE TABLE`, does not help: the slowdown
comes from cold pages, not from the plan, and changing index visibility is
itself a DDL. On 17 December 2026 an 11-second index build on
`competition_outbox` left all five readers cold for about 2.5 minutes, and
six API requests passed the 30-second Lambda timeout.

### Competition entry origin lookup

Deploy `dbMigrationsLoop` with
`db_schema_scope=competition-outbox-created-entry-index`, in staging and
then in production. The scope syncs only `competition_outbox`. Sync adds
the VIRTUAL generated column `created_entry_id`, a metadata-only
`ALGORITHM=INSTANT` change that waits at most three seconds for its
metadata lock. The sync may run only that column add and its
`typeorm_metadata` row. If its plan holds any other statement, for example
TypeORM dropping an index someone added by hand, the scope applies nothing
and fails; `[SCHEMA_SYNC_FAILED]` lists the plan. The scope then builds
`idx_competition_outbox_created_entry (created_entry_id, competition_id)`
with `ALGORITHM=INPLACE, LOCK=NONE` and a two-second metadata lock wait.
Writes continue while it builds. The build reads every outbox row once.
The scope reports one change for creation or visibility restoration and
zero on repeat. A later `full` run also ensures both. If the build stops
with error 1406 (data too long), a stored `COMPETITION_ENTRY_CREATED`
event names an entry id longer than 36 characters. No index is created,
and the API keeps the JSON-only check.

The API needs no order. Until the index exists and is visible, it keeps the
JSON-only form of the entry-origin check. A running API looks again at most
once a minute and switches to the index on its own. Check it on the writer:

```sql
SHOW INDEX FROM competition_outbox
WHERE Key_name = 'idx_competition_outbox_created_entry';
```

Expect two visible, ascending, non-unique BTREE entries in the column
order above, with no prefix lengths.

#### Rollback

Keep the column and index during an API rollback; older code ignores
both. To take the index out of plans, hide it in a dedicated writer
session. The API then falls back to scanning the competition's outbox, as
before. Hiding the index is a DDL too: expect the slow window described in
"DDL on a table the readers scan", and do it at a quiet hour if you can.

```sql
SET SESSION lock_wait_timeout = 2;
ALTER TABLE competition_outbox
  ALTER INDEX idx_competition_outbox_created_entry INVISIBLE,
  ALGORITHM=INPLACE, LOCK=NONE;
```

Roll back the API before dropping the column. A process that has seen the
index keeps using `created_entry_id` until it is replaced.

### Member list last activity

Deploy `dbMigrationsLoop` with
`db_schema_scope=transactions-address-date-indexes` before `api`. This scope
creates `idx_transactions_from_address_date` (`from_address`,
`transaction_date`) and `idx_transactions_to_address_date` (`to_address`,
`transaction_date`) on `transactions` through the online index helper:
`ALGORITHM=INPLACE, LOCK=NONE`, a two-second metadata-lock wait, a full
definition check, and in-place adoption of a matching invisible index. It skips
unrelated synchronization, migrations and maintenance. Full manual schema
synchronization also ensures both indexes, but run this scope first in every
environment: a `full` run that still has to build them does so after schema
sync and the `market_depth_events` indexes, and a failure there stops the
steps that follow it (the group UUID backfill, the compatibility facade and
`db-migrate`).

The build reads the whole table once for both indexes: about 425,000 rows in
production in December 2026, and four seconds on a local copy of 374,000. The
transaction loops write to this table, and a statement that holds it when the
`ALTER` asks for its metadata lock makes the two-second wait fail the run
without changing anything. If the invocation fails that way or times out, check
the Lambda logs and whether the indexes exist, then rerun the scope; it changes
nothing when both are already in place. A successful run has checked that both
are visible on the writer.

The member list's last-activity lookup names the indexes in optimizer hints.
MySQL ignores a hint while its index is missing, so the old `api` works with
the indexes and the new `api` works without them, at about the old speed for
wallets with long histories. The fallback raises no error, so verify the
indexes before deploying `api`: on the database serving API reads,
`SHOW INDEX FROM transactions WHERE Key_name LIKE 'idx_transactions_%_address_date'`
lists two visible columns for each. Staging reads from its single database; in
production, wait for the schema change to reach the read replica. After the
`api` deploy, the first page of `GET /api/community-members/top` should spend
a few milliseconds of SQL time on the lookup. Retain the additive indexes
during an API rollback.

### Distribution phase filter

Deploy `dbMigrationsLoop` with
`db_schema_scope=distribution-normalized-phases-index`. No other service
changes: `GET /api/distributions` keeps its SQL, and MySQL answers
`JSON_CONTAINS(phases, JSON_QUOTE(?))` from the index once it exists. The scope
creates `idx_distribution_normalized_phases`, a multi-valued index on
`CAST(phases AS CHAR(50) ARRAY)`, with a two-second metadata-lock wait, a
definition check, and in-place adoption of a matching invisible index. It skips
unrelated synchronization, migrations and maintenance. Only this scope builds
the index: the default `full` run leaves it out, because the build blocks
writes, so it happens only at an hour you choose. Until the scope has run in an
environment, its phase filters give the same answers without the index.

MySQL cannot build a functional index with `LOCK=NONE`, so the build runs with
`ALGORITHM=INPLACE, LOCK=SHARED`: reads go on, and writes to
`distribution_normalized` wait until it ends. The writers are the mint counter
in `transactionsProcessingLoop`, the card details in `nftsLoop`, the mint-log
jobs and the admin distribution uploads; the loops resume when the build ends,
and an admin upload that waits past the API's 30 seconds times out. Avoid the
hours around a Memes mint. On a local copy of 4.9 million Memes rows the build
took 64 seconds and the index holds 670 MB; on every Aurora reader the table
reads cold for a few minutes afterwards, so check reader `ReadIOPS` and
`seizeAPI` errors for at least five minutes. The `ALTER` waits at most two
seconds for its metadata lock, both when it starts and when it commits. If a
statement holds the table at the start, the run fails at once; if one holds it
at the commit, the finished build is discarded after writes have already
waited for it. Either way no data changes; rerun the scope, which blocks writes
again for the whole build. It changes nothing once the index is in place.

Before a build the scope reads every row (16 seconds for 4.9 million rows
locally, no locks) and refuses to build if any `phases` value is not an array
of strings of at most 50 characters. Through the index a number member would
match the phase of the same text (`[1]` matches `phase=1`), and a longer name
cannot be stored. The writers store string arrays built from
`distribution.phase` (`VARCHAR(50)`) or the constant `Airdrop`; with the index
in place, a write of a longer name fails. A query value longer than 50
characters cannot use the index and falls back to the old scan with the same
answer. The optimizer also
keeps the scan for a phase that most rows carry (`Phase 2` on Memes), so such
requests stay as slow as before; the index serves the selective ones, such as
unknown names and the airdrop phases. To roll back, drop the index online
(`ALTER TABLE distribution_normalized DROP INDEX
idx_distribution_normalized_phases, ALGORITHM=INPLACE, LOCK=NONE`); the
answers stay the same without it.

### Whole-wave activity logs

Deploy `api`, then `dbMigrationsLoop` with
`db_schema_scope=profile-activity-log-wave-index`, in staging and then in
production. The scope only ensures `idx_pal_wave_type_created_at` on
`profile_activity_logs` in the order `(additional_data_2, type, created_at)`,
through the online index helper: `ALGORITHM=INPLACE, LOCK=NONE`, a two-second
metadata-lock wait, a full definition check, and in-place adoption of a
matching invisible index. It skips synchronization, migrations and
maintenance, and reports one change for creation or visibility restoration
and zero on repeat.

A `full` run never builds this index. The table is large (9.65 million rows
in production in November 2026) and the profile and wave activity reads use
it all day, so the build runs on its own, at the table's quietest hour. Read
[DDL on a table the readers scan](#ddl-on-a-table-the-readers-scan) first, and
time the build on staging before production. The Lambda stops after 900
seconds; if the invocation fails or times out, check whether the index exists
and rerun the scope.

`GET /waves/{id}/logs` without `drop_id` uses the index when the request asks
for any type besides `DROP_VOTE_EDIT`. The `api` works with or without the
index: it looks for the visible index on the database serving API reads at
most once a minute, remembers it once found, and logs
`wave_log_index_in_use` once per process. Until then it reads and sorts all of
the wave's activity under a five-second budget, as before.

Verify on the writer and on the API read replica after it catches up.

```sql
SHOW INDEX FROM profile_activity_logs
WHERE Key_name = 'idx_pal_wave_type_created_at';
```

Expect three visible, ascending, non-unique BTREE entries in the column order
above, with no prefix lengths. Then read a large wave's logs without
`log_types` and check the request record: `SqlMs` should be near that of a
read with `log_types=DROP_VOTE_EDIT`.

Keep this additive index during an API rollback. An `api` that has found the
index names it in `FORCE INDEX`. If the index is hidden or dropped under it,
the first read gets MySQL's missing-key error, answers with the scanned read,
and looks for the index again after a minute.

### Competition Activity list

Deploy `api`, then `dbMigrationsLoop` with
`db_schema_scope=competition-vote-history-retained-indexes`, in staging and
then in production. The scope only ensures two indexes on
`competition_vote_history`:

- `idx_competition_vote_history_retained_time` (`competition_id`,
  `activity_only`, `activity_created_at`, `legacy_activity_id`)
- `idx_competition_vote_history_retained_id` (`competition_id`,
  `activity_only`, `legacy_activity_id`)

It builds them in one statement through the online index helper:
`ALGORITHM=INPLACE, LOCK=NONE`, a two-second metadata-lock wait, a full
definition check, and in-place adoption of a matching invisible index. It
skips synchronization, migrations and maintenance, and reports two changed
indexes on the first run and zero on a repeat. A `full` run also ensures both
indexes, after schema sync and the index steps before it, but run this scope
first in every environment: a `full` run applies every other pending schema
change too, and a failure in this step stops the steps that follow it.

The table is small: about 167,000 rows in production on 22 December 2026,
going by its newest sequence number. The build took about half a second per
index on a local copy of that size. The table grows with every vote, so time
the build on staging first. Vote writes use this table, and a statement that
holds it when the `ALTER` asks for its metadata lock makes the two-second wait
fail the run without changing anything. If the invocation fails that way,
rerun the scope.

`GET /waves/{id}/competitions/{competition_id}/activity` names both indexes in
optimizer hints. MySQL ignores a hint while its index is missing, so the new
`api` works without the indexes at about the earlier speed, and the old `api`
works with them. Deploy `api` first: before this change the Activity read was
the statement that read every row of a competition on each request. The new
`api` leaves that scan as soon as the indexes exist, so it reads little from
the readers that the DDL left cold. Read
[DDL on a table the readers scan](#ddl-on-a-table-the-readers-scan) first.

Verify on the writer and on the API read replica after it catches up.

```sql
SHOW INDEX FROM competition_vote_history
WHERE Key_name LIKE 'idx_competition_vote_history_retained_%';
```

Expect four visible entries for the first index and three for the second, in
the column orders above. Then check the route's request records for a
competition with a long archive: on a local copy of production's size the
Activity statement went from about 600 ms to about 5 ms for the first page.

The fallback raises no error. A route that stays slow after the run has a
missing or invisible index, or its competition holds retained logs without a
stored id. Those are read and sorted in full on every request, because no
index holds their order. The backfill stored every id, so expect none:

```sql
SELECT COUNT(*) FROM competition_vote_history
WHERE competition_id = '<competition id>' AND activity_only = 1
  AND legacy_activity_id IS NULL;
```

Keep these additive indexes during an API rollback.

### Retired membership materialisation

The dedicated worker and dispatcher are no longer ordinary deployment choices.
Follow the [combined retirement runbook](membership-retirement.md): verify the
application rollout, back up and inventory resources/data, deploy the updated
`dbMigrationsLoop` with `db_schema_scope=maintenance`, remove monitoring subscriptions, delete dispatcher then
worker, and execute explicit database cleanup last. The removed additive schema
scopes are rejected. Full sync never invokes retirement DDL. The operator CLI
requires an explicit environment; production retirement requires a future authorized phase.
The workflow still defaults to `full`, which synchronizes registered entities and
runs enabled historical migrations; it ignores the unregistered retired tables.
Select `maintenance` explicitly for this rollout to avoid unrelated schema work.

### Global TDH history widening

Deploy `dbMigrationsLoop` with the full schema scope before `api`. The width
change rebuilds the two global history tables with MySQL's COPY algorithm and
blocks writes to each table during its copy. The migration limits metadata-lock
waits and retries lock timeouts. If it still fails, inspect the Lambda logs and
retry after the blocking work clears. A retry skips an already widened table.
The migration is one-way because narrowing can lose values above the old limit.

### Pinned wave order

Deploy `dbMigrationsLoop` with `db_schema_scope=pinned-wave-order-schema` to add
the nullable position column. Deploy `api` next, then run
`dbMigrationsLoop` with `db_schema_scope=pinned-wave-order-backfill`. Rerun
the backfill if it reaches its time limit. The job updates only null positions
and takes the same per-profile lock as the API. Release the frontend after the
backfill succeeds. Retain the position column and values during a rollback.

### Group chain legacy UUIDs

`community_groups.chain_legacy_uuid` links a 6529.io group to its copy on the
6529 chain (`chain_groups.legacy_id`). Deploy `dbMigrationsLoop` before `api`:
the `full` run adds the column and fills what it reaches in the time it keeps
for the backfill (it may fill none), and the API writes it on every new group.
The required completion step comes after `api` is out: run `dbMigrationsLoop`
with `db_schema_scope=group-chain-legacy-uuid-backfill`. It fills the rest,
including groups an older API created meanwhile. The run prints `completed`,
`filled`, `remaining` and `shared_uuid_groups`, and fails until `remaining` is 0.
Rerun it until it passes. Until then, a chain id of an imported group without a
stored UUID resolves to no 6529.io group, and two groups that derive one UUID
are not yet told apart. The daily scheduled run fills any stragglers too.

The API's chain ids (`chainIdResolver`) read the chain index's tables while
`waves_chain_index_state` has its `waves` row and, when
`WAVES_SETTLEMENT_NETWORK_ID` is set, that row's `network` matches it. A full
read is not needed: the index empties its tables before it takes a new network.
A read in progress leaves some ids unknown, and an id that two rows will claim
resolves until the second is read. With another network, or no
state row, imported waves, drops, groups and competitions have no chain id in
responses, and a request that names an imported competition by its chain id
finds none. A competition made on the chain still resolves from its own row.

### Operational failures

#### Transaction ingestion without traces

A mint (from the null address or Manifold) whose transaction carries no ETH
may have been paid by an internal transfer, which only its own traces show
(`trace_transaction`; the loops never ask for a whole block's traces). When no
trace provider answers for a transaction in its block, the memes, Meme Lab and
gradients transactions loops and `nextgenContractLoop` commit the mint at
value 0, as before, so ownership and ingestion carry on. Each such row logs:

```text
[TRACE VALUE MISSING] [BLOCK=<n>] [TRANSACTION=<hash>] [CONTRACT=<address>] [CATEGORIES=<short provider error codes>] [COMMITTED WITH VALUE 0] [MANUAL VALUE BACKFILL]
```

The block raises one priority alert (`<function> committed block N without
traces`), with provider error categories only, never provider messages.

The `[TRACE VALUE MISSING]` lines live only in CloudWatch, under the
function's log group with 60-day retention. Copy the list out promptly after
an alert.

To backfill a row:

1. Read its transaction's traces once a provider answers (`trace_transaction`).
2. If it was paid through internal transfers, set its `value` and
   `primary_proceeds` from the payment, as the loop would have, and
   `value_usd` as `value` times its `eth_price_usd`.
3. If it was a free airdrop, leave it as it is.
4. Subscription redemptions take a zero-value mint from the null address for
   an airdrop (`transactionsProcessingLoop/subscriptions.ts`), so a paid mint
   committed at 0 may already have been charged against a subscriber's
   balance. Look the transaction up in `subscriptions_redeemed`, and reverse
   a wrong redemption by hand: the backfill does not undo it.
5. Before correcting the distribution count, compare the row's block with
   the distribution cursor (`transactions_processed_distribution_blocks`).
   `transactionsProcessingLoop` counts `distribution_normalized.minted` only
   from rows with `value > 0` above its cursor.
   - **Cursor past the block:** the count never picks the row up. Correct
     `minted` / `total_count` for the row's wallet and card by hand.
   - **Cursor not yet at the block** (a Meme Lab mint above the newest memes
     block, for one): the loop counts the backfilled row itself. A manual
     correction would count it twice.

Also, royalties and mint statistics computed from the row meanwhile may need
correcting by hand.

A mint whose transaction carries ETH keeps its value from the transaction.

#### TDH export uploads

`tdhLoop` uploads each wallet and consolidated CSV using `ardrive.net`, then
`turbo-gateway.com` and `arweave.net` on failure. A successful gateway remains
preferred for subsequent chunks. Uploads retain one signed transaction across
failover, use at most eight concurrent chunks, limit each HTTP request to ten
seconds, and stop each export after two minutes. Each request has at most two
attempts per gateway. Permanent validation errors stop immediately. Failure
logs include the transaction, gateway, operation, chunk, attempt, status and a
short provider error code; they exclude keys, CSV bodies and provider stacks.
Unknown HTTP 400 responses also fail over: broadcasters can aggregate temporary
peer rejections under that status without returning a protocol error code.
Those logs summarize peer success/failure counts and statuses. Between complete
chunk retry rounds, allow thirty seconds for fresh headers to propagate; this
backoff is canceled when the same two-minute export deadline expires.

Each export (kind and date) of a TDH block is paid for at most once. An
upload runs only when all of these hold:

- its `uploads` / `uploads_consolidation` row for the block is missing;
- no row of that kind is filed under the export's date for another block;
- the run creates its marker. The marker is created right before the Arweave
  call with a conditional write (S3 `If-None-Match: *`, which needs
  `s3:PutObject` only), in the CSV mirror bucket
  (`AWS_6529_IMAGES_BUCKET_NAME`), under
  `tdh-upload-markers/<stage>/<wallets|consolidated>/<date>.json`.

The consolidated CSV takes its balance columns from the consolidated TDH rows,
as of the TDH block, also when a recovery upload exports it a day later. Those
rows hold no `memes_cards_sets_minus1` / `memes_cards_sets_minus2`, so both
stay 0 in it, as they always were. The wallet CSV still takes its balance
columns from the live wallet balances, as before.

`<stage>` is captured from the function's deployed `SENTRY_ENVIRONMENT` at
module initialization, before `prepEnvironment()` loads runtime secrets.
The configured suffix must be `prod` or `staging` on Lambda. Otherwise a
marker operation fails closed before any claim: it alerts, and nothing is
paid or uploaded. A shared-secret override of telemetry settings cannot
change this namespace or rescue an invalid deployed stage, including on
warm invocations. The CSV mirror bucket is still read after bootstrap.

Once the Arweave transaction is signed, and before anything is posted, the
run logs `[ARWEAVE TX SIGNED] [TX <id>]` and writes the id onto the marker.
Without the bucket, or when S3 cannot answer, nothing is
uploaded. `tdhLoop` also keeps reserved concurrency 1.
`populateHistoricConsolidatedTdh` uploads through the same gate.

A run first uploads any export the newest TDH block still lacks, from its
stored rows, when a full TDH write made that block (`identity_tdh_sync_state`
row `full_announce`). A block that a partial write made is skipped. That
recovery logs `[TDH UPLOAD GUARD] [LOOP START]`, alerts on failure and never
stops the day's TDH run. After computing, a run skips an export its block
already has, and logs `[ALREADY UPLOADED] [SKIPPING PAID UPLOAD]`.

On a full run, wallet, consolidated and per-NFT TDH calculations finish
before the computed day's exports begin. Export failures still propagate to
the handler and alert, but cannot skip the per-NFT calculation. A run that
skips the wallet calculation still refreshes per-NFT TDH once. Completion
announcements continue to wait for the identities sync after a full write.

A run that fails after its claim but before the signed id is on the marker
(for example a gateway error while fetching the anchor or price, or a failed
id write) has posted nothing. It releases its own marker with a conditional
delete (S3 `If-Match` with the claim's ETag), logs `[MARKER RELEASED]`, and
the next run uploads the export. The release needs `s3:DeleteObject` and
`s3:GetObject` on the markers. A marker that changed since the claim, or a
refused release, stays, and the export is held as below.

A marker without its row means a run started the paid upload and did not
record it: it may have been paid. No run uploads it again. Each run logs
`[UPLOAD MARKER WITHOUT UPLOAD ROW]` and sends a priority alert (once per
run, though both of its passes see it). Do not delete anything before
checking the transaction. Read the `transactionId` on the
marker (or the run's `[ARWEAVE TX SIGNED] [TX <id>]` line), then check
`GET https://arweave.net/tx/<id>/status`:

- **202 (pending):** check again once it is mined.
- **200 (mined):** the header is paid, but the data may be incomplete: a run
  can die after the header and before its last chunk. Before writing the row,
  check the data:
  1. Read `data_size` from the header, `GET https://arweave.net/tx/<id>`.
  2. **The deciding check:** download the data, `GET https://<gateway>/<id>`,
     from at least two gateways (`ardrive.net`, `turbo-gateway.com`,
     `arweave.net`). Each must return exactly `data_size` bytes. One gateway
     is never enough: `arweave.net` can serve an empty response for a
     transaction that is complete elsewhere, and the uploading gateway can
     still hold data the network lacks. Chunks can take hours to spread, so
     check again later before deciding that it is incomplete.
  3. **Advisory only:** the CSV's `block` column is the block, and its line
     count is close to the block's stored rows (`tdh` for wallets,
     `tdh_consolidation` for consolidated). Those rows can change after the
     upload (a same-block partial write, such as consolidations merging), so a
     complete export can miss this count. Look into a mismatch, but never
     delete a marker for it alone.

  If two gateways return exactly `data_size` bytes, the data is complete:
  write its row (date, block, `https://ardrive.net/<id>`). If, after waiting,
  fewer than two do, it was paid but failed. Nothing here re-seeds the chunks
  of a TDH upload: that needs the exact original bytes, and the wallet CSV
  cannot be rebuilt byte for byte, since its balance columns are live. So it
  is uploaded again, and paid for a second time, deliberately: if the block
  is still the newest TDH block, delete the marker, and the next run uploads
  it once more. Note the abandoned id.

- **404 at least two hours after the run** (its anchor has expired, so it can
  no longer be mined), **or no id on the marker** (it was never posted; left
  only when a release was refused or the run was killed before signing):
  nothing was paid. If the block is still the newest TDH block, delete the
  marker; the next run uploads it once.

A block that is no longer the newest is never uploaded again by a run: the
loop exports only the newest block, and its consolidated table has moved on.
Keep its marker. Filling that export is a one-off paid action for an
operator:

1. Build the CSV from the block's stored rows: `tdh` rows at the block for
   wallets, `historic_tdh_consolidation` rows at the block for consolidated.
2. Upload it once, and check its data as for a 200 above.
3. Write its row.

An export whose date already has an upload of another block is refused with a
priority alert; check which block is that day's midnight block before
replacing anything. A failure before the paid call (balances, CSV, key)
leaves no marker and is retried by the next run; so is a failure before the
signed id, whose marker is released. A delegationsLoop write that
makes a newer block while a run reads the stored rows skips the recovery
upload without a marker.

On its first run after this deploy, `tdhLoop` uploads only what the newest
full-write TDH block lacks. If `/api/uploads` and `/api/consolidated_uploads`
both already carry that block, it uploads nothing before its own day's
exports.

Deploy only `tdhLoop` for upload-only changes; unchanged schema and xTDH
dependencies do not need redeployment. Verify both `/api/uploads` and
`/api/consolidated_uploads` have the target snapshot date/block after invoking
the loop. Also verify both Arweave uploads and their S3 mirrors in the run logs.
New export links use the primary public gateway (`ardrive.net`) so readers do
not depend on `arweave.net` returning complete files after a successful upload.
The immutable Arweave transaction IDs, CSV schema and S3 mirror keys remain
unchanged. Existing links retain their stored gateway URLs.

The synchronous `dbMigrationsLoop` invocation waits up to 960 seconds for its
900-second Lambda and disables AWS CLI retries for that invocation. If its response
is lost, inspect the Lambda invocation logs and completion before retrying the
workflow; a failed CLI response does not prove the migration stopped.

A deploy job stops after 90 minutes. Post-deploy verification steps stop after
15 minutes, except the `dbMigrationsLoop` invocation (20) and the Lambda@Edge
distribution wait (40). A timed-out step fails the run like any other failure.
When the job is cancelled, the workflow attempts its failure alerts while the
runner can still run steps; a force-cancel can end the job before they run, so
an alert is best effort, not guaranteed.
The `api` deployment waits for each Lambda code and configuration update to
finish and makes up to three attempts when an update meets a concurrent change.
Each configuration attempt re-reads the environment, merges the deploy-managed
keys into it, and applies only to the revision it read, so a concurrent manual
change to other keys (for example `E2EE_BLOB_STORE`) is kept. If that read
shows code other than the uploaded package (another writer updated the code),
the deployment fails without changing the configuration. If a concurrent
change itself ends in a failed update, the deployment stops (fail closed); re-run
it once the function is healthy. The step logs only sanitized diagnostics: the
AWS error code, or a waiter outcome such as `waiter timed out` or `function
update failed`. It withholds raw AWS responses and error messages, because
update responses and some error messages contain environment values.

Inspect the failing job and logs. Fix attributable failures on the development
branch, merge the fix into the authorized target, and repeat only the required
deployments. Keep dependent frontend changes waiting for successful backend
dependencies. Report deployment health and E2E as separate outcomes. Investigate
known attributable regressions, but do not wait for E2E or block releases on
unrelated E2E failures.

Use a reviewed revert or compatible known-good source through the same ordinary
workflow for rollback; retain shared history and account for database/API
compatibility. Do not drop schema as part of a routine application rollback.
Report the run links, affected services, health/E2E outcomes, and remaining
failures. Preserve useful logs and artifact evidence without exposing secrets.

See [CI Pipeline Alerts](ci-pipeline-alerts.md) and the [deployment skill](../ops/skills/deploy-6529/SKILL.md).

### Public peer Wave

Deploy `dbMigrationsLoop` with `db_schema_scope=wave-peer-pilot-schema`
before the API. This scope creates and verifies only `wave_peer_gate` on the
writer. It does not run general synchronization. Confirm the migration response
echoes the exact requested scope. Keep the API inactive if verification fails.

Use an authorized operator's direct invocation of that same Lambda with the
same schema_scope and one explicit operation. Never pass identifiers or keys
to workflow dispatch, issue discussions or logs.

* `status` reads the installation flag and reports the runtime freeze settings.
* `probe` binds the private staging Web service verification key and expiring epoch to a signed access check only.
* `preview` authorizes one exact private staging Web origin for the designated Web wallet and reserved handle. Set a bounded expiry. Verify exclusive TLS ownership and network restrictions before activation. Confirm preview retirement before removing the tenant.
* `ingress` applies only to the staging region. Verify the two designated
  test wallet addresses, the exact test Wave, the creator, the reserved
  Desktop handle, the service public key and an expiry within one day.
  The normal application authorization checks still run.
* `enable` pins the approved Wave, epoch, policy, bounded validity interval,
  audience and independent public verification key. In staging the operator
  must also verify both assigned profiles. In production no QA assignment
  or staging ingress is accepted. Verify the matching signer and clients before
  enabling. Never substitute test credentials or a test issuer.
* `retire` takes the exact epoch. It withdraws authority for the deployment and
  that epoch cannot be reused. Stop the worker, invalidate client registrations,
  and verify delivery has stopped. Roll back the API while retaining the table.

Do not reuse an active epoch or overwrite a different assignment. Stop if
any eligibility, origin, actor, freeze, signature or scope check is uncertain.

Production assignments last at most 30 days. Schedule renewal review on day
23. Close the old service and retire the old epoch before authorizing a fresh
epoch and new device consent. One profile can use one Web and one Desktop
device. Its eight pending ticket slots are shared across sessions. A change
invalidates outstanding observations and tickets. Restart from a fresh challenge
after checking membership. Never repeat a Post automatically.

The staging setup grants exactly one attempt per operation. If an outcome is
uncertain, first reconcile the public address, profile and Wave with the API.
Do not repeat the write. If no effect is confirmed, stop and retire the epoch
before reauthorizing setup. Preserve completed records for reconciliation.
