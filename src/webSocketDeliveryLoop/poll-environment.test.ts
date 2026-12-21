import {
  GetFunctionConfigurationCommand,
  LambdaClient,
  ResourceNotFoundException
} from '@aws-sdk/client-lambda';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';

const mockSend = jest.fn();
const mockDestroy = jest.fn();
jest.mock('@aws-sdk/client-lambda', () => ({
  ...jest.requireActual('@aws-sdk/client-lambda'),
  LambdaClient: jest.fn().mockImplementation(() => ({
    send: mockSend,
    destroy: mockDestroy
  }))
}));

type ResolveEnvironment = (input: {
  options: { stage: string; region: string; 'aws-profile'?: string | null };
  resolveVariable: (key: string) => Promise<string>;
}) => Promise<Record<string, string>>;
const resolveEnvironment =
  require('./poll-environment.js') as ResolveEnvironment;

const resolveVariable = async (key: string) => {
  expect(key).toBe('param:retainPolls, "off"');
  return 'on';
};
const prod = {
  options: { stage: 'prod', region: 'us-east-1' },
  resolveVariable
};
const staging = {
  options: { stage: 'staging', region: 'eu-west-1' },
  resolveVariable
};
const name = 'webSocketDeliveryLoop';

afterEach(() => {
  mockSend.mockReset();
  mockDestroy.mockReset();
  jest.mocked(LambdaClient).mockClear();
});

describe('WebSocket deployment poll setting', () => {
  it('adds settings only to the delivery worker', () => {
    const document = YAML.parseDocument(
      readFileSync(join(__dirname, 'serverless.yaml'), 'utf8')
    );
    expect(document.errors).toEqual([]);
    for (const warning of document.warnings) {
      expect(warning.message).toContain('!Sub');
    }
    const config = document.toJS();
    expect(Object.keys(config.functions)).toEqual([name]);
    expect(config.functions[name].name).toBe(name);
    const { scripts } = JSON.parse(
      readFileSync(join(__dirname, 'package.json'), 'utf8')
    );
    for (const { options } of [prod, staging]) {
      expect(scripts[`sls-deploy:${options.stage}`]).toContain(
        `--stage=${options.stage} --region=${options.region} --param=retainPolls=on`
      );
    }
    expect(config.provider.environment).toBe('${file(./poll-environment.js)}');
    expect(config.functions[name].environment).not.toHaveProperty(
      'FEATURE_WAVES_CHAIN_POLLS'
    );
  });

  it.each([prod, staging])(
    'preserves the current value for %o',
    async (config) => {
      for (const value of ['true', 'false', undefined]) {
        const Variables =
          value === undefined ? {} : { FEATURE_WAVES_CHAIN_POLLS: value };
        mockSend.mockResolvedValueOnce({
          FunctionName: name,
          Environment: { Variables: { UNRELATED: 'other', ...Variables } }
        });
        await expect(resolveEnvironment(config)).resolves.toEqual(Variables);
      }
      expect(LambdaClient).toHaveBeenCalledWith({
        region: config.options.region,
        profile: undefined,
        maxAttempts: 2
      });
      expect(mockSend).toHaveBeenCalledTimes(3);
      for (const [command, options] of mockSend.mock.calls) {
        expect(command).toBeInstanceOf(GetFunctionConfigurationCommand);
        expect(command.input).toEqual({ FunctionName: name });
        expect(options.abortSignal).toBeInstanceOf(AbortSignal);
      }
      expect(mockDestroy).toHaveBeenCalledTimes(3);
    }
  );

  it('passes an explicit Serverless profile to the SDK', async () => {
    mockSend.mockResolvedValueOnce({
      FunctionName: name,
      Environment: { Variables: {} }
    });
    await expect(
      resolveEnvironment({
        ...staging,
        options: { ...staging.options, 'aws-profile': 'delivery-fixture' }
      })
    ).resolves.toEqual({});
    expect(LambdaClient).toHaveBeenCalledWith({
      region: staging.options.region,
      profile: 'delivery-fixture',
      maxAttempts: 2
    });
  });

  it('rejects a blank profile', async () => {
    await expect(
      resolveEnvironment({
        ...prod,
        options: { ...prod.options, 'aws-profile': '  ' }
      })
    ).rejects.toThrow('profile');
    expect(LambdaClient).not.toHaveBeenCalled();
  });

  it('keeps ordinary package and info commands offline', async () => {
    await expect(
      resolveEnvironment({ ...prod, resolveVariable: async () => 'off' })
    ).resolves.toEqual({});
    expect(LambdaClient).not.toHaveBeenCalled();
  });

  it('rejects mismatched targets', async () => {
    await expect(
      resolveEnvironment({
        options: { stage: 'prod', region: 'eu-west-1' },
        resolveVariable
      })
    ).rejects.toThrow('region');
    expect(LambdaClient).not.toHaveBeenCalled();
  });

  it('allows the first deployment when the function does not exist', async () => {
    mockSend.mockRejectedValueOnce(
      new ResourceNotFoundException({
        message: 'Missing',
        $metadata: { httpStatusCode: 404 }
      })
    );
    await expect(resolveEnvironment(prod)).resolves.toEqual({});
    expect(mockDestroy).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      FunctionName: name,
      Environment: { Variables: { FEATURE_WAVES_CHAIN_POLLS: 'unexpected' } }
    },
    {
      FunctionName: name,
      Environment: { Error: { ErrorCode: 'Unavailable' }, Variables: {} }
    },
    { FunctionName: name },
    { FunctionName: 'other', Environment: { Variables: {} } }
  ])('refuses to guess for %o', async (result) => {
    mockSend.mockResolvedValueOnce(result);
    await expect(resolveEnvironment(prod)).rejects.toThrow();
    expect(mockDestroy).toHaveBeenCalledTimes(1);
  });

  it('stops a deployment when the existing setting cannot be read', async () => {
    mockSend.mockRejectedValueOnce(new Error('Unavailable'));
    await expect(resolveEnvironment(prod)).rejects.toThrow(
      /^Unable to read the WebSocket poll setting$/
    );
    expect(mockDestroy).toHaveBeenCalledTimes(1);
  });
});
