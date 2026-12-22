# Phase 0 permanent GET contract locks

These three files mirror the accepted Phase 0 evidence in
`6529seize-frontend/ops/roadmap/waves-multi-competition/phase-0/baseline`.
Backend CI reads these local copies. Update them only through a separately
accepted compatibility decision.

- OpenAPI snapshot: 183 permanent GET operations and their reachable schemas.
- Runtime route manifest: 288 retained GET route shapes.
- Representative fixtures: synthetic legacy/native mapping, pagination, and
  masked-error cases.

## Accepted retirements

The Simple Release Bus V1 removal in backend PR #1831 retired four
authenticated operational GET routes.

- `/deploy/release-bus/controls`
- `/deploy/release-candidates`
- `/deploy/release-trains`
- `/deploy/release-trains/:id`

[Backend PR #2625](https://github.com/6529-Collections/6529seize-backend/pull/2625)
approves removal of eight operational GET records from the retained inventory.
Three of those records were for routes already retired in
[backend PR #1965](https://github.com/6529-Collections/6529seize-backend/pull/1965).
The source revision identifies the original Phase 0 capture. The counts reflect
the amended inventory.

The census also excludes seven other retired GET routes.

- `/oracle/prenodes` (backend PR #2487)
- `/rpc/test` (RPC proxy restriction)
- `/api/groups_im_eligible_for` (backend PR #2626)
- `/api/wave/:id/undiscovered-drop` (the undocumented Quick Vote alias)
- `/api/delegations/minting/:wallet` (the former profile Mints tab lookup)
- `/api/profile-subclassifications` (the standalone profile subtype catalog)
- `/api/ratings/snapshots` (the ratings snapshot listing)

The NextGen retirement removes four legacy GET routes.

- `/api/nextgen/allowlist_phases`
- `/api/nextgen/collections/:id/tokens/:token`
- `/api/nextgen/proofs`
- `/api/nextgen/tokens/:id/transactions`

The profile REP category-raters retirement removes
`/api/profiles/:identity/rep/ratings/received/category-raters`. Profile REP
category details use the paginated contributors endpoint.

The unified `/api/meme-labs` endpoint serves Meme Lab cards. The former
`/api/nfts_memelab` and `/api/memelab_lite` routes are retired.

Meme Lab clients fetch extended stats using `/api/meme-labs?include_stats=true`.
The former `/api/lab_extended_data` route is retired.

The former wallet TDH listing `/api/tdh/gradients` is retired.
`/api/nfts/gradients` continues to provide per-token TDH.

The standalone wallet TDH route `/api/tdh/wallet/:wallet` is retired.
Use `/api/tdh/consolidation/:identity` for standalone wallets and groups.

The public wave aliases `/api/public/waves` and `/api/public/waves/:id` are
retired. The corresponding anonymous reads are `/api/waves` and `/api/waves/:id`.

The runtime census starts with the 288 route shapes in the accepted baseline.
It excludes each recorded retirement and verifies the remaining declarations.

## Accepted Alchemy search retirement

The address-only migration in backend PR #1974 retires the deprecated Alchemy
collection-name search. `/alchemy-proxy/collections` remains mounted but returns
an uncached HTTP 410 with the legacy `{ error }` payload. The runtime census
accepts only this route's cache change; its mount/auth checks and all other
routes remain enforced. The immutable baseline files are unchanged. The Alchemy
route tests cover the terminal error and absence of upstream/cache middleware.

## Accepted xTDH read retirement

xTDH is retired (December 2026). Four xTDH reads that the web app no longer
calls stay mounted and in the OpenAPI spec, deprecated. They refuse every
request with HTTP 423 and code `XTDH_DISABLED` (`ApiXTdhDisabledError`),
before authentication.

- `/api/xtdh/stats`
- `/api/xtdh/grants/:id/tokens`
- `/api/xtdh/tokens/:contract/:token/contributors`
- `/api/xtdh/grantees`

The OpenAPI compatibility test accepts only this for the four operations: the
same `operationId`, `deprecated: true`, the same path parameters and a 423
response as the only response. Their response schemas stay in the spec and
stay checked. The runtime census still checks that the four routes are
mounted, and accepts the global stats route's change from cached to uncached.
The immutable baseline files are unchanged. The xTDH read route tests cover
the 423 answer and that neither authentication nor a service runs.

The five other xTDH reads (`/api/xtdh/stats/:identity`, `/api/xtdh/grants`,
`/api/xtdh/grants/:id`, `/api/xtdh/collections`, `/api/xtdh/tokens`) are still
served and still checked against their baseline contract. The spec marks them
deprecated.

## Accepted additive enum extensions

The subscription coverage notification contract adds the
`SUBSCRIPTION_COVERAGE` value to `ApiNotificationCause`. This exact additive
extension is accepted so both notification API versions can expose the new
first-class system notification. The immutable Phase 0 snapshot remains
unchanged, and the compatibility test permits no other enum additions.

The same accepted extension makes `related_identity` nullable in both
notification response versions. Subscription coverage is an actorless system
notification, so fabricating a related profile would be misleading. No other
reference or nullability change is permitted by the compatibility test.

## Accepted settings retirement

The obsolete `ApiSeizeSettings.all_drops_notifications_subscribers_limit`
field is retired by the accepted all-message notification limit removal. The
immutable Phase 0 snapshot remains unchanged, and the compatibility test
permits no other settings-field removal.
