import * as fs from 'node:fs';
import * as path from 'node:path';

const yaml = require('js-yaml') as {
  load(value: string): Record<string, any>;
};

// These reads never looked at a token when they were hand-wired. On the
// generated router they must stay anonymous: no auth middleware, and a spec
// that does not ask for the bearer token.
const ANONYMOUS_READS = [
  'getAggregatedActivityByConsolidationKey',
  'getMemesAggregatedActivityByConsolidationKey',
  'getAggregatedActivityByWallet',
  'getMemesAggregatedActivityByWallet',
  'getNftTdh',
  'getConsolidatedTdh',
  'getRoyaltiesUploads',
  'getProfileProxies',
  'getProxiesReceived',
  'getProxiesGranted',
  'getProfileCicStatement',
  'getProfileCicStatements',
  'getProfileWave',
  'getProfileCollected'
];

const spec = yaml.load(
  fs.readFileSync(path.resolve(__dirname, '../openapi.yaml'), 'utf8')
);
const generatedRoutes = fs.readFileSync(
  path.resolve(__dirname, 'generated/routes/openapi-generated.routes.ts'),
  'utf8'
);

function operation(operationId: string): Record<string, any> {
  for (const pathItem of Object.values<Record<string, any>>(spec.paths)) {
    for (const candidate of Object.values<any>(pathItem)) {
      if (candidate?.operationId === operationId) return candidate;
    }
  }
  throw new Error(`No operation ${operationId} in openapi.yaml`);
}

function generatedRoute(operationId: string): string {
  const marker = `openApiOperation('${operationId}')`;
  const start = generatedRoutes.indexOf(marker);
  if (start < 0) throw new Error(`No generated route for ${operationId}`);
  const end = generatedRoutes.indexOf('\nrouter.', start);
  return generatedRoutes.slice(start, end < 0 ? undefined : end);
}

describe('anonymous reads on the generated router', () => {
  it.each(ANONYMOUS_READS)('%s asks for no token', (operationId) => {
    const op = operation(operationId);
    expect(op.security).toEqual([]);
    expect(op['x-6529-router']).toMatchObject({ enabled: true, auth: 'none' });
    expect(generatedRoute(operationId)).not.toMatch(/AuthenticatedUser\(/);
  });
});
