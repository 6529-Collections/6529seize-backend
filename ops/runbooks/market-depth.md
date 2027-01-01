# OpenSea market depth

The market collectors preserve OpenSea listings and offers for The Memes,
Meme Lab, Gradients and each indexed NextGen project. This supplies quoted
market depth and a rolling auditable history; see [Retention](#retention).

## Capture and storage

`marketStatsLoop` paginates the collection listing and offer endpoints alongside
the existing market statistics. A complete snapshot stores the original provider
payload and normalized orders as compressed archives. Current orders and the
completed snapshot pointer change in one database transaction. Failed or older
polls cannot replace a newer completed snapshot. NextGen projects are partitioned
by their OpenSea collection slug and local collection ID.

Existing price statistics and order-book collection run concurrently with
separate deadlines. Both tasks settle before the database context closes, so
a slow backfill cannot consume the time reserved for price statistics. All
NextGen order books are attempted before lifecycle maintenance begins.
The four collectors have 1 GiB of memory to accommodate concurrent work;
monitor reported peak memory as collection sizes grow.

`marketDepthStreamLoop` subscribes to listing, bid, collection offer, trait offer,
cancellation, invalidation, revalidation and sale events. It reconnects through
the official OpenSea SDK, batches writes and bounds its in-memory queue. REST
event catch-up uses a closed time window, overlap and a persisted pagination
cursor. Immutable event IDs deduplicate replay and overlapping sources.
Status reconciliation runs before REST catch-up. Catch-up processes a bounded
batch and checkpoints each completed page; a deferred batch resumes the same
closed window on the next run. Only the final page advances the completed
watermark. A planned pause is logged separately from provider or database
failure.

Orders missing from a newer snapshot enter persistent status reconciliation.
Expiry and confirmed provider status changes can produce observed lifecycle
events. A missing order or HTTP 404 is not proof of cancellation. Temporary
failures remain retryable. Public activity identifies whether an event came
from Ethereum, provider delivery or a status observation.

OpenSea Stream delivery is best effort. REST cannot replay every cancellation,
invalidation or revalidation. Recorded history is therefore not a guarantee of
every off-chain action, especially before capture began or during an outage.

## Interpretation

- Raw integer amounts and token IDs remain strings. Unit prices divide an
  order's original total by its original NFT quantity; remaining quantity is
  tracked separately after partial fills.
- Payment currencies remain separate. ETH and WETH are not added together.
- Private, inactive, expired and future-start orders do not contribute to
  current public depth. Recorded cancellations, invalidations and fills
  conservatively suppress older quotes until a complete refresh.
- Collection offers share one order budget across eligible tokens. Several
  offers can also share a bidder's funds, and several listings can share a
  seller's inventory. Displayed quantities are quoted depth, not a verified
  executable liquidity or acquisition-cost estimate.
- Explicit token criteria can establish eligibility. Unverified trait criteria
  remain visible separately and do not contribute to price levels.
- Dynamic-price orders, bundles and unsupported payment shapes remain in the
  source archive but do not receive a misleading fixed unit price.

## API

`GET /api/market-depth/{contract}/{token_id}` returns snapshot freshness,
currency-specific price levels, cumulative quoted quantities and paginated
orders. A cursor is bound to the book it started from. Reload the first page
when the book changes. `unavailable` means no completed capture; a completed
empty book is a different state. Snapshots older than one hour are marked stale.

`GET /api/nft-activity` merges canonical on-chain transactions with recorded
market lifecycle events. It accepts collection, token, wallet and action
filters and uses cursor pagination. Marketplace copies of sales and transfers
do not duplicate canonical transaction rows. Off-chain actions do not require
a transaction hash. Raw provider payloads are not returned by either API.

Activity uses the API read pool and may briefly lag newly captured events in
production. Critical order-book and order-status reads retain the writer. For
token activity, token-specific and collection-wide events are selected separately
in descending time/ID order, each limited to the requested page size plus one.
Wallet, action and cursor predicates apply inside both branches before their limits. At most
two pages of candidate IDs are merged before fetching the selected public
fields. Each branch names its index, because MySQL otherwise reads a token
branch through the contract/time/kind index and goes through every recent event
of the collection: a Gradient token page took 12 to 18 seconds in production.

- Without an action filter, both branches force
  `idx_market_depth_events_token_occurred` (`FORCE INDEX`). Nearly every event
  matches, so the read stops at the limit.
- With an action filter, the token's own branch names
  `idx_market_depth_events_token_occurred_kind` (token index plus `kind`) in an
  optimizer hint. The kind runs as an index condition, so the branch reads the
  table only for matching events. Through the token index, each event of the
  branch in the 30-day window is read from the table to test its kind. On
  staging, listing, expiration and revalidation token pages timed out at 29
  seconds.
- With an action filter, the collection-level events get one branch per kind
  of the action, each naming `idx_market_depth_events_token_kind_occurred`
  (`kind` before the time). Each branch reads its kind's newest events and
  stops at the limit; a kind without collection-level events is one lookup.
  Some actions never happen at collection level (listings, for one), so
  through a time-ordered index the branch read every collection offer of the
  30-day window to find none: Gradient listing token pages took about 10
  seconds in production.
- MySQL ignores a hint while its migration-managed index is missing, so deploy
  the indexes [before the `api`](../../docs/deployment.md#filtered-token-nft-activity).
  If filtered token pages are slow after an `api` deploy, first check that
  both indexes are visible on the database serving API reads.
- With a wallet filter, MySQL chooses for a single collection-level branch,
  because no token index has the maker or taker. The token's own branch keeps
  its index.

Request timer reports separate transaction, marketplace-event, history-start
and activity-partition query timings.

Collection-level cancellation requests for a single collection and resolved
wallet select the maker and taker scopes separately. Each scope applies all
filters and the cursor before taking the requested page size plus one. The union
removes duplicate IDs before the final page limit and primary-key lookup. The
maker/time and taker/time indexes let each scope start at the matching wallet's
events. Deploy the [wallet activity indexes](../../docs/deployment.md#wallet-filtered-nft-cancellations)
before the updated `api`.

Collection-level requests for a single collection without a wallet read
`idx_market_depth_events_contract_occurred_kind` (contract, time, ID, kind) in
descending order. The action filter runs on the index entries, so only the
returned page is read from the table. Before this index, a Memes listings page
read about 8,000 recent events of every collection to find 101 matches (1 to
13 seconds in production). Requests across several collections still use the
time index. See [collection-wide NFT activity](../../docs/deployment.md#collection-wide-nft-activity).

## Snapshot publication coordination and timing

All four market-stats functions acquire the same transaction-scoped row in
`market_depth_publication_locks` immediately before deleting/reinserting current
orders. Provider fetching, normalization, compression and transactional archive
insertion stay parallel; current-order replacement through commit takes turns.
All publishers keep the partition → archive → shared lock → orders lock order. Commit or rollback releases the lock automatically. Lock acquisition
uses the database session's existing InnoDB lock-wait timeout; timeout errors
abort the whole publication and preserve the previous complete book.

`MARKET_DEPTH_DB` emits one `[SNAPSHOT PUBLICATION]` record per attempted
transaction, including failed attempts:

- `lock_wait_ms`: time acquiring the shared row, or time waiting before failure.
- `lock_held_ms`: time from acquisition through transaction finalization,
  including commit/rollback and adapter cleanup; null if never acquired.
- `insert_ms`: time mapping, constructing SQL and inserting all current-order
  batches; null if insertion was never attempted.
- `lock_wait_timeout_s`: the actual session InnoDB lock-wait limit, read without
  changing session settings.
- `total_ms`, `order_count`, `outcome`, `phase`, `lock_acquired`, public collection
  identifiers and generated snapshot ID support comparison across collectors.

Timings use a monotonic clock and milliseconds. `outcome=error` describes the
failed call and does not assert rollback after an ambiguous COMMIT. These logs
contain no provider payloads, order values or credentials. Compare wait and hold
percentiles against collection size and snapshot freshness before changing the
coordination strategy.

For this coordination change, deploy `dbMigrationsLoop` with
`db_schema_scope=market-depth-publication-lock` first, then `marketStatsLoop`
(all four functions). The scoped sync registers only the new lock entity and
skips unrelated migrations/maintenance. Old collectors remain compatible with
the additive table but do not coordinate until updated; allow in-flight old
invocations to settle before evaluating results. No API, stream or frontend
rollout is needed. Rolling back application code leaves the lock table intact.

## Lock-wait diagnostics

When an event save, an event purge batch or a snapshot publication fails with
`ER_LOCK_WAIT_TIMEOUT` or `ER_LOCK_DEADLOCK`, `MARKET_DEPTH_LOCKS` logs one
`[MARKET DEPTH LOCK DIAGNOSTICS]` warning before the error propagates. It reads
the writer's own lock tables on a fresh connection:

- `transactions`: every open InnoDB transaction (oldest first, at most 20) with
  its age, wait, rows locked and modified, and the shape of its current or
  latest statement. Literal values are replaced with `?`, including a value
  MySQL cut off before its closing quote.
- `lock_waits`: writers still waiting, with the blocking transaction, table,
  index and lock modes.
- `locks`: lock counts per transaction, table, index, type and mode.
- `unavailable`: the MySQL error code for any of these the database user may not
  read. `INNODB_TRX` needs `PROCESS`; the others need `SELECT` on
  `performance_schema`. A denied table is skipped for the rest of the process.

Each process takes at most one snapshot per 30 s, and none when a budgeted
caller has under 5 s left; those failures log `snapshot_skipped` (`cooldown` or
`budget`) with only the operation fields. The staging and production grants
have not been checked, and no grant change is needed before deploying: the
first warning's `unavailable` field shows which reads the database user lacks.
Granting them is a separate decision.

The snapshot is taken after the failed write's own wait ended, so a holder that
committed in that moment is missing; other writers still waiting usually name
it. A failed event save or purge batch also logs `phase`, the step it was in:
`connection` (getting a pooled connection and starting the transaction),
`session`, `cursor` (the partition's cursor row, shared by every writer of
that partition), `events` (the event insert), `cursor_update` or `commit`
for saves, and `delete` for purge batches. Use `operation` (`append_events`,
`purge_events`, `publish_snapshot`), `contract`, `rows` and `elapsed_ms` to
match a warning to its invocation. The snapshot runs after a publication's
`[SNAPSHOT PUBLICATION]` record, so its time never counts as lock wait or hold.

Writers also report themselves, which needs no extra grants: every event save
and purge batch that takes 1 s or more logs `[MARKET DEPTH SLOW WRITE]` with
`operation`, `contract`, `rows`, `outcome`, `phase`, `started_at`, `total_ms`
and `phase_ms` per step, whether it committed or not. Match these to failures
by time: `started_at` plus `total_ms` is when the write ended.

- A likely holder spent its time after taking its locks: mostly in `events`,
  `cursor_update` or `commit` of a save, and its run overlaps the failure.
- A purge batch is one autocommit `DELETE`, so its `delete` time also covers
  its pool wait and any lock wait. A slow purge that committed is a possible
  holder only when no failure of its own overlaps it; check its rows examined
  per call in Performance Insights, which should match the rows it deletes.
- A waiter logs `outcome: error` with its time in the step named by the
  matching `[MARKET DEPTH LOCK DIAGNOSTICS]` warning, usually about 3 s in
  `cursor` or `events`.
- Time in `connection` is pool or transaction start-up, not lock holding.

## Deployment and verification

Use the repository deployment skill and current service catalog. Apply the
entity schema through `dbMigrationsLoop` before deploying `marketStatsLoop`,
`marketDepthStreamLoop` and the API. Deploy the dependent frontend afterward.
The database changes add tables; rollback should retain captured data and
restore the prior service artifacts rather than drop those tables.

Verify completed snapshots and progressing timestamps for all four contract
families, including each minted NextGen project. Compare an active multi-edition
order's original and remaining quantities with OpenSea. Exercise both APIs,
cursor replacement, empty and stale states, and market events without a
transaction hash. Inspect collector logs for exhausted retries, queue overflow,
failed catch-up or archive limits; a deployed Lambda version alone does not
prove successful capture.
Also verify that existing price statistics complete and that deferred REST
pages make progress across runs. A fresh order book alone does not prove that
historical catch-up has completed.

Check EventBridge rules targeting each collector after deployment. The
stack-managed schedules must be the only recurring trigger for these functions;
an older shared rule can otherwise queue duplicate work despite reserved
concurrency of one. When retiring a duplicate, first verify the replacement
rule is enabled and targets the same function, remove only that function's
target from the older rule, and read back both rules. Preserve all other
targets on shared rules.

## Retention

Each `marketStatsLoop` run ends with a retention pass for its own contract,
even when the refresh failed. Within a four-minute budget it deletes, in small
batches:

- snapshots completed more than 14 days ago, except the latest snapshot per
  collection and any snapshot still referenced by current orders;
- reconciliation rows whose `next_attempt_at` is more than 7 days old. These
  are resolved rows, or pending rows that waited unprocessed for the whole
  window; retried rows keep moving `next_attempt_at` forward;
- events observed more than 30 days ago, except every event for an order still
  in the live book. The depth API applies an order's latest terminal event
  regardless of age.

Each table is limited to 100,000 deleted rows per run, so a backlog drains over
several runs.

An event batch is chosen by a non-locking read and deleted by primary key. The
`DELETE` names the primary key in an optimizer hint: without it, a full batch of
1,000 long event ids exceeded MySQL's `range_optimizer_max_mem_size`, and the
`DELETE` fell back to a full table scan. Under REPEATABLE READ that scan locked
every row it read for about two minutes per batch, so concurrent event saves
timed out. In Performance Insights, the `DELETE`'s rows examined per call
should stay close to the rows it deletes. The activity feed hides market events older than 30 days and
reports `market_history_started_at` no earlier than that cutoff. On-chain sales
and transfers come from `transactions` and are unaffected.

InnoDB reuses the freed pages for new rows, so table files stop growing but do
not shrink. Rebuild a table (`OPTIMIZE TABLE`) only when the space must return
to the volume, and only with free storage at least equal to its retained size.

Before this policy, roughly 1M events, 90K reconciliation rows and 300
snapshots a day accumulated without deletion. In October 2026 they filled the
staging database's storage.

## Archive

Production keeps the history that retention removes. Before retention runs,
each `marketStatsLoop` run uploads its contract's completed hours to the S3
bucket `6529-market-depth-archive-<account>` (6529-infra stack
`Prod-MarketArchive`, us-east-1), within a three-minute budget and up to 48
hours per kind:

- `market-depth/v1/events/contract=<c>/date=<YYYY-MM-DD>/hour=<HH>/part-<NNNN>.jsonl.gz`:
  every event observed in that hour, one JSON object per line with all columns,
  including the provider payload (`raw`), at most 50,000 events per part;
- `market-depth/v1/snapshots/contract=<c>/date=<YYYY-MM-DD>/hour=<HH>/`: each
  snapshot completed in that hour as `<completed_at>_<id>.raw.json.gz` and
  `.normalized.json.gz` (the stored archives, byte for byte), plus
  `manifest.jsonl.gz` with every snapshot's metadata and keys.

An hour is archived once it ended at least 20 minutes ago: the stream
collector writes events up to one invocation (15 minutes) after receiving them. Hours without rows
produce no files. After each hour, the collector records how far it got in
`market-depth/v1/_state/<kind>/contract=<c>.json` (`archived_through`).
Retention never deletes events or snapshots at or after that watermark, and
deletes none of a kind before its first archived hour. If the archive or its
watermark fails, the run reports the error, and retention keeps everything not
yet archived. The reconciliation queue is not archived: snapshots show when
each order disappeared.

Objects move to Glacier Instant Retrieval after 30 days (still readable
immediately) and to Deep Archive after a year. The bucket is versioned, and
replaced versions expire after 30 days. Staging sets no bucket
(`MARKET_DEPTH_ARCHIVE_BUCKET` empty), so its retention is not gated.

To reconstruct an order's history, combine its listing or offer event (expiry
in `raw.payload.expiration_date`) with any later cancel, invalidate or sale
event. The snapshot sequence shows when the order left the book.

Monitor snapshot count and compressed byte growth, reconciliation backlog and
oldest due retry, and last completed capture per partition. The collectors log
an archive summary and a retention summary per run. Combined compressed archives are
limited to 6 MiB per snapshot, with 4 MiB per archive. This keeps driver
hex-encoding below a conservative 16 MiB SQL packet budget, including headroom.
Oversize capture fails visibly instead of truncating depth.
