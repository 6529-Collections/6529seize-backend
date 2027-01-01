# Transactions Loop Ingestion Runbook

## Why ingestion fails closed

`transactionsLoop` verifies mappable Alchemy transfers before saving them:

- every transfer must have a non-blank Alchemy `uniqueId`;
- token counts must agree with the transaction receipt; and
- every mapped NFT transfer must have a matching receipt log with a safe count;
  legitimate zero-value ERC-1155 initialization transfers remain indexed with
  `token_count = 0`.

A failed verification rejects the whole batch. This deliberately prevents the
contract checkpoint from advancing past an unverified transfer. Skipping or
quarantining a transfer without a durable replay checkpoint could silently lose
it when the next invocation starts from the latest saved block.

Receipt verification reuses the transaction and receipt requests already made
by value resolution. It adds no database queries and no additional receipt RPC
requests.

## Alerting

Each production function has a one-minute CloudWatch `AWS/Lambda` `Errors`
alarm:

- `memesTransactionsLoop`
- `gradientsTransactionsLoop`
- `memeLabTransactionsLoop`

The alarms publish to the existing `cloudwatch-alarms` SNS topic and Discord
notification path. The wrapped Lambda handler also reports the original error
to the function-specific Sentry environment.

### Pricing alerts

A **Mint pricing unverified after trace failure** alert means payment attribution
could not be verified when the mint rows were saved. The priority wave post
or correlated CloudWatch logs list the block, hashes, and affected row count.
Verified free Memes airdrops and zero-quantity Manifold claim initializations
bypass payment tracing after receipt verification.

When the priority wave is configured, the mint write queues affected hashes
for delivery. The loop drains up to ten due blocks per invocation, even when
the index scan produces no new rows. Failed wave posts remain pending and are
eligible again after five minutes. A subsequent scan that verifies pricing
clears any pending alert for that hash. A committed post and its notifications
mark the hashes as delivered in the same transaction. An unconfigured wave produces
one grouped diagnostic per affected block per scan.

Check the affected hashes for internal payment and investigate the stored price
and primary proceeds if there is evidence of payment. The finalized scan may
advance while the price is unverified. The delivery retry only posts the alert.

## Triage and recovery

1. Identify the failing function, transaction hash, contract, token, and block
   from Sentry or CloudWatch logs.
2. Compare the Alchemy transfer response with the canonical transaction
   receipt. Check whether the failure is transient provider unavailability,
   a missing `uniqueId`, a missing matching NFT log, or an unsafe token count.
3. For a transient provider failure, let the scheduled loop retry. It runs
   every minute and resumes from the unchanged database checkpoint.
4. For a persistent mismatch, do not skip the transfer or manually advance the
   checkpoint. Verify the canonical receipt first, then repair the affected
   transaction through the controlled custom replay workflow.
5. Confirm the corrected raw and consolidated ownership balances, rerun
   downstream TDH calculation when historical ownership changed, and verify the
   loop advances beyond the affected block.

If the alarm remains active after provider recovery or a controlled repair,
escalate with the function name, contract, block, transaction hash, and both
the indexed and receipt representations.

## Correcting the two matched Seaport purchases

The pricing fix corrects future indexing. Apply the historical repair after
deploying the fix and `customReplayLoop`.
[Pricing PR](https://github.com/6529-Collections/6529seize-backend/pull/2694)

The November 30, 2026 purchase covered 34 cards. The September 14, 2026
purchase covered four.
[November receipt](https://etherscan.io/tx/0xc035fa4d762759025c8ec53b4700a570ca403d9ce0efcf264024a078c46fdcb4),
[September receipt](https://etherscan.io/tx/0x2a40ad8aa65cefd189dcf143ee4de4c0b38775d5ef8481347b70b89e8b029710)

Invoke `customReplayLoop` for each purchase. Start with this payload and
substitute the second hash for the September purchase.

```json
{
  "job": "SEAPORT_MEMES_SALE_PRICE_REPAIR",
  "mode": "DRY_RUN",
  "transaction_hash": "0xc035fa4d762759025c8ec53b4700a570ca403d9ce0efcf264024a078c46fdcb4"
}
```

Check the preview against the receipt's listing prices. They total
2.877079 ETH for the November purchase and 0.0720689 ETH for the September
purchase at indexer precision. Then invoke with `mode: "APPLY"`. Each apply
validates the full set of sale rows, corrects the ETH and USD values, and
queues the buyer and sellers for activity reconciliation in one database
transaction. A repeat dry run should show an empty `changes` list.

Verify the corrected rows through `/api/transactions`. Check the wallet
activity totals after `aggregatedActivityLoop` processes the queued wallets,
and card volume after the next successful Memes `marketStatsLoop` run.

## Correcting the 13 Gradient Dutch auctions

Deploy `transactionsLoop` first to preserve the settlement price on replay.
Then deploy `customReplayLoop`. The API reads the transactions table directly.
This repair needs no schema change or API deployment.

Use the 13 hashes in [the repair targets](../src/transactions/gradient-dutch-sales.ts).
Compare each preview with the [first transfer record](https://github.com/6529-Collections/gradient/blob/805d75b3a455660b2401a87538deafbdcba1c8dd/deployments/first-transfers.csv).
The price comes from the Wyvern `OrdersMatched` event in the same transaction
as the transfer. The buyer received the difference between the submitted
ETH and the settlement. Prices in the index use eight decimal places.

Invoke `customReplayLoop` once per hash in preview mode. For Gradient #35 use

```json
{
  "job": "WYVERN_GRADIENT_DUTCH_PRICE_REPAIR",
  "mode": "DRY_RUN",
  "transaction_hash": "0x58eb6a17b75e4ce39b5d329621a877d819430fe47c0bf05eca6a1f2c23aad2c5"
}
```

Expect one change from 2.49211043 to 1.22416991 ETH for #35, or no changes
if the row already matches. Stop on a mismatch. After approval, repeat with
`APPLY`. Each transaction locks the reviewed row, updates ETH and USD using
the historical rate and queues both wallets for activity reconciliation.
Retry the preview to confirm no changes remain. Check `/api/nft-activity`
and `/api/transactions` by contract and token ID, matching the original hash.
Check wallet totals after `aggregatedActivityLoop` processes the queue.
