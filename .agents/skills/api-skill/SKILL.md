---
name: api-skill
description: Build or modify API endpoints in this repository by driving API contracts from src/api-serverless/openapi.yaml, regenerating generated models/routes, implementing thin handlers or legacy manual routes, and wiring validation/auth/timing correctly. Use when creating new API endpoints, changing API request or response models, adding generated x-6529-router operations, or updating API route behavior.
---

# API Development

Use this workflow for API contract, route, handler, and generated-model changes.

## Workflow

1. Update `src/api-serverless/openapi.yaml` first for every public request or response shape change.
2. Name new API schemas with an `Api` prefix and use generated models from `@/api/generated/models/...`.
3. Prefer generated route wiring for new endpoints. Add `x-6529-router` to the OpenAPI operation. If the generator cannot support the route shape, extend the generator or stop and ask: the route coverage test fails on any new hand-wired `/api` route:
   ```yaml
   x-6529-router:
     enabled: true
     auth: optional # optional | required | none
     cache: true # optional; emits cacheRequest()
     handler:
       import: "@/api/some-feature/get-something.handler"
       name: handleGetSomething
   ```
4. After editing OpenAPI, run the composite generator from `src/api-serverless`:
   ```bash
   6529 run generate:openapi
   ```
   `6529 run generate:openapi` runs `restructure-openapi` and then `generate`.
   The `generate` stage refreshes models plus generated routes and operation
   types under `src/api-serverless/src/generated`.
5. Propagate every `src/api-serverless/openapi.yaml` change to
   `6529seize-frontend` in the same task, even when no frontend call site
   changes. Direct copy is valid only from the task's backend worktree on the
   backend feature branch containing the final spec:
   ```bash
   cp <backend_worktree>/src/api-serverless/openapi.yaml openapi.yaml
   6529 run generate
   6529 run api-docs:check
   ```
   If that backend worktree is unavailable, commit and push the final spec, then
   run `bash scripts/refresh-api.sh <backend_feature_branch>` from the frontend
   worktree before `6529 run generate`. Pass the exact backend feature branch
   containing the OpenAPI change, never the frontend branch. Never omit the
   argument for unmerged feature work: omission defaults to backend `main`.
   Commit frontend `openapi.yaml` and `generated/` changes.
   `6529 run api-docs:check` checks the frontend's API docs site
   (`standalone/api-docs/`), which is built from that copy of the contract.
   Fix every problem it prints and review each guide it lists, following the
   frontend's `ops/skills/api-docs/SKILL.md`, and commit those docs changes
   with the contract. Do not report the backend task complete while this sync
   is missing; report inability to complete it as an explicit blocker.
6. Treat `src/api-serverless/src/generated` as generated-only; never edit it
   manually.
7. Implement handler/service logic after generated types exist, then verify the
   contract matches OpenAPI.

## Generated Routes

1. Add or update the OpenAPI operation with `operationId`, params, request/response schemas, and `x-6529-router`.
2. It is OK if the handler file does not exist yet. `6529 run generate` writes the configured handler import/name into generated code; TypeScript fails until the handler is implemented.
3. Implement the handler at the exact `x-6529-router.handler.import` path and export the exact configured `name`.
4. Import generated operation request/query/path/body/response types from `@/api/generated/routes/operations` and generated models from `@/api/generated/models/...`.
5. Do not add duplicate manual `.routes.ts` wiring or app wiring for generated endpoints. The generated router is already mounted in `src/api-serverless/src/api-routes.ts`.
6. If the generator rejects a needed route shape, extend `src/api-serverless/generate-openapi-routes.ts` when that is in scope; otherwise stop and ask: the route coverage test (`src/api-serverless/src/api-routes.test.ts`) fails on any new hand-wired route.

`src/api-serverless/generate-openapi-routes.ts` is the source of truth for generated-route constraints. Before relying on a detailed constraint below, verify it against that generator if the route shape or middleware behavior is unusual. Generated routes currently support:

- parameters with `in: path` or `in: query`; all other parameter locations are rejected
- no `requestBody`, which generates a request body type of `never`
- `requestBody.content.application/json.schema.$ref` request bodies; other request body shapes are rejected
- responses from the `200` response only. A plain primitive below is `string`, `boolean`, `number` or `integer`, with no `enum`, `const` or `allOf`/`anyOf`/`oneOf`; it is typed as itself (`boolean`, `string[]`), with `| null` where `nullable`.
  - `application/json` with a `$ref` to a model, or an array whose `items` are a `$ref` (the model is imported).
  - `application/json` with an inline plain primitive or an inline array of them. Keep these inline: don't name a schema only for the generator. An inline `enum`, object or composed schema needs a named model.
  - `application/json` with a `$ref` to a named plain primitive, or a named array of them: typed the same way, since it has no generated model. A `$ref` inside an array's `items` still imports its model.
  - `text/csv` with schema `type: string`, sent raw. It wins over an inline JSON primitive documented next to it.

## Middleware Options

Use `x-6529-router.auth` for auth middleware and `x-6529-router.cache` for request caching:

```yaml
x-6529-router:
  enabled: true
  auth: required
  cache:
    ttlSeconds: 900
    authDependent: true
  handler:
    import: "@/api/some-feature/get-something.handler"
    name: handleGetSomething
```

- `cache: true` emits `cacheRequest()`.
- `cache.ttlSeconds` emits `cacheRequest({ ttl: Time.seconds(value) })`.
- `cache.authDependent: true` includes the authenticated/anonymous identity in the cache key.
- Auth-dependent keys use the verified `req.user` wallet and proxy role, not
  the Authorization header. Run authentication before caching so rejected or
  expired credentials use the anonymous entry; token refreshes for the same
  wallet and role share an entry.
- Use `cache.methods` when a generated route should cache non-GET methods.
- `cacheRequest()` answers from Redis before the handler runs. Never leave an
  authorization check (admin, ownership, proxy) inside a cached handler: run it
  as middleware before `cacheRequest()` (for example
  `requireSubscriptionsAdmin()` after `needsAuthenticatedUser()`), and set
  `authDependent: true` whenever the response varies by viewer.

## Handler Rules

1. For new generated endpoints, implement a thin handler file such as `src/api-serverless/src/<feature>/<operation>.handler.ts`.
2. Use generated operation types in the handler signature:
   ```typescript
   import { ApiSomething } from "@/api/generated/models/ApiSomething";
   import { GetSomethingRequest } from "@/api/generated/routes/operations";

   export async function handleGetSomething(
     req: GetSomethingRequest
   ): Promise<ApiSomething> {
     // validate input, call service, return generated response shape
   }
   ```
3. Validate route input with Joi using `getValidatedByJoiOrThrow` or `getValidatedByJoi`.
4. Keep handlers thin: validate input, prepare request context, call services, and return generated response shapes.
5. Never mark routes as cached unless explicitly instructed or an existing equivalent route is already cached for the same semantics.
6. Manual `.routes.ts` files are legacy only; do not add routes to them.

## Raw Responses

Use `x-6529-router.responseMode: raw` only when the handler must write the response itself: JSON or CSV chosen by the query, a header that depends on the request (`Set-Cookie`, or `Retry-After` before an error), a status the handler picks, or a body written with `res.end`. Every other route returns its result from a `(req)` handler.

```yaml
x-6529-router:
  enabled: true
  auth: none
  responseMode: raw
  handler:
    import: "@/api/gas/gas.handlers"
    name: handleGetCollectionGas
```

```typescript
export async function handleGetCollectionGas(
  req: GetCollectionGasRequest,
  res: Response<GetCollectionGasResponse>
): Promise<void> {
  // send the status, headers and body on res
}
```

- The operation documents exactly one 2xx. `<Op>Response` is its body: the JSON model, `string` for any other media type (which must be `type: string`), a union of both when it documents both, and `void` for a `204`. It is not wrapped in `ApiResponse`.
- The route sets no status, header or body. The handler sends the status it means (`res.status(201)`), so a raw route is not limited to `200`.
- Auth, cache, request validation and errors work as on every generated route. An error thrown before the response is sent reaches `customErrorMiddleware`, with the headers the handler already set (a `Retry-After` on a 503, for example). After the response is sent, an error goes the same way as on a hand-written route: the middleware cannot answer again and Express closes the connection.
- Response validation (`log` mode) checks the JSON body of the documented 2xx when the handler ends the response with it in one piece (`res.json`, `res.send`, `res.end`), sampled like a JSON route. CSV and other bodies, other statuses and bodies written with `res.write` are not checked.
- A CSV-only `200` (`text/csv` with `type: string`) is raw without the key, as before; declaring it generates the same route.

## Auth And Context

1. Set `x-6529-router.auth: required` when authentication is required; generated routing uses `needsAuthenticatedUser()`.
2. Set `x-6529-router.auth: optional` when authentication is optional; generated routing uses `maybeAuthenticatedUser()`.
3. Use `getAuthenticationContext(req)` after auth middleware when auth context is needed.
4. Initialize `const timer = Timer.getFromRequest(req);` when downstream work should be timed.
5. Pass `timer` or a `RequestContext` to downstream service/repository calls when those APIs expect it.

## Validation

- [ ] Updated `src/api-serverless/openapi.yaml` first.
- [ ] All new schemas/models in OpenAPI start with `Api`.
- [ ] Added `x-6529-router.enabled: true` for new generated endpoints.
- [ ] Added `x-6529-router.cache` only when request caching is required.
- [ ] Declared the final handler import/name in `x-6529-router.handler`.
- [ ] Ran `cd src/api-serverless && 6529 run generate:openapi`.
- [ ] Did not manually edit `src/api-serverless/src/generated/*`.
- [ ] Copied the final backend OpenAPI contract to frontend `openapi.yaml`.
- [ ] Ran frontend `6529 run generate` and committed frontend `generated/`
      changes.
- [ ] Ran frontend `6529 run api-docs:check`, fixed every problem it printed,
      reviewed each guide it listed (frontend `ops/skills/api-docs/SKILL.md`)
      and committed the docs changes with the contract.
- [ ] Used generated operation types and generated models.
- [ ] Added Joi validation.
- [ ] Set auth correctly.
- [ ] Used `getAuthenticationContext(req)` where needed.
- [ ] Kept handler logic light and service-driven.
- [ ] Avoided duplicate manual route/app wiring for generated endpoints.
- [ ] Verified route behavior matches `openapi.yaml`.
