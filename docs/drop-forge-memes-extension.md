# Drop Forge · proposed Memes extension

This is an unsigned integration and local fork rehearsal. The existing
[Manifold launch worker](drop-forge-auto-launch.md) remains the only wired
production path. No scheduler, signer, API, migration or balance write uses
this module. Do not feed these calls to the Manifold signer.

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

Before live use, bind the frozen review ID to durable reservations, resolve
identity merges under lock and check the current balances. Record confirmed
redemptions and debits in one database transaction with durable uniqueness
per chain, extension, subject and batch. Provide canonical block checks,
reorg recovery and expiry or refund handling. Exclude registered extension
cards from legacy redemption, earnings, Research and payment logic. Route
the mint UI, claims, proof service, statistics and TDH readers by token
origin. Validate those changes in an isolated environment before enabling
any signer. The current preview deliberately makes no durable mutations.

## Rehearse without live writes

Use the paired Memes checkout with its top-level submodules, Foundry 1.7.1
and cached Solc 0.8.37. Set `MEMES_EXTENSION_DIR` to its absolute
`extension` directory. Supply a read-only archive endpoint privately via
`MAINNET_RPC_URL`. From the backend root run

```bash
./bin/6529 ci
(cd src/api-serverless && ../../bin/6529 ci)
./bin/6529 run test -- --runInBand src/drop-forge/memes-extension
./bin/6529 exec ts-node -r tsconfig-paths/register scripts/rehearse-memes-extension.ts
```

The standard Jest environment needs Docker for its database setup.
The two focused suites mock the repository boundary. The
[manual runner](../scripts/rehearse-memes-extension.ts) passes synthetic
calldata to the paired Foundry harness via temporary binary files.
It uses card 592 on the fork at 26,696,629 and calendar slot 600 for a
January 2027 example. The paired run observes actual reservation state and
mint logs. The receipt identifiers and finality flags are synthetic.
Expected issuance is 21 opening, 106 subscription, four direct and 179
Research copies. The 110 paid copies yield 7.1819 ETH. The 25% example
pays 1.795475 ETH to the creator and 5.386425 ETH to the network.

## Future validator authority

Drop Forge would submit reproducible inputs. Validators would execute the
rules and finalize the decisions. The Ethereum bridge would verify them.
A narrow adapter would apply only authorized actions. Treasury funding
and a verified return path for finalized Ethereum receipts are separate
requirements. The target has no privileged signer fallback. The current
role verifier and emergency and admin roles are interim mechanisms.
