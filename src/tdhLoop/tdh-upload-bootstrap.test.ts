import type { S3TdhUploadMarkers } from './tdh-upload-markers';

const mockSend = jest.fn();
const mockGetSecretValue = jest.fn();

jest.mock('@/s3.client', () => ({
  getS3: () => ({ send: mockSend })
}));
jest.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManager: jest.fn().mockImplementation(() => ({
    getSecretValue: mockGetSecretValue
  }))
}));
jest.mock('@/logging', () => ({
  Logger: {
    get: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() })
  }
}));
jest.mock('@/provider-secret-redaction', () => ({
  reloadProviderSecrets: jest.fn()
}));

describe('TDH marker namespace across Lambda bootstrap', () => {
  const originalEnv = process.env;
  const ref = { kind: 'wallets' as const, date: '20261202', block: 26_538_707 };

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    process.env = { ...originalEnv, AWS_REGION: 'eu-west-1' };
    delete process.env.AWS_6529_IMAGES_BUCKET_NAME;
    mockSend.mockResolvedValue({ ETag: 'claim-etag' });
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  async function bootstrap(deployment: string | undefined, telemetry: string) {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'tdhLoop';
    if (deployment === undefined) delete process.env.SENTRY_ENVIRONMENT;
    else process.env.SENTRY_ENVIRONMENT = deployment;

    // Load the actual marker module before the actual environment loader, as
    // the Lambda entry point does. Neither mocked AWS client makes a request.
    const { S3TdhUploadMarkers: Markers } = require('./tdh-upload-markers') as {
      S3TdhUploadMarkers: new () => S3TdhUploadMarkers;
    };
    const { prepEnvironment } = require('@/env') as {
      prepEnvironment: () => Promise<void>;
    };
    mockGetSecretValue.mockResolvedValue({
      SecretString: JSON.stringify({
        NODE_ENV: 'production',
        SENTRY_ENVIRONMENT: telemetry,
        AWS_6529_IMAGES_BUCKET_NAME: 'fixture-tdh-bucket'
      })
    });
    await prepEnvironment();
    expect(process.env.SENTRY_ENVIRONMENT).toBe(telemetry);
    expect(mockGetSecretValue).toHaveBeenCalledTimes(1);
    return new Markers();
  }

  it.each([
    ['tdhLoop_prod', 'production', 'prod'],
    ['tdhLoop_prod', 'shared_staging', 'prod'],
    ['populateHistoricConsolidatedTdh_prod', 'production', 'prod'],
    ['tdhLoop_staging', 'production', 'staging'],
    ['tdhLoop_staging', 'shared_prod', 'staging'],
    ['populateHistoricConsolidatedTdh_staging', 'production', 'staging']
  ])(
    'keeps deployment %s in %s telemetry on its own %s namespace',
    async (deployment, telemetry, stage) => {
      const markers = await bootstrap(deployment, telemetry);
      await markers.claim(ref);
      // The same module and marker store survive warm invocations.
      process.env.SENTRY_ENVIRONMENT = 'changed_again';
      await markers.record(ref, 'signed-transaction');
      await markers.complete(
        ref,
        'signed-transaction',
        'https://ardrive.net/tx'
      );

      expect(mockSend).toHaveBeenCalledTimes(3);
      for (const [command] of mockSend.mock.calls) {
        expect(command.input).toMatchObject({
          Bucket: 'fixture-tdh-bucket',
          Key: `tdh-upload-markers/${stage}/wallets/20261202.json`
        });
      }
      expect(mockSend.mock.calls[0][0].input.IfNoneMatch).toBe('*');
    }
  );

  it.each([undefined, '', 'tdhLoop_local'])(
    'refuses an invalid deployment %j even if secrets supply a valid-looking stage',
    async (deployment) => {
      const markers = await bootstrap(deployment, 'shared_prod');
      await expect(markers.claim(ref)).rejects.toThrow(
        'SENTRY_ENVIRONMENT ending in _prod or _staging'
      );
      expect(mockSend).not.toHaveBeenCalled();
    }
  );

  it('keeps local configuration loading after imports supported off Lambda', () => {
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    delete process.env.SENTRY_ENVIRONMENT;
    const { markerStage } = require('./tdh-upload-markers') as {
      markerStage: () => string;
    };

    process.env.SENTRY_ENVIRONMENT = 'tdhLoop_prod';
    expect(markerStage()).toBe('prod');
    delete process.env.SENTRY_ENVIRONMENT;
    expect(markerStage()).toBe('local');
  });
});
