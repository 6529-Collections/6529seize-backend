# Comparing subscription terms on staging

**Collect the series** simulates prepayment for every card in a term. **Auto-mint** estimates what the same copies could cost under flexible subscriptions. You can confirm only the prepaid trial. A flexible comparison saves no preference and spends no credit. This trial uses **50 simulated ETH per signed-in wallet**. It cannot move money, mint a card, publish an allowlist or change a flexible subscription. Existing flexible orders, deposits, balance calculations and Drop Forge jobs continue independently. Never send ETH to test the trial.

## Review a term

1. Sign in directly with the wallet that will own the trial. Proxy sessions cannot act for another wallet. The API requires both the staging deployment and the development runtime.
2. Choose how many copies of each card to include and how far to continue. The starting choice for a new trial is one copy of each of the next 39 cards. A preview never counts as consent.
3. Check the projected mint dates, quantity, price per copy, total, first cutoff and remaining trial credit before confirming. A card at 15:40 UTC closes to new commitments at 00:00 UTC the previous day. For the first eligible mint on 1 January 2027, confirmation must succeed before 31 December 2026 at 00:00 UTC. The trial uses the [shared calendar](shared-memes-calendar.md) for eligible dates and the proposed fixed 15:40 UTC opening even across daylight saving changes. These projections do not schedule releases.
4. For Collect the series, confirm the terms explicitly. The entire amount must fit in the simulated balance. One wallet can have one trial receipt at a time. Resetting the simulation clears the receipt and restores the test balance. A production commitment would bind the subscriber for the term. Reset is a testing control.

## Duration and priority

Both plans use the first eligible mint whose cutoff remains open. Choose exactly one range.

| Selector | Coverage |
| --- | --- |
| `cards` | The next 1 through `max_cards` scheduled releases. The maximum is all releases in 16 rolling seasons. |
| `season_number` | The remaining open cards in that named season. Before launch the first available season is SZN 18. Once `remaining_cards` reaches zero, disable the closed season. The next season requires an explicit selection. |
| `seasons` | From 1 through 16 rolling three-month terms from the first eligible mint. A year is four seasons and an epoch is sixteen. The end is exclusive, clamped to the final day of the month when necessary. |

For each prepaid copy, count the distinct cards covered at acceptance. **39 or more** qualify for priority through the last card. A commitment to **1 through 38** still binds the collector and uses ordinary placement and seniority. Two copies of 38 cards do not qualify. A one-season term starting 10 February 2027 has 38 cards. Selecting 39 cards instead adds a release. The flexible estimate never qualifies for priority.

The initial projections use **0.06529 ETH per copy**. Each total below assumes one copy per card. A later start or a calendar override can change both the count and cost.

| Seasons | First mint | Last mint | Cards | Simulated ETH |
| --- | --- | --- | ---: | ---: |
| 1 | 1 Jan 2027 | 31 Mar 2027 | 39 | 2.54631 |
| 4 | 1 Jan 2027 | 31 Dec 2027 | 157 | 10.25053 |
| 16 | 1 Jan 2027 | 30 Dec 2030 | 626 | 40.87154 |

## API and retry behavior

The [API contract](../src/api-serverless/openapi.yaml) defines the three authenticated operations. All amounts are decimal wei strings. Responses carry private, no-store cache instructions. The signed-in wallet comes from the session. The same schema generates clients and routes for every environment, so seeing these operations in a client does not imply availability. A missing or invalid session can return a plain HTTP 401 from authentication middleware before any trial code runs. With an authenticated session, a disabled trial returns 404. The trial reports validation, ownership, conflict and availability errors as JSON.

- `GET /subscriptions/committed/preview?plan=COMMITTED&cards=39&quantity=1` shows the current receipt if one exists and quotes a selection. Quantities range from 1 through 999. This preview can initialize an empty trial. Only confirmation spends trial credit. Omitting `plan` preserves existing committed requests. Older receipts omit the plan and priority fields. Use the original card count to interpret them.
- `GET /subscriptions/committed/preview?plan=FLEXIBLE&cards=39&quantity=1` returns `PREVIEW_ONLY`. It neither reads nor changes the trial ledger. It omits any receipt. The response carries the standard simulated starting amount in `available_wei`. Never use it as a balance. The total assumes delivery of every requested copy at the quoted price. Eligibility, available stock and future prices can change actual charges.
- `POST /subscriptions/committed/confirm` takes the exact prepaid selector and quantity without a plan field, the quoted `quote_id`, a fresh UUID `idempotency_key` and literal `accept_terms: true`. Preserve the original payload for retries. Switching from 39 cards to one rolling season requires another review, even when the dates happen to coincide. Refresh quotes from a previous terms version before confirming. Confirmation checks the wallet, state revision, dates, cutoff, eligibility, price, arithmetic and expiry again. A quote lasts at most ten minutes and never beyond the cutoff or trial expiry.
- `POST /subscriptions/committed/reset` takes the current `commitment_id`. A delayed reset cannot clear a later receipt. Old quotes become unusable.

The [Redis store](../src/subscriptions-committed/trial-redis.ts) checks the revision and deadline atomically against Redis time. Concurrent confirmations have one winner. An identical retry returns that receipt while it exists. A conflict (409) requires a fresh preview. A timeout or unavailable store (503) can leave a write outcome unknown. Read the preview again before retrying. Redis retains a confirmation for up to 24 hours and eviction can clear it earlier. This cache cannot establish a financial obligation.

## Allocation and settlement rehearsal

The [offline projection](../src/subscriptions-committed/allocations.ts) consumes a frozen account snapshot, the accepted term, the funded flexible balance and observed direct mint counts. It assumes that upstream selection has already consolidated accounts, assigned TDH slots and checked creator nominations. It does not run inside a live mint worker.

- Subtract 21 opening copies from the edition limit to get paid stock A. For C priority copies, the Phase 0 budget is the smaller of floor(A / 2) and A − C. Reject a snapshot that exceeds this budget. This leaves room for all priority copies even if Phase 0 uses every grant.
- Apply priority copies to Phase 0 grants first. Deliver the remaining priority copies at the beginning of Phase 1. Advancing a Phase 2 entitlement consumes it. Creator slots remain additive. Within each phase, priority requests precede ordinary ones. Sort priority requests by the last covered mint, latest first, then by confirmation time, earliest first. Short commitments join flexible requests in order of seniority, earliest first. Converting existing requests retains their original time. Additional prepaid copies use their confirmation time. Account ID breaks ties.
- Treat a flexible quantity as the collector's target total. Two committed copies against a flexible target of three leave one flexible request. Fund it from remaining credit only. Airdrops precede direct mints in each phase. Clip orders to available stock and carry actual remaining stock forward.
- Recompute the statement from final delivery observations. A delivered prepaid copy incurs no second debit. A terminally failed prepaid copy earns a credit at the quoted price. Missing observations stay pending. A failed transaction alone does not establish a final failure. Only delivered flexible copies incur a debit. Replays cannot add a second charge or credit.

When supply runs out, the projection tracks the portion clipped before delivery separately from the quantity actually sent. For a short prepaid order, a final reconciliation can credit the clipped portion once the caller attests to closure and supplies every delivery outcome. A still-open plan cannot establish this credit.

The rehearsal assumes atomic delivery for the quantity sent in each row. A row of two copies cannot represent one delivered copy and one failed copy. Leave mixed outcomes pending until the operator can reconcile them. Before production, either prove atomicity or assign stable identifiers to independently settled quantities. Test mixed outcomes and retries before posting credits. The snapshot assumes a single receipt and one flexible seniority per account. It cannot establish the history of overlapping changes or renewals.

The [MySQL rehearsal](../src/subscriptions-committed/rehearsal/sql-store.ts) exercises the same confirmation logic on disposable tables with competing writers, revision history, rollback and clock checks after lock waits. The staging API uses Redis only. No application migration installs these tables.

## Verification and production limits

With dependencies installed in the root and API packages and Docker running, run the following from the repository root.

```sh
./bin/6529 run test -- --runInBand src/subscriptions-committed src/api-serverless/src/subscriptions/committed-subscription
./bin/6529 run build:ci
(cd src/api-serverless && ../../bin/6529 run build)
```

Only the API service needs staging deployment. To disable the trial independently, set `DISABLE_COMMITTED_TRIAL` to any nonempty value on that service. All three operations return 404 for authenticated callers while disabled. Leave this variable unset to allow the staging trial. It cannot enable the trial on another environment. To roll back, redeploy the previous API and hide the trial in the client. Temporary records expire independently. No financial rollback applies.

Before taking funds, define who owns an order after a wallet consolidation, which cleared deposits can pay for it, when a missed card becomes final, and how calendar changes and credits affect the term. A durable ledger must isolate committed funds from flexible spending, preserve terms across restarts and reconcile each delivery with the mint and payment records. The existing single-phase fulfillment and debit paths cannot infer prepaid status from an airdrop. Production needs a separate integration and independent review of those controls.
