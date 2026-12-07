import type { Router } from 'express';

/**
 * Route labels for API monitoring, built from what each router records while
 * routes and child routers are registered, never from the request URL, so a
 * label can never carry a handle, wallet or id.
 *
 * A route registered with a string path on a tracked router has the template
 * of every mount path from the root router down, then its own path, as
 * written in the source (parameter names and modifiers kept), with repeated
 * slashes collapsed, a trailing slash dropped and an empty result written as
 * `/`. There is no template for a route registered with a non-string path
 * (an array or a RegExp), for a route under a non-string mount path, or for
 * the routes of a router that is mounted in more than one place.
 *
 * A tracked router that is not mounted on another tracked router is a root:
 * its templates start at its own paths. The API mounts its one root router
 * at the root of the Express app.
 */

interface RouteRegistration {
  readonly router: object;
  readonly path: unknown;
}

interface RouterMount {
  readonly parent: object;
  readonly path: unknown;
}

interface MemoisedTemplate {
  readonly generation: number;
  readonly template: string | null;
}

type RegisterRoute = (this: unknown, path: unknown) => unknown;
type UseMiddleware = (this: unknown, ...args: unknown[]) => unknown;

/** Longer mount chains are treated as a cycle: no template. */
const MAX_MOUNT_DEPTH = 64;

/** Express `Route` object -> the tracked router and path it was registered with. */
const registrations = new WeakMap<object, RouteRegistration>();
/** Tracked router -> every place it was mounted on a tracked router. */
const mountsByRouter = new WeakMap<object, RouterMount[]>();
/**
 * Every tracked route, for listing. Routers are created once at module load
 * and live as long as the app, so this keeps nothing alive that would
 * otherwise be freed.
 */
const trackedRoutes: object[] = [];
/** Bumped by every mount; a template memoised under an older one is rebuilt. */
let mountGeneration = 0;
const memoisedTemplates = new WeakMap<object, MemoisedTemplate>();

/**
 * Remembers every route the router registers and every tracked router it
 * mounts. Express's own `route` and `use` still do all the work; this only
 * records their arguments and results, and never fails a registration.
 */
export function trackRouter<T extends Router>(router: T): T {
  if (mountsByRouter.has(router)) {
    return router;
  }
  mountsByRouter.set(router, []);
  const tracked = router as unknown as {
    route: RegisterRoute;
    use: UseMiddleware;
  };
  const registerRoute = tracked.route;
  const use = tracked.use;
  tracked.route = function (this: unknown, path: unknown) {
    const route = registerRoute.call(this, path);
    rememberRoute(route, router, path);
    return route;
  };
  tracked.use = function (this: unknown, ...args: unknown[]) {
    const result = use.apply(this, args);
    rememberMounts(router, args);
    return result;
  };
  return router;
}

/**
 * The template of a route Express put on `req.route`, or null when it has
 * none (see the module comment). Memoised; never throws.
 */
export function routeTemplateOf(route: unknown): string | null {
  try {
    if (!isObject(route)) {
      return null;
    }
    const memoised = memoisedTemplates.get(route);
    if (memoised?.generation === mountGeneration) {
      return memoised.template;
    }
    const template = buildTemplate(route);
    memoisedTemplates.set(route, { generation: mountGeneration, template });
    return template;
  } catch {
    return null;
  }
}

/**
 * `<METHOD> <template>` for a request that ended in the route: the method of
 * the registration that served it, in upper case (a HEAD request served by a
 * GET route is `GET`). Null when the route has no template or does not handle
 * the request method. Never throws.
 */
export function routeLabelOf(
  route: unknown,
  requestMethod: string
): string | null {
  try {
    const template = routeTemplateOf(route);
    if (template === null || !isObject(route)) {
      return null;
    }
    const method = registrationMethod(route, requestMethod);
    return method === null ? null : `${method.toUpperCase()} ${template}`;
  } catch {
    return null;
  }
}

/** Every label a tracked route can produce, sorted by code point. For tests. */
export function listRouteTemplates(): string[] {
  const labels: Record<string, true> = {};
  trackedRoutes.forEach((route) => {
    const template = routeTemplateOf(route);
    if (template === null) {
      return;
    }
    registeredMethods(route).forEach((method) => {
      labels[`${method.toUpperCase()} ${template}`] = true;
    });
  });
  return Object.keys(labels).sort(compareCodePoints);
}

/**
 * Every tracked route as registered: its methods, path, labels (none when it
 * has no template) and the root router its mount chain ends at (null when
 * the chain is ambiguous). For tests.
 */
export function listTrackedRoutes(): {
  readonly methods: string[];
  readonly path: unknown;
  readonly labels: string[];
  readonly root: object | null;
}[] {
  return trackedRoutes.map((route) => {
    const registration = registrations.get(route);
    const methods = registeredMethods(route).map((method) =>
      method.toUpperCase()
    );
    const template = routeTemplateOf(route);
    return {
      methods,
      path: registration?.path,
      labels:
        template === null
          ? []
          : methods.map((method) => `${method} ${template}`),
      root: registration
        ? (mountChain(registration.router)?.root ?? null)
        : null
    };
  });
}

function rememberRoute(route: unknown, router: object, path: unknown): void {
  try {
    if (isObject(route) && !registrations.has(route)) {
      registrations.set(route, { router, path });
      trackedRoutes.push(route);
    }
  } catch {
    // Labels are best effort; registration itself has already succeeded.
  }
}

function rememberMounts(parent: object, args: unknown[]): void {
  try {
    const { path, callbacks } = mountArguments(args);
    callbacks.forEach((callback) => {
      const mounts = isObjectOrFunction(callback)
        ? mountsByRouter.get(callback)
        : undefined;
      if (mounts) {
        mounts.push({ parent, path });
        mountGeneration++;
      }
    });
  } catch {
    // Labels are best effort; the mount itself has already succeeded.
  }
}

/** The path and middleware of a `use` call, split the way Express splits them. */
function mountArguments(args: unknown[]): {
  path: unknown;
  callbacks: unknown[];
} {
  let first = args[0];
  while (Array.isArray(first) && first.length !== 0) {
    first = first[0];
  }
  return typeof first === 'function'
    ? { path: '/', callbacks: flatten(args) }
    : { path: args[0], callbacks: flatten(args.slice(1)) };
}

function flatten(values: unknown[]): unknown[] {
  const flat: unknown[] = [];
  values.forEach((value) => {
    if (Array.isArray(value)) {
      flat.push(...flatten(value));
    } else {
      flat.push(value);
    }
  });
  return flat;
}

function buildTemplate(route: object): string | null {
  const registration = registrations.get(route);
  if (typeof registration?.path !== 'string') {
    return null;
  }
  const chain = mountChain(registration.router);
  return chain === null
    ? null
    : normaliseTemplate([...chain.paths, registration.path].join(''));
}

/**
 * The mount paths from the root router down to `router`, and that root. Null
 * when a router on the way is mounted in more than one place or under a
 * non-string path, or the chain loops.
 */
function mountChain(
  router: object
): { readonly root: object; readonly paths: string[] } | null {
  const paths: string[] = [];
  let current = router;
  for (let depth = 0; depth < MAX_MOUNT_DEPTH; depth++) {
    const mounts = mountsByRouter.get(current) ?? [];
    if (mounts.length === 0) {
      return { root: current, paths: paths.reverse() };
    }
    const [mount] = mounts;
    if (mounts.length > 1 || typeof mount.path !== 'string') {
      return null;
    }
    paths.push(mount.path);
    current = mount.parent;
  }
  return null;
}

function normaliseTemplate(joined: string): string {
  const collapsed = joined.replace(/\/{2,}/g, '/');
  const trimmed = collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;
  return trimmed === '' ? '/' : trimmed;
}

/** Mirrors Express's `Route#_handles_method`; `all` for `router.all` routes. */
function registrationMethod(
  route: object,
  requestMethod: string
): string | null {
  const name = requestMethod.toLowerCase();
  if (handlesMethod(route, name)) {
    return name;
  }
  if (name === 'head' && handlesMethod(route, 'get')) {
    return 'get';
  }
  return handlesMethod(route, '_all') ? 'all' : null;
}

function registeredMethods(route: object): string[] {
  const methods = (route as { methods?: unknown }).methods;
  if (!isObject(methods)) {
    return [];
  }
  return Object.keys(methods)
    .filter((name) => handlesMethod(route, name))
    .map((name) => (name === '_all' ? 'all' : name));
}

function handlesMethod(route: object, name: string): boolean {
  const methods = (route as { methods?: unknown }).methods;
  return (
    isObject(methods) &&
    Object.prototype.hasOwnProperty.call(methods, name) &&
    (methods as Record<string, unknown>)[name] === true
  );
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function isObjectOrFunction(value: unknown): value is object {
  return isObject(value) || typeof value === 'function';
}

function compareCodePoints(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}
