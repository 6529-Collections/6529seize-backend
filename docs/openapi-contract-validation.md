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
with the routes. The validator modules
(`src/generated/routes/openapi-{request,response}-validators.js`, about 5 MB)
are not: Ajv numbers its shared functions by position, so any spec change
would rewrite most of them. `6529 run generate` writes them (gitignored), and
`6529 run build` runs it first (`prebuild`), so every bundle is built from the
spec it ships with. esbuild fails the build if they are missing. A spec the
generator cannot convert (an unknown keyword or format, an unsupported
parameter `$ref`) fails the PR checks, which run the same `6529 run generate`.

In `log` mode they are loaded on a container's first request to a generated
route; with validation off they are never loaded and no validator code runs.
Each container then logs one line:

- `openapi_validators_loaded` (info) with the number of operations and of
  request and response validators;
- `openapi_validators_unavailable` (warning) with the error name and code if
  the modules cannot be loaded. Nothing else is then attached or reported in
  that container (no drift, status or size reports), and requests are served
  exactly as with `off`.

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

`OPENAPI_REQUEST_VALIDATION=off` (or missing) is the master switch: nothing is
validated and the request path is exactly as before. In `log` mode each
operation's first `200` response per container is validated, then a sampled
share of the rest.

The deploy workflow sets these from the repository variables
`OPENAPI_REQUEST_VALIDATION_{PROD,STAGING}` and
`OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE_{PROD,STAGING}`. An empty or unset
variable keeps the live Lambda value (or the default for a missing key). An
invalid value fails the deploy before anything is uploaded.

## Outcomes

| Outcome                            | Meaning                                          | Reported as      |
| ---------------------------------- | ------------------------------------------------ | ---------------- |
| `request_invalid_accepted`         | spec rejects, API answered < 400                 | EMF, log, Sentry |
| `request_invalid_server_error`     | spec rejects, API answered 5xx                   | EMF, log, Sentry |
| `request_valid_rejected`           | spec accepts, Joi rejected with 400              | EMF, log, Sentry |
| `response_mismatch`                | 200 body does not match the spec                 | EMF, log, Sentry |
| `request_invalid_rejected`         | junk the API also rejected                       | log              |
| `request_valid_rejected_permanent` | Joi `custom`/`xor`-style rules OpenAPI can't say | log              |
| `request_valid_rejected_business`  | 400 without a Joi rejection (business rule)      | log              |
| `skipped_size`                     | response over the size cap                       | EMF, log         |

EMF lines use namespace `6529/Api`, metric `OpenApiContractDrift`, dimensions
`Direction` and `Outcome`; the operation, route and path are extra fields for
Logs Insights. Logs and Sentry issues are deduplicated per container for 10
minutes per operation, outcome, keyword and path; EMF counts every occurrence.
Sentry issues are warnings fingerprinted by operation, direction, outcome,
keyword and path, named by the route template, with request data removed.

No request or response value is reported anywhere: paths use spec property
names, `*` for array indices and `<key>` for anything else, and messages are
built only from the spec.

Joi rules that OpenAPI cannot express can be marked log-only per operation,
type and path in `REVIEWED_JOI_RULES`
(`src/api-serverless/src/openapi-validation/openapi-joi-rules.ts`).

## Turning it off (kill switch)

Change only `OPENAPI_REQUEST_VALIDATION` on the live function, conditional on
the revision you read. The environment holds secrets: keep it in a private
temporary file and never print it.

```bash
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
jq '{Variables: (.Variables + {OPENAPI_REQUEST_VALIDATION: "off"})}' \
  "$workdir/current.json" > "$workdir/next.json"
aws lambda update-function-configuration --function-name seizeAPI \
  --profile "$profile" --region "$region" --revision-id "$revision" \
  --environment "file://$workdir/next.json" \
  --query 'LastUpdateStatus' --output text
aws lambda wait function-updated-v2 --function-name seizeAPI \
  --profile "$profile" --region "$region"
```

If the update fails with `PreconditionFailedException`, someone else changed
the function: run the commands again. Then make it stick for later deploys:

```bash
gh variable set OPENAPI_REQUEST_VALIDATION_PROD --body off --repo 6529-Collections/6529seize-backend
```

(`OPENAPI_REQUEST_VALIDATION_STAGING` for staging.) To lower response
sampling only, use the same steps with
`OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE: "0"`.
