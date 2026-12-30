import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';

type WorkflowStep = {
  name: string;
  if?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};

const workflow = parse(
  readFileSync(
    path.resolve(__dirname, '../.github/workflows/deploy.yml'),
    'utf8'
  )
);
const job = workflow.jobs['build-and-deploy'];
const steps: WorkflowStep[] = job.steps;
const guard = steps[0];
const sourceSha = 'a'.repeat(40);

function deployMediaResizer(overrides: Record<string, string> = {}) {
  const deploy = steps.find((step) => step.name === 'Deploy mediaResizerLoop')!;
  return spawnSync(
    'bash',
    [
      '-c',
      `
    git() { printf 'fixture'; }
    aws() {
      printf '%s\\n' "$*" >&2
      if [ "$2" = "$MOCK_FAILURE" ] || [ "$*" = "$MOCK_FAILURE" ]; then return 42; fi
      if [ "$2" = "get-function-configuration" ]; then printf '%s' "$MOCK_MEMORY"; fi
      if [ "$2" = "update-function-code" ] || [ "$2" = "update-function-configuration" ]; then
        printf '%s' "$MOCK_UPDATE_OUTPUT"
      fi
    }
    ${deploy.run}
  `
    ],
    {
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        MOCK_MEMORY: '2048',
        MOCK_FAILURE: '',
        MOCK_UPDATE_OUTPUT: '',
        ...overrides
      }
    }
  );
}

it('waits for both code and configuration updates and verifies GIF-worker memory', () => {
  const result = deployMediaResizer();
  expect(result.status).toBe(0);
  const calls = result.stderr.trim().split('\n');
  expect(calls).toHaveLength(5);
  expect(calls[0]).toContain(
    'update-function-code --function-name mediaResizerLoop --zip-file fileb://src/mediaResizerLoop/dist/index.zip'
  );
  expect(calls[1]).toBe(
    'lambda wait function-updated-v2 --function-name mediaResizerLoop'
  );
  expect(calls[2]).toContain(
    'update-function-configuration --function-name mediaResizerLoop --runtime nodejs24.x --memory-size 2048'
  );
  expect(calls[3]).toBe(calls[1]);
  expect(calls[4]).toContain(
    'get-function-configuration --function-name mediaResizerLoop --query MemorySize --output text'
  );
});

it('keeps the returned function configuration out of the log', () => {
  const result = deployMediaResizer({
    MOCK_UPDATE_OUTPUT: JSON.stringify({
      Environment: { Variables: { SETTING: 'value-not-for-logs' } }
    })
  });
  expect(result.status).toBe(0);
  expect(result.stdout).not.toContain('value-not-for-logs');
  expect(result.stderr).not.toContain('value-not-for-logs');
});

it('reports the actual and expected memory when verification fails', () => {
  const result = deployMediaResizer({ MOCK_MEMORY: '1028' });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain(
    '::error::mediaResizerLoop memory 1028 != 2048'
  );
});

it.each([
  ['update-function-code', 1],
  ['lambda wait function-updated-v2 --function-name mediaResizerLoop', 2],
  ['update-function-configuration', 3],
  ['get-function-configuration', 5]
])('stops immediately on failed AWS command %s', (command, calls) => {
  const result = deployMediaResizer({ MOCK_FAILURE: String(command) });
  expect(result.status).toBe(42);
  expect(result.stderr.trim().split('\n')).toHaveLength(calls as number);
});

it('rejects a missing media resizer before generating a deployment workflow', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'gif-deploy-config-'));
  try {
    for (const subdirectory of ['scripts', 'src/config', '.github/workflows']) {
      mkdirSync(path.join(directory, subdirectory), { recursive: true });
    }
    for (const file of [
      'scripts/generate-deploy-config.mjs',
      'src/config/deploy-config.validation.js'
    ]) {
      copyFileSync(
        path.resolve(__dirname, '..', file),
        path.join(directory, file)
      );
    }
    const config = JSON.parse(
      readFileSync(
        path.resolve(__dirname, '../src/config/deploy-services.json'),
        'utf8'
      )
    );
    config.services = config.services.filter(
      (service: { name: string }) => service.name !== 'mediaResizerLoop'
    );
    writeFileSync(
      path.join(directory, 'src/config/deploy-services.json'),
      JSON.stringify(config)
    );
    const result = spawnSync(
      process.execPath,
      [path.join(directory, 'scripts/generate-deploy-config.mjs')],
      { encoding: 'utf8', timeout: 10000 }
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('mediaResizerLoop memory_size is required');
    expect(
      existsSync(path.join(directory, '.github/workflows/deploy.yml'))
    ).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function validateDispatch(
  expectedSha: string,
  environment: 'staging' | 'prod' = 'staging',
  overrides: Record<string, string> = {}
) {
  return spawnSync('bash', ['-c', guard.run!], {
    encoding: 'utf8',
    timeout: 10000,
    env: {
      ...process.env,
      INTERNAL_SENTRY: 'false',
      SENTRY_DSN: '',
      INPUT_ENVIRONMENT: environment,
      INPUT_SERVICE: 'api',
      DB_SCHEMA_SCOPE: 'full',
      EXPECTED_SOURCE_SHA: expectedSha,
      GITHUB_SHA: sourceSha,
      GITHUB_REF:
        environment === 'prod' ? 'refs/heads/main' : 'refs/heads/1a-staging',
      ...overrides
    }
  });
}

/** A finished run's response, as the Lambda returns it for `scope`. */
function completedResponseOf(scope: string): unknown {
  if (scope === 'full') return null;
  if (scope === 'group-chain-legacy-uuid-backfill') {
    return { schema_scope: scope, completed: true, filled: 0, remaining: 0 };
  }
  return { schema_scope: scope, completed: true };
}

function invokeMigrationScope(
  scope: string,
  metadata: unknown = { StatusCode: 200 },
  response: unknown = completedResponseOf(scope),
  invocationExitCode = 0
) {
  const directory = mkdtempSync(path.join(tmpdir(), '6529-schema-scope-'));
  const argumentsPath = path.join(directory, 'arguments.txt');
  const attemptsPath = path.join(directory, 'attempts.txt');
  const remainingAttemptsPath = path.join(directory, 'remaining-attempts.txt');
  const invokeStep = steps.find(
    (step) => step.name === 'Run lambda and validate result'
  )!;
  const fakeCommands = `
sleep() { :; }
aws() {
  printf '%s\\n' "$@" > "$MOCK_SCHEMA_INVOCATION_PATH"
  printf '%s\\n' "$AWS_MAX_ATTEMPTS" >> "$MOCK_SCHEMA_ATTEMPTS_PATH"
  printf '%s' "$MOCK_SCHEMA_RESPONSE" > response.json
  printf '%s' "$MOCK_SCHEMA_METADATA"
  return "$MOCK_SCHEMA_EXIT_CODE"
}
`;
  try {
    const result = spawnSync(
      'bash',
      [
        '-c',
        `${fakeCommands}\n${guard.run}\n${invokeStep.run}\nprintf '%s' "$AWS_MAX_ATTEMPTS" > "$MOCK_SCHEMA_REMAINING_ATTEMPTS_PATH"`
      ],
      {
        cwd: directory,
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          ...process.env,
          INTERNAL_SENTRY: 'false',
          SENTRY_DSN: '',
          INPUT_ENVIRONMENT: 'prod',
          INPUT_SERVICE: 'dbMigrationsLoop',
          EXPECTED_SOURCE_SHA: sourceSha,
          DB_SCHEMA_SCOPE: scope,
          GITHUB_SHA: sourceSha,
          GITHUB_REF: 'refs/heads/main',
          MOCK_SCHEMA_INVOCATION_PATH: argumentsPath,
          AWS_MAX_ATTEMPTS: '7',
          MOCK_SCHEMA_ATTEMPTS_PATH: attemptsPath,
          MOCK_SCHEMA_REMAINING_ATTEMPTS_PATH: remainingAttemptsPath,
          MOCK_SCHEMA_EXIT_CODE: String(invocationExitCode),
          MOCK_SCHEMA_RESPONSE: JSON.stringify(response),
          MOCK_SCHEMA_METADATA: JSON.stringify(metadata)
        }
      }
    );
    const args = readFileSync(argumentsPath, 'utf8').trimEnd().split(/\r?\n/);
    const attempts = readFileSync(attemptsPath, 'utf8')
      .trimEnd()
      .split(/\r?\n/);
    const remainingAttempts = existsSync(remainingAttemptsPath)
      ? readFileSync(remainingAttemptsPath, 'utf8')
      : null;
    return { ...result, args, attempts, remainingAttempts };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('generated deployment source guard', () => {
  it.each(['staging', 'prod'] as const)(
    'requires the internal destination only when selected for %s',
    (environment) => {
      const internal = 'https://synthetic00000000@sentry.6529.io/42';
      const hosted = 'https://synthetic00000000@o1.ingest.sentry.io/42';
      const check = (enabled: boolean, dsn: string) =>
        validateDispatch(sourceSha, environment, {
          INTERNAL_SENTRY: String(enabled),
          SENTRY_DSN: dsn
        });
      expect(check(false, hosted).status).toBe(0);
      expect(check(true, internal).status).toBe(0);
      for (const dsn of ['', hosted, internal.replace('.io/', '.io.test/')]) {
        const result = check(true, dsn);
        expect(result.status).toBe(1);
        expect(result.stdout).toContain('internal HTTPS endpoint');
        expect(result.stdout).not.toContain('synthetic00000000');
      }
    }
  );

  it('binds the optional source input as data before checkout or credential configuration', () => {
    expect(workflow.on.workflow_dispatch.inputs.expected_source_sha).toEqual({
      type: 'string',
      description:
        'Exact reviewed source commit; fail if the branch resolves differently',
      required: false
    });
    expect(job.env.EXPECTED_SOURCE_SHA).toBe(
      '${{ github.event.inputs.expected_source_sha }}'
    );
    expect(guard.name).toBe(
      'Validate dispatch inputs before using credentials'
    );
    expect(guard.run).not.toContain('${{');
    const checkoutIndex = steps.findIndex((step) =>
      step.uses?.startsWith('actions/checkout@')
    );
    expect(checkoutIndex).toBeGreaterThan(0);
    expect(steps[checkoutIndex].with?.ref).toBe('${{ github.sha }}');
    expect(
      steps.findIndex((step) =>
        step.uses?.startsWith('aws-actions/configure-aws-credentials@')
      )
    ).toBeGreaterThan(checkoutIndex);
  });

  it.each(['staging', 'prod'] as const)(
    'accepts an exact reviewed SHA for %s',
    (environment) => {
      const result = validateDispatch(sourceSha, environment);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
    }
  );

  it('keeps ordinary callers compatible when the optional input is omitted', () => {
    expect(validateDispatch('').status).toBe(0);
  });

  it('rejects a branch that resolves to a different SHA after the caller checked it', () => {
    const result = validateDispatch(sourceSha, 'staging', {
      GITHUB_SHA: 'b'.repeat(40)
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Source changed after review');
  });

  it.each(['main', 'a'.repeat(39), 'A'.repeat(40), '$(exit 73)', 'a\nb'])(
    'rejects malformed expected source input %j as data',
    (expectedSha) => {
      const result = validateDispatch(expectedSha);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('must be a full lowercase commit SHA');
    }
  );

  it.each(['refs/tags/reviewed', 'refs/heads/feature', 'refs/heads/main'])(
    'preserves staging branch restrictions for %s',
    (ref) => {
      expect(
        validateDispatch(sourceSha, 'staging', { GITHUB_REF: ref }).status
      ).toBe(1);
    }
  );

  it('preserves the production main-branch restriction', () => {
    expect(
      validateDispatch(sourceSha, 'prod', {
        GITHUB_REF: 'refs/heads/1a-staging'
      }).status
    ).toBe(1);
  });

  it('defaults schema scope to full and validates it before credentials', () => {
    expect(workflow.on.workflow_dispatch.inputs.db_schema_scope).toEqual({
      type: 'choice',
      description:
        'Schema scope for dbMigrationsLoop; other services require full',
      required: false,
      default: 'full',
      options: [
        'full',
        'maintenance',
        'wallet-transfer-analysis',
        'claims-media-upload',
        'nft-link-page-retry',
        'market-depth-publication-lock',
        'market-depth-wallet-activity-indexes',
        'market-depth-collection-activity-index',
        'market-depth-token-kind-activity-index',
        'market-depth-kind-first-activity-index',
        'profile-rating-rater-index',
        'competition-outbox-created-entry-index',
        'transactions-address-date-indexes',
        'competition-vote-history-retained-indexes',
        'distribution-normalized-phases-index',
        'voting-credit-returns',
        'validator-wallets',
        'validator-accounts',
        'identity-content',
        'wave-peer-pilot-schema',
        'wave-id-columns',
        'wave-creator-follows',
        'wave-score-input-index',
        'profile-groups-collation',
        'profile-groups-collation-revert',
        'profile-activity-log-wave-index',
        'nft-history-events',
        'nft-history-replay',
        'competition-lifecycle-events',
        'e2ee-pq',
        'competition-score-resets',
        'pinned-wave-order-schema',
        'pinned-wave-order-backfill',
        'competition-entry-edit-window',
        'group-chain-legacy-uuid-backfill'
      ]
    });
    expect(job.env.DB_SCHEMA_SCOPE).toBe(
      "${{ github.event.inputs.db_schema_scope || 'full' }}"
    );
    expect(
      validateDispatch('', 'prod', {
        INPUT_SERVICE: 'dbMigrationsLoop',
        DB_SCHEMA_SCOPE: 'wallet-transfer-analysis'
      }).status
    ).toBe(0);
    expect(
      validateDispatch('', 'prod', {
        DB_SCHEMA_SCOPE: 'wallet-transfer-analysis'
      }).status
    ).toBe(1);
  });

  it.each([
    'wave-peer-pilot-schema',
    'wave-id-columns',
    'wave-creator-follows'
  ])('limits %s to the database migration service', (name) => {
    const scope = { DB_SCHEMA_SCOPE: name };
    expect(
      validateDispatch(sourceSha, 'prod', {
        ...scope,
        INPUT_SERVICE: 'dbMigrationsLoop'
      }).status
    ).toBe(0);
    expect(validateDispatch(sourceSha, 'prod', scope).status).toBe(1);
  });

  it.each([
    'competition-history-preparation',
    'competition-runtime-schema',
    'competition-runtime-retirement',
    'competition-vote-activity-schema',
    'competition-vote-activity-backfill',
    'competition-vote-activity-enable-reads',
    'competition-vote-activity-retire-writes',
    'competition-vote-activity-resume-writes',
    'wave-hub-configuration-preparation',
    'wave-hub-configuration-finalize',
    'unknown',
    '$(exit 73)',
    'full\nwallet-transfer-analysis',
    ''
  ])('rejects unsupported schema scope %j as data', (scope) => {
    expect(
      validateDispatch('', 'prod', {
        INPUT_SERVICE: 'dbMigrationsLoop',
        DB_SCHEMA_SCOPE: scope
      }).status
    ).toBe(1);
  });

  it.each([
    'wave-hub-configuration-preparation',
    'wave-hub-configuration-finalize'
  ])(
    'rejects retired %s even in explicit schema service dispatches',
    (scope) => {
      expect(
        validateDispatch(sourceSha, 'staging', {
          INPUT_SERVICE: 'dbMigrationsLoop',
          DB_SCHEMA_SCOPE: scope
        }).status
      ).toBe(1);
      expect(
        validateDispatch(sourceSha, 'staging', {
          INPUT_SERVICE: 'api',
          DB_SCHEMA_SCOPE: scope
        }).status
      ).toBe(1);
    }
  );

  it.each([
    'nft-link-page-retry',
    'market-depth-wallet-activity-indexes',
    'market-depth-collection-activity-index',
    'competition-entry-edit-window',
    'market-depth-token-kind-activity-index',
    'market-depth-kind-first-activity-index',
    'profile-rating-rater-index',
    'competition-outbox-created-entry-index',
    'transactions-address-date-indexes',
    'competition-vote-history-retained-indexes',
    'distribution-normalized-phases-index'
  ])('restricts %s to dbMigrationsLoop before credentials', (scope) => {
    expect(
      validateDispatch('', 'prod', {
        INPUT_SERVICE: 'dbMigrationsLoop',
        DB_SCHEMA_SCOPE: scope
      }).status
    ).toBe(0);
    expect(
      validateDispatch('', 'prod', {
        INPUT_SERVICE: 'api',
        DB_SCHEMA_SCOPE: scope
      }).status
    ).toBe(1);
  });

  it.each([
    {},
    null,
    { schema_scope: 'full' },
    { schema_scope: 'wallet-transfer-analysis' },
    { schema_scope: 'claims-media-upload' }
  ])(
    'rejects a missing or different NFT retry acknowledgment %j',
    (response) => {
      const result = invokeMigrationScope(
        'nft-link-page-retry',
        { StatusCode: 200 },
        response
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('did not acknowledge');
    }
  );

  it('verifies the exact Lambda artifact before invoking a scoped migration', () => {
    const verificationIndex = steps.findIndex(
      (step) => step.name === 'Verify immutable Lambda code'
    );
    const invocationIndex = steps.findIndex(
      (step) => step.name === 'Run lambda and validate result'
    );
    expect(verificationIndex).toBeGreaterThan(0);
    expect(invocationIndex).toBeGreaterThan(verificationIndex);
    expect(steps[verificationIndex].run).toContain('--query CodeSha256');
    expect(steps[invocationIndex].run).toContain(
      'jq -cn --arg scope "$DB_SCHEMA_SCOPE"'
    );
    expect(steps[invocationIndex].run).toContain(
      '--cli-binary-format raw-in-base64-out --payload "$payload"'
    );
  });

  it('blocks deployment when the pinned wave backfill is incomplete', () => {
    const scope = 'pinned-wave-order-backfill';
    const result = invokeMigrationScope(
      scope,
      { StatusCode: 200 },
      {
        schema_scope: scope,
        completed: false
      }
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Pinned wave backfill paused');
  });

  it('reports the group chain UUID backfill and passes once no row remains', () => {
    const scope = 'group-chain-legacy-uuid-backfill';
    const result = invokeMigrationScope(
      scope,
      { StatusCode: 200 },
      {
        schema_scope: scope,
        completed: true,
        filled: 12,
        remaining: 0,
        shared_uuid_groups: 2
      }
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      'Group chain legacy UUIDs: {"completed":true,"filled":12,"remaining":0,"shared_uuid_groups":2}'
    );
  });

  it.each([
    { completed: false, remaining: 0 },
    { completed: true, remaining: 3 }
  ])(
    'blocks deployment while groups lack a chain UUID (%o)',
    ({ completed, remaining }) => {
      const scope = 'group-chain-legacy-uuid-backfill';
      const result = invokeMigrationScope(
        scope,
        { StatusCode: 200 },
        {
          schema_scope: scope,
          completed,
          filled: 0,
          remaining,
          shared_uuid_groups: 0
        }
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        'Groups without chain_legacy_uuid remain'
      );
    }
  );

  it.each([
    'full',
    'maintenance',
    'wallet-transfer-analysis',
    'claims-media-upload',
    'nft-link-page-retry',
    'wave-score-input-index',
    'profile-groups-collation',
    'profile-groups-collation-revert',
    'profile-activity-log-wave-index',
    'nft-history-events',
    'nft-history-replay',
    'competition-lifecycle-events',
    'e2ee-pq',
    'competition-score-resets',
    'pinned-wave-order-schema',
    'pinned-wave-order-backfill',
    'competition-entry-edit-window',
    'group-chain-legacy-uuid-backfill'
  ])('forwards validated %s as one JSON invocation payload', (scope) => {
    const result = invokeMigrationScope(scope);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.args).toEqual([
      'lambda',
      'invoke',
      '--function-name',
      'dbMigrationsLoop',
      '--cli-read-timeout',
      '960',
      '--cli-binary-format',
      'raw-in-base64-out',
      '--payload',
      JSON.stringify({ schema_scope: scope }),
      'response.json'
    ]);
  });

  it('waits beyond the Lambda timeout without retrying or changing other AWS commands', () => {
    const result = invokeMigrationScope('maintenance');
    expect(result.status).toBe(0);
    expect(result.attempts).toEqual(['1']);
    expect(result.remainingAttempts).toBe('7');
    expect(job.env.AWS_MAX_ATTEMPTS).toBeUndefined();
  });

  it('propagates a lost invocation response without another attempt', () => {
    const result = invokeMigrationScope(
      'maintenance',
      { StatusCode: 200 },
      { schema_scope: 'maintenance' },
      255
    );
    expect(result.status).toBe(255);
    expect(result.attempts).toEqual(['1']);
    expect(result.remainingAttempts).toBeNull();
  });

  it.each(['Handled', 'Unhandled', 'Unexpected', '', false, 0])(
    'fails on every non-null FunctionError including %j',
    (error) => {
      const result = invokeMigrationScope('wallet-transfer-analysis', {
        StatusCode: 200,
        FunctionError: error
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('function error or invalid metadata');
    }
  );

  it.each([{}, null, { schema_scope: 'full' }, { schema_scope: true }])(
    'fails without an exact scoped acknowledgment in %j',
    (response) => {
      const result = invokeMigrationScope(
        'wallet-transfer-analysis',
        { StatusCode: 200 },
        response
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('did not acknowledge');
    }
  );

  it('prints only invocation status fields, never the raw error payload', () => {
    const result = invokeMigrationScope(
      'maintenance',
      {
        StatusCode: 200,
        FunctionError: 'Unhandled',
        ExecutedVersion: '$LATEST'
      },
      {
        errorType: 'QueryFailedError',
        errorMessage: 'value-not-for-logs',
        stackTrace: ['value-not-for-logs']
      }
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      'Invocation metadata: {"StatusCode":200,"FunctionError":"Unhandled","ExecutedVersion":"$LATEST"}'
    );
    expect(result.stdout).toContain(
      'Invocation response: {"schema_scope":null,"errorType":"QueryFailedError"}'
    );
    expect(result.stdout).not.toContain('value-not-for-logs');
    expect(result.stderr).not.toContain('value-not-for-logs');
  });

  it.each([null, 'not json'])(
    'summarizes an unexpected invocation response %j without failing early',
    (response) => {
      const result = invokeMigrationScope(
        'full',
        { StatusCode: 200 },
        response
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Invocation response: {"type":');
    }
  );

  it('accepts explicit null FunctionError with the exact scoped acknowledgment', () => {
    expect(
      invokeMigrationScope('wallet-transfer-analysis', {
        StatusCode: 200,
        FunctionError: null
      }).status
    ).toBe(0);
  });

  it('restricts claims schema scope to the migration service', () => {
    expect(
      validateDispatch(sourceSha, 'prod', {
        INPUT_SERVICE: 'dbMigrationsLoop',
        DB_SCHEMA_SCOPE: 'claims-media-upload'
      }).status
    ).toBe(0);
    expect(
      validateDispatch(sourceSha, 'prod', {
        INPUT_SERVICE: 'claimsMediaArweaveUploader',
        DB_SCHEMA_SCOPE: 'claims-media-upload'
      }).status
    ).toBe(1);
  });

  it.each([
    null,
    {},
    { schema_scope: 'full' },
    { schema_scope: 'wallet-transfer-analysis' },
    { schema_scope: 'nft-link-page-retry' }
  ])(
    'rejects a claims schema invocation without its exact acknowledgment: %j',
    (response) => {
      const result = invokeMigrationScope(
        'claims-media-upload',
        { StatusCode: 200 },
        response
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('did not acknowledge');
    }
  );
  it('offers no retired runtime or reader controls', () => {
    const inputs = Object.keys(workflow.on.workflow_dispatch.inputs);
    expect(inputs.filter((name) => name.startsWith('membership_'))).toEqual([]);
    expect(
      Object.keys(job.env).filter((name) => name.startsWith('MEMBERSHIP_'))
    ).toEqual([]);
  });

  it.each(['membershipRefreshLoop', 'membershipRefreshDispatcherLoop'])(
    'rejects retired service %s in ordinary deployments',
    (service) => {
      for (const environment of ['staging', 'prod'] as const) {
        expect(
          validateDispatch(sourceSha, environment, { INPUT_SERVICE: service })
            .status
        ).toBe(1);
      }
      expect(
        workflow.on.workflow_dispatch.inputs.service.options
      ).not.toContain(service);
    }
  );

  function verifyLambdaCode(service: string, environment: 'staging' | 'prod') {
    const step = steps.find(
      (candidate) => candidate.name === 'Verify immutable Lambda code'
    )!;
    return spawnSync(
      'bash',
      [
        '-c',
        `
    openssl() { printf 'artifact'; }
    aws() {
      printf '%s\\n' "$*" >&2
      printf '%s' "$EXPECTED_SHA"
    }
    ${step.run}
  `
      ],
      {
        encoding: 'utf8',
        timeout: 10000,
        env: {
          ...process.env,
          ...step.env,
          EXPECTED_SHA: Buffer.from('artifact').toString('base64'),
          INPUT_SERVICE: service,
          INPUT_ENVIRONMENT: environment
        }
      }
    );
  }

  it.each([
    ['dropVideoConversionInvokerLoop', 'prod', 'eu-west-1'],
    ['dropVideoConversionInvokerLoop', 'staging', 'eu-west-1'],
    ['ethPriceLoop', 'prod', 'us-east-1'],
    ['ethPriceLoop', 'staging', 'eu-west-1']
  ] as const)(
    'verifies %s %s code in its catalog region %s',
    (service, environment, region) => {
      const result = verifyLambdaCode(service, environment);
      expect(result.stderr).toContain(
        `lambda get-function-configuration --region ${region} --function-name ${service}`
      );
      expect(result.status).toBe(0);
    }
  );

  it('lets the drop video worker deploy to production while ingest storage stays staging-only', () => {
    const stagingOnly = steps.find(
      (step) => step.name === 'Check staging preconditions'
    )!;
    expect(stagingOnly.if).toContain("'dropMediaIngestStorage'");
    expect(stagingOnly.if).not.toContain('dropVideoConversionInvokerLoop');
  });
});
