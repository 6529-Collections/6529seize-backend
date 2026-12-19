import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';

/**
 * Why each route in `api-routes.hand-wired.json` is hand-wired. Every reason
 * comes from the reviewed set below. `legacy, migrate` marks a route still to
 * move to `x-6529-router`, and its count only goes down. The other reasons
 * are deliberate exceptions the owner decided: a new one is added here, in
 * review, never only in the JSON file, and one no route gives any more is
 * removed.
 *
 * `api-routes.test.ts` checks that the list matches the registered routes.
 */

const LEGACY_MIGRATE = 'legacy, migrate';

/**
 * The number of `legacy, migrate` entries. Lower it when such a route moves
 * to `x-6529-router` or gets a reviewed reason; never raise it.
 */
const LEGACY_MIGRATE_CEILING = 11;

interface ReviewedReason {
  readonly reason: string;
  /**
   * `documented`: the route has an operation in `openapi.yaml`.
   * `undocumented`: it has none. `either`: not checked.
   */
  readonly spec: 'documented' | 'undocumented' | 'either';
  /** When set, only routes under this path may give this reason. */
  readonly pathPrefix?: string;
}

const REVIEWED_REASONS: readonly ReviewedReason[] = [
  // Still to migrate, so it needs a spec operation to migrate to.
  { reason: LEGACY_MIGRATE, spec: 'documented' },
  {
    reason:
      'hidden on purpose: no spec entry (owner decisions, 8 and 19 December 2026)',
    spec: 'undocumented'
  },
  {
    // Six of these writes are in the spec; POST /profiles/pfp/ipfs is not.
    reason: 'never succeeds: 423 since identities moved to the 6529 Network',
    spec: 'either'
  },
  {
    reason:
      'never succeeds: 403 or 409 since September 2026, and its spec documents no 2xx',
    spec: 'documented'
  },
  { reason: 'xTDH is being retired', spec: 'documented', pathPrefix: '/xtdh/' },
  {
    // session-login, session-refresh and session-logout (owner decision,
    // 19 December 2026): the other seven auth routes are generated.
    reason:
      'sets session cookies; a generated route would pass the raw response through and check no cookie',
    spec: 'documented',
    pathPrefix: '/auth/'
  }
];

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch'];

interface HandWiredRoute {
  readonly method: string;
  readonly path: string;
  readonly reason: string;
}

/** `/a/:b/c` and `/a/{b}/c` both become `/a/{}/c`. */
function template(routePath: string): string {
  return routePath.replace(/:[^/]+/g, '{}').replace(/{[^}]+}/g, '{}');
}

function readSpecOperations(): Set<string> {
  const document = yaml.load(
    readFileSync(path.join(__dirname, '..', 'openapi.yaml'), 'utf8')
  ) as { paths: Record<string, Record<string, unknown>> };
  return new Set(
    Object.entries(document.paths).flatMap(([specPath, item]) =>
      HTTP_METHODS.filter((method) => item[method]).map(
        (method) => `${method.toUpperCase()} ${template(specPath)}`
      )
    )
  );
}

function readHandWiredRoutes(): HandWiredRoute[] {
  return JSON.parse(
    readFileSync(path.join(__dirname, 'api-routes.hand-wired.json'), 'utf8')
  );
}

function keyOf({ method, path: routePath }: HandWiredRoute): string {
  return `${method} ${routePath}`;
}

describe('hand-wired route reasons', () => {
  const routes = readHandWiredRoutes();

  it('gives every hand-wired route a reviewed reason', () => {
    const reviewed = new Set(REVIEWED_REASONS.map(({ reason }) => reason));
    // A new reason is an owner decision: add it to REVIEWED_REASONS.
    expect(
      routes
        .filter(({ reason }) => !reviewed.has(reason))
        .map((route) => `${keyOf(route)}: ${route.reason}`)
    ).toEqual([]);
  });

  it('uses every reviewed reason', () => {
    const used = new Set(routes.map(({ reason }) => reason));
    // A reason no route gives any more: remove it from REVIEWED_REASONS.
    expect(
      REVIEWED_REASONS.map(({ reason }) => reason).filter(
        (reason) => !used.has(reason)
      )
    ).toEqual([]);
  });

  it('keeps each reason to the routes it can describe', () => {
    const specOperations = readSpecOperations();
    const misplaced = routes.flatMap((route) => {
      const rule = REVIEWED_REASONS.find(
        ({ reason }) => reason === route.reason
      );
      if (!rule) {
        return [];
      }
      const documented = specOperations.has(
        `${route.method} ${template(route.path)}`
      );
      const problems: string[] = [];
      if (rule.spec === 'documented' && !documented) {
        problems.push('has no spec operation');
      }
      if (rule.spec === 'undocumented' && documented) {
        problems.push('has a spec operation');
      }
      if (rule.pathPrefix && !route.path.startsWith(rule.pathPrefix)) {
        problems.push(`is not under ${rule.pathPrefix}`);
      }
      return problems.map((problem) => `${keyOf(route)} ${problem}`);
    });
    expect(misplaced).toEqual([]);
  });

  it(`never lets the "${LEGACY_MIGRATE}" entries grow`, () => {
    const count = routes.filter(
      ({ reason }) => reason === LEGACY_MIGRATE
    ).length;
    if (count < LEGACY_MIGRATE_CEILING) {
      throw new Error(
        `api-routes.hand-wired.json has ${count} "${LEGACY_MIGRATE}" entries: lower LEGACY_MIGRATE_CEILING to ${count}.`
      );
    }
    expect(count).toBeLessThanOrEqual(LEGACY_MIGRATE_CEILING);
  });
});
