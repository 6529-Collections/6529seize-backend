# On-demand reconsolidation

The existing `delegationsLoop` Lambda accepts a permanent maintenance action:

```json
{
  "action": "reconsolidate",
  "wallets": ["0x3c8a67ff9d751c3cce50c9acf617959396daacd3"]
}
```

Invoke it synchronously in staging or production using the existing AWS Lambda
invocation permissions. Select the intended environment's AWS region and Lambda;
the action operates on that deployment's configured database. Authorization is
provided by AWS IAM, independently of Sentry environment labels. It is not an
HTTP endpoint, and no persistent flag enables or repeats it.

Supply 1–100 valid, nonzero Ethereum addresses. Addresses are normalized and
deduplicated. Invalid actions, invalid addresses, missing/empty wallet lists,
and wallet lists without an explicit action fail instead of indexing normally.
An invocation cannot combine this action with the expiry/token-scope backfill
flag; remove that flag first.

The requested wallets are seeds: include a member of each group to refresh.
The Lambda expands them through the previous persisted TDH groups and current
confirmed consolidation groups. Both chain-event processing and this action
use the same reconsolidation function, in the same order:

1. Recalculate affected wallets' TDH at the latest UTC midnight.
2. Persist partial consolidated TDH and reconcile identities/profiles.
   The identities sync after the TDH write runs in short transactions within
   a five-minute budget per invocation, recomputing only the identities the
   write and its merges changed (plus recently rated profiles). A sync that
   needs a walk of every identity (after `tdhLoop`'s full rewrite, or the
   daily reconciliation) is left pending: a scheduled invocation resumes it
   after its delegations work; this maintenance action has no such resume,
   so the next scheduled invocation does it. Whatever a sync does not
   finish, or a failure (logged as `[IDENTITIES SYNC FAILED]`), is likewise
   left pending rather than failing the invocation. The xTDH recalculation
   is queued once the sync completes.
3. Rebuild consolidated NFT ownership, owner balances, and activity.
4. Reconcile subscription records.
5. For the maintenance action, update primary addresses for all affected wallets.

The successful response and logs include `action`, `status=completed`,
`requested_wallets`, `affected_wallets`, and the calculation `block`. Success
means all synchronous steps completed; the queued xTDH work runs separately.
If a step fails, the invocation fails and later steps do not run. The entire
pipeline is not one database transaction; inspect the failed step before retrying.

This invocation does not scan Ethereum delegation events, discover ENS names,
persist new registration/revocation events, or advance `nftdelegation_blocks`.
It ignores the normal `DELEGATIONS_RESET_BLOCK` scanning option. Ordinary
scheduled invocations without an action continue indexing normally. This action
recalculates existing data; it does not insert test links or change the activation
policy.

Maintenance and scheduled invocations share the Lambda's reserved concurrency.
A maintenance run longer than the schedule interval can temporarily throttle
scheduled invocations and their retries. Scheduled indexing resumes from its
unchanged checkpoint when the maintenance invocation releases the slot.

Deploy only `delegationsLoop` to make this handler change available. No schema,
API contract, IAM policy, schedule, or queue configuration change is required.

## After identity switch-on

From switch-on (`FEATURE_IDENTITY_ON_CHAIN=true`, or a valid
`IDENTITY_SWITCH_ON_AT` time that has come; a time before 2026-11-24 or before
`IDENTITY_FREEZE_AT` does not switch on), identities, their wallets and their
primary addresses come from the 6529 chain. The action is then refused,
whatever the identity mirror's flag says. It writes nothing and runs none of
the steps above. The invocation succeeds, and the response and log carry
`action`, `status=refused`, a `reason` and the `requested_wallets`. The log
line starts with `[RECONSOLIDATE REFUSED] [IDENTITIES ARE ON THE CHAIN]`.

After switch-on there is no manual way to rebuild a wallet's consolidated TDH,
owners or balances. Apart from the scheduled loops' own refreshes (`tdhLoop`'s
daily full rewrite, and the owners and balances loops' updates for wallets with
new transfers), the identity mirror's re-keying of the wallets the chain
regroups (a join or a removal) is the only targeted rebuild.
