import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ALARM_CATALOG,
  DEFAULT_ENDPOINT,
  PLACEHOLDERS,
  SAVED_QUERIES,
  apiEndpointResources,
  checkAlarmRoutes,
  dashboardBody,
  parseAlarmCatalog
} from './api-endpoints.mjs';
import { compareCodeUnits, scanApiRoutes } from './api-routes.mjs';

const ROUTE = 'GET /api/identities/:identity_key';
const catalog = (alarms) => ({
  schemaVersion: 1,
  description: 'fixture',
  alarms
});
function entry(overrides = {}) {
  const value = {
    name: 'identity-get-p95',
    environments: ['prod'],
    route: ROUTE,
    statistic: 'p95',
    threshold_ms: 2000,
    period_seconds: 60,
    evaluation_periods: 10,
    datapoints_to_alarm: 10,
    min_samples: 50,
    ...overrides
  };
  for (const [key, field] of Object.entries(value))
    if (field === undefined) delete value[key];
  return value;
}
const resourcesFor = (environment, entries) =>
  apiEndpointResources({
    environment,
    alarms: parseAlarmCatalog(catalog(entries)),
    apiFunction: 'seizeAPI'
  });
const alarmIds = (resources) =>
  Object.keys(resources).filter(
    (id) => resources[id].Type === 'AWS::CloudWatch::Alarm'
  );
const scan = {
  labels: [ROUTE, 'GET /api/drops'],
  routes: [],
  unresolved: [],
  excluded: []
};
const actions = {
  'Fn::If': ['HasAlarmTopic', [{ Ref: 'ExistingAlarmTopicArn' }], []]
};
const dimensions = [
  { Name: 'Environment', Value: { Ref: 'Environment' } },
  { Name: 'Route', Value: ROUTE }
];
const sorted = (values) => [...values].sort(compareCodeUnits);

test('the shipped catalog is valid and empty', () => {
  const shipped = JSON.parse(
    readFileSync(new URL(`../${ALARM_CATALOG}`, import.meta.url), 'utf8')
  );
  assert.deepEqual(parseAlarmCatalog(shipped), []);
  for (const environment of ['prod', 'staging'])
    assert.deepEqual(alarmIds(resourcesFor(environment, [])), []);
});

test('catalog entries become alarms only in the environments they list', () => {
  const entries = [
    entry({ name: 'prod-only', environments: ['prod'] }),
    entry({
      name: 'staging_only',
      environments: ['staging'],
      route: 'GET /api/drops'
    }),
    entry({ name: 'both.envs', environments: ['staging', 'prod'] })
  ];

  assert.deepEqual(alarmIds(resourcesFor('prod', entries)), [
    'ApiEndpointAlarmProdOnly',
    'ApiEndpointAlarmBothEnvs'
  ]);
  assert.deepEqual(alarmIds(resourcesFor('staging', entries)), [
    'ApiEndpointAlarmStagingOnly',
    'ApiEndpointAlarmBothEnvs'
  ]);
});

test('without min_samples the alarm watches the percentile directly', () => {
  const resources = resourcesFor('prod', [
    entry({ min_samples: undefined, datapoints_to_alarm: undefined })
  ]);

  assert.deepEqual(resources.ApiEndpointAlarmIdentityGetP95, {
    Type: 'AWS::CloudWatch::Alarm',
    Properties: {
      AlarmName: {
        'Fn::Sub': 'seize-monitoring-${Environment}-api-identity-get-p95'
      },
      AlarmDescription:
        'p95 latency of GET /api/identities/:identity_key is at least 2000 ms in 10 of 10 periods of 60 seconds. Missing data keeps the current state. Entry "identity-get-p95" in ops/monitoring/api-endpoint-alarms.json.',
      Namespace: '6529/Api',
      MetricName: 'Latency',
      Dimensions: dimensions,
      ExtendedStatistic: 'p95',
      Period: 60,
      EvaluationPeriods: 10,
      DatapointsToAlarm: 10,
      Threshold: 2000,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'ignore',
      AlarmActions: actions,
      OKActions: actions
    }
  });
});

test('min_samples drops periods with too few requests instead of alarming on them', () => {
  const resources = resourcesFor('prod', [
    entry({ statistic: 'p99.9', datapoints_to_alarm: 8 })
  ]);
  const metric = {
    Namespace: '6529/Api',
    MetricName: 'Latency',
    Dimensions: dimensions
  };

  const alarm = resources.ApiEndpointAlarmIdentityGetP95.Properties;
  assert.deepEqual(alarm.Metrics, [
    {
      Id: 'latency',
      ReturnData: false,
      MetricStat: { Metric: metric, Period: 60, Stat: 'p99.9' }
    },
    {
      Id: 'requests',
      ReturnData: false,
      MetricStat: { Metric: metric, Period: 60, Stat: 'SampleCount' }
    },
    {
      Id: 'gated',
      Expression: 'IF(requests >= 50, latency)',
      Label: 'p99.9 latency with at least 50 requests',
      ReturnData: true
    }
  ]);
  assert.equal(alarm.Namespace, undefined);
  assert.equal(alarm.ExtendedStatistic, undefined);
  assert.equal(alarm.DatapointsToAlarm, 8);
  assert.equal(alarm.TreatMissingData, 'ignore');
  assert.match(
    alarm.AlarmDescription,
    / in 8 of 10 periods of 60 seconds\. Periods with fewer than 50 requests are ignored\. /
  );
});

test('the catalog is validated strictly', () => {
  const invalid = [
    [
      catalog([entry({ colour: 'red' })]),
      'alarms[0] (identity-get-p95): unknown key "colour"'
    ],
    [
      catalog([entry({ route: undefined })]),
      'alarms[0] (identity-get-p95): missing "route"'
    ],
    [
      catalog([entry(), entry()]),
      'alarms[1]: duplicate name "identity-get-p95" (also alarms[0])'
    ],
    [
      catalog([entry({ name: 'a-b' }), entry({ name: 'a.b' })]),
      'alarms[1]: name "a.b" gives the same CloudFormation resource ID as alarms[0]'
    ],
    [catalog([entry({ name: 'bad name' })]), 'name must be 1-100 letters'],
    [
      catalog([entry({ name: 'latency/drops' })]),
      'name must not start with "latency/", which is reserved for the alarms of api-latency-policy.json'
    ],
    [catalog([entry({ name: '-leading' })]), 'name must be 1-100 letters'],
    [catalog([entry({ name: 'x'.repeat(101) })]), 'name must be 1-100 letters'],
    [
      catalog([entry({ environments: ['production'] })]),
      'unknown environment "production"'
    ],
    [catalog([entry({ environments: [] })]), 'environments must list'],
    [catalog([entry({ environments: 'prod' })]), 'environments must list'],
    [
      catalog([entry({ environments: ['prod', 'prod'] })]),
      'environments lists an environment twice'
    ],
    [catalog([entry({ route: '' })]), 'route must be a route label'],
    ...['p100', 'p0', 'p05', 'Average', '95', 'p95.123', 'P95', 'tm99'].map(
      (statistic) => [
        catalog([entry({ statistic })]),
        'statistic must be a percentile'
      ]
    ),
    ...[0, -1, 1.5, '2000', 900_001].map((threshold_ms) => [
      catalog([entry({ threshold_ms })]),
      'threshold_ms must be a whole number'
    ]),
    ...[0, 30, 90, 86_460].map((period_seconds) => [
      catalog([entry({ period_seconds })]),
      'period_seconds must be a multiple of 60'
    ]),
    [
      catalog([entry({ evaluation_periods: 0 })]),
      'evaluation_periods must be a whole number'
    ],
    [
      catalog([
        entry({
          period_seconds: 3600,
          evaluation_periods: 25,
          datapoints_to_alarm: 25
        })
      ]),
      'period_seconds x evaluation_periods must not exceed 86400 seconds'
    ],
    [
      catalog([entry({ evaluation_periods: 5, datapoints_to_alarm: 6 })]),
      'datapoints_to_alarm must not exceed evaluation_periods'
    ],
    [
      catalog([entry({ datapoints_to_alarm: 0 })]),
      'datapoints_to_alarm must be a whole number'
    ],
    [
      catalog([entry({ min_samples: 0 })]),
      'min_samples must be a whole number'
    ],
    [
      catalog([entry({ min_samples: '50' })]),
      'min_samples must be a whole number'
    ],
    [catalog(['entry']), 'alarms[0]: must be an object'],
    [{ ...catalog([]), extra: true }, 'unknown key "extra"'],
    [{ ...catalog([]), schemaVersion: 2 }, 'schemaVersion must be 1'],
    [{ schemaVersion: 1, description: 'fixture' }, 'missing "alarms"'],
    [{ ...catalog([]), alarms: {} }, 'alarms must be a list'],
    [[], 'the file must hold an object']
  ];
  for (const [input, message] of invalid)
    assert.throws(
      () => parseAlarmCatalog(input),
      (error) => {
        assert.ok(error.message.startsWith(`Invalid ${ALARM_CATALOG}:\n- `));
        assert.ok(
          error.message.includes(message),
          `${message}\n${error.message}`
        );
        return true;
      }
    );
});

test('every catalog problem is reported at once', () => {
  assert.throws(
    () =>
      parseAlarmCatalog(
        catalog([
          entry({ statistic: 'Average', environments: ['dev'] }),
          entry({ name: 'second', threshold_ms: 0 })
        ])
      ),
    (error) => {
      assert.equal(
        error.message,
        [
          `Invalid ${ALARM_CATALOG}:`,
          '- alarms[0] (identity-get-p95): unknown environment "dev"; use "prod", "staging" or both',
          '- alarms[0] (identity-get-p95): statistic must be a percentile from p1 to p99.99, such as p95',
          '- alarms[1] (second): threshold_ms must be a whole number of milliseconds from 1 to 900000'
        ].join('\n')
      );
      return true;
    }
  );
});

test('alarms must name a labelled route; the error lists what the inventory could not resolve', () => {
  checkAlarmRoutes(
    parseAlarmCatalog(
      catalog([
        entry(),
        entry({ name: 'rate-limited', route: '(rate limited)' })
      ])
    ),
    scan
  );
  const alarms = parseAlarmCatalog(
    catalog([entry({ route: 'GET /api/missing' })])
  );

  assert.throws(
    () =>
      checkAlarmRoutes(alarms, {
        ...scan,
        unresolved: [
          {
            file: 'src/api-serverless/src/app.ts',
            line: 7,
            reason: 'route path is not a string constant the scan can resolve'
          }
        ],
        excluded: [
          {
            file: 'src/api-serverless/src/app.ts',
            line: 9,
            reason:
              'route path is not a string (array or RegExp): no template label'
          }
        ]
      }),
    (error) => {
      assert.equal(
        error.message,
        [
          'api-endpoint-alarms.json names routes that are not in the API route inventory (node scripts/api-routes.mjs --list):',
          '- identity-get-p95: GET /api/missing',
          'The inventory could not resolve these registrations; the route may be one of them:',
          '- src/api-serverless/src/app.ts:7: route path is not a string constant the scan can resolve',
          'These registrations get no route label, so their requests cannot be alarmed by route:',
          '- src/api-serverless/src/app.ts:9: route path is not a string (array or RegExp): no template label'
        ].join('\n')
      );
      return true;
    }
  );
});

test('dashboard variables replace every placeholder and the widgets fit the grid', () => {
  const body = dashboardBody({
    apiFunction: 'seizeAPI',
    logGroup: '/aws/lambda/seizeAPI'
  });
  const widgets = JSON.stringify(body.widgets);
  const patterns = body.variables.map((variable) => variable.pattern);

  assert.deepEqual(sorted(patterns), sorted(Object.values(PLACEHOLDERS)));
  assert.deepEqual(
    sorted(new Set(widgets.match(/__[A-Z_]+__/g))),
    sorted(patterns)
  );
  assert.equal(new Set(body.variables.map((variable) => variable.id)).size, 6);
  for (const variable of body.variables) {
    assert.equal(variable.type, 'pattern');
    assert.match(variable.id, /^[0-9A-Za-z_-]{1,32}$/);
    assert.ok(variable.label.length <= 30, variable.label);
    assert.match(variable.pattern, /^__[A-Z_]+__$/);
    if (variable.values)
      assert.ok(
        variable.values.some(({ value }) => value === variable.defaultValue),
        variable.id
      );
    else
      assert.deepEqual(
        {
          inputType: variable.inputType,
          search: variable.search,
          populateFrom: variable.populateFrom,
          defaultValue: variable.defaultValue
        },
        {
          inputType: 'select',
          search:
            '{6529/Api,Environment,Route} Environment="${Environment}" MetricName="Latency"',
          populateFrom: 'Route',
          defaultValue: DEFAULT_ENDPOINT
        }
      );
  }
  const cells = new Set();
  for (const widget of body.widgets) {
    assert.ok(
      widget.x >= 0 && widget.width > 0 && widget.x + widget.width <= 24
    );
    for (let x = widget.x; x < widget.x + widget.width; x++)
      for (let y = widget.y; y < widget.y + widget.height; y++) {
        assert.ok(!cells.has(`${x},${y}`), `widgets overlap at ${x},${y}`);
        cells.add(`${x},${y}`);
      }
    if (widget.type === 'text') continue;
    assert.equal(widget.properties.region, '${AWS::Region}');
    // Metric widgets follow the dashboard period.
    assert.equal(widget.properties.period, undefined);
    if (widget.type === 'log')
      assert.ok(
        widget.properties.query.startsWith(
          `SOURCE '/aws/lambda/seizeAPI' | filter _type = "6529.api.request.v1"`
        ),
        widget.properties.query
      );
  }
});

test('the dashboard guide names the latency alarms only where the policy keeps them', () => {
  const guide = (latencyAlarms) =>
    dashboardBody({
      apiFunction: 'seizeAPI',
      logGroup: '/aws/lambda/seizeAPI',
      latencyAlarms
    }).widgets[0].properties.markdown;
  const note =
    'Latency alarms: one per busy route, named `seize-monitoring-${Environment}-api-latency/<route>`';
  assert.ok(guide(true).includes(note));
  assert.equal(guide(false).includes('api-latency'), false);
  assert.equal(guide(undefined), guide(false));
  // Only that note differs.
  assert.equal(
    guide(true).replace(/ Latency alarms: [^.]*\.json`\./, ''),
    guide(false)
  );
  const resources = (latencyAlarms) =>
    JSON.stringify(
      apiEndpointResources({
        environment: 'prod',
        alarms: [],
        apiFunction: 'seizeAPI',
        latencyAlarms
      }).ApiEndpointsDashboard
    );
  assert.ok(resources(true).includes('api-latency/<route>'));
  assert.equal(resources(false).includes('api-latency'), false);
});

test('the latency ranking leaves out routes without requests in the range', () => {
  const body = dashboardBody({
    apiFunction: 'seizeAPI',
    logGroup: '/aws/lambda/seizeAPI'
  });
  const rankings = body.widgets
    .flatMap((widget) => widget.properties.metrics ?? [])
    .flat()
    .map((entry) => entry?.expression ?? '')
    .filter((expression) => expression.startsWith('SORT('));
  assert.equal(rankings.length, 1);
  // SEARCH returns every route with data in the last two weeks. Without
  // REMOVE_EMPTY, the ones idle in the range come back as empty series: first
  // in ascending order, and after the busy ones in descending order.
  assert.match(
    rankings[0],
    new RegExp(
      `^SORT\\(REMOVE_EMPTY\\(SEARCH\\('[^']+', '${PLACEHOLDERS.percentile}'\\)\\), AVG, ${PLACEHOLDERS.order}, ${PLACEHOLDERS.top}\\)$`
    )
  );
});

test('the requests ranking orders routes by their requests in the range', () => {
  const body = dashboardBody({
    apiFunction: 'seizeAPI',
    logGroup: '/aws/lambda/seizeAPI'
  });
  const queries = body.widgets
    .flatMap((widget) => widget.properties.metrics ?? [])
    .flat()
    .map((entry) => entry?.expression ?? '')
    .filter((expression) => expression.startsWith('SELECT '));
  assert.equal(queries.length, 1);
  // In ORDER BY, SUM() adds the per-period request counts; COUNT() would
  // count the periods with any request, so a burst would rank below a trickle.
  assert.match(
    queries[0],
    new RegExp(`ORDER BY SUM\\(\\) ${PLACEHOLDERS.order} LIMIT ${PLACEHOLDERS.top}$`)
  );
});

test('caller fields are counted in log widgets and saved queries, never in a metric', () => {
  const body = dashboardBody({
    apiFunction: 'seizeAPI',
    logGroup: '/aws/lambda/seizeAPI'
  });
  const callerField = /\b(?:Ip|UserAgent|Origin|Referer|Country)\b/;
  // A caller field as a metric dimension would make one series per caller.
  for (const widget of body.widgets.filter(({ type }) => type === 'metric'))
    assert.doesNotMatch(JSON.stringify(widget), callerField);
  const callers = body.widgets.filter(
    ({ type, properties }) =>
      type === 'log' && callerField.test(properties.query)
  );
  assert.deepEqual(
    callers.map(({ properties }) => properties.title),
    [
      `${PLACEHOLDERS.endpoint}: top user agents`,
      `${PLACEHOLDERS.endpoint}: top source addresses (Ip)`
    ]
  );
  for (const [widget, key, field] of [
    [callers[0], 'user_agent', 'UserAgent'],
    [callers[1], 'ip', 'Ip']
  ]) {
    const lines = widget.properties.query.split('\n| ');
    assert.equal(
      lines[0],
      `SOURCE '/aws/lambda/seizeAPI' | filter _type = "6529.api.request.v1" and Route = "${PLACEHOLDERS.endpoint}"`
    );
    assert.equal(lines[1], `fields coalesce(${field}, "(none)") as ${key}`);
    assert.match(lines[2], new RegExp(`^stats count\\(\\*\\) as requests, .* by ${key}$`));
    assert.deepEqual(lines.slice(3), [
      'sort requests desc',
      `limit ${PLACEHOLDERS.top}`
    ]);
  }
  const queries = new Map(
    SAVED_QUERIES.map(([suffix, , lines]) => [suffix, lines.join('\n')])
  );
  for (const suffix of ['CallersByUserAgent', 'CallersByIp', 'IpOverTime'])
    assert.ok(queries.has(suffix), suffix);
  assert.match(
    queries.get('RequestsByPath'),
    /\| fields .*\bIp, Country, UserAgent, Origin, Referer, RequestId$/m
  );
  assert.match(queries.get('CallersByUserAgent'), /\bby user_agent$/m);
  assert.match(queries.get('CallersByIp'), /\bby ip$/m);
  assert.match(queries.get('IpOverTime'), /^filter .* and Ip = "192\.0\.2\.10"$/m);
  assert.match(queries.get('IpOverTime'), /\bby bin\(15m\) as time, Route$/m);
  // Examples use documentation addresses (RFC 5737), never a real one.
  const text = JSON.stringify([body, SAVED_QUERIES]);
  for (const address of text.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? [])
    assert.match(
      address,
      /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$/,
      address
    );
});

test('the dashboard and saved queries default to an endpoint the API has today', () => {
  assert.ok(scanApiRoutes().labels.includes(DEFAULT_ENDPOINT));
  const examples = SAVED_QUERIES.flatMap(
    ([, , lines]) => lines.join('\n').match(/Route = "[^"]+"/g) ?? []
  );
  assert.ok(examples.length > 0);
  for (const example of examples)
    assert.ok(
      [`Route = "${DEFAULT_ENDPOINT}"`, 'Route = "GET /api/..."'].includes(
        example
      ),
      example
    );
});

test('Fn::Sub sees only template references and the saved queries read the API log group', () => {
  const resources = resourcesFor('staging', []);
  const body =
    resources.ApiEndpointsDashboard.Properties.DashboardBody['Fn::Sub'];

  assert.deepEqual(
    sorted(new Set(body.match(/\$\{[^}]*\}/g))),
    sorted([
      '${Environment}',
      '${AWS::Region}',
      "${!PROP('Dim.Route')}",
      '${!LABEL}'
    ])
  );
  assert.deepEqual(resources.ApiEndpointsDashboard.Properties.DashboardName, {
    'Fn::Sub': 'seize-monitoring-${Environment}-api-endpoints'
  });
  const queries = Object.values(resources).filter(
    (resource) => resource.Type === 'AWS::Logs::QueryDefinition'
  );
  assert.equal(queries.length, SAVED_QUERIES.length);
  for (const { Properties: query } of queries) {
    assert.match(
      query.Name['Fn::Sub'],
      /^seize-monitoring-\$\{Environment\}\/api-endpoints\/[^:*/]+$/
    );
    assert.deepEqual(query.LogGroupNames, ['/aws/lambda/seizeAPI']);
    assert.match(
      query.QueryString,
      /^filter _type = "6529\.api\.request\.v1"/m
    );
    assert.ok(query.QueryString.length <= 10_000);
  }
});
