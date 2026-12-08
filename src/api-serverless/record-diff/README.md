# Record and diff

Checks that moving GET routes (for example from a hand-written `*.routes.ts`
to the `x-6529-router` generator) changes nothing a client can see. It replays
a request set against two local API builds, `base` (usually `main`) and
`head` (your branch), and diffs each response's status, headers and body.

- **Same database for both builds**: the local MySQL from your `.env.local`.
  `compare` refuses to start an API unless `DB_HOST` and `DB_HOST_READ` are
  `localhost`, `127.0.0.1` or `::1`. The API only reads from it for GETs and
  never syncs the schema.
- **No cache in between**: `compare` starts each build with `REDIS_URL` empty,
  which turns Redis off: no request cache, no rate limiting, nothing to flush.
  `X-Cache: MISS` still shows which routes use `cacheRequest()`.
- **Only GET**: request sets can't contain anything else.
- Headers that change on every response or follow from the body (`Date`,
  `ETag`, `Content-Length`, `X-Request-Id`, connection headers) are not
  compared. Everything else is, including `Content-Type`, `Cache-Control`,
  `Retry-After`, `Vary` and `X-Cache`.

## Run it

Both worktrees need `6529 ci` at the root and in `src/api-serverless`, and
nothing may be listening on port 3000. `compare` builds each worktree's API the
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

`record` (against an API you started yourself; start it with `REDIS_URL=`
empty) and `diff <base.json> <head.json>` do the two halves separately;
`record --replay <base.json>` asks the exact paths of an earlier recording.
`record` only sends authenticated requests to a local `--base-url`.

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
