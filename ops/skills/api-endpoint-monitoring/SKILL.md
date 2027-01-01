---
name: api-endpoint-monitoring
description: Answer questions about the 6529 API's latency, traffic, callers and alarms from its per-request records and the 6529/Api Latency metric in CloudWatch, read-only, for prod or staging. Use for API latency, slow or busy endpoints, requests per minute, p50/p95/p99 percentiles, status classes or errors per endpoint, API alarms and the endpoints behind them, "did this PR or deploy slow the API down", comparing two time windows, finding requests by path or by X-Request-Id, and caller questions - who calls an endpoint (IP address, user agent, origin, referer, country), whether a caller is a bot, what one IP address calls. Not for adding or changing alarms, dashboards or the request record (those are code changes through ops/monitoring and a PR), not for finding the wallet or person behind a request, and not for frontend performance.
---

# API endpoint monitoring data

The API writes one record per HTTP request. CloudWatch keeps it in two forms:

- **Request records** in the log group `/aws/lambda/seizeAPI`, queried with
  Logs Insights: every field, the caller's network data included, exact
  percentiles, billed per GB scanned, kept for the log group's retention.
- **The metric** `6529/Api` `Latency` (ms) with the dimensions `Environment`
  and `Route` only: cheap, kept 15 months, percentiles at any period; its
  sample count is the number of requests, at times slightly too high (see
  Limits).

Read [references/data.md](../../../ops/skills/api-endpoint-monitoring/references/data.md)
before your first query: fields, route labels, metric resolution and
retention, alarms. Exact commands for every step are in
[references/recipes.md](../../../ops/skills/api-endpoint-monitoring/references/recipes.md).

## Rules

- Read-only. Never create, change or delete anything in AWS. Never set,
  disable or delete an alarm. In prod, every busy endpoint has an alarm from
  `ops/monitoring/api-latency-policy.json`, and a threshold changes there,
  through a PR (README section "Latency policy for every endpoint"). Other
  endpoint alarms are entries in `ops/monitoring/api-endpoint-alarms.json`
  (README section "Add an API endpoint alarm").
- When AWS says the SSO session has expired (the helper exits 3 and says so),
  ask the user to run `aws sso login --profile <profile>` and wait. Do not
  work around it.
- Every answer names the environment, the UTC window, the source (metric or
  records), and any filter or minimum request count. Say what you compared.
- Keep secrets, request ids and raw `Path` values (they can carry query
  strings) out of PRs, issues and public channels. Route labels are safe.
- The caller fields (`Ip`, `UserAgent`, `Origin`, `Referer`, `Country`) are
  personal data of 6529's users. Show them to the user who asked. Never put
  real values in PRs, issues, commits, repository files or public channels
  (examples use `192.0.2.10` and `2001:db8::10`), and do not send them to
  outside services such as IP lookup sites unless the user asks.
- Logs Insights is billed per GB scanned: keep prod log ranges tight (hours,
  not weeks) and use the metric for long ranges.

## Workflow

1. **Pin the question.** Environment (ask when unclear; most questions mean
   `prod`), UTC window, endpoints (route labels, never URLs) and statistic.
   When the wording allows several readings, pick one, say which, and show the
   columns that let the user pick another.
2. **Get access.** Confirm the profile the user names, or one from
   `aws configure list-profiles`:

   ```bash
   node ops/skills/api-endpoint-monitoring/scripts/api-data.mjs check --env prod --profile <profile>
   ```

   It prints the account and refuses a profile whose account has no
   `seize-monitoring-<env>-source` stack, so a staging profile can never answer
   a prod question. Do not hardcode profiles or account ids.

3. **Pick the source.**

   | Need                                                       | Source                                     |
   | ---------------------------------------------------------- | ------------------------------------------ |
   | Per-route requests and percentiles, any range in 15 months | Metric: `rank`, `series`, `compare`        |
   | Any field (status, authenticated, path, timings, SQL)      | Records: `logs` (within log retention)     |
   | Exact request counts (window over five minutes old)        | Records: `logs` with `stats count(*)`      |
   | One request, or requests for a path                        | Records: `logs` with `RequestId` or `Path` |
   | Who calls an endpoint; what one IP address calls           | Records: `callers`                         |
   | Alarms in a window and their routes                        | `alarms`                                   |
   | When a PR or commit reached an environment                 | `deployed`                                 |
   | Which code serves a route; which routes a PR touches       | `routes`                                   |

4. **Run the blocks** below; check each result against the limits before you
   conclude anything.
5. **Answer** with a short table, the environment, window, source and filters,
   and what the data cannot tell.

## Building blocks

All with `node ops/skills/api-endpoint-monitoring/scripts/api-data.mjs`
(`--help` lists options) plus `--env <env> --profile <profile>`; `deployed`
needs only `--env` and `routes` neither. The helper runs commands without a
shell and refuses option values that are not what they name (a profile name,
PR number, commit, route label, statistic, path under `src/` or IP address).
It waits for Logs Insights queries, prints tab-separated rows (`--json` for
JSON) and writes notes such as the window, megabytes scanned and truncation
warnings to stderr. Read those notes before you conclude.

| Block                                  | Command                                                                                                           |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Rank routes by a percentile or traffic | `rank --since 24h --stat p99 --min-requests 100 --sort stat\|requests\|product` (also prints requests per minute) |
| One route over time                    | `series --since 24h --route "GET /api/waves/:id" --stat p95 --period 300`                                         |
| Two windows, every route               | `compare --before <start>/<end> --after <start>/<end> --stat p95 --min-requests 100`                              |
| Slice by a record field                | `logs --since 3h --query '<query>'` with `stats ... by Route, StatusClass`                                        |
| Slowest requests with timings          | `logs` with `filter ... and Level = "warn" \| sort Latency desc`                                                  |
| A request by id, or requests by path   | `logs` with `RequestId = "<X-Request-Id>"` or `Path like "/api/..."`                                              |
| Callers of an endpoint                 | `callers --since 3h --route "GET /api/waves/:id" --by ip\|user-agent\|origin\|referer\|country`                   |
| What one IP address calls, and when    | `callers --since 24h --ip 192.0.2.10` (per route), then `--by time --period 300`                                  |
| Alarm state changes and their routes   | `alarms --since 12h` (`--all` for every alarm in the account)                                                     |
| When a PR was deployed                 | `deployed --env prod --pr <number>` (needs `gh`; no AWS profile)                                                  |
| Route label to code                    | `routes --route "GET /api/waves/:id"`                                                                             |
| PR to the routes its files reach       | `routes --pr <number> --rev origin/main` (staging: `--rev origin/1a-staging`)                                     |

The Logs Insights queries for each slice, the raw AWS CLI equivalents and the
pitfalls they avoid are in recipes.md.

## Worked examples

### "Give me the last 12 hours of alarms and the endpoints that caused them"

1. `alarms --since 12h`. Endpoint alarms show their route: the latency policy
   alarms (`seize-monitoring-prod-api-latency/<route>`, prod only) and catalog
   alarms (`seize-monitoring-<env>-api-<name>`). `seize-monitoring-<env>-seizeAPI-Errors`
   and `-Throttles` watch the whole Lambda and show `(whole API)`. If the user
   means every alarm, add `--all` and say which ones concern the API.
2. For an endpoint alarm, the route is the cause the alarm measured. Show
   that route from an hour before the alarm to an hour after it with
   `series --route "<route>" --stat <statistic> --period 60`, using the
   alarm's statistic (in its reason and description).
3. For a whole-API alarm, look at the records in the alarm window: routes by
   status class, the slowest routes, and Lambda timeouts (recipes.md,
   "Status classes and errors" and "Lambda invocations, cold starts and
   timeouts"). Throttled or timed-out invocations write no record, so say
   that the cause is inferred, not recorded.
4. Answer as a table: time (UTC), alarm, from, to, route or "(whole API)", and
   what the records show around it. An empty result is an answer: "no API
   alarm changed state between ... and ...". A new latency policy alarm
   starts with a change from `INSUFFICIENT_DATA`; that is its creation, not
   an incident.

### "Which endpoints have the worst p99 to traffic ratio in the last 24 hours?"

Dividing p99 by requests ranks rarely called routes first, which is rarely
what is meant. Read it as "busy and slow" and say so:

1. `rank --since 24h --stat p99 --min-requests 100 --sort product --top 20`:
   `product` is requests x p99 / 1000, the seconds that many requests would
   take at the p99. Also show `--sort stat` (p99 among routes with at least
   100 requests).
2. Leave `OPTIONS (preflight)`, `(rate limited)` and `(unmatched)` out of the
   ranking or label them as buckets, and label health checks such as
   `GET /health`, which monitors call rather than users.
3. Answer with a table of route, requests, p99 and product in product order,
   then the p99 order, and state the minimum, the window and that percentiles
   come from the metric.

### "Do metrics show any degradation in any API after PR #N was merged?"

1. `deployed --env prod --pr N` gives `deployed_at` (the "Deploy API" step of
   the first successful `Deploy api to prod` run that contains the merge) and
   the previous API deploy. Merge time is not deploy time.
2. Choose same-length windows on both sides with a gap around the deploy, at
   similar hours: for example the 24 hours before `deployed_at - 15m` and the
   24 hours after `deployed_at + 15m`; or the same weekday hours a week
   apart. The before window must start after `previous_api_deploy_at`, or say
   that it mixes two earlier versions.
3. `compare --before ... --after ... --stat p95 --min-requests 200`, then
   again with `--stat p99`. Treat a change as real only when it is large (for
   example 25% and 50 ms) on a route with enough requests in both windows, and
   check it with `series` across the deploy: a step at the deploy is evidence,
   a drift or a spike elsewhere is not.
4. `routes --pr N --rev origin/main` lists the routes the PR's files reach
   through imports (depth 0: it changes their registration or handler) and
   names files the API entry point loads, which can affect every request. Say
   whether the regressions are on those routes. Correlation with a deploy is
   not proof; other deploys, traffic mix and data growth also change latency.
5. Answer with the windows, the statistic, the minimum request count, the
   routes that changed (or "none beyond N%"), and what you did not check.

### "Who calls this endpoint?"

1. Take the route label (`routes`, or the dashboard's Endpoint list) and a
   window after the caller fields began (data.md, "Where it is").
2. `callers --since 3h --route "<label>"` lists source addresses, most
   requests first, with each one's share, user agents, authenticated and
   rate-limited requests, and first and last request. Then `--by user-agent`,
   `--by origin` and `--by country` for the same window.
3. Sort the callers into kinds of client. Browsers on 6529.io send a
   browser user agent and `Origin` `https://6529.io`. Browsers on other sites
   send their own `Origin`. Scripts and services send no `Origin` and a
   library or bot user agent. Monitors call `GET /health`. 6529's own
   server-side rendering comes from a few addresses with steady traffic.
4. Answer with each kind's share of the route's requests, the window and the
   number of addresses and user agents. In a PR or issue describe the
   callers; do not paste their addresses or user agents.

### "Is this caller a bot?"

There is no bot flag; weigh the evidence and say how sure you are.

1. `callers --since 24h --ip <address>` shows what it calls per route,
   `--by user-agent` with the same `--ip` what it says it is, and
   `--by time --period 300` when it calls.
2. Signs of automation:
   - a user agent that names a bot, library or tool (`curl`,
     `python-requests`, `Go-http-client`), or none
   - no `Origin` or `Referer` on routes the web app calls from a browser
   - steady traffic around the clock, or many routes within seconds
   - a high rate with 429s (`rate_limited`)
   - several user agents from one address
3. Signs against: a browser user agent with `Origin` `https://6529.io`,
   authenticated requests, and traffic in bursts at human hours.
4. A user agent proves nothing: a client can send any. An address can be a
   network that many people share (NAT, VPN, a mobile carrier), so many
   user agents from one address can also be many people. 6529's own
   server-side rendering calls from 6529's servers and can look automated:
   ask the user before calling it a bot.

### "What does this IP do?"

1. `callers --since 24h --ip <address>`: requests per route, with
   authenticated and rate-limited requests and status classes. IPv6 matches
   as given and in compressed lowercase form.
2. `callers --since 24h --ip <address> --by time --period 900` for when, and
   `--by user-agent` for what it says it is. Widen the window step by step:
   prod scans grow with it.
3. To see single requests, run `logs` with
   `filter _type = "6529.api.request.v1" and Ip = "<address>"` and the fields
   you need.
4. Answer with the routes, volumes, times and user agents. The address
   identifies a network path, not a person or a wallet.

## Limits

Say "the data cannot answer this" instead of guessing when a question needs
any of these:

- **No account identifier.** The record has no wallet or profile, so who
  made a request cannot be known. The caller fields say where it came from,
  not who sent it: one address can be many people, one person many
  addresses, and a client can send any user agent, origin or referer.
  `Authenticated` only says whether the request carried a valid access
  token.
- **Some requests have no record:** invocations killed by the Lambda
  timeout, requests refused while the API is still initializing (or failed
  to), and throttled invocations, which never reach the API.
- **`Latency` is time inside Express**, from the request log middleware to the
  response closing. It excludes API Gateway, Lambda cold start and event
  conversion, so client-side latency is higher.
- **Buckets are not endpoints:** `(unmatched)` (404s, requests refused before
  a route such as by the API password gate, Swagger UI, array-path routes),
  `(rate limited)` and `OPTIONS (preflight)`.
- **Retention:** request records 60 days in prod and 30 in staging (read the
  log group's `retentionInDays` when it matters); the metric 15 months, at
  1-second resolution for 3 hours, 1 minute for 15 days, 5 minutes for 63 days
  and 1 hour after that.
- **Discovery horizon:** the helper and `SEARCH` find only routes with data in
  the last two weeks; a dashboard `SEARCH` returns at most 500 routes (the
  helper does not use `SEARCH` and has no such cap). Add older routes with
  `--route`.
- **Exact request counts come from the records** (Logs Insights), once the
  window ended more than about five minutes ago; results for the last few
  minutes can be incomplete and can differ between runs. The metric's
  `SampleCount` is there at once and is normally the same number, but it can
  run slightly high, because CloudWatch can count a short batch of records
  twice (seen on staging: 0.1% over 17 hours, 6% within one minute). Use the
  record count when the exact number matters, for example when comparing
  with API Gateway. The double count barely moves percentiles, but metric
  and record percentiles differ by a few percent anyway, more with few
  requests: compare like with like.
- **Staging is not prod:** little traffic, synthetic checks, different data.
  Never present staging numbers as prod behaviour.
- **Records began with the request record deploy** to each environment (prod
  2026-12-08 08:56 UTC, staging 2026-12-07 13:38 UTC); there is nothing
  before it, and `compare` stops on a window without requests. **Caller
  fields began later**, with the deploy of PR #2809 to each environment
  (`deployed --env <env> --pr 2809` gives the time; data.md, "Where it
  is"): older records count as `(none)` in `callers`.

## Resources

- `scripts/api-data.mjs`: the helper above. Node.js only; runs `aws`, `gh`
  and `git` read-only operations only. `routes` also needs the
  `ops/monitoring` dependencies (`cd ops/monitoring && ../../bin/6529 ci`),
  because it uses that package's route scan.
- [references/data.md](../../../ops/skills/api-endpoint-monitoring/references/data.md):
  the data model, alarms, dashboard and saved queries.
- [references/recipes.md](../../../ops/skills/api-endpoint-monitoring/references/recipes.md):
  queries and commands for each block, raw CLI equivalents, pitfalls.
- Contract: [`docs/architecture.md`](../../../docs/architecture.md), "API
  request records"; monitoring:
  [`ops/monitoring/README.md`](../../../ops/monitoring/README.md), "API endpoint
  monitoring".
