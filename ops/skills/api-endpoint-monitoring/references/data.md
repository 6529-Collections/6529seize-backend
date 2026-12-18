# The API endpoint monitoring data

The contract is [`docs/architecture.md`](../../../../docs/architecture.md),
"API request records"; the dashboard, saved queries and alarm catalog are in
[`ops/monitoring/README.md`](../../../../ops/monitoring/README.md), "API
endpoint monitoring". This page is what a query needs; those two win if they
disagree.

## Where it is

| Environment | Region      | Log group              | Metric                                          | Account marker                          |
| ----------- | ----------- | ---------------------- | ----------------------------------------------- | --------------------------------------- |
| `prod`      | `us-east-1` | `/aws/lambda/seizeAPI` | `6529/Api` `Latency`, `Environment` = `prod`    | stack `seize-monitoring-prod-source`    |
| `staging`   | `eu-west-1` | `/aws/lambda/seizeAPI` | `6529/Api` `Latency`, `Environment` = `staging` | stack `seize-monitoring-staging-source` |

Each environment is its own AWS account. The marker stack is how
`api-data.mjs check` tells which account a profile reaches. The records, and
the metric made from them, began with the request record deploy to each
environment: the first record is at 2026-12-08T08:56:08Z in prod and
2026-12-07T13:38:01Z in staging. Earlier requests have only the old
`[API_REQUEST]` text lines, so a window before then has no data, and
`compare` stops on it.

The caller fields (`Ip`, `UserAgent`, `Origin`, `Referer`, `Country`) began
later, with the deploy of PR #2809 to each environment:
`api-data.mjs deployed --env <env> --pr 2809` gives its time. For staging it
looks for the PR's head commit on `1a-staging`, so it answers before the PR
is merged. Records before then have none of these fields, and `callers`
groups them as `(none)`.

## The request record

One JSON line per HTTP request, written when the response closes; select it
with `filter _type = "6529.api.request.v1"`.

| Field                                                | Type   | Notes                                                                                                                                      |
| ---------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `Environment`                                        | string | `prod`, `staging` (or `unknown` on another deployment).                                                                                    |
| `Route`                                              | string | The route label, below.                                                                                                                    |
| `Latency`                                            | number | Milliseconds from the request log middleware to the response closing.                                                                      |
| `Method`                                             | string | As received; `HEAD` stays `HEAD` (its label says `GET`).                                                                                   |
| `Path`                                               | string | The URL as received, with its query string except for private archive, CMS agent and telemetry (`/api/e`) requests.                        |
| `Status`                                             | number | HTTP status.                                                                                                                               |
| `StatusClass`                                        | string | `2xx`, `3xx`, `4xx`, `5xx`.                                                                                                                |
| `Authenticated`                                      | string | `"true"` when the request carried a valid access token, else `"false"`.                                                                    |
| `Level`                                              | string | `warn` when slower than `SLOW_API_REQUEST_THRESHOLD` (default 1000 ms), else `info`.                                                       |
| `SqlOps`, `SqlMs`, `SqlAcquireMs`, `SqlAcquireMaxMs` | number | The request's SQL statements, their summed time (above `Latency` when they run in parallel), and pool acquisition time, total and longest. |
| `RequestId`                                          | string | The Lambda request id, returned to clients as `X-Request-Id`.                                                                              |
| `Ip`                                                 | string | The source address API Gateway saw, as the rate limiter reads it. Caller field, below.                                                     |
| `UserAgent`                                          | string | The `User-Agent` header, at most 256 characters. Caller field.                                                                             |
| `Origin`                                             | string | The `Origin` header, at most 200 characters. Caller field.                                                                                 |
| `Referer`                                            | string | The `Referer` header's origin and path, without query string or fragment, at most 300 characters. Caller field.                            |
| `Country`                                            | string | Two capital letters from the WAF-set `x-amzn-waf-country` header. Caller field.                                                            |
| `Timings`                                            | string | The request timer's steps; on `warn` (slow) records only.                                                                                  |

There is no wallet, profile or other account identifier.

### Caller fields

`Ip`, `UserAgent`, `Origin`, `Referer` and `Country` are the caller's network
data. They are log fields only (never metric dimensions), every record has
them when the request had a value, the three buckets included, and a field
without a value is left out of the record.

- `Ip` is API Gateway's `requestContext.identity.sourceIp`, never
  `X-Forwarded-For`, so a client cannot set it with a header. It is the last
  hop API Gateway saw: a proxy, VPN, NAT or mobile network can put many
  people behind one address, and server-side rendering calls the API from
  6529's web servers. IPv4-mapped IPv6 addresses are written as IPv4.
- `UserAgent`, `Origin` and `Referer` are what the client sent, and a client
  can send anything. Browsers send `Origin` on cross-origin requests, so a
  browser on 6529.io sends `https://6529.io`; scripts usually send none.
  `Referer` keeps the origin and path only, and only for a URL with a host.
- `Country` is the country WAF derives from the client address and writes
  into the request on every request it allows (`docs/country-check.md`);
  values of any other shape are left out. Both environments' WAF web ACLs set
  it on the default action and on the server-side rendering rule (checked
  2026-12-08).
- Control characters and line separators are removed and provider secrets
  redacted before the cut, so a cut never keeps part of a secret.

These are personal data of the people who use 6529: show them to the user who
asked, and keep them out of PRs, issues, commits, files in the repository and
public channels.

## Route labels

`Route` is `<METHOD> <template>` for a request that ended in a route registered
with a string path on an `asyncRouter()` router, for example
`GET /api/identities/:identity_key`: parameter names, not values, so labels
never carry ids or handles. Everything else falls into one of three buckets:

- `OPTIONS (preflight)`: CORS preflights.
- `(rate limited)`: answered 429 without a route.
- `(unmatched)`: 404s, requests refused before a route (body parsing, the
  staging API password gate, freeze checks), Swagger UI, routes with an array
  or RegExp path, routes registered on the Express app itself, and routers
  mounted in more than one place.

`node ops/monitoring/scripts/api-routes.mjs --list` prints every template label
the code can produce; labels on another branch or an older deploy can differ.

### Routes that wait by design

`POST /api/drop-media/multipart-upload/completion`,
`POST /api/wave-media/multipart-upload/completion` and
`GET /api/drop-media/uploads/:media_upload_id` hold the request up to 3 seconds
while an uploaded image is processed (since the media upload speed-up,
December 2026). Their `Latency` is mostly that wait (the `Timings` step
`mediaReadyWait`), so they are often `warn` records and lead the latency
rankings without a regression. Leave them out of "slowest endpoint" answers or
label them, and compare them only with their own numbers after that deploy.
See `ops/monitoring/README.md`, "Routes that wait by design".

## The metric

- `6529/Api` `Latency`, unit milliseconds, published at 1-second (high)
  resolution from the records, dimensions `Environment` and `Route` only.
  There is no per-environment total: sum the routes or use Logs Insights.
- `SampleCount` is the number of requests, at times slightly too high
  (below). Any percentile (`p50`, `p99.9`), trimmed mean (`TM(10%:90%)`),
  and percentile rank (`PR(:500)` = percentage of requests at or under 500
  ms) works at any period.
- Retention: 1-second data for 3 hours, 1-minute for 15 days, 5-minute for 63
  days, hourly for 15 months (455 days). A query's period must be a multiple
  of the oldest data it reads; the helper aligns windows to that.
- `ListMetrics` and `SEARCH()` see only routes with data in the last two
  weeks, and `SEARCH()` returns at most 500 series. Metrics Insights
  (`SELECT ... FROM SCHEMA(...)`) has no percentiles, and its `ORDER BY`
  reduces each series to one value: `ORDER BY SUM()` over
  `SELECT COUNT(Latency)` ranks by requests, `ORDER BY COUNT()` by the
  number of periods that had any.
- One `get-metric-data` call returns at most 100,800 datapoints, and the
  series a `SEARCH()` matches count toward that. Past it a result's
  `StatusCode` is `PartialData` and its numbers are incomplete, without an
  error, and an expression gets no `NextToken` to fetch the rest. Check
  `StatusCode` on every result
  ([recipes.md](../../../../ops/skills/api-endpoint-monitoring/references/recipes.md),
  Pitfalls); the helper does.
- The metric's percentiles come from CloudWatch's aggregated data, the
  records' `pct()` from the log lines. For the same 40 minutes on staging
  they differed by a few percent (p95 90.4 against 94 ms, p99 198.5 against
  203 ms), and more with few requests (15 requests: p95 374.9 against 395
  ms). Compare like with like: never a metric figure against a records
  figure.
- Exact request counts come from the records, once the window ended more
  than about five minutes ago. Logs Insights results for the last few
  minutes can be incomplete and can differ between runs: on staging, one
  closed 4-minute window gave 170, 183, 175 and 175 records in four runs
  while the metric said 183.
- The metric's `SampleCount` is there at once and is normally the record
  count (3,179 for both, 14:00 to 14:10 on 2026-12-07), but it can run
  slightly high, because CloudWatch can count a short batch of records
  twice. On staging from 2026-12-07 13:38 to 2026-12-08 07:03 UTC, the
  records and API Gateway's `Count` both gave 79,216 requests and the metric
  87 more (0.1%), all in four minutes; at 18:27 it counted 1,024 against 968
  records (6%). The extra samples repeat the latencies of records that are
  in the log once, so percentiles barely move. Use the record count when the
  exact number matters, for example when comparing with API Gateway.
- `AWS/Lambda` `Invocations` of `seizeAPI` is not the request count: 3,185
  for the 3,179 requests of 14:00 to 14:10, and after a burst it trailed the
  records by up to a minute.

## Alarms

- Latency policy alarms, in prod only (the policy's `environments`; staging
  has none): `seize-monitoring-prod-api-latency/<route>`, one per
  route that had an hour with at least `min_requests` (100) requests. Each
  watches the route's p95 over a sliding hour against the threshold of
  `ops/monitoring/api-latency-policy.json`: the default (2,000 ms) or the
  route's bucket. An hour with fewer requests keeps the alarm's state. The
  route is in the `Route` dimension inside `Metrics`; the description states
  the threshold and the bucket. A scheduled job
  (`seize-monitoring-prod-api-latency-sync`) creates them, within 15 minutes
  of a route's first busy hour, and removes those of routes that were quiet
  for 14 days, so a route without an alarm has not been busy. Its own failure
  alarm, `seize-monitoring-prod-api-latency-sync-Errors`, also matches the
  `alarms` prefix and shows no route.
- Catalog latency alarms: `seize-monitoring-<env>-api-<name>`, one per entry in
  `ops/monitoring/api-endpoint-alarms.json` that lists the environment. The
  route is in the alarm's `Route` dimension (inside `Metrics` when the entry
  has `min_samples`) and in its description, which also names the catalog
  entry. The catalog ships empty, so until someone adds an entry there are no
  such alarms.
- Whole-API alarms from the monitoring source stack:
  `seize-monitoring-<env>-seizeAPI-Errors` and `-Throttles` (Lambda errors and
  throttles of `seizeAPI`). They carry no route.
- CloudWatch keeps alarm history (`describe-alarm-history`) for 30 days;
  older state changes are gone. An endpoint alarm's ALARM and the OK after it
  also go to the alarm email topic and, through the monitoring account, to
  Discord as `PLATFORM_ALARM` and `PLATFORM_RECOVERY`, with the route, the
  threshold and the evaluated value. Latency policy alarms post as
  `API_LATENCY_ALARM` (warning) and `API_LATENCY_RECOVERY`, at most 10 a
  minute, and send no email for OK. CloudWatch's alarm history is complete;
  Discord is not when many endpoints change state together.

## Dashboard and saved queries

- Dashboard `seize-monitoring-<env>-api-endpoints` in the environment's account
  and region. Its variables work only in the CloudWatch console.
- The Endpoint variable also drives two caller tables: the route's top user
  agents and top source addresses (`Ip`), with as many rows as Top.
- Saved Logs Insights queries in the folder
  `seize-monitoring-<env>/api-endpoints`: "All endpoints - requests and
  latency", "One endpoint - latency over time", "One endpoint - authenticated
  vs unauthenticated", "All endpoints - status classes", "Slow requests with
  timings", "Find requests by path" (with the caller fields), "One endpoint -
  callers by user agent", "One endpoint - callers by IP", "One IP - requests
  over time". `aws logs describe-query-definitions
--query-definition-name-prefix seize-monitoring-<env>/api-endpoints` lists
  them with their query text (the prefix must not end with `/`). Their
  comment lines say what to edit; the route ones use `GET /api/waves/:id`
  and the address one `192.0.2.10`.

## Log retention

`aws logs describe-log-groups --log-group-name-prefix /aws/lambda/seizeAPI
--query 'logGroups[].[logGroupName,retentionInDays]'` with the environment's
profile and region. At the time of writing: 60 days in prod, 30 in staging.
