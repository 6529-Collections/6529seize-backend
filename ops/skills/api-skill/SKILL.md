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
   - A model can share its name with a generated operation type: the model `AcceptActionRequest` and `acceptAction`'s request type `AcceptActionRequest`. Then `operations.ts` imports the model as `<Model>Model` (`AcceptActionRequestModel`), and the operation type keeps its name. Generation fails if that alias is taken as well.
   - The alias is local to `operations.ts`. A handler that imports both gives one of them another name itself: `import { AcceptActionRequest as AcceptActionRequestModel } from '@/api/generated/models/AcceptActionRequest'`.
5. Do not add duplicate manual `.routes.ts` wiring or app wiring for generated endpoints. The generated router is already mounted in `src/api-serverless/src/api-routes.ts`.
6. If the generator rejects a needed route shape, extend `src/api-serverless/generate-openapi-routes.ts` when that is in scope; otherwise stop and ask: the route coverage test (`src/api-serverless/src/api-routes.test.ts`) fails on any new hand-wired route.

`src/api-serverless/generate-openapi-routes.ts` is the source of truth for generated-route constraints. Before relying on a detailed constraint below, verify it against that generator if the route shape or middleware behavior is unusual. Generated routes currently support:

- parameters with `in: path` or `in: query`; all other parameter locations are rejected
- no `requestBody`, which generates a request body type of `never`
- `requestBody.content.application/json.schema.$ref` request bodies; other request body shapes are rejected
- responses from the operation's one documented 2xx response (a `200` unless [Success status](#success-status) says otherwise). A plain primitive below is `string`, `boolean`, `number` or `integer`, with no `enum`, `const` or `allOf`/`anyOf`/`oneOf`; it is typed as itself (`boolean`, `string[]`), with `| null` where `nullable`.
  - `application/json` with a `$ref` to a model, or an array whose `items` are a `$ref` (the model is imported).
  - `application/json` with an inline plain primitive or an inline array of them. Keep these inline: don't name a schema only for the generator. An inline `enum` or composed schema needs a named model.
  - `application/json` with an inline empty object: `type: object`, `additionalProperties: false`, no properties, and no other keys but `nullable`, `description`, `title` and `example`. It is typed `Record<string, never>`, with `| null` where `nullable`. Keep it inline too. Any other inline object needs a named model.
  - `application/json` with a `$ref` to a named plain primitive, or a named array of them: typed the same way, since it has no generated model. A `$ref` inside an array's `items` still imports its model.
  - `text/csv` with schema `type: string`, sent raw. It wins over an inline JSON primitive documented next to it.

## Success status

The route sends the documented `200`, as before. Without a `200`, it sends the operation's one documented 2xx, which must be `201`, `202` or `204`; several, none, or any other 2xx fails generation.

- `200`: as above; the route sends `200`. Another 2xx documented next to it stays the handler's to set itself (`req.res.status(202)`), as before.
- `201` or `202`: the same content as a `200`, including inline primitives and named primitives. The handler returns the body and the route sends it with that status once the handler returns, so a thrown error keeps its own status. The handler does not set a status itself. `text/csv` must be a `200`: a raw handler writes its own response, so generation fails.
- `204`: no `content` at all. The handler returns nothing (`void`) and the route sends `204` with no body. A `204` with any content (JSON, inline primitive, `text/csv`) fails generation.
- The response validator checks the body of that status. A `200` route generates exactly as before.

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

## Fixed Headers, Route Middleware And Custom Cache

For a route that sets a constant header, runs its own middleware or uses a
cache other than `cacheRequest()`. Each header and middleware runs at a stage:
`beforeAuth` (right after the contract check, so auth's 401 carries the
header too) or `afterAuth` (after auth and before the cache, so a cache hit
has passed it too). Within a stage, headers come first, then middleware in the
order listed. Reproduce where the hand-wired route does it today: a
router-level `router.use` header is `beforeAuth`, one set inside the handler is
`afterAuth`.

```yaml
x-6529-router:
  enabled: true
  auth: required
  headers:
    beforeAuth:
      Cache-Control: private, no-store
  middleware:
    afterAuth:
      - import: "@/api/subscriptions/require-subscriptions-admin"
        name: requireSubscriptionsAdmin
        args: ["Only Subscription Admins can fetch distribution overview"]
      - import: "@/api/nextgen/nextgen.middleware"
        name: validateCollectionId
  cache:
    middleware:
      import: "@/api/waves/wave-response-cache"
      name: anonymousWaveResponseCache
      args: []
  handler:
    import: "@/api/some-feature/get-something.handler"
    name: handleGetSomething
```

- `headers.<stage>` maps header names to constant strings (printable ASCII).
  Headers a constant cannot stand for are refused: `Set-Cookie`,
  `Content-Length`, `Content-Type`, `Content-Encoding`, `Transfer-Encoding`,
  `ETag`, `Vary`, `X-Cache`, `X-Request-Id` and `Access-Control-*`. A header
  set only on some responses (for example only on success) belongs to the
  handler, not here.
- `middleware.<stage>` lists `{ import, name, args }`. With `args` (even `[]`)
  the route runs `name(...args)`, a factory; without `args` it runs `name`
  itself as the middleware. Export it from a module other than a
  `*.routes.ts` file: importing a routes module would register its routes,
  so generation refuses it.
- `cache.middleware` (same shape) takes the place of `cacheRequest()`, after
  auth and the `afterAuth` middleware. It cannot be combined with
  `ttlSeconds`, `authDependent`, `methods` or `enabled: false`.
- `args` are JSON constants written into the route file as literals. The
  served spec is public and carries this block: nothing secret, nothing that
  depends on the environment.
- An operation without these keys generates exactly as before.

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
7. End a request with an error by throwing an `ApiCompliantException` such as `NotFoundException`; the body is `{ error }`. When moving a legacy route whose error body is something else (`{}`, the text `Not found`, `{ success: false, error }`), throw `ExactErrorResponseException(status, body)` from `@/exceptions` instead: it sends `res.status(status).send(body)`, so the response stays the same. Use it only to keep an existing body; new errors use `{ error }`.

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

- The operation documents exactly one 2xx, which can be any 2xx, `text/csv` included. This differs from a route that returns its result: a `200` next to another 2xx fails generation instead of winning. `<Op>Response` is its body: the JSON model, `string` for any other media type (which must be `type: string`), a union of both when it documents both, and `void` for a `204`. It is not wrapped in `ApiResponse`.
- The route sets no status, header or body. The handler sends the status it means (`res.status(201)`), so a raw route is not limited to `200`.
- Auth, cache, request validation and errors work as on every generated route. An error thrown before the response is sent reaches `customErrorMiddleware`, with the headers the handler already set (a `Retry-After` on a 503, for example). After the response is sent, an error goes the same way as on a hand-written route: the middleware cannot answer again and Express closes the connection.
- Response validation (`log` mode) checks the JSON body of the documented 2xx when the handler ends the response with it in one piece (`res.json`, `res.send`, `res.end`), sampled like a JSON route. CSV and other bodies, other statuses and bodies written with `res.write` are not checked.
- A CSV-only `200` (`text/csv` with `type: string`) is raw without the key, as before; declaring it generates the same route.

## Route Order

Express answers a request from the first route that matches it. Generated routes are registered with literal segments before parameters, so `/subscriptions/consolidation/coverage/{key}` comes before `/subscriptions/consolidation/{key}/airdrop-address`, and `coverage/airdrop-address` reaches coverage. A hand-wired route keeps the order of its `.routes.ts` file, and the generated router is mounted after all of them. When a route you move to `x-6529-router` shares requests with another, check which route answers them today and keep that answer:

```yaml
x-6529-router:
  enabled: true
  registerAfter:
    - getAirdropAddress
```

- `registerAfter` lists the operationIds this route is registered after. The route moves down to just after the last route it names; every other route keeps its place. Without it, the order is unchanged.
- Generation fails when an id is not in the spec, names a hand-wired operation (it orders generated routes only) or the route itself, appears twice, when no request matches both routes (a different method or path shape: the order changes nothing), or when the declarations form a cycle. It also fails when a hand-wired or disabled operation declares `registerAfter`: add the key in the change that moves the route.
- Pin each shared request and the route that answers it today in `OVERLAP_WINNERS` (`src/api-serverless/src/api-routes.test.ts`). The test resolves the paths through the whole `/api` router, hand-wired and generated routes together, so it holds before and after the move.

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
