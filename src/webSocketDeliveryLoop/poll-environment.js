const { execFileSync } = require('node:child_process');

const flag = 'FEATURE_WAVES_CHAIN_POLLS';
const name = 'webSocketDeliveryLoop';

// Poll activation is managed independently of release builds. Keep the
// current Lambda setting when CloudFormation replaces its environment.
module.exports = async ({ options, resolveVariable }) => {
  // Only the registered deploy scripts opt in. Local packaging, info and
  // template inspection must not need access to a deployed Lambda.
  const retain = await resolveVariable('param:retainPolls, "off"');
  if (retain !== 'on') return {};
  const { stage, region } = options;
  if (stage !== 'prod' && stage !== 'staging') {
    throw new Error('Check the WebSocket deployment stage');
  }
  const expected = stage === 'prod' ? 'us-east-1' : 'eu-west-1';
  if (region !== expected) {
    throw new Error('Check the WebSocket deployment region');
  }

  let raw;
  try {
    raw = execFileSync(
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
  } catch (error) {
    // A new stack has no flag to carry forward. Access and transport errors
    // must stop an update so it cannot replace an unreadable setting.
    if (
      error.stderr
        ?.toString()
        .includes(
          '(ResourceNotFoundException) when calling the GetFunctionConfiguration operation'
        )
    ) {
      return {};
    }
    throw new Error('Unable to read the WebSocket poll setting');
  }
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
