# Competition entry edit window rollout

This change ships together with #2706 (the voter notice): merge #2703, then
#2706, and deploy them as one backend change.

An author's edit inside an entry's first 15 minutes writes one new column,
`competition_entry_content_versions.votes_reset` (nullable `int`). The table
already exists. The `competition-entry-edit-window` schema scope adds that
column and nothing else: it synchronizes only
`CompetitionEntryContentVersionEntity` and skips migrations, maintenance and
every other table.

The scope is offered by `Deploy a service` only on a ref that contains this
change, so merge it to `1a-staging` (staging) or `main` (production) first.
Deploy in this order, staging first and then production. Verify each step
before starting the next.

1. `dbMigrationsLoop` with `db_schema_scope=competition-entry-edit-window`.
   The run must acknowledge the scope. In the invocation's logs,
   `[SCHEMA_SYNC_PLAN]` lists one statement,
   ``ALTER TABLE `competition_entry_content_versions` ADD `votes_reset` int NULL``,
   and `[SCHEMA_SYNC_DONE]` reports 1 planned and 1 applied, with no
   `[SCHEMA_SYNC_DESTRUCTIVE_PLAN]` warning. If the plan lists anything else,
   stop and investigate before the next step. A rerun plans no statements.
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

For a rollback, roll back the application through the ordinary workflows and
keep the column. Code without this change does not use it.
