const { execFileSync } = require('node:child_process');

const flag = 'FEATURE_WAVES_CHAIN_POLLS';
const name = 'webSocketDeliveryLoop';

// Poll activation is managed independently of release builds. Keep the
// current Lambda setting when CloudFormation replaces its environment.
module.exports = ({ options }) => {
  const { stage, region } = options;
  if (stage !== 'prod' && stage !== 'staging') return {};
  const expected = stage === 'prod' ? 'us-east-1' : 'eu-west-1';
  if (region !== expected) {
    throw new Error('Check the WebSocket deployment region');
  }

  const raw = execFileSync(
    'aws',
    [
      'lambda',
      'get-function-configuration',
      '--function-name',
      name,
      '--region',
      region,
      '--query',
      `{name:FunctionName,error:Environment.Error.ErrorCode,value:Environment.Variables.${flag}}`,
      '--output',
      'json',
      '--no-cli-pager'
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 30000
    }
  );
  const current = JSON.parse(raw);
  if (current.name !== name || current.error !== null) {
    throw new Error('Unable to verify the WebSocket poll setting');
  }
  if (current.value === null) return {};
  if (current.value !== 'true' && current.value !== 'false') {
    throw new Error('Unexpected WebSocket poll setting');
  }
  return { [flag]: current.value };
};
