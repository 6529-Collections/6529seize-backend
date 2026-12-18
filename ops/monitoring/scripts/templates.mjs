import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  ALARM_CATALOG,
  apiEndpointResources,
  checkAlarmRoutes,
  parseAlarmCatalog
} from './api-endpoints.mjs';
import {
  LATENCY_POLICY,
  LATENCY_POLICY_GENERATED,
  checkPolicyRoutes,
  generatedLatencyPolicy,
  parseLatencyPolicy
} from './api-latency-policy.mjs';
import { scanApiRoutes } from './api-routes.mjs';
import { loopPolicies } from './loop-policies.mjs';

const base = new URL('../', import.meta.url);
const catalog = JSON.parse(
  await readFile(new URL('../../src/config/deploy-services.json', base), 'utf8')
);
const loopInventory = Object.fromEntries(
  await Promise.all(
    ['prod', 'staging'].map(async (env) => [
      env,
      await loopPolicies(catalog, env)
    ])
  )
);
const inventoryPath = new URL('src/loop-policies.generated.json', base);
const inventorySource = `${JSON.stringify(loopInventory, null, 2)}\n`;
if (process.argv.includes('--check')) {
  if ((await readFile(inventoryPath, 'utf8')) !== inventorySource)
    throw new Error('Stale loop policies');
} else await writeFile(inventoryPath, inventorySource);
const retained = JSON.parse(
  await readFile(new URL('retained-producers.json', base), 'utf8')
);
const retainedFunctions = new Set(
  retained.services.flatMap((service) => service.verification_targets)
);
const apiAlarms = parseAlarmCatalog(
  JSON.parse(await readFile(new URL(ALARM_CATALOG, base), 'utf8'))
);
const latencyPolicy = parseLatencyPolicy(
  JSON.parse(await readFile(new URL(LATENCY_POLICY, base), 'utf8'))
);
// The route inventory backs every route the catalog and the latency policy
// name; unresolved registrations alone never fail generation.
const apiRouteScan = scanApiRoutes();
if (apiAlarms.length) checkAlarmRoutes(apiAlarms, apiRouteScan);
checkPolicyRoutes(latencyPolicy, apiRouteScan);
const latencyPolicyPath = new URL(LATENCY_POLICY_GENERATED, base);
const latencyPolicySource = `${JSON.stringify(generatedLatencyPolicy(latencyPolicy), null, 2)}\n`;
if (process.argv.includes('--check')) {
  if ((await readFile(latencyPolicyPath, 'utf8')) !== latencyPolicySource)
    throw new Error(
      `Stale ${LATENCY_POLICY_GENERATED}: run generate after changing ${LATENCY_POLICY}`
    );
} else await writeFile(latencyPolicyPath, latencyPolicySource);
// Each environment has one regional source stack, in the API's region;
// deploy-source.mjs refuses multi-region coverage. A catalog service deployed
// to another region (dropVideoConversionInvokerLoop in prod, next to the
// eu-west-1 media bucket) is listed in coverage as outside the source region
// and relies on its own stack's alarms until regional relays exist.
function sourceRegion(environment) {
  const region = catalog.services.find((service) => service.name === 'api')
    ?.aws_region[environment];
  if (!region) throw new Error(`No API region for ${environment}`);
  return region;
}
function deployedTo(service, environment) {
  return service.allowed_environments.includes(environment);
}
function inSourceRegion(service, environment) {
  return (
    deployedTo(service, environment) &&
    service.aws_region[environment] === sourceRegion(environment)
  );
}
const observedServices = [...catalog.services];
for (const producer of retained.services) {
  // Preserve the catalog's established order and existing generated resources.
  const next = observedServices.findIndex(
    (service) => service.name > producer.name
  );
  observedServices.splice(
    next < 0 ? observedServices.length : next,
    0,
    producer
  );
}
const ref = (name) => ({ Ref: name });
const supplemental = JSON.parse(
  await readFile(new URL('platform-functions.json', base), 'utf8')
);
const attr = (name, property = 'Arn') => ({ 'Fn::GetAtt': [name, property] });
const sub = (value) => ({ 'Fn::Sub': value });
const when = (condition, yes, no = ref('AWS::NoValue')) => ({
  'Fn::If': [condition, yes, no]
});
const statement = (actions, resources, extra = {}) => ({
  Effect: 'Allow',
  Action: actions,
  Resource: resources,
  ...extra
});
const policy = (statements) => ({
  Version: '2012-10-17',
  Statement: statements
});
const parameter = (extra = {}) => ({ Type: 'String', ...extra });
// DynamoDB transactions authorize the underlying item operations.
const tableActions = [
  'dynamodb:GetItem',
  'dynamodb:PutItem',
  'dynamodb:UpdateItem'
];
const sqsConsume = [
  'sqs:ReceiveMessage',
  'sqs:DeleteMessage',
  'sqs:GetQueueAttributes',
  'sqs:ChangeMessageVisibility'
];
const document = (description) => ({
  AWSTemplateFormatVersion: '2010-09-09',
  Transform: 'AWS::Serverless-2016-10-31',
  Description: description,
  Parameters: {},
  Conditions: {},
  Resources: {},
  Outputs: {}
});
const environmentParameter = parameter({ AllowedValues: ['prod', 'staging'] });
// Names of src/api-latency-alarms.ts: the alarms the latency policy keeps and
// the job that keeps them. templates.test.ts holds the two in step.
const LATENCY_ALARM_PREFIX = 'seize-monitoring-${Environment}-api-latency/';
const LATENCY_SYNC_NAME = 'seize-monitoring-${Environment}-api-latency-sync';

function serializeLogSubscriptions(resources) {
  const ids = Object.keys(resources)
    .filter((id) => resources[id].Type === 'AWS::Logs::SubscriptionFilter')
    .sort((left, right) => {
      if (left === right) return 0;
      return left < right ? -1 : 1;
    });
  // Preserve resource order and existing grants while preventing parallel updates.
  for (let index = 1; index < ids.length; index++) {
    resources[ids[index]].DependsOn.push(ids[index - 1]);
  }
}

function functionResource(
  handler,
  variables,
  statements,
  events = {},
  extra = {}
) {
  return {
    Type: 'AWS::Serverless::Function',
    Properties: {
      CodeUri: 'dist/',
      Handler: `handlers.${handler}`,
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      MemorySize: 256,
      Timeout: 30,
      PermissionsBoundary: ref('RuntimePermissionsBoundaryArn'),
      Environment: { Variables: variables },
      Policies: [policy(statements)],
      Events: events,
      ...extra
    }
  };
}
function lambdaAlarm(resources, id, functionId, topic, metric = 'Errors') {
  resources[id] = {
    Type: 'AWS::CloudWatch::Alarm',
    Properties: {
      Namespace: 'AWS/Lambda',
      MetricName: metric,
      Dimensions: [{ Name: 'FunctionName', Value: ref(functionId) }],
      Statistic: 'Sum',
      Period: 60,
      EvaluationPeriods: 1,
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
      AlarmActions: [topic]
    }
  };
}

function archiveResources(r) {
  const archiveName =
    'seize-monitoring-${Environment}-archive-${AWS::AccountId}-${AWS::Region}';
  r.ArchiveAccessLogs = {
    Type: 'AWS::S3::Bucket',
    DeletionPolicy: 'Retain',
    UpdateReplacePolicy: 'Retain',
    Metadata: {
      SecurityReview:
        'Access-log sink intentionally has no self-logging to prevent recursive log generation.'
    },
    Properties: {
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }
        ]
      },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true
      },
      LifecycleConfiguration: {
        Rules: [
          {
            Id: 'AccessLogRetention',
            Status: 'Enabled',
            ExpirationInDays: 90,
            NoncurrentVersionExpiration: { NoncurrentDays: 90 }
          }
        ]
      },
      VersioningConfiguration: { Status: 'Enabled' }
    }
  };
  r.ArchiveAccessLogsPolicy = {
    Type: 'AWS::S3::BucketPolicy',
    Properties: {
      Bucket: ref('ArchiveAccessLogs'),
      PolicyDocument: policy([
        {
          Effect: 'Allow',
          Principal: { Service: 'logging.s3.amazonaws.com' },
          Action: 's3:PutObject',
          Resource: sub('${ArchiveAccessLogs.Arn}/archive/*'),
          Condition: {
            StringEquals: { 'aws:SourceAccount': ref('AWS::AccountId') },
            ArnEquals: {
              'aws:SourceArn': sub('arn:${AWS::Partition}:s3:::' + archiveName)
            }
          }
        },
        {
          Effect: 'Deny',
          Principal: '*',
          Action: 's3:*',
          Resource: [
            attr('ArchiveAccessLogs'),
            sub('${ArchiveAccessLogs.Arn}/*')
          ],
          Condition: { Bool: { 'aws:SecureTransport': 'false' } }
        }
      ])
    }
  };
  r.Archive.DependsOn = 'ArchiveAccessLogsPolicy';
  r.Archive.Properties.BucketName = sub(archiveName);
  r.Archive.Properties.LoggingConfiguration = {
    DestinationBucketName: ref('ArchiveAccessLogs'),
    LogFilePrefix: 'archive/'
  };
}

function fallbackEncryption(r) {
  r.FallbackTopic.Properties.KmsMasterKeyId = ref('FallbackKmsKeyArn');
  r.FallbackTopicPolicy = {
    Type: 'AWS::SNS::TopicPolicy',
    Properties: {
      Topics: [ref('FallbackTopic')],
      PolicyDocument: policy([
        {
          Effect: 'Allow',
          Principal: { Service: 'cloudwatch.amazonaws.com' },
          Action: 'sns:Publish',
          Resource: ref('FallbackTopic'),
          Condition: {
            StringEquals: { 'aws:SourceAccount': ref('AWS::AccountId') },
            ArnLike: {
              'aws:SourceArn': sub(
                'arn:${AWS::Partition}:cloudwatch:${AWS::Region}:${AWS::AccountId}:alarm:seize-monitoring-${Environment}-*'
              )
            }
          }
        }
      ])
    }
  };
}

function processingLane(r, lane, common, collectorEnv, permissions) {
  const {
    db,
    archiveWrite,
    publish,
    encryptFallback,
    getWebhook,
    sendNormal,
    sendCritical
  } = permissions;

  const normal = lane === 'Normal';
  r[`${lane}Collector`] = functionResource(
    'collect',
    { ...collectorEnv, LANE: lane.toLowerCase() },
    normal
      ? [db, archiveWrite, sendNormal]
      : [
          db,
          sendCritical,
          statement(['s3:PutObject'], sub('${Archive.Arn}/controls/v1/*'))
        ],
    {},
    { ReservedConcurrentExecutions: normal ? 4 : 2 }
  );
  r[`${lane}Rule`] = {
    Type: 'AWS::Events::Rule',
    Properties: {
      EventBusName: ref('EventBus'),
      EventPattern: {
        account: [ref('SourceAccountId')],
        source: [normal ? '6529.ops' : 'aws.cloudwatch'],
        ...(normal ? {} : { region: [ref('SourceRegion')] }),
        'detail-type': normal
          ? ['6529.ops.error.v1', '6529.ops.loop-health.v1']
          : ['CloudWatch Alarm State Change'],
        // Latency policy alarms take the normal lane (NormalAlarmRule).
        ...(normal
          ? {}
          : {
              detail: {
                alarmName: [
                  { 'anything-but': { prefix: sub(LATENCY_ALARM_PREFIX) } }
                ]
              }
            })
      },
      Targets: [
        {
          Id: lane,
          Arn: attr(`${lane}Collector`),
          DeadLetterConfig: { Arn: attr('EventDeadLetters') },
          RetryPolicy: {
            MaximumEventAgeInSeconds: 86400,
            MaximumRetryAttempts: 185
          }
        }
      ]
    }
  };
  r[`${lane}Invocation`] = {
    Type: 'AWS::Lambda::Permission',
    Properties: {
      Action: 'lambda:InvokeFunction',
      FunctionName: ref(`${lane}Collector`),
      Principal: 'events.amazonaws.com',
      SourceArn: attr(`${lane}Rule`)
    }
  };
  // Lambda's own asynchronous retries are a separate boundary from EventBridge invocation retries.
  r[`${lane}CollectorInvokeConfig`] = {
    Type: 'AWS::Lambda::EventInvokeConfig',
    Properties: {
      FunctionName: ref(`${lane}Collector`),
      Qualifier: '$LATEST',
      MaximumEventAgeInSeconds: 21600,
      MaximumRetryAttempts: 2,
      DestinationConfig: {
        OnFailure: { Destination: attr('EventDeadLetters') }
      }
    }
  };
  r[`${lane}Collector`].Properties.Policies[0].Statement.push(
    statement(['sqs:SendMessage'], attr('EventDeadLetters'))
  );
  r[`${lane}Dispatcher`] = functionResource(
    'dispatch',
    {
      ...common,
      LANE: lane.toLowerCase(),
      WEBHOOK_SECRET_ARN: ref('WebhookSecretArn')
    },
    [
      db,
      archiveWrite,
      publish,
      encryptFallback,
      getWebhook,
      ...(normal ? [sendNormal] : []),
      statement(sqsConsume, attr(`${lane}Queue`))
    ],
    {
      Queue: {
        Type: 'SQS',
        Properties: {
          Queue: attr(`${lane}Queue`),
          BatchSize: 1,
          FunctionResponseTypes: ['ReportBatchItemFailures'],
          ScalingConfig: { MaximumConcurrency: 2 }
        }
      }
    },
    { ReservedConcurrentExecutions: 3 }
  );
  for (const suffix of ['Collector', 'Dispatcher'])
    lambdaAlarm(
      r,
      `${lane}${suffix}Errors`,
      `${lane}${suffix}`,
      ref('FallbackTopic')
    );
  r[`${lane}QueueAge`] = {
    Type: 'AWS::CloudWatch::Alarm',
    Properties: {
      Namespace: 'AWS/SQS',
      MetricName: 'ApproximateAgeOfOldestMessage',
      Dimensions: [
        { Name: 'QueueName', Value: attr(`${lane}Queue`, 'QueueName') }
      ],
      Statistic: 'Maximum',
      Period: 60,
      EvaluationPeriods: 2,
      Threshold: normal ? 600 : 120,
      ComparisonOperator: 'GreaterThanThreshold',
      TreatMissingData: 'notBreaching',
      AlarmActions: [ref('FallbackTopic')]
    }
  };
  r[`${lane}HeartbeatAge`] = {
    Type: 'AWS::CloudWatch::Alarm',
    Properties: {
      Namespace: '6529/OperationalMonitoring',
      MetricName: 'HeartbeatAge',
      Dimensions: [
        { Name: 'Environment', Value: ref('Environment') },
        { Name: 'Lane', Value: lane.toLowerCase() }
      ],
      Statistic: 'Maximum',
      Period: 60,
      EvaluationPeriods: 3,
      Threshold: 180,
      ComparisonOperator: 'GreaterThanThreshold',
      TreatMissingData: 'breaching',
      AlarmActions: [ref('FallbackTopic')]
    }
  };
}

function monitoringTemplate(environment) {
  const functions = observedServices
    .filter((s) => inSourceRegion(s, environment))
    .flatMap((s) => s.verification_targets);
  const doc = document(
    'Independent operational error delivery; deploy in the monitoring account.'
  );
  doc.Parameters = {
    Environment: {
      ...environmentParameter,
      AllowedValues: [environment],
      Default: environment
    },
    SourceAccountId: parameter({ AllowedPattern: String.raw`^\d{12}$` }),
    SourceRegion: parameter({
      AllowedPattern: String.raw`^[a-z]{2}(-gov)?-[a-z]+-\d$`
    }),
    RuntimePermissionsBoundaryArn: parameter({
      AllowedPattern: `^arn:[^:]+:iam::[0-9]{12}:policy/6529-observability-${environment}-runtime-boundary$`
    }),
    FallbackKmsKeyArn: parameter({
      AllowedPattern: '^arn:[^:]+:kms:[^:]+:[0-9]{12}:key/[a-f0-9-]{36}$',
      Description:
        'Matching environment fallback key ARN from the monitoring bootstrap stack.'
    }),
    WebhookSecretArn: parameter({
      AllowedPattern: '^arn:[^:]+:secretsmanager:[^:]+:[0-9]{12}:secret:.+$'
    }),
    SentrySecretArn: parameter({
      AllowedPattern: '^arn:[^:]+:secretsmanager:[^:]+:[0-9]{12}:secret:.+$'
    }),
    SentryProjects: parameter({
      Default: '',
      Description: 'Comma-separated Sentry project slugs.'
    }),
    ExternalCheckInSecretArn: parameter({ Default: '' }),
    FallbackTargetTopicArn: parameter({
      Default: '',
      Description:
        'Optional confirmed source SNS topic; its policy must permit the fallback forwarder.'
    }),
    ProbeTargets: parameter({
      Default: '[]',
      Description:
        'JSON array of approved public HTTPS targets: name, url, status, optional jsonEquals scalar property assertions.'
    })
  };
  doc.Conditions = {
    HasCheckIn: {
      'Fn::Not': [{ 'Fn::Equals': [ref('ExternalCheckInSecretArn'), ''] }]
    },
    HasFallbackTarget: {
      'Fn::Not': [{ 'Fn::Equals': [ref('FallbackTargetTopicArn'), ''] }]
    }
  };
  const r = doc.Resources;
  r.Receipts = {
    Type: 'AWS::DynamoDB::Table',
    DeletionPolicy: 'Retain',
    UpdateReplacePolicy: 'Retain',
    Properties: {
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      SSESpecification: { SSEEnabled: true },
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true }
    }
  };
  r.Archive = {
    Type: 'AWS::S3::Bucket',
    DeletionPolicy: 'Retain',
    UpdateReplacePolicy: 'Retain',
    Properties: {
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }
        ]
      },
      VersioningConfiguration: { Status: 'Enabled' },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true
      },
      LifecycleConfiguration: {
        Rules: [
          {
            Id: 'SanitizedRetention',
            Status: 'Enabled',
            ExpirationInDays: 365,
            NoncurrentVersionExpiration: { NoncurrentDays: 365 }
          }
        ]
      }
    }
  };
  r.ArchivePolicy = {
    Type: 'AWS::S3::BucketPolicy',
    Properties: {
      Bucket: ref('Archive'),
      PolicyDocument: policy([
        {
          Effect: 'Deny',
          Principal: '*',
          Action: 's3:*',
          Resource: [attr('Archive'), sub('${Archive.Arn}/*')],
          Condition: { Bool: { 'aws:SecureTransport': 'false' } }
        }
      ])
    }
  };
  r.FallbackTopic = {
    Type: 'AWS::SNS::Topic',
    Properties: { DisplayName: '6529 independent monitoring fallback' }
  };
  archiveResources(r);
  fallbackEncryption(r);
  for (const lane of ['Normal', 'Critical']) {
    r[`${lane}DeadLetters`] = {
      Type: 'AWS::SQS::Queue',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        MessageRetentionPeriod: 1209600,
        VisibilityTimeout: 180,
        SqsManagedSseEnabled: true,
        RedriveAllowPolicy: {
          redrivePermission: 'byQueue',
          sourceQueueArns: [
            sub(
              'arn:${AWS::Partition}:sqs:${AWS::Region}:${AWS::AccountId}:seize-monitoring-${Environment}-' +
                lane.toLowerCase()
            )
          ]
        }
      }
    };
    r[`${lane}Queue`] = {
      Type: 'AWS::SQS::Queue',
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        QueueName: sub('seize-monitoring-${Environment}-' + lane.toLowerCase()),
        MessageRetentionPeriod: 1209600,
        VisibilityTimeout: 180,
        SqsManagedSseEnabled: true,
        RedrivePolicy: {
          deadLetterTargetArn: attr(`${lane}DeadLetters`),
          maxReceiveCount: lane === 'Normal' ? 40 : 8
        }
      }
    };
  }
  r.EventDeadLetters = {
    Type: 'AWS::SQS::Queue',
    DeletionPolicy: 'Retain',
    UpdateReplacePolicy: 'Retain',
    Properties: {
      MessageRetentionPeriod: 1209600,
      SqsManagedSseEnabled: true,
      VisibilityTimeout: 180
    }
  };
  r.EventBus = {
    Type: 'AWS::Events::EventBus',
    Properties: { Name: sub('seize-monitoring-${Environment}-events') }
  };
  for (const [name, role, source] of [
    ['Application', 'logs', '6529.ops'],
    ['Platform', 'alarms-forward', 'aws.cloudwatch']
  ]) {
    r[`${name}BusPolicy`] = {
      Type: 'AWS::Events::EventBusPolicy',
      Properties: {
        EventBusName: ref('EventBus'),
        StatementId: `${name}Source`,
        Statement: {
          Effect: 'Allow',
          Principal: {
            AWS: sub('arn:${AWS::Partition}:iam::${SourceAccountId}:root')
          },
          Action: 'events:PutEvents',
          Resource: attr('EventBus'),
          Condition: {
            ArnEquals: {
              'aws:PrincipalArn': sub(
                'arn:${AWS::Partition}:iam::${SourceAccountId}:role/seize-monitoring-${Environment}-' +
                  role
              )
            },
            StringEquals: { 'events:source': source }
          }
        }
      }
    };
  }
  const common = {
    ENVIRONMENT: ref('Environment'),
    RECEIPTS_TABLE: ref('Receipts'),
    NORMAL_QUEUE_URL: ref('NormalQueue'),
    CRITICAL_QUEUE_URL: ref('CriticalQueue'),
    ARCHIVE_BUCKET: ref('Archive'),
    FALLBACK_TOPIC_ARN: ref('FallbackTopic')
  };
  const db = statement(tableActions, attr('Receipts'));
  const archiveWrite = statement(['s3:PutObject'], sub('${Archive.Arn}/*'));
  const publish = statement(['sns:Publish'], ref('FallbackTopic'));
  const encryptFallback = statement(
    ['kms:GenerateDataKey', 'kms:Decrypt'],
    ref('FallbackKmsKeyArn'),
    {
      Condition: {
        StringEquals: {
          'kms:ViaService': sub('sns.${AWS::Region}.${AWS::URLSuffix}')
        }
      }
    }
  );
  const sendNormal = statement(['sqs:SendMessage'], attr('NormalQueue'));
  const sendCritical = statement(['sqs:SendMessage'], attr('CriticalQueue'));
  const getWebhook = statement(
    ['secretsmanager:GetSecretValue'],
    ref('WebhookSecretArn')
  );
  const collectorEnv = {
    ...common,
    SOURCE_ACCOUNTS: ref('SourceAccountId'),
    SOURCE_REGION: ref('SourceRegion'),
    ALLOWED_SERVICES: functions.join(','),
    EVENTS_PER_SERVICE_MINUTE: '120'
  };
  for (const lane of ['Normal', 'Critical']) {
    processingLane(r, lane, common, collectorEnv, {
      db,
      archiveWrite,
      publish,
      encryptFallback,
      getWebhook,
      sendNormal,
      sendCritical
    });
  }
  // One alarm per API route can change state together when the whole API
  // slows down. Those alarms are warnings: they queue behind the normal
  // lane's pacing and leave the protected lane to failures.
  r.NormalAlarmRule = {
    Type: 'AWS::Events::Rule',
    Properties: {
      EventBusName: ref('EventBus'),
      EventPattern: {
        account: [ref('SourceAccountId')],
        source: ['aws.cloudwatch'],
        region: [ref('SourceRegion')],
        'detail-type': ['CloudWatch Alarm State Change'],
        detail: { alarmName: [{ prefix: sub(LATENCY_ALARM_PREFIX) }] }
      },
      Targets: [
        {
          Id: 'NormalAlarm',
          Arn: attr('NormalCollector'),
          DeadLetterConfig: { Arn: attr('EventDeadLetters') },
          RetryPolicy: {
            MaximumEventAgeInSeconds: 86400,
            MaximumRetryAttempts: 185
          }
        }
      ]
    }
  };
  r.NormalAlarmInvocation = {
    Type: 'AWS::Lambda::Permission',
    Properties: {
      Action: 'lambda:InvokeFunction',
      FunctionName: ref('NormalCollector'),
      Principal: 'events.amazonaws.com',
      SourceArn: attr('NormalAlarmRule')
    }
  };
  r.EventDeadLettersPolicy = {
    Type: 'AWS::SQS::QueuePolicy',
    Properties: {
      Queues: [ref('EventDeadLetters')],
      PolicyDocument: policy([
        {
          Effect: 'Allow',
          Principal: { Service: 'events.amazonaws.com' },
          Action: 'sqs:SendMessage',
          Resource: attr('EventDeadLetters'),
          Condition: {
            ArnEquals: {
              'aws:SourceArn': [
                attr('NormalRule'),
                attr('CriticalRule'),
                attr('NormalAlarmRule')
              ]
            }
          }
        }
      ])
    }
  };
  r.Archiver = functionResource(
    'archiveDeadLetters',
    common,
    [
      archiveWrite,
      publish,
      encryptFallback,
      statement(sqsConsume, [
        attr('NormalDeadLetters'),
        attr('CriticalDeadLetters'),
        attr('EventDeadLetters')
      ])
    ],
    Object.fromEntries(
      ['NormalDeadLetters', 'CriticalDeadLetters', 'EventDeadLetters'].map(
        (name) => [
          name,
          {
            Type: 'SQS',
            Properties: {
              Queue: attr(name),
              BatchSize: 1,
              FunctionResponseTypes: ['ReportBatchItemFailures']
            }
          }
        ]
      )
    ),
    { ReservedConcurrentExecutions: 3 }
  );
  r.HttpApi = {
    Type: 'AWS::Serverless::HttpApi',
    Properties: {
      StageName: '$default',
      DefaultRouteSettings: {
        ThrottlingBurstLimit: 20,
        ThrottlingRateLimit: 10
      }
    }
  };
  r.SentryIngress = functionResource(
    'ingress',
    {
      ...common,
      SENTRY_SECRET_ARN: ref('SentrySecretArn'),
      SENTRY_PROJECTS: ref('SentryProjects')
    },
    [
      db,
      archiveWrite,
      sendNormal,
      statement(['secretsmanager:GetSecretValue'], ref('SentrySecretArn'))
    ],
    {
      Sentry: {
        Type: 'HttpApi',
        Properties: { ApiId: ref('HttpApi'), Path: '/sentry', Method: 'POST' }
      }
    },
    { ReservedConcurrentExecutions: 3 }
  );
  r.Health = functionResource(
    'health',
    { RECEIPTS_TABLE: ref('Receipts') },
    [statement(['dynamodb:GetItem'], attr('Receipts'))],
    {
      Health: {
        Type: 'HttpApi',
        Properties: { ApiId: ref('HttpApi'), Path: '/health', Method: 'GET' }
      }
    },
    { ReservedConcurrentExecutions: 2 }
  );
  r.Probe = functionResource(
    'probe',
    {
      ...common,
      PROBE_TARGETS: ref('ProbeTargets'),
      WEBHOOK_SECRET_ARN: ref('WebhookSecretArn'),
      CHECKIN_SECRET_ARN: ref('ExternalCheckInSecretArn')
    },
    [
      db,
      sendNormal,
      sendCritical,
      getWebhook,
      when(
        'HasCheckIn',
        statement(
          ['secretsmanager:GetSecretValue'],
          ref('ExternalCheckInSecretArn')
        )
      ),
      statement(['cloudwatch:PutMetricData'], '*', {
        Condition: {
          StringEquals: { 'cloudwatch:namespace': '6529/OperationalMonitoring' }
        }
      })
    ],
    {
      Schedule: {
        Type: 'Schedule',
        Properties: { Schedule: 'rate(1 minute)', Enabled: true }
      }
    },
    { ReservedConcurrentExecutions: 1, Timeout: 90 }
  );
  r.FallbackForwarder = {
    ...functionResource(
      'forwardFallback',
      { FALLBACK_TARGET_TOPIC_ARN: ref('FallbackTargetTopicArn') },
      [statement(['sns:Publish'], ref('FallbackTargetTopicArn'))],
      { Topic: { Type: 'SNS', Properties: { Topic: ref('FallbackTopic') } } },
      { ReservedConcurrentExecutions: 1 }
    ),
    Condition: 'HasFallbackTarget'
  };
  for (const fn of ['Archiver', 'SentryIngress', 'Health', 'Probe'])
    lambdaAlarm(r, `${fn}Errors`, fn, ref('FallbackTopic'));
  for (const queue of [
    'NormalDeadLetters',
    'CriticalDeadLetters',
    'EventDeadLetters'
  ]) {
    r[`${queue}Alarm`] = {
      Type: 'AWS::CloudWatch::Alarm',
      Properties: {
        Namespace: 'AWS/SQS',
        MetricName: 'ApproximateNumberOfMessagesVisible',
        Dimensions: [{ Name: 'QueueName', Value: attr(queue, 'QueueName') }],
        Statistic: 'Maximum',
        Period: 60,
        EvaluationPeriods: 1,
        Threshold: 1,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
        TreatMissingData: 'notBreaching',
        AlarmActions: [ref('FallbackTopic')]
      }
    };
  }
  for (const metric of ['AdmissionOverflow', 'DeliveryFailures']) {
    r[`${metric}Alarm`] = {
      Type: 'AWS::CloudWatch::Alarm',
      Properties: {
        Namespace: '6529/OperationalMonitoring',
        MetricName: metric,
        Dimensions: [{ Name: 'Environment', Value: ref('Environment') }],
        Statistic: 'Sum',
        Period: 60,
        EvaluationPeriods: 1,
        Threshold: 1,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
        TreatMissingData: 'notBreaching',
        AlarmActions: [ref('FallbackTopic')]
      }
    };
  }
  for (const [id, resource] of Object.entries(r)) {
    if (resource.Type === 'AWS::Serverless::Function') {
      r[`${id}Logs`] = {
        Type: 'AWS::Logs::LogGroup',
        ...(resource.Condition ? { Condition: resource.Condition } : {}),
        Properties: {
          LogGroupName: sub('/aws/lambda/${' + id + '}'),
          RetentionInDays: 30
        }
      };
    }
  }
  doc.Outputs = {
    EventBusArn: { Value: attr('EventBus') },
    IngressUrl: {
      Value: sub(
        'https://${HttpApi}.execute-api.${AWS::Region}.${AWS::URLSuffix}'
      )
    },
    FallbackTopicArn: { Value: ref('FallbackTopic') },
    ArchiveBucket: { Value: ref('Archive') },
    FallbackForwarderRoleArn: {
      Condition: 'HasFallbackTarget',
      Value: attr('FallbackForwarderRole')
    }
  };
  return doc;
}

function addWorkerQueueAlarms(r) {
  // These queues have the same explicit names in both application regions.
  // Age is a backlog guard, not a business-completion or freshness SLO.
  for (const [id, queue, deadLetters] of [
    ['WaveScoreDirtyAge', 'wave-score-refresh-dirty.fifo', false],
    ['WaveScoreStartAge', 'wave-score-refresh-start.fifo', false],
    ['WaveScoreDirtyDeadLetters', 'wave-score-refresh-dirty-dlq.fifo', true],
    ['NftRefreshAge', 'nft-link-refreshes', false],
    ['NftRefreshDeadLetters', 'nft-link-refreshes-dlq', true],
    ['PushNotificationsAge', 'firebase-push-notifications', false],
    ['PushNotificationsDeadLetters', 'firebase-push-notifications-dlq', true]
  ]) {
    r[id] = {
      Type: 'AWS::CloudWatch::Alarm',
      Properties: {
        AlarmName: sub('seize-monitoring-${Environment}-' + id),
        AlarmDescription: deadLetters
          ? 'Worker queue has a visible dead-letter message; inspect before redriving.'
          : 'Worker queue age is at least 30 minutes in three of five minutes; inspect backlog and worker health.',
        Namespace: 'AWS/SQS',
        MetricName: deadLetters
          ? 'ApproximateNumberOfMessagesVisible'
          : 'ApproximateAgeOfOldestMessage',
        Dimensions: [{ Name: 'QueueName', Value: queue }],
        Statistic: 'Maximum',
        Period: 60,
        EvaluationPeriods: deadLetters ? 1 : 5,
        ...(deadLetters ? {} : { DatapointsToAlarm: 3 }),
        // Initial buffer for a 900-second worker and 1,000-second visibility.
        Threshold: deadLetters ? 1 : 1800,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
        TreatMissingData: 'notBreaching',
        AlarmActions: when('HasAlarmTopic', [ref('ExistingAlarmTopicArn')], [])
      }
    };
  }
}

// Completed refreshes, not SQS deliveries or individual retry attempts.
function addNftRefreshAlarms(resources) {
  const widgets = [];
  for (const provider of [
    'SUPERRARE',
    'OPENSEA',
    'FOUNDATION',
    'MANIFOLD',
    'TRANSIENT',
    'GAMMAIO'
  ]) {
    const providerIndex = widgets.length / 2;
    for (const [column, names] of [
      ['outcomes', ['Success', 'Failure', 'Unavailable']],
      ['newly unavailable', ['NewUnavailable', 'PreviouslyWorkingUnavailable']]
    ].entries()) {
      const [label, metrics] = names;
      widgets.push({
        type: 'metric',
        x: column * 12,
        y: providerIndex * 6,
        width: 12,
        height: 6,
        properties: {
          title: `${provider} ${label} (per five minutes)`,
          view: 'timeSeries',
          region: '${AWS::Region}',
          accountId: '${AWS::AccountId}',
          period: 300,
          stat: 'Sum',
          metrics: metrics.map((name) => [
            '6529/NftLinkRefresher',
            name,
            'Environment',
            '${Environment}',
            'Provider',
            provider
          ])
        }
      });
    }
    const metric = (Id, MetricName, period) => ({
      Id,
      ReturnData: false,
      MetricStat: {
        Metric: {
          Namespace: '6529/NftLinkRefresher',
          MetricName,
          Dimensions: [
            { Name: 'Environment', Value: ref('Environment') },
            { Name: 'Provider', Value: provider }
          ]
        },
        Period: period,
        Stat: 'Sum'
      }
    });
    for (const [kind, period, evaluation, expression, description] of [
      [
        'FailureRate',
        300,
        3,
        'IF((s+f)>=20,IF(100*f/(s+f)>=5,1,0))',
        'At least 5% completed refresh failures with 20 eligible outcomes per five minutes, for 15 minutes. Unavailable pages are excluded. Recovery requires successful samples; quiet periods preserve the incident.'
      ],
      [
        'NewUnavailableSurge',
        900,
        1,
        'IF((c>=20) AND (((n>=5 AND 100*n/c>=10) OR p>=5) OR s>0),IF((n>=5 AND 100*n/c>=10) OR p>=5,1,0))',
        'In 15 minutes, at least five newly unavailable pages and 10% of 20 completed refreshes, or five previously working pages becoming unavailable. Each link counts once per failure episode. Recovery requires successful samples.'
      ]
    ]) {
      resources[`NftRefresh${provider}${kind}`] = {
        Type: 'AWS::CloudWatch::Alarm',
        Properties: {
          AlarmName: sub(
            `seize-monitoring-\${Environment}-nft-refresh-${provider}-${kind}`
          ),
          AlarmDescription: description,
          Metrics: [
            metric('s', 'Success', period),
            metric('f', 'Failure', period),
            ...(kind === 'NewUnavailableSurge'
              ? [
                  metric('c', 'Completed', period),
                  metric('n', 'NewUnavailable', period),
                  metric('p', 'PreviouslyWorkingUnavailable', period)
                ]
              : []),
            { Id: 'incident', Expression: expression, ReturnData: true }
          ],
          EvaluationPeriods: evaluation,
          DatapointsToAlarm: evaluation,
          Threshold: 1,
          ComparisonOperator: 'GreaterThanOrEqualToThreshold',
          // Missing/ineligible samples must never manufacture a recovery.
          TreatMissingData: 'ignore',
          AlarmActions: when(
            'HasAlarmTopic',
            [ref('ExistingAlarmTopicArn')],
            []
          ),
          OKActions: when('HasAlarmTopic', [ref('ExistingAlarmTopicArn')], [])
        }
      };
    }
  }
  resources.NftRefreshDashboard = {
    Type: 'AWS::CloudWatch::Dashboard',
    Properties: {
      DashboardName: sub('seize-monitoring-${Environment}-nft-refresh'),
      DashboardBody: sub(JSON.stringify({ start: '-PT6H', widgets }))
    }
  };
}

// Dashboard, saved queries and catalogued latency alarms for API routes.
function addApiEndpointMonitoring(resources, environment) {
  const targets = catalog.services.find(
    (service) => service.name === 'api'
  )?.verification_targets;
  if (targets?.length !== 1)
    throw new Error('Expected exactly one API function in the deploy catalog');
  Object.assign(
    resources,
    apiEndpointResources({
      environment,
      alarms: apiAlarms,
      apiFunction: targets[0],
      latencyAlarms: latencyPolicy.environments.includes(environment)
    })
  );
}

function platformAlarm(name, metric, environment) {
  const mediaResizerErrors =
    environment === 'prod' && name === 'mediaResizerLoop' && metric === 'Errors';
  const sustainedThrottling =
    [
      'nftLinkRefresherLoop',
      'waveScoreRefreshLoop',
      'subscriptionCoverageReconciliationLoop',
      'nftsLoop',
      'releaseNotesGenerationLoop',
      'transactionsProcessingLoop'
    ].includes(name) && metric === 'Throttles';
  const breachingMinutes = name === 'transactionsProcessingLoop' ? 5 : 3;
  return {
    Type: 'AWS::CloudWatch::Alarm',
    Properties: {
      AlarmName: sub('seize-monitoring-${Environment}-' + name + '-' + metric),
      Namespace: 'AWS/Lambda',
      MetricName: metric,
      Dimensions: [{ Name: 'FunctionName', Value: name }],
      Statistic: 'Sum',
      Period: mediaResizerErrors ? 300 : 60,
      // These queue/scheduled workers can briefly contend for reserved concurrency.
      EvaluationPeriods: sustainedThrottling ? 5 : 1,
      ...(sustainedThrottling ? { DatapointsToAlarm: breachingMinutes } : {}),
      Threshold: mediaResizerErrors ? 2 : 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
      AlarmActions:
        metric === 'Throttles' &&
        loopInventory[environment].some((p) => p.service === name)
          ? []
          : when('HasAlarmTopic', [ref('ExistingAlarmTopicArn')], [])
    }
  };
}

// The job that keeps one latency alarm per busy API route in step with
// api-latency-policy.json (src/api-latency-alarms.ts).
function addApiLatencySync(r) {
  const logGroup = '/aws/lambda/' + LATENCY_SYNC_NAME;
  r.ApiLatencySyncRole = {
    Type: 'AWS::IAM::Role',
    Properties: {
      RoleName: sub(LATENCY_SYNC_NAME),
      // Lets an identity that may only manage bounded roles deploy this one.
      PermissionsBoundary: when(
        'HasServiceRoleBoundary',
        ref('ServiceRoleBoundaryArn')
      ),
      AssumeRolePolicyDocument: policy([
        {
          Effect: 'Allow',
          Principal: { Service: 'lambda.amazonaws.com' },
          Action: 'sts:AssumeRole'
        }
      ]),
      Policies: [
        {
          PolicyName: 'Sync',
          PolicyDocument: policy([
            statement(
              ['logs:CreateLogStream', 'logs:PutLogEvents'],
              sub(
                'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:' +
                  logGroup +
                  ':*'
              )
            ),
            // These reads have no resource-level form.
            statement(
              [
                'cloudwatch:ListMetrics',
                'cloudwatch:GetMetricData',
                'cloudwatch:DescribeAlarms'
              ],
              '*'
            ),
            // It can write and delete its own alarms and no others.
            statement(
              [
                'cloudwatch:PutMetricAlarm',
                'cloudwatch:DeleteAlarms',
                'cloudwatch:TagResource'
              ],
              sub(
                'arn:${AWS::Partition}:cloudwatch:${AWS::Region}:${AWS::AccountId}:alarm:' +
                  LATENCY_ALARM_PREFIX +
                  '*'
              )
            )
          ])
        }
      ]
    }
  };
  r.ApiLatencySync = {
    Type: 'AWS::Serverless::Function',
    // Its log group exists, with retention, before the first run writes.
    DependsOn: ['ApiLatencySyncLogs'],
    Properties: {
      CodeUri: 'dist/',
      Handler: 'handlers.syncApiLatencyAlarms',
      Runtime: 'nodejs24.x',
      FunctionName: sub(LATENCY_SYNC_NAME),
      Role: attr('ApiLatencySyncRole'),
      Architectures: ['arm64'],
      // A first run creates about a hundred alarms, 350 ms apart.
      Timeout: 300,
      MemorySize: 256,
      ReservedConcurrentExecutions: 1,
      // The next scheduled run is the retry.
      EventInvokeConfig: {
        MaximumEventAgeInSeconds: 300,
        MaximumRetryAttempts: 0
      },
      Environment: {
        Variables: {
          ENVIRONMENT: ref('Environment'),
          ALARM_TOPIC_ARN: ref('ExistingAlarmTopicArn')
        }
      },
      Events: {
        Schedule: {
          Type: 'Schedule',
          Properties: { Schedule: 'cron(0/15 * * * ? *)', Enabled: true }
        },
        // Daily, between two sync runs: also removes alarms of routes that
        // went quiet.
        Retire: {
          Type: 'Schedule',
          Properties: {
            Schedule: 'cron(7 3 * * ? *)',
            Input: JSON.stringify({ retire: true }),
            Enabled: true
          }
        }
      }
    }
  };
  r.ApiLatencySyncLogs = {
    Type: 'AWS::Logs::LogGroup',
    Properties: {
      LogGroupName: sub(logGroup),
      RetentionInDays: 30
    }
  };
  // Like every other Lambda here, a failed run alarms at once. While runs
  // fail, new routes and policy changes do not reach the alarms.
  r.ApiLatencySyncErrors = {
    Type: 'AWS::CloudWatch::Alarm',
    Properties: {
      AlarmName: sub(LATENCY_SYNC_NAME + '-Errors'),
      Namespace: 'AWS/Lambda',
      MetricName: 'Errors',
      Dimensions: [{ Name: 'FunctionName', Value: ref('ApiLatencySync') }],
      Statistic: 'Sum',
      Period: 60,
      EvaluationPeriods: 1,
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
      AlarmActions: when('HasAlarmTopic', [ref('ExistingAlarmTopicArn')], [])
    }
  };
}

// Services live on staging whose production log groups do not exist yet.
// Enroll each one's production log groups after its production rollout
// creates them: signedRecordLogLoop, and validatorRosterLoop, whose first
// production deploy waits for an administrator-attached deploy policy.
const PROD_SOURCE_DEFERRED = new Set([
  'signedRecordLogLoop',
  'validatorRosterLoop'
]);

function sourceTemplate(environment) {
  const services = observedServices.filter(
    (service) =>
      inSourceRegion(service, environment) &&
      !(environment === 'prod' && PROD_SOURCE_DEFERRED.has(service.name))
  );
  const otherRegions = observedServices.filter(
    (service) =>
      deployedTo(service, environment) && !inSourceRegion(service, environment)
  );
  const functions = services.flatMap((service) => service.verification_targets);
  const platformOnly = supplemental.functions.filter((item) =>
    item.environments.includes(environment)
  );
  const platformFunctions = [
    ...functions,
    ...platformOnly.map((item) => item.name)
  ];
  if (
    new Set(platformFunctions).size !== platformFunctions.length ||
    platformFunctions.some((name) => !/^[a-zA-Z0-9_-]{1,64}$/.test(name))
  ) {
    throw new Error('Invalid or duplicate platform function inventory');
  }
  const doc = document(
    'Application-account log relay and Lambda platform alarms. Preserve existing alarm email subscriptions.'
  );
  doc.Parameters = {
    Environment: {
      ...environmentParameter,
      AllowedValues: [environment],
      Default: environment
    },
    MonitoringEventBusArn: parameter({
      AllowedPattern: '^arn:[^:]+:events:[^:]+:[0-9]{12}:event-bus/.+$'
    }),
    ExistingAlarmTopicArn: parameter({ Default: '' })
  };
  doc.Conditions = {
    HasAlarmTopic: {
      'Fn::Not': [{ 'Fn::Equals': [ref('ExistingAlarmTopicArn'), ''] }]
    }
  };
  // The latency policy lists the environments that keep its alarms; only
  // their stack has the job, its role and the role's boundary parameter.
  const latencySync = latencyPolicy.environments.includes(environment);
  if (latencySync) {
    // The permissions boundary for the job's role. Empty: no boundary.
    doc.Parameters.ServiceRoleBoundaryArn = parameter({
      Default: '',
      AllowedPattern: '^$|^arn:[^:]+:iam::[0-9]{12}:policy/[A-Za-z0-9+=,.@_/-]+$'
    });
    doc.Conditions.HasServiceRoleBoundary = {
      'Fn::Not': [{ 'Fn::Equals': [ref('ServiceRoleBoundaryArn'), ''] }]
    };
  }
  const r = doc.Resources;
  r.RelayDeadLetters = {
    Type: 'AWS::SQS::Queue',
    DeletionPolicy: 'Retain',
    UpdateReplacePolicy: 'Retain',
    Properties: {
      MessageRetentionPeriod: 1209600,
      SqsManagedSseEnabled: true
    }
  };
  r.LogRole = {
    Type: 'AWS::IAM::Role',
    Properties: {
      RoleName: sub('seize-monitoring-${Environment}-logs'),
      AssumeRolePolicyDocument: policy([
        {
          Effect: 'Allow',
          Principal: { Service: 'lambda.amazonaws.com' },
          Action: 'sts:AssumeRole'
        }
      ]),
      Policies: [
        {
          PolicyName: 'Relay',
          PolicyDocument: policy([
            statement(
              ['logs:CreateLogStream', 'logs:PutLogEvents'],
              sub(
                'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:/aws/lambda/seize-monitoring-${Environment}-logs:*'
              )
            ),
            statement(['events:PutEvents'], ref('MonitoringEventBusArn')),
            statement(['sqs:SendMessage'], attr('RelayDeadLetters'))
          ])
        }
      ]
    }
  };
  r.LogRelay = {
    Type: 'AWS::Serverless::Function',
    Properties: {
      CodeUri: 'dist/',
      Handler: 'handlers.logs',
      Runtime: 'nodejs24.x',
      FunctionName: sub('seize-monitoring-${Environment}-logs'),
      Role: attr('LogRole'),
      Architectures: ['arm64'],
      Timeout: 60,
      MemorySize: 256,
      ReservedConcurrentExecutions: 5,
      DeadLetterQueue: { Type: 'SQS', TargetArn: attr('RelayDeadLetters') },
      Environment: {
        Variables: {
          SOURCE_ACCOUNT: ref('AWS::AccountId'),
          ENVIRONMENT: ref('Environment'),
          MONITOR_EVENT_BUS_ARN: ref('MonitoringEventBusArn'),
          ALLOWED_LOG_GROUPS: functions
            .map((name) => `/aws/lambda/${name}`)
            .join(',')
        }
      }
    }
  };
  r.LogRelayLogs = {
    Type: 'AWS::Logs::LogGroup',
    Properties: {
      LogGroupName: sub('/aws/lambda/seize-monitoring-${Environment}-logs'),
      RetentionInDays: 30
    }
  };
  r.LogPermission = {
    Type: 'AWS::Lambda::Permission',
    Properties: {
      Action: 'lambda:InvokeFunction',
      FunctionName: ref('LogRelay'),
      Principal: sub('logs.${AWS::Region}.amazonaws.com'),
      SourceAccount: ref('AWS::AccountId'),
      SourceArn: sub(
        'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:/aws/lambda/*:*'
      )
    }
  };
  r.AlarmForwardRole = {
    Type: 'AWS::IAM::Role',
    Properties: {
      RoleName: sub('seize-monitoring-${Environment}-alarms-forward'),
      AssumeRolePolicyDocument: policy([
        {
          Effect: 'Allow',
          Principal: { Service: 'events.amazonaws.com' },
          Action: 'sts:AssumeRole',
          Condition: {
            StringEquals: { 'aws:SourceAccount': ref('AWS::AccountId') }
          }
        }
      ]),
      Policies: [
        {
          PolicyName: 'Forward',
          PolicyDocument: policy([
            statement(['events:PutEvents'], ref('MonitoringEventBusArn'))
          ])
        }
      ]
    }
  };
  r.AlarmForwardRule = {
    Type: 'AWS::Events::Rule',
    Properties: {
      EventPattern: {
        source: ['aws.cloudwatch'],
        'detail-type': ['CloudWatch Alarm State Change'],
        account: [ref('AWS::AccountId')]
      },
      Targets: [
        {
          Id: 'Monitoring',
          Arn: ref('MonitoringEventBusArn'),
          RoleArn: attr('AlarmForwardRole'),
          // Event-bus targets support a DLQ but reject custom retry policies.
          DeadLetterConfig: { Arn: attr('RelayDeadLetters') }
        }
      ]
    }
  };
  r.RelayDeadLettersPolicy = {
    Type: 'AWS::SQS::QueuePolicy',
    Properties: {
      Queues: [ref('RelayDeadLetters')],
      PolicyDocument: policy([
        {
          Effect: 'Allow',
          Principal: { Service: 'events.amazonaws.com' },
          Action: 'sqs:SendMessage',
          Resource: attr('RelayDeadLetters'),
          Condition: {
            ArnEquals: { 'aws:SourceArn': attr('AlarmForwardRule') }
          }
        }
      ])
    }
  };
  lambdaAlarm(
    r,
    'LogRelayErrors',
    'LogRelay',
    when('HasAlarmTopic', ref('ExistingAlarmTopicArn'))
  );
  r.RelayDeadLettersAlarm = {
    Type: 'AWS::CloudWatch::Alarm',
    Properties: {
      AlarmName: sub('seize-monitoring-${Environment}-relay-dead-letters'),
      Namespace: 'AWS/SQS',
      MetricName: 'ApproximateNumberOfMessagesVisible',
      Dimensions: [
        { Name: 'QueueName', Value: attr('RelayDeadLetters', 'QueueName') }
      ],
      Statistic: 'Maximum',
      Period: 60,
      EvaluationPeriods: 1,
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
      AlarmActions: when('HasAlarmTopic', [ref('ExistingAlarmTopicArn')], [])
    }
  };
  for (const name of functions) {
    const id = name.replace(/[^a-zA-Z0-9]/g, '');
    r[`${id}ErrorLogs`] = {
      Type: 'AWS::Logs::SubscriptionFilter',
      DependsOn: ['LogPermission'],
      Properties: {
        DestinationArn: attr('LogRelay'),
        LogGroupName: `/aws/lambda/${name}`,
        FilterPattern: retainedFunctions.has(name)
          ? '"6529.ops.error.v1"'
          : '?"6529.ops.error.v1" ?"6529.ops.loop-health.v1"'
      }
    };
  }
  for (const name of platformFunctions) {
    const id = name.replace(/[^a-zA-Z0-9]/g, '');
    for (const metric of ['Errors', 'Throttles']) {
      r[`${id}${metric}`] = platformAlarm(name, metric, environment);
    }
  }
  addWorkerQueueAlarms(r);
  addNftRefreshAlarms(r);
  addApiEndpointMonitoring(r, environment);
  if (latencySync) addApiLatencySync(r);
  serializeLogSubscriptions(r);
  doc.Outputs = {
    LogRelayRoleArn: { Value: attr('LogRole') },
    AlarmForwardRoleArn: { Value: attr('AlarmForwardRole') }
  };
  return {
    doc,
    platformOnly: platformOnly.map((item) => ({
      name: item.name,
      owner: item.owner,
      coverage: ['lambda-errors', 'lambda-throttles'],
      deployCode: false
    })),
    coverage: services.map((service) => ({
      service: service.name,
      region: service.aws_region[environment],
      functions: service.verification_targets,
      coverage: service.verification_targets.length
        ? ['structured-error-logs', 'lambda-errors', 'lambda-throttles']
        : ['infrastructure-only-no-lambda']
    })),
    otherRegions: otherRegions.map((service) => ({
      service: service.name,
      region: service.aws_region[environment],
      functions: service.verification_targets,
      coverage: ['outside-source-region-service-stack-alarms-only']
    }))
  };
}

const outputs = {};
for (const environment of ['prod', 'staging']) {
  outputs[`monitoring-${environment}.json`] = monitoringTemplate(environment);
  const source = sourceTemplate(environment);
  outputs[`source-${environment}.json`] = source.doc;
  outputs[`coverage-${environment}.json`] = {
    environment,
    source: 'src/config/deploy-services.json',
    retainedSource: 'ops/monitoring/retained-producers.json',
    services: source.coverage,
    otherRegionServices: source.otherRegions,
    supplementalSource: 'ops/monitoring/platform-functions.json',
    platformOnly: source.platformOnly
  };
}
for (const [name, doc] of Object.entries(outputs)) {
  const path = new URL(name, base);
  const contents = `${JSON.stringify(doc, null, 2)}\n`;
  if (process.argv.includes('--check')) {
    if ((await readFile(path, 'utf8')) !== contents)
      throw new Error(`Stale generated monitoring artifact: ${name}`);
  } else await writeFile(path, contents);
}
console.log(
  `Monitoring templates and coverage ${process.argv.includes('--check') ? 'verified' : 'generated'} in ${fileURLToPath(base).split(/[/\\]/).at(-2)}.`
);
