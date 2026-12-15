# Record and diff

Checks that moving routes (for example from a hand-written `*.routes.ts`
to the `x-6529-router` generator) changes nothing a client can see. It replays
a request set against two local API builds, `base` (usually `main`) and
`head` (your branch), and diffs each response's status, headers and body.

- **Same database for both builds**: the local MySQL from your `.env.local`.
  `compare` refuses to start an API unless `DB_HOST` and `DB_HOST_READ` are
  `localhost`, `127.0.0.1` or `::1`. The API only reads from it for GETs and
  never syncs the schema.
- **Its own Redis, emptied for each build**: `compare` starts a throwaway
  Redis container (`docker`, `redis:7.4.5-alpine`, on a free loopback port),
  points both builds at it and empties it before each build starts, so no
  cached response crosses from one build to the other. Signed-in requests need
  it: group eligibility reads Redis and answers 503 without it. Your own
  Redis is never touched. The container is removed when the run ends.
  `--redis off` runs both builds without Redis instead. Rate limiting is off
  either way, so a burst limit can't make a run depend on timing.
- **`compare` replays GETs only**: both builds share one local database, so a
  set with writes is refused. Writes are recorded with `record` against a
  deployed test API (see [Writes on staging](#writes-on-staging)).
- Headers that change on every response or follow from the body are not
  compared: `Date`, `ETag`, `Content-Length`, `X-Request-Id`, connection
  headers, and on a deployed API `X-Amz-Apigw-Id`, `X-Amzn-RequestId`,
  `X-Amzn-Trace-Id`, `X-Amzn-Remapped-Content-Length`,
  `X-RateLimit-Remaining` and `X-RateLimit-Reset` (`VOLATILE_HEADERS` in
  `record-diff.mjs`). So a change to a route's rate limits doesn't show here.
  Everything else is compared, including `Content-Type`, `Cache-Control`,
  `Retry-After`, `Vary` and `X-Cache`. Both builds get the same requests in
  the same order against an empty cache, so `X-Cache` only differs when a
  route's caching changed.

## Run it

Both worktrees need `6529 ci` at the root and in `src/api-serverless`, and
nothing may be listening on port 3000. `docker` must be running, unless you
pass `--redis off`. The tool doesn't look it up through `PATH`: it uses the
first of `/usr/local/bin`, `/opt/homebrew/bin`, `/usr/bin`, `/snap/bin` and
Docker Desktop's app bundle that has it. For any other install (Rancher
Desktop, Nix), set `RECORD_DIFF_DOCKER` to the CLI's absolute path (it must exist). `compare` builds each worktree's API the
way it ships (`6529 run build` in `src/api-serverless`), runs `dist/index.js`,
records, stops it, then does the same for the other worktree. A run takes
about a minute and a half.

```bash
node src/api-serverless/record-diff/record-diff.mjs compare \
  --base /path/to/main-worktree \
  --head /path/to/branch-worktree \
  --requests src/api-serverless/record-diff/requests/owners-balances.json \
  --env-file /path/to/.env.local
```

`--env-file` defaults to the base worktree's `.env.local`. Give it more than
once to layer files, later ones winning: for example `--env-file .env.sample
--env-file .env.local` when an older `.env.local` lacks keys the API now reads
at startup. Add
`--auth-wallet 0x...` for requests marked `"auth": true`: the tool signs a
short-lived access token for that wallet with the env file's `JWT_SECRET`.
Pick a wallet that has a profile in your local database. Recordings and both
API logs go to a temporary folder (or `--out <dir>`).

Exit code 0 means every request ran and matched, 1 means differences, and 2
means a request did not run (a capture found nothing, or the request failed)
or a usage or run error. A request that did not run proves nothing, so it
fails the run even when both builds fail it the same way.

`record` (against an API that is already running) and
`diff <base.json> <head.json>` do the two halves separately;
`record --replay <base.json>` asks the exact paths of an earlier recording.
`record` signs `--auth-wallet` tokens for a local `--base-url` only.

## Before and after a deploy (staging)

`record` and `diff` also compare one API before and after a deploy, on real
data and with no local database: record against staging before the deploy,
record the same paths again after it, and diff the two.

```bash
export RECORD_DIFF_ACCESS_CODE=...   # the staging access code; keep it out of files and logs
node src/api-serverless/record-diff/record-diff.mjs record \
  --base-url https://api.staging.6529.io \
  --requests src/api-serverless/record-diff/requests/owners-balances.json \
  --skip-auth --fresh --out before.json
# deploy, then:
node src/api-serverless/record-diff/record-diff.mjs record \
  --base-url https://api.staging.6529.io \
  --requests src/api-serverless/record-diff/requests/owners-balances.json \
  --replay before.json --skip-auth --fresh --out after.json
node src/api-serverless/record-diff/record-diff.mjs diff before.json after.json \
  --requests src/api-serverless/record-diff/requests/owners-balances.json
```

- `RECORD_DIFF_ACCESS_CODE` is sent as `x-6529-auth`, the staging gate, and
  only to a local API or over `https`. It is never written to a recording.
  Requests marked `"auth"` need a token: `--auth-wallet` for a local API, or
  a bearer token from the environment (see
  [Writes on staging](#writes-on-staging)). `--skip-auth` (on both
  recordings) leaves them out.
- `--fresh` matters after a deploy. Request cache keys don't change with a
  deploy, so for up to a route's cache time (one minute by default, 15 for
  some) the cache can still hold what the old code returned. With `--fresh`,
  any response marked `X-Cache: HIT` is asked again every `--fresh-wait`
  seconds (65) until the API answers it itself. One still cached after
  `--fresh-timeout` seconds (1000) counts as not run. Both values are
  checked before the first request, and a cached response is always asked
  again at least once.
- Real data moves between the two recordings. A difference in a value that
  changes on its own (a count, a timestamp) is not a regression; add it to
  the set's `ignore` only when it really changes between runs.

## Writes on staging

`record` also sends POST, PUT, PATCH and DELETE requests, for checking a
moved write route before and after its staging deploy. The same set runs
before the deploy and after it, and `diff` compares the two recordings by
request name.

```bash
export RECORD_DIFF_ACCESS_CODE=...        # the staging access code
export RECORD_DIFF_BEARER_TOKEN=...       # identity A, for "auth": true
export RECORD_DIFF_BEARER_TOKEN_B=...     # identity B, for "auth": "b"
node src/api-serverless/record-diff/record-diff.mjs record \
  --base-url https://api.staging.6529.io \
  --requests src/api-serverless/record-diff/requests/<domain>-writes.json \
  --allow-writes --out /tmp/before.json
```

Keep the access code and tokens in the environment of the command that
needs them, never in files, logs or chat. Recordings never hold them.

- **`--allow-writes`** is required for any set with a write. Writes go only
  to a local API or a staging host (one with a `staging` label, such as
  `api.staging.6529.io`), never to production, whatever the flags.
- **Tokens:** `"auth": true` sends `RECORD_DIFF_BEARER_TOKEN`, and
  `"auth": "<name>"` sends `RECORD_DIFF_BEARER_TOKEN_<NAME>`, for a second test
  identity. They go only to a local `--base-url` or over https. Every token
  the set needs is checked before the first request.
- **Ids come from this run:** `capture` fills later `{placeholders}` in paths,
  and in a `body` a string that is exactly `"{name}"` becomes the captured
  value, keeping its JSON type. `--replay` is refused for a set with writes,
  because an earlier run's ids are not this run's.
- **`cleanup`** is a second list of requests that runs after `requests`,
  whatever happened to them. Use it to undo what the set created. A cleanup
  request whose placeholder has nothing captured counts as not run.
- Generated ids and timestamps differ between the two runs; list their body
  pointers in `ignore`.
- `--fresh` is refused for a set with writes: it would ask the reads again
  after the cleanup removed what they read. Keep reads that need it in a
  GET-only set.
- When the cleanup doesn't finish (or the set has none), or a write gets no
  answer, `record` names the writes that may need undoing by hand. Ctrl-C
  does the same, counting a request still in flight as unanswered, and
  writes what was recorded so far to `--out`.
- `--skip-auth` warns when it leaves out a cleanup request while the set
  still has writes.

## Request sets

One JSON file per domain in `requests/`. Start one with
`node record-diff.mjs init --prefix /api/<domain>`, which lists the spec's GET
operations under that prefix.

```json
{
  "description": "What the set covers",
  "ignore": ["/data/*/updated_at"],
  "ignoreHeaders": [],
  "requests": [
    {
      "name": "list",
      "path": "/api/owners-balances?page_size=5",
      "capture": { "key": "/data/0/consolidation_key" }
    },
    { "name": "one", "path": "/api/owners-balances/consolidation/{key}" },
    { "name": "mine", "path": "/api/...", "auth": true },
    {
      "name": "as csv",
      "path": "/api/...",
      "headers": { "accept": "text/csv" }
    }
  ]
}
```

- `capture` stores a value from the response body (a JSON pointer) for later
  `{placeholders}`, so a set works on any local database snapshot. The head
  build replays the exact paths the base build was asked.
- `ignore` lists body JSON pointers to skip; `*` matches any key or index, and
  a pointer covers everything below it. Use it only for values that really
  change between two runs.
- Include the error cases a client could hit (unknown ids, bad query values):
  their status and body must not change either.
