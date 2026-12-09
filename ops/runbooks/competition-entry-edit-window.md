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
the function's environment. Do not start the production run until it is. If
it is still `report` or unset, stop and get approval for the change first:
changing the setting is a separate production configuration decision, and the
Config / Env section of `pr-reports/2522.md` describes it.

With `block`, a whole plan is refused when it drops a column, a table, a unique
key or the primary key, renames a table, or has a statement the guard does not
recognise. TypeORM plans a column type or length change as a drop and an add,
so that is refused too. `block` does not hold back dropped non-unique indexes
or foreign keys, or a column changed in place (`ALTER TABLE ... CHANGE`, the
form TypeORM uses for default, nullability and collation changes); the check
below covers those. `docs/schema-sync-plan-check.md` lists every case.

Optional check before each run, for a person with read access to that
environment's database:

1. Run `SHOW CREATE TABLE competition_entry_content_versions;`.
2. Check that it shows exactly these 11 columns, with these types, and
   `NOT NULL` only where listed (a column without `NOT NULL` is nullable):
   - `entry_id` `varchar(36)` `NOT NULL`
   - `version` `int` `NOT NULL`
   - `competition_id` `varchar(36)` `NOT NULL`
   - `drop_id` `varchar(100)` `NOT NULL`
   - `content` `json` `NOT NULL`
   - `signature_message` `text`, nullable
   - `signature` `text`, nullable
   - `signed_payload` `json`, nullable
   - `signed_content` `json`, nullable
   - `actor_id` `varchar(100)` `NOT NULL`
   - `created_at` `bigint` `NOT NULL`

   If the scope has already run there, a 12th column, `votes_reset` `int`,
   nullable, is expected too. It should also show the primary key
   (`entry_id`, `version`), the indexes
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
   (`AUTHOR_EDITED`) that the api starts writing with #2706. The website build
   also carries #5158's Edit action; an edit saves only after step 4.
4. `api`.

Steps 2 to 4 pass their deployment's build, artifact, version and health
checks. On staging, after step 4, submit a test entry, edit it inside its
window and check that the edit saves; after the window closes the edit is
refused with `COMPETITION_ENTRY_EDIT_WINDOW_CLOSED`. Then submit a test entry
that mentions one person and, inside its window, edit it so it keeps that
mention and adds one more; only the newly mentioned person gets a mention
notice. An edit resets the entry's votes, so do not test on a real production
entry.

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
