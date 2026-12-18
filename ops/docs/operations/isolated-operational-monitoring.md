# Isolated operational monitoring rollout and recovery

The [standalone package](../../monitoring/README.md) documents scope, delivery
semantics and finite retention. Its runtime has no application DB/Redis/VPC
dependency. Roll out monitoring before its application producers, and complete
acceptance checks before removing the legacy CloudWatch-to-Discord subscription.

## Investigate dispatcher failures

For collector `LOOP_OBSERVATION_CONFLICT` alarms, inspect
`LOOP_OBSERVATION_WRITE` in the normal collector logs. `SAVED` and `SUPERSEDED`
establish local contention recovery; `FAILED` retains invocation retry and the
failure alarm. The record includes the validated service/operation and observation
hash without source payloads. The bounded retry preserves the current record's
ordering and stall/progress baseline. Do not mute the alarm to hide unsaved
observations or storage failures.

New fallback emails include a reference searchable in the fallback forwarder's
`MONITORING_FALLBACK` logs. `PUBLISHING` binds the reference to sanitized alarm
context; `PUBLISHED` proves SNS accepted the forwarder's publish, not that an email
reached every inbox. Original references from older forwarder versions cannot
be looked up retrospectively. Unknown SNS payloads retain a generic safe email.

Confirmed grouping transaction conflicts receive bounded local retries before
the dispatcher reports failure. Up to three application transaction sends share a
three-second abort signal for requests and local waits; SDK retry sleeps can
extend elapsed time beyond that deadline. Mixed/unknown failures and exhausted attempts retain the existing
failed-item path. Local recovery reduces avoidable queue redelivery and alarm
noise without acknowledging an uncommitted group. It does not change alert
severity, fingerprint windows, webhook delivery, or fallback routing.

Use the [dispatch diagnostic schema](../../monitoring/README.md#dispatch-diagnostics)
to distinguish storage, scheduling, rate-slot and webhook failures. Start with
`DELIVERY_FAILED`, inspect its finite operation/cause fields, and correlate by
`workHash` to `DELIVERY_SETTLED` or the durable `receipt:<workHash>` item. Use
`sqsMessageHash` and receive count to distinguish retries of one queue message
from distinct messages containing the same canonical work. A `GROUPED` outcome
is an intentional repeat, not a lost webhook delivery. `ALREADY_COMPLETE`
establishes an existing completed receipt and does not establish a second send.
`EDITED` establishes a confirmed update of the acknowledged first message; do not
count it as a newly posted alert. Inspect the digest's saved plan and the first
receipt's group/destination binding when investigating a missing count update.
Never expose the configured webhook or provider response body in diagnostics.

Count-only digests edit their exact first message when acknowledgement and
destination metadata are available. The saved plan fixes the target and count
across retries. Legacy or unacknowledged first receipts retain summary POSTs.
Only a confirmed missing target permits a persisted POST fallback, and that
fallback retains the original destination binding. Rotation or an ambiguous
response must not redirect the summary or create a speculative replacement.
These edits reduce new Discord posts; source email and fallback policy are
unchanged. Retain the previous artifact for rollback without deleting receipts.
An older runtime ignores unfinished edit plans and can emit a new summary;
completed numeric outcomes still deduplicate.

Treat confirmed vendor acceptance followed by a receipt-completion error as an
ambiguous retry boundary, and retain the primary failure when cleanup also fails.
Neither a missing settlement log nor an empty archive alone proves final loss or
successful recovery. Do not infer the cause of older generic failure logs from
new diagnostics, or change alarm thresholds to hide unresolved failures.

A monitoring-runtime change uses `Deploy operational monitoring` with the
environment-selected branch (`main` for `prod`, `1a-staging` for `staging`).
The run pins its dispatch commit automatically; there is no commit-SHA input. The shared monitoring bundle updates the configured
runtime functions, including both dispatchers; unchanged application producers,
source relay stacks, IAM policies and subscriptions do not need a rollout.
Follow current deployment authorization and validation gates. Observe natural
traffic after deployment;
unit tests use mocked transport and do not require new live alert events.

## Bootstrap and identities

Provision `ops/monitoring/bootstrap.json` in the monitoring account with an owner
administrative identity, then enable termination protection. The bootstrap has no
application credentials. GitHub environments `monitoring-staging` and
`monitoring-prod` must permit only the protected `main` branch. OIDC trust binds
the exact repository and environment. This trust does not identify a specific
workflow: maintain protected workflow/code review, or separately configure a
customized OIDC subject if exact workflow binding is required.

Install environment variables:

| Variable                         | Value                                                   |
| -------------------------------- | ------------------------------------------------------- |
| `AWS_MONITORING_ACCOUNT_ID`      | Monitoring account ID                                   |
| `AWS_MONITORING_REGION`          | Monitoring region                                       |
| `AWS_MONITORING_DEPLOY_ROLE_ARN` | Matching bootstrap deployment role output               |
| `AWS_MONITORING_CFN_ROLE_ARN`    | Matching bootstrap CloudFormation execution role output |
| `AWS_MONITORING_ARTIFACT_BUCKET` | Bootstrap artifact bucket output                        |
| `MONITORING_PARAMETERS`          | JSON object of non-secret SAM parameter values below    |

Seed plain-string monitoring-owned Secrets Manager secrets
`6529/monitoring/{env}/discord-webhook`, `sentry-webhook-secret`, and optionally
`external-check-in`. Secret ARNs are configuration; secret values never enter
GitHub variables, CloudFormation parameters, logs or PRs. Reuse an existing
incoming webhook when it is the approved destination. Confirm staging versus
production routing explicitly if the same channel is chosen.

`MONITORING_PARAMETERS` needs `SourceAccountId`, `SourceRegion`,
`WebhookSecretArn`, `SentrySecretArn`, `SentryProjects` (comma-separated project
slugs or numeric IDs), and `ProbeTargets` (JSON string containing objects with
`name`, public HTTPS `url`, expected `status`, and optional `jsonEquals`). Set API
health assertions to `{"db":"ok","redis.healthy":true}` because API health can
return HTTP 200 while dependencies are degraded. Website targets can remain
status-only. At most ten targets and ten scalar property assertions per target
are accepted; JSON bodies are limited to 64 KiB, discarded after checking, and
never included in alerts. Redirects fail; use the final approved public URL.
Optional
`ExternalCheckInSecretArn` activates the external dead-man switch.
`RuntimePermissionsBoundaryArn` and `FallbackKmsKeyArn` must be the matching
environment's bootstrap outputs. The retained, rotating fallback key is managed
by the bootstrap identity; runtime deployment roles cannot change its policy.
Use `StagingFallbackKmsKeyArn` or `ProdFallbackKmsKeyArn` for the respective
environment. Both bootstrap artifact buckets and the runtime archive send access
logs to dedicated private encrypted sinks retained for 90 days. Log sinks do not
log to themselves, avoiding recursive log generation.
Every monitoring Lambda role receives the runtime boundary;
the deployment identity cannot remove or substitute it. Source-account relay
roles use their own narrow publisher policy and do not use a cross-account boundary.
`FallbackTargetTopicArn` enables a transitional SNS forwarder to an existing
confirmed source topic. The source topic policy must allow only the output
`FallbackForwarderRoleArn` to publish. This transitional email path still depends
on the source account. A separately confirmed monitoring SNS subscription or
outside-AWS provider is necessary for independent fallback.
The deploy command reads only the environment's exact runtime boundary policy
and requires an exact unconditional `sns:Publish` grant for the configured target.
An omitted `FallbackTargetTopicArn` disables the monitoring forwarder; it never
retains an unvalidated previous target. Bootstrap permissions must be updated
before enabling a new fallback destination.

## Deploy and connect sources

The GitHub environment deployment-branch policies must match the workflow:
`monitoring-staging` allows only `1a-staging`, and `monitoring-prod` allows only
`main`. Updating these environment policies requires repository admin access;
a workflow change alone cannot override a policy that still restricts staging
to `main`.

1. Merge reviewed code into `1a-staging` for staging or `main` for production,
   then run `Deploy operational monitoring` from that branch with the matching
   environment (`staging` or `prod`). The branch mapping is fixed: mismatched
   dispatch branches fail before checkout or AWS authentication. The workflow
   pins checkout and artifact metadata to the dispatch SHA, verifies checkout,
   installs/tests/builds only this package, obtains its dedicated OIDC session,
   verifies the monitoring account and artifact-bucket owner, and deploys through
   the separate CloudFormation role. Artifacts use `{environment}/{sha}` prefixes.
   After a successful deploy, the script enables termination protection on the
   exact runtime stack. A protection failure fails the command and requires
   repair before acceptance, even though the infrastructure update succeeded.
2. In each source account/region, deploy `source-bootstrap.json` as
   `seize-monitoring-source-bootstrap` with the authorized source identity and
   enable termination protection. Its retained, encrypted, private, versioned
   bucket is independent of application stacks. Use its `SourceArtifactBucket`
   output as `SOURCE_ARTIFACT_BUCKET`. Deploy generated `source-{env}.json` using the source account's separately
   authorized deployment path, in that environment's catalog region. Set
   `MonitoringEventBusArn` from the monitoring stack output. Set
   `ExistingAlarmTopicArn` to the existing regional confirmed email topic where
   available. Preserve every existing email subscription and existing alarm.
   Enrolled background-worker Throttles alarms retain metrics but use the
   [processing-health policy](../../monitoring/README.md#background-processing-health)
   for notification routing. Deploy its receiver before source forwarding and
   producers, and reconcile already-active worker alarms before removing their
   old notification route. Errors, OOM and independent queue guards stay active.
   The guarded `../../bin/6529 run deploy:source` command performs account,
   region, artifact ownership and coverage/subscription preflight before packaging
   and deploying `seize-monitoring-{env}-source`, then enables termination
   protection on that exact stack. Run `generate:check` and `check`
   first. It requires `MONITORING_ENVIRONMENT`, `MONITORING_COMMIT_SHA`,
   `SOURCE_ACCOUNT_ID`, `MONITORING_ACCOUNT_ID`, `MONITORING_EVENT_BUS_ARN`,
   `SOURCE_ARTIFACT_BUCKET`, optional `SOURCE_ALARM_TOPIC_ARN`, optional
   `SOURCE_SERVICE_ROLE_BOUNDARY_ARN`, and optional
   `SOURCE_CLOUDFORMATION_ROLE_ARN`. Set `AWS_CLI_PATH` to the absolute path of the
   operator-approved AWS CLI installation outside the checkout (for example,
   `/usr/local/bin/aws` on the hosted Linux runner). Scripts resolve symlinks and
   reject binaries inside the checkout; they never search npm/repository `PATH`.
   Its AWS session must belong to the source
   account; the monitoring OIDC role cannot deploy this stack. The caller also
   needs `cloudformation:UpdateTerminationProtection` on the exact
   `seize-monitoring-{env}-source` stack ARN in the source account/region. This
   operation uses the current AWS CLI identity, not the optional
   `SOURCE_CLOUDFORMATION_ROLE_ARN` passed only to `cloudformation deploy`.
   `source-bootstrap.json` provisions artifact storage, not that caller's IAM
   permissions; its account owner manages the separate deployment identity.
   The source stack also owns the NFT refresh and API endpoint dashboards, the
   API endpoint saved Logs Insights queries and the alarms listed in
   `api-endpoint-alarms.json`, so the deploying identity (or the optional
   CloudFormation role) needs `cloudwatch:PutDashboard`/`GetDashboard`/
   `DeleteDashboards` and
   `logs:PutQueryDefinition`/`DescribeQueryDefinitions`/`DeleteQueryDefinition`
   besides its alarm permissions.
   In each environment that `api-latency-policy.json` lists (production
   only as shipped), the source stack also runs
   `seize-monitoring-{env}-api-latency-sync`, the scheduled Lambda that keeps
   the
   [API latency policy](../../monitoring/README.md#latency-policy-for-every-endpoint)
   alarms, with its own role of the same name. Creating that role needs
   `iam:CreateRole`, `iam:PutRolePolicy` and `iam:PassRole` on it; setting or
   clearing the boundary on the existing role needs
   `iam:PutRolePermissionsBoundary`/`DeleteRolePermissionsBoundary`. The
   function needs `lambda:PutFunctionConcurrency` and
   `lambda:PutFunctionEventInvokeConfig`, its log group
   `logs:CreateLogGroup` and `logs:PutRetentionPolicy`, and the schedules
   `events:PutRule`/`PutTargets` and `lambda:AddPermission`.
   Where the deploying identity may only manage roles that carry a permissions
   boundary, set `SOURCE_SERVICE_ROLE_BOUNDARY_ARN` to that boundary policy in
   the source account; the stack attaches it to the role. Leaving it undefined
   preserves an existing stack's value, and the command refuses it for a stack
   without that role. The boundary must allow the role's
   CloudWatch and Logs actions. Deploy the monitoring stack first: its
   normal lane takes these alarms and its collector reads their endpoint and
   value. A latency alarm that reaches an older monitoring stack still
   posts, on the protected lane and without the endpoint.
   The region is
   derived from the catalog. Cross-region forwarding uses the monitoring bus
   ARN's region, so a production source in `us-east-1` can target `eu-west-1`.
   Before releasing a source stack change, run the same command with
   `-- --preflight-only` and the target AWS profile. This checks account and
   bucket ownership, deployed functions and log groups, and subscription
   capacity without packaging artifacts or updating AWS.
   Leaving `SOURCE_ALARM_TOPIC_ARN` undefined preserves an existing stack's topic;
   explicitly setting it to an empty string disables that optional alarm action.
   The source event-bus target uses AWS-managed retries and its retained regional
   dead-letter queue; it must not set a custom `RetryPolicy`, which EventBridge
   rejects for event-bus targets. Its queue backlog alarm also uses this optional
   source topic. Confirm that topic has an independently reachable subscriber;
   a topic with no subscriptions provides no fallback delivery.
   Source and monitoring artifact buckets expire current objects after 90 days
   and noncurrent versions after 30 days. Older rollbacks require rebuilding the
   exact commit and uploading a new verified artifact.
3. Preflight the source function/log-group inventory against `coverage-{env}.json`.
   Required log groups must exist. CloudWatch Logs allows a finite number of
   subscription filters per group; inspect existing filters before adding these.
   Missing catalog functions, absent log groups or exhausted subscription quotas
   are rollout blockers, not reasons to silently omit coverage.
   Generated filters form a stable dependency chain while retaining their
   `LogPermission` dependency. [CloudFormation `DependsOn`](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-dependson.html)
   orders updates as well as creation, preventing a parallel subscription update
   burst. CloudWatch Logs limits both `PutSubscriptionFilter` and
   `DescribeSubscriptionFilters` to [five requests per second per account/region](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/cloudwatch_limits_cwl.html).
   Expect longer source stack updates. The chain is not a global rate limiter;
   other concurrent subscription operations can still cause throttling. Inspect
   stack events and let rollback finish before retrying a failed update; do not
   delete filters or skip rollback resources to work around throttling.
4. Enable signed Sentry issue-alert or error-created webhooks on independent
   `/sentry`, with explicit project and environment scope. `production` normalizes
   to `prod`; `staging` stays separate. Unknown/mismatched environments are not
   relabeled. The existing app-owned `/dev-alerts` route is not this ingress.
   Keep frontend Sentry ingestion independent of the application website tunnel;
   confirm browser, SSR and server reporting in the companion frontend change.
5. Configure an outside-AWS endpoint monitor and missed-check-in notification.
   Configure their independent email/on-call destination and verify receipt.
   Merely deploying `/health` does not enroll an external provider.
6. Deploy the affected application producer bundles through their normal release
   process. Shared Logger/Sentry changes affect most backend units; use the
   generated catalog inventory rather than assuming an API-only rollout.

## Acceptance and cutover

Use staging first. All webhook posts and failure injection require the authorized
release operator and an identified test window. Test synthetic metadata only.

- Trigger a handled `Logger.error`, an unhandled/rejected Lambda invocation and a
  resolved API 500. Verify source envelope, EventBridge acceptance, queue receipt,
  confirmed Discord message ID and correct environment/service/correlation.
- Trigger an AWS alarm without relying on successful application execution.
  Verify the protected critical queue and an explicit recovery event.
- Replay the same sanitized event ID and confirm it does not post again; send
  repeated fingerprints and verify first delivery plus the five-minute count.
- Exercise 429, timeout, 5xx and revoked webhook credentials against test fixtures
  or an approved test webhook. Verify retry/DLQ/archive/fallback outcomes.
- Break normal delivery during a controlled test and confirm critical capacity,
  independent health degradation and external missing-check-in notification.
- Confirm Sentry signature rejection, project/environment filtering and redaction
  using a synthetic event. Test frontend reporting while the website is failing.

Only after primary delivery is proven, remove the **Lambda subscription only**
from the old `cloudwatch-alarms` SNS topic. Preserve confirmed email subscriptions.
Do this before enabling the transitional generic fallback SNS forwarder: the old
Lambda expects CloudWatch alarm JSON, so a generic fallback message would make it
fail and potentially produce further operational alerts.

The Discord client and old sender are removed from source and the deployment
catalog after their replacements are integrated. Retire the existing deployed
sender only after confirming that moderation runs through the review database
and both operational lanes deliver successfully. Inspect the old CloudFormation
stack's resources first, preserve its CloudWatch log group and last verified
artifact, and remove only the sender stack and its own SNS subscription and
Lambda permission. Do not remove the shared SNS topic, confirmed email
subscriptions or shared execution role. Re-deploy the monitoring source stack
from the retirement revision so it removes only the obsolete sender's generated
alarms and structured-log subscription. Keep other source coverage unchanged.

The separate `notifier-discord` incoming webhooks for successful business events
remain in place. They do not use a bot session or the removed Discord dependency.
The old application `/dev-alerts` Sentry receiver is a separate integration: do
not retire it until the Sentry provider has been moved to the independent ingress
and that signed delivery has been verified.

## Failure investigation and replay

Start with independent SNS/CloudWatch alarms, `/health`, both queue age metrics,
DLQs, `AdmissionOverflow`, `DeliveryFailures` and the archiver's errors. Search
source diagnostics using the service, correlation/event ID and fingerprint.
Never paste source evidence or secrets into Discord. A missing webhook secret,
permission or revoked credential is a monitoring configuration fault; fix it
without deploying the application.

Rotate a monitoring secret in place; warm instances refresh within one minute.
An archived permanent event has a completed receipt and will not automatically
send again. To replay, an authorized operator must inspect the sanitized record,
reconstruct a valid `kind: alert` work item, assign a **new event ID**, preserve its
environment and permitted severity, and send to the corresponding monitoring
queue. Record the replay reason and original event ID in operator records rather
than adding free-form text to the webhook payload. Hash-only malformed records
cannot be reconstructed and require source-side investigation. Replaying a digest
after receipt retention expires is not supported; replay a reviewed alert instead.

Do not purge queues or delete archive/receipt resources during rollback. They have
retention policies. Roll back the monitoring Lambda artifact or source producer
SHA while keeping queues, secrets and fallback available. Account/region-wide
monitoring failure requires the independently configured external provider; no
component in the failed AWS account can guarantee notification by itself.

For outbound WebSocket 429s, use the [WebSocket delivery recovery runbook](websocket-delivery.md) to distinguish isolated listener backpressure from fleet degradation and to respond to the aggregate alarms.
