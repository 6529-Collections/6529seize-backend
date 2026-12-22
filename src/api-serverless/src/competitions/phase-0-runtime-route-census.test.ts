import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';

type ManifestRoute = {
  readonly path: string;
  readonly auth: 'none' | 'optional' | 'required';
  readonly cache: 'cached' | 'uncached';
  readonly source: string;
  readonly operation_id: string | null;
};

type GetCall = {
  readonly line: number;
  readonly paths: readonly string[];
  readonly auth: ManifestRoute['auth'] | 'unknown';
  readonly cache: ManifestRoute['cache'] | null;
};

const RETIRED_NEXTGEN_GET_ROUTES = [
  '/api/nextgen/allowlist_phases',
  '/api/nextgen/collections/:id/tokens/:token',
  '/api/nextgen/proofs',
  '/api/nextgen/tokens/:id/transactions'
];

const RETIRED_PROFILE_CATEGORY_RATERS_PATH =
  '/ratings/received/category-raters';
const RETIRED_MEME_LAB_LITE_PATH = '/api/memelab_lite';
const RETIRED_MEME_LAB_NFTS_PATH = '/api/nfts_memelab';
const RETIRED_MEME_LAB_STATS_PATH = '/api/lab_extended_data';
const RETIRED_RATINGS_SNAPSHOTS_PATH = '/api/ratings/snapshots';
const RETIRED_GRADIENT_WALLET_TDH_PATH = '/api/tdh/gradients';
const RETIRED_WALLET_TDH_ROUTE = '/wallet/:wallet';

const RETIRED_GET_ROUTES = new Set([
  '/api/boosted-drops',
  '/api/curated-profile-wave-drops',
  '/api/drops/:drop_id/boosts',
  '/api/delegations/minting/:wallet',
  '/api/groups_im_eligible_for',
  RETIRED_MEME_LAB_LITE_PATH,
  RETIRED_MEME_LAB_NFTS_PATH,
  RETIRED_MEME_LAB_STATS_PATH,
  '/api/profile-subclassifications',
  `/api/profiles/:identity/rep${RETIRED_PROFILE_CATEGORY_RATERS_PATH}`,
  '/api/public/waves',
  '/api/public/waves/:id',
  RETIRED_RATINGS_SNAPSHOTS_PATH,
  ...RETIRED_NEXTGEN_GET_ROUTES,
  '/deploy/release-bus/controls',
  '/deploy/release-candidates',
  '/deploy/release-trains',
  '/deploy/release-trains/:id',
  '/oracle/prenodes',
  '/rpc/test',
  RETIRED_GRADIENT_WALLET_TDH_PATH,
  `/api/tdh${RETIRED_WALLET_TDH_ROUTE}`,
  '/api/wave/:id/undiscovered-drop'
]);

const HAND_WRITTEN_ROUTE_SOURCE_LINE_DRIFT = 250;
const APP_SOURCE = 'src/api-serverless/src/app.ts';
// registerApiRoutes() wires every /api route that app.ts used to declare.
const API_ROUTES_SOURCE = 'src/api-serverless/src/api-routes.ts';
const GENERATED_ROUTE_SOURCE =
  'src/api-serverless/src/generated/routes/openapi-generated.routes.ts';
// Has no routes left: the wave writes, GET /waves/:id and its logs moved to
// generated routes.
const WAVES_ROUTE_SOURCE = 'src/api-serverless/src/waves/waves.routes.ts';
// Keeps the admin allowlists read far from its baseline line since the other
// subscription reads moved to generated routes; matched by mounted path instead.
const SUBSCRIPTIONS_ROUTE_SOURCE =
  'src/api-serverless/src/subscriptions/api.subscriptions.routes.ts';
// Keeps the NextGen reads not yet generated, far from their baseline lines
// since ten reads moved to generated routes; matched by mounted path instead.
const NEXTGEN_ROUTE_SOURCE = 'src/api-serverless/src/nextgen/nextgen.routes.ts';

const ROUTER_PREFIXES_BY_SOURCE = new Map([
  [
    APP_SOURCE,
    new Map([
      ['apiRouter', '/api'],
      ['rootRouter', '']
    ])
  ],
  [API_ROUTES_SOURCE, new Map([['apiRouter', '/api']])],
  [GENERATED_ROUTE_SOURCE, new Map([['router', '/api']])],
  [WAVES_ROUTE_SOURCE, new Map([['router', '/api/waves']])],
  [SUBSCRIPTIONS_ROUTE_SOURCE, new Map([['router', '/api/subscriptions']])],
  [NEXTGEN_ROUTE_SOURCE, new Map([['router', '/api/nextgen']])]
]);

// The address-only Alchemy migration retains this route as an uncached 410.
// Keep checking its mount/auth and every other baseline cache expectation.
// GET /api/waves/:id shares anonymous responses for 15 s (#2340).
// xTDH is retired: the global xTDH stats stay mounted as an uncached 423
// XTDH_DISABLED. The three other retired xTDH reads were never cached.
const ACCEPTED_ROUTE_CACHE_CHANGES = new Map<string, ManifestRoute['cache']>([
  ['/alchemy-proxy/collections', 'uncached'],
  ['/api/waves/:id', 'cached'],
  ['/api/xtdh/stats', 'uncached']
]);

// Optional authentication keeps anonymous callers working; it lets members
// list followers of waves they can read.
const ACCEPTED_ROUTE_AUTH_CHANGES = new Map<string, ManifestRoute['auth']>([
  ['/api/identity-subscriptions/incoming/:target_type/:target_id', 'optional']
]);

// The generated router names a path parameter as the spec does. The
// parameters are positional, so the route still matches the same URLs.
const ACCEPTED_ROUTE_PARAMETER_RENAMES = new Map<string, string>([
  ['/api/proxies/:proxy_id', '/api/proxies/:proxyId'],
  ['/api/waves/:wave_id/outcomes', '/api/waves/:waveId/outcomes'],
  [
    '/api/waves/:wave_id/outcomes/:index/distribution',
    '/api/waves/:waveId/outcomes/:outcomeIndex/distribution'
  ],
  ['/api/waves/:wave_id/search', '/api/waves/:waveId/search'],
  ['/api/drops/:drop_id/curations', '/api/drops/:dropId/curations'],
  // Retired on 4 December 2026, restored as a generated route on 17 December.
  ['/api/drops/:drop_id', '/api/drops/:dropId'],
  [
    '/api/groups/:group_id/identity_groups/:identity_group_id',
    '/api/groups/:id/identity_groups/:identity_group_id'
  ],
  [
    '/api/profiles/:identity/cic/statements/:statementId',
    '/api/profiles/:identity/cic/statements/:statement_id'
  ],
  // The optional root became two generated routes, without it and with it;
  // the census follows the one with it, the overlap test pins both.
  [
    '/api/nextgen/:collection_id/allowlist_merkle/:merkle_root?',
    '/api/nextgen/:collection_id/allowlist_merkle/:merkle_root'
  ]
]);

const ACCEPTED_ROUTE_SOURCE_MOVES = new Map<string, string>([
  [
    '/api/identity-subscriptions/incoming/:target_type/:target_id',
    GENERATED_ROUTE_SOURCE
  ],
  ['/api/identity-subscriptions/outgoing/:target_type', GENERATED_ROUTE_SOURCE],
  ['/api/nfts', GENERATED_ROUTE_SOURCE],
  ['/api/memes_extended_data', GENERATED_ROUTE_SOURCE],
  ['/api/memelab/artists_names', GENERATED_ROUTE_SOURCE],
  ['/api/memes/artists_names', GENERATED_ROUTE_SOURCE],
  ['/api/memes_latest', GENERATED_ROUTE_SOURCE],
  ['/api/memes_lite', GENERATED_ROUTE_SOURCE],
  ['/api/new_memes_seasons', GENERATED_ROUTE_SOURCE],
  ['/api/nft_history/:contract/:nft_id', GENERATED_ROUTE_SOURCE],
  ['/api/nfts/:contract/media', GENERATED_ROUTE_SOURCE],
  ['/api/nfts/gradients', GENERATED_ROUTE_SOURCE],
  ['/api/nfts_search', GENERATED_ROUTE_SOURCE],
  ['/api/nft-link', GENERATED_ROUTE_SOURCE],
  ['/api/rep/categories', GENERATED_ROUTE_SOURCE],
  ['/api/rep/categories/availability', GENERATED_ROUTE_SOURCE],
  ['/api/rep/categories/top', GENERATED_ROUTE_SOURCE],
  ['/api/ratings/credit', GENERATED_ROUTE_SOURCE],
  ['/api/proxies/:proxy_id', GENERATED_ROUTE_SOURCE],
  ['/api/groups', GENERATED_ROUTE_SOURCE],
  ['/api/drop-media/uploads/:media_upload_id', GENERATED_ROUTE_SOURCE],
  ['/api/groups/:group_id', GENERATED_ROUTE_SOURCE],
  ['/api/blocks', GENERATED_ROUTE_SOURCE],
  ['/api/consolidated_uploads', GENERATED_ROUTE_SOURCE],
  ['/api/consolidations', GENERATED_ROUTE_SOURCE],
  ['/api/consolidations/:wallet', GENERATED_ROUTE_SOURCE],
  ['/api/owners-balances', GENERATED_ROUTE_SOURCE],
  [
    '/api/owners-balances/consolidation/:consolidation_key',
    GENERATED_ROUTE_SOURCE
  ],
  [
    '/api/owners-balances/consolidation/:consolidation_key/memes',
    GENERATED_ROUTE_SOURCE
  ],
  ['/api/owners-balances/wallet/:wallet', GENERATED_ROUTE_SOURCE],
  ['/api/owners-balances/wallet/:wallet/memes', GENERATED_ROUTE_SOURCE],
  ['/api/collected-stats/:identityKey', GENERATED_ROUTE_SOURCE],
  ['/api/community-members', GENERATED_ROUTE_SOURCE],
  ['/api/community-members/top', GENERATED_ROUTE_SOURCE],
  ['/api/community-metrics', GENERATED_ROUTE_SOURCE],
  ['/api/community-metrics/mints', GENERATED_ROUTE_SOURCE],
  ['/api/community-metrics/series', GENERATED_ROUTE_SOURCE],
  ['/api/delegations', GENERATED_ROUTE_SOURCE],
  ['/api/delegations/:wallet', GENERATED_ROUTE_SOURCE],
  ['/api/memes-mint-stats', GENERATED_ROUTE_SOURCE],
  ['/api/memes-mint-stats/:id', GENERATED_ROUTE_SOURCE],
  ['/api/memes-mint-stats/total', GENERATED_ROUTE_SOURCE],
  ['/api/memes-mint-stats/yearly', GENERATED_ROUTE_SOURCE],
  ['/api/nft-owners', GENERATED_ROUTE_SOURCE],
  ['/api/nft-owners/consolidation/:consolidation_key', GENERATED_ROUTE_SOURCE],
  ['/api/wave-media/prep', GENERATED_ROUTE_SOURCE],
  ['/api/wave-media/multipart-upload', GENERATED_ROUTE_SOURCE],
  ['/api/wave-media/multipart-upload/part', GENERATED_ROUTE_SOURCE],
  ['/api/wave-media/multipart-upload/completion', GENERATED_ROUTE_SOURCE],
  ['/api/drop-media/prep', GENERATED_ROUTE_SOURCE],
  ['/api/drop-media/multipart-upload', GENERATED_ROUTE_SOURCE],
  ['/api/drop-media/multipart-upload/part', GENERATED_ROUTE_SOURCE],
  ['/api/drop-media/multipart-upload/completion', GENERATED_ROUTE_SOURCE],
  [
    '/api/tdh-editions/consolidation/:consolidation_key',
    GENERATED_ROUTE_SOURCE
  ],
  ['/api/tdh-editions/identity/:identity', GENERATED_ROUTE_SOURCE],
  ['/api/tdh-editions/wallet/:wallet', GENERATED_ROUTE_SOURCE],
  ['/api/policies/eula-consent/:deviceId', GENERATED_ROUTE_SOURCE],
  ['/api/profile-logs', GENERATED_ROUTE_SOURCE],
  ['/api/recent_tdh_history/:consolidation_key', GENERATED_ROUTE_SOURCE],
  ['/api/rememes_uploads', GENERATED_ROUTE_SOURCE],
  ['/api/settings', GENERATED_ROUTE_SOURCE],
  ['/api/tdh_global_history', GENERATED_ROUTE_SOURCE],
  ['/api/transactions', GENERATED_ROUTE_SOURCE],
  ['/api/transactions_memelab', GENERATED_ROUTE_SOURCE],
  ['/api/uploads', GENERATED_ROUTE_SOURCE],
  ['/api/waves/:id/subwaves', GENERATED_ROUTE_SOURCE],
  ['/api/waves/:id/curations/:curation_id/drops', GENERATED_ROUTE_SOURCE],
  ['/api/waves/:id/decisions', GENERATED_ROUTE_SOURCE],
  ['/api/waves/:id/leaderboard', GENERATED_ROUTE_SOURCE],
  ['/api/waves/:id/rep/categories', GENERATED_ROUTE_SOURCE],
  [
    '/api/waves/:id/rep/categories/:category/contributors',
    GENERATED_ROUTE_SOURCE
  ],
  ['/api/waves/:id/rep/overview', GENERATED_ROUTE_SOURCE],
  ['/api/waves/:id/rep/rating', GENERATED_ROUTE_SOURCE],
  ['/api/waves/:id/rep/ratings/by-rater', GENERATED_ROUTE_SOURCE],
  ['/api/waves/:wave_id/outcomes', GENERATED_ROUTE_SOURCE],
  ['/api/waves/:wave_id/outcomes/:index/distribution', GENERATED_ROUTE_SOURCE],
  ['/api/waves/:wave_id/search', GENERATED_ROUTE_SOURCE],
  ['/api/waves', GENERATED_ROUTE_SOURCE],
  ['/api/waves/:id/voters', GENERATED_ROUTE_SOURCE],
  ['/api/drops/:drop_id/curations', GENERATED_ROUTE_SOURCE],
  ['/api/drops/:drop_id', GENERATED_ROUTE_SOURCE],
  ['/api/waves/:id/drops', GENERATED_ROUTE_SOURCE],
  [
    '/api/groups/:group_id/identity_groups/:identity_group_id',
    GENERATED_ROUTE_SOURCE
  ],
  ['/api/waves/:id/curations', GENERATED_ROUTE_SOURCE],
  ['/api/drops', GENERATED_ROUTE_SOURCE],
  ['/api/identities', GENERATED_ROUTE_SOURCE],
  ['/api/identities/:id/activity', GENERATED_ROUTE_SOURCE],
  ['/api/identities/:id/mute', GENERATED_ROUTE_SOURCE],
  ['/api/identities/:id/subscriptions', GENERATED_ROUTE_SOURCE],
  ['/api/identities/by-wallet/:wallet', GENERATED_ROUTE_SOURCE],
  ['/api/identities/:identity_key', GENERATED_ROUTE_SOURCE],
  ['/api/notifications/wave-subscription/:wave_id', GENERATED_ROUTE_SOURCE],
  ['/api/distribution_photos/:contract/:nft_id', GENERATED_ROUTE_SOURCE],
  // Wave 4 reads, PR A.
  [
    '/api/aggregated-activity/consolidation/:consolidation_key',
    GENERATED_ROUTE_SOURCE
  ],
  [
    '/api/aggregated-activity/consolidation/:consolidation_key/memes',
    GENERATED_ROUTE_SOURCE
  ],
  ['/api/aggregated-activity/wallet/:wallet', GENERATED_ROUTE_SOURCE],
  ['/api/aggregated-activity/wallet/:wallet/memes', GENERATED_ROUTE_SOURCE],
  [
    '/api/profiles/:identity/cic/statements/:statementId',
    GENERATED_ROUTE_SOURCE
  ],
  ['/api/profiles/:identity/collected', GENERATED_ROUTE_SOURCE],
  ['/api/profiles/:identity/proxies', GENERATED_ROUTE_SOURCE],
  ['/api/profiles/:identity/proxies/granted', GENERATED_ROUTE_SOURCE],
  ['/api/profiles/:identity/proxies/received', GENERATED_ROUTE_SOURCE],
  ['/api/profiles/:identity/wave', GENERATED_ROUTE_SOURCE],
  ['/api/royalties/uploads', GENERATED_ROUTE_SOURCE],
  ['/api/tdh/consolidation/:identity', GENERATED_ROUTE_SOURCE],
  ['/api/tdh/nft/:contract/:nft_id', GENERATED_ROUTE_SOURCE],
  // Wave 4 reads, PR B.
  ['/api/profiles/:identity/cic/statements', GENERATED_ROUTE_SOURCE],
  // Wave 4 reads, PR D: JSON-or-CSV reads in raw mode.
  ['/api/aggregated-activity', GENERATED_ROUTE_SOURCE],
  ['/api/gas/collection/:collection_type', GENERATED_ROUTE_SOURCE],
  ['/api/royalties/collection/:collection_type', GENERATED_ROUTE_SOURCE],
  ['/api/tdh/consolidated_metrics', GENERATED_ROUTE_SOURCE],
  // Wave 4 reads, PR C: CIC and REP reads in raw mode.
  ['/api/profiles/:identity/cic/contributors', GENERATED_ROUTE_SOURCE],
  ['/api/profiles/:identity/cic/overview', GENERATED_ROUTE_SOURCE],
  ['/api/profiles/:identity/cic/rating/:raterIdentity', GENERATED_ROUTE_SOURCE],
  ['/api/profiles/:identity/cic/ratings/by-rater', GENERATED_ROUTE_SOURCE],
  ['/api/profiles/:identity/rep/categories', GENERATED_ROUTE_SOURCE],
  [
    '/api/profiles/:identity/rep/categories/:category/contributors',
    GENERATED_ROUTE_SOURCE
  ],
  ['/api/profiles/:identity/rep/overview', GENERATED_ROUTE_SOURCE],
  ['/api/profiles/:identity/rep/rating', GENERATED_ROUTE_SOURCE],
  ['/api/profiles/:identity/rep/ratings/by-rater', GENERATED_ROUTE_SOURCE],
  ['/api/profiles/:identity/rep/ratings/received', GENERATED_ROUTE_SOURCE],
  // Wave 4 quiet reads Q1.
  ['/api/cms/my/sites', GENERATED_ROUTE_SOURCE],
  ['/api/cms/packages/:package_hash', GENERATED_ROUTE_SOURCE],
  ['/api/cms/profile/:identity/primary', GENERATED_ROUTE_SOURCE],
  ['/api/distribution_phases/:contract/:nft_id', GENERATED_ROUTE_SOURCE],
  ['/api/distributions', GENERATED_ROUTE_SOURCE],
  ['/api/distributions/:contract/:id/overview', GENERATED_ROUTE_SOURCE],
  ['/api/drop-ids', GENERATED_ROUTE_SOURCE],
  ['/api/drops-bookmarked', GENERATED_ROUTE_SOURCE],
  ['/api/feed', GENERATED_ROUTE_SOURCE],
  ['/api/light-drops', GENERATED_ROUTE_SOURCE],
  ['/api/nextgen/allowlist_phases/:collection_id', GENERATED_ROUTE_SOURCE],
  ['/api/nextgen/collections', GENERATED_ROUTE_SOURCE],
  ['/api/nextgen/collections/:id/logs', GENERATED_ROUTE_SOURCE],
  ['/api/nextgen/collections/:id/logs/:tokenId', GENERATED_ROUTE_SOURCE],
  ['/api/nextgen/collections/:id/tokens', GENERATED_ROUTE_SOURCE],
  ['/api/nextgen/collections/:id/trait_sets/:trait', GENERATED_ROUTE_SOURCE],
  ['/api/nextgen/collections/:id/traits', GENERATED_ROUTE_SOURCE],
  ['/api/nextgen/collections/:id/ultimate_trait_set', GENERATED_ROUTE_SOURCE],
  ['/api/nextgen/featured', GENERATED_ROUTE_SOURCE],
  ['/api/nextgen/tdh', GENERATED_ROUTE_SOURCE],
  ['/api/rememes', GENERATED_ROUTE_SOURCE],
  ['/api/waves-overview', GENERATED_ROUTE_SOURCE],
  [
    '/api/waves-overview/favourites-of-identity/:identityKey',
    GENERATED_ROUTE_SOURCE
  ],
  ['/api/waves-overview/hot', GENERATED_ROUTE_SOURCE],
  // Wave 4 quiet reads Q2.
  ['/api/nextgen/collections/:id', GENERATED_ROUTE_SOURCE],
  ['/api/nextgen/tokens/:id', GENERATED_ROUTE_SOURCE],
  ['/api/nextgen/tokens/:id/traits', GENERATED_ROUTE_SOURCE],
  ['/api/waves/:id/undiscovered-drop', GENERATED_ROUTE_SOURCE],
  // Wave 4 quiet reads Q5.
  ['/api/distributions/:contract/:id/artist-airdrops', GENERATED_ROUTE_SOURCE],
  ['/api/distributions/:contract/:id/team-airdrops', GENERATED_ROUTE_SOURCE],
  ['/api/nextgen/burn_proofs/:merkle_root/:tokenId', GENERATED_ROUTE_SOURCE],
  ['/api/nextgen/proofs/:merkle_root/:address', GENERATED_ROUTE_SOURCE],
  // Wave 4 quiet reads Q4.
  ['/api/waves/:id/logs', GENERATED_ROUTE_SOURCE],
  // Wave 4 quiet reads Q3.
  ['/api/waves/:id', GENERATED_ROUTE_SOURCE],
  // Wave 4 NextGen merkle root and allowlist reads.
  ['/api/nextgen/merkle_roots/:merkle_root', GENERATED_ROUTE_SOURCE],
  [
    '/api/nextgen/:collection_id/allowlist_merkle/:merkle_root?',
    GENERATED_ROUTE_SOURCE
  ],
  // The declarations in app.ts set response headers before the actual handlers.
  ['/api/notifications', GENERATED_ROUTE_SOURCE],
  ['/api/v2/notifications', GENERATED_ROUTE_SOURCE],
  ['/api/attachments/:attachment_id', GENERATED_ROUTE_SOURCE],
  ['/api/minting-claims/:contract/claims', GENERATED_ROUTE_SOURCE],
  ['/api/minting-claims/actions/:contract/types', GENERATED_ROUTE_SOURCE],
  ['/api/minting-claims/actions/:contract/:claim_id', GENERATED_ROUTE_SOURCE],
  ['/api/minting-claims/:contract/:card_id/roots', GENERATED_ROUTE_SOURCE],
  ['/api/minting-claims/:contract/:card_id/airdrops', GENERATED_ROUTE_SOURCE],
  ['/api/minting-claims/:contract/:card_id/allowlists', GENERATED_ROUTE_SOURCE],
  ['/api/minting-claims/:contract/claims/:claim_id', GENERATED_ROUTE_SOURCE],
  [
    '/api/minting-claims/:contract/:card_id/:merkle_root/proofs/:address',
    GENERATED_ROUTE_SOURCE
  ],
  ['/api/push-notifications/devices', GENERATED_ROUTE_SOURCE],
  ['/api/push-notifications/settings/:device_id', GENERATED_ROUTE_SOURCE],
  ['/api/subscriptions/memes/:token_id/count', GENERATED_ROUTE_SOURCE],
  ['/api/subscriptions/redeemed-memes-counts', GENERATED_ROUTE_SOURCE],
  ['/api/subscriptions/redeemed-memes-counts/download', GENERATED_ROUTE_SOURCE],
  ['/api/subscriptions/upcoming-memes-counts', GENERATED_ROUTE_SOURCE],
  ['/api/subscriptions/uploads', GENERATED_ROUTE_SOURCE],
  [
    '/api/subscriptions/consolidation/upcoming-memes/:meme_id/:consolidation_key',
    GENERATED_ROUTE_SOURCE
  ],
  [
    '/api/subscriptions/final/:contract/:token_id/phases/:phase_name',
    GENERATED_ROUTE_SOURCE
  ],
  [
    '/api/subscriptions/consolidation/final/:consolidation_key/:contract/:token_id',
    GENERATED_ROUTE_SOURCE
  ],
  [
    '/api/subscriptions/consolidation/details/:consolidation_key',
    GENERATED_ROUTE_SOURCE
  ],
  [
    '/api/subscriptions/consolidation/top-up/:consolidation_key',
    GENERATED_ROUTE_SOURCE
  ],
  [
    '/api/subscriptions/consolidation/upcoming-memes/:consolidation_key',
    GENERATED_ROUTE_SOURCE
  ],
  [
    '/api/subscriptions/consolidation/logs/:consolidation_key',
    GENERATED_ROUTE_SOURCE
  ],
  [
    '/api/subscriptions/consolidation/redeemed/:consolidation_key',
    GENERATED_ROUTE_SOURCE
  ],
  [
    '/api/subscriptions/consolidation/:consolidation_key/airdrop-address',
    GENERATED_ROUTE_SOURCE
  ],
  // The auth move: the two auth GETs left auth.routes.ts.
  ['/api/auth/nonce', GENERATED_ROUTE_SOURCE],
  ['/api/auth/session-nonce', GENERATED_ROUTE_SOURCE]
]);

// The manifest still names app.ts for the /api routes it used to declare.
function owningSource(route: ManifestRoute, baselineFile: string): string {
  const moved = ACCEPTED_ROUTE_SOURCE_MOVES.get(route.path);
  if (moved) return moved;
  const isApiRoute = route.path === '/api' || route.path.startsWith('/api/');
  return baselineFile === APP_SOURCE && isApiRoute
    ? API_ROUTES_SOURCE
    : baselineFile;
}

const repositoryRoot = path.resolve(__dirname, '../../../..');
const fixtureRoot = path.resolve(
  __dirname,
  '../../../competitions/contract-fixtures/phase-0'
);

function literalPaths(node: ts.Expression): string[] {
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.flatMap((element) =>
      ts.isExpression(element) ? literalPaths(element) : []
    );
  }
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  return [];
}

function authMode(text: string): ManifestRoute['auth'] | 'unknown' {
  if (text.includes('needsAuthenticatedUser(')) return 'required';
  if (text.includes('maybeAuthenticatedUser(')) return 'optional';
  return 'unknown';
}

function cacheMode(text: string): ManifestRoute['cache'] {
  // A generated route's fixed Cache-Control header (for example
  // `private, no-store`) tells clients not to cache; it is no response cache.
  const withoutHeaders = text.replace(
    /res\.setHeader\('Cache-Control', '[^']*'\);/g,
    ''
  );
  return /cache|Cache|redisGet/.test(withoutHeaders) ? 'cached' : 'uncached';
}

function getCalls(
  sourcePath: string,
  routerPrefixes?: ReadonlyMap<string, string>
): GetCall[] {
  const sourceText = fs.readFileSync(sourcePath, 'utf8');
  const source = ts.createSourceFile(
    sourcePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true
  );
  const calls: GetCall[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'get' &&
      node.arguments[0]
    ) {
      let paths = literalPaths(node.arguments[0]);
      if (routerPrefixes) {
        const prefix = routerPrefixes.get(
          node.expression.expression.getText(source)
        );
        paths =
          prefix === undefined
            ? []
            : paths.map(
                (localPath) => `${prefix}${localPath}`.replace(/\/$/, '') || '/'
              );
      }
      if (paths.length) {
        const text = node.getText(source);
        const middlewareText = node.arguments
          .slice(1, -1)
          .map((argument) => argument.getText(source))
          .join('\n');
        calls.push({
          line:
            source.getLineAndCharacterOfPosition(node.getStart(source)).line +
            1,
          paths,
          auth: authMode(text),
          cache: cacheMode(middlewareText)
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

function localPathMatches(mountedPath: string, localPath: string): boolean {
  if (localPath === '' || localPath === '/') return true;
  const normalized = localPath === '/' ? '/' : localPath.replace(/\/$/, '');
  return (
    mountedPath === normalized ||
    mountedPath.endsWith(normalized) ||
    (normalized === '/' && mountedPath.endsWith('/'))
  );
}

describe('Phase 0 permanent mounted GET route census', () => {
  const manifest = JSON.parse(
    fs.readFileSync(
      path.join(fixtureRoot, 'runtime-get-route-manifest.json'),
      'utf8'
    )
  ) as {
    baseline: { counts: Record<string, number> };
    routes: ManifestRoute[];
  };
  const appSource = [APP_SOURCE, API_ROUTES_SOURCE]
    .map((source) => fs.readFileSync(path.join(repositoryRoot, source), 'utf8'))
    .join('\n');

  it('keeps the accepted manifest internally complete and unique', () => {
    const manifestPaths = new Set(manifest.routes.map((route) => route.path));
    const retiredRouteCount = 26;
    expect(manifest.routes).toHaveLength(288);
    expect(manifest.baseline.counts.runtime_route_shapes).toBe(288);
    expect(manifest.baseline.counts.openapi_get_operations).toBe(183);
    expect(manifestPaths.size).toBe(288);
    expect(RETIRED_GET_ROUTES.size).toBe(retiredRouteCount);
    expect(
      Array.from(RETIRED_GET_ROUTES).filter(
        (route) => !manifestPaths.has(route)
      )
    ).toEqual([]);
    expect(
      manifest.routes.filter((route) => !RETIRED_GET_ROUTES.has(route.path))
    ).toHaveLength(manifestPaths.size - retiredRouteCount);
  });

  it('excludes all four retired NextGen paths from the NextGen router', () => {
    const sourcePath = path.join(
      repositoryRoot,
      'src/api-serverless/src/nextgen/nextgen.routes.ts'
    );
    const routes = getCalls(sourcePath).flatMap(({ paths }) =>
      paths.map((route) => `/api/nextgen${route}`)
    );
    expect(
      routes.filter((route) => RETIRED_NEXTGEN_GET_ROUTES.includes(route))
    ).toEqual([]);
  });

  it('keeps the profile drop feed and the restored drop read mounted and the three other retired drop reads unmounted', () => {
    const generatedGets = getCalls(
      path.join(repositoryRoot, GENERATED_ROUTE_SOURCE)
    ).flatMap(({ paths }) => paths);
    // Wave 3 S4 moved the feed (GET /drops) to the generated router, and
    // batch 6 deleted drops.routes.ts with the last drop writes.
    expect(generatedGets).toContain('/drops');
    expect(
      fs.existsSync(
        path.join(
          repositoryRoot,
          'src/api-serverless/src/drops/drops.routes.ts'
        )
      )
    ).toBe(false);
    // Only GETs: the generated POST and DELETE routes on these paths are
    // the drop writes and are expected. GET /drops/:dropId is the drop read,
    // restored on 17 December 2026; the boosts read stays retired.
    expect(
      generatedGets.filter((route) =>
        /^\/drops\/:[^/]+(\/boosts)?$/.test(route)
      )
    ).toEqual(['/drops/:dropId']);
    expect(appSource).not.toMatch(
      /['"`]\/(?:boosted-drops|curated-profile-wave-drops)\/?['"`]/
    );
  });

  it('excludes the retired category-raters path from the profile REP router', () => {
    const sourcePath = path.join(
      repositoryRoot,
      'src/api-serverless/src/profiles/profile-rep.routes.ts'
    );
    const routes = getCalls(sourcePath).flatMap(({ paths }) => paths);
    expect(routes).not.toContain(RETIRED_PROFILE_CATEGORY_RATERS_PATH);
  });

  it('serves the Quick Vote read only at the documented waves path', () => {
    // The read is a generated route now; no hand-wired Quick Vote router is
    // mounted, so the retired /wave alias cannot come back through one.
    expect(appSource).not.toMatch(/\bwaveQuickVoteRoutes\b/);
    const generated = fs.readFileSync(
      path.join(repositoryRoot, GENERATED_ROUTE_SOURCE),
      'utf8'
    );
    const paths = Array.from(
      generated.matchAll(/['"`]([^'"`]*\/undiscovered-drop)['"`]/g),
      ([, routePath]) => routePath
    );
    expect(paths).toEqual(['/waves/:id/undiscovered-drop']);
  });

  it('keeps the profile subtype lookup retired', () => {
    expect(appSource).not.toMatch(
      /['"`]\/(?:api\/)?profile-subclassifications\/?['"`]/
    );
  });

  it('keeps the legacy Meme Lab stats route retired', () => {
    expect(appSource).not.toMatch(/['"`]\/(?:api\/)?lab_extended_data\/?['"`]/);
  });

  it('keeps retired Meme Lab and Gradient routes out of the API routers', () => {
    const mountedPaths = [
      APP_SOURCE,
      API_ROUTES_SOURCE,
      GENERATED_ROUTE_SOURCE
    ].flatMap((source) =>
      getCalls(
        path.join(repositoryRoot, source),
        ROUTER_PREFIXES_BY_SOURCE.get(source)
      ).flatMap(({ paths }) => paths)
    );
    expect(mountedPaths).not.toContain(RETIRED_MEME_LAB_LITE_PATH);
    expect(mountedPaths).not.toContain(RETIRED_MEME_LAB_NFTS_PATH);
    expect(mountedPaths).not.toContain(RETIRED_MEME_LAB_STATS_PATH);
    expect(mountedPaths).not.toContain(RETIRED_GRADIENT_WALLET_TDH_PATH);
  });

  it('keeps the legacy public wave aliases retired', () => {
    expect(appSource).not.toMatch(/['"`]\/(?:api\/)?public\/waves(?:\/|['"`])/);
  });

  it('keeps the ratings snapshots route retired', () => {
    const mountedPaths = [
      APP_SOURCE,
      GENERATED_ROUTE_SOURCE
    ].flatMap((source) =>
      getCalls(
        path.join(repositoryRoot, source),
        ROUTER_PREFIXES_BY_SOURCE.get(source)
      ).flatMap(({ paths }) => paths)
    );
    expect(mountedPaths).toContain('/api/ratings/credit');
    expect(mountedPaths).not.toContain(RETIRED_RATINGS_SNAPSHOTS_PATH);
  });

  it('keeps the legacy wallet lookup out of the TDH routes', () => {
    // Wave 4 D moved the last TDH read to the generated router and deleted
    // api.tdh.routes.ts.
    expect(
      fs.existsSync(
        path.join(
          repositoryRoot,
          'src/api-serverless/src/tdh/api.tdh.routes.ts'
        )
      )
    ).toBe(false);
    const routes = getCalls(
      path.join(repositoryRoot, GENERATED_ROUTE_SOURCE)
    ).flatMap(({ paths }) => paths);
    expect(routes).toContain('/tdh/consolidated_metrics');
    expect(routes).not.toContain(`/tdh${RETIRED_WALLET_TDH_ROUTE}`);
  });

  it('keeps every non-retired route declaration mounted in its owning source', () => {
    const callsBySource = new Map<string, GetCall[]>();
    const failures: string[] = [];
    for (const route of manifest.routes.filter(
      (entry) => !RETIRED_GET_ROUTES.has(entry.path)
    )) {
      const separator = route.source.lastIndexOf(':');
      const relativeFile = owningSource(
        route,
        route.source.slice(0, separator)
      );
      const baselineLine = Number(route.source.slice(separator + 1));
      const sourcePath = path.join(repositoryRoot, relativeFile);
      const routerPrefixes = ROUTER_PREFIXES_BY_SOURCE.get(relativeFile);
      if (!fs.existsSync(sourcePath)) {
        failures.push(`${route.path}: missing ${relativeFile}`);
        continue;
      }
      const calls =
        callsBySource.get(sourcePath) ??
        (() => {
          const parsed = getCalls(sourcePath, routerPrefixes);
          callsBySource.set(sourcePath, parsed);
          return parsed;
        })();
      const mountedPath =
        ACCEPTED_ROUTE_PARAMETER_RENAMES.get(route.path) ?? route.path;
      const matching = calls
        .filter((call) =>
          call.paths.some((candidatePath) =>
            routerPrefixes
              ? mountedPath === candidatePath
              : localPathMatches(mountedPath, candidatePath)
          )
        )
        .sort(
          (left, right) =>
            Math.abs(left.line - baselineLine) -
            Math.abs(right.line - baselineLine)
        );
      const best = matching[0];
      // The exact mounted path distinguishes each router's root GET from
      // neighboring declarations when routes move within the source.
      if (routerPrefixes && matching.length !== 1) {
        failures.push(
          `${route.path}: expected one GET declaration in ${relativeFile}`
        );
        continue;
      }
      if (
        !best ||
        (!routerPrefixes &&
          Math.abs(best.line - baselineLine) >
            HAND_WRITTEN_ROUTE_SOURCE_LINE_DRIFT)
      ) {
        failures.push(
          `${route.path}: GET declaration missing near ${route.source}`
        );
        continue;
      }
      const expectedAuth =
        ACCEPTED_ROUTE_AUTH_CHANGES.get(route.path) ?? route.auth;
      if (best.auth !== 'unknown' && best.auth !== expectedAuth) {
        failures.push(
          `${route.path}: auth changed from ${expectedAuth} to ${best.auth}`
        );
      } else if (
        best.auth === 'unknown' &&
        route.auth !== 'none' &&
        route.operation_id === null
      ) {
        failures.push(`${route.path}: required auth has no static evidence`);
      }
      const expectedCache =
        ACCEPTED_ROUTE_CACHE_CHANGES.get(route.path) ?? route.cache;
      if (best.cache !== expectedCache) {
        failures.push(
          `${route.path}: cache changed from ${expectedCache} to ${best.cache}`
        );
      }
    }
    expect(failures).toEqual([]);
  });
});
