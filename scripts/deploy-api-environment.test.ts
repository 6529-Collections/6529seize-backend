import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';

type WorkflowStep = { name: string; run?: string };

const workflow = parse(
  readFileSync(
    path.resolve(__dirname, '../.github/workflows/deploy.yml'),
    'utf8'
  )
);
const steps: WorkflowStep[] = workflow.jobs['build-and-deploy'].steps;
const deployApi = steps.find((step) => step.name === 'Deploy API')!;

const valueNotForLogs = 'value-not-for-logs';
// Fixture account returned by the fake `aws sts get-caller-identity`.
const DEPLOY_ACCOUNT_ID = '111122223333';
const currentEnvironment = {
  GIT_COMMIT: 'previous',
  CLAIMS_MEDIA_ARWEAVE_UPLOAD_SQS_URL: 'https://sqs.example/queue',
  ATTACHMENTS_INGEST_S3_BUCKET: 'previous-bucket',
  API_GATEWAY_WS_ENDPOINT: 'https://ws.example',
  UNMANAGED_SETTING: valueNotForLogs,
  MEMBERSHIP_READ_MODE: 'retired'
};

// The fake keeps the function's environment, revision and code digest in
// files, so updates and concurrent writers behave like Lambda: every successful
// update moves the revision, a configuration update for an older revision
// fails, and a code update records the uploaded package's digest.
const fakeCommands = `
git() { printf 'fixture'; }
sleep() { :; }
mock_revision() { cat "$MOCK_REVISION_FILE" 2>/dev/null || printf 1; }
bump_revision() { printf '%s' "$(( $(mock_revision) + 1 ))" > "$MOCK_REVISION_FILE"; }
mock_code_sha() { cat "$MOCK_CODE_FILE" 2>/dev/null || printf 'previous-build'; }
foreign_code_update() { printf 'foreign-build' > "$MOCK_CODE_FILE"; bump_revision; }
aws() {
  printf '%s\\n' "$*" >> "$MOCK_CALLS"
  if [ "$2" = "$MOCK_FAIL_OPERATION" ]; then
    failure_count=$(( $(cat "$MOCK_FAIL_COUNT_FILE" 2>/dev/null || printf 0) + 1 ))
    printf '%s' "$failure_count" > "$MOCK_FAIL_COUNT_FILE"
    if [ "$failure_count" -gt "$MOCK_FAIL_SKIP" ] && [ "$failure_count" -le $(( MOCK_FAIL_SKIP + MOCK_FAIL_TIMES )) ]; then
      printf '%s\\n' "$MOCK_FAIL_TEXT" >&2
      return 254
    fi
  fi
  case "$2" in
    get-caller-identity)
      if [ "$MOCK_ACCOUNT_ID" = fail ]; then return 254; fi
      printf '%s\\n' "$MOCK_ACCOUNT_ID"
      ;;
    get-function-configuration)
      read_count=$(( $(cat "$MOCK_READ_COUNT" 2>/dev/null || printf 0) + 1 ))
      printf '%s' "$read_count" > "$MOCK_READ_COUNT"
      if [ "$read_count" = "$MOCK_FAILING_READ" ]; then
        printf 'read failure %s\\n' "$UNMANAGED_VALUE" >&2
        return 254
      fi
      if [ -n "$MOCK_RAW_READ" ]; then
        printf '%s' "$MOCK_ENVIRONMENT"
        return 0
      fi
      [ -f "$MOCK_ENV_FILE" ] || printf '%s' "$MOCK_ENVIRONMENT" > "$MOCK_ENV_FILE"
      variables="$(cat "$MOCK_ENV_FILE")"
      if [ "$read_count" = 2 ] && [ -n "$MOCK_SECOND_ENVIRONMENT" ]; then
        variables="$MOCK_SECOND_ENVIRONMENT"
      fi
      printf '{"Variables":%s,"RevisionId":"rev-%s","CodeSha256":"%s"}' "$variables" "$(mock_revision)" "$(mock_code_sha)"
      if [ "$read_count" = "$MOCK_OPERATOR_CHANGE_AFTER_READ" ]; then
        jq -c '. + {E2EE_BLOB_STORE: "s3"}' "$MOCK_ENV_FILE" > "$MOCK_ENV_FILE.next"
        mv "$MOCK_ENV_FILE.next" "$MOCK_ENV_FILE"
        bump_revision
      fi
      if [ "$read_count" = "$MOCK_FOREIGN_CODE_AFTER_READ" ]; then foreign_code_update; fi
      ;;
    update-function-code)
      previous=''
      for argument in "$@"; do
        if [ "$previous" = --zip-file ]; then package="\${argument#fileb://}"; fi
        previous="$argument"
      done
      openssl dgst -sha256 -binary "$package" | base64 | tr -d '\\n' > "$MOCK_CODE_FILE"
      bump_revision
      printf '{"Environment":{"Variables":{"UNMANAGED_SETTING":"%s"}}}' "$UNMANAGED_VALUE"
      ;;
    wait)
      wait_count=$(( $(cat "$MOCK_WAIT_COUNT" 2>/dev/null || printf 0) + 1 ))
      printf '%s' "$wait_count" > "$MOCK_WAIT_COUNT"
      if [ "$wait_count" = "$MOCK_FOREIGN_CODE_AFTER_WAIT" ]; then foreign_code_update; fi
      ;;
    update-function-configuration)
      previous=''
      requested_revision=''
      submitted=''
      for argument in "$@"; do
        case "$previous" in
          --revision-id) requested_revision="$argument" ;;
          --environment) submitted="\${argument#file://}" ;;
        esac
        previous="$argument"
      done
      if [ "$requested_revision" != "rev-$(mock_revision)" ]; then
        printf '\\nAn error occurred (PreconditionFailedException) when calling the UpdateFunctionConfiguration operation: The Revision Id provided does not match the latest Revision Id.\\n' >&2
        return 254
      fi
      cp "$submitted" "$MOCK_CAPTURE"
      jq -c '.Variables' "$submitted" > "$MOCK_ENV_FILE"
      bump_revision
      printf '{"Environment":{"Variables":{"UNMANAGED_SETTING":"%s"}}}' "$UNMANAGED_VALUE"
      ;;
  esac
}
`;

/**
 * The current environment document the fake `aws` returns. An explicit
 * `environment: undefined` has no JSON form, and an unset variable would make
 * the fake read fail for an unrelated reason, so it is refused here.
 */
function currentEnvironmentDocument(overrides: {
  environment?: unknown;
  rawEnvironment?: string;
}): string {
  if (overrides.rawEnvironment !== undefined) {
    return overrides.rawEnvironment;
  }
  if (!('environment' in overrides)) {
    return JSON.stringify(currentEnvironment);
  }
  const document = JSON.stringify(overrides.environment);
  if (document === undefined) {
    throw new Error(
      'environment override has no JSON form; use rawEnvironment instead'
    );
  }
  return document;
}

/**
 * Makes the fake `aws` fail `times` calls of one subcommand after letting the
 * first `skip` calls succeed.
 */
type AwsFailure = {
  operation: string;
  times: number;
  text: string;
  skip?: number;
};

function awsError(code: string, operation: string): string {
  return `\nAn error occurred (${code}) when calling the ${operation} operation: String measured: {"UNMANAGED_SETTING":"${valueNotForLogs}"}`;
}

/**
 * Only what the step and its shell utilities need; nothing from the test
 * runner's own environment (credentials, AWS profile, CI settings) leaks in.
 */
function minimalProcessEnvironment(): Record<string, string> {
  const inherited: Record<string, string> = {};
  for (const key of ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot']) {
    const value = process.env[key];
    if (value !== undefined) {
      inherited[key] = value;
    }
  }
  return inherited;
}

function runDeployApi(
  overrides: {
    environment?: unknown;
    rawEnvironment?: string;
    failingRead?: number;
    inputEnvironment?: string;
    secondReadEnvironment?: unknown;
    accountId?: string;
    failure?: AwsFailure;
    operatorChangeAfterRead?: number;
    foreignCodeAfterRead?: number;
    foreignCodeAfterWait?: number;
    withoutPackage?: boolean;
    openApiRequestValidation?: string;
    openApiSampleRate?: string;
    openApiDriftSentry?: string;
    sentryDsn?: string;
  } = {}
) {
  const directory = mkdtempSync(path.join(tmpdir(), 'deploy-api-env-'));
  const posixDirectory = directory.split(path.sep).join('/');
  const runnerTemp = path.join(directory, 'runner-temp');
  const capture = path.join(directory, 'env_config.json');
  const calls = path.join(directory, 'calls.txt');
  const mockEnvironment = currentEnvironmentDocument(overrides);
  try {
    spawnSync('bash', ['-c', `mkdir -p "${posixDirectory}/runner-temp"`]);
    if (!overrides.withoutPackage) {
      const packageDirectory = path.join(directory, 'src/api-serverless/dist');
      mkdirSync(packageDirectory, { recursive: true });
      writeFileSync(path.join(packageDirectory, 'index.zip'), 'api package');
    }
    // Run the step from a file: some Windows shells truncate long `-c` scripts.
    writeFileSync(
      path.join(directory, 'deploy-api.sh'),
      `${fakeCommands}\n${deployApi.run}`
    );
    const result = spawnSync('bash', ['deploy-api.sh'], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        ...minimalProcessEnvironment(),
        HOME: posixDirectory,
        RUNNER_TEMP: `${posixDirectory}/runner-temp`,
        MOCK_CALLS: `${posixDirectory}/calls.txt`,
        MOCK_READ_COUNT: `${posixDirectory}/read-count.txt`,
        MOCK_CAPTURE: `${posixDirectory}/env_config.json`,
        MOCK_FAILING_READ: String(overrides.failingRead ?? 0),
        MOCK_FAIL_OPERATION: overrides.failure?.operation ?? '',
        MOCK_FAIL_SKIP: String(overrides.failure?.skip ?? 0),
        MOCK_FAIL_TIMES: String(overrides.failure?.times ?? 0),
        MOCK_FAIL_TEXT: overrides.failure?.text ?? '',
        MOCK_FAIL_COUNT_FILE: `${posixDirectory}/failure-count.txt`,
        MOCK_ACCOUNT_ID: overrides.accountId ?? DEPLOY_ACCOUNT_ID,
        MOCK_ENVIRONMENT: mockEnvironment,
        MOCK_RAW_READ: overrides.rawEnvironment === undefined ? '' : '1',
        MOCK_ENV_FILE: `${posixDirectory}/function-environment.json`,
        MOCK_REVISION_FILE: `${posixDirectory}/function-revision.txt`,
        MOCK_OPERATOR_CHANGE_AFTER_READ: String(
          overrides.operatorChangeAfterRead ?? 0
        ),
        MOCK_CODE_FILE: `${posixDirectory}/function-code-sha.txt`,
        MOCK_WAIT_COUNT: `${posixDirectory}/wait-count.txt`,
        MOCK_FOREIGN_CODE_AFTER_READ: String(
          overrides.foreignCodeAfterRead ?? 0
        ),
        MOCK_FOREIGN_CODE_AFTER_WAIT: String(
          overrides.foreignCodeAfterWait ?? 0
        ),
        MOCK_SECOND_ENVIRONMENT:
          'secondReadEnvironment' in overrides
            ? JSON.stringify(overrides.secondReadEnvironment)
            : '',
        UNMANAGED_VALUE: valueNotForLogs,
        INPUT_ENVIRONMENT: overrides.inputEnvironment ?? 'prod',
        ATTACHMENTS_INGEST_S3_BUCKET: 'attachments-bucket',
        DROP_MEDIA_SANITIZE_IMAGES: 'false',
        DROP_MEDIA_SANITIZE_VIDEOS: 'false',
        DROP_MEDIA_INGEST_S3_BUCKET: 'ingest-bucket',
        DROP_MEDIA_INGEST_S3_REGION: 'eu-west-1',
        DROP_MEDIA_INGEST_STAGE: 'prod',
        DROP_MEDIA_SANITIZER_SQS_QUEUE_NAME: 'drop-media-sanitizer',
        API_GATEWAY_WS_ENDPOINT: 'https://ws.6529.io',
        ARTWORK_DOCUMENTATION_ENABLED_VALUE: '',
        ARTWORK_DOCUMENTATION_SELF_SERVICE_ENABLED_VALUE: '',
        OPENAPI_REQUEST_VALIDATION_VALUE:
          overrides.openApiRequestValidation ?? '',
        OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE_VALUE:
          overrides.openApiSampleRate ?? '',
        OPENAPI_DRIFT_SENTRY_VALUE: overrides.openApiDriftSentry ?? '',
        SENTRY_DSN: overrides.sentryDsn ?? ''
      }
    });
    return {
      ...result,
      calls: existsSync(calls)
        ? readFileSync(calls, 'utf8').trimEnd().split('\n')
        : [],
      written: existsSync(capture)
        ? JSON.parse(readFileSync(capture, 'utf8'))
        : null,
      leftovers: readdirSync(runnerTemp)
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function subcommands(calls: string[]) {
  return calls.map((call) => call.split(' ')[1]);
}

describe('API environment deployment', () => {
  const hosted = 'https://synthetic00000000@o1.ingest.sentry.io/42';
  const internal = 'https://synthetic00000000@sentry.6529.io/42';
  it.each([
    ['cutover', hosted, internal, internal],
    ['rollback', internal, hosted, hosted],
    ['empty setting', internal, '', internal],
    ['existing hosted override', hosted, hosted + '1', hosted]
  ])(
    'handles Sentry %s without logging addresses',
    (_, live, next, expected) => {
      const result = runDeployApi({
        environment: { ...currentEnvironment, SENTRY_DSN: live },
        sentryDsn: next
      });
      expect(result.status).toBe(0);
      expect(result.written.Variables.SENTRY_DSN).toBe(expected);
      expect(
        [result.stdout, result.stderr, ...result.calls].join('')
      ).not.toContain('synthetic00000000');
    }
  );

  it('merges deploy-managed keys into the complete current environment', () => {
    const result = runDeployApi();
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(subcommands(result.calls)).toEqual([
      'get-caller-identity',
      'get-function-configuration',
      'update-function-code',
      'wait',
      'get-function-configuration',
      'update-function-configuration',
      'wait'
    ]);
    for (const waitCall of result.calls.filter((call) =>
      call.includes(' wait ')
    )) {
      expect(waitCall).toBe(
        'lambda wait function-updated-v2 --function-name seizeAPI --no-cli-pager'
      );
    }
    // The second read follows the code update (revision 2), and the
    // configuration update applies only to that revision.
    expect(
      result.calls.find((call) =>
        call.includes('update-function-configuration')
      )
    ).toContain('--revision-id rev-2 ');
    expect(result.written.Variables).toEqual({
      DROP_FORGE_STAGE: 'prod',
      GIT_COMMIT: 'fixture',
      CLAIMS_MEDIA_ARWEAVE_UPLOAD_SQS_URL: `https://sqs.us-east-1.amazonaws.com/${DEPLOY_ACCOUNT_ID}/claims-media-arweave-upload`,
      ATTACHMENTS_INGEST_S3_BUCKET: 'attachments-bucket',
      API_GATEWAY_WS_ENDPOINT: 'https://ws.6529.io',
      UNMANAGED_SETTING: valueNotForLogs,
      DROP_MEDIA_SANITIZE_IMAGES: 'false',
      DROP_MEDIA_SANITIZE_VIDEOS: 'false',
      DROP_MEDIA_INGEST_S3_BUCKET: 'ingest-bucket',
      DROP_MEDIA_INGEST_S3_REGION: 'eu-west-1',
      DROP_MEDIA_INGEST_STAGE: 'prod',
      DROP_MEDIA_SANITIZER_SQS_QUEUE_NAME: 'drop-media-sanitizer',
      ARTWORK_DOCUMENTATION_ENABLED: 'false',
      ARTWORK_DOCUMENTATION_SELF_SERVICE_ENABLED: 'false',
      ARTWORK_DOCUMENTATION_S3_REGION: 'us-east-1',
      ARTWORK_DOCUMENTATION_S3_BUCKET: `6529-artwork-documentation-${DEPLOY_ACCOUNT_ID}-us-east-1`,
      OPENAPI_REQUEST_VALIDATION: 'off',
      OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE: '0',
      OPENAPI_DRIFT_SENTRY: 'off'
    });
    expect(`${result.stdout}${result.stderr}`).not.toContain(valueNotForLogs);
    expect(result.leftovers).toEqual([]);
  });

  it('keeps the live OpenAPI validation settings when the variables are empty', () => {
    const result = runDeployApi({
      environment: {
        ...currentEnvironment,
        OPENAPI_REQUEST_VALIDATION: 'log',
        OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE: '0.01',
        OPENAPI_DRIFT_SENTRY: 'on'
      }
    });
    expect(result.status).toBe(0);
    expect(result.written.Variables).toMatchObject({
      OPENAPI_REQUEST_VALIDATION: 'log',
      OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE: '0.01',
      OPENAPI_DRIFT_SENTRY: 'on'
    });
  });

  it('applies OpenAPI validation settings from the variables', () => {
    const result = runDeployApi({
      environment: {
        ...currentEnvironment,
        OPENAPI_REQUEST_VALIDATION: 'log',
        OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE: '0.01',
        OPENAPI_DRIFT_SENTRY: 'on'
      },
      openApiRequestValidation: 'off',
      openApiSampleRate: '1',
      openApiDriftSentry: 'off'
    });
    expect(result.status).toBe(0);
    expect(result.written.Variables).toMatchObject({
      OPENAPI_REQUEST_VALIDATION: 'off',
      OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE: '1',
      OPENAPI_DRIFT_SENTRY: 'off'
    });
  });

  it('uses the staging region outside production', () => {
    const result = runDeployApi({ inputEnvironment: 'staging' });
    expect(result.status).toBe(0);
    expect(result.written.Variables.DROP_FORGE_STAGE).toBe('staging');
    expect(result.written.Variables.ARTWORK_DOCUMENTATION_S3_REGION).toBe(
      'eu-west-1'
    );
    expect(result.written.Variables.CLAIMS_MEDIA_ARWEAVE_UPLOAD_SQS_URL).toBe(
      `https://sqs.eu-west-1.amazonaws.com/${DEPLOY_ACCOUNT_ID}/claims-media-arweave-upload`
    );
  });

  it.each(['fail', '', 'not-an-account'])(
    'fails before reading or changing anything when the account lookup returns %j',
    (accountId) => {
      const result = runDeployApi({ accountId });
      expect(result.status).not.toBe(0);
      expect(subcommands(result.calls)).toEqual(['get-caller-identity']);
      expect(result.written).toBeNull();
      expect(result.leftovers).toEqual([]);
    }
  );

  it('fails before changing code when the configuration read fails', () => {
    const result = runDeployApi({ failingRead: 1 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Could not read the current seizeAPI environment'
    );
    expect(subcommands(result.calls)).toEqual([
      'get-caller-identity',
      'get-function-configuration'
    ]);
    expect(`${result.stdout}${result.stderr}`).not.toContain(valueNotForLogs);
    expect(result.leftovers).toEqual([]);
  });

  it('never replaces the environment when the post-update read fails', () => {
    const result = runDeployApi({ failingRead: 2 });
    expect(result.status).toBe(1);
    expect(subcommands(result.calls)).toEqual([
      'get-caller-identity',
      'get-function-configuration',
      'update-function-code',
      'wait',
      'get-function-configuration'
    ]);
    expect(result.written).toBeNull();
    expect(result.leftovers).toEqual([]);
  });

  it.each([
    [{}, 'GIT_COMMIT,CLAIMS_MEDIA_ARWEAVE_UPLOAD_SQS_URL'],
    [null, 'GIT_COMMIT,CLAIMS_MEDIA_ARWEAVE_UPLOAD_SQS_URL'],
    [[], 'GIT_COMMIT,CLAIMS_MEDIA_ARWEAVE_UPLOAD_SQS_URL'],
    [
      { ...currentEnvironment, API_GATEWAY_WS_ENDPOINT: undefined },
      'missing required keys (API_GATEWAY_WS_ENDPOINT)'
    ]
  ])(
    'rejects an empty or incomplete environment %j by key name only',
    (environment, message) => {
      const result = runDeployApi({ environment });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
      expect(subcommands(result.calls)).toEqual([
        'get-caller-identity',
        'get-function-configuration'
      ]);
      expect(`${result.stdout}${result.stderr}`).not.toContain(valueNotForLogs);
    }
  );

  it.each([{}, null])(
    'never replaces the environment when the post-update read returns %j',
    (secondReadEnvironment) => {
      const result = runDeployApi({ secondReadEnvironment });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        'missing required keys (GIT_COMMIT,CLAIMS_MEDIA_ARWEAVE_UPLOAD_SQS_URL'
      );
      expect(subcommands(result.calls)).toEqual([
        'get-caller-identity',
        'get-function-configuration',
        'update-function-code',
        'wait',
        'get-function-configuration'
      ]);
      expect(result.written).toBeNull();
      expect(result.leftovers).toEqual([]);
    }
  );

  it.each(['', '\n  \n'])(
    'rejects an empty configuration read %j before changing code',
    (rawEnvironment) => {
      const result = runDeployApi({ rawEnvironment });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        'The current seizeAPI environment read back empty'
      );
      expect(subcommands(result.calls)).toEqual([
        'get-caller-identity',
        'get-function-configuration'
      ]);
      expect(result.written).toBeNull();
      expect(result.leftovers).toEqual([]);
    }
  );

  it('refuses an environment override without a JSON form', () => {
    expect(() => runDeployApi({ environment: undefined })).toThrow(
      'environment override has no JSON form'
    );
  });

  it('rejects an unreadable configuration document', () => {
    const result = runDeployApi({
      rawEnvironment: `{"A": "${valueNotForLogs}"`
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('is not valid JSON');
    expect(`${result.stdout}${result.stderr}`).not.toContain(valueNotForLogs);
    expect(result.leftovers).toEqual([]);
  });

  it('re-reads the environment before each conflicting configuration retry', () => {
    const result = runDeployApi({
      failure: {
        operation: 'update-function-configuration',
        times: 2,
        text: awsError(
          'ResourceConflictException',
          'UpdateFunctionConfiguration'
        )
      }
    });
    expect(result.status).toBe(0);
    expect(subcommands(result.calls)).toEqual([
      'get-caller-identity',
      'get-function-configuration',
      'update-function-code',
      'wait',
      'get-function-configuration',
      'update-function-configuration',
      'wait',
      'get-function-configuration',
      'update-function-configuration',
      'wait',
      'get-function-configuration',
      'update-function-configuration',
      'wait'
    ]);
    expect(result.stderr).toContain('starting attempt 3 of 3');
    expect(result.written.Variables.GIT_COMMIT).toBe('fixture');
    expect(`${result.stdout}${result.stderr}`).not.toContain(valueNotForLogs);
    expect(result.leftovers).toEqual([]);
  });

  it('stops after three conflicting configuration updates', () => {
    const result = runDeployApi({
      failure: {
        operation: 'update-function-configuration',
        times: 3,
        text: awsError(
          'ResourceConflictException',
          'UpdateFunctionConfiguration'
        )
      }
    });
    expect(result.status).toBe(1);
    expect(
      subcommands(result.calls).filter(
        (subcommand) => subcommand === 'update-function-configuration'
      )
    ).toHaveLength(3);
    expect(result.stderr).toContain(
      'seizeAPI configuration update failed (ResourceConflictException)'
    );
    expect(`${result.stdout}${result.stderr}`).not.toContain(valueNotForLogs);
    expect(result.leftovers).toEqual([]);
  });

  it.each([
    [
      awsError('InvalidParameterValueException', 'UpdateFunctionConfiguration'),
      '(InvalidParameterValueException)'
    ],
    [
      `Error parsing parameter '--environment': Invalid JSON received: {"UNMANAGED_SETTING":"${valueNotForLogs}"}`,
      '(details withheld because they can contain environment values)'
    ]
  ])(
    'reports a failed configuration update by code only, without retrying: %j',
    (text, summary) => {
      const result = runDeployApi({
        failure: { operation: 'update-function-configuration', times: 1, text }
      });
      expect(result.status).toBe(1);
      expect(subcommands(result.calls).slice(-1)).toEqual([
        'update-function-configuration'
      ]);
      expect(result.stderr).toContain(
        `seizeAPI configuration update failed ${summary}`
      );
      expect(`${result.stdout}${result.stderr}`).not.toContain(valueNotForLogs);
      expect(result.leftovers).toEqual([]);
    }
  );

  it('stops before reading or replacing the environment when the code update fails', () => {
    const result = runDeployApi({
      failure: {
        operation: 'update-function-code',
        times: 1,
        text: awsError('CodeStorageExceededException', 'UpdateFunctionCode')
      }
    });
    expect(result.status).toBe(1);
    expect(subcommands(result.calls)).toEqual([
      'get-caller-identity',
      'get-function-configuration',
      'update-function-code'
    ]);
    expect(result.stderr).toContain(
      'seizeAPI code update failed (CodeStorageExceededException)'
    );
    expect(result.written).toBeNull();
    expect(`${result.stdout}${result.stderr}`).not.toContain(valueNotForLogs);
  });

  it.each([
    [
      'Waiter FunctionUpdatedV2 failed: Max attempts exceeded',
      'waiter timed out'
    ],
    [
      'Waiter FunctionUpdatedV2 failed: Waiter encountered a terminal failure state: For expression "Configuration.LastUpdateStatus" we matched expected path: "Failed"',
      'function update failed'
    ]
  ])(
    'never replaces the environment when the code update does not settle: %j',
    (text, summary) => {
      const result = runDeployApi({
        failure: { operation: 'wait', times: 1, text }
      });
      expect(result.status).toBe(1);
      expect(subcommands(result.calls)).toEqual([
        'get-caller-identity',
        'get-function-configuration',
        'update-function-code',
        'wait'
      ]);
      expect(result.stderr).toContain(
        `seizeAPI wait after code update failed (${summary})`
      );
      expect(result.written).toBeNull();
      expect(result.leftovers).toEqual([]);
    }
  );

  it('fails when the configuration update does not settle', () => {
    const result = runDeployApi({
      failure: {
        operation: 'wait',
        skip: 1,
        times: 1,
        text: 'Waiter FunctionUpdatedV2 failed: Max attempts exceeded'
      }
    });
    expect(result.status).toBe(1);
    expect(subcommands(result.calls)).toEqual([
      'get-caller-identity',
      'get-function-configuration',
      'update-function-code',
      'wait',
      'get-function-configuration',
      'update-function-configuration',
      'wait'
    ]);
    expect(result.stderr).toContain(
      'seizeAPI wait after configuration update failed (waiter timed out)'
    );
    expect(result.leftovers).toEqual([]);
  });

  it('keeps an operator change that caused a configuration conflict', () => {
    // The operator's update lands right after the deployment's second read
    // and is still in progress when the deployment tries to update.
    const result = runDeployApi({
      operatorChangeAfterRead: 2,
      failure: {
        operation: 'update-function-configuration',
        times: 1,
        text: awsError(
          'ResourceConflictException',
          'UpdateFunctionConfiguration'
        )
      }
    });
    expect(result.status).toBe(0);
    expect(subcommands(result.calls).slice(4)).toEqual([
      'get-function-configuration',
      'update-function-configuration',
      'wait',
      'get-function-configuration',
      'update-function-configuration',
      'wait'
    ]);
    expect(result.written.Variables.E2EE_BLOB_STORE).toBe('s3');
    expect(result.written.Variables.GIT_COMMIT).toBe('fixture');
    expect(result.written.Variables.UNMANAGED_SETTING).toBe(valueNotForLogs);
    expect(`${result.stdout}${result.stderr}`).not.toContain(valueNotForLogs);
  });

  it('retries with a fresh read when the revision changed after the read', () => {
    const result = runDeployApi({ operatorChangeAfterRead: 2 });
    expect(result.status).toBe(0);
    const configurationCalls = result.calls.filter((call) =>
      call.includes('update-function-configuration')
    );
    expect(configurationCalls).toHaveLength(2);
    expect(configurationCalls[0]).toContain('--revision-id rev-2 ');
    expect(configurationCalls[1]).toContain('--revision-id rev-3 ');
    expect(result.stderr).toContain(
      'met a concurrent change (PreconditionFailedException); waiting for it to settle'
    );
    expect(result.written.Variables.E2EE_BLOB_STORE).toBe('s3');
    expect(result.written.Variables.GIT_COMMIT).toBe('fixture');
    expect(result.leftovers).toEqual([]);
  });

  it('refuses to replace the environment without a readable revision', () => {
    const result = runDeployApi({
      rawEnvironment: JSON.stringify({ Variables: currentEnvironment })
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'The current seizeAPI revision could not be read'
    );
    expect(subcommands(result.calls)).toEqual([
      'get-caller-identity',
      'get-function-configuration'
    ]);
    expect(`${result.stdout}${result.stderr}`).not.toContain(valueNotForLogs);
  });

  it('retries a conflicting code update after the current update settles', () => {
    const result = runDeployApi({
      failure: {
        operation: 'update-function-code',
        times: 1,
        text: awsError('ResourceConflictException', 'UpdateFunctionCode')
      }
    });
    expect(result.status).toBe(0);
    expect(subcommands(result.calls)).toEqual([
      'get-caller-identity',
      'get-function-configuration',
      'update-function-code',
      'wait',
      'update-function-code',
      'wait',
      'get-function-configuration',
      'update-function-configuration',
      'wait'
    ]);
    expect(result.stderr).toContain(
      'seizeAPI code update met a concurrent change (ResourceConflictException); waiting for it to settle'
    );
    expect(`${result.stdout}${result.stderr}`).not.toContain(valueNotForLogs);
  });

  it('reports a waiter API error by its code only', () => {
    const result = runDeployApi({
      failure: {
        operation: 'wait',
        times: 1,
        text: `Waiter FunctionUpdatedV2 failed: An error occurred (AccessDeniedException): User: arn:aws:sts::${DEPLOY_ACCOUNT_ID}:assumed-role/deploy/session is not authorized to perform: lambda:GetFunction`
      }
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'seizeAPI wait after code update failed (AccessDeniedException)'
    );
    expect(result.stderr).not.toContain('arn:aws');
    expect(result.written).toBeNull();
  });

  it('never configures a build that another writer uploaded after this code update', () => {
    const result = runDeployApi({ foreignCodeAfterWait: 1 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Another writer changed the seizeAPI code after this deployment uploaded it'
    );
    expect(subcommands(result.calls)).toEqual([
      'get-caller-identity',
      'get-function-configuration',
      'update-function-code',
      'wait',
      'get-function-configuration'
    ]);
    expect(result.written).toBeNull();
    expect(result.leftovers).toEqual([]);
  });

  it('stops a configuration retry when another writer replaced the code between attempts', () => {
    const result = runDeployApi({ foreignCodeAfterRead: 2 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Another writer changed the seizeAPI code after this deployment uploaded it'
    );
    expect(subcommands(result.calls)).toEqual([
      'get-caller-identity',
      'get-function-configuration',
      'update-function-code',
      'wait',
      'get-function-configuration',
      'update-function-configuration',
      'wait',
      'get-function-configuration'
    ]);
    expect(result.written).toBeNull();
    expect(result.leftovers).toEqual([]);
  });

  it('retries the configuration while the code is still this deployment package', () => {
    // The operator changes only the environment, so the code digest still
    // matches and the retry applies this deployment's configuration.
    const result = runDeployApi({ operatorChangeAfterRead: 2 });
    expect(result.status).toBe(0);
    expect(
      subcommands(result.calls).filter(
        (subcommand) => subcommand === 'update-function-configuration'
      )
    ).toHaveLength(2);
    expect(result.stderr).not.toContain('Another writer changed');
    expect(result.written.Variables.GIT_COMMIT).toBe('fixture');
  });

  it('fails before reading or changing anything without a package digest', () => {
    const result = runDeployApi({ withoutPackage: true });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Could not compute the seizeAPI package digest'
    );
    expect(subcommands(result.calls)).toEqual(['get-caller-identity']);
    expect(result.written).toBeNull();
    expect(result.leftovers).toEqual([]);
  });
});

describe('OpenAPI validation deploy settings', () => {
  const select = steps.find(
    (step) => step.name === 'Select environment-specific config'
  )!;

  function runSelect(
    environment: 'prod' | 'staging',
    requestValidation: string,
    sampleRate: string,
    driftSentry = ''
  ) {
    const directory = mkdtempSync(path.join(tmpdir(), 'deploy-select-'));
    const githubEnv = path.join(directory, 'github-env');
    const calls = path.join(directory, 'calls.txt');
    const suffix = environment === 'prod' ? 'PROD' : 'STAGING';
    try {
      writeFileSync(
        path.join(directory, 'select.sh'),
        `aws() { printf '%s\\n' "$*" >> "${calls.split(path.sep).join('/')}"; }\n${select
          .run!.split('${{ github.event.inputs.environment }}')
          .join(environment)}`
      );
      const result = spawnSync('bash', ['select.sh'], {
        cwd: directory,
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          ...minimalProcessEnvironment(),
          GITHUB_ENV: githubEnv.split(path.sep).join('/'),
          INPUT_SERVICE: 'not-api',
          [`ATTACHMENTS_INGEST_S3_BUCKET_${suffix}`]: 'attachments-bucket',
          [`API_GATEWAY_WS_ENDPOINT_${suffix}`]: 'https://ws.example',
          [`DROP_MEDIA_INGEST_S3_BUCKET_${suffix}`]: 'ingest-bucket',
          [`OPENAPI_REQUEST_VALIDATION_${suffix}`]: requestValidation,
          [`OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE_${suffix}`]: sampleRate,
          [`OPENAPI_DRIFT_SENTRY_${suffix}`]: driftSentry,
          // The other environment's values must never leak in.
          OPENAPI_REQUEST_VALIDATION_PROD:
            environment === 'prod' ? requestValidation : 'log',
          OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE_PROD:
            environment === 'prod' ? sampleRate : '1',
          OPENAPI_DRIFT_SENTRY_PROD: environment === 'prod' ? driftSentry : 'on'
        }
      });
      return {
        ...result,
        githubEnv: existsSync(githubEnv) ? readFileSync(githubEnv, 'utf8') : '',
        calls: existsSync(calls) ? readFileSync(calls, 'utf8') : ''
      };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  it('selects the settings before the API is built or deployed', () => {
    const selectIndex = steps.indexOf(select);
    expect(selectIndex).toBeGreaterThan(-1);
    expect(selectIndex).toBeLessThan(
      steps.findIndex((step) => step.name === 'Deploy API')
    );
    expect(workflow.env).toMatchObject({
      OPENAPI_REQUEST_VALIDATION_PROD:
        '${{ vars.OPENAPI_REQUEST_VALIDATION_PROD }}',
      OPENAPI_REQUEST_VALIDATION_STAGING:
        '${{ vars.OPENAPI_REQUEST_VALIDATION_STAGING }}',
      OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE_PROD:
        '${{ vars.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE_PROD }}',
      OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE_STAGING:
        '${{ vars.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE_STAGING }}',
      OPENAPI_DRIFT_SENTRY_PROD: '${{ vars.OPENAPI_DRIFT_SENTRY_PROD }}',
      OPENAPI_DRIFT_SENTRY_STAGING: '${{ vars.OPENAPI_DRIFT_SENTRY_STAGING }}'
    });
  });

  it.each([
    ['', ''],
    ['off', '0'],
    ['log', '0.01'],
    ['log', '1'],
    ['log', '1.0'],
    ['off', '0.000001']
  ])('passes request=%j and sample rate=%j on', (requestValidation, rate) => {
    const result = runSelect('staging', requestValidation, rate);
    expect(result.status).toBe(0);
    expect(result.githubEnv).toContain(
      `OPENAPI_REQUEST_VALIDATION_VALUE=${requestValidation}\n`
    );
    expect(result.githubEnv).toContain(
      `OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE_VALUE=${rate}\n`
    );
  });

  it('uses only the selected environment variables', () => {
    const result = runSelect('staging', '', '');
    expect(result.githubEnv).toContain('OPENAPI_REQUEST_VALIDATION_VALUE=\n');
    expect(result.githubEnv).toContain(
      'OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE_VALUE=\n'
    );
    expect(result.githubEnv).toContain('OPENAPI_DRIFT_SENTRY_VALUE=\n');
  });

  it.each(['', 'off', 'on'])('passes drift Sentry=%j on', (driftSentry) => {
    for (const environment of ['prod', 'staging'] as const) {
      const result = runSelect(environment, '', '', driftSentry);
      expect(result.status).toBe(0);
      expect(result.githubEnv).toContain(
        `OPENAPI_DRIFT_SENTRY_VALUE=${driftSentry}\n`
      );
    }
  });

  it.each(['ON', 'true', 'log', 'on ', 'on\noff'])(
    'fails before anything is exported or called for drift Sentry=%j',
    (driftSentry) => {
      for (const environment of ['prod', 'staging'] as const) {
        const result = runSelect(environment, '', '', driftSentry);
        expect(result.status).toBe(1);
        expect(result.stdout).toBe('Invalid OPENAPI_DRIFT_SENTRY value\n');
        expect(result.githubEnv).toBe('');
        expect(result.calls).toBe('');
      }
    }
  );

  it.each([
    ['on', ''],
    ['LOG', ''],
    ['log ', ''],
    ['enforce', ''],
    ['', '2'],
    ['', '-1'],
    ['', '0.5x'],
    ['', '1.5'],
    ['', '.5'],
    ['', '0.1234567'],
    ['', '0.1\n1'],
    ['', 'NaN']
  ])(
    'fails before anything is exported or called for request=%j sample rate=%j',
    (requestValidation, rate) => {
      for (const environment of ['prod', 'staging'] as const) {
        const result = runSelect(environment, requestValidation, rate);
        expect(result.status).toBe(1);
        expect(result.stdout).toMatch(/^Invalid OPENAPI_/);
        expect(result.githubEnv).toBe('');
        expect(result.calls).toBe('');
      }
    }
  );
});
