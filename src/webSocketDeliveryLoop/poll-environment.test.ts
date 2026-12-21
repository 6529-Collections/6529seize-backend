import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';

jest.mock('node:child_process', () => ({ execFileSync: jest.fn() }));

type ResolveEnvironment = (input: {
  options: { stage: string; region: string };
  resolveVariable: (key: string) => Promise<string>;
}) => Promise<Record<string, string>>;
const resolveEnvironment =
  require('./poll-environment.js') as ResolveEnvironment;

const read = jest.mocked(execFileSync);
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
  read.mockReset();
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
      for (const value of ['true', 'false', null]) {
        read.mockReturnValueOnce(JSON.stringify({ name, error: null, value }));
        await expect(resolveEnvironment(config)).resolves.toEqual(
          value === null ? {} : { FEATURE_WAVES_CHAIN_POLLS: value }
        );
      }
      expect(read).toHaveBeenCalledWith(
        'aws',
        [
          'lambda',
          'get-function-configuration',
          '--function-name',
          name,
          '--region',
          config.options.region,
          '--query',
          '{name:FunctionName,error:Environment.Error.ErrorCode,value:Environment.Variables.FEATURE_WAVES_CHAIN_POLLS}',
          '--output',
          'json',
          '--no-cli-pager'
        ],
        expect.objectContaining({ timeout: 30000, windowsHide: true })
      );
    }
  );

  it('keeps ordinary package and info commands offline', async () => {
    await expect(
      resolveEnvironment({ ...prod, resolveVariable: async () => 'off' })
    ).resolves.toEqual({});
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects mismatched targets', async () => {
    await expect(
      resolveEnvironment({
        options: { stage: 'prod', region: 'eu-west-1' },
        resolveVariable
      })
    ).rejects.toThrow('region');
    expect(read).not.toHaveBeenCalled();
  });

  it('allows the first deployment when the function does not exist', async () => {
    read.mockImplementationOnce(() => {
      throw Object.assign(new Error('Function not found'), {
        stderr:
          'An error occurred (ResourceNotFoundException) when calling the GetFunctionConfiguration operation'
      });
    });
    await expect(resolveEnvironment(prod)).resolves.toEqual({});
  });

  it.each([
    { name, error: null, value: 'unexpected' },
    { name, error: 'Unavailable', value: null },
    { name, error: null },
    { name: 'other', error: null, value: 'true' }
  ])('refuses to guess for %o', async (result) => {
    read.mockReturnValueOnce(JSON.stringify(result));
    await expect(resolveEnvironment(prod)).rejects.toThrow();
  });

  it('stops a deployment when the existing setting cannot be read', async () => {
    read.mockImplementationOnce(() => {
      throw new Error('Unavailable');
    });
    await expect(resolveEnvironment(prod)).rejects.toThrow('Unable to read');
  });
});
