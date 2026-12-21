import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Request, type Response } from 'express';
import { buildOpenApiValidation } from '../../generate-openapi-validators';
import { createOpenApiValidation } from '@/api/openapi-validation/openapi-validation';
import { OpenApiValidationReporter } from '@/api/openapi-validation/openapi-validation-reporter';
import type {
  OpenApiOperationValidators,
  OpenApiValidatorKind
} from '@/api/openapi-validation/openapi-validation.types';

// What the raw wrapper checks: the JSON body of the documented 2xx that a
// raw handler ends its response with, selected like a JSON route's.

const thing = {
  content: {
    'application/json': { schema: { $ref: '#/components/schemas/ApiThing' } }
  }
};
const csv = { content: { 'text/csv': { schema: { type: 'string' } } } };

const build = buildOpenApiValidation(
  {
    components: {
      schemas: {
        ApiThing: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'integer' } }
        }
      }
    }
  },
  [
    {
      operationId: 'getThingRaw',
      method: 'get',
      openApiPath: '/thing',
      responseMode: 'raw',
      declaredRawResponse: true,
      operation: { responses: { '200': thing, '404': {} } }
    },
    {
      operationId: 'getThingCsv',
      method: 'get',
      openApiPath: '/thing.csv',
      responseMode: 'raw',
      operation: { responses: { '200': csv } }
    }
  ]
);

function evaluate(code: string, runtime?: unknown): any {
  const module = { exports: {} };
  new Function('module', 'exports', 'require', code)(
    module,
    module.exports,
    () => runtime
  );
  return module.exports;
}
const runtime = evaluate(build.runtimeCode);

type Logged = { event: string; fields: Record<string, unknown> };

async function run(
  handler: (req: Request, res: Response) => unknown,
  options: {
    operationId?: string;
    sampleRate?: number;
    maxLength?: number;
  } = {},
  requests = 1
): Promise<{ logged: Logged[]; bodies: string[] }> {
  const logged: Logged[] = [];
  const validation = createOpenApiValidation({
    contracts: build.contracts,
    propertyNames: build.propertyNames,
    loadValidators: () => ({
      requestValidators: 0,
      responseValidators: 1,
      load: (kind: OpenApiValidatorKind, operationId: string) =>
        evaluate(
          build.modules[operationId]?.[kind] ?? '',
          runtime
        ) as OpenApiOperationValidators
    }),
    reporter: new OpenApiValidationReporter({
      log: (event, fields) => logged.push({ event, fields }),
      info: () => undefined,
      emf: () => undefined,
      sentry: () => undefined,
      now: () => 0
    }),
    settings: () =>
      ({ mode: 'log', responseSampleRate: options.sampleRate ?? 1 }) as never,
    random: () => 0.5,
    maxValidatedResponseLength: options.maxLength
  });
  const operationId = options.operationId ?? 'getThingRaw';
  const app = express();
  app.get(
    '/thing',
    validation.openApiOperation(operationId),
    async (req, res, next) => {
      try {
        await validation.runOpenApiRawOperation(req, res, () =>
          handler(req, res)
        );
      } catch (error) {
        next(error);
      }
    }
  );
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  const bodies: string[] = [];
  try {
    for (let i = 0; i < requests; i++) {
      const response = await fetch(`http://127.0.0.1:${port}/thing`);
      bodies.push(await response.text());
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return { logged, bodies };
}

const mismatches = (logged: Logged[]) =>
  logged.filter((entry) => entry.event === 'openapi_contract_mismatch');

describe('runOpenApiRawOperation response checks', () => {
  it.each([
    ['res.json', (res: Response) => res.json({ id: 'x' })],
    ['res.send(object)', (res: Response) => res.send({ id: 'x' })],
    [
      'res.send(string) with a JSON content type',
      (res: Response) => res.type('application/json').send('{"id":"x"}')
    ],
    [
      'res.end(string)',
      (res: Response) => {
        res.setHeader('Content-Type', 'application/json');
        res.end('{"id":"x"}');
      }
    ],
    [
      'res.end(Buffer)',
      (res: Response) => {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(Buffer.from('{"id":"x"}'));
      }
    ]
  ])('validates a body sent with %s', async (_name, send) => {
    const { logged, bodies } = await run((_req, res) => send(res));

    expect(bodies).toEqual([expect.stringContaining('"id":"x"')]);
    expect(mismatches(logged)).toEqual([
      {
        event: 'openapi_contract_mismatch',
        fields: expect.objectContaining({
          operationId: 'getThingRaw',
          outcome: 'response_mismatch',
          instancePath: '/id'
        })
      }
    ]);
  });

  it.each([
    ['a CSV body', (res: Response) => res.type('text/csv').send('id\nx\n')],
    [
      'a status other than the documented 2xx',
      (res: Response) => res.status(404).json({ id: 'x' })
    ],
    [
      'a body written in pieces',
      (res: Response) => {
        res.setHeader('Content-Type', 'application/json');
        res.write('{"id":');
        res.end('"x"}');
      }
    ],
    [
      'a string in another encoding',
      (res: Response) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(Buffer.from('{"id":"x"}').toString('hex'), 'hex');
      }
    ]
  ])('does not validate %s', async (_name, send) => {
    const { logged } = await run((_req, res) => send(res));

    expect(mismatches(logged)).toEqual([]);
  });

  it('samples like a JSON route: the first response, then at the sample rate', async () => {
    const { logged, bodies } = await run(
      (_req, res) => res.json({ id: 'x' }),
      { sampleRate: 0.1 },
      3
    );

    expect(bodies).toHaveLength(3);
    expect(mismatches(logged)).toHaveLength(1);
  });

  it('skips a body over the size cap and reports it', async () => {
    const { logged } = await run((_req, res) => res.json({ id: 'x' }), {
      maxLength: 5
    });

    expect(mismatches(logged)).toEqual([]);
    expect(logged).toEqual([
      expect.objectContaining({
        event: 'openapi_contract_skipped',
        fields: expect.objectContaining({ outcome: 'skipped_size' })
      })
    ]);
  });

  it('logs the keys of a raw JSON body that the spec does not list', async () => {
    const { logged, bodies } = await run((_req, res) =>
      res.json({ id: 1, extra: 'value-not-for-logs' })
    );

    expect(bodies).toEqual(['{"id":1,"extra":"value-not-for-logs"}']);
    expect(logged).toEqual([
      {
        event: 'openapi_unlisted_response_keys',
        fields: {
          operationId: 'getThingRaw',
          method: 'GET',
          route: '/thing',
          status: 200,
          paths: ['/extra']
        }
      }
    ]);
  });

  it('leaves res.end alone for a raw operation with no JSON body to check', async () => {
    const ends: unknown[] = [];
    const { bodies } = await run(
      (_req, res) => {
        ends.push(res.end, Object.getPrototypeOf(res).end);
        res.type('text/csv').send('a\n');
      },
      { operationId: 'getThingCsv' }
    );

    expect(bodies).toEqual(['a\n']);
    expect(ends[0]).toBe(ends[1]);
  });
});
