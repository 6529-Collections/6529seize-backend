# Drop Forge launch automation setup

This is the setup guide for EMMA Process and Finalize, Craft Launch/Update Claim, scheduled launch actions, and reports mentioning `@dropforgeops`. Operational behavior, phase times, manual evidence and transaction recovery are described in [Drop Forge automated launch operations](drop-forge-auto-launch.md). The [architecture overview](architecture.md#drop-forge-automated-launch) shows the components, queue delivery, signing boundary and exact scheduled groups.

**Maintenance:** update this guide in the same change whenever configuration, deployment roles, signing permissions, reporting access or rollout behavior changes. Keep `.env.sample`, the workflow generator and the companion frontend aligned. Wallet and reporting identities remain operator-supplied; never commit real credentials or private keys. Contract bindings, chain and gas policy are versioned.

## 1. Choose the environment

| Deployment | Protected GitHub environment | AWS region | Ethereum chain |
| ---------- | ---------------------------- | ----------- | --------------------------------------------------------------- |
| Staging | `staging` | `eu-west-1` | Sepolia `11155111`, selected by the reviewed staging policy |
| Production | `production` | `us-east-1` | Mainnet `1` for real Memes launches |

Use separate KMS keys, operational wallets, waves, profile configuration and spending limits for each environment. A profile or wave UUID must belong to the application's selected environment. The deployment injects `DROP_FORGE_STAGE`. Staging selects Sepolia and production selects mainnet. GitHub Actions uses the environment's `AWS_DROP_FORGE_DEPLOY_ROLE_ARN` for both Drop Forge workers.

Runtime configuration is loaded from AWS Secrets Manager **`prod/lambdas` in the function's region**, including for staging. The API, launch worker and preparation worker must read compatible configuration. The loader caches it in each warm process; follow the normal service restart/redeployment procedure when changing configuration. Changing a secret is not proof that every running instance has adopted it.

Execution role references are versioned in `serverless-config/{staging,prod}/drop-forge.js`. No new GitHub environment variables or role secrets are needed. The existing GitHub deployment authentication stays in place. The API, launch handler, distribution handler and Memes transaction indexer receive `DROP_FORGE_STAGE` from their deployment. Do not put it in Secrets Manager. The handler stacks also inject `DROP_FORGE_SCHEDULE_GROUP` and `DROP_FORGE_SCHEDULER_ROLE_ARN`; do not add these to the runtime secret. Queue names are fixed in the stacks and discovered through SQS, so no queue URL setting needs to be supplied manually.

## 2. Set up the wave and profiles

For staging, create or choose a dedicated Chat wave named **Drop Forge Ops**. Use a regular wallet to create the posting profile `@drops6529` and choose the profiles to notify on failures. Record the staging wave and profile UUIDs.

| Runtime setting | Required value |
| -------------------------------- | ------------------------------------------------ |
| `DROP_FORGE_OPERATIONS_WAVE_ID` | Drop Forge Ops wave UUID |
| `DROP_FORGE_BOT_PROFILE_ID` | Posting profile UUID for `@drops6529` |
| `DROP_FORGE_ALERT_PROFILE_IDS` | Nonempty comma-separated recipient profile UUIDs |

The posting profile must see the wave (and its parent, if any) and have chat access. Every alert recipient must be able to see it. Configure group membership accordingly. The worker validates these permissions before accepting a launch and before reporting.

`@dropforgeops` expands to those recipients through the same global-mention mechanism as `@devs6529`. Use `@drops6529` to mention the posting profile directly. The posting profile uses a separate wallet from the KMS signer. Use its profile UUID for report authorship.

### Enroll the report signing key

Create a dedicated `ECC_NIST_EDWARDS25519` signing key in the worker's AWS region. Export its raw 32-byte public key and have the wallet that owns `@drops6529` approve a [Signed Posts device grant](auth/wallet-auth.md#device-signing-grants) with only the `post` scope. Register the grant under that wallet in the target environment. Put the key ARN in `DROP_FORGE_REPORT_SIGNING_KEY_ID` and the registered grant ID in `DROP_FORGE_REPORT_DEVICE_GRANT_ID` in the regional runtime secret. Both handler roles need `kms:Sign` on that exact report key. The launch role separately retains access to the Ethereum transaction key.

Keep the grant active and renew it before its expiry. Configure the new grant ID and refresh both workers after renewal. If the grant is unavailable or signing fails, reports stay pending for retry. Verify a staged report's author-signed status and proof before enabling scheduled work.

Make the recipient setting available to `api`, `dropForgeLaunchHandler` and `memesDistributionHandler`. The new handlers create their own reports and resolve mention recipients when creating each drop. Existing subscription and other reporting services do not need redeployment or new recipient configuration for these automation alerts. Their existing `@devs6529` alerts are unchanged.

### What tags the group, and where

| Source | When `@dropforgeops` is included | Wave destination |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `dropForgeLaunchHandler` | Recorded failures for initialization, claim updates, airdrops (including Research), signing/broadcasting and manual/recovery reconciliation | `DROP_FORGE_OPERATIONS_WAVE_ID` |
| `memesDistributionHandler` | Failed processing/finalization jobs or jobs paused because EMMA authorization expired/was denied; an explicit distribution reset does not tag the group | `DROP_FORGE_OPERATIONS_WAVE_ID` |
| A normal post containing the global shortcut | A chat participant includes `@dropforgeops` | The wave where the participant posts it |

Successful actions, already-completed skips and ordinary status reports go to the same operations wave without tagging the group. The shortcut selects recipients, not a destination: manually using it does not forward a post to the operations wave. Recipient visibility and notification settings still apply.

Automation reports do not fall back to the subscriptions wave or a developer wave. All posts introduced here, including the 15:55 UTC post-mint preview, use only `DROP_FORGE_OPERATIONS_WAVE_ID`. Existing mint announcements and `DEPLOYER_ANNOUNCEMENTS_WAVE_IDS` are unchanged and never a destination for this feature. Posts use compact Markdown and type-specific emojis, without large headings. Failures that prevent creating a wave report remain observable through the existing CloudWatch/Sentry monitoring and retained report retry state.

## 3. Create the AWS execution roles

In **IAM → Roles → Create role**, choose **AWS service → Lambda**. Create separate execution roles for launch and preparation. Their trust policies must allow `lambda.amazonaws.com` to assume them. Provide the usual scoped runtime permissions for logs, VPC networking, Secrets Manager, database/Redis access and the existing wave/push delivery path. Confirm network access to RPC, KMS, Secrets Manager and the upstream APIs from the configured subnets.

Scope the launch role's `kms:GetPublicKey` and `kms:Sign` to the Ethereum transaction key. Grant both handler roles `kms:Sign` on the separate Ed25519 report key. Match those grants in the two key policies and review existing broad IAM grants when checking effective access. In production, install the [signing guards](../ops/iam/backend-production/README.md#drop-forge-deployment-policies) on both runtime roles to require signing calls to come from their assigned Lambda.

Role names are maintained in the stage configuration:

| Role | Staging name | Production name |
| ------------------- | --------------------------------- | ------------------------------ |
| Launch Lambda | `drop-forge-staging-launch` | `drop-forge-prod-launch` |
| Distribution Lambda | `drop-forge-staging-distribution` | `drop-forge-prod-distribution` |
| Scheduler delivery | `drop-forge-staging-scheduler` | `drop-forge-prod-scheduler` |

Serverless builds their ARNs using the deployment account and partition. Provision these roles administratively before deployment; change the stage file if your approved role names differ. These are separate roles, not aliases for the shared Lambda role. The Scheduler delivery role trusts `scheduler.amazonaws.com`, restricted by `aws:SourceAccount` and the ARN of `drop-forge-{stage}` schedule group. It can only `sqs:SendMessage` to `drop-forge-launch`, `memes-distribution` and their `-dlq` queues in the selected region. It has no KMS signing permission.

Required runtime permissions, scoped to this account and region:

- API role: `sqs:GetQueueUrl` and `sqs:SendMessage` on the two work queues.
- Each handler role: `sqs:GetQueueUrl`, `sqs:GetQueueAttributes`, `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility` and `sqs:SendMessage` on its own queue; existing wave/push delivery permissions.
- Each handler role: `scheduler:CreateSchedule` and `scheduler:DeleteSchedule` on `schedule/drop-forge-{stage}/forge-*`, plus `iam:PassRole` for only the Scheduler delivery role, restricted to `scheduler.amazonaws.com`.
- Launch alone: `kms:GetPublicKey` and `kms:Sign` on the exact operational key.
- Both handlers: `kms:Sign` on the dedicated Ed25519 report signing key.
- Dedicated deployment role: scoped CloudFormation/SQS/alarms/event-source-mapping permissions, Scheduler group and readiness schedule management, and `iam:PassRole` for the two exact Lambda execution roles and the regional Scheduler delivery role, each restricted to its service. Each Lambda role is paired with its assigned function.

The API and handlers do not require `lambda:InvokeFunction` for this feature. Install `DropForgeHandlersDeployment.json` and `DropForgeDispatchDeployment.json` on the dedicated role according to the [staging](../ops/iam/backend-staging/README.md#drop-forge-deployment-policies) and [production](../ops/iam/backend-production/README.md#drop-forge-deployment-policies) runbooks. Verify the staging deployment before installing the production role. No permissions to edit arbitrary IAM policies are added to deployment. Ensure VPC endpoints or outbound networking allow SQS and Scheduler as well as RPC/KMS/EMMA.

The handler Serverless stacks own their encrypted standard SQS queue, a 14-day DLQ, and a CloudWatch DLQ alarm. Launch owns the `drop-forge-{stage}` Scheduler group and four recurring readiness schedules that use the existing queue, DLQ and Scheduler role. The shared mint calendar filters out days without a scheduled drop. Mint Watch reports require working RPC and signed Ops wave reporting even when Automatic launch is off. Queues deliver one job/claim per invocation, with SQS maximum concurrency and Lambda reserved concurrency both set to two. The SQL signer lock still serializes transactions; a concurrently owned preparation checkpoint backs off instead of spinning. Each invocation owns a separate watchdog. Standard queues can redeliver: SQL locks, action readiness and persisted signed intents remain the safeguards against repeated transactions; queue delivery alone is not an exactly-once guarantee.

## 4. Create the KMS wallet

In the AWS region selected above, open **KMS → Customer managed keys → Create key**:

1. Choose **Asymmetric** and **Sign and verify**.
2. Choose **`ECC_SECG_P256K1`** with AWS-generated key material. The NIST P-256 option is a different curve and will be rejected by the worker.
3. Give the key a descriptive environment-specific alias and select its administrators.
4. Permit only the launch execution role to use it for the required signing operations, subject to your administrative access policy. Review both IAM and the key policy.
5. Record the key ARN. Keep this key stable while transactions or wallet funds exist. A replacement key has a different wallet address; do not repoint its alias during an active launch or assume it inherits funds or contract-admin permission.

AWS KMS retains the private key; there is no seed phrase/private key to put in Secrets Manager. Retrieve the public key and derive the Ethereum address once. From a configured backend checkout, with AWS access to `kms:GetPublicKey`:

```bash
aws kms get-public-key \
  --region <worker-region> \
  --key-id <key-arn> \
  --output json > kms-public-key.json

./bin/6529 exec node -e '
const { readFileSync } = require("node:fs");
const { createPublicKey } = require("node:crypto");
const { computeAddress } = require("ethers");
const key = JSON.parse(readFileSync(process.argv[1], "utf8"));
if (key.KeySpec !== "ECC_SECG_P256K1" || key.KeyUsage !== "SIGN_VERIFY") {
  throw new Error("Wrong KMS key type");
}
const jwk = createPublicKey({
  key: Buffer.from(key.PublicKey, "base64"), format: "der", type: "spki"
}).export({ format: "jwk" });
const x = Buffer.from(jwk.x, "base64url").toString("hex");
const y = Buffer.from(jwk.y, "base64url").toString("hex");
console.log(computeAddress("0x04" + x + y));
' kms-public-key.json
```

Replace the angle-bracket placeholders before running. This downloads public information and does not sign or send a transaction. Remove the temporary JSON file after recording the address. Configure `DROP_FORGE_KMS_KEY_ID` with the **key ARN** and `DROP_FORGE_SIGNER_ADDRESS` with the derived **Ethereum address**. The worker independently verifies that they match before signing.

AWS references: [create an asymmetric key](https://docs.aws.amazon.com/kms/latest/developerguide/asymm-create-key.html), [key specifications](https://docs.aws.amazon.com/kms/latest/developerguide/symm-asymm-choose-key-spec.html), [GetPublicKey](https://docs.aws.amazon.com/kms/latest/APIReference/API_GetPublicKey.html), [Lambda execution roles](https://docs.aws.amazon.com/lambda/latest/dg/lambda-intro-execution-role.html), and [PassRole permissions](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_passrole.html).

## 5. Configure runtime settings

Add the reporting and wallet values above to the regional runtime secret, plus:

| Runtime setting | Meaning/default |
| ----------------------------------- | ------------------------------------------------------------------------------------------- |
| `ETHEREUM_RPC_URL` | Existing mainnet HTTP(S) RPC configuration |
| `ETHEREUM_SEPOLIA_RPC_URL` | Existing Sepolia HTTP(S) RPC configuration |

Contract bindings, receiver, chain, confirmations and gas limits live in `src/drop-forge/drop-forge.policy.ts`: staging uses Sepolia's existing creator, production uses the Memes creator, and both pin the existing proxy and deployer payment receiver. The reviewed gas limits are 100 gwei per gas, 5,000,000 gas per transaction and 0.1 ETH maximum gas cost per transaction. Each limit applies independently; gas is estimated and these are ceilings, not amounts to spend. Change policy through a reviewed commit, not secret overrides. Artist payment principal still requires its own explicit positive cap before opting in. Retired chain/contract/receiver/gas/calendar/recovery override secrets have no effect; remove them from the regional secret during rollout. Keep signer and stage policy stable until outstanding transactions settle. An on-chain receiver mismatch blocks execution and raises an alert; automation never adopts or repairs it silently.

The existing `JWT_SECRET` must match between API and preparation worker. EMMA uses the clicking administrator's authorization, encrypted for the durable job. **No EMMA service-account token or new encryption secret needs prepopulation.** Existing EMMA endpoint configuration and the operator's upstream permissions still apply.

Automatic launch and automatic artist payment default Off. Turning automatic launch Off prevents new scheduled transactions while queued signed intents continue receipt, replacement and cancellation reconciliation. Reviewed fresh-nonce retries still require Automatic launch to be enabled.

## 6. Deploy disabled, then observe without contract-admin permission

### Post-mint verification and the 15:55 UTC preview

The existing configured `ETHEREUM_RPC_URL` (or chain-specific equivalent) and the database must agree before Research or Pay Artist can be sent or skipped as already satisfied. No second RPC provider, new contract or new RPC secret is added. The comparison uses a finalized block after public mint closes, pinned by hash, and cumulative DB mints through that same block. Burns do not reduce this count. Use the latest finalized block covered by the durable indexer checkpoint, at most five minutes behind the finalized tip. A moving tip does not require the indexer to finish in the exact same second. Missing, older or pre-close coverage defers work.

The creator consumer in `transactionsLoop` records finalized scan coverage only after normal discovery and an explicit bounded rescan succeed. Empty blocks are covered; incomplete pagination or a changed block cannot advance the marker. Existing transaction history is retained. The versioned production policy selects the mainnet Memes creator for coverage tracking. Explicit start/end backfills do not advance normal coverage. The ordinary contract history must already be complete; the marker does not certify or repair old data. The existing transaction discovery service indexes mainnet. It publishes coverage for the versioned production mainnet policy. The extra scan starts when Automatic launch is On and continues for accepted launches or unsettled transactions while execution is Off. A fresh disabled rollout runs ordinary discovery alone. A failed extra scan is reported and keeps the previous coverage checkpoint. Full post-mint Sepolia exercises require an isolated, correctly populated Sepolia transaction index/database and its coverage checkpoint; the production indexer is not switched to a test chain by the launch settings. Without that evidence, test-chain post-mint work safely waits. Earlier signing/phase/recovery exercises remain separate.

At **15:55 UTC**, the preview checks the Research remainder and optional artist payment, including Off settings and the payout limit. A successful preview posts once without tagging Ops. While waiting for finality or indexing, verification retries about once a minute until 16:40 UTC. Other verification failures, including a supply mismatch, tag `@dropforgeops` immediately. Once a result is stored, only failed wave delivery is retried. A missed preview goes in the audit history only. The preview never signs or approves a transaction.

At **16:40 UTC**, execution obtains fresh evidence. Launch records the available counts, comparison block and indexing progress. A mismatch posts a failure immediately and leaves the action outstanding. Supply failures retry after **1 minute, 5 minutes, then 15 minutes** within the action window. No value is chosen or averaged to break a tie. Artist accounting also verifies paid mints and redeemed subscriptions at the cutoff.

For both preview and execution, the **five-minute** limit measures the difference between block timestamps. Ethereum finality can advance by several minutes between scans. Waiting for Ethereum to finalize a receipt is normal and does not start an indexing alert. If the indexer still needs to catch up, verification rechecks about once a minute. Ops gets one alert after **10 elapsed minutes** of indexing delay, or sooner if a scheduled submission is at risk. A successful check must cover the required block to clear that delay. Do not resend a transaction while its verification is pending.

After a successful receipt, Research verifies exact mint events and the resulting total; Pay Artist verifies the native transfer recipient and value. Both wait for finalized, indexed settlement evidence before recording completion and releasing the signer reservation. This can delay the next action beyond its 16:40 UTC eligibility. Indexing lag retains the exact signed intent; an unexpected delivered result blocks for operator recovery instead of automatically sending another transfer.

Follow the repository's authorized [deployment procedure](deployment.md). Complete AWS role/key provisioning and runtime configuration first, then deploy sequentially:

| Order | Deployment unit | What must be available before continuing |
| ----- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 | Existing `dbMigrationsLoop` | Run with `db_schema_scope=full`. Verify the evidence column `museum_transfer`. On `drop_forge_airdrops`, verify the `submission` and `replacement_hash` columns and the unique chain and hash index. |
| 2 | Existing `transactionsLoop` service | The configured creator consumer completes normal discovery. After enabling Automatic launch, inspect the bounded finalized scan coverage before post-mint execution |
| 3 | New `dropForgeLaunchHandler` | Launch Lambda, queue/DLQ, alarms and shared Scheduler group |
| 4 | New `memesDistributionHandler` | Distribution Lambda, queue/DLQ and alarms; watchdogs use the group from step 3 |
| 5 | Existing `api` | Endpoints, targeted dispatch, mint-accounting evidence and mention resolution |
| 6 | Frontend | Processing, Craft controls, execution/recovery and evidence display |

The full migration also synchronizes launch, signer, preparation, job, settings, funding, readiness and `transaction_scan_checkpoints` tables.

For the initial Network Museum rollout, update the schema first. Deploy the launch worker before the API so it observes manual reservations. Before releasing the web UI, verify the API supports manual batch reservations, `RECOVER_AIRDROP`, `ABANDON_AIRDROP` and the authenticated recipient lookup `GET /drop-forge/launches/{contract}/{claim_id}/network-museum-airdrop`. When the wallet returns an airdrop hash before the Ethereum provider can see it, the manual endpoint returns HTTP 409 with code `AIRDROP_TRANSACTION_NOT_VISIBLE`. Keep the batch reserved and retry registration with the same hash.

Verify the route with an authenticated Launch admin. A missing or invalid allocation returns 400, including for an unknown claim ID. A 404 on the correct URL means the route is unavailable, as on an older API. Update `memesDistributionHandler` and `transactionsProcessingLoop` before the claim writer. Release `claimsBuilder` last for that initial rollout.

To switch an existing installation to the fixed Safe, deploy `dropForgeLaunchHandler`, then `memesDistributionHandler`, then `api`. Complete all three before preparing the distribution. Starting with Meme 595, verify that EMMA and Launch show exactly one Network Museum copy for `0x844fe526aEB99Af8A1C14064b9a3c326d4902607`. EMMA uses this address directly. If a saved allocation differs, stop and check the claim and transaction history. Before launch, use **Reset Subscriptions** and prepare again only if no Museum transfer has been reserved or recorded. Recreate any unstarted draft that lists another wallet. Reconcile started work before taking further action.

For the Epoch 2 queue cutover, check for existing preparations, pending jobs, receipts and saved plans before deploying. Stop if any claim from 595 onward has started. Avoid all preparation and launch operations during the deployment. Deploy `dropForgeLaunchHandler`, then `memesDistributionHandler`, then `api`. Verify that all three run the same revision. Deploy the other [calendar consumers](shared-memes-calendar.md) and the paired frontend before resuming.

A preparation from an earlier build lacks the four subscription queues. For unstarted work only, verify that no actions or reservations exist, then reset and prepare the phases again in order. Confirm Public has its own window and compare all four ordered lists with the frozen file before the 15:20 UTC readiness check. Preserve any signed or submitted work for reconciliation.

The shared-calendar foundation is a separately merged prerequisite. Confirm its rollout in the target environment using [calendar maintenance](shared-memes-calendar.md). For an automation-only release, already-current `subscriptionsDaily` and `helpBotReplyLoop` need no redeployment for `@dropforgeops` reporting. The Network Museum release requires the `claimsBuilder` deployment above even when the shared calendar is current. The calendar guide also covers retired network settings and year-round timing coverage.

Apply the generated monitoring stack updates before enabling either workflow. No additional existing reporting-consumer redeploy is required for the new automation mentions; existing `@devs6529` subscription alerts are unchanged. Apply monitoring artifacts generated from the same reviewed revision. Both handlers must appear in the production/staging policy inventory without an idle polling interval; keep their handler DLQ alarms enabled when applying the shared monitoring updates. Initially keep Automatic launch and automatic artist payment disabled. The four recurring readiness checks operate independently and post their results as Mint Watch in the Ops wave. Process and Finalize and Launch/Update Claim enqueue work immediately; Launch establishes per-drop one-time phase/Research schedules. Short continuations exist only while checkpoints, reports or receipts are outstanding. The [scheduled groups](architecture.md#drop-forge-scheduled-groups) run in the gaps between phases; there is no permanently running one-minute worker. Launch admission checks that the remaining time fits its serial transaction/confirmation budget, so clicking just before 15:40 UTC is not sufficient merely because minting has not opened.

If the earlier loop services were ever deployed, disable/remove their scheduled rules before enabling the new handlers. Drain and reconcile existing SQL jobs, reports and signed transactions, then enqueue each outstanding job/claim into its new queue using its ID and current dispatch revision/launch revision. An authorized Launch Resume or metadata/manual/recovery request also queues its claim. Do not reset job IDs, signer locks or airdrop progress to migrate them. Delete the retired loop stacks only after verifying no in-flight invocation can still sign.

A request publishes its targeted message under the SQL lock before committing the new dispatch revision. An early message retries; failed publication rolls back the request. Each handler establishes a one-time two-minute watchdog before doing work. It removes that watchdog only after normal completion or an acknowledged failure; a killed invocation leaves a recovery wake. The new checkpoint is queued before the current delivery is acknowledged. Future groups have independent schedules, so a failed earlier group cannot remove their triggers. Completed one-time schedules remove themselves. Paused/cancelled stale deliveries recheck state and cannot start fresh transaction work; signed receipts continue reconciliation.

Launch verification can span many queue deliveries while Ethereum finalizes. After eight direct rechecks (twelve for fast polls and imminent phases), the handler uses the existing Scheduler group for a one-time delivery to the same queue. Allow at least 65 seconds plus [Scheduler delivery time](https://docs.aws.amazon.com/scheduler/latest/UserGuide/schedule-types.html) for a verification check. A longer backoff still applies. Retrying the same SQS message reuses its pending verification schedule. Phase and preview schedules keep their original due times even at the queue limit. Leave Lambda recursive loop protection enabled. A failed scheduling request fails the current delivery so SQS can retry it. Deploying this change leaves earlier DLQ messages untouched.

On a DLQ alarm, inspect the exact message and ledger, fix authorization/network/ configuration, then use SQS **Start DLQ redrive** to its original queue. Redrive does not authorize repeating airdrops or releasing a nonce. Inspect both handler DLQs, Lambda errors and Scheduler delivery metrics; never delete an uncertain transaction record. Background jobs remain saved at their checkpoints. Use Reset Subscriptions after the current step ends to restart preparation for that claim.

For the observation rollout:

1. Configure and verify all IDs, IAM permissions, KMS binding and limits.
2. In EMMA, confirm the token ID, then choose **Prepare manually** to use the three phase downloads, Public Subscriptions and Finalize Distribution, or **Process and Finalize** for background preparation. Continue started distributions in their saved mode. Publish Craft once preparation is finalized.
3. Turn on **Automatic launch** while **withholding on-chain creator-admin permission from the KMS wallet**, then click **Launch** before the mint window. Backend operator authorization is a separate requirement.
4. Continue normal manual Launch operations. Use the coordinated controls so hashes and exact airdrop categories are recorded. External transactions need their hashes supplied; total supply alone cannot prove recipient delivery.
5. Inspect Launch and the operations wave. Due actions report missing permission; already-completed work is skipped after confirmed evidence. Earlier ordinary readiness failures do not block later groups. Missing permission and insufficient ETH report once when detected and again at the final safe retry if it is still needed. Each failed attempt tags `@dropforgeops`. Other retryable unsigned failures can retry once per minute inside their execution window.

The permission check rejects new transaction preparation before signing or broadcasting, so those permission failures do not spend gas. This validates timing, reporting and manual-work reconciliation; it does **not** validate live KMS signing, gas estimation, successful contract execution or exceptional transaction recovery. Run a separately configured Sepolia exercise for those paths before live authority. The observation flow is the normal worker without contract permission, not an independent dry-run mode. EMMA preparation still performs real backend writes.

## 7. Grant live authority when ready

Fund the derived wallet with ETH on the selected chain for gas and any enabled artist payments. The hub's Top Up ETH flow can do this from a connected authorized wallet. The creator owner then grants that address creator-admin permission through the existing admin controls. `CLAIMS_ADMIN_WALLETS` only authorizes backend controls and cannot grant this authority.

Granting admin while automation is enabled is the live switch: eligible pending work can execute on the next run. First reconcile the active drop's manual evidence and outstanding transactions. Completed work is not repeated; expired execution windows are not automatically replayed. Mint proceeds keep going to the configured receiver; Automatic artist payment is separately opt-in and defaults Off. It runs with Research at 16:40 UTC the following day, using the exact final accounting and configured payment cap.

Use Launch's Pause/recovery controls for operational intervention. Disabling flags does not cancel signed transactions, and disabling both automation and recovery also stops receipt reconciliation. Never release an uncertain nonce with a database reset.

The worker stops submitting signed actions two minutes before their execution deadline. If the RPC provider acknowledged a broadcast, the worker continues checking for its receipt without rebroadcasting or paging Ops during those two minutes. An unresolved transaction with no acknowledgement at the cutoff or no receipt at the deadline requires review. The signer stays reserved.

An unavailable RPC receipt block defers reconciliation to a later invocation. If a previously confirmed receipt disappears during settlement verification, Launch flags the transaction for review and retains its hash and reservation. Investigate any confirmed block-hash mismatch before continuing. Never resend with a fresh nonce based on unavailable RPC data alone. Before an inactive launch is marked complete, the worker rechecks every confirmed manual receipt, including partial deliveries.

## 8. Configure the Launch Automation panel

Automatic launch and automatic artist payment start Off, with an empty payout limit for each environment's chain and creator. The creator owner and `CLAIMS_ADMIN_WALLETS` can edit these settings. All Drop Forge administrators can view the settings and use Top Up ETH. The creator owner manages contract administrators on chain.

Automatic launch Off keeps accepted plans, scheduled reports and transaction reconciliation active. Skips caused by turning off launch or artist payment stay in the audit history, including when a manual transaction wakes the worker. Payout limit warnings remain visible. Ops receives a linked confirmation for each verified manual transfer. The separate launch completion notice can arrive later, once post-mint Research reconciliation finishes. Distribution administrators choose preparation in EMMA for each plan.

Set a positive **Maximum ETH per payout** before turning on **Automatic artist payment**. Turn payments Off before clearing the limit. Cap changes apply to new submissions. The worker continues tracking any payout it already submitted. Fund the KMS wallet for payouts plus gas. Mint proceeds still go to the separate payment receiver. Verify the claim's payment details/designated payee and completed subscription accounting. Research and optional Pay Artist are independent actions eligible at 16:40 UTC the next day. Incomplete accounting or unindexed mints defer payment rather than using a partial amount. Record manual Pay Artist transaction hashes; a checked completion flag alone cannot authorize another payment.

No new Lambda, queue or GitHub variable is added for these controls. Schema sync must include the settings and funding entities and the new settings columns before deploying the updated API, launch handler and distribution handler. Top-ups use the connected wallet and are reported after canonical confirmation, including tracked same-nonce replacements/cancellations. Validate these new money-transfer paths on Sepolia before enabling production payouts.
