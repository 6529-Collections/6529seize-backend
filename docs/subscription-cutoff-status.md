# Subscription status for closed upcoming cards

Product guidance requires subscription changes and top-ups by 00:00 UTC on the
day before a Meme Card mint. This change does not calculate or redefine that
deadline. It reuses the backend's existing closed-card boundary: the latest
ingested Meme, plus one unreleased card on a Monday, Wednesday, or Friday when
the latest ingested Meme is from an earlier UTC date. The API now uses that same
card boundary for automatic-mode updates, direct card subscription and quantity
updates, counts, and subscription-status reads.

After that boundary, the profile Upcoming Drops API and the homepage's
per-card upcoming-status API use the saved card subscription. A missing card
record is unsubscribed; current Automatic mode must not supply a subscription
for a closed card. Existing card opt-ins and opt-outs remain authoritative.
Enabling Automatic mode, including through the first top-up, applies to later
cards. Turning it off also leaves the closed card's saved choice unchanged.

Automatic-mode updates retain the cutoff calculated before selecting the card
rows to update. An update accepted before midnight may finish afterward; there
is no second cutoff check for mode changes. This preserves the existing behavior
for both direct mode changes and first top-ups. A deposit made before midnight
but first processed afterward still uses processing time. Deposit-time eligibility
and reconciliation of delayed deposits into a finalized list are outside this
change.

Closed-card aggregate subscription counts use the finalized subscription list,
so a later top-up or mode change does not change the displayed mint-day count.
Future-card counts continue to use current preferences and available balance.

The latest card id and its MySQL `TIMESTAMP` epoch are read together; host
timezone conversion does not determine the UTC mint day. Direct selection and
quantity writes recheck the cutoff in their transaction before returning, so a
cutoff reached during the preceding asynchronous work rejects and rolls back the
write. This does not add a lock shared with the daily finalization job.

The existing schedule assumes NFT ingestion is current through the preceding
release and infers at most one unreleased card on a mint day. Prolonged ingestion
outages or skipped releases require operational reconciliation; this change does
not derive historical releases from a calendar. The upcoming-list starting id
deliberately uses `getMaxMemeId(true)` (completed cards), while the cutoff uses the
latest ingested card, so today's ingested card remains visible and closed.

The cutoff and status handling above does not rebuild finalized subscription
lists. Subscription selection and allocation remain
separate: a selected card can have no assigned phase. The frontend displays
`No subscription allocation` only for a subscribed first upcoming card after
normalized distribution is published and successful lookups establish that no
subscription phase is assigned. An API failure is not evidence of no allocation.

The cutoff and status handling keeps the existing response fields. Season
rollover adds optional eligibility forecasts and an error code for quantity
requests over the limit. The frontend help corpus documents these states.
Deploy `api` and `subscriptionsTopUpLoop` (which bundles the shared mode updater)
before the companion frontend change. No entity synchronization or migration is
required.

## Season rollover eligibility

The first three cards of a season use the preceding season's complete set
count. Card 4 onward uses complete sets of the current season's released cards.
An account without a qualifying set has a minimum eligibility of one.
During rollover, the profile shows the previous season's eligibility for
the opening three cards and a separate estimate for card 4 onward.
The estimate uses complete sets of the
opening cards whose mints and ownership are indexed so far. Until card 1 is
indexed, there is no current-season estimate.

On the final scheduled mint day, Upcoming Drops includes the next season
from 00:00 UTC. Until the closing card is indexed, the first three rows of
the next season show estimated quantities based on the closing season so far.
Later rows show a dash. Minting settings keep one eligibility count during
this preview. Once the closing card is indexed, settings show both groups.

Automatic updates skip closed cards, even when a mint-day row remains
visible. A reset checks the cutoff for each batch. Changing to One edition
sets open automatic rows to one, even after a provisional list was built.
Switching back to All eligible restores each card's estimated quantity.
Manual requests and opt-outs stay in place. Both daily writers check the
current preference when they rebuild the list.
Finalization caps the request by eligibility and available balance.

The profile, quantity checks, public report, funding forecast and automatic
quantity updates use the same estimates for each card. Until card 4 has an
estimate, calculations for later cards use the next drop's eligibility.
Manual requests and opt-outs still take precedence. For example, with all
eligible editions selected, a balance for 15 editions covers card 3 at 10
and card 4 at 5. For a saved request of 7 on card 4, the forecast counts
5 editions. The request stays at 7 unless the owner changes it.

When an account reports multiple sets and its distinct card count differs
from the season's released card count, forecasts and daily lists check that
account's consolidated holdings. A missing card leaves eligibility at one.
For up to 1,000 keys the holdings query filters by account and card. Larger
reads aggregate the selected cards once and keep only the requested keys
in memory. This avoids large pairs of SQL lists that can cause MySQL to scan
the entire holdings table.
While ownership is catching up, forecasts retain the cached count and mark
affected opening rows as estimates. A transfer that preserves the distinct
count still depends on the normal balance refresh.

Both daily writers check that the target follows the latest indexed card.
Outside card 4, consistent season totals need no mint history. If a batch
contains an inconsistent multi-set count, the writers share one check of
the last released card in that season before reading the affected accounts.

For card 4, the job reads consolidated holdings for cards 1–3 directly.
One query checks for mints of each card and compares their latest blocks
with the ownership checkpoint. Both writers wait for all three cards.
Forecasts use consecutive cards starting at card 1 and stay estimates until
all three are ready. If card 4 is next and none are ready, an All eligible
opt-in asks the subscriber to retry and leaves the saved choice intact.

An unrelated trade by a mint recipient has no effect on these checks.
Transfers discovered below the checkpoint still rely on normal ownership
replay. The owner loop advances the checkpoint after saving the consolidated
holdings.

If the season or owner index is behind, the job fails before publishing and
the existing daily subscription priority alert reports which index is behind
when alerts are configured. After indexing catches up, compare the token ID in
the failure with the current retry target. Retry the daily job only if the
target is still the failed card, then verify the list before distribution. If
the target has advanced, escalate recovery for the original card. A successful
run for the later card leaves the original card's missing list unresolved.

### Rollout

Deploy these backend services in order before the first subscription list of
the new season.

1. `nftOwnersLoop` keeps the consolidated per-card holdings readable while a
   reset rebuilds them. The loop advances the ownership checkpoint after it
   saves the holdings.
2. `ownersBalancesLoop` uses season-aware eligibility when it synchronizes
   automatic subscription quantities.
3. `delegationsLoop` applies the same cutoff when wallet consolidation
   changes trigger balance and quantity updates.
4. `subscriptionsTopUpLoop` uses the same eligibility rule when a first top-up
   enables automatic subscriptions.
5. `api` (`seizeAPI`) exposes the rollover forecasts and validates manual
   quantity edits.
6. `subscriptionsDaily` applies rollover eligibility when it finalizes each
   list. This deploy also updates `subscriptionCoverageReconciliationLoop`,
   which uses the same season rule for funding forecasts.

The rollout uses the existing database schema and scheduled ownership indexing.
Once the backend services are healthy, invalidate the subscription details
and Upcoming Drops response caches, including the public upcoming counts
and individual card count endpoints. Redis keys are shared across API releases.
Then deploy the companion frontend and reload open Subscriptions pages.
[Frontend PR #5339](https://github.com/6529-Collections/6529seize-frontend/pull/5339)

Verify the forecast with holdings that differ between seasons. Before
distributing card 4, verify that the published list uses the indexed holdings
of all three opening cards and caps saved requests by eligibility and available
balance.

To roll back, restore the previous service releases as a group and invalidate
the same caches once the rollback is healthy. Reload any open Subscriptions pages
so they read the restored API's eligibility. If an affected list has already
been published, verify its quantities before distribution.
