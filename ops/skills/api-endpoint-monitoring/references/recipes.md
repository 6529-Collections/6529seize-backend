# Recipes

Exact commands for each building block in [SKILL.md](../../../../ops/skills/api-endpoint-monitoring/SKILL.md).
Every command and query here ran on staging records; the output in the
examples is staging's. Run from the repository root.

## Contents

- [Setup](#setup)
- [Metric: rank, series, compare](#metric-rank-series-compare)
- [Records: Logs Insights queries](#records-logs-insights-queries)
- [Callers](#callers)
- [Alarms](#alarms)
- [When a PR reached an environment](#when-a-pr-reached-an-environment)
- [Routes in the code](#routes-in-the-code)
- [Dashboard and saved queries](#dashboard-and-saved-queries)
- [Raw AWS CLI](#raw-aws-cli)
- [Pitfalls](#pitfalls)

## Setup

```bash
aws configure list-profiles
node ops/skills/api-endpoint-monitoring/scripts/api-data.mjs check --env staging --profile <profile>
```

`check` prints the environment, account, region and profile, and exits 4 when
the profile reaches another account (no `seize-monitoring-<env>-source`
stack). Every AWS command of the helper runs the same check first. Exit 3
means the SSO session expired: ask the user to run
`aws sso login --profile <profile>`.

The examples below use `H` for the helper path:

```bash
H=ops/skills/api-endpoint-monitoring/scripts/api-data.mjs
```

Set it in the same command as the call (`H=...; node $H rank ...`) when every
command runs in a new shell, as an agent's tool calls often do. Keep options
as separate words: zsh does not split `$OPTIONS` into words.

## Metric: rank, series, compare

The metric answers per-route requests and percentiles cheaply for any window
in the last 15 months. Routes come from `ListMetrics` (data in the last two
weeks); add older ones with `--route`. Windows are cut at now and aligned to
the metric's resolution for their age.

Rank routes over a window. `--sort stat` (default) ranks by the statistic,
`requests` by traffic, `product` by requests x statistic / 1000 (seconds that
many requests take at that statistic: "busy and slow"):

```bash
node $H rank --env staging --profile <profile> --since 24h --stat p99 --min-requests 100 --sort product --top 20
```

```text
# window 2026-12-06T14:29:00Z to 2026-12-07T14:29:00Z; 134 routes with data in the last two weeks
# requests are the metric's sample count, which can run slightly high; count records with logs for an exact number
route	requests	per_min	p99	product
GET /api/profiles/:identity/cic/statements	654	0.5	217.3	142.1
GET /api/identities/:identity_key	831	0.6	155.3	129.1
GET /health	253	0.2	385.3	97.5
```

With `--sort requests`, one more note line gives the share of the three
buckets, which rank among the endpoints by traffic, for example
`# buckets, not endpoints: OPTIONS (preflight) 22.0%, (rate limited) 2.2%, (unmatched) 0.6% of 128627 requests`
(prod, 30 minutes on 2026-12-08).

`per_min` is requests divided by the window's minutes, not the peak. Use any
CloudWatch statistic: `p50`, `p99.9`, `Average`, `Maximum`, `TM(10%:90%)`,
or `PR(:500)` (the percentage of requests at or under 500 ms).

One route over time; `requests` is the metric's count per period, so
`--period 60` gives requests per minute:

```bash
node $H series --env staging --profile <profile> --since 24h --route "GET /api/waves/:id" --stat p95 --period 300
```

The period must be a multiple of 60 s for data up to 15 days old, 300 s up to
63 days and 3600 s after that; 1, 5, 10 or 30 s work within the last three
hours. The helper refuses other periods.

Every route in two windows, largest relative change first:

```bash
node $H compare --env staging --profile <profile> \
  --before 2026-12-07T13:40:00Z/2026-12-07T13:55:00Z \
  --after 2026-12-07T13:55:00Z/2026-12-07T14:10:00Z \
  --stat p95 --min-requests 20
```

```text
# 93 routes had requests in only one window and are left out
route	requests_before	requests_after	p95_before	p95_after	change_ms	change_pct
GET /api/waves/:id	51	181	95.8	117.2	21.5	22.4
(unmatched)	193	96	8	7.1	-0.9	-10.7
```

It drops routes below `--min-requests` in either window, notes routes that
had requests in only one window, and warns when the windows differ in length.
It stops with an error when a window has no requests at all, for example one
before the environment's first request record (data.md, "Where it is").

## Records: Logs Insights queries

Pass the query with `--query` in single quotes. It may span lines, and the
double quotes inside need no escaping (Logs Insights takes either quote for
strings). The helper waits for the result, prints rows and writes the window,
megabytes scanned and a warning at 10,000 rows to stderr. The window runs
from `--start` up to, not including, `--end`, like the metric's.

```bash
node $H logs --env staging --profile <profile> --since 3h --query 'filter _type = "6529.api.request.v1"
| stats count(*) as requests by StatusClass'
node $H logs --env staging --profile <profile> --start 2026-12-07T13:00:00Z --end 2026-12-07T14:00:00Z --query '<query>'
```

Every records query starts with `filter _type = "6529.api.request.v1"`; the
log group also holds Lambda platform lines and application logs.

### Rank routes with exact percentiles

```text
filter _type = "6529.api.request.v1"
| stats count(*) as requests, pct(Latency, 50) as p50, pct(Latency, 95) as p95, pct(Latency, 99) as p99, max(Latency) as max_ms by Route
| filter requests >= 20
| sort p99 desc
| limit 50
```

`filter` after `stats` filters the aggregated rows.

### Requests per minute

The whole API, newest minute first; then the peak and average minute:

```text
filter _type = "6529.api.request.v1"
| stats count(*) as requests by bin(1m) as minute
| sort minute desc
```

```text
filter _type = "6529.api.request.v1"
| stats count(*) as requests by bin(1m) as minute
| stats max(requests) as peak_per_min, avg(requests) as avg_per_min, count(*) as minutes_with_requests
```

The average is over minutes that had requests. Per route:
`stats count(*) as requests by bin(5m), Route | sort requests desc`. Sort on
an alias of `bin()`: `@timestamp` does not exist after `stats`.

### One route over time

```text
filter _type = "6529.api.request.v1" and Route = "GET /api/identities/:identity_key"
| stats count(*) as requests, pct(Latency, 50) as p50, pct(Latency, 95) as p95, pct(Latency, 99) as p99 by bin(5m)
```

### Status classes and errors

```text
filter _type = "6529.api.request.v1"
| stats count(*) as requests by Route, StatusClass
| sort requests desc
```

```text
filter _type = "6529.api.request.v1" and Status >= 500
| stats count(*) as requests by Route, Status
| sort requests desc
```

A share per route in one row: `stats count(*) as requests, sum(Status >= 500)
as errors by Route`.

### Authenticated and unauthenticated requests

```text
filter _type = "6529.api.request.v1" and Route = "GET /api/waves/:id"
| stats count(*) as requests, pct(Latency, 95) as p95 by Authenticated
```

`Authenticated` is the string `"true"` or `"false"`.

### SQL time per route

```text
filter _type = "6529.api.request.v1"
| stats count(*) as requests, avg(Latency) as latency_avg, avg(SqlOps) as sql_ops_avg, avg(SqlMs) as sql_ms_avg, pct(SqlAcquireMs, 99) as acquire_p99 by Route
| filter requests >= 20
| sort sql_ms_avg desc
```

`SqlMs` adds up the statements' own times, so it exceeds `Latency` when they
run in parallel (seen on staging: 2132 ms of SQL in an 870 ms request).
High `SqlAcquireMs` means waiting for a pool connection.

### Slowest requests with timings

```text
filter _type = "6529.api.request.v1" and Level = "warn"
| fields @timestamp, Route, Status, Latency, SqlOps, SqlMs, SqlAcquireMs, SqlAcquireMaxMs, RequestId, Timings
| sort Latency desc
| limit 20
```

Only slow (`warn`) records carry `Timings`. For the slowest requests of a
route whatever their level, filter on `Route` instead of `Level` and drop
`Timings`. `Timings` contains the request's path and query string: keep it
out of public places.

### A request by X-Request-Id

The request record:

```text
filter RequestId = "<X-Request-Id>"
| fields @timestamp, Route, Status, Latency, Authenticated, SqlOps, SqlMs
```

Every log line of that invocation (Lambda START, END and REPORT, the
application's lines, and the record):

```text
filter @requestId = "<X-Request-Id>" or @message like "<X-Request-Id>"
| fields @timestamp, @type, @message
| sort @timestamp asc
```

`@requestId` alone finds only the START, END and REPORT lines. Ask the user
for the time of the request and search an hour around it.

### Requests by path

Substring or regular expression on the URL as received:

```text
filter _type = "6529.api.request.v1" and Path like "/api/waves/"
| stats count(*) as requests by Route
| sort requests desc
```

```text
filter _type = "6529.api.request.v1" and Path like /^\/api\/identities\/[^\/?]+$/
| stats count(*) as requests by Route
```

Prefer `Route` when the question is about an endpoint: it is cheaper to read
and has no ids. Private archive, CMS agent and telemetry (`/api/e`) requests
have no query string in `Path`.

### Lambda invocations, cold starts and timeouts

Requests that the Lambda never finished write no record. Look at the Lambda
platform lines:

```text
filter @type = "REPORT"
| stats count(*) as invocations, sum(ispresent(@initDuration)) as cold_starts, pct(@duration, 99) as p99_duration_ms, max(@maxMemoryUsed / 1000 / 1000) as max_memory_mb by bin(1h)
```

```text
filter @message like /Task timed out/ or @message like /Status: timeout/
| fields @timestamp, @requestId, @message
| sort @timestamp desc
```

These lines have no route; a timed-out request's route cannot be known. A
week of staging scanned 1.5 GB for the timeout query, and prod writes far
more: start with hours, not days.

## Callers

The caller fields (`Ip`, `UserAgent`, `Origin`, `Referer`, `Country`) exist
in the records only, from their deploy on (data.md, "Where it is").
`callers` counts records per caller with Logs Insights, so it costs what a
`logs` query over the same window costs:

```bash
node $H callers --env staging --profile <profile> --since 3h --route "GET /api/waves/:id"
node $H callers --env staging --profile <profile> --since 3h --route "GET /api/waves/:id" --by user-agent --top 10
node $H callers --env staging --profile <profile> --since 24h --ip 192.0.2.10
node $H callers --env staging --profile <profile> --since 24h --ip 192.0.2.10 --by time --period 900
```

`--by` takes `ip` (the default), `user-agent`, `origin`, `referer`,
`country`, `route` (the default with `--ip`) or `time`. `--route` can be
given more than once. `--ip` takes one IPv4 or IPv6 address and also matches
its compressed lowercase IPv6 form. The columns:

| Column                                                      | Meaning                                                                                                 |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `requests`, `per_min`, `share_pct`                          | Records in the group, per minute of the window, and percent of all records the filter matched.          |
| `ips`, `user_agents`, `routes`                              | Distinct values in the group, left out where the filter or grouping fixes them; approximate when large. |
| `last_user_agent`, `country`                                | With `--by ip`: the address's latest user agent and country.                                            |
| `authenticated`, `rate_limited`, `status_4xx`, `status_5xx` | Requests with a valid access token, requests answered 429, and requests per status class.               |
| `first`, `last`                                             | The group's first and last request in the window.                                                       |

Rows come most requests first, `--top` of them (20 by default, at most
10,000), and a note says when they reach `--top`. `(none)` groups the records
without the field: older than the caller fields, or the request had none
(`Origin` from a script, `Country` when WAF knew no country for the address).
With `--by time` the rows are bins of `--period` seconds, oldest first, and
the window is cut to whole bins. The period must divide a minute, an hour or
a day (60, 300, 900, 3600 or 86400, for example), because Logs Insights'
`bin()` takes at most 60 s, 60 m or 24 h.

The same counts as a Logs Insights query, for a slice `callers` does not
have:

```text
filter _type = "6529.api.request.v1" and Route = "GET /api/waves/:id"
| fields coalesce(UserAgent, "(none)") as user_agent
| stats count(*) as requests, count_distinct(Ip) as ips, sum(Authenticated = "true") as authenticated by user_agent
| sort requests desc
| limit 20
```

Without `coalesce()`, records without the field form a group with an empty
key. Keep real addresses and user agents out of anything you publish.

## Alarms

```bash
node $H alarms --env staging --profile <profile> --since 12h
node $H alarms --env staging --profile <profile> --since 3d --all
```

```text
time	alarm	from	to	route	reason
2026-11-26T13:44:42Z	seize-monitoring-staging-seizeAPI-Errors	OK	ALARM	(whole API)	Threshold Crossed: 1 datapoint [1.0 (26/11/26 13:43:00)] was greater than or equal to the threshold (1.0).
```

Without `--all` it keeps the API's alarms: endpoint alarms
`seize-monitoring-<env>-api-*` (their route comes from the alarm's
dimensions) and `seize-monitoring-<env>-seizeAPI-*` (`(whole API)`).
CloudWatch keeps alarm history for 30 days. A route shows
`(alarm no longer exists)` when the alarm was deleted since.

Validated on staging with the `seizeAPI-Errors` alarm's history. No endpoint
alarm existed (the catalog is empty), so an endpoint alarm's route column is
untested on real history; it reads the same dimensions the alarm was created
with.

## When a PR reached an environment

```bash
git fetch origin main 1a-staging
node $H deployed --env prod --pr 2781
node $H deployed --env staging --pr 2785
```

```text
change	environment	deployed_at	run	deployed_commit	previous_api_deploy_at
PR #2781 "ws: refuse ..." (merge commit 6aecd4523)	prod	2026-12-06T12:57:14Z	https://github.com/.../actions/runs/47651818092	6aecd4523	2026-12-06T00:35:14Z
```

`deployed_at` is when the "Deploy API" step of the first successful
`Deploy api to <env>` run containing the change finished: from then on the
new code serves. Prod looks for the PR's merge commit on `main`; staging
looks for its head commit on `1a-staging`, where branches are merged before
they reach `main`. `--commit <sha>` works for any commit. It reads GitHub and
git only, so it needs no AWS profile. Exit 6 means no deploy contains it yet.

## Routes in the code

Needs the `ops/monitoring` dependencies once:
`cd ops/monitoring && ../../bin/6529 ci`.

Where a route label is registered and, for generated routes, which module
handles it:

```bash
node $H routes --route "GET /api/waves/:id" --route "GET /api/artwork-documentation/contexts/:id"
```

```text
label	file	line	handler
GET /api/artwork-documentation/contexts/:id	src/api-serverless/src/generated/routes/openapi-generated.routes.ts	85	src/api-serverless/src/artwork-documentation/artwork-documentation.handlers.ts
GET /api/waves/:id	src/api-serverless/src/waves/waves.routes.ts	285
```

The routes a PR's files reach through imports, scanned at a commit that
contains the PR (prod: `origin/main` after the merge; staging:
`origin/1a-staging`):

```bash
node $H routes --pr 2785 --rev origin/1a-staging
node $H routes --file src/api-serverless/src/waves/all-waves.api.service.ts
```

```text
# PR #2785 "...": 6 changed source files reach 350 routes
# The API entry point loads these without a router, so they can affect every request: src/api-serverless/src/api-request-metrics.ts, ...
label	depth	via	file	line	handler
GET /	0	src/api-serverless/src/app.ts	src/api-serverless/src/app.ts	1304
```

`depth` 0 means the changed file registers or handles the route; n means the
route's file loads the changed file through n imports. The walk is per file,
not per function, so a route in a reached file may not call the changed
code. Read the notes on stderr: files the entry point (`app.ts`,
`handler.ts`) loads without a router can affect every request, and files
missing at that commit were deleted, renamed or are not merged there.
Without `--rev` the scan reads this checkout, uncommitted changes included.

## Dashboard and saved queries

```bash
aws cloudwatch get-dashboard --dashboard-name seize-monitoring-staging-api-endpoints --profile <profile> --region eu-west-1 --query DashboardBody --output text
aws logs describe-query-definitions --query-definition-name-prefix seize-monitoring-staging/api-endpoints --profile <profile> --region eu-west-1 --query 'queryDefinitions[].[name,queryString]' --output text
```

The prefix must not end with `/`. The saved queries are a good starting
point for a records query: comment lines at the top say what to edit, and the
route ones use `GET /api/waves/:id`.

## Raw AWS CLI

When the helper cannot be used. `<region>` is `us-east-1` for prod and
`eu-west-1` for staging.

A Logs Insights query is asynchronous: start it, then poll until `Complete`.

```bash
P=(--profile <profile> --region <region>)
now=$(date +%s)
qid=$(aws logs start-query --log-group-name /aws/lambda/seizeAPI \
  --start-time $(( now - 3 * 3600 )) --end-time "$now" \
  --query-string 'filter _type = "6529.api.request.v1" | stats count(*) as requests by Route' \
  "${P[@]}" --query queryId --output text)
until [ "$(aws logs get-query-results --query-id "$qid" "${P[@]}" --query status --output text)" = Complete ]; do sleep 2; done
aws logs get-query-results --query-id "$qid" "${P[@]}" --output json
```

Stop polling on `Failed`, `Cancelled` or `Timeout`. One route's requests and
p99 over a window, from the metric:

```bash
aws cloudwatch get-metric-data "${P[@]}" \
  --start-time 2026-12-07T00:00:00Z --end-time 2026-12-08T00:00:00Z \
  --metric-data-queries '[
    {"Id":"p99","MetricStat":{"Metric":{"Namespace":"6529/Api","MetricName":"Latency","Dimensions":[{"Name":"Environment","Value":"staging"},{"Name":"Route","Value":"GET /api/waves/:id"}]},"Period":86400,"Stat":"p99"}},
    {"Id":"requests","MetricStat":{"Metric":{"Namespace":"6529/Api","MetricName":"Latency","Dimensions":[{"Name":"Environment","Value":"staging"},{"Name":"Route","Value":"GET /api/waves/:id"}]},"Period":86400,"Stat":"SampleCount"}}
  ]'
```

Routes with data in the last two weeks:

```bash
aws cloudwatch list-metrics "${P[@]}" --namespace 6529/Api --metric-name Latency --dimensions Name=Environment,Value=staging --query 'Metrics[].Dimensions[?Name==`Route`].Value[]' --output text
```

## Pitfalls

- **`start-query` returns before the query runs.** Poll `get-query-results`
  until `status` is `Complete`; an earlier read shows partial or no rows.
- **The last few minutes.** Logs Insights results for a window that ended
  minutes ago can be incomplete and can differ between runs: on staging, one
  closed 4-minute window gave 170, 183, 175 and 175 records in four runs
  while the metric said 183. Once the window ended more than about five
  minutes ago, the record count is exact.
- **The metric can count a batch twice.** `SampleCount` is there at once
  and is normally the record count, but CloudWatch can count a short batch
  of records twice: on staging, 87 samples too many in 17 hours (0.1%), 56
  of them in the minute of 2026-12-07T18:27Z (1,024 against 968 records,
  6%). When the exact number matters, for example when comparing with API
  Gateway's `Count`, count the records. Percentiles barely move.
  `AWS/Lambda` `Invocations` is not the request count either.
- **Both ends included.** `start-query` includes its end second: 14:00 to
  14:10 also counts 14:10:00 (26 more requests on staging than the metric's
  14:00 to 14:10). The helper ends one second earlier; in raw CLI calls, pass
  `--end-time` minus 1.
- **Raw control characters.** `get-query-results` output has been seen to
  carry raw control characters that strict JSON parsers (`jq`,
  `JSON.parse`) reject. The helper escapes them before parsing. It did not
  happen with today's staging records.
- **`count(<condition>)` counts every row**, because false is still a value.
  To count matches use `sum(<condition>)` (for example `sum(Status >= 500)`,
  `sum(Level = "warn")`) or `sum(strcontains(StatusClass, "5xx"))`, which the
  saved queries use. On staging both forms gave identical counts.
- **`bin()` takes at most 60 s, 60 m or 24 h.** `bin(600s)` fails with a
  compile error: write `bin(10m)`. `bin(90m)` and `bin(25h)` fail too.
- **`count_distinct()` is approximate** when a field has many distinct
  values, as `Ip` and `UserAgent` do in prod over long windows.
- **10,000 rows at most.** A query that returns exactly 10,000 rows is cut.
  Aggregate with `stats`, narrow the window, or split it; "every route per
  minute for a day" is too many rows.
- **`get-metric-data` can stop short without an error.** Check the
  `StatusCode` of every result: anything but `Complete` is incomplete. One
  call returns at most 100,800 datapoints, and the series a `SEARCH` matches
  count toward that, not only the expression's result. An expression gets
  no `NextToken`, so the CLI cannot fetch the rest. On staging,
  `SUM(SEARCH(..., 'SampleCount', 60))` over every route plus API Gateway's
  `Count`, for 17.4 hours in one call, came back `PartialData`: 71,320 and
  71,271 requests instead of 79,303 and 79,216. With `--max-datapoints
  1650`, a 2-hour `SUM(SEARCH(...))` returned 49 minutes scattered over the
  window, with values far too low (564 requests instead of 18,084). Use a
  larger period (300 s over those 17.4 hours was `Complete`) or split the
  window (2-hour parts were `Complete`). For plain metric queries the CLI
  fetches the remaining pages itself and returns one result per query and
  page: join them by `Id`. The helper does, and stops with an error rather
  than print anything short of `Complete`.
- **zsh does not split words.** `aws ... $OPTIONS` passes one argument. Use
  an array (`P=(--profile x --region y)`, then `"${P[@]}"`) or the helper.
- **Billing.** Logs Insights charges per GB scanned. Three hours of staging
  scanned about 20 MB and seven days 1.5 GB; prod writes far more. Use the
  metric for long ranges and keep prod log windows to hours.
- **Metric and record percentiles differ slightly.** For the same 40 minutes
  on staging, the metric gave p95 90.4 ms and p99 198.5 ms where the records'
  `pct()` gave 94 and 203; with 15 requests, p95 374.9 against 395 ms.
  Compare like with like, and say which source a number comes from.
