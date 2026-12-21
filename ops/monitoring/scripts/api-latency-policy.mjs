// The latency alarm policy for every API route label: one default threshold,
// named buckets for routes with a reason to be slower, and labels that get no
// alarm. The sync job (src/api-latency-alarms.ts) turns it into one CloudWatch
// alarm per busy route; templates.mjs writes the normalized form it bundles.
// README.md, "Latency policy for every endpoint".
import {
  MAX_MIN_SAMPLES,
  MAX_THRESHOLD_MS,
  PERCENTILE,
  environmentsError,
  isIntegerIn,
  isObject,
  keyErrors
} from './api-endpoints.mjs';
import {
  FALLBACK_LABELS,
  compareCodeUnits,
  formatFinding
} from './api-routes.mjs';

export const LATENCY_POLICY = 'api-latency-policy.json';
export const LATENCY_POLICY_GENERATED = 'src/api-latency-policy.generated.json';

const POLICY_KEYS = [
  'schemaVersion',
  'description',
  'environments',
  'statistic',
  'window_seconds',
  'min_requests',
  'default_threshold_ms',
  'buckets',
  'excluded'
];
const BUCKET_KEYS = ['name', 'threshold_ms', 'routes'];
const ROUTE_KEYS = ['route', 'reason'];
const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{0,49}$/;
/** The name alarms and alerts show for a route that is in no bucket. */
export const DEFAULT_BUCKET = 'default';
const MAX_WINDOW_SECONDS = 86_400;
const MAX_REASON_LENGTH = 300;

const thresholdError = (key) => (value) =>
  isIntegerIn(value, 1, MAX_THRESHOLD_MS)
    ? undefined
    : `${key} must be a whole number of milliseconds from 1 to ${MAX_THRESHOLD_MS}`;

const POLICY_CHECKS = {
  schemaVersion: (value) =>
    value === 1 ? undefined : 'schemaVersion must be 1',
  description: (value) =>
    typeof value === 'string' ? undefined : 'description must be a string',
  // Where the sync job runs and keeps alarms; the other environment has none.
  environments: environmentsError,
  statistic: (value) =>
    typeof value === 'string' && PERCENTILE.test(value)
      ? undefined
      : 'statistic must be a percentile from p1 to p99.99, such as p95',
  window_seconds: (value) =>
    isIntegerIn(value, 60, MAX_WINDOW_SECONDS) && value % 60 === 0
      ? undefined
      : `window_seconds must be a multiple of 60 from 60 to ${MAX_WINDOW_SECONDS}`,
  min_requests: (value) =>
    isIntegerIn(value, 1, MAX_MIN_SAMPLES)
      ? undefined
      : `min_requests must be a whole number from 1 to ${MAX_MIN_SAMPLES}`,
  default_threshold_ms: thresholdError('default_threshold_ms'),
  buckets: (value) =>
    Array.isArray(value) ? undefined : 'buckets must be a list',
  excluded: (value) =>
    Array.isArray(value) ? undefined : 'excluded must be a list'
};

function routeEntryErrors(entry) {
  if (!isObject(entry)) return ['must be an object with route and reason'];
  const errors = keyErrors(entry, new Set(ROUTE_KEYS), ROUTE_KEYS);
  if (
    Object.hasOwn(entry, 'route') &&
    (typeof entry.route !== 'string' ||
      entry.route.length === 0 ||
      entry.route.length > 1024)
  )
    errors.push('route must be a route label such as "GET /api/drops"');
  if (
    Object.hasOwn(entry, 'reason') &&
    (typeof entry.reason !== 'string' ||
      entry.reason.trim().length === 0 ||
      entry.reason.length > MAX_REASON_LENGTH)
  )
    errors.push(`reason must say why in 1 to ${MAX_REASON_LENGTH} characters`);
  return errors;
}

function routeListErrors(list, where) {
  return list.flatMap((entry, index) =>
    routeEntryErrors(entry).map((error) => `${where}[${index}]: ${error}`)
  );
}

function bucketNameError(name) {
  if (typeof name !== 'string' || !BUCKET_NAME.test(name))
    return 'name must be 1-50 lowercase letters, digits or -, starting with a letter or digit';
  if (name === DEFAULT_BUCKET)
    return `name "${DEFAULT_BUCKET}" is taken by default_threshold_ms`;
  return undefined;
}

function bucketErrors(bucket, index) {
  const where = `buckets[${index}]`;
  if (!isObject(bucket)) return [`${where}: must be an object`];
  const errors = keyErrors(bucket, new Set(BUCKET_KEYS), BUCKET_KEYS);
  if (Object.hasOwn(bucket, 'name')) {
    const error = bucketNameError(bucket.name);
    if (error) errors.push(error);
  }
  if (Object.hasOwn(bucket, 'threshold_ms')) {
    const error = thresholdError('threshold_ms')(bucket.threshold_ms);
    if (error) errors.push(error);
  }
  const prefixed = errors.map((error) => `${where}: ${error}`);
  if (!Object.hasOwn(bucket, 'routes')) return prefixed;
  if (!Array.isArray(bucket.routes) || bucket.routes.length === 0)
    return [...prefixed, `${where}: routes must list at least one route`];
  return [...prefixed, ...routeListErrors(bucket.routes, `${where}.routes`)];
}

/** Every place a route is listed, as [route, where] pairs. */
function routePlaces(policy) {
  const places = [];
  const add = (list, where) => {
    if (!Array.isArray(list)) return;
    list.forEach((entry, index) => {
      if (isObject(entry) && typeof entry.route === 'string')
        places.push([entry.route, `${where}[${index}]`]);
    });
  };
  if (Array.isArray(policy.buckets))
    policy.buckets.forEach((bucket, index) => {
      if (isObject(bucket)) add(bucket.routes, `buckets[${index}].routes`);
    });
  add(policy.excluded, 'excluded');
  return places;
}

function duplicateErrors(policy) {
  const errors = [];
  const names = new Map();
  if (Array.isArray(policy.buckets))
    policy.buckets.forEach((bucket, index) => {
      if (!isObject(bucket) || typeof bucket.name !== 'string') return;
      if (names.has(bucket.name))
        errors.push(
          `buckets[${index}]: duplicate name "${bucket.name}" (also buckets[${names.get(bucket.name)}])`
        );
      else names.set(bucket.name, index);
    });
  const seen = new Map();
  for (const [route, where] of routePlaces(policy)) {
    if (seen.has(route))
      errors.push(
        `${where}: route "${route}" is already listed at ${seen.get(route)}; a route belongs to one bucket or to excluded`
      );
    else seen.set(route, where);
  }
  return errors;
}

function policyErrors(policy) {
  if (!isObject(policy))
    return [`the file must hold an object with ${POLICY_KEYS.join(', ')}`];
  const errors = keyErrors(policy, new Set(POLICY_KEYS), POLICY_KEYS);
  for (const [key, check] of Object.entries(POLICY_CHECKS)) {
    const error = Object.hasOwn(policy, key) ? check(policy[key]) : undefined;
    if (error) errors.push(error);
  }
  if (Array.isArray(policy.buckets))
    errors.push(...policy.buckets.flatMap(bucketErrors));
  if (Array.isArray(policy.excluded))
    errors.push(...routeListErrors(policy.excluded, 'excluded'));
  return [...errors, ...duplicateErrors(policy)];
}

/**
 * Validates the parsed policy strictly and returns it with camelCase keys.
 * Throws one error that lists every problem.
 */
export function parseLatencyPolicy(policy) {
  const errors = policyErrors(policy);
  if (errors.length)
    throw new Error(
      [
        `Invalid ${LATENCY_POLICY}:`,
        ...errors.map((error) => `- ${error}`)
      ].join('\n')
    );
  return {
    environments: [...policy.environments],
    statistic: policy.statistic,
    windowSeconds: policy.window_seconds,
    minRequests: policy.min_requests,
    defaultThresholdMs: policy.default_threshold_ms,
    buckets: policy.buckets.map((bucket) => ({
      name: bucket.name,
      thresholdMs: bucket.threshold_ms,
      routes: bucket.routes.map((entry) => entry.route)
    })),
    excluded: policy.excluded.map((entry) => entry.route)
  };
}

/**
 * Fails when the policy names a route the API does not label, so a renamed
 * or removed route cannot fall back to the default threshold unnoticed.
 */
export function checkPolicyRoutes(policy, scan) {
  const known = new Set([...scan.labels, ...FALLBACK_LABELS]);
  const listed = [
    ...policy.buckets.flatMap((bucket) =>
      bucket.routes.map((route) => [`bucket "${bucket.name}"`, route])
    ),
    ...policy.excluded.map((route) => ['excluded', route])
  ];
  const missing = listed.filter(([, route]) => !known.has(route));
  if (!missing.length) return;
  const lines = [
    `${LATENCY_POLICY} names routes that are not in the API route inventory (node scripts/api-routes.mjs --list). Rename or remove them there:`,
    ...missing.map(([where, route]) => `- ${where}: ${route}`)
  ];
  if (scan.unresolved.length)
    lines.push(
      'The inventory could not resolve these registrations; the route may be one of them:',
      ...scan.unresolved.map((finding) => `- ${formatFinding(finding)}`)
    );
  throw new Error(lines.join('\n'));
}

/**
 * The form the sync job bundles: each listed route with its bucket and
 * threshold, sorted so the file changes only when the policy does.
 */
export function generatedLatencyPolicy(policy) {
  const routes = policy.buckets
    .flatMap((bucket) =>
      bucket.routes.map((route) => [
        route,
        { bucket: bucket.name, thresholdMs: bucket.thresholdMs }
      ])
    )
    .sort(([left], [right]) => compareCodeUnits(left, right));
  return {
    environments: policy.environments.toSorted(compareCodeUnits),
    statistic: policy.statistic,
    windowSeconds: policy.windowSeconds,
    minRequests: policy.minRequests,
    defaultThresholdMs: policy.defaultThresholdMs,
    routes: Object.fromEntries(routes),
    excluded: policy.excluded.toSorted(compareCodeUnits)
  };
}
