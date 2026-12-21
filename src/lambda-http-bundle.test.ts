type VerifyBundle = (
  metadata: { outputs: Record<string, unknown> },
  read: (name: string) => { sources: string[] }
) => void;

const verifyLambdaBundle =
  require('../scripts/check-lambda-http-bundle.cjs') as VerifyBundle;

const wrapper = '../../node_modules/@sentry/serverless/esm/awslambda/index.js';
const client = '../../node_modules/node-fetch/lib/index.js';
const worker = 'pdf-validation-worker.js';
const output = (entry: string) => ({
  inputs: {
    [entry]: { bytesInOutput: 40 },
    [client]: { bytesInOutput: 0 }
  }
});

function fixture() {
  return {
    outputs: {
      'dist/index.js': output(wrapper),
      'dist/pdf-validation-worker.js': output('pdf-validation-worker.ts'),
      'dist/index.js.map': { inputs: {} }
    }
  };
}

const readMap = (name: string) => ({
  sources: [name === 'index.js.map' ? wrapper : 'pdf-validation-worker.ts']
});

describe('Lambda and API HTTP bundle checks', () => {
  it('allows tree-shaken inputs and plain PDF workers', () => {
    const read = jest.fn(readMap);
    verifyLambdaBundle(fixture(), read);
    expect(read.mock.calls).toEqual([['index.js.map'], [`${worker}.map`]]);
  });

  it('requires a handler with an emitted AWS wrapper', () => {
    expect(() => verifyLambdaBundle({ outputs: {} }, readMap)).toThrow(
      'Expected the Lambda handler'
    );
    const data = fixture();
    data.outputs['dist/index.js'] = output('index.ts');
    expect(() => verifyLambdaBundle(data, readMap)).toThrow(
      'Expected the AWS monitoring wrapper'
    );
  });

  it.each(['index.js', worker])('checks emitted inputs for %s', (name) => {
    const data = fixture();
    const item =
      name === worker ? 'dist/pdf-validation-worker.js' : 'dist/index.js';
    data.outputs[item].inputs[client].bytesInOutput = 1;
    expect(() => verifyLambdaBundle(data, readMap)).toThrow(
      'Unexpected Lambda dependency'
    );
  });

  it.each([
    client,
    'node_modules\\node-fetch\\lib\\index.js',
    '../../node_modules/@sentry/serverless/esm/gcpfunction/index.js',
    '../../node_modules/@sentry/serverless/cjs/awslambda/index.js'
  ])('checks the PDF map for %s', (source) => {
    const read = (name: string) =>
      name === `${worker}.map` ? { sources: [source] } : readMap(name);
    expect(() => verifyLambdaBundle(fixture(), read)).toThrow(
      'Unexpected Lambda dependency'
    );
  });
});
