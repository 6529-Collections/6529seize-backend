# Backend production deployment permissions

These policies belong to
`arn:aws:iam::<prod-account-id>:role/gha-backend-deploy-production`.
Its trust policy accepts GitHub OIDC only for
`repo:6529-Collections/6529seize-backend:environment:production`, with audience
`sts.amazonaws.com`. The GitHub `production` environment permits only the
`main` branch. IAM roles are global; the application deployment region is
`us-east-1`.

This README writes the production account ID as `<prod-account-id>`; the
policy documents in this directory contain the literal value.

Set the environment variable `AWS_DEPLOY_ROLE_ARN` to the role ARN above.
The generated workflow validates its syntax before checkout/build, checks the
assumed account against the ARN, and requires successful authentication before
deployment. Production sessions use `backend-prod-<GitHub run ID>` for audit
correlation. Both backend environments use separate OIDC roles with no static
key fallback. The role cannot administer its own trust or permission policies.

## Resource scope

The inventory was collected on 2026-10-13 from the production service catalog,
Serverless definitions, deployment scripts, and all 56 existing matching
CloudFormation stacks. `manifest.json` records the source commit and compact
JSON SHA-256 and character count for each policy. Ten documents fit within
IAM's managed-policy size and default role attachment limits.

- Function deployment operations cover the 64 stack-owned functions,
  `seizeAPI`, and `nextgenMediaProxyInterceptor`, including qualified versions.
  Only `dbMigrationsLoop` may be invoked directly by the deployment role.
- CloudFormation operations cover the 56 exact production stacks. These stacks
  use caller permissions; the role cannot pass a CloudFormation execution role.
- Artifact permissions cover the 56 physical Serverless deployment buckets.
  Queue, rule, schedule, mapping, log-group, and alarm operations use the actual
  production resource inventory. Event-source mapping creation/modification
  requires an approved function ARN.
- `iam:GetRole` and `iam:PassRole` cover only `lambda-vpc-role`; passing it is
  restricted to Lambda and EventBridge Scheduler. No IAM policy, identity,
  credential, trust, or service-linked-role administration is granted.
- VPC checks cover network description in `us-east-1`, with
  `GetSecurityGroupsForVpc` restricted to the configured production VPC.
- SNS subscription operations cover the production calculation topic; new
  subscriptions require the approved SQS endpoints and protocol.
- The API preflight may describe only the existing `prod/lambdas` secret. It
  cannot read secret values, describe other secrets, or alter secrets.
- The shared private ingest bucket in `eu-west-1` is owned by the production
  CDK stack `Prod-MediaShared` in 6529-infra.
  Production has only `ListBucket`/`GetBucketLocation` preflight access to this
  exact bucket in Ireland or Virginia. Object access and policy mutation are
  excluded. Other regional deployment operations remain in `us-east-1`.
- NextGen edge deployment may read/update only distribution `E1RI37JRN0ZK6J`
  and enable/disable replication only for versions of its existing interceptor
  function. The required Lambda replicator and CloudFront logger service-linked
  roles already exist; creating or repairing those roles remains administrative.

## Infrastructure boundaries

IAM changes in `artworkDocumentationProcessor`,
`artworkDocumentationStorage` and `dropVideoConversionInvokerLoop` require a separate administrative step.
Application storage, backup, malware-protection, and IAM provisioning also
remain administrative. An unchanged infrastructure definition can accompany a
normal function update; provision and verify infrastructure changes first.
Arbitrary policy writes on the shared execution role would permit privilege
escalation and are deliberately excluded.

The existing Lambda execution role has broad runtime permissions and is shared
with staging. Code deployment can exercise the function's runtime permissions
indirectly. Deployment credential migration restricts direct control-plane
access; separating and reducing execution roles remains follow-up work.

Wildcard-resource permissions cover APIs without useful resource scoping:
template validation, network/log metadata, function-constrained mapping
creation, and regional composite-alarm operations. CloudWatch composite-alarm
read/write access extends beyond the one current backend composite alarm in
`us-east-1`. CloudFront operations are global and scoped to one distribution.

Exact bucket names, mapping tag ARNs, and the production secret ARN fail closed
after resource replacement. Review and refresh policies through administrative
credentials instead of granting account-wide permissions.

## Validation and rollout

Validate every document with IAM Access Analyzer, simulate positive deployment
and negative unrelated/administrative operations, verify scoped live reads using
a read-only session, and compare remote versions and the complete attachment
set with the manifest before selecting the role in GitHub.

The SNS subscription simulator has the same documented inconsistency as the
staging policy: resource-specific simulation can deny even a wildcard identity
policy. Validate the narrow production topic scope with a live subscription
read; do not widen it to satisfy simulation. Subscription writes remain
untested until an actual resource change requires them.

First test the complete workflow on staging, including its generated-file and
authentication-boundary tests. After staging health and related E2E checks pass,
merge the reviewed PR into main and deploy `api` to production, followed by
`nftsLoop` as the representative Serverless deployment. No application source
or schema change is included; existing prerequisites need no redeployment.
Verify role identity, artifact digests, runtime version/health, stack status,
and related production E2E results. Keep existing keys until migration is
verified and the local CLI has separate human administrative credentials.

See `verification.json` for the installation snapshot and the PR rollout
evidence for subsequent deployment results. Other resource-specific adapters
and administrative infrastructure changes retain the boundaries above.

References:

- [GitHub OIDC in AWS](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws)
- [Lambda@Edge permissions](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-edge-permissions.html)
- [CloudFormation service roles](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-iam-servicerole.html)
- [IAM policy quotas](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_iam-quotas.html)

## WebSocket recovery worker

`WebSocketDeliveryDeployment.json` is an additional narrowly scoped inline policy for the existing deployment role. An administrative identity installs it before deploying `webSocketDeliveryLoop`; the GitHub role cannot modify its own permissions. It permits only the new worker function/versions, its environment-specific CloudFormation stack, deployment-bucket prefix, schedule, log group and alarms. Existing managed policies and their ten attachments are unchanged. The deployment-bucket prefix allows CloudFormation's truncated stack component and generated suffix (for example, `websocketdeliveryloop-sta-serverlessdeploymentbuck-...` on staging); it does not grant application-data access. Validate the document with Access Analyzer and simulate new-worker operations and unrelated denials before installation. Deploy through the ordinary GitHub workflow afterward.

## Drop Forge deployment policies

`DropForgeHandlersDeployment.json` and `DropForgeDispatchDeployment.json`
define the dedicated deploy role for `dropForgeLaunchHandler` and
`memesDistributionHandler`. They cover the two stacks, artifact buckets,
functions, log groups, alarms, queues, schedule group and readiness schedules.
Each Lambda execution role can be passed only to its named function. The
Scheduler delivery role can be passed to EventBridge Scheduler. The deploy role
has no KMS signing or IAM policy-editing permission.
Production resolves network settings from the checked-in production deployment
configuration.

After staging validation, an AWS administrator creates these customer-managed
policies in production account `<prod-account-id>`.

| Policy name | Policy document |
| --- | --- |
| `DropForgeProductionHandlersDeployment` | `DropForgeHandlersDeployment.json` |
| `DropForgeProductionDispatchDeployment` | `DropForgeDispatchDeployment.json` |

Create `gha-backend-deploy-drop-forge-production` with `DropForgeDeployTrust.json`
and attach both policies. Set the GitHub `production` environment's
`AWS_DROP_FORGE_DEPLOY_ROLE_ARN` to that role ARN before the first Drop Forge
deployment. Install each signing guard as an inline identity policy on its
corresponding runtime role.

| Inline policy file | Runtime role |
| --- | --- |
| `DropForgeLaunchSigningGuard.json` | `drop-forge-prod-launch` |
| `DropForgeDistributionSigningGuard.json` | `drop-forge-prod-distribution` |

The guards deny signing if the Lambda source ARN is absent or belongs to a
different function. Install them alongside each role's `DropForgeProdRuntime`
policy. The [setup guide](../../../docs/drop-forge-auto-launch-setup.md)
covers the runtime roles and queue-producer permissions.

Verify function-scoped role passing through an actual stack deployment and
verify signing from the intended Lambda execution environments. IAM simulation
evaluates supplied destination context for `iam:PassRole`, but does not reproduce
Lambda's credential-derived `lambda:SourceFunctionArn` for KMS calls.

GetEventSourceMapping is read-only and region-scoped across mapping IDs because
new UUIDs do not exist before creation and that read API has no FunctionArn
condition. Mapping creation/update/delete remains constrained to the two named
functions. CloudFormation creates deployment buckets using service-specific
name prefixes in `us-east-1`. Operations on existing buckets and objects also
require production account ownership. The handlers consume SQS via event source
mappings and do not need permission to modify Lambda resource policies.

## Voting credit return worker

`VotingCreditReturnDeployment.json` enrolls only the voting credit return
notification worker in this environment. Install it as the
`VotingCreditReturnDeployment` inline policy on this environment's existing
GitHub deployment role through the administrative identity after Access Analyzer
validation and positive/negative simulation. The ten managed policies, trust
policy and runtime role remain unchanged. The exact schedule name is declared
in the worker definition; four alarm ARNs are enumerated. CloudFormation truncates
the long stack name in generated deployment buckets, so artifact access uses
the unique `votingcreditreturnnotific*-serverlessdeploy*` prefix with the
environment's required AWS region. It grants no application-bucket access.
Keep the aggregate role inline-policy size below 10,240 characters. Verify the
remote document and unrelated-resource/other-environment denials, then deploy
through GitHub Actions and verify the disabled schedule before activation.

## Wave fan-out worker

`WaveFanoutWorkerDeployment.json` enrolls only `waveFanoutWorker` (waves 1.1)
in this environment. It permits the worker function and its versions, its
environment-specific CloudFormation stack, deployment-bucket prefix, log group
and alarms, the `wave-fanout` and `wave-fanout-dlq` queues, and SQS
event-source mappings whose function is `waveFanoutWorker`. It has no schedule
and grants no application-bucket access. Mapping reads (`GetEventSourceMapping`,
`ListTags`) and tag writes (`TagResource`, `UntagResource`) use the mapping
wildcard because the mapping id exists only after creation. The tag writes are
required: Serverless tags the SQS event-source mapping when CloudFormation
creates it, and without them a fresh deploy fails creating
`WaveFanoutWorkerEventSourceMappingSQSWaveFanoutQueue` (seen on staging,
2026-11-07). Replace the wildcard with the exact mapping ARN after the first
deployment if preferred.

Rollout order: install this policy, deploy `waveFanoutWorker` (creates the
queue), deploy `api`, then set `WS_ASYNC_FANOUT=true` on `seizeAPI`. The
API runtime role (`lambda-vpc-role`) already holds broad SQS permissions, so
no producer grant is needed. With the flag on but no queue, every hand-off is
refused and the work runs inline, which is safe but slower.

It is not installed yet. The role's inline policies already use 9,410 of the
10,240 aggregate characters and it holds the default ten managed-policy
attachments, so an administrative identity installs this document as a
customer-managed policy after raising the role's managed-policy attachment
quota (or after consolidating the two existing worker inline policies into one
managed policy). Validate with Access Analyzer, simulate the worker operations
and unrelated-resource denials, then deploy `waveFanoutWorker` through the
ordinary GitHub workflow before enabling `WS_ASYNC_FANOUT` on `seizeAPI`.

## Post outbox sweeper

`DropWriteOutboxLoopDeployment.json` enrolls only `dropWriteOutboxLoop`
(waves 1.8) in this environment. It permits the sweeper function and its
versions, its environment-specific CloudFormation stack, the
`dropwriteoutboxloop*-serverlessdeploy*` deployment-bucket prefix, its log
group, its named schedule (`dropWriteOutboxLoop-<stage>`) and its single OOM
alarm. It has no queue: the worker side of the outbox reuses the existing
`wave-fanout` queue and `waveFanoutWorker`, so no further SQS grant is needed.
It grants no application-bucket access.

Install it like `WaveFanoutWorkerDeployment.json`: as a customer-managed policy
on this environment's existing GitHub deployment role, through the
administrative identity, after Access Analyzer validation and a simulation of
the sweeper operations plus unrelated-resource and other-environment denials.
The trust policy, runtime role and existing attachments are unchanged.

Rollout order: install this policy, deploy `dbMigrationsLoop` (creates
`drop_write_outbox`), `waveFanoutWorker` (registers the `drop_write_outbox`
job kind), `dropWriteOutboxLoop`, then `api`, and only then set
`WS_POST_OUTBOX=true` on `seizeAPI`. With the flag off nothing writes outbox
rows and the sweeper finds none, so the order is safe to stop at any step.

Production installation is held for the owner. Staging goes first.

## Drop video conversion worker

`dropVideoConversionInvokerLoop` deploys to production in `eu-west-1`, next to
the production media bucket whose `drops/` uploads it converts. It has no VPC
and loads no shared secret. `DropVideoConversionDeployment.json` permits only
its function/versions, the `dropVideoConversionInvokerLoop-prod` stack, the
`dropvideoconversioninvoke*-serverlessdeploy*` deployment-bucket prefix, its
log group, the `DropsVideoCreated-prod` rule, its OOM alarm, the two
`/6529/workload/*` parameters its definition resolves, and the regional
template-validation, log-group and alarm description APIs, all in `eu-west-1`.
The deployment-bucket prefix also matches the retired main-account staging
stack's bucket until that stack is removed; it grants no application-data
access.

The document is 5,044 compact characters, which exceeds the remaining
10,240-character inline budget of this role, so install it as an eleventh
customer-managed policy (the account's managed-policies-per-role quota is 20)
through the administrative identity after Access Analyzer validation and
positive/negative simulation.

The stack also owns the `drop-video-template-read-prod` inline policy on
`lambda-vpc-role`. As with the other IAM-owning stacks above, this role cannot
write role policies, so the stack's first creation (or any change to that
policy) is an administrative deployment. Later code and configuration updates
use the ordinary `Deploy a service` workflow.

## Signed record log worker

`signedRecordLogLoop` runs two scheduled functions in `us-east-1` on
`lambda-vpc-role`: `signedRecordLogCloser` every 5 minutes and
`signedRecordLogArchiver` hourly at minute 7.
`SignedRecordLogProductionDeployment.json` permits only those two functions and
their versions, the `signedRecordLogLoop-prod` stack, the
`signedrecordlogloop-pro*-serverlessdeploy*` deployment-bucket prefix, the two
log groups with their out-of-memory metric filters, the two schedules
`signedRecordLogLoop-prod-close` and `signedRecordLogLoop-prod-archive`, and the
two out-of-memory alarms (`signedRecordLogLoop-prod-<function>-OOM`), all in
`us-east-1`. The schedule names are declared in the worker definition, because
CloudFormation would otherwise truncate the stack name in generated rule names.
The bucket prefix allows CloudFormation's truncated stack component and
generated suffix; it grants no application-bucket access and no direct
invocation.

`SignedRecordLogProductionDeployment.json` has `ACCOUNT_ID` where the account id
goes. Replace it with the account id, as in the sibling files, before validating
and installing. Its manifest entry measures the committed file's compact JSON,
placeholder included; with the id filled in, the document is 4,877 compact
characters. The role's inline budget is 10,240 characters in total and the two
inline worker policies above already use most of it, so install this one as a
customer-managed policy named `SignedRecordLogProductionDeployment` and attach
it to this environment's deployment role (the account's
managed-policies-per-role quota is 20). Install it through the administrative
identity after Access Analyzer validation and positive/negative simulation. The
existing managed policies, trust policy and runtime role remain unchanged.
Deploy through the ordinary GitHub workflow afterward.

## Validator roster worker

`validatorRosterLoop` runs one scheduled function in `us-east-1` on
`lambda-vpc-role`: `validatorRosterLoop` every hour.
`ValidatorRosterProductionDeployment.json` permits only that function and its
versions, the `validatorRosterLoop-prod` stack, the
`validatorrosterloop-pro*-serverlessdeploy*` deployment-bucket prefix, its log
group with its out-of-memory metric filter, the schedule
`validatorRosterLoop-prod-hourly` and the out-of-memory alarm
(`validatorRosterLoop-prod-validatorRosterLoop-OOM`), all in `us-east-1`. The
schedule name is declared in the worker definition, because CloudFormation
would otherwise truncate the stack name in the generated rule name. The bucket
prefix allows CloudFormation's truncated stack component and generated suffix;
it grants no application-bucket access and no direct invocation.

`ValidatorRosterProductionDeployment.json` has `ACCOUNT_ID` where the account
id goes. Replace it with the account id before validating and installing. Its
manifest entry measures the committed file's compact JSON, placeholder
included; with the id filled in, the document is 4,474 compact characters.
Install it as a customer-managed policy named
`ValidatorRosterProductionDeployment` and attach it to this environment's
deployment role, through the administrative identity after Access Analyzer
validation and positive/negative simulation, before the worker's first
production deploy. The existing policies, trust policy and runtime role remain
unchanged. An administrative identity installed it on 2026-12-11 as version
v1, attached to this role (`verification.json`, `later_installations`,
records the checks). Deploy through the ordinary GitHub workflow afterward.

## Wave fan-out worker

`waveFanoutWorker` sends queued websocket frames. It runs one function in
`us-east-1` on `lambda-vpc-role`, fed by the `wave-fanout` queue.
`WaveFanoutWorkerProductionDeployment.json` permits only that function and its
versions, the `waveFanoutWorker-prod` stack, the
`wavefanoutworker-pro*-serverlessdeploy*` deployment-bucket prefix, its log
group with its out-of-memory metric filter, its alarms
(`waveFanoutWorker-prod-*`), the `wave-fanout` and `wave-fanout-dlq` queues,
and SQS event-source mappings whose function is `waveFanoutWorker`, all in
`us-east-1`. It has no schedule and grants no application-bucket access and no
direct invocation. Mapping reads (`GetEventSourceMapping`, `ListTags`) and tag
writes (`TagResource`, `UntagResource`) use the mapping wildcard, because the
mapping id exists only after creation. The tag writes are required: Serverless
tags the mapping when CloudFormation creates it, and a first deploy without
them fails (seen on staging, 2026-11-07).

`WaveFanoutWorkerProductionDeployment.json` has `ACCOUNT_ID` where the account
id goes. Replace it with the account id before validating and installing. Its
manifest entry measures the committed file's compact JSON, placeholder
included; with the id filled in, the document is 5,284 compact characters.
Install it as a customer-managed policy named
`WaveFanoutWorkerProductionDeployment` and attach it to this environment's
deployment role, through the administrative identity after Access Analyzer
validation and positive/negative simulation, before the worker's first
production deploy. The existing policies, trust policy and runtime role remain
unchanged. It is not installed yet.

Rollout order: install the policy, deploy `waveFanoutWorker` (which creates
the queues), deploy `api`, then set `WS_ASYNC_FANOUT=true` for `seizeAPI`. The
API's runtime role already may send to the queue. With the setting on and no
queue, every hand-off is refused and the request sends to everyone itself, as
it does today.

The service catalog lists `waveFanoutWorker` as a dependency of `api`. That
entry states the order for a release that includes the worker; nothing deploys
a dependency automatically, and `Deploy a service` deploys only the service it
is dispatched for. Until this policy is installed and the worker has had its
first production deploy, deploy `api` to production on its own: with
`WS_ASYNC_FANOUT` unset it does not use the queue. Do not dispatch
`waveFanoutWorker` for production before the policy is attached, because the
deploy role cannot create its stack.

## Claims media recovery alarm

`BackendProductionDeployment10.json` includes the exact
`claimsMediaArweaveUploader-prod-claimsMediaArweaveUploader-Failures` alarm ARN.
This permits the production claims worker stack to create, tag, update and remove
its Lambda Errors alarm. The existing regional condition and alarm-management
actions are retained; runtime permissions and other resource scopes are unchanged.
Refresh the customer-managed policy through the administrative identity after
Access Analyzer validation and allow/deny simulation, then deploy the worker
through the ordinary GitHub workflow.

## Lambda warm instances

`LambdaWarmInstanceDeployment.json` lets this role deploy a function with
provisioned concurrency (a warm instance). Serverless then publishes the
function behind a `provisioned` alias, gives the alias its provisioned
concurrency, and points the function's event source mapping at the alias.
The policy is deliberately general, so each function's `serverless.yaml`
decides whether it stays warm without another IAM change:

- Alias and provisioned-concurrency actions (`CreateAlias`, `UpdateAlias`,
  `DeleteAlias`, `GetAlias`, `ListAliases`, `PutProvisionedConcurrencyConfig`,
  `GetProvisionedConcurrencyConfig`, `DeleteProvisionedConcurrencyConfig`) on
  every function in `us-east-1` and their qualifiers.
- Event source mapping creation, update and deletion only where the mapping's
  function ARN is a `provisioned` alias (`function:*:provisioned`) in
  `us-east-1`. Moving a mapping back to the plain function, when a stage's
  value returns to 0, still needs that function's existing approved mapping
  grant.

It grants no invocation, function-code, IAM or other-region access.
`dropMediaSanitizer` is the first function to use it (production: one warm
instance, about 22 USD a month).

Its reach is wider than the functions this role deploys. Both statements
apply to every function in `us-east-1`, so for any of them the role can:

- create, repoint or delete aliases;
- add or remove provisioned concurrency, which costs money and takes from
  the account's unreserved concurrency;
- attach any queue or stream to a `provisioned` alias, or move an existing
  mapping onto one. The mapping then reads with that function's execution
  role.

On 2026-12-11 that includes six functions the role does not otherwise
deploy: `dropForgeLaunchHandler` and `memesDistributionHandler` (deployed by
the Drop Forge role), `allowlist-api`, `allowlist-token-pool-downloader`,
`allowlist-worker` and `seize-monitoring-prod-logs`. The repository owner
accepted this breadth on 2026-12-11, so developers can make any Lambda warm
through its `serverless.yaml` without an administrator. Narrowing it later
is a new policy version, installed by an administrator.

The file has `ACCOUNT_ID` where the account id goes; replace it before
validating or installing. Its manifest entry measures the committed file's
compact JSON, placeholder included. An administrative identity installed it on
2026-12-11 as a customer-managed policy named `LambdaWarmInstanceDeployment`
attached to this role, which now has 12 of its 20 managed-policy attachments
(`verification.json`, `later_installations`, records the checks). Deploy
through the ordinary GitHub workflow afterward. The deploy workflow's code
check compares the unqualified function with the artifact; compare the alias
with `aws lambda get-function-configuration --function-name <function>
--qualifier provisioned --query CodeSha256`.
