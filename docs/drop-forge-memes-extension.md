# Drop Forge · proposed Memes extension

Drop Forge can prepare, arm and run a Memes V2 release against a local
Ethereum fork and a disposable MySQL database. The existing
[Manifold worker](drop-forge-auto-launch.md) remains the only launch path
with a production transport. No deployed scheduler, API or signing key
enables extension payments. Keep all rehearsals local.

## From today's inputs to a reviewed release

1. **Prepare and finalize.** Keep Craft publication, the EMMA phase lists and
   the subscription cutoff, funding and ranking jobs. Process assigns eligible
   rows to Phase 0, Phase 1, Phase 2 or Public. The public list counts final
   accounts. The ranked rows carry the subscribed copies. The normalized
   distribution and stored proofs record what the operator finalized.
2. **Preview.** Call [previewExtension](../src/drop-forge/memes-extension-preview.ts)
   with a reviewed configuration, an independently verified deployment
   snapshot, the current UTC second and a fixed initialization second.
   It compares chain, collection, verifier, extension and governed network
   recipient. One transaction reads the LaunchSource, the private final
   records and the Finalize checks. Obtain code hashes, registration,
   authority, next card ID and deployment values independently. Passing a
   deployment object does not verify a node or perform a chain read.
3. **Review the package.** The [planner](../src/drop-forge/memes-extension-plan.ts)
   converts the Craft Arweave ID to a full metadata URL. It preserves the
   calendar's Athens starts and allowlist gaps. The Public phase ends exactly
   86,400 seconds after Phase 0 starts. The first adapter supports one fixed
   artist payee and the standard price on subscription phases. Creator share
   ranges from 0 through 50,000 parts per 100,000. Review the opening creator
   and team rows and check the configured Museum quantity against any existing
   Museum entry. The approved package binds the Museum and Research addresses.
   The governed network address must still match at execution.
4. **Rebuild proofs.** Use the stored V7 roots only for Finalize verification.
   Serve the new recipient and quantity proofs from `lists` for direct
   mints. Public has a zero root. [directMint](../src/drop-forge/memes-extension-plan.ts)
   builds a call from the phase grant. Check current usage, time and inventory
   separately. The contract enforces the cumulative limit.
5. **Reserve and deliver.** Review the release subject and each phase subject
   independently. Compare them to contract hashes. Approve and initialize
   the release, approve each manifest and register every reservation before
   the first sale. Check the remaining copies and exact payment budget.
   Deliver up front by phase. The operator limit is 100 recipients per
   transaction and 20,000 total entries. The contract allows 200 per
   transaction. A 200-row call exceeded the current five-million gas
   envelope. Simulate individual batches with actual receivers and fees.
   An overfull edition stops preparation. Resolving the cutoff or altering
   ranked allocations requires another reviewed snapshot.
6. **Reconcile.** Each successful delivery must match the extension event
   and the corresponding core mint events. Compare a complete, finalized
   journal with the starting balances. Use `deliveryQueue` to compare
   the subject, remaining copies and bitmap at the same block. Recheck
   approval, pause, expiry and available ETH. Allow for gas separately.
   Reconcile pending transactions and nonces before retry. Pause does not
   extend the seven-day deadline. A replaced root requires new evidence.
7. **Close and pay.** After all subscriptions reconcile, wait an hour past
   the last sale. Read lifetime issuance, reservations, Research recipient,
   settlement status and hash together. Compute the shortfall through the
   lower of 310 and the cap. Approve the verified subject and settle before
   expiry. Check the permanent finality flag and Research balance delta.
   Distribute available revenue. Use the reviewed factory and the stored
   artist wallet to create the predicted wallet and release the creator
   payment. Check the actual escrow flags and withdrawals. Never run the
   separate legacy Pay Artist action for this card.

## Payment and accounting boundary

The [private allocation join](../src/drop-forge/memes-extension-subscriptions.ts)
preserves the final record ID and paying identity even when several accounts
share a destination. Compare the private review ID as well as the public
release hash. The latter cannot detect an identity change behind a wallet.
Keep the private plan out of HTTP responses, analytics and logs.

The legacy [transaction loop](../src/transactionsProcessingLoop/subscriptions.ts)
searches zero-value mints and resolves an outstanding subscription by
destination. A paid extension delivery sends ETH. The new
[reconciler](../src/drop-forge/memes-extension-reconciliation.ts) charges
only the matched allocations in exact wei. It rebuilds the result from the
opening snapshot, deduplicates the same receipt and stops on conflicting
evidence. Another payer can fulfill a valid batch. Hold that exception for
review without charging subscribers or sending it again.

## Database and worker

[armExtension](../src/drop-forge/memes-extension-store.ts) takes the same
preparation lock as Process and Finalize, checks for pending jobs and a
competing Manifold launch, re-reads the inputs and verifies the review ID.
It freezes one run per mainnet Memes token. The operator provides the
reviewed split factory and treasury separately. The review ID does not
authenticate those two inputs. Register the three
[entities](../src/entities/IDropForgeMemes.ts) through the normal schema
sync before any consumer uses the new queries. Follow the
[service rollout order](architecture.md#drop-forge-automated-launch).

| Table | Durable state |
| --- | --- |
| `drop_forge_memes_runs` | Private inputs, revision and completion. Workers reconstruct and recheck the plan on every wake. |
| `drop_forge_memes_holds` | One allocation per token and final row ID, with an account digest and exact wei. A hold reserves funds across extension runs. It never moves ETH. |
| `drop_forge_memes_operations` | One row per token and action. The digest binds target, calldata and value. A unique transaction hash, block height and block hash record execution. |

The [rebuild registry](../src/rebuild/manifests/mint.manifest.ts) keeps
these tables as `EXEMPT`. Public data cannot reconstruct private inputs,
pending holds or sends that lack a recorded hash. Before recovery, stop
all senders and balance writers. Restore the three tables and subscription
ledger to a consistent point. Reconcile every open release with finalized
receipts, signer history and account debits, including activity since the
backup. Keep sends disabled until every ambiguous action and reservation
has an explanation. A missing row alone never authorizes a retry.

The [launch handler](../src/dropForgeLaunchHandler/index.ts) dispatches
`memes-extension:<token>` only with an explicit
[worker](../src/drop-forge/memes-extension-worker.ts) and result handler.
The queue message carries the ID and revision. It carries no calldata,
balances or credentials. Every tick checks finalized history. A stale
worker cannot claim an action twice because every transition compares the
locked revision. There is at most one unresolved action per release.

Before claiming a send the worker simulates the exact call from the payer
at the latest block. It refuses initialization and reservation once the
first phase starts, even when the finalized block still precedes the sale.
A failed simulation leaves the SQL revision unchanged. State can still
change between simulation and inclusion. Keep a margin for finality and
transaction inclusion when scheduling the opening.

| Result | Operator response |
| --- | --- |
| APPROVAL | Independently verify the subject and obtain approval outside the payer. Recheck after finality. |
| WAIT | Wake at the indicated UTC second. Recheck the finalized time and inventory. |
| SUBMITTED or RECEIPT | Await a successful canonical receipt at or below the finalized block. Never resubmit on timeout. |
| RECOVERY | Find the original transaction. Call `recover(token, hash)` only after checking the sender and nonce. The worker checks chain, sender and exact call. An unknown outcome requires manual reconciliation. |
| CONFIRMED | Read the next committed revision and continue. |
| COMPLETE | Check final balances and archive the release evidence. Repeated wakes are harmless. |

Before sending a paid batch and again before charging, the worker locks
the allocation, account and holds. It checks the identity switch, wallet,
phase, ranking, quantity and balance. It rejects shadow mode and changed
assignments. A confirmed delivery commits debits, redemption counts,
hold removal and receipt evidence together. In identity mode the same
transaction appends the existing subscription journal and runs its money
rules. Each charge identifies the paying account. Its mint count covers
the full transfer to the destination, including other accounts sharing
that wallet. Legacy mode writes the coverage refresh request in the debit transaction.
Before submitting, an account must cover all holds. After finality the
current batch must still be affordable. Other holds remain in place and
block further sends if another service has reduced the available balance.

Both automatic redemption readers skip confirmed extension cards. Before
confirmation they skip only the recorded initialization transaction.
A claim without a transaction hash stops the cursor if that card has a
zero-value mint. Recover the original hash or investigate the outcome
before resuming. A reverted initialization with a recorded hash cannot
suppress another transaction. The worker counts exclusions in the log.

The worker compares direct sales, paid deliveries, final issuance and
the Research amount. It checks each distribution against the creator
fraction rounded down in wei, including distributions by other callers.
An escrow flag stops completion for review. The single fixed payee may
share a Works wallet with other releases. A withdrawal releases the
wallet's available amount. A confirmed withdrawal ends this card's claim
on the shared balance. A later deposit stays available for a separate
withdrawal. Use the per-card distribution logs for attribution.

## Rehearse without live writes

Use Docker with Linux containers, Foundry 1.7.1, cached Solc 0.8.37 and
the paired Memes checkout with top-level submodules. The scripts use
`~/.foundry/bin` by default. For another installation, set
`MEMES_FOUNDRY_BIN` to the absolute trusted binary directory. Set
`MEMES_EXTENSION_DIR` to its absolute `extension` directory. Supply a
read-only Ethereum archive endpoint privately in `MAINNET_RPC_URL`.
Run from the backend root.

```bash
./bin/6529 ci
(cd src/api-serverless && ../../bin/6529 ci)
(cd "$MEMES_EXTENSION_DIR" && forge build --offline && forge build --offline rehearsal/ForkAuthority.sol)
NODE_OPTIONS=--max-old-space-size=12288 MEMES_WORKER_REHEARSAL=1 ./bin/6529 run test -- --runInBand --runTestsByPath \
  src/drop-forge/memes-extension-store.db.test.ts \
  src/drop-forge/memes-extension-fork.db.test.ts
```

The [fork test](../src/drop-forge/memes-extension-fork.db.test.ts) skips
unless explicitly enabled. The [runner](../scripts/memes-local-fork.ts)
starts its own Anvil and exposes only read methods upstream. It checks
the local client, chain and block 26,696,629 against the expected hash.
Only that loopback node receives transactions. It uses impersonation,
two-slot epochs and local time jumps. Testcontainers runs the backend
schema and migrations on disposable MySQL 8.3. The test seeds synthetic
Craft metadata, balances, unassigned subscriptions and frozen EMMA results.
It runs Process, Public fallback, Finalize, review, arming and the launch
handler. It creates a fresh worker per wake and drops the acknowledgement
of the first paid batch. It rejects a different hash, recovers the original
and compares every journal charge with the fork's ERC-1155 transfers.

The fixture pairs token 592 with calendar slot 600 in January 2027. Expect
21 opening copies, 106 subscription copies for 105 accounts, four purchases
and 179 Research copies. The 110 paid copies yield 7.1819 ETH. At 25% the
creator withdraws 1.795475 ETH and the network receives 5.386425 ETH.
All 105 holds clear. The 105 ETH opening balance falls to 98.07926 ETH.
No live subscriptions, deposits, Safe signatures, hosted queues or
external EMMA requests participate.

For a separate deterministic calldata replay, run
`./bin/6529 exec ts-node -r tsconfig-paths/register scripts/rehearse-memes-extension.ts`.
That [Foundry runner](../scripts/rehearse-memes-extension.ts) uses
synthetic receipt identifiers and finality flags.

## Before enabling any live transport

- Review schema rollout and retention. Restrict access to frozen records.
  Coordinate other balance writers with the holds. They can still change
  balances between submission and finality. A mismatch stops accounting.
  Test identity changes, restore and operational recovery at production scale.
- Schedule approvals, reservations and batches with actual Ethereum finality
  and fee headroom. This worker waits for finality serially. The two-hour
  synthetic opening lead is no assurance that a production release will fit.
- Define a reviewed path for rejected transactions, missing hashes, sponsored
  deliveries, reorgs, cancellations, escrow recovery and expired holds.
  Never infer a refund or charge solely from the passage of time.
- Review the treasury, nonce handling and approval transport. Route proofs,
  receipts, reporting, manual payments, Research, earnings and TDH by
  token origin. Check deployed dependencies and the actual recipient accounts.

## Future validator authority

Drop Forge would submit reproducible inputs. Validators would execute the
rules and finalize the decisions. The Ethereum bridge would verify them.
A narrow adapter would apply only authorized actions. Treasury funding
and a verified return path for finalized Ethereum receipts are separate
requirements. The target has no privileged signer fallback. The current
role verifier and emergency and admin roles are interim mechanisms.
