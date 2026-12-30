// API endpoint monitoring in each source stack: one dashboard, saved Logs
// Insights queries and the opt-in latency alarms of api-endpoint-alarms.json.
// The input is the API request record (README.md, "API endpoint monitoring"):
// the EMF metric 6529/Api Latency with the Environment and Route dimensions,
// and the same JSON line in the API log group for every other field,
// including the caller fields (Ip, UserAgent, Origin, Referer, Country).
import { FALLBACK_LABELS, formatFinding } from './api-routes.mjs';

export const API_NAMESPACE = '6529/Api';
export const API_METRIC = 'Latency';
export const API_RECORD_TYPE = '6529.api.request.v1';
export const ALARM_CATALOG = 'api-endpoint-alarms.json';
/** The endpoint the dashboard shows until another one is picked. */
export const DEFAULT_ENDPOINT = 'GET /api/waves/:id';
const ENVIRONMENTS = ['prod', 'staging'];

const ref = (name) => ({ Ref: name });
const sub = (value) => ({ 'Fn::Sub': value });
const topicActions = () => ({
  'Fn::If': ['HasAlarmTopic', [ref('ExistingAlarmTopicArn')], []]
});

// ---------------------------------------------------------------- alarms

const CATALOG_KEYS = ['schemaVersion', 'description', 'alarms'];
const REQUIRED_KEYS = [
  'name',
  'environments',
  'route',
  'statistic',
  'threshold_ms',
  'period_seconds',
  'evaluation_periods'
];
const ENTRY_KEYS = new Set([
  ...REQUIRED_KEYS,
  'datapoints_to_alarm',
  'min_samples'
]);
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,99}$/;
// CloudWatch percentiles take at most two decimals.
export const PERCENTILE = /^p[1-9]\d?(?:\.\d{1,2})?$/;
export const MAX_THRESHOLD_MS = 900_000;
const MAX_EVALUATION_SECONDS = 86_400;
const MAX_EVALUATION_PERIODS = 1440;
export const MAX_MIN_SAMPLES = 1_000_000;
/**
 * Alarm names under this prefix belong to the alarms the sync job keeps for
 * api-latency-policy.json; the catalog may not use it.
 */
export const LATENCY_POLICY_NAME_PREFIX = 'latency/';

export const isObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export const isIntegerIn = (value, min, max) =>
  Number.isInteger(value) && value >= min && value <= max;

export function keyErrors(value, known, required) {
  const errors = Object.keys(value)
    .filter((key) => !known.has(key))
    .map((key) => `unknown key "${key}"`);
  for (const key of required)
    if (!Object.hasOwn(value, key)) errors.push(`missing "${key}"`);
  return errors;
}

export function environmentsError(value) {
  if (!Array.isArray(value) || value.length === 0)
    return 'environments must list "prod", "staging" or both';
  const unknown = value.filter((item) => !ENVIRONMENTS.includes(item));
  if (unknown.length)
    return `unknown environment ${unknown.map((item) => JSON.stringify(item)).join(', ')}; use "prod", "staging" or both`;
  if (new Set(value).size !== value.length)
    return 'environments lists an environment twice';
  return undefined;
}

function nameError(value) {
  if (typeof value !== 'string' || !NAME.test(value))
    return 'name must be 1-100 letters, digits, _ . / or -, starting with a letter or digit';
  if (value.startsWith(LATENCY_POLICY_NAME_PREFIX))
    return `name must not start with "${LATENCY_POLICY_NAME_PREFIX}", which is reserved for the alarms of api-latency-policy.json`;
  return undefined;
}

const FIELD_CHECKS = {
  name: nameError,
  environments: environmentsError,
  route: (value) =>
    typeof value === 'string' && value.length > 0 && value.length <= 1024
      ? undefined
      : 'route must be a route label such as "GET /api/drops"',
  statistic: (value) =>
    typeof value === 'string' && PERCENTILE.test(value)
      ? undefined
      : 'statistic must be a percentile from p1 to p99.99, such as p95',
  threshold_ms: (value) =>
    isIntegerIn(value, 1, MAX_THRESHOLD_MS)
      ? undefined
      : `threshold_ms must be a whole number of milliseconds from 1 to ${MAX_THRESHOLD_MS}`,
  period_seconds: (value) =>
    isIntegerIn(value, 60, MAX_EVALUATION_SECONDS) && value % 60 === 0
      ? undefined
      : `period_seconds must be a multiple of 60 from 60 to ${MAX_EVALUATION_SECONDS}`,
  evaluation_periods: (value) =>
    isIntegerIn(value, 1, MAX_EVALUATION_PERIODS)
      ? undefined
      : `evaluation_periods must be a whole number from 1 to ${MAX_EVALUATION_PERIODS}`,
  datapoints_to_alarm: (value) =>
    isIntegerIn(value, 1, MAX_EVALUATION_PERIODS)
      ? undefined
      : `datapoints_to_alarm must be a whole number from 1 to ${MAX_EVALUATION_PERIODS}`,
  min_samples: (value) =>
    isIntegerIn(value, 1, MAX_MIN_SAMPLES)
      ? undefined
      : `min_samples must be a whole number from 1 to ${MAX_MIN_SAMPLES}`
};

function crossFieldErrors(entry) {
  const {
    period_seconds: period,
    evaluation_periods: evaluations,
    datapoints_to_alarm: datapoints
  } = entry;
  const errors = [];
  if (
    Number.isInteger(period) &&
    Number.isInteger(evaluations) &&
    period * evaluations > MAX_EVALUATION_SECONDS
  )
    errors.push(
      `period_seconds x evaluation_periods must not exceed ${MAX_EVALUATION_SECONDS} seconds (one day)`
    );
  if (
    Number.isInteger(datapoints) &&
    Number.isInteger(evaluations) &&
    datapoints > evaluations
  )
    errors.push('datapoints_to_alarm must not exceed evaluation_periods');
  return errors;
}

function entryErrors(entry) {
  if (!isObject(entry)) return ['must be an object'];
  const errors = keyErrors(entry, ENTRY_KEYS, REQUIRED_KEYS);
  for (const [key, check] of Object.entries(FIELD_CHECKS)) {
    const error = Object.hasOwn(entry, key) ? check(entry[key]) : undefined;
    if (error) errors.push(error);
  }
  return [...errors, ...crossFieldErrors(entry)];
}

/** CloudFormation logical ID: "identity-get-p95" -> ApiEndpointAlarmIdentityGetP95. */
function resourceId(name) {
  return `ApiEndpointAlarm${name
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('')}`;
}

function duplicateErrors(entries) {
  const names = new Map();
  const ids = new Map();
  const errors = [];
  entries.forEach((entry, index) => {
    if (!isObject(entry) || FIELD_CHECKS.name(entry.name)) return;
    const id = resourceId(entry.name).toLowerCase();
    if (names.has(entry.name))
      errors.push(
        `alarms[${index}]: duplicate name "${entry.name}" (also alarms[${names.get(entry.name)}])`
      );
    else if (ids.has(id))
      errors.push(
        `alarms[${index}]: name "${entry.name}" gives the same CloudFormation resource ID as alarms[${ids.get(id)}]; names must differ in their letters or digits`
      );
    if (!names.has(entry.name)) names.set(entry.name, index);
    if (!ids.has(id)) ids.set(id, index);
  });
  return errors;
}

function catalogErrors(catalog) {
  if (!isObject(catalog))
    return [
      'the file must hold an object with schemaVersion, description and alarms'
    ];
  const errors = keyErrors(catalog, new Set(CATALOG_KEYS), CATALOG_KEYS);
  if (Object.hasOwn(catalog, 'schemaVersion') && catalog.schemaVersion !== 1)
    errors.push('schemaVersion must be 1');
  if (
    Object.hasOwn(catalog, 'description') &&
    typeof catalog.description !== 'string'
  )
    errors.push('description must be a string');
  if (!Array.isArray(catalog.alarms)) {
    if (Object.hasOwn(catalog, 'alarms')) errors.push('alarms must be a list');
    return errors;
  }
  catalog.alarms.forEach((entry, index) => {
    const name =
      isObject(entry) && typeof entry.name === 'string'
        ? ` (${entry.name})`
        : '';
    for (const error of entryErrors(entry))
      errors.push(`alarms[${index}]${name}: ${error}`);
  });
  return [...errors, ...duplicateErrors(catalog.alarms)];
}

/**
 * Validates the parsed alarm catalog strictly and returns its alarms with
 * defaults applied. Throws one error that lists every problem.
 */
export function parseAlarmCatalog(catalog) {
  const errors = catalogErrors(catalog);
  if (errors.length)
    throw new Error(
      [
        `Invalid ${ALARM_CATALOG}:`,
        ...errors.map((error) => `- ${error}`)
      ].join('\n')
    );
  return catalog.alarms.map((entry) => ({
    id: resourceId(entry.name),
    name: entry.name,
    environments: [...entry.environments],
    route: entry.route,
    statistic: entry.statistic,
    thresholdMs: entry.threshold_ms,
    periodSeconds: entry.period_seconds,
    evaluationPeriods: entry.evaluation_periods,
    datapointsToAlarm: entry.datapoints_to_alarm ?? entry.evaluation_periods,
    minSamples: entry.min_samples
  }));
}

/**
 * Fails when an alarm names a route the API does not label: neither a
 * template label in the static inventory nor a fallback label.
 */
export function checkAlarmRoutes(alarms, scan) {
  const known = new Set([...scan.labels, ...FALLBACK_LABELS]);
  const missing = alarms.filter((alarm) => !known.has(alarm.route));
  if (!missing.length) return;
  const lines = [
    `${ALARM_CATALOG} names routes that are not in the API route inventory (node scripts/api-routes.mjs --list):`,
    ...missing.map((alarm) => `- ${alarm.name}: ${alarm.route}`)
  ];
  if (scan.unresolved.length)
    lines.push(
      'The inventory could not resolve these registrations; the route may be one of them:',
      ...scan.unresolved.map((finding) => `- ${formatFinding(finding)}`)
    );
  if (scan.excluded.length)
    lines.push(
      'These registrations get no route label, so their requests cannot be alarmed by route:',
      ...scan.excluded.map((finding) => `- ${formatFinding(finding)}`)
    );
  throw new Error(lines.join('\n'));
}

function describeAlarm(alarm) {
  const gate =
    alarm.minSamples === undefined
      ? ''
      : ` Periods with fewer than ${alarm.minSamples} requests are ignored.`;
  return `${alarm.statistic} latency of ${alarm.route} is at least ${alarm.thresholdMs} ms in ${alarm.datapointsToAlarm} of ${alarm.evaluationPeriods} periods of ${alarm.periodSeconds} seconds.${gate} Missing data keeps the current state. Entry "${alarm.name}" in ops/monitoring/${ALARM_CATALOG}.`;
}

function alarmResource(alarm) {
  const metric = {
    Namespace: API_NAMESPACE,
    MetricName: API_METRIC,
    Dimensions: [
      { Name: 'Environment', Value: ref('Environment') },
      { Name: 'Route', Value: alarm.route }
    ]
  };
  const stat = (Id, Stat) => ({
    Id,
    ReturnData: false,
    MetricStat: { Metric: metric, Period: alarm.periodSeconds, Stat }
  });
  // A percentile from a handful of requests is noise: the gate drops those
  // periods, and missing data never changes the alarm state.
  const source =
    alarm.minSamples === undefined
      ? {
          ...metric,
          ExtendedStatistic: alarm.statistic,
          Period: alarm.periodSeconds
        }
      : {
          Metrics: [
            stat('latency', alarm.statistic),
            stat('requests', 'SampleCount'),
            {
              Id: 'gated',
              Expression: `IF(requests >= ${alarm.minSamples}, latency)`,
              Label: `${alarm.statistic} latency with at least ${alarm.minSamples} requests`,
              ReturnData: true
            }
          ]
        };
  return {
    Type: 'AWS::CloudWatch::Alarm',
    Properties: {
      AlarmName: sub(`seize-monitoring-\${Environment}-api-${alarm.name}`),
      AlarmDescription: describeAlarm(alarm),
      ...source,
      EvaluationPeriods: alarm.evaluationPeriods,
      DatapointsToAlarm: alarm.datapointsToAlarm,
      Threshold: alarm.thresholdMs,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'ignore',
      AlarmActions: topicActions(),
      OKActions: topicActions()
    }
  };
}

// ------------------------------------------------------------- dashboard

/**
 * Text the dashboard variables replace. Each is a pattern variable, so it
 * reaches metric dimensions, expressions, log queries and titles alike; an
 * unreplaced placeholder shows as an empty widget, never as another
 * endpoint's data.
 */
export const PLACEHOLDERS = Object.freeze({
  endpoint: '__ENDPOINT__',
  percentile: '__PERCENTILE__',
  order: '__ORDER__',
  top: '__TOP__',
  tableSort: '__TABLE_SORT__',
  bucket: '__BUCKET__'
});
const P = PLACEHOLDERS;
const ENDPOINT_SEARCH = `{${API_NAMESPACE},Environment,Route} Environment="\${Environment}" MetricName="${API_METRIC}"`;

const options = (...values) =>
  values.map((value) =>
    Array.isArray(value)
      ? { value: value[0], label: value[1] }
      : { value, label: value }
  );

function variable(id, label, defaultValue, extra) {
  return {
    type: 'pattern',
    pattern: P[id],
    inputType: 'radio',
    id,
    label,
    defaultValue,
    visible: true,
    ...extra
  };
}

const VARIABLES = [
  variable('endpoint', 'Endpoint', DEFAULT_ENDPOINT, {
    inputType: 'select',
    search: ENDPOINT_SEARCH,
    populateFrom: 'Route'
  }),
  variable('percentile', 'Ranking percentile', 'p95', {
    values: options('p50', 'p90', 'p95', 'p99')
  }),
  variable('order', 'Order', 'DESC', {
    values: options(['DESC', 'Highest first'], ['ASC', 'Lowest first'])
  }),
  variable('top', 'Top', '10', { values: options('5', '10', '20', '50') }),
  variable('tableSort', 'Table sort', 'requests', {
    values: options('requests', 'p50', 'p90', 'p95', 'p99', 'max')
  }),
  variable('bucket', 'Log chart bucket', '5m', {
    values: options('1m', '5m', '15m', '1h', '1d')
  })
];

const LATENCY_ALARMS_NOTE =
  ' Latency alarms: one per busy route, named `seize-monitoring-${Environment}-api-latency/<route>`; thresholds in `ops/monitoring/api-latency-policy.json`.';
/** `latencyAlarms`: the latency policy keeps alarms in this environment. */
const guide = (latencyAlarms) =>
  [
    '## API endpoints (${Environment})',
    `Request records written by the API (\`${API_RECORD_TYPE}\`): the \`${API_NAMESPACE}\` \`${API_METRIC}\` metric per \`Route\` label, and the same record in the API log group for status, authentication, callers and timings.`,
    '**Endpoint** drives the lower half, down to its top user agents and source addresses. **Ranking percentile**, **Order** and **Top** drive the two rankings, and **Top** also sets the rows of those two caller tables; **Table sort** and **Order** sort the table; **Log chart bucket** sets the bins of the log charts. Metric widgets follow the dashboard period.',
    'Limits: the latency ranking uses metric SEARCH (at most 500 routes, only routes with data in the last two weeks; it ranks the average of per-period percentiles). Log widgets are exact but scan the log group on every refresh. Saved queries: Logs Insights, folder `seize-monitoring-${Environment}/api-endpoints`.' +
      (latencyAlarms ? LATENCY_ALARMS_NOTE : '') +
      ' Guide: `ops/monitoring/README.md`, "API endpoint monitoring".'
  ].join('\n\n');

const LATENCY_COLUMNS =
  'count(*) as requests, pct(Latency, 50) as p50, pct(Latency, 90) as p90, pct(Latency, 95) as p95, pct(Latency, 99) as p99, max(Latency) as max';
const RECORDS = `_type = "${API_RECORD_TYPE}"`;
const ENDPOINT_RECORDS = `${RECORDS} and Route = "${P.endpoint}"`;
// A record without the field (no header sent, or written before the caller
// fields existed) is grouped as "(none)" rather than left as an empty key.
const CALLER_KEYS = Object.freeze({
  userAgent: 'coalesce(UserAgent, "(none)") as user_agent',
  ip: 'coalesce(Ip, "(none)") as ip'
});
const AUTHENTICATED_COUNT = 'sum(Authenticated = "true") as authenticated';
const CALLER_TIMES = 'min(@timestamp) as first, max(@timestamp) as last';

function widget(type, [x, y, width, height], properties) {
  return { type, x, y, width, height, properties };
}

function metricWidget(position, title, metrics, yAxisLabel) {
  return widget('metric', position, {
    title,
    view: 'timeSeries',
    stacked: false,
    region: '${AWS::Region}',
    metrics,
    yAxis: { left: { label: yAxisLabel, showUnits: false, min: 0 } }
  });
}

function logWidget(position, title, logGroup, lines, view = 'table') {
  const [first, ...rest] = lines;
  return widget('log', position, {
    title,
    region: '${AWS::Region}',
    view,
    query: [`SOURCE '${logGroup}' | ${first}`, ...rest].join('\n| ')
  });
}

function rankingWidgets(apiFunction) {
  return [
    // SEARCH also returns the routes that had requests in the last two weeks
    // but none in the range. Their series are empty: an ascending SORT puts
    // them first, and a descending one fills the top N with them when fewer
    // routes had requests. REMOVE_EMPTY drops them before the sort.
    metricWidget(
      [0, 3, 12, 8],
      `Endpoints by ${P.percentile} latency, top ${P.top}`,
      [
        [
          {
            expression: `SORT(REMOVE_EMPTY(SEARCH('${ENDPOINT_SEARCH}', '${P.percentile}')), AVG, ${P.order}, ${P.top})`,
            id: 'ranked',
            label: "${!PROP('Dim.Route')}"
          }
        ]
      ],
      'ms'
    ),
    // Metrics Insights ranks every route (no 500-route SEARCH cap) but has no
    // percentiles. ORDER BY reduces each series to one value: SUM() is the
    // route's requests in the range, while COUNT() would count the periods
    // that had any. PERIOD() needs a single series, hence the Lambda metric.
    metricWidget(
      [12, 3, 12, 8],
      `Endpoints by requests per minute, top ${P.top}`,
      [
        [
          {
            expression: `SELECT COUNT(${API_METRIC}) FROM SCHEMA("${API_NAMESPACE}", Environment, Route) WHERE Environment = '\${Environment}' GROUP BY Route ORDER BY SUM() ${P.order} LIMIT ${P.top}`,
            id: 'requests',
            visible: false
          }
        ],
        [
          'AWS/Lambda',
          'Invocations',
          'FunctionName',
          apiFunction,
          { id: 'invocations', stat: 'Sum', visible: false }
        ],
        [
          {
            expression: 'requests * 60 / PERIOD(invocations)',
            id: 'rpm',
            label: '${!LABEL}'
          }
        ]
      ],
      'requests per minute'
    )
  ];
}

function endpointMetricWidgets() {
  const latency = (stat, extra) => [
    API_NAMESPACE,
    API_METRIC,
    'Environment',
    '${Environment}',
    'Route',
    P.endpoint,
    { stat, ...extra }
  ];
  return [
    metricWidget(
      [0, 20, 12, 7],
      `${P.endpoint}: latency percentiles`,
      ['p50', 'p90', 'p95', 'p99'].map((stat) =>
        latency(stat, { label: stat })
      ),
      'ms'
    ),
    metricWidget(
      [12, 20, 12, 7],
      `${P.endpoint}: requests per minute`,
      [
        latency('SampleCount', { id: 'samples', visible: false }),
        [
          {
            expression: 'samples * 60 / PERIOD(samples)',
            id: 'rpm',
            label: 'Requests per minute'
          }
        ]
      ],
      'requests per minute'
    )
  ];
}

function endpointLogWidgets(logGroup) {
  const filter = `filter ${ENDPOINT_RECORDS}`;
  const statusClasses = ['2xx', '3xx', '4xx', '5xx']
    .map((name) => `sum(strcontains(StatusClass, "${name}")) as status_${name}`)
    .join(', ');
  return [
    logWidget(
      [0, 27, 12, 7],
      `${P.endpoint}: requests by status class per ${P.bucket}`,
      logGroup,
      [filter, `stats ${statusClasses} by bin(${P.bucket})`],
      'timeSeries'
    ),
    logWidget(
      [12, 27, 12, 7],
      `${P.endpoint}: authenticated and unauthenticated requests per ${P.bucket}`,
      logGroup,
      [
        filter,
        `stats sum(strcontains(Authenticated, "true")) as authenticated, sum(strcontains(Authenticated, "false")) as unauthenticated by bin(${P.bucket})`
      ],
      'timeSeries'
    ),
    logWidget(
      [0, 34, 8, 6],
      `${P.endpoint}: latency (ms) by authentication`,
      logGroup,
      [filter, `stats ${LATENCY_COLUMNS} by Authenticated`]
    ),
    logWidget([8, 34, 16, 6], `${P.endpoint}: slowest requests`, logGroup, [
      filter,
      'fields @timestamp, Status, Latency, SqlOps, SqlMs, SqlAcquireMs, Authenticated, Path, RequestId, Timings',
      'sort Latency desc',
      'limit 50'
    ]),
    // The caller fields are log fields only, so callers are counted here.
    logWidget([0, 40, 12, 7], `${P.endpoint}: top user agents`, logGroup, [
      filter,
      `fields ${CALLER_KEYS.userAgent}`,
      `stats count(*) as requests, count_distinct(Ip) as ips, ${AUTHENTICATED_COUNT} by user_agent`,
      'sort requests desc',
      `limit ${P.top}`
    ]),
    logWidget(
      [12, 40, 12, 7],
      `${P.endpoint}: top source addresses (Ip)`,
      logGroup,
      [
        filter,
        `fields ${CALLER_KEYS.ip}`,
        'stats count(*) as requests, count_distinct(UserAgent) as user_agents, latest(UserAgent) as last_user_agent, latest(Country) as country by ip',
        'sort requests desc',
        `limit ${P.top}`
      ]
    )
  ];
}

export function dashboardBody({
  apiFunction,
  logGroup,
  latencyAlarms = false
}) {
  return {
    start: '-PT3H',
    periodOverride: 'auto',
    variables: VARIABLES,
    widgets: [
      widget('text', [0, 0, 24, 3], { markdown: guide(latencyAlarms) }),
      ...rankingWidgets(apiFunction),
      logWidget(
        [0, 11, 24, 9],
        'All endpoints: requests and latency (ms)',
        logGroup,
        [
          `filter ${RECORDS}`,
          `stats ${LATENCY_COLUMNS} by Route`,
          `sort ${P.tableSort} ${P.order}`,
          'limit 1000'
        ]
      ),
      ...endpointMetricWidgets(),
      ...endpointLogWidgets(logGroup)
    ]
  };
}

// --------------------------------------------------------- saved queries

const EXAMPLE_FILTER = `filter ${RECORDS} and Route = "${DEFAULT_ENDPOINT}"`;
/** Saved Logs Insights queries: [resource suffix, name, query lines]. */
export const SAVED_QUERIES = Object.freeze([
  [
    'AllEndpoints',
    'All endpoints - requests and latency',
    [
      '# Requests and latency percentiles (ms) per route label.',
      '# To rank by another column, edit the sort line: requests, p50, p90, p95, p99 or max; desc or asc.',
      `filter ${RECORDS}`,
      `| stats ${LATENCY_COLUMNS} by Route`,
      '| sort requests desc',
      '| limit 1000'
    ]
  ],
  [
    'EndpointOverTime',
    'One endpoint - latency over time',
    [
      '# Requests and latency percentiles (ms) of one route label over time.',
      "# Edit the Route value (a label from the dashboard's Endpoint list) and the bin size.",
      EXAMPLE_FILTER,
      '| stats count(*) as requests, pct(Latency, 50) as p50, pct(Latency, 95) as p95, pct(Latency, 99) as p99 by bin(5m)'
    ]
  ],
  [
    'EndpointAuthentication',
    'One endpoint - authenticated vs unauthenticated',
    [
      '# Requests and latency (ms) of one route label, split by a valid access token.',
      '# Edit the Route value. Add ", bin(1h)" after "by Authenticated" to see the split over time.',
      EXAMPLE_FILTER,
      `| stats ${LATENCY_COLUMNS} by Authenticated`
    ]
  ],
  [
    'StatusClasses',
    'All endpoints - status classes',
    [
      '# Requests per status class and route label, most server errors first.',
      `filter ${RECORDS}`,
      `| stats count(*) as requests, ${['2xx', '3xx', '4xx', '5xx']
        .map(
          (name) => `sum(strcontains(StatusClass, "${name}")) as status_${name}`
        )
        .join(', ')} by Route`,
      '| sort status_5xx desc',
      '| limit 1000'
    ]
  ],
  [
    'SlowRequests',
    'Slow requests with timings',
    [
      '# Requests slower than SLOW_API_REQUEST_THRESHOLD (default 1 s; Level "warn"), slowest first, with their timings.',
      '# To narrow to one endpoint, add: and Route = "GET /api/..." to the filter line.',
      `filter ${RECORDS} and Level = "warn"`,
      '| fields @timestamp, Route, Status, Latency, SqlOps, SqlMs, SqlAcquireMs, SqlAcquireMaxMs, Authenticated, Path, RequestId, Timings',
      '| sort Latency desc',
      '| limit 200'
    ]
  ],
  [
    'RequestsByPath',
    'Find requests by path',
    [
      '# Requests whose path (with query string) contains the text in quotes; replaces searching for [API_REQUEST] lines.',
      `filter ${RECORDS} and Path like "/api/identities/"`,
      '| fields @timestamp, Method, Path, Route, Status, Latency, Authenticated, Ip, Country, UserAgent, Origin, Referer, RequestId',
      '| sort @timestamp desc',
      '| limit 200'
    ]
  ],
  [
    'CallersByUserAgent',
    'One endpoint - callers by user agent',
    [
      '# Requests to one route label per user agent, most first, with their source addresses and how many carried a valid access token.',
      '# Edit the Route value. A record without a User-Agent, or from before the caller fields existed, counts as (none).',
      EXAMPLE_FILTER,
      `| fields ${CALLER_KEYS.userAgent}`,
      `| stats count(*) as requests, count_distinct(Ip) as ips, count_distinct(Country) as countries, ${AUTHENTICATED_COUNT}, ${CALLER_TIMES} by user_agent`,
      '| sort requests desc',
      '| limit 100'
    ]
  ],
  [
    'CallersByIp',
    'One endpoint - callers by IP',
    [
      '# Requests to one route label per source address (Ip, the address the rate limiter uses), most first, with the last user agent and country.',
      '# Edit the Route value. Many people can share one address (NAT, VPN, mobile networks); server-side rendering calls from its server.',
      EXAMPLE_FILTER,
      `| fields ${CALLER_KEYS.ip}`,
      `| stats count(*) as requests, count_distinct(UserAgent) as user_agents, latest(UserAgent) as last_user_agent, latest(Country) as country, sum(Status = 429) as rate_limited, ${CALLER_TIMES} by ip`,
      '| sort requests desc',
      '| limit 100'
    ]
  ],
  [
    'IpOverTime',
    'One IP - requests over time',
    [
      '# What one source address called: requests per route label and 15-minute bin, newest first.',
      '# Edit the Ip value, copied from a callers query or the dashboard, and the bin size. 192.0.2.10 is an example address.',
      `filter ${RECORDS} and Ip = "192.0.2.10"`,
      '| stats count(*) as requests, count_distinct(UserAgent) as user_agents, sum(StatusClass = "4xx") as status_4xx, sum(Status = 429) as rate_limited by bin(15m) as time, Route',
      '| sort time desc, requests desc',
      '| limit 1000'
    ]
  ]
]);

/**
 * Every API endpoint monitoring resource of one environment's source stack.
 * `alarms` come from parseAlarmCatalog; only those listing the environment
 * become alarms.
 */
export function apiEndpointResources({
  environment,
  alarms,
  apiFunction,
  latencyAlarms = false
}) {
  const logGroup = `/aws/lambda/${apiFunction}`;
  const resources = {
    ApiEndpointsDashboard: {
      Type: 'AWS::CloudWatch::Dashboard',
      Properties: {
        DashboardName: sub('seize-monitoring-${Environment}-api-endpoints'),
        DashboardBody: sub(
          JSON.stringify(
            dashboardBody({ apiFunction, logGroup, latencyAlarms })
          )
        )
      }
    }
  };
  for (const [suffix, name, lines] of SAVED_QUERIES)
    resources[`ApiEndpointsQuery${suffix}`] = {
      Type: 'AWS::Logs::QueryDefinition',
      Properties: {
        Name: sub(`seize-monitoring-\${Environment}/api-endpoints/${name}`),
        LogGroupNames: [logGroup],
        QueryString: lines.join('\n')
      }
    };
  for (const alarm of alarms)
    if (alarm.environments.includes(environment))
      resources[alarm.id] = alarmResource(alarm);
  return resources;
}
