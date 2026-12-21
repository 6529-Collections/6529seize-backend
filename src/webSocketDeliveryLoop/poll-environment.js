const {
  GetFunctionConfigurationCommand,
  LambdaClient,
  ResourceNotFoundException
} = require('@aws-sdk/client-lambda');

const flag = 'FEATURE_WAVES_CHAIN_POLLS';
const name = 'webSocketDeliveryLoop';

async function currentPollValue(region, profile) {
  const client = new LambdaClient({ region, profile, maxAttempts: 2 });
  try {
    const command = new GetFunctionConfigurationCommand({ FunctionName: name });
    const config = await client.send(command, {
      abortSignal: AbortSignal.timeout(30000)
    });
    if (
      config.FunctionName !== name ||
      config.Environment?.Error ||
      !config.Environment?.Variables
    ) {
      throw new Error('Incomplete delivery settings');
    }
    return config.Environment.Variables[flag];
  } catch (error) {
    // A new stack has no setting to preserve. Do not include the Lambda
    // configuration or the SDK error in deployment logs.
    if (error instanceof ResourceNotFoundException) return undefined;
    throw new Error('Unable to read the WebSocket poll setting');
  } finally {
    client.destroy();
  }
}

// Poll activation is managed independently of release builds. Keep the
// current Lambda setting when CloudFormation replaces its environment.
module.exports = async function resolvePollEnvironment({
  options,
  resolveVariable
}) {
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

  // Use the same explicit profile as Serverless when one is supplied.
  const profile = options['aws-profile'] ?? undefined;
  if (
    profile !== undefined &&
    (typeof profile !== 'string' || !profile.trim())
  ) {
    throw new Error('Check the WebSocket deployment profile');
  }
  const value = await currentPollValue(region, profile);
  if (value === undefined) return {};
  if (value !== 'true' && value !== 'false') {
    throw new Error('Unexpected WebSocket poll setting');
  }
  return { [flag]: value };
};
