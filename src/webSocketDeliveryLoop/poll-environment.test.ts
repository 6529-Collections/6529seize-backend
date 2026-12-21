import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';

jest.mock('node:child_process', () => ({ execFileSync: jest.fn() }));

type ResolveEnvironment = (input: {
  options: { stage: string; region: string };
}) => Record<string, string>;
const resolveEnvironment =
  require('./poll-environment.js') as ResolveEnvironment;

const read = jest.mocked(execFileSync);
const prod = { options: { stage: 'prod', region: 'us-east-1' } };
const staging = { options: { stage: 'staging', region: 'eu-west-1' } };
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
    expect(config.provider.environment).toBe('${file(./poll-environment.js)}');
    expect(config.functions[name].environment).not.toHaveProperty(
      'FEATURE_WAVES_CHAIN_POLLS'
    );
  });

  it.each([prod, staging])('preserves the current value for %o', (config) => {
    for (const value of ['true', 'false', null]) {
      read.mockReturnValueOnce(JSON.stringify({ name, error: null, value }));
      expect(resolveEnvironment(config)).toEqual(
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
  });

  it('leaves local runs alone and rejects mismatched targets', () => {
    expect(
      resolveEnvironment({ options: { stage: 'dev', region: 'local' } })
    ).toEqual({});
    expect(() =>
      resolveEnvironment({ options: { stage: 'prod', region: 'eu-west-1' } })
    ).toThrow('region');
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    { name, error: null, value: 'unexpected' },
    { name, error: 'Unavailable', value: null },
    { name, error: null },
    { name: 'other', error: null, value: 'true' }
  ])('refuses to guess for %o', (result) => {
    read.mockReturnValueOnce(JSON.stringify(result));
    expect(() => resolveEnvironment(prod)).toThrow();
  });

  it('stops a deployment when the existing setting cannot be read', () => {
    read.mockImplementationOnce(() => {
      throw new Error('Unavailable');
    });
    expect(() => resolveEnvironment(prod)).toThrow('Unavailable');
  });
});
