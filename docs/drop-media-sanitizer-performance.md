# Drop media sanitizer: warm instance, timing and publishing

`dropMediaSanitizer` validates, strips and publishes drop/wave image uploads
(see [image upload format validation](image-upload-format-validation.md) and
the [PNG preview resource policy](png-preview-resource-policy.md)). The client
polls until the upload is ready, so the sanitizer's run time is part of the
upload time users see.

## Publishing

The sanitized original and both previews are stored with three parallel
`PutObject` calls. The upload is marked ready only after all three are stored,
and the private ingest object is deleted only after that. If any write fails,
the attempt waits until every write has settled, then fails as one retryable
attempt, as it did when the writes ran one after another.

## Warm instance

A cold start delays a run by about 2 seconds and, at production's traffic,
hits a third or more of uploads (an idle instance is reclaimed after a few
minutes). `src/dropMediaSanitizer/serverless.yaml` keeps
`custom.provisionedConcurrency` instances initialised per stage: 1 in
production, 0 in staging (it has almost no traffic). With a non-zero value
Serverless publishes the function as a version, creates the alias
`provisioned` with that provisioned concurrency, and points the SQS event
source mapping at the alias instead of the unqualified function. The mapping
keeps its CloudFormation logical ID, so a deploy updates it in place (same
mapping UUID). Setting a stage to `0` removes the alias and points the
mapping back at the function.

- Cost: about 22 USD a month per warm 2048 MB instance, plus the usual
  per-request and duration charges.
- Limits: reserved concurrency (2) and the mapping's maximum concurrency (2)
  are unchanged. The warm instance takes the first upload; a second
  concurrent upload runs on an on-demand instance within the same reserved
  limit.
- Versions: Serverless publishes a version on every deploy and retains them
  (`DeletionPolicy: Retain`). Only the version behind the alias holds
  provisioned concurrency.
- Messages: they wait in SQS while the mapping switches target. The database
  claim keeps a redelivered message from processing an upload twice, and a
  ready upload only retries its ingest cleanup.
- Deploy permissions: the deploy role needs alias and provisioned-concurrency
  actions and mapping updates that target a `provisioned` alias. The staging
  role has them; production has them through `LambdaWarmInstanceDeployment`
  (see `ops/iam/backend-production/README.md`).
- Verification: the deploy workflow compares the unqualified function's code
  digest with the artifact. Check the alias's `CodeSha256` against that digest
  with `get-function-configuration` and `--qualifier provisioned`. A run on
  the warm instance logs `init=provisioned-concurrency` in its timing line and
  has no `Init Duration` in its `REPORT` line.

## Timing line

Each processed SQS record logs one info line from `DropMediaSanitizerService`,
whatever the outcome:

```text
drop_media_sanitizer_timing v=1 upload=<id> outcome=<ready|failed|retry|skipped> reached=<phase> failed_in=<phase|-> error=<kind|-> receive_count=<n> first_run=<bool> init=<on-demand|provisioned-concurrency|-> declared_type=<mime> input_bytes=<n> output_bytes=<n> width=<n> height=<n> frames=<n> animated=<bool> strip=<kept|lossless|reencoded|png_isolated|avif_to_webp> total_ms=<n> find_ms=<n> claim_ms=<n> ingest_fetch_ms=<n> prepare_ms=<n> previews_ms=<n> publish_ms=<n> describe_ms=<n> temp_cleanup_ms=<n> mark_ready_ms=<n> ingest_delete_ms=<n> notify_ms=<n> handle_error_ms=<n>
```

Fields keep this order and every field is always present; `-` means unknown or
not reached. Each `*_ms` phase lasts until the next phase starts:

| Phase           | Work                                                                                |
| --------------- | ----------------------------------------------------------------------------------- |
| `find`          | Read the upload row (and reset it on an explicit failed-upload retry).              |
| `claim`         | Claim the upload for this delivery.                                                 |
| `ingest_fetch`  | Read the private ingest object and stream it to the temporary file.                 |
| `prepare`       | Validate the format and produce the published original (`strip` says how).          |
| `previews`      | Render `AUTOx450` and `AUTOx1080`.                                                  |
| `publish`       | Store the original and both previews (in parallel).                                 |
| `describe`      | Compute layout hints (size and ThumbHash).                                          |
| `temp_cleanup`  | Remove the temporary directory.                                                     |
| `mark_ready`    | Commit the ready state.                                                             |
| `ingest_delete` | Delete the private ingest object.                                                   |
| `notify`        | Broadcast the drop update (waits briefly for the read replica when a drop uses it). |
| `handle_error`  | Record a failure, or decide to let SQS retry.                                       |

`failed_in` is the phase an error stopped and `error` its kind: an exception
class name, `input:<code>` for a rejected input, `sharp_timeout` for a libvips
timeout, or a `png_preview_*` worker code. The line carries no file names,
error messages or user identifiers other than the upload id. `first_run` marks
the first upload an execution environment processed; `init` is Lambda's
`AWS_LAMBDA_INITIALIZATION_TYPE`.

Logs Insights on `/aws/lambda/dropMediaSanitizer`:

```text
filter @message like /drop_media_sanitizer_timing v=1 /
| parse @message /outcome=(?<outcome>\S+) reached=(?<reached>\S+) failed_in=(?<failed_in>\S+) error=(?<error>\S+) receive_count=(?<receive_count>\S+) first_run=(?<first_run>\S+) init=(?<init>\S+) declared_type=(?<declared_type>\S+) input_bytes=(?<input_bytes>\S+) output_bytes=(?<output_bytes>\S+) width=(?<width>\S+) height=(?<height>\S+) frames=(?<frames>\S+) animated=(?<animated>\S+) strip=(?<strip>\S+) total_ms=(?<total_ms>\S+) find_ms=(?<find_ms>\S+) claim_ms=(?<claim_ms>\S+) ingest_fetch_ms=(?<ingest_fetch_ms>\S+) prepare_ms=(?<prepare_ms>\S+) previews_ms=(?<previews_ms>\S+) publish_ms=(?<publish_ms>\S+) describe_ms=(?<describe_ms>\S+) temp_cleanup_ms=(?<temp_cleanup_ms>\S+) mark_ready_ms=(?<mark_ready_ms>\S+) ingest_delete_ms=(?<ingest_delete_ms>\S+) notify_ms=(?<notify_ms>\S+)/
| filter outcome = "ready"
| stats count(*) as runs,
    pct(total_ms, 50) as total_p50, pct(total_ms, 90) as total_p90,
    pct(ingest_fetch_ms, 50) as fetch_p50, pct(ingest_fetch_ms, 90) as fetch_p90,
    pct(prepare_ms, 50) as prepare_p50, pct(prepare_ms, 90) as prepare_p90,
    pct(previews_ms, 50) as previews_p50, pct(previews_ms, 90) as previews_p90,
    pct(publish_ms, 50) as publish_p50, pct(publish_ms, 90) as publish_p90,
    pct(describe_ms, 50) as describe_p50, pct(describe_ms, 90) as describe_p90,
    pct(notify_ms, 50) as notify_p50, pct(notify_ms, 90) as notify_p90
  by declared_type
```

Replace the `filter outcome` and `stats` lines to group by `strip`,
`animated` or `first_run`, or to list failures by `failed_in` and `error`.
Lines with `first_run=true init=on-demand` are the runs that paid for a cold
start; the `REPORT` line of the same invocation has its `Init Duration`. A
warm instance's first run logs `first_run=true init=provisioned-concurrency`
and paid nothing, because its instance was initialised ahead of time.

## Decode work stays serial

The two previews and the layout hints still decode one after another. Running
them concurrently would add their decode peaks together. The PNG previews run
in a child process under a 1 GiB combined parent/child memory watchdog, so two
at once could exceed the 2048 MB function. The non-PNG previews and the
layout hints run in the function itself, under budgets measured for one decode
at a time. Use the timing line to find the slow step before changing this.
