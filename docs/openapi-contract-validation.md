# OpenAPI contract validation (log-only)

Generated `x-6529-router` routes check live traffic against
`src/api-serverless/openapi.yaml` and report drift. The checks only observe:
they never reject a request, never change `req`, and never change a status,
header or body byte. A failure inside the checks is logged by stage and error
name and the request carries on.

## What is checked

- **Request:** path and query parameters (coerced to their spec types first)
  and the JSON body, against the operation's spec. The request validators stop
  at the first error.
- **Response:** the `200` JSON body of plain objects and arrays, up to 1 MB.
  Other values (strings, numbers, Buffers, raw routes) and other statuses are
  not validated. The response is serialized once with Express's own JSON
  settings and that exact string is sent, so the bytes, `Content-Type`,
  `Content-Length` and `ETag` match `res.send(result)`.
- **Status:** a status the operation does not document (except `304`) is logged
  as `openapi_undocumented_status`.

Validators are Ajv v8 standalone code generated from the spec. The per-operation
contracts (`src/generated/routes/openapi-operation-contracts.ts`) are committed
with the routes. The validators are not: Ajv numbers its shared functions by
position, so any spec change would rewrite most of them. `6529 run generate`
writes them to `src/generated/routes/openapi-validators/` (gitignored), and
`6529 run build` runs it first (`prebuild`), then copies that directory to
`dist/openapi-validators/`, next to the bundle. The build fails if it is
missing. A spec the generator cannot convert (an unknown keyword or format, an
unsupported parameter `$ref`) fails the PR checks, which run the same
`6529 run generate`.

The directory holds one minified CommonJS module per operation and kind
(`<operationId>.request.js` exporting `p` and `b`, `<operationId>.response.js`
exporting `r` and `k`), each with only the code its schemas reach, plus
`runtime.js` (Ajv's formats and helpers, and the unlisted-key walker) and
`manifest.json` (what each module exports). They stay out of `index.js`, so
they add nothing to a cold start.

In `log` mode a container reads the manifest on its first request to a
generated route and checks it against the bundle's contracts. It loads an
operation's module the first time that operation needs it, so it pays only
for the operations it serves (well under a millisecond for a typical module
locally, about 3 ms for the largest). With validation off nothing is read and
no validator code runs. Each container logs one line:

- `openapi_validators_loaded` (info) with the number of operations and of
  request and response validators;
- `openapi_validators_unavailable` (warning) with the error name and code if
  the manifest cannot be read or does not match the contracts. Nothing else is
  then attached or reported in that container (no drift, status or size
  reports), and requests are served exactly as with `off`.

If one operation's module fails to load, the container logs
`openapi_validation_internal_error` with stage `load_request` or
`load_response`, does not try that module again, and serves that operation
unvalidated. The other operations are still checked.

To check a deployed function after turning `log` on, in Logs Insights on
`/aws/lambda/seizeAPI`:

```text
fields @timestamp, @message
| filter @message like /openapi_validators_(loaded|unavailable)/
| sort @timestamp desc
| limit 20
```

## Settings

| Lambda variable                           | Values                | Default |
| ----------------------------------------- | --------------------- | ------- |
| `OPENAPI_REQUEST_VALIDATION`              | `off`, `log`          | `off`   |
| `OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE` | `0` to `1` (6 digits) | `0`     |
| `OPENAPI_DRIFT_SENTRY`                    | `off`, `on`           | `off`   |
| `OPENAPI_UNLISTED_RESPONSE_KEYS`          | `on`, `off`           | `on`    |

`OPENAPI_REQUEST_VALIDATION=off` (or missing) is the master switch: nothing is
validated and the request path is exactly as before. In `log` mode each
operation's first `200` response per container is validated, then a sampled
share of the rest.

`OPENAPI_DRIFT_SENTRY` decides whether drift also goes to Sentry. Anything but
`on` (including a missing key) sends nothing, even with `SENTRY_DSN` set; logs
and EMF lines are the same either way. It is read on every report, so changing
it on the function takes effect at once.

`OPENAPI_UNLISTED_RESPONSE_KEYS=off` (any case) stops only the walk for
[unlisted response keys](#unlisted-response-keys-log-only); the response check
and its drift records go on. Anything else, or a missing key, leaves the walk
on. It is read on every response.

The deploy workflow sets the first three from the repository variables
`OPENAPI_REQUEST_VALIDATION_{PROD,STAGING}`,
`OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE_{PROD,STAGING}` and
`OPENAPI_DRIFT_SENTRY_{PROD,STAGING}`. An empty or unset
variable keeps the live Lambda value (or the default for a missing key). An
invalid value fails the deploy before anything is uploaded.

## Outcomes

| Outcome                             | Meaning                                          | Reported as        |
| ----------------------------------- | ------------------------------------------------ | ------------------ |
| `request_invalid_accepted`          | spec rejects, API answered < 400                 | EMF, log, Sentry\* |
| `request_invalid_accepted_reviewed` | as above, every error a reviewed leniency        | EMF, log           |
| `request_invalid_server_error`      | spec rejects, API answered 5xx                   | EMF, log, Sentry\* |
| `request_valid_rejected`            | spec accepts, Joi rejected with 400              | EMF, log, Sentry\* |
| `response_mismatch`                 | 200 body does not match the spec                 | EMF, log, Sentry\* |
| `request_invalid_rejected`          | junk the API also rejected                       | log                |
| `request_valid_rejected_permanent`  | Joi `custom`/`xor`-style rules OpenAPI can't say | log                |
| `request_valid_rejected_business`   | 400 without a Joi rejection (business rule)      | log                |
| `skipped_size`                      | response over the size cap                       | EMF, log           |

EMF lines use namespace `6529/Api`, metric `OpenApiContractDrift`, dimensions
`Direction` and `Outcome`; the operation, route and path are extra fields for
Logs Insights. The detailed `openapi_contract_mismatch` log line is written
once per container per 10 minutes per operation, outcome, keyword and path;
EMF counts every occurrence.

\*Only with `OPENAPI_DRIFT_SENTRY=on`. Each issue (its fingerprint: operation,
direction, outcome, keyword and path) then goes to Sentry at most once per 24
hours across all containers: the container that first creates the issue's
Redis key (`SET NX EX`) sends it. The Redis call is never awaited on the
request path, and without Redis, or on any Redis error, nothing is sent.
Sentry issues are warnings named by the route template, with request data
removed.

No request or response value is reported anywhere: paths use spec property
names, `*` for array indices and `<key>` for anything else, and messages are
built only from the spec.

Joi rules that OpenAPI cannot express can be marked log-only per operation,
type and path in `REVIEWED_JOI_RULES`
(`src/api-serverless/src/openapi-validation/openapi-joi-rules.ts`). On a
request that carried no body, Joi's `object.unknown` at the top level (a query
key the schema does not list) is always log-only: OpenAPI 3.0 cannot forbid
extra query parameters. An unknown key inside an object parameter
(`filter.<key>`) stays drift, because the spec can forbid it.

Query values the spec forbids but the handler bounds or replaces itself (a
page size clamped to its maximum, an unlisted sort that falls back to the
default) are listed per operation, parameter and keyword in
`REVIEWED_LENIENCIES`
(`src/api-serverless/src/openapi-validation/openapi-reviewed-leniencies.ts`).
The request validators stop at the first error, so such a parameter is set
aside and the rest validated again: a request is
`request_invalid_accepted_reviewed` only when every error in it is reviewed.
The spec keeps the stricter rule, which is what clients should send.

## Unlisted response keys (log-only)

Every response that is validated (the same sampling and 1 MB cap) is also
walked for keys the spec does not list. A key is unlisted when it sits on an
object whose schema lists `properties` and is not free, and the key is not one
of them. These are not errors and not drift:

- allOf, oneOf and anyOf count as a union: a key is listed if any branch lists
  it. A oneOf or anyOf branch with no constraints (`{}` or only annotations)
  admits anything, so it frees the object;
- an object with `additionalProperties` true or a schema, or with no
  `properties`, is free, so its keys are not checked;
- the walk does not go into an unlisted key.
- `produced_xtdh` and `granted_xtdh` are never reported (`KNOWN_UNLISTED_KEYS`):
  they are sent and deliberately kept out of the spec while xTDH is retired.
  Remove them from the list when the code stops sending them.

Each finding is a warning log line, `openapi_unlisted_response_keys`, with
`operationId`, `method`, `route`, `status` and `paths`: up to 10 sorted key
paths such as `/data/*/new_field` (`*` for array items, `<key>` for a key that
is not an identifier). It holds no values. It is written once per container
per 10 minutes per operation and status, with the paths of the first such
response in that window, so a container writes at most one line per operation
and status every 10 minutes, each with at most 10 paths. That dedupe has its
own map, so other reports cannot reopen it early. It has no EMF metric,
no Sentry event and no effect on the outcome counters; the response is sent
byte for byte as without it. A failure in the walk is logged as
`openapi_validation_internal_error` with stage `unlisted_keys` (once per
container per 10 minutes per error name), and the response's other checks
still report. `OPENAPI_UNLISTED_RESPONSE_KEYS=off` stops the walk alone.

The keys come from each response module's `k` export, built from the response
schema at generate time (`generate-openapi-key-shapes.ts`).

```text
fields @timestamp, @message
| filter @message like /openapi_unlisted_response_keys/
| sort @timestamp desc
| limit 50
```

## Turning it off (kill switch)

Change one key on the live function, conditional on the revision you read:
`OPENAPI_DRIFT_SENTRY` to stop only the Sentry events,
`OPENAPI_UNLISTED_RESPONSE_KEYS` to stop only the unlisted-key walk, or
`OPENAPI_REQUEST_VALIDATION` to stop the checks altogether. The environment
holds secrets: keep it in a private temporary file and never print it.

```bash
key=OPENAPI_DRIFT_SENTRY # or OPENAPI_UNLISTED_RESPONSE_KEYS, OPENAPI_REQUEST_VALIDATION
value=off
profile=6529-prod-sso    # staging: 6529-staging-sso
region=us-east-1         # staging: eu-west-1
umask 077
workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT
aws lambda get-function-configuration --function-name seizeAPI \
  --profile "$profile" --region "$region" \
  --query '{Variables: Environment.Variables, RevisionId: RevisionId}' \
  --output json > "$workdir/current.json"
revision="$(jq -r '.RevisionId' "$workdir/current.json")"
jq --arg key "$key" --arg value "$value" \
  '{Variables: (.Variables + {($key): $value})}' \
  "$workdir/current.json" > "$workdir/next.json"
aws lambda update-function-configuration --function-name seizeAPI \
  --profile "$profile" --region "$region" --revision-id "$revision" \
  --environment "file://$workdir/next.json" \
  --query 'LastUpdateStatus' --output text
aws lambda wait function-updated-v2 --function-name seizeAPI \
  --profile "$profile" --region "$region"
```

If the update fails with `PreconditionFailedException`, someone else changed
the function: run the commands again. Then make it stick, or the next deploy
puts back a non-empty repository variable:

```bash
gh variable set "${key:?set key first}_PROD" --body "${value:?set value first}" \
  --repo 6529-Collections/6529seize-backend
```

(`_STAGING` for staging.) `OPENAPI_UNLISTED_RESPONSE_KEYS` has no repository
variable: a deploy keeps the live environment, so the value stays until
someone sets it back to `on` the same way.

To lower response sampling only, use the same steps with
`key=OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE` and `value=0`.
