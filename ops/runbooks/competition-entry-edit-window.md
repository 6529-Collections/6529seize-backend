# Competition entry edit window rollout

This change ships together with #2706 (the voter notice): merge #2703, then
#2706, and deploy them as one backend change.

An author's edit inside an entry's first 15 minutes writes one new column,
`competition_entry_content_versions.votes_reset` (nullable `int`). The table
already exists. The `competition-entry-edit-window` schema scope adds that
column and nothing else: it synchronizes only
`CompetitionEntryContentVersionEntity` and skips migrations, maintenance and
every other table. A full-scope `dbMigrationsLoop` run from a ref with this
change also adds the column, together with every other pending entity change;
use this scope to add only this column.

The scope is offered by `Deploy a service` only on a ref that contains this
change, so merge it to `1a-staging` (staging) or `main` (production) first.

Before the production run, confirm that `SCHEMA_SYNC_DESTRUCTIVE_GUARD` is
`block` in the production `prod/lambdas` secret, which `src/env.ts` loads into
the function's environment. Do not start the production run until it is.
`block` holds back dropped columns, tables and unique keys. It does not hold
back dropped non-unique indexes or foreign keys, or changed columns; the check
below covers those.

Optional check before each run, for a person with read access to that
environment's database:

1. Run `SHOW CREATE TABLE competition_entry_content_versions;`.
2. Check that it shows exactly these 11 columns: `entry_id`, `version`,
   `competition_id`, `drop_id`, `content`, `signature_message`, `signature`,
   `signed_payload`, `signed_content`, `actor_id`, `created_at`. It should also
   show the primary key (`entry_id`, `version`), the indexes
   `idx_competition_entry_content_drop` (`drop_id`) and
   `idx_competition_entry_content_competition` (`competition_id`), and no
   foreign keys.
3. If it shows anything else, do not run the scope: the sync would change the
   table to match the entity.

Deploy in this order, staging first and then production. Verify each step
before starting the next.

1. `dbMigrationsLoop` with `db_schema_scope=competition-entry-edit-window`.
   The run must acknowledge the scope. In the invocation's logs,
   `[SCHEMA_SYNC_PLAN]` lists one statement,
   ``ALTER TABLE `competition_entry_content_versions` ADD `votes_reset` int NULL``,
   and `[SCHEMA_SYNC_DONE]` reports 1 planned and 1 applied, with no
   `[SCHEMA_SYNC_DESTRUCTIVE_PLAN]` warning. This check comes after the
   statements have run: the logs show what was applied and cannot hold anything
   back. If the plan lists anything else, stop and investigate before the next
   step. A rerun plans no statements.
2. `pushNotificationsHandler`.
3. The website, with 6529seize-frontend #5162. Unlike the usual backend-first
   order, it is safe before the api: it only displays a reason
   (`AUTHOR_EDITED`) that the api starts writing with #2706.
4. `api`.

Steps 2 to 4 pass their deployment's build, artifact, version and health
checks. On staging, after step 4, submit a test entry, edit it inside its
window and check that the edit saves; after the window closes the edit is
refused with `COMPETITION_ENTRY_EDIT_WINDOW_CLOSED`. An edit resets the entry's
votes, so do not test on a real production entry.

For a rollback, revert only the api code and keep `votes_reset` on the entity
(`src/entities/ICompetitionEntryContentVersion.ts`). Never run a full-scope
`dbMigrationsLoop` from a ref without it: that sync would drop the column, or,
with the guard set to `block`, refuse every full sync until someone acts.
Before any api rollback past #2706, keep a build that skips unknown release
reasons, as the paragraph #2706 adds to `ops/runbooks/voting-credit-returns.md`
says:

> Rolling `api` back past the edit release would make readers without the
> unknown-reason skip fail on stored `AUTHOR_EDITED` notices; keep a build with
> the skip.
