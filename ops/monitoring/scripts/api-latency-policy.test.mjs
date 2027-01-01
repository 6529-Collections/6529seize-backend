import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import {
  DEFAULT_BUCKET,
  LATENCY_POLICY,
  LATENCY_POLICY_GENERATED,
  checkPolicyRoutes,
  generatedLatencyPolicy,
  parseLatencyPolicy
} from './api-latency-policy.mjs';
import {
  FALLBACK_LABELS,
  compareCodeUnits,
  scanApiRoutes
} from './api-routes.mjs';

const SLOW = 'POST /api/drop-media/multipart-upload/completion';
const OTHER = 'GET /api/drops';
const route = (label, reason = 'Waits by design.') => ({
  route: label,
  reason
});
function policy(overrides = {}) {
  const value = {
    schemaVersion: 1,
    description: 'fixture',
    environments: ['prod'],
    statistic: 'p95',
    window_seconds: 3600,
    min_requests: 100,
    default_threshold_ms: 1000,
    buckets: [{ name: 'slow', threshold_ms: 4000, routes: [route(SLOW)] }],
    excluded: [route('(unmatched)', 'Not an endpoint.')],
    ...overrides
  };
  for (const [key, field] of Object.entries(value))
    if (field === undefined) delete value[key];
  return value;
}
const scan = {
  labels: [SLOW, OTHER],
  routes: [],
  unresolved: [],
  excluded: []
};
const read = (name) =>
  JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'));

test('the shipped policy is valid, names routes the API has, and matches the bundled form', () => {
  const parsed = parseLatencyPolicy(read(LATENCY_POLICY));
  // Production only: staging keeps no latency alarms.
  assert.deepEqual(parsed.environments, ['prod']);
  assert.equal(parsed.statistic, 'p95');
  assert.equal(parsed.windowSeconds, 3600);
  assert.equal(parsed.minRequests, 100);
  assert.equal(parsed.defaultThresholdMs, 1500);
  assert.deepEqual(
    parsed.excluded.toSorted(compareCodeUnits),
    FALLBACK_LABELS.toSorted(compareCodeUnits)
  );
  assert.doesNotThrow(() => checkPolicyRoutes(parsed, scanApiRoutes()));
  assert.deepEqual(
    read(LATENCY_POLICY_GENERATED),
    generatedLatencyPolicy(parsed)
  );
});

test('every route label the API has today can be named in an alert', async () => {
  const { routeLabel } = await import('../src/contract.ts');
  const labels = [...scanApiRoutes().labels, ...FALLBACK_LABELS];
  assert.ok(labels.length > 100);
  assert.deepEqual(
    labels.filter((label) => routeLabel(label) !== label),
    []
  );
});

test('a parsed policy keeps each route in its bucket and nothing else', () => {
  const parsed = parseLatencyPolicy(
    policy({
      environments: ['staging', 'prod'],
      buckets: [
        { name: 'slow', threshold_ms: 4000, routes: [route(SLOW)] },
        { name: 'strict', threshold_ms: 300, routes: [route(OTHER)] }
      ]
    })
  );
  assert.deepEqual(generatedLatencyPolicy(parsed), {
    environments: ['prod', 'staging'],
    statistic: 'p95',
    windowSeconds: 3600,
    minRequests: 100,
    defaultThresholdMs: 1000,
    routes: {
      [OTHER]: { bucket: 'strict', thresholdMs: 300 },
      [SLOW]: { bucket: 'slow', thresholdMs: 4000 }
    },
    excluded: ['(unmatched)']
  });
});

test('the policy is validated strictly', () => {
  const bucket = (overrides) => ({
    name: 'slow',
    threshold_ms: 4000,
    routes: [route(SLOW)],
    ...overrides
  });
  const invalid = [
    [[], 'the file must hold an object'],
    [policy({ colour: 'red' }), 'unknown key "colour"'],
    [policy({ min_requests: undefined }), 'missing "min_requests"'],
    [policy({ schemaVersion: 2 }), 'schemaVersion must be 1'],
    [policy({ description: 1 }), 'description must be a string'],
    [policy({ environments: undefined }), 'missing "environments"'],
    [policy({ environments: [] }), 'environments must list'],
    [policy({ environments: 'prod' }), 'environments must list'],
    [
      policy({ environments: ['production'] }),
      'unknown environment "production"'
    ],
    [
      policy({ environments: ['prod', 'prod'] }),
      'environments lists an environment twice'
    ],
    ...['p100', 'p0', 'Average', 'P95', 'p95.123'].map((statistic) => [
      policy({ statistic }),
      'statistic must be a percentile'
    ]),
    ...[0, 59, 90, 86_460, '3600'].map((window_seconds) => [
      policy({ window_seconds }),
      'window_seconds must be a multiple of 60'
    ]),
    ...[0, 1.5, '100', 1_000_001].map((min_requests) => [
      policy({ min_requests }),
      'min_requests must be a whole number'
    ]),
    ...[0, -1, 1.5, '1000', 900_001].map((default_threshold_ms) => [
      policy({ default_threshold_ms }),
      'default_threshold_ms must be a whole number of milliseconds'
    ]),
    [policy({ buckets: {} }), 'buckets must be a list'],
    [policy({ excluded: 'none' }), 'excluded must be a list'],
    [policy({ buckets: ['slow'] }), 'buckets[0]: must be an object'],
    [
      policy({ buckets: [bucket({ colour: 'red' })] }),
      'buckets[0]: unknown key "colour"'
    ],
    [
      policy({ buckets: [bucket({ name: 'Slow Ones' })] }),
      'buckets[0]: name must be 1-50 lowercase'
    ],
    [
      policy({ buckets: [bucket({ name: DEFAULT_BUCKET })] }),
      'buckets[0]: name "default" is taken by default_threshold_ms'
    ],
    [
      policy({ buckets: [bucket({ threshold_ms: 0 })] }),
      'buckets[0]: threshold_ms must be a whole number of milliseconds'
    ],
    [
      policy({ buckets: [bucket({ routes: [] })] }),
      'buckets[0]: routes must list at least one route'
    ],
    [
      policy({ buckets: [bucket({ routes: [SLOW] })] }),
      'buckets[0].routes[0]: must be an object with route and reason'
    ],
    [
      policy({ buckets: [bucket({ routes: [{ route: SLOW }] })] }),
      'buckets[0].routes[0]: missing "reason"'
    ],
    [
      policy({ buckets: [bucket({ routes: [route(SLOW, '  ')] })] }),
      'buckets[0].routes[0]: reason must say why'
    ],
    [
      policy({ buckets: [bucket({ routes: [route('')] })] }),
      'buckets[0].routes[0]: route must be a route label'
    ],
    [
      policy({
        buckets: [bucket(), bucket({ routes: [route(OTHER)] })]
      }),
      'buckets[1]: duplicate name "slow" (also buckets[0])'
    ],
    [
      policy({
        buckets: [bucket(), bucket({ name: 'slower', threshold_ms: 8000 })]
      }),
      `buckets[1].routes[0]: route "${SLOW}" is already listed at buckets[0].routes[0]`
    ],
    [
      policy({ excluded: [route(SLOW)] }),
      `excluded[0]: route "${SLOW}" is already listed at buckets[0].routes[0]`
    ]
  ];
  for (const [value, message] of invalid)
    assert.throws(
      () => parseLatencyPolicy(value),
      (error) => error.message.includes(message),
      message
    );
});

test('every policy problem is reported at once', () => {
  assert.throws(
    () =>
      parseLatencyPolicy(
        policy({ statistic: 'max', min_requests: 0, excluded: [{}] })
      ),
    (error) =>
      error.message.startsWith(`Invalid ${LATENCY_POLICY}:`) &&
      error.message.includes('statistic must be a percentile') &&
      error.message.includes('min_requests must be a whole number') &&
      error.message.includes('excluded[0]: missing "route"')
  );
});

test('a route the API no longer has fails the check and says where it is listed', () => {
  const parsed = parseLatencyPolicy(
    policy({
      buckets: [
        {
          name: 'slow',
          threshold_ms: 4000,
          routes: [route(SLOW), route('GET /api/renamed/:id')]
        }
      ],
      excluded: [route('(unmatched)'), route('GET /api/gone')]
    })
  );
  assert.throws(
    () =>
      checkPolicyRoutes(parsed, {
        ...scan,
        unresolved: [{ file: 'src/x.ts', line: 3, reason: 'computed path' }]
      }),
    (error) =>
      error.message.includes('- bucket "slow": GET /api/renamed/:id') &&
      error.message.includes('- excluded: GET /api/gone') &&
      !error.message.includes(`: ${SLOW}`) &&
      error.message.includes('src/x.ts')
  );
  assert.doesNotThrow(() =>
    checkPolicyRoutes(parseLatencyPolicy(policy()), scan)
  );
});

test('any valid policy gives each listed route exactly one threshold', () => {
  const label = fc
    .tuple(
      fc.constantFrom('GET', 'POST', 'PUT', 'PATCH', 'DELETE'),
      fc.stringMatching(/^\/[a-z0-9/:_-]{1,30}$/)
    )
    .map(([method, path]) => `${method} ${path}`);
  const model = fc
    .uniqueArray(label, { minLength: 1, maxLength: 12 })
    .chain((labels) =>
      fc.record({
        labels: fc.constant(labels),
        // 0 = excluded, 1..3 = that bucket
        place: fc.array(fc.integer({ min: 0, max: 3 }), {
          minLength: labels.length,
          maxLength: labels.length
        }),
        thresholds: fc.tuple(
          fc.integer({ min: 1, max: 900_000 }),
          fc.integer({ min: 1, max: 900_000 }),
          fc.integer({ min: 1, max: 900_000 })
        )
      })
    );
  fc.assert(
    fc.property(model, ({ labels, place, thresholds }) => {
      const inBucket = (index) =>
        labels.filter((_, position) => place[position] === index);
      const buckets = [1, 2, 3]
        .filter((index) => inBucket(index).length)
        .map((index) => ({
          name: `bucket-${index}`,
          threshold_ms: thresholds[index - 1],
          routes: inBucket(index).map((item) => route(item))
        }));
      const generated = generatedLatencyPolicy(
        parseLatencyPolicy(
          policy({ buckets, excluded: inBucket(0).map((item) => route(item)) })
        )
      );
      assert.deepEqual(
        generated.excluded,
        inBucket(0).toSorted(compareCodeUnits)
      );
      labels.forEach((item, position) => {
        const index = place[position];
        assert.deepEqual(
          generated.routes[item],
          index === 0
            ? undefined
            : { bucket: `bucket-${index}`, thresholdMs: thresholds[index - 1] }
        );
      });
      assert.deepEqual(
        Object.keys(generated.routes),
        Object.keys(generated.routes).toSorted(compareCodeUnits)
      );
    })
  );
});
