jest.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManager: jest.fn()
}));
jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('@/logging', () => ({
  Logger: {
    get: jest.fn(() => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }))
  }
}));

type EnvModule = {
  loadSecrets: () => Promise<void>;
  prepEnvironment: () => Promise<void>;
};

describe('NODE_ENV in the loaded secrets', () => {
  const originalEnv = process.env;
  let exit: jest.SpyInstance;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    process.env = { ...originalEnv, AWS_REGION: 'eu-west-1' };
    delete process.env.NODE_ENV;
    exit = jest.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
  });

  afterEach(() => {
    exit.mockRestore();
    process.env = originalEnv;
  });

  function secretHolds(values: Record<string, string>) {
    const getSecretValue = jest.fn().mockResolvedValue({
      SecretString: JSON.stringify(values)
    });
    jest
      .requireMock('@aws-sdk/client-secrets-manager')
      .SecretsManager.mockImplementation(() => ({ getSecretValue }));
    return getSecretValue;
  }

  it('throws, and never exits the process, when NODE_ENV is missing', async () => {
    secretHolds({ OTHER: 'x' });
    const { loadSecrets } = require('@/env') as EnvModule;

    await expect(loadSecrets()).rejects.toThrow(
      'NODE_ENV missing from the loaded secrets'
    );
    expect(exit).not.toHaveBeenCalled();
  });

  it('throws, and never exits the process, when NODE_ENV is not a known environment', async () => {
    secretHolds({ NODE_ENV: 'staging-typo' });
    const { loadSecrets } = require('@/env') as EnvModule;

    await expect(loadSecrets()).rejects.toThrow(
      "Invalid NODE_ENV 'staging-typo'"
    );
    expect(exit).not.toHaveBeenCalled();
  });

  it('fails a Lambda invocation, and the next one loads the secrets again', async () => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'someLoop';
    const getSecretValue = secretHolds({});
    const { prepEnvironment } = require('@/env') as EnvModule;

    await expect(prepEnvironment()).rejects.toThrow('NODE_ENV missing');

    getSecretValue.mockResolvedValue({
      SecretString: JSON.stringify({ NODE_ENV: 'production' })
    });
    await expect(prepEnvironment()).resolves.toBeUndefined();
    expect(getSecretValue).toHaveBeenCalledTimes(2);
    expect(exit).not.toHaveBeenCalled();
  });

  it('loads a known environment', async () => {
    secretHolds({ NODE_ENV: 'production' });
    const { loadSecrets } = require('@/env') as EnvModule;

    await expect(loadSecrets()).resolves.toBeUndefined();
    expect(process.env.NODE_ENV).toBe('production');
  });
});
