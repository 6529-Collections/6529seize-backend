import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('low-control audit grants only the existing archive prefix and preserves collector failure alarms', () => {
  for (const environment of ['prod', 'staging']) {
    const resources = JSON.parse(
      readFileSync(
        new URL(`../monitoring-${environment}.json`, import.meta.url),
        'utf8'
      )
    ).Resources;
    const statements =
      resources.CriticalCollector.Properties.Policies[0].Statement;
    const s3 = statements.filter((entry: { Action: string[] }) =>
      entry.Action.includes('s3:PutObject')
    );
    assert.deepEqual(s3, [
      {
        Effect: 'Allow',
        Action: ['s3:PutObject'],
        Resource: { 'Fn::Sub': '${Archive.Arn}/controls/v1/*' }
      }
    ]);
    assert.equal(
      statements.some((entry: { Action: string[] }) =>
        entry.Action.includes('sns:Publish')
      ),
      false
    );
    const errors = resources.CriticalCollectorErrors.Properties;
    assert.equal(errors.MetricName, 'Errors');
    assert.equal(errors.EvaluationPeriods, 1);
    assert.deepEqual(errors.AlarmActions, [{ Ref: 'FallbackTopic' }]);
    assert.equal(
      resources.CriticalRule.Properties.Targets[0].RetryPolicy
        .MaximumRetryAttempts,
      185
    );
  }
});

test('catalog log subscriptions form one deterministic acyclic chain without changing their resource contract', () => {
  const retainedFunctions = new Set<string>(
    JSON.parse(
      readFileSync(
        new URL('../retained-producers.json', import.meta.url),
        'utf8'
      )
    ).services.flatMap(
      (service: { verification_targets: string[] }) =>
        service.verification_targets
    )
  );
  for (const env of ['prod', 'staging']) {
    const resources = JSON.parse(
      readFileSync(new URL(`../source-${env}.json`, import.meta.url), 'utf8')
    ).Resources;
    const coverage = JSON.parse(
      readFileSync(new URL(`../coverage-${env}.json`, import.meta.url), 'utf8')
    );
    const subscriptions = coverage.services
      .flatMap((service: { functions: string[] }) => service.functions)
      .map((name: string) => ({
        name,
        id: `${name.replace(/[^a-zA-Z0-9]/g, '')}ErrorLogs`
      }))
      .sort((left: { id: string }, right: { id: string }) => {
        if (left.id === right.id) return 0;
        return left.id < right.id ? -1 : 1;
      });
    const actualIds = Object.keys(resources).filter(
      (id) => resources[id].Type === 'AWS::Logs::SubscriptionFilter'
    );
    assert.ok(subscriptions.length > 1);
    assert.equal(actualIds.length, subscriptions.length);
    assert.equal(
      new Set(subscriptions.map(({ id }: { id: string }) => id)).size,
      subscriptions.length
    );
    let previous: string | undefined;
    for (const { id, name } of subscriptions) {
      // Exactly one predecessor after the root proves a complete, acyclic chain.
      assert.deepEqual(
        resources[id],
        {
          Type: 'AWS::Logs::SubscriptionFilter',
          DependsOn: previous ? ['LogPermission', previous] : ['LogPermission'],
          Properties: {
            DestinationArn: { 'Fn::GetAtt': ['LogRelay', 'Arn'] },
            LogGroupName: `/aws/lambda/${name}`,
            FilterPattern: retainedFunctions.has(name)
              ? '"6529.ops.error.v1"'
              : '?"6529.ops.error.v1" ?"6529.ops.loop-health.v1"'
          }
        },
        `${env}: ${id}`
      );
      previous = id;
    }
  }
});

test('NFT refresher throttling requires three breaching minutes out of five while failures remain immediate', () => {
  for (const env of ['prod', 'staging']) {
    const resources = JSON.parse(
      readFileSync(new URL(`../source-${env}.json`, import.meta.url), 'utf8')
    ).Resources;
    const throttles = resources.nftLinkRefresherLoopThrottles.Properties;
    const errors = resources.nftLinkRefresherLoopErrors.Properties;
    assert.equal(throttles.Namespace, 'AWS/Lambda');
    assert.equal(throttles.MetricName, 'Throttles');
    assert.deepEqual(throttles.Dimensions, [
      { Name: 'FunctionName', Value: 'nftLinkRefresherLoop' }
    ]);
    assert.equal(throttles.Period, 60);
    assert.equal(throttles.EvaluationPeriods, 5);
    assert.equal(throttles.DatapointsToAlarm, 3);
    assert.equal(throttles.Threshold, 1);
    assert.equal(throttles.ComparisonOperator, 'GreaterThanOrEqualToThreshold');
    assert.equal(throttles.TreatMissingData, 'notBreaching');
    assert.deepEqual(throttles.AlarmActions, []);
    assert.equal(errors.MetricName, 'Errors');
    assert.equal(errors.Period, 60);
    assert.equal(errors.EvaluationPeriods, 1);
    assert.equal(errors.Threshold, 1);
    assert.deepEqual(errors.AlarmActions, {
      'Fn::If': ['HasAlarmTopic', [{ Ref: 'ExistingAlarmTopicArn' }], []]
    });

    // This exception must not weaken other services or monitoring itself.
    for (const [id, resource] of Object.entries(resources) as [
      string,
      { Type: string; Properties: Record<string, unknown> }
    ][]) {
      if (
        ![
          'nftLinkRefresherLoopThrottles',
          'waveScoreRefreshLoopThrottles',
          'subscriptionCoverageReconciliationLoopThrottles',
          'nftsLoopThrottles',
          'releaseNotesGenerationLoopThrottles',
          'transactionsProcessingLoopThrottles'
        ].includes(id) &&
        resource.Type === 'AWS::CloudWatch::Alarm' &&
        resource.Properties.Namespace === 'AWS/Lambda'
      ) {
        assert.equal(resource.Properties.EvaluationPeriods, 1, id);
        assert.equal(resource.Properties.DatapointsToAlarm, undefined, id);
      }
    }
  }
});

test('transaction processing retains five-minute raw contention qualification and independent error actions', () => {
  for (const env of ['prod', 'staging']) {
    const resources = JSON.parse(
      readFileSync(new URL(`../source-${env}.json`, import.meta.url), 'utf8')
    ).Resources;
    const throttles = resources.transactionsProcessingLoopThrottles.Properties;
    const errors = resources.transactionsProcessingLoopErrors.Properties;
    assert.deepEqual(throttles, {
      AlarmName: {
        'Fn::Sub':
          'seize-monitoring-${Environment}-transactionsProcessingLoop-Throttles'
      },
      Namespace: 'AWS/Lambda',
      MetricName: 'Throttles',
      Dimensions: [
        { Name: 'FunctionName', Value: 'transactionsProcessingLoop' }
      ],
      Statistic: 'Sum',
      Period: 60,
      EvaluationPeriods: 5,
      DatapointsToAlarm: 5,
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
      AlarmActions: []
    });
    // Replay the observed three-minute burst, plus shorter and sustained cases.
    for (const { counts, expected } of [
      { counts: [0, 0, 5, 5, 7], expected: false },
      { counts: [0, 0, 0, 0, 100], expected: false },
      { counts: [0, 1, 1, 1, 1], expected: false },
      { counts: [1, 1, 0, 1, 1], expected: false },
      { counts: [1, 1, 1, 1, 1], expected: true }
    ]) {
      const breachingMinutes: number = counts.filter(
        (count) => count >= throttles.Threshold
      ).length;
      assert.equal(breachingMinutes >= throttles.DatapointsToAlarm, expected);
    }
    assert.equal(errors.MetricName, 'Errors');
    assert.equal(errors.Period, 60);
    assert.equal(errors.EvaluationPeriods, 1);
    assert.equal(errors.DatapointsToAlarm, undefined);
    assert.equal(errors.Threshold, 1);
    assert.deepEqual(errors.AlarmActions, {
      'Fn::If': ['HasAlarmTopic', [{ Ref: 'ExistingAlarmTopicArn' }], []]
    });
  }
});

test('overlapping workers retain raw throttle qualification while processing-health monitoring owns notifications', () => {
  for (const env of ['prod', 'staging']) {
    const resources = JSON.parse(
      readFileSync(new URL(`../source-${env}.json`, import.meta.url), 'utf8')
    ).Resources;
    for (const name of ['subscriptionCoverageReconciliationLoop', 'nftsLoop']) {
      const throttles = resources[`${name}Throttles`].Properties;
      const errors = resources[`${name}Errors`].Properties;
      assert.deepEqual(throttles, {
        AlarmName: {
          'Fn::Sub': `seize-monitoring-\${Environment}-${name}-Throttles`
        },
        Namespace: 'AWS/Lambda',
        MetricName: 'Throttles',
        Dimensions: [{ Name: 'FunctionName', Value: name }],
        Statistic: 'Sum',
        Period: 60,
        EvaluationPeriods: 5,
        DatapointsToAlarm: 3,
        Threshold: 1,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
        TreatMissingData: 'notBreaching',
        AlarmActions: []
      });
      assert.equal(errors.MetricName, 'Errors');
      assert.equal(errors.EvaluationPeriods, 1);
      assert.equal(errors.DatapointsToAlarm, undefined);
      assert.equal(errors.Threshold, 1);
      assert.deepEqual(errors.AlarmActions, {
        'Fn::If': ['HasAlarmTopic', [{ Ref: 'ExistingAlarmTopicArn' }], []]
      });
    }
    assert.equal(resources.LogRelayErrors.Properties.EvaluationPeriods, 1);
    assert.equal(
      resources.RelayDeadLettersAlarm.Properties.EvaluationPeriods,
      1
    );
  }
});

test('release-note contention uses processing-health routing while errors retain immediate email actions', () => {
  const prod = JSON.parse(
    readFileSync(new URL('../source-prod.json', import.meta.url), 'utf8')
  ).Resources;
  const stage = JSON.parse(
    readFileSync(new URL('../source-staging.json', import.meta.url), 'utf8')
  ).Resources;
  assert.equal(stage.releaseNotesGenerationLoopThrottles, undefined);
  const throttle = prod.releaseNotesGenerationLoopThrottles.Properties;
  assert.deepEqual(throttle, {
    AlarmName: {
      'Fn::Sub':
        'seize-monitoring-${Environment}-releaseNotesGenerationLoop-Throttles'
    },
    Namespace: 'AWS/Lambda',
    MetricName: 'Throttles',
    Dimensions: [{ Name: 'FunctionName', Value: 'releaseNotesGenerationLoop' }],
    Statistic: 'Sum',
    Period: 60,
    EvaluationPeriods: 5,
    DatapointsToAlarm: 3,
    Threshold: 1,
    ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    TreatMissingData: 'notBreaching',
    AlarmActions: []
  });
  const error = prod.releaseNotesGenerationLoopErrors.Properties;
  assert.equal(error.MetricName, 'Errors');
  assert.equal(error.Period, 60);
  assert.equal(error.EvaluationPeriods, 1);
  assert.equal(error.DatapointsToAlarm, undefined);
  assert.equal(error.Threshold, 1);
  assert.deepEqual(error.AlarmActions, {
    'Fn::If': ['HasAlarmTopic', [{ Ref: 'ExistingAlarmTopicArn' }], []]
  });
  assert.equal(prod.LogRelayErrors.Properties.EvaluationPeriods, 1);
  assert.equal(prod.RelayDeadLettersAlarm.Properties.EvaluationPeriods, 1);
});

test('the production media resizer error alarm requires two failures in five minutes', () => {
  const prod = JSON.parse(
    readFileSync(new URL('../source-prod.json', import.meta.url), 'utf8')
  ).Resources;
  const stage = JSON.parse(
    readFileSync(new URL('../source-staging.json', import.meta.url), 'utf8')
  ).Resources;
  assert.deepEqual(prod.mediaResizerLoopErrors.Properties, {
    AlarmName: {
      'Fn::Sub': 'seize-monitoring-${Environment}-mediaResizerLoop-Errors'
    },
    Namespace: 'AWS/Lambda',
    MetricName: 'Errors',
    Dimensions: [{ Name: 'FunctionName', Value: 'mediaResizerLoop' }],
    Statistic: 'Sum',
    Period: 300,
    EvaluationPeriods: 1,
    Threshold: 2,
    ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    TreatMissingData: 'notBreaching',
    AlarmActions: {
      'Fn::If': ['HasAlarmTopic', [{ Ref: 'ExistingAlarmTopicArn' }], []]
    }
  });
  assert.equal(prod.mediaResizerLoopThrottles.Properties.Period, 60);
  assert.equal(prod.mediaResizerLoopThrottles.Properties.Threshold, 1);
  const stagingErrors = stage.mediaResizerLoopErrors?.Properties;
  if (stagingErrors) {
    assert.equal(stagingErrors.Period, 60);
    assert.equal(stagingErrors.Threshold, 1);
  }
});

test('wave throttling is sustained while queue backlog and dead letters have independent alarms', () => {
  for (const env of ['prod', 'staging']) {
    const resources = JSON.parse(
      readFileSync(new URL(`../source-${env}.json`, import.meta.url), 'utf8')
    ).Resources;
    const throttles = resources.waveScoreRefreshLoopThrottles.Properties;
    assert.equal(throttles.EvaluationPeriods, 5);
    assert.equal(throttles.DatapointsToAlarm, 3);
    assert.equal(throttles.Period, 60);
    assert.equal(throttles.Threshold, 1);
    assert.equal(
      resources.waveScoreRefreshLoopErrors.Properties.EvaluationPeriods,
      1
    );
    for (const [id, queue] of [
      ['WaveScoreDirtyAge', 'wave-score-refresh-dirty.fifo'],
      ['WaveScoreStartAge', 'wave-score-refresh-start.fifo'],
      ['WaveScoreDirtyDeadLetters', 'wave-score-refresh-dirty-dlq.fifo'],
      ['PushNotificationsAge', 'firebase-push-notifications'],
      ['PushNotificationsDeadLetters', 'firebase-push-notifications-dlq']
    ]) {
      const alarm = resources[id!].Properties;
      const deadLetters = id!.endsWith('DeadLetters');
      assert.equal(alarm.Namespace, 'AWS/SQS');
      assert.deepEqual(alarm.Dimensions, [{ Name: 'QueueName', Value: queue }]);
      assert.equal(
        alarm.MetricName,
        deadLetters
          ? 'ApproximateNumberOfMessagesVisible'
          : 'ApproximateAgeOfOldestMessage'
      );
      assert.equal(alarm.Statistic, 'Maximum');
      assert.equal(alarm.Period, 60);
      assert.equal(alarm.Threshold, deadLetters ? 1 : 1800);
      assert.equal(alarm.EvaluationPeriods, deadLetters ? 1 : 5);
      assert.equal(alarm.DatapointsToAlarm, deadLetters ? undefined : 3);
      assert.equal(alarm.TreatMissingData, 'notBreaching');
      assert.deepEqual(alarm.AlarmActions, {
        'Fn::If': ['HasAlarmTopic', [{ Ref: 'ExistingAlarmTopicArn' }], []]
      });
    }
    const worker = readFileSync(
      new URL(
        '../../../src/waveScoreRefreshLoop/serverless.yaml',
        import.meta.url
      ),
      'utf8'
    );
    assert.match(worker, /reservedConcurrency: 1\r?\n/);
    assert.doesNotMatch(worker, /maximumConcurrency:/);
    assert.match(worker, /MetricName: 'waveScoreRefreshLoop_OOMErrorCount'/);
  }
});

test('event-bus forwarding retains its local DLQ and failure alarm without unsupported retry settings', () => {
  for (const env of ['prod', 'staging']) {
    const source = JSON.parse(
      readFileSync(new URL(`../source-${env}.json`, import.meta.url), 'utf8')
    ).Resources;
    const target = source.AlarmForwardRule.Properties.Targets[0];
    assert.deepEqual(target.Arn, { Ref: 'MonitoringEventBusArn' });
    assert.equal(Object.hasOwn(target, 'RetryPolicy'), false);
    assert.deepEqual(target.DeadLetterConfig.Arn, {
      'Fn::GetAtt': ['RelayDeadLetters', 'Arn']
    });
    assert.equal(source.RelayDeadLetters.DeletionPolicy, 'Retain');
    assert.equal(source.RelayDeadLetters.Properties.SqsManagedSseEnabled, true);
    assert.equal(
      source.RelayDeadLetters.Properties.MessageRetentionPeriod,
      1209600
    );
    const grant =
      source.RelayDeadLettersPolicy.Properties.PolicyDocument.Statement[0];
    assert.deepEqual(grant.Principal, { Service: 'events.amazonaws.com' });
    assert.equal(grant.Action, 'sqs:SendMessage');
    assert.deepEqual(grant.Resource, target.DeadLetterConfig.Arn);
    assert.deepEqual(grant.Condition.ArnEquals['aws:SourceArn'], {
      'Fn::GetAtt': ['AlarmForwardRule', 'Arn']
    });
    const alarm = source.RelayDeadLettersAlarm.Properties;
    assert.equal(alarm.Namespace, 'AWS/SQS');
    assert.equal(alarm.MetricName, 'ApproximateNumberOfMessagesVisible');
    assert.equal(alarm.Statistic, 'Maximum');
    assert.equal(alarm.Threshold, 1);
    assert.deepEqual(alarm.Dimensions, [
      {
        Name: 'QueueName',
        Value: { 'Fn::GetAtt': ['RelayDeadLetters', 'QueueName'] }
      }
    ]);
    assert.deepEqual(alarm.AlarmActions, {
      'Fn::If': ['HasAlarmTopic', [{ Ref: 'ExistingAlarmTopicArn' }], []]
    });
    const monitor = JSON.parse(
      readFileSync(
        new URL(`../monitoring-${env}.json`, import.meta.url),
        'utf8'
      )
    ).Resources;
    for (const lane of ['Normal', 'Critical']) {
      assert.deepEqual(
        monitor[`${lane}Rule`].Properties.Targets[0].RetryPolicy,
        {
          MaximumEventAgeInSeconds: 86400,
          MaximumRetryAttempts: 185
        }
      );
    }
  }
});

test('source catalog coverage is complete and monitoring delivery has no application runtime boundary', () => {
  const catalog = JSON.parse(
    readFileSync(
      new URL('../../../src/config/deploy-services.json', import.meta.url),
      'utf8'
    )
  );
  for (const env of ['prod', 'staging']) {
    const monitor = JSON.parse(
      readFileSync(
        new URL(`../monitoring-${env}.json`, import.meta.url),
        'utf8'
      )
    );
    const source = JSON.parse(
      readFileSync(new URL(`../source-${env}.json`, import.meta.url), 'utf8')
    );
    const boundary = new RegExp(
      monitor.Parameters.RuntimePermissionsBoundaryArn.AllowedPattern
    );
    assert.equal(
      boundary.test(
        `arn:aws:iam::111111111111:policy/6529-observability-${env}-runtime-boundary`
      ),
      true
    );
    assert.equal(
      boundary.test(
        `arn:aws:iam::111111111111:policy/6529-observability-${env === 'prod' ? 'staging' : 'prod'}-runtime-boundary`
      ),
      false
    );
    const coverage = JSON.parse(
      readFileSync(new URL(`../coverage-${env}.json`, import.meta.url), 'utf8')
    );
    const retained = JSON.parse(
      readFileSync(
        new URL('../retained-producers.json', import.meta.url),
        'utf8'
      )
    );
    type CatalogService = {
      name: string;
      allowed_environments: string[];
      aws_region: Record<string, string>;
      verification_targets: string[];
    };
    const sourceRegion = catalog.services.find(
      (s: CatalogService) => s.name === 'api'
    ).aws_region[env];
    const deployed: CatalogService[] = [
      ...catalog.services,
      ...retained.services
    ].filter((s: CatalogService) => s.allowed_environments.includes(env));
    const targets: string[] = deployed
      .filter(
        (s) =>
          s.aws_region[env] === sourceRegion &&
          !(
            env === 'prod' &&
            [
              'signedRecordLogLoop',
              'validatorRosterLoop',
              'waveFanoutWorker'
            ].includes(s.name)
          )
      )
      .flatMap((s) => s.verification_targets);
    // A service deployed outside the single source region is listed apart and
    // gets no relay subscription in the regional source stack.
    const otherRegionTargets: string[] = deployed
      .filter((s) => s.aws_region[env] !== sourceRegion)
      .flatMap((s) => s.verification_targets);
    assert.deepEqual(
      coverage.otherRegionServices
        .flatMap((s: { functions: string[] }) => s.functions)
        .sort((left: string, right: string) => left.localeCompare(right)),
      otherRegionTargets.sort((left, right) => left.localeCompare(right))
    );
    assert.deepEqual(
      [
        ...new Set(
          coverage.services.map((s: { region: string }) => s.region)
        )
      ],
      [sourceRegion]
    );
    for (const name of otherRegionTargets) {
      assert.equal(
        source.Resources[`${name.replace(/[^a-zA-Z0-9]/g, '')}ErrorLogs`],
        undefined
      );
    }
    assert.deepEqual(
      coverage.services
        .flatMap((s: { functions: string[] }) => s.functions)
        .sort((left: string, right: string) => left.localeCompare(right)),
      targets.sort((left, right) => left.localeCompare(right))
    );
    const filters = Object.values(source.Resources).filter(
      (r: unknown) =>
        (r as { Type: string }).Type === 'AWS::Logs::SubscriptionFilter'
    );
    assert.equal(filters.length, targets.length);
    for (const item of coverage.platformOnly as {
      name: string;
      deployCode: boolean;
    }[]) {
      const id = item.name.replace(/[^a-zA-Z0-9]/g, '');
      assert.equal(item.deployCode, false);
      assert.equal(source.Resources[`${id}ErrorLogs`], undefined);
      assert.ok(source.Resources[`${id}Errors`]);
      assert.ok(source.Resources[`${id}Throttles`]);
      assert.equal(targets.includes(item.name), false);
    }
    assert.notEqual(
      monitor.Resources.NormalDispatcher,
      monitor.Resources.CriticalDispatcher
    );
    assert.equal(
      monitor.Resources.NormalDispatcher.Properties
        .ReservedConcurrentExecutions,
      3
    );
    assert.equal(
      monitor.Resources.CriticalDispatcher.Properties
        .ReservedConcurrentExecutions,
      3
    );
    assert.equal(JSON.stringify(monitor).includes('VpcConfig'), false);
    assert.equal(JSON.stringify(monitor).includes('rds:'), false);
    assert.equal(JSON.stringify(monitor).includes('redis'), false);
    for (const resource of Object.values(monitor.Resources) as {
      Type: string;
      Properties: Record<string, unknown>;
    }[]) {
      if (resource.Type === 'AWS::Serverless::Function') {
        assert.equal(resource.Properties.CodeUri, 'dist/');
        assert.deepEqual(resource.Properties.PermissionsBoundary, {
          Ref: 'RuntimePermissionsBoundaryArn'
        });
      }
    }
  }
});

test('archive logging and encrypted fallback preserve narrowly scoped delivery permissions', () => {
  for (const env of ['prod', 'staging']) {
    const monitor = JSON.parse(
      readFileSync(
        new URL(`../monitoring-${env}.json`, import.meta.url),
        'utf8'
      )
    );
    const resources = monitor.Resources;
    assert.deepEqual(resources.FallbackTopic.Properties.KmsMasterKeyId, {
      Ref: 'FallbackKmsKeyArn'
    });
    assert.equal(
      Object.values(resources).some(
        (r: unknown) => (r as { Type: string }).Type === 'AWS::KMS::Key'
      ),
      false
    );
    for (const name of ['NormalDispatcher', 'CriticalDispatcher', 'Archiver']) {
      const statements = resources[name].Properties.Policies[0].Statement;
      const kms = statements.find((s: { Action: string[] }) =>
        s.Action.includes('kms:GenerateDataKey')
      );
      assert.deepEqual(kms.Resource, { Ref: 'FallbackKmsKeyArn' });
      assert.deepEqual(kms.Action, ['kms:GenerateDataKey', 'kms:Decrypt']);
      assert.deepEqual(kms.Condition.StringEquals['kms:ViaService'], {
        'Fn::Sub': 'sns.${AWS::Region}.${AWS::URLSuffix}'
      });
    }
    for (const name of [
      'NormalCollector',
      'CriticalCollector',
      'SentryIngress',
      'Health',
      'Probe'
    ]) {
      assert.equal(
        JSON.stringify(resources[name].Properties.Policies).includes('kms:'),
        false
      );
    }
    const alarmPublish =
      resources.FallbackTopicPolicy.Properties.PolicyDocument.Statement[0];
    assert.deepEqual(alarmPublish.Principal, {
      Service: 'cloudwatch.amazonaws.com'
    });
    assert.deepEqual(alarmPublish.Condition.StringEquals['aws:SourceAccount'], {
      Ref: 'AWS::AccountId'
    });
    assert.match(
      alarmPublish.Condition.ArnLike['aws:SourceArn']['Fn::Sub'],
      /alarm:seize-monitoring-\$\{Environment\}-\*/
    );
    assert.equal(resources.Archive.DependsOn, 'ArchiveAccessLogsPolicy');
    assert.deepEqual(
      resources.Archive.Properties.LoggingConfiguration.DestinationBucketName,
      { Ref: 'ArchiveAccessLogs' }
    );
    const logSink = resources.ArchiveAccessLogs;
    assert.equal(logSink.DeletionPolicy, 'Retain');
    assert.equal(logSink.Properties.VersioningConfiguration.Status, 'Enabled');
    assert.equal(logSink.Properties.LoggingConfiguration, undefined);
    assert.equal(
      logSink.Properties.LifecycleConfiguration.Rules[0].ExpirationInDays,
      90
    );
    assert.equal(
      logSink.Properties.LifecycleConfiguration.Rules[0]
        .NoncurrentVersionExpiration.NoncurrentDays,
      90
    );
    const write =
      resources.ArchiveAccessLogsPolicy.Properties.PolicyDocument.Statement[0];
    assert.deepEqual(write.Principal, { Service: 'logging.s3.amazonaws.com' });
    assert.deepEqual(write.Condition.StringEquals['aws:SourceAccount'], {
      Ref: 'AWS::AccountId'
    });
    assert.equal(
      JSON.stringify(write.Condition.ArnEquals).includes('*'),
      false
    );
  }
});

test('NFT incidents use completed outcomes, sample gates, sustained failures and observed-success recovery', () => {
  for (const environment of ['prod', 'staging']) {
    const resources = JSON.parse(
      readFileSync(
        new URL(`../source-${environment}.json`, import.meta.url),
        'utf8'
      )
    ).Resources;
    for (const provider of [
      'SUPERRARE',
      'OPENSEA',
      'FOUNDATION',
      'MANIFOLD',
      'TRANSIENT',
      'GAMMAIO'
    ]) {
      for (const kind of ['FailureRate', 'NewUnavailableSurge']) {
        const alarm = resources[`NftRefresh${provider}${kind}`].Properties;
        assert.equal(alarm.TreatMissingData, 'ignore');
        assert.equal(alarm.EvaluationPeriods, kind === 'FailureRate' ? 3 : 1);
        assert.deepEqual(alarm.OKActions, alarm.AlarmActions);
        const inputs = alarm.Metrics.filter(
          (metric: { MetricStat?: unknown }) => metric.MetricStat
        );
        for (const input of inputs) {
          assert.equal(
            input.MetricStat.Period,
            kind === 'FailureRate' ? 300 : 900
          );
          assert.equal(
            input.MetricStat.Metric.Namespace,
            '6529/NftLinkRefresher'
          );
          assert.deepEqual(input.MetricStat.Metric.Dimensions, [
            { Name: 'Environment', Value: { Ref: 'Environment' } },
            { Name: 'Provider', Value: provider }
          ]);
        }
        const expression = alarm.Metrics.at(-1).Expression;
        assert.equal(
          expression,
          kind === 'FailureRate'
            ? 'IF((s+f)>=20,IF(100*f/(s+f)>=5,1,0))'
            : 'IF((c>=20) AND (((n>=5 AND 100*n/c>=10) OR p>=5) OR s>0),IF((n>=5 AND 100*n/c>=10) OR p>=5,1,0))'
        );
      }
    }
    const body = JSON.parse(
      resources.NftRefreshDashboard.Properties.DashboardBody['Fn::Sub']
    );
    assert.equal(body.widgets.length, 12);
    for (const widget of body.widgets) {
      assert.equal(widget.properties.region, '${AWS::Region}');
      assert.equal(widget.properties.accountId, '${AWS::AccountId}');
      for (const metric of widget.properties.metrics) {
        assert.equal(metric.length, 6);
        assert.equal(metric[0], '6529/NftLinkRefresher');
        assert.equal(metric[4], 'Provider');
      }
    }
    assert.equal(resources.NftRefreshAge.Properties.Threshold, 1800);
    assert.equal(resources.NftRefreshDeadLetters.Properties.Threshold, 1);
    assert.equal(
      resources.nftLinkRefresherLoopErrors.Properties.EvaluationPeriods,
      1
    );
  }
});

test('source coverage enrolls both Drop Forge workers and defers Signed Record Log only in production', () => {
  for (const env of ['prod', 'staging']) {
    const { Resources } = JSON.parse(
      readFileSync(new URL(`../source-${env}.json`, import.meta.url), 'utf8')
    );
    for (const name of ['dropForgeLaunchHandler', 'memesDistributionHandler']) {
      assert.equal(
        Resources[`${name}ErrorLogs`]?.Properties.LogGroupName,
        `/aws/lambda/${name}`
      );
    }
    for (const name of ['signedRecordLogCloser', 'signedRecordLogArchiver']) {
      assert.equal(Boolean(Resources[`${name}ErrorLogs`]), env === 'staging');
      assert.equal(Boolean(Resources[`${name}Errors`]), env === 'staging');
      assert.equal(Boolean(Resources[`${name}Throttles`]), env === 'staging');
    }
    assert.equal(Resources.rpcProxyErrors, undefined);
    assert.equal(Resources.rpcProxyThrottles, undefined);
  }
});

test('retired competition migrator has no deployment or monitoring registration', () => {
  const name = 'competitionMigrationLoop';
  const catalog = JSON.parse(readFileSync(new URL('../../../src/config/deploy-services.json', import.meta.url), 'utf8'));
  const retained = JSON.parse(readFileSync(new URL('../retained-producers.json', import.meta.url), 'utf8'));
  assert.equal(catalog.services.some((service: { name: string }) => service.name === name), false);
  assert.equal(retained.services.some((service: { name: string }) => service.name === name), false);
  for (const env of ['prod', 'staging']) {
    const source = JSON.parse(readFileSync(new URL(`../source-${env}.json`, import.meta.url), 'utf8'));
    const monitor = JSON.parse(readFileSync(new URL(`../monitoring-${env}.json`, import.meta.url), 'utf8'));
    const coverage = JSON.parse(readFileSync(new URL(`../coverage-${env}.json`, import.meta.url), 'utf8'));
    assert.equal(coverage.services.some((service: { service: string }) => service.service === name), false);
    assert.equal(JSON.stringify(source).includes(name), false);
    assert.equal(JSON.stringify(monitor).includes(name), false);
  }
});

test('each source stack gets the API endpoint dashboard and saved queries, and no API alarm while the catalog is empty', () => {
  for (const env of ['prod', 'staging']) {
    const { Resources } = JSON.parse(
      readFileSync(new URL(`../source-${env}.json`, import.meta.url), 'utf8')
    );
    assert.deepEqual(Resources.ApiEndpointsDashboard.Properties.DashboardName, {
      'Fn::Sub': 'seize-monitoring-${Environment}-api-endpoints'
    });
    const body =
      Resources.ApiEndpointsDashboard.Properties.DashboardBody['Fn::Sub'];
    assert.ok(body.includes("SOURCE '/aws/lambda/seizeAPI'"));
    assert.ok(body.includes('"FunctionName","seizeAPI"'));
    const queries = Object.keys(Resources).filter(
      (id) => Resources[id].Type === 'AWS::Logs::QueryDefinition'
    );
    assert.equal(queries.length, 9);
    for (const id of queries) {
      assert.match(id, /^ApiEndpointsQuery/);
      assert.deepEqual(Resources[id].Properties.LogGroupNames, [
        '/aws/lambda/seizeAPI'
      ]);
    }
    assert.deepEqual(
      Object.keys(Resources).filter(
        (id) =>
          id.startsWith('ApiEndpointAlarm') ||
          (Resources[id].Type === 'AWS::CloudWatch::Alarm' &&
            JSON.stringify(Resources[id]).includes('6529/Api'))
      ),
      []
    );
  }
});

test('only the environments of the latency policy get the alarm job, its role and the dashboard note', async () => {
  const { LATENCY_POLICY } = await import('./api-latency-alarms.js');
  // Production only: staging keeps no latency alarms.
  assert.deepEqual(LATENCY_POLICY.environments, ['prod']);
  const staging = JSON.parse(
    readFileSync(new URL('../source-staging.json', import.meta.url), 'utf8')
  );
  assert.deepEqual(
    Object.keys(staging.Resources).filter((id) => id.startsWith('ApiLatency')),
    []
  );
  assert.equal(JSON.stringify(staging).includes('api-latency'), false);
  // Without the role there is nothing for a boundary to attach to, and an
  // unused parameter or condition fails the template lint.
  assert.equal(staging.Parameters.ServiceRoleBoundaryArn, undefined);
  assert.equal(staging.Conditions.HasServiceRoleBoundary, undefined);
  const prod = JSON.parse(
    readFileSync(new URL('../source-prod.json', import.meta.url), 'utf8')
  );
  assert.ok(
    prod.Resources.ApiEndpointsDashboard.Properties.DashboardBody[
      'Fn::Sub'
    ].includes('seize-monitoring-${Environment}-api-latency/<route>')
  );
});

test('the source stack runs the latency alarm sync on a schedule with rights to its own alarms only', async () => {
  const { LATENCY_POLICY, latencyAlarmPrefix, latencySyncName } = await import(
    './api-latency-alarms.js'
  );
  for (const env of ['prod', 'staging'] as const) {
    if (!LATENCY_POLICY.environments.includes(env)) continue;
    const template = JSON.parse(
      readFileSync(new URL(`../source-${env}.json`, import.meta.url), 'utf8')
    );
    const r = template.Resources;
    const named = (value: { 'Fn::Sub': string }) =>
      value['Fn::Sub'].replaceAll('${Environment}', env);
    const fn = r.ApiLatencySync.Properties;
    assert.equal(named(fn.FunctionName), latencySyncName(env));
    assert.equal(fn.Handler, 'handlers.syncApiLatencyAlarms');
    assert.deepEqual(fn.Role, { 'Fn::GetAtt': ['ApiLatencySyncRole', 'Arn'] });
    assert.equal(fn.ReservedConcurrentExecutions, 1);
    // A failed run is not repeated: the next scheduled run is the retry, so
    // one failure is one alarm.
    assert.deepEqual(fn.EventInvokeConfig, {
      MaximumEventAgeInSeconds: 300,
      MaximumRetryAttempts: 0
    });
    assert.deepEqual(fn.Environment.Variables, {
      ENVIRONMENT: { Ref: 'Environment' },
      ALARM_TOPIC_ARN: { Ref: 'ExistingAlarmTopicArn' }
    });
    assert.deepEqual(fn.Events, {
      Schedule: {
        Type: 'Schedule',
        Properties: { Schedule: 'cron(0/15 * * * ? *)', Enabled: true }
      },
      Retire: {
        Type: 'Schedule',
        Properties: {
          Schedule: 'cron(7 3 * * ? *)',
          Input: '{"retire":true}',
          Enabled: true
        }
      }
    });
    assert.equal(
      named(r.ApiLatencySyncLogs.Properties.LogGroupName),
      `/aws/lambda/${latencySyncName(env)}`
    );
    assert.equal(r.ApiLatencySyncLogs.Properties.RetentionInDays, 30);

    const role = r.ApiLatencySyncRole.Properties;
    assert.equal(named(role.RoleName), latencySyncName(env));
    assert.deepEqual(role.PermissionsBoundary, {
      'Fn::If': [
        'HasServiceRoleBoundary',
        { Ref: 'ServiceRoleBoundaryArn' },
        { Ref: 'AWS::NoValue' }
      ]
    });
    assert.equal(template.Parameters.ServiceRoleBoundaryArn.Default, '');
    const boundary = new RegExp(
      template.Parameters.ServiceRoleBoundaryArn.AllowedPattern
    );
    for (const [value, allowed] of [
      ['', true],
      ['arn:aws:iam::123456789012:policy/LeadDeveloperBoundary', true],
      ['arn:aws:iam::aws:policy/AdministratorAccess', false],
      ['arn:aws:iam::123456789012:role/Admin', false]
    ] as const)
      assert.equal(boundary.test(value), allowed, value);
    const statements = role.Policies[0].PolicyDocument.Statement;
    assert.equal(role.Policies.length, 1);
    assert.equal(role.ManagedPolicyArns, undefined);
    assert.deepEqual(
      statements.map((entry: { Action: string[] }) => entry.Action),
      [
        ['logs:CreateLogStream', 'logs:PutLogEvents'],
        ['cloudwatch:ListMetrics', 'cloudwatch:GetMetricData'],
        ['cloudwatch:DescribeAlarms'],
        [
          'cloudwatch:PutMetricAlarm',
          'cloudwatch:DeleteAlarms',
          'cloudwatch:TagResource'
        ]
      ]
    );
    assert.equal(
      named(statements[0].Resource),
      `arn:\${AWS::Partition}:logs:\${AWS::Region}:\${AWS::AccountId}:log-group:/aws/lambda/${latencySyncName(env)}:*`
    );
    // Only the two metric reads, which have no resource-level form, are
    // granted on every resource.
    assert.equal(statements[1].Resource, '*');
    assert.equal(
      statements[2].Resource['Fn::Sub'],
      'arn:${AWS::Partition}:cloudwatch:${AWS::Region}:${AWS::AccountId}:alarm:*'
    );
    // Writes reach the alarms of the latency policy and nothing else.
    assert.equal(
      named(statements[3].Resource),
      `arn:\${AWS::Partition}:cloudwatch:\${AWS::Region}:\${AWS::AccountId}:alarm:${latencyAlarmPrefix(env)}*`
    );

    const errors = r.ApiLatencySyncErrors.Properties;
    assert.equal(named(errors.AlarmName), `${latencySyncName(env)}-Errors`);
    // Outside the policy's prefix: a failing job is a platform alarm.
    assert.equal(
      named(errors.AlarmName).startsWith(latencyAlarmPrefix(env)),
      false
    );
    assert.deepEqual(errors.Dimensions, [
      { Name: 'FunctionName', Value: { Ref: 'ApiLatencySync' } }
    ]);
    assert.equal(errors.Period, 60);
    assert.equal(errors.EvaluationPeriods, 1);
    assert.equal(errors.Threshold, 1);
    assert.equal(errors.TreatMissingData, 'notBreaching');
    assert.deepEqual(errors.AlarmActions, {
      'Fn::If': ['HasAlarmTopic', [{ Ref: 'ExistingAlarmTopicArn' }], []]
    });
    // The transform adds a rule and a permission per schedule and the
    // invoke configuration.
    assert.ok(Object.keys(r).length + 5 < 500);
  }
});

test('latency policy alarms reach the normal collector and every other alarm the protected one', async () => {
  const { latencyAlarmPrefix } = await import('./api-latency-alarms.js');
  for (const env of ['prod', 'staging'] as const) {
    const r = JSON.parse(
      readFileSync(new URL(`../monitoring-${env}.json`, import.meta.url), 'utf8')
    ).Resources;
    const prefix = (value: { 'Fn::Sub': string }) =>
      value['Fn::Sub'].replaceAll('${Environment}', env);
    const alarms = (alarmName: unknown) => ({
      source: ['aws.cloudwatch'],
      region: [{ Ref: 'SourceRegion' }],
      'detail-type': ['CloudWatch Alarm State Change'],
      detail: { alarmName: [alarmName] }
    });
    const latency = r.NormalRule.Properties.EventPattern.$or[1].detail
      .alarmName[0].prefix;
    assert.equal(prefix(latency), latencyAlarmPrefix(env));
    // The two rules split every alarm name between them on one prefix: the
    // normal lane takes the latency policy's alarms beside application
    // events, and the protected lane every other alarm.
    assert.deepEqual(r.NormalRule.Properties.EventPattern, {
      account: [{ Ref: 'SourceAccountId' }],
      $or: [
        {
          source: ['6529.ops'],
          'detail-type': ['6529.ops.error.v1', '6529.ops.loop-health.v1']
        },
        alarms({ prefix: latency })
      ]
    });
    assert.deepEqual(r.CriticalRule.Properties.EventPattern, {
      account: [{ Ref: 'SourceAccountId' }],
      ...alarms({ 'anything-but': { prefix: latency } })
    });
    // No rule, permission or queue policy is added for it.
    assert.deepEqual(
      Object.keys(r)
        .filter((id) => r[id].Type === 'AWS::Events::Rule')
        .filter((id) =>
          JSON.stringify(r[id].Properties.Targets).includes('Collector')
        )
        .sort((left, right) => left.localeCompare(right)),
      ['CriticalRule', 'NormalRule']
    );
    assert.deepEqual(
      r.EventDeadLettersPolicy.Properties.PolicyDocument.Statement[0].Condition
        .ArnEquals['aws:SourceArn'],
      ['NormalRule', 'CriticalRule'].map((id) => ({
        'Fn::GetAtt': [id, 'Arn']
      }))
    );
    // Each collector knows its lane, and the normal one still cannot write
    // to the protected queue.
    assert.equal(
      r.NormalCollector.Properties.Environment.Variables.LANE,
      'normal'
    );
    assert.equal(
      r.CriticalCollector.Properties.Environment.Variables.LANE,
      'critical'
    );
    // The normal collector posts a bounded number of these warnings a minute.
    assert.equal(
      r.NormalCollector.Properties.Environment.Variables
        .LATENCY_ALERTS_PER_MINUTE,
      '10'
    );
    const sends = (id: string) =>
      r[id].Properties.Policies[0].Statement.filter(
        (entry: { Action: string[] }) => entry.Action.includes('sqs:SendMessage')
      ).map((entry: { Resource: unknown }) => entry.Resource);
    assert.deepEqual(sends('NormalCollector'), [
      { 'Fn::GetAtt': ['NormalQueue', 'Arn'] },
      { 'Fn::GetAtt': ['EventDeadLetters', 'Arn'] }
    ]);
    assert.deepEqual(sends('CriticalCollector'), [
      { 'Fn::GetAtt': ['CriticalQueue', 'Arn'] },
      { 'Fn::GetAtt': ['EventDeadLetters', 'Arn'] }
    ]);
  }
});
