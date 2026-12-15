import { once } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response
} from 'express';
import { buildOpenApiValidation } from '../../generate-openapi-validators';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { BadRequestException } from '@/exceptions';
import { createOpenApiValidation } from '@/api/openapi-validation/openapi-validation';
import { OpenApiValidationReporter } from '@/api/openapi-validation/openapi-validation-reporter';
import type { OpenApiValidationSettings } from '@/api/openapi-validation/openapi-validation-config';

// A 200 operation called with the wrapper's default status: what reaches
// `res`, and in which order, is what it was before the wrapper took a
// success status. The expected calls below are the old wrapper's; this file
// passes against it unchanged.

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
      operationId: 'getThing',
      method: 'get',
      openApiPath: '/things',
      responseMode: 'json',
      operation: {
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/ApiThing' }
              }
            }
          },
          '400': {}
        }
      }
    }
  ]
);

function evaluateModule(code: string, runtime?: unknown): any {
  const module = { exports: {} };
  new Function('module', 'exports', 'require', code)(
    module,
    module.exports,
    () => runtime
  );
  return module.exports;
}

const runtime = evaluateModule(build.runtimeCode);

const RECORDED_METHODS = [
  'status',
  'sendStatus',
  'set',
  'header',
  'get',
  'type',
  'append',
  'send',
  'json',
  'end'
] as const;

type Outcome = {
  readonly name: string;
  readonly run: () => unknown;
  /** The handler's value, when it returns one. */
  readonly value?: unknown;
  /** A value the log mode validates (a plain object or array). */
  readonly plainJson?: boolean;
};

const thrown = new BadRequestException('bad thing');
const rejected = new Error('boom');

const OUTCOMES: Outcome[] = [
  {
    name: 'a valid object',
    run: () => ({ id: 1 }),
    value: { id: 1 },
    plainJson: true
  },
  {
    name: 'an invalid object',
    run: () => ({ id: 'x' }),
    value: { id: 'x' },
    plainJson: true
  },
  { name: 'an array', run: () => [1, 2], value: [1, 2], plainJson: true },
  {
    name: 'an awaited object',
    run: async () => ({ id: 2 }),
    value: { id: 2 },
    plainJson: true
  },
  { name: 'a string', run: () => 'text', value: 'text' },
  { name: 'null', run: () => null, value: null },
  { name: 'undefined', run: () => undefined, value: undefined },
  { name: 'a date', run: () => new Date(0), value: new Date(0) },
  {
    name: 'a thrown API error',
    run: () => {
      throw thrown;
    }
  },
  {
    name: 'a rejected error',
    run: () => Promise.reject(rejected)
  }
];

type Exchange = {
  readonly calls: unknown[][];
  readonly passedOn: unknown;
  readonly status?: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
};

/**
 * An app whose one route runs `runOpenApiOperation` with the default status
 * (or, without validation, the generated route's original
 * `res.send(await handler(req))`), recording the top-level `res` calls the
 * wrapper makes and the error it passes on.
 */
function appFor(
  outcome: Outcome,
  settings: OpenApiValidationSettings | undefined
): { app: Express; last: () => Pick<Exchange, 'calls' | 'passedOn'> } {
  const validation = createOpenApiValidation({
    contracts: build.contracts,
    propertyNames: build.propertyNames,
    loadValidators: () => ({
      requestValidators: 0,
      responseValidators: 1,
      load: (kind, operationId) => {
        const code = build.modules[operationId]?.[kind];
        if (!code) throw new Error(`no ${kind} module`);
        return evaluateModule(code, runtime);
      }
    }),
    reporter: new OpenApiValidationReporter({
      log: () => undefined,
      info: () => undefined,
      emf: () => undefined,
      sentry: () => undefined,
      now: () => 0
    }),
    settings: () => settings ?? { mode: 'off', responseSampleRate: 0 },
    random: () => 0.5
  });
  let calls: unknown[][] = [];
  let passedOn: unknown;
  let recording = false;
  const record = (_req: Request, res: Response, next: NextFunction) => {
    let depth = 0;
    const target = res as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    for (const method of RECORDED_METHODS) {
      const original = target[method];
      target[method] = function (this: unknown, ...args: unknown[]) {
        if (recording && depth === 0) calls.push([method, ...args]);
        depth++;
        try {
          return original.apply(this, args);
        } finally {
          depth--;
        }
      };
    }
    next();
  };
  const app = express();
  app.get(
    '/things',
    validation.openApiOperation('getThing'),
    record,
    async (req: Request, res: Response, next: NextFunction) => {
      calls = [];
      passedOn = undefined;
      recording = true;
      let error: unknown;
      let failed = false;
      try {
        if (settings) {
          await validation.runOpenApiOperation(req, res, outcome.run);
        } else {
          res.send(await outcome.run());
        }
      } catch (caught) {
        failed = true;
        error = caught;
      }
      recording = false;
      if (failed) {
        passedOn = error;
        next(error);
      }
    }
  );
  app.use(customErrorMiddleware());
  // An unexpected error passed on after the answer ends here, as it would
  // in Express's final handler, without closing the socket under the test.
  app.use(
    (_err: unknown, _req: Request, _res: Response, _next: NextFunction) =>
      undefined
  );
  return { app, last: () => ({ calls, passedOn }) };
}

async function exchanges(
  outcome: Outcome,
  settings: OpenApiValidationSettings | undefined,
  count: number
): Promise<Exchange[]> {
  const { app, last } = appFor(outcome, settings);
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    const results: Exchange[] = [];
    for (let i = 0; i < count; i++) {
      const answer = await new Promise<Omit<Exchange, 'calls' | 'passedOn'>>(
        (resolve, reject) => {
          http
            .get(
              { host: '127.0.0.1', port, path: '/things', agent: false },
              (response) => {
                const chunks: Buffer[] = [];
                response.on('data', (chunk: Buffer) => chunks.push(chunk));
                response.on('end', () => {
                  const { date: _date, ...headers } = response.headers;
                  resolve({
                    status: response.statusCode,
                    headers,
                    body: Buffer.concat(chunks).toString('utf8')
                  });
                });
              }
            )
            .on('error', reject);
        }
      );
      results.push({ ...answer, ...last() });
    }
    return results;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/** The calls the old wrapper made on `res` for one response. */
function expectedCalls(outcome: Outcome, validated: boolean): unknown[][] {
  if (!('value' in outcome)) return [];
  if (validated && outcome.plainJson) {
    return [
      ['get', 'Content-Type'],
      ['set', 'Content-Type', 'application/json'],
      ['send', JSON.stringify(outcome.value)]
    ];
  }
  return [['send', outcome.value]];
}

describe('runOpenApiOperation with the default status', () => {
  it.each(OUTCOMES.map((outcome) => [outcome.name, outcome] as const))(
    'for %s, calls res as before and answers as the original route',
    async (_name, outcome) => {
      const [original] = await exchanges(outcome, undefined, 1);
      const [off] = await exchanges(
        outcome,
        { mode: 'off', responseSampleRate: 1 },
        1
      );
      // The first response of an operation is always validated in log mode;
      // with a sample rate of 0 the second one is not.
      const [validated, unsampled] = await exchanges(
        outcome,
        { mode: 'log', responseSampleRate: 0 },
        2
      );

      expect(original.calls).toEqual(expectedCalls(outcome, false));
      expect(off.calls).toEqual(expectedCalls(outcome, false));
      expect(validated.calls).toEqual(expectedCalls(outcome, true));
      expect(unsampled.calls).toEqual(expectedCalls(outcome, false));
      for (const exchange of [off, validated, unsampled]) {
        expect(exchange.passedOn).toBe(original.passedOn);
        expect({ ...exchange, calls: [] }).toEqual({
          ...original,
          calls: []
        });
      }
      if (!('value' in outcome)) {
        expect(original.passedOn).toBeDefined();
      }
    }
  );
});
