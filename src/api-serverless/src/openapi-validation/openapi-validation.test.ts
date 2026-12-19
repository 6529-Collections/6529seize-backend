import { once } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response
} from 'express';
import fc from 'fast-check';
import * as Joi from 'joi';
import { buildOpenApiValidation } from '../../generate-openapi-validators';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { BadRequestException, UnauthorisedException } from '@/exceptions';
import { createOpenApiValidation } from '@/api/openapi-validation/openapi-validation';
import {
  type OpenApiReportSink,
  OpenApiValidationReporter
} from '@/api/openapi-validation/openapi-validation-reporter';
import type {
  OpenApiOperationContract,
  OpenApiOperationValidators,
  OpenApiValidateFunction,
  OpenApiValidatorKind,
  OpenApiValidatorSet
} from '@/api/openapi-validation/openapi-validation.types';
import { openOpenApiValidators } from '@/api/openapi-validation/openapi-validator-files';
import { reviewedLeniencyKeys } from '@/api/openapi-validation/openapi-reviewed-leniencies';
import type { OpenApiValidationSettings } from '@/api/openapi-validation/openapi-validation-config';

const SECRET = 'value-not-for-logs';

const document = {
  components: {
    schemas: {
      ApiThing: {
        type: 'object',
        required: ['id', 'created_at'],
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          created_at: { type: 'string', format: 'date-time' },
          tags: { type: 'array', items: { type: 'string' } },
          labels: {
            type: 'object',
            additionalProperties: { type: 'integer' }
          },
          owner: {
            type: 'object',
            properties: { handle: { type: 'string' } }
          }
        }
      },
      ApiThingBody: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string', maxLength: 50 } }
      }
    }
  }
};

const thingResponse = {
  '200': {
    content: {
      'application/json': {
        schema: { $ref: '#/components/schemas/ApiThing' }
      }
    }
  },
  '400': {},
  '404': {}
};

const build = buildOpenApiValidation(document, [
  {
    operationId: 'getThing',
    method: 'get',
    openApiPath: '/things/{id}',
    responseMode: 'json',
    operation: {
      parameters: [
        { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
        { name: 'page', in: 'query', schema: { type: 'integer', minimum: 1 } },
        { name: 'fresh', in: 'query', schema: { type: 'boolean' } }
      ],
      responses: thingResponse
    }
  },
  {
    operationId: 'putThing',
    method: 'put',
    openApiPath: '/things/{id}',
    responseMode: 'json',
    operation: {
      parameters: [
        { name: 'id', in: 'path', required: true, schema: { type: 'integer' } }
      ],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ApiThingBody' }
          }
        }
      },
      responses: { ...thingResponse, '401': {} }
    }
  },
  {
    operationId: 'patchThing',
    method: 'patch',
    openApiPath: '/things/{id}',
    responseMode: 'json',
    operation: {
      parameters: [
        { name: 'id', in: 'path', required: true, schema: { type: 'integer' } }
      ],
      requestBody: {
        required: false,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ApiThingBody' }
          }
        }
      },
      responses: thingResponse
    }
  },
  {
    operationId: 'getThingCsv',
    method: 'get',
    openApiPath: '/things/{id}/csv',
    responseMode: 'raw',
    operation: {
      parameters: [
        { name: 'id', in: 'path', required: true, schema: { type: 'integer' } }
      ],
      responses: {
        '200': { content: { 'text/csv': { schema: { type: 'string' } } } }
      }
    }
  }
]);

/** Evaluates a generated module; `./runtime` is its only require. */
function evaluateModule(code: string, runtime?: unknown): any {
  const module = { exports: {} };
  const requireRuntime = (id: string) => {
    if (id !== './runtime') throw new Error(`unexpected require ${id}`);
    return runtime;
  };
  new Function('module', 'exports', 'require', code)(
    module,
    module.exports,
    requireRuntime
  );
  return module.exports;
}

const runtime = evaluateModule(build.runtimeCode);

/** Validators as the loader counts them: `k` lists keys and is not one. */
function countValidators(kind: OpenApiValidatorKind): number {
  return Object.values(build.manifest.operations).reduce(
    (sum, operation) =>
      sum + operation[kind].filter((name) => name !== 'k').length,
    0
  );
}

/** The build's modules in memory, as `openOpenApiValidators` serves files. */
function inMemoryValidators(
  overrides: Partial<
    Record<
      `${OpenApiValidatorKind}:${string}`,
      () => OpenApiOperationValidators
    >
  > = {}
): OpenApiValidatorSet & { load: jest.Mock } {
  return {
    requestValidators: countValidators('request'),
    responseValidators: countValidators('response'),
    load: jest.fn((kind: OpenApiValidatorKind, operationId: string) => {
      const override = overrides[`${kind}:${operationId}`];
      if (override) return override();
      const code = build.modules[operationId]?.[kind];
      if (!code) throw new Error(`no ${kind} module`);
      return evaluateModule(code, runtime);
    })
  };
}

type Recorded = {
  logs: { event: string; fields: Record<string, unknown> }[];
  info: { event: string; fields: Record<string, unknown> }[];
  emf: string[];
  sentry: {
    message: string;
    fingerprint: string[];
    tags: Record<string, string>;
    context: Record<string, unknown>;
  }[];
};

function recordingSink(clock = { now: 0 }): {
  sink: OpenApiReportSink;
  recorded: Recorded;
} {
  const recorded: Recorded = { logs: [], info: [], emf: [], sentry: [] };
  return {
    recorded,
    sink: {
      log: (event, fields) => recorded.logs.push({ event, fields }),
      info: (event, fields) => recorded.info.push({ event, fields }),
      emf: (line) => recorded.emf.push(line),
      sentry: (message, fingerprint, tags, context) =>
        recorded.sentry.push({ message, fingerprint, tags, context }),
      now: () => clock.now
    }
  };
}

interface Harness {
  readonly app: Express;
  readonly recorded: Recorded;
  readonly loadValidators: jest.Mock;
  readonly settings: { current: OpenApiValidationSettings };
  readonly observed: { locals?: string[]; finishListeners?: number }[];
  handler: (req: Request) => unknown;
  rawHandler: (req: Request, res: Response) => unknown;
  /** Stands in for the route's middlewares between the contract and the handler (auth). */
  gate: (req: Request, res: Response, next: NextFunction) => void;
}

function createHarness(
  options: {
    mode?: 'off' | 'log';
    sampleRate?: number;
    unlistedKeysEnabled?: () => boolean;
    random?: () => number;
    maxValidatedResponseLength?: number;
    loadValidators?: () => OpenApiValidatorSet;
    validated?: boolean;
    configure?: (app: Express) => void;
    contracts?: Record<string, OpenApiOperationContract>;
    reviewedLeniencies?: ReadonlySet<string>;
  } = {}
): Harness {
  const { sink, recorded } = recordingSink();
  const settings = {
    current: {
      mode: options.mode ?? 'log',
      responseSampleRate: options.sampleRate ?? 1
    } as OpenApiValidationSettings
  };
  const validators = inMemoryValidators();
  const loadValidators = jest.fn(options.loadValidators ?? (() => validators));
  const validation = createOpenApiValidation({
    contracts: options.contracts ?? build.contracts,
    propertyNames: build.propertyNames,
    loadValidators,
    reporter: new OpenApiValidationReporter(sink),
    settings: () => settings.current,
    unlistedKeysEnabled: options.unlistedKeysEnabled,
    random: options.random,
    maxValidatedResponseLength: options.maxValidatedResponseLength,
    reviewedLeniencies: options.reviewedLeniencies
  });
  const app = express();
  options.configure?.(app);
  app.use(express.json());
  const harness: Harness = {
    app,
    recorded,
    loadValidators,
    settings,
    observed: [],
    handler: () => ({ id: 1, created_at: new Date(0) }),
    rawHandler: (_req, res) => res.type('text/csv').send('a,b\n'),
    gate: (_req, _res, next) => next()
  };
  const observe = (_req: Request, res: Response, next: NextFunction) => {
    harness.observed.push({
      locals: Reflect.ownKeys(res.locals).map(String),
      finishListeners: res.listenerCount('finish')
    });
    next();
  };
  const validated = options.validated ?? true;
  const wrap =
    (operationId: string, raw = false) =>
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!validated) {
          if (raw) await harness.rawHandler(req, res);
          else res.send(await harness.handler(req));
        } else if (raw) {
          await validation.runOpenApiRawOperation(req, res, () =>
            harness.rawHandler(req, res)
          );
        } else {
          await validation.runOpenApiOperation(req, res, () =>
            harness.handler(req)
          );
        }
      } catch (error) {
        next(error);
      }
      void operationId;
    };
  const first = (operationId: string) =>
    validated
      ? validation.openApiOperation(operationId)
      : (_req: Request, _res: Response, next: NextFunction) => next();
  app.get(
    '/things/:id/csv',
    first('getThingCsv'),
    observe,
    wrap('getThingCsv', true)
  );
  app.get(
    '/things/:id',
    first('getThing'),
    observe,
    (req, res, next) => harness.gate(req, res, next),
    wrap('getThing')
  );
  app.put(
    '/things/:id',
    first('putThing'),
    observe,
    (req, res, next) => harness.gate(req, res, next),
    wrap('putThing')
  );
  app.patch(
    '/things/:id',
    first('patchThing'),
    observe,
    (req, res, next) => harness.gate(req, res, next),
    wrap('patchThing')
  );
  app.use(customErrorMiddleware());
  return harness;
}

type Served = {
  status: number;
  body: Buffer;
  contentType: string | null;
  contentLength: string | null;
  etag: string | null;
};

async function withServer<T>(
  apps: Express[],
  run: (urls: string[]) => Promise<T>
): Promise<T> {
  // On 127.0.0.1, the address the tests call: a server on the IPv6 wildcard
  // can share its port with another process bound to 127.0.0.1, which then
  // takes the requests.
  const servers = apps.map((app) =>
    http.createServer(app).listen(0, '127.0.0.1')
  );
  try {
    await Promise.all(servers.map((server) => once(server, 'listening')));
    return await run(
      servers.map(
        (server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      )
    );
  } finally {
    await Promise.all(
      servers.map(
        (server) => new Promise((resolve) => server.close(() => resolve(null)))
      )
    );
  }
}

/**
 * One request on its own connection. (A pooled keep-alive client can reuse a
 * socket to a closed server whose port a later test server got.)
 */
function call(
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {}
): Promise<Served> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      url,
      { method: init.method ?? 'GET', headers: init.headers, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        const header = (name: string) => {
          const value = response.headers[name];
          return value === undefined ? null : String(value);
        };
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks),
            contentType: header('content-type'),
            contentLength: header('content-length'),
            etag: header('etag')
          })
        );
      }
    );
    request.on('error', reject);
    request.end(init.body);
  });
}

/** Lets the synchronous `finish` listener run before assertions. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

const NO_DRIFT = { logs: [], emf: [], sentry: [] };

/** Warnings, EMF and Sentry; the one-time info line is not drift. */
function driftReported(recorded: Recorded) {
  return { logs: recorded.logs, emf: recorded.emf, sentry: recorded.sentry };
}

function everythingReported(recorded: Recorded): string {
  return JSON.stringify(recorded);
}

class ThingClass {
  constructor(
    readonly id: number,
    readonly created_at: Date
  ) {}
}

describe('OpenAPI validation runtime', () => {
  describe('responses are unchanged', () => {
    const values: [string, () => unknown][] = [
      ['an object with Dates', () => ({ id: 1, created_at: new Date(0) })],
      ['an invalid object', () => ({ id: 'x', extra: [1, { a: null }] })],
      ['an array', () => [{ id: 1 }, 2, 'three', null]],
      ['an empty array', () => []],
      ['unicode and markup', () => ({ name: '<b>&</b>   ü 🎉' })],
      [
        'a null-prototype object',
        () => Object.assign(Object.create(null), { id: 1 })
      ],
      ['a class instance', () => new ThingClass(1, new Date(0))],
      ['an object with toJSON', () => ({ toJSON: () => ({ id: 3 }) })],
      ['a string', () => 'plain text'],
      ['a number', () => 42],
      ['a status-like number', () => 404],
      ['zero', () => 0],
      ['true', () => true],
      ['false', () => false],
      ['null', () => null],
      ['undefined', () => undefined],
      ['a Buffer', () => Buffer.from('bytes')],
      ['a Date', () => new Date(0)],
      [
        'a BigInt inside an object (fails the same way)',
        () => ({ n: BigInt(1) })
      ]
    ];

    it.each(values)('for %s', async (_name, value) => {
      const plain = createHarness({ validated: false });
      const checked = createHarness();
      plain.handler = value;
      checked.handler = value;
      await withServer([plain.app, checked.app], async ([a, b]) => {
        for (const path of ['/things/1', '/things/x?page=0&fresh=maybe']) {
          const expected = await call(`${a}${path}`);
          const actual = await call(`${b}${path}`);
          expect(actual).toEqual(expected);
        }
      });
    });

    it.each([
      ['json spaces', (app: Express) => app.set('json spaces', 2)],
      [
        'json replacer',
        (app: Express) =>
          app.set('json replacer', (key: string, value: unknown) =>
            key === 'name' ? undefined : value
          )
      ],
      ['json escape', (app: Express) => app.set('json escape', true)]
    ])('with the app setting %s', async (_name, configure) => {
      const plain = createHarness({ validated: false, configure });
      const checked = createHarness({ configure });
      const value = () => ({ id: 1, name: '<x>&', created_at: new Date(0) });
      plain.handler = value;
      checked.handler = value;
      await withServer([plain.app, checked.app], async ([a, b]) => {
        expect(await call(`${b}/things/1`)).toEqual(
          await call(`${a}/things/1`)
        );
      });
    });

    it('for arbitrary JSON values and Dates, including conditional GETs', async () => {
      const plain = createHarness({ validated: false });
      const checked = createHarness();
      let current: unknown = null;
      plain.handler = () => current;
      checked.handler = () => current;
      await withServer([plain.app, checked.app], async ([a, b]) => {
        await fc.assert(
          fc.asyncProperty(
            fc.oneof(
              fc.jsonValue(),
              fc.record({
                id: fc.integer(),
                created_at: fc.date({ noInvalidDate: true }),
                labels: fc.dictionary(fc.string(), fc.integer())
              })
            ),
            async (value) => {
              current = value;
              const expected = await call(`${a}/things/1`);
              const actual = await call(`${b}/things/1`);
              expect(actual).toEqual(expected);
              if (expected.etag) {
                const headers = { 'If-None-Match': expected.etag };
                expect(await call(`${b}/things/1`, { headers })).toEqual(
                  await call(`${a}/things/1`, { headers })
                );
              }
            }
          ),
          { numRuns: 60 }
        );
      });
    });

    it('for HEAD requests', async () => {
      const plain = createHarness({ validated: false });
      const checked = createHarness();
      await withServer([plain.app, checked.app], async ([a, b]) => {
        expect(await call(`${b}/things/1`, { method: 'HEAD' })).toEqual(
          await call(`${a}/things/1`, { method: 'HEAD' })
        );
      });
    });

    it('for invalid requests and errors', async () => {
      const plain = createHarness({ validated: false });
      const checked = createHarness();
      for (const harness of [plain, checked]) {
        harness.handler = (req) => {
          if (req.params.id === 'x') throw new BadRequestException('bad id');
          if (req.params.id === 'boom') throw new Error('boom');
          return { id: Number(req.params.id), created_at: new Date(0) };
        };
      }
      await withServer([plain.app, checked.app], async ([a, b]) => {
        for (const path of ['/things/x', '/things/boom', '/things/2?page=-1']) {
          expect(await call(`${b}${path}`)).toEqual(await call(`${a}${path}`));
        }
        const put = {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 1 })
        };
        expect(await call(`${b}/things/1`, put)).toEqual(
          await call(`${a}/things/1`, put)
        );
      });
    });

    it('for raw responses', async () => {
      const plain = createHarness({ validated: false });
      const checked = createHarness();
      await withServer([plain.app, checked.app], async ([a, b]) => {
        expect(await call(`${b}/things/x/csv`)).toEqual(
          await call(`${a}/things/x/csv`)
        );
      });
    });
  });

  it('never changes req', async () => {
    const harness = createHarness();
    const seen: unknown[] = [];
    harness.handler = (req) => {
      seen.push(
        structuredClone({
          params: req.params,
          query: req.query,
          body: req.body
        })
      );
      return { id: 1, created_at: new Date(0) };
    };
    await withServer([harness.app], async ([url]) => {
      await call(`${url}/things/7?page=2&fresh=true&extra=${SECRET}`);
      await call(`${url}/things/7`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'n', nested: { a: [1] } })
      });
    });
    expect(seen).toEqual([
      {
        params: { id: '7' },
        query: { page: '2', fresh: 'true', extra: SECRET },
        body: {}
      },
      {
        params: { id: '7' },
        query: {},
        body: { name: 'n', nested: { a: [1] } }
      }
    ]);
  });

  describe('when off', () => {
    it('validates nothing, not even the first response, and attaches nothing', async () => {
      const harness = createHarness({ mode: 'off', sampleRate: 1 });
      const plain = createHarness({ validated: false });
      harness.handler = () => ({ id: 'not an integer' });
      await withServer([harness.app, plain.app], async ([url, baseline]) => {
        await call(`${url}/things/x?page=0`);
        await call(`${url}/things/1`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: '{}'
        });
        await call(`${url}/things/1/csv`);
        await call(`${baseline}/things/1`);
      });
      await settle();
      expect(harness.loadValidators).not.toHaveBeenCalled();
      expect(harness.recorded).toEqual({
        logs: [],
        info: [],
        emf: [],
        sentry: []
      });
      expect(harness.observed.map((entry) => entry.locals)).toEqual([
        [],
        [],
        []
      ]);
      expect(harness.observed.map((entry) => entry.finishListeners)).toEqual([
        plain.observed[0].finishListeners,
        plain.observed[0].finishListeners,
        plain.observed[0].finishListeners
      ]);
    });
  });

  describe('in log mode', () => {
    it('reports an invalid request that succeeds as drift, without values', async () => {
      const harness = createHarness();
      await withServer([harness.app], async ([url]) => {
        await call(`${url}/things/${SECRET}?page=${SECRET}`);
      });
      await settle();
      const { recorded } = harness;
      expect(recorded.sentry).toHaveLength(1);
      expect(recorded.sentry[0].fingerprint).toEqual([
        'getThing',
        'request',
        'request_invalid_accepted',
        'type',
        '/id'
      ]);
      expect(recorded.sentry[0].context).toMatchObject({
        location: 'path',
        instancePath: '/id',
        keyword: 'type',
        route: '/things/{id}',
        status: 200
      });
      expect(recorded.emf.map((line) => JSON.parse(line))).toEqual([
        expect.objectContaining({
          Direction: 'request',
          Outcome: 'request_invalid_accepted',
          OperationId: 'getThing',
          Location: 'path',
          Path: '/id',
          Keyword: 'type',
          OpenApiContractDrift: 1
        })
      ]);
      expect(everythingReported(recorded)).not.toContain(SECRET);
    });

    it('converts query and path strings before validating', async () => {
      const harness = createHarness();
      await withServer([harness.app], async ([url]) => {
        await call(`${url}/things/12?page=3&fresh=false`);
      });
      await settle();
      expect(harness.recorded.emf).toEqual([]);
      expect(harness.recorded.sentry).toEqual([]);
    });

    it('treats invalid input that crashes the handler as drift', async () => {
      const harness = createHarness();
      harness.handler = () => {
        throw new Error(SECRET);
      };
      await withServer([harness.app], async ([url]) => {
        expect((await call(`${url}/things/1?page=0`)).status).toBe(500);
      });
      await settle();
      expect(harness.recorded.sentry.map((s) => s.fingerprint[2])).toEqual([
        'request_invalid_server_error'
      ]);
      expect(everythingReported(harness.recorded)).not.toContain(SECRET);
    });

    it('logs junk traffic rejected by both, without Sentry or a counter', async () => {
      const harness = createHarness();
      harness.handler = () => {
        throw new BadRequestException('nope');
      };
      await withServer([harness.app], async ([url]) => {
        await call(`${url}/things/x`);
      });
      await settle();
      expect(harness.recorded.sentry).toEqual([]);
      expect(harness.recorded.emf).toEqual([]);
      expect(harness.recorded.logs.map((log) => log.fields.outcome)).toEqual([
        'request_invalid_rejected'
      ]);
    });

    describe('reviewed leniencies', () => {
      const reviewedLeniencies = reviewedLeniencyKeys([
        {
          operationId: 'getThing',
          location: 'query',
          path: '/page',
          keyword: 'minimum',
          reason: 'the handler reads a page below 1 as page 1'
        }
      ]);

      async function getWith(
        query: string,
        reviewed: ReadonlySet<string> = reviewedLeniencies
      ): Promise<Recorded> {
        const harness = createHarness({ reviewedLeniencies: reviewed });
        await withServer([harness.app], async ([url]) => {
          expect((await call(`${url}/things/1?${query}`)).status).toBe(200);
        });
        await settle();
        return harness.recorded;
      }

      it('counts a request whose only error is reviewed, without Sentry', async () => {
        const recorded = await getWith('page=0');
        expect(recorded.sentry).toEqual([]);
        expect(recorded.emf.map((line) => JSON.parse(line))).toEqual([
          expect.objectContaining({
            Direction: 'request',
            Outcome: 'request_invalid_accepted_reviewed',
            OperationId: 'getThing',
            Location: 'query',
            Path: '/page',
            Keyword: 'minimum'
          })
        ]);
        expect(recorded.logs.map((log) => log.fields.outcome)).toEqual([
          'request_invalid_accepted_reviewed'
        ]);
      });

      it('counts a request with two reviewed errors once, by its first', async () => {
        const bothReviewed = reviewedLeniencyKeys([
          {
            operationId: 'getThing',
            location: 'query',
            path: '/page',
            keyword: 'minimum',
            reason: 'the handler reads a page below 1 as page 1'
          },
          {
            operationId: 'getThing',
            location: 'query',
            path: '/fresh',
            keyword: 'type',
            reason: 'the handler reads anything but true as false'
          }
        ]);
        const recorded = await getWith(`page=0&fresh=${SECRET}`, bothReviewed);
        expect(recorded.sentry).toEqual([]);
        expect(recorded.emf.map((line) => JSON.parse(line))).toEqual([
          expect.objectContaining({
            Outcome: 'request_invalid_accepted_reviewed',
            Path: '/page',
            Keyword: 'minimum'
          })
        ]);
        expect(everythingReported(recorded)).not.toContain(SECRET);
      });

      it('reports the first error that is not reviewed', async () => {
        const recorded = await getWith(`page=0&fresh=${SECRET}`);
        expect(recorded.sentry.map((s) => s.fingerprint)).toEqual([
          ['getThing', 'request', 'request_invalid_accepted', 'type', '/fresh']
        ]);
        expect(everythingReported(recorded)).not.toContain(SECRET);
      });

      it('keeps another keyword on the same parameter as drift', async () => {
        const recorded = await getWith('page=abc');
        expect(recorded.sentry.map((s) => s.fingerprint)).toEqual([
          ['getThing', 'request', 'request_invalid_accepted', 'type', '/page']
        ]);
      });
    });

    describe('valid requests rejected with 400', () => {
      const putBody = {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'ok', items: [{ code: SECRET }] })
      };

      async function rejectWith(error: () => never) {
        const harness = createHarness();
        harness.handler = () => error();
        await withServer([harness.app], async ([url]) => {
          expect((await call(`${url}/things/1`, putBody)).status).toBe(400);
        });
        await settle();
        return harness.recorded;
      }

      it('reports a Joi rule the spec could express as possible drift', async () => {
        const recorded = await rejectWith(
          () =>
            getValidatedByJoiOrThrow(
              { items: [{ code: SECRET }] },
              Joi.object({
                items: Joi.array().items(
                  Joi.object({ code: Joi.string().max(3) })
                )
              })
            ) as never
        );
        expect(recorded.sentry.map((s) => s.fingerprint)).toEqual([
          [
            'putThing',
            'request',
            'request_valid_rejected',
            'string.max',
            'items.*.code'
          ]
        ]);
        expect(recorded.emf.map((line) => JSON.parse(line).JoiType)).toEqual([
          'string.max'
        ]);
        expect(everythingReported(recorded)).not.toContain(SECRET);
      });

      it.each([
        [
          'object.xor',
          Joi.object({ a: Joi.string(), b: Joi.string() }).xor('a', 'b'),
          { a: SECRET, b: SECRET }
        ],
        [
          'object.missing',
          Joi.object({ a: Joi.string(), b: Joi.string() }).or('a', 'b'),
          {}
        ],
        [
          'custom',
          Joi.object({
            a: Joi.string().custom((_value, helpers) =>
              helpers.message({ custom: 'no' })
            )
          }),
          { a: SECRET }
        ]
      ])('logs a %s rejection without Sentry', async (type, schema, input) => {
        const recorded = await rejectWith(
          () =>
            getValidatedByJoiOrThrow(input, schema as Joi.ObjectSchema) as never
        );
        expect(recorded.sentry).toEqual([]);
        expect(recorded.emf).toEqual([]);
        expect(recorded.logs).toEqual([
          {
            event: 'openapi_contract_mismatch',
            fields: expect.objectContaining({
              outcome: 'request_valid_rejected_permanent',
              joiType: type
            })
          }
        ]);
        expect(everythingReported(recorded)).not.toContain(SECRET);
      });

      it('logs a refused unknown query key without Sentry when no body was sent', async () => {
        const harness = createHarness();
        harness.handler = (req) =>
          getValidatedByJoiOrThrow(
            req.query,
            Joi.object({ page: Joi.number() })
          ) as never;
        await withServer([harness.app], async ([url]) => {
          expect((await call(`${url}/things/1?${SECRET}=1`)).status).toBe(400);
        });
        await settle();
        expect(harness.recorded.sentry).toEqual([]);
        expect(harness.recorded.emf).toEqual([]);
        expect(harness.recorded.logs.map((log) => log.fields)).toEqual([
          expect.objectContaining({
            outcome: 'request_valid_rejected_permanent',
            joiType: 'object.unknown',
            joiPath: '<key>'
          })
        ]);
        expect(everythingReported(harness.recorded)).not.toContain(SECRET);
      });

      it('still reports an unknown key as drift when a body was sent', async () => {
        const recorded = await rejectWith(
          () =>
            getValidatedByJoiOrThrow(
              { name: 'ok', [SECRET]: 1 },
              Joi.object({ name: Joi.string() })
            ) as never
        );
        expect(recorded.sentry.map((s) => s.fingerprint)).toEqual([
          [
            'putThing',
            'request',
            'request_valid_rejected',
            'object.unknown',
            '<key>'
          ]
        ]);
        expect(everythingReported(recorded)).not.toContain(SECRET);
      });

      it('reports an unknown body key as drift on an operation whose spec has no body', async () => {
        const harness = createHarness();
        harness.handler = (req) =>
          getValidatedByJoiOrThrow(
            req.body,
            Joi.object({ name: Joi.string() })
          ) as never;
        const body = JSON.stringify({ name: 'ok', [SECRET]: 1 });
        await withServer([harness.app], async ([url]) => {
          const answer = await call(`${url}/things/1`, {
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(body))
            },
            body
          });
          expect(answer.status).toBe(400);
        });
        await settle();
        expect(harness.recorded.sentry.map((s) => s.fingerprint)).toEqual([
          [
            'getThing',
            'request',
            'request_valid_rejected',
            'object.unknown',
            '<key>'
          ]
        ]);
        expect(everythingReported(harness.recorded)).not.toContain(SECRET);
      });

      it('logs a refused unknown query key without Sentry on an operation whose spec has an optional body', async () => {
        const harness = createHarness();
        harness.handler = (req) =>
          getValidatedByJoiOrThrow(
            req.query,
            Joi.object({ page: Joi.number() })
          ) as never;
        await withServer([harness.app], async ([url]) => {
          const answer = await call(`${url}/things/1?${SECRET}=1`, {
            method: 'PATCH'
          });
          expect(answer.status).toBe(400);
        });
        await settle();
        expect(harness.recorded.sentry).toEqual([]);
        expect(harness.recorded.emf).toEqual([]);
        expect(harness.recorded.logs.map((log) => log.fields)).toEqual([
          expect.objectContaining({
            operationId: 'patchThing',
            outcome: 'request_valid_rejected_permanent',
            joiType: 'object.unknown',
            joiPath: '<key>'
          })
        ]);
        expect(everythingReported(harness.recorded)).not.toContain(SECRET);
      });

      it('logs a business-rule 400 without Sentry', async () => {
        const recorded = await rejectWith(() => {
          throw new BadRequestException(`You can't do that ${SECRET}`);
        });
        expect(recorded.sentry).toEqual([]);
        expect(recorded.logs.map((log) => log.fields.outcome)).toEqual([
          'request_valid_rejected_business'
        ]);
        expect(everythingReported(recorded)).not.toContain(SECRET);
      });

      it('ignores Joi rejections of other kinds of status', async () => {
        const harness = createHarness();
        harness.handler = () => {
          throw new UnauthorisedException('no');
        };
        await withServer([harness.app], async ([url]) => {
          await call(`${url}/things/1`, putBody);
        });
        await settle();
        expect(driftReported(harness.recorded)).toEqual(NO_DRIFT);
      });
    });

    it('checks a 401 from auth against the documented status codes', async () => {
      const harness = createHarness();
      harness.gate = (_req, res) => {
        res.status(401).send('Unauthorized');
      };
      await withServer([harness.app], async ([url]) => {
        await call(`${url}/things/1`);
        await call(`${url}/things/1`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: '{"name":"n"}'
        });
      });
      await settle();
      // getThing does not document 401; putThing does.
      expect(harness.recorded.logs).toEqual([
        {
          event: 'openapi_undocumented_status',
          fields: {
            operationId: 'getThing',
            method: 'GET',
            route: '/things/{id}',
            status: 401
          }
        }
      ]);
      expect(harness.recorded.sentry).toEqual([]);
    });

    it('lets Date fields pass response validation', async () => {
      const harness = createHarness();
      harness.handler = () => ({
        id: 1,
        created_at: new Date('2026-12-08T10:00:00Z')
      });
      await withServer([harness.app], async ([url]) => {
        await call(`${url}/things/1`);
      });
      await settle();
      expect(driftReported(harness.recorded)).toEqual(NO_DRIFT);
    });

    it('reports every distinct response mismatch, keys normalized and no values', async () => {
      const harness = createHarness();
      harness.handler = () => ({
        id: SECRET,
        created_at: SECRET,
        tags: [1, 2, SECRET],
        labels: { [SECRET]: SECRET }
      });
      await withServer([harness.app], async ([url]) => {
        await call(`${url}/things/1`);
      });
      await settle();
      expect(
        harness.recorded.sentry.map((s) => s.fingerprint.slice(2))
      ).toEqual([
        ['response_mismatch', 'type', '/id'],
        ['response_mismatch', 'format', '/created_at'],
        ['response_mismatch', 'type', '/tags/*'],
        ['response_mismatch', 'type', '/labels/<key>']
      ]);
      expect(everythingReported(harness.recorded)).not.toContain(SECRET);
    });

    it('validates the first response per operation even at sample rate 0', async () => {
      const harness = createHarness({ sampleRate: 0 });
      harness.handler = () => ({ id: 'bad', created_at: new Date(0) });
      await withServer([harness.app], async ([url]) => {
        await call(`${url}/things/1`);
        await call(`${url}/things/1`);
      });
      await settle();
      expect(harness.recorded.emf).toHaveLength(1);
    });

    it('samples later responses at the configured rate', async () => {
      const draws = [0.5, 0.05];
      const harness = createHarness({
        sampleRate: 0.1,
        random: () => draws.shift() ?? 1
      });
      harness.handler = () => ({ id: 'bad', created_at: new Date(0) });
      await withServer([harness.app], async ([url]) => {
        for (let i = 0; i < 3; i++) await call(`${url}/things/1`);
      });
      await settle();
      // First (always), then 0.5 (skipped), then 0.05 (sampled).
      expect(harness.recorded.emf).toHaveLength(2);
    });

    it('skips and counts responses over the size cap', async () => {
      const harness = createHarness({ maxValidatedResponseLength: 50 });
      harness.handler = () => ({ id: 'bad', name: 'x'.repeat(100) });
      await withServer([harness.app], async ([url]) => {
        await call(`${url}/things/1`);
        await call(`${url}/things/1`);
      });
      await settle();
      expect(harness.recorded.sentry).toEqual([]);
      expect(harness.recorded.emf.map((line) => JSON.parse(line))).toEqual([
        expect.objectContaining({
          Outcome: 'skipped_size',
          Direction: 'response'
        }),
        expect.objectContaining({
          Outcome: 'skipped_size',
          Direction: 'response'
        })
      ]);
      expect(harness.recorded.logs).toHaveLength(1);
    });

    it('samples oversized responses like any other after the first', async () => {
      const harness = createHarness({
        maxValidatedResponseLength: 50,
        sampleRate: 0
      });
      harness.handler = () => ({ id: 'bad', name: 'x'.repeat(100) });
      await withServer([harness.app], async ([url]) => {
        for (let i = 0; i < 3; i++) await call(`${url}/things/1`);
      });
      await settle();
      expect(
        harness.recorded.emf.map((line) => JSON.parse(line).Outcome)
      ).toEqual(['skipped_size']);
    });

    it('counts every occurrence but logs the details once per window', async () => {
      const harness = createHarness();
      await withServer([harness.app], async ([url]) => {
        for (let i = 0; i < 3; i++) await call(`${url}/things/x`);
      });
      await settle();
      expect(harness.recorded.emf).toHaveLength(3);
      expect(harness.recorded.sentry).toHaveLength(1);
      expect(harness.recorded.logs).toHaveLength(1);
    });

    it('validates request bodies, and skips an absent optional body', async () => {
      const harness = createHarness();
      await withServer([harness.app], async ([url]) => {
        await call(`${url}/things/1`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: SECRET.repeat(10) })
        });
      });
      await settle();
      expect(harness.recorded.sentry.map((s) => s.fingerprint)).toEqual([
        [
          'putThing',
          'request',
          'request_invalid_accepted',
          'maxLength',
          '/name'
        ]
      ]);
      expect(everythingReported(harness.recorded)).not.toContain(SECRET);
    });

    it('validates raw operations’ requests only', async () => {
      const harness = createHarness();
      await withServer([harness.app], async ([url]) => {
        await call(`${url}/things/x/csv`);
      });
      await settle();
      expect(harness.recorded.sentry.map((s) => s.fingerprint[2])).toEqual([
        'request_invalid_accepted'
      ]);
    });

    it('never fails a request when the validators cannot load', async () => {
      const harness = createHarness({
        loadValidators: () => {
          throw new Error(SECRET);
        }
      });
      await withServer([harness.app], async ([url]) => {
        const served = await call(`${url}/things/x`);
        expect(served.status).toBe(200);
        await call(`${url}/things/x`);
      });
      await settle();
      expect(harness.loadValidators).toHaveBeenCalledTimes(1);
      expect(harness.recorded.logs).toEqual([
        {
          event: 'openapi_validators_unavailable',
          fields: { error: 'Error' }
        }
      ]);
      expect(harness.recorded.info).toEqual([]);
      expect(everythingReported(harness.recorded)).not.toContain(SECRET);
    });

    it('serves exactly like off when the validator modules are missing, and says so once', async () => {
      const missing = createHarness({
        loadValidators: () =>
          openOpenApiValidators(
            path.join(__dirname, 'missing-openapi-validators-for-test'),
            build.contracts
          ),
        // Would report skipped_size for every 200 if anything were attached.
        maxValidatedResponseLength: 1
      });
      const plain = createHarness({ validated: false });
      // An undocumented 401, which would otherwise be reported.
      const gate = (req: Request, res: Response, next: NextFunction) => {
        if (req.query.deny) res.status(401).send('Unauthorized');
        else next();
      };
      missing.gate = gate;
      plain.gate = gate;
      const paths = [
        '/things/1',
        '/things/x',
        '/things/1?page=oops',
        '/things/1?deny=1'
      ];
      await withServer([missing.app, plain.app], async ([url, baseline]) => {
        for (const path of paths) {
          expect(await call(`${url}${path}`)).toEqual(
            await call(`${baseline}${path}`)
          );
        }
      });
      await settle();
      expect(missing.observed).toEqual(plain.observed);
      expect(missing.loadValidators).toHaveBeenCalledTimes(1);
      expect(missing.recorded.logs).toEqual([
        {
          event: 'openapi_validators_unavailable',
          fields: { error: 'Error', code: 'ENOENT' }
        }
      ]);
      expect(missing.recorded.emf).toEqual([]);
      expect(missing.recorded.sentry).toEqual([]);
    });

    it('says once per container that the validators loaded, with their counts', async () => {
      const harness = createHarness();
      await withServer([harness.app], async ([url]) => {
        await call(`${url}/things/1`);
        await call(`${url}/things/2`);
      });
      await settle();
      expect(harness.recorded.info).toEqual([
        {
          event: 'openapi_validators_loaded',
          fields: {
            operations: Object.keys(build.contracts).length,
            requestValidators: 6,
            responseValidators: 3
          }
        }
      ]);
    });

    it('loads each operation’s modules on first use, once per container', async () => {
      const validators = inMemoryValidators();
      const harness = createHarness({ loadValidators: () => validators });
      await withServer([harness.app], async ([url]) => {
        await call(`${url}/things/1`);
        await call(`${url}/things/2`);
        await call(`${url}/things/3/csv`);
      });
      await settle();
      expect(validators.load.mock.calls).toEqual([
        ['request', 'getThing'],
        ['response', 'getThing'],
        ['request', 'getThingCsv']
      ]);
      expect(driftReported(harness.recorded)).toEqual(NO_DRIFT);
    });

    it('serves an operation whose module cannot load unvalidated, says so once, and validates the rest', async () => {
      const harness = createHarness({
        loadValidators: () =>
          inMemoryValidators({
            'request:getThing': () => {
              throw new Error(SECRET);
            }
          })
      });
      const plain = createHarness({ validated: false });
      await withServer([harness.app, plain.app], async ([url, baseline]) => {
        for (const path of ['/things/x', '/things/y', '/things/x/csv']) {
          expect(await call(`${url}${path}`)).toEqual(
            await call(`${baseline}${path}`)
          );
        }
      });
      await settle();
      expect(
        harness.recorded.logs.map((log) =>
          log.event === 'openapi_validation_internal_error'
            ? log.fields
            : log.fields.operationId
        )
      ).toEqual([{ stage: 'load_request', error: 'Error' }, 'getThingCsv']);
      expect(everythingReported(harness.recorded)).not.toContain(SECRET);
    });

    describe('unlisted response keys', () => {
      const withUnlistedKeys = () => ({
        id: 1,
        created_at: new Date(0),
        extra: SECRET,
        [SECRET]: SECRET,
        owner: { handle: SECRET, level: SECRET, nested: { deep: SECRET } },
        labels: { [SECRET]: 1, other: 2 },
        tags: [SECRET]
      });
      const unlistedLines = (recorded: Recorded) =>
        recorded.logs.filter(
          (log) => log.event === 'openapi_unlisted_response_keys'
        );
      const sorted = (paths: string[]) =>
        [...paths].sort((a, b) => a.localeCompare(b));

      it('logs keys the spec does not list, with paths only, and no EMF or Sentry', async () => {
        const harness = createHarness();
        harness.handler = withUnlistedKeys;
        await withServer([harness.app], async ([url]) => {
          expect((await call(`${url}/things/1`)).status).toBe(200);
        });
        await settle();
        expect(harness.recorded.logs).toEqual([
          {
            event: 'openapi_unlisted_response_keys',
            fields: {
              operationId: 'getThing',
              method: 'GET',
              route: '/things/{id}',
              status: 200,
              paths: sorted([
                '/extra',
                '/<key>',
                '/owner/level',
                '/owner/nested'
              ])
            }
          }
        ]);
        expect(harness.recorded.emf).toEqual([]);
        expect(harness.recorded.sentry).toEqual([]);
        expect(everythingReported(harness.recorded)).not.toContain(SECRET);
      });

      it('sends the same bytes and headers as without the check', async () => {
        const plain = createHarness({ validated: false });
        const checked = createHarness();
        plain.handler = withUnlistedKeys;
        checked.handler = withUnlistedKeys;
        await withServer([plain.app, checked.app], async ([a, b]) => {
          for (const path of ['/things/1', '/things/1?page=0']) {
            const expected = await call(`${a}${path}`);
            expect(await call(`${b}${path}`)).toEqual(expected);
            expect(expected.body.toString()).toContain(SECRET);
          }
        });
        await settle();
        expect(unlistedLines(checked.recorded)).toHaveLength(1);
      });

      it('walks a response that fails the spec too', async () => {
        const harness = createHarness();
        harness.handler = () => ({ ...withUnlistedKeys(), id: SECRET });
        await withServer([harness.app], async ([url]) => {
          await call(`${url}/things/1`);
        });
        await settle();
        expect(
          harness.recorded.sentry.map((s) => s.fingerprint.slice(2))
        ).toEqual([['response_mismatch', 'type', '/id']]);
        expect(
          unlistedLines(harness.recorded).map((log) => log.fields.paths)
        ).toEqual([
          sorted(['/extra', '/<key>', '/owner/level', '/owner/nested'])
        ]);
        expect(everythingReported(harness.recorded)).not.toContain(SECRET);
      });

      it('logs the same keys once per window', async () => {
        const harness = createHarness();
        harness.handler = withUnlistedKeys;
        await withServer([harness.app], async ([url]) => {
          for (let i = 0; i < 3; i++) await call(`${url}/things/1`);
        });
        await settle();
        expect(unlistedLines(harness.recorded)).toHaveLength(1);
      });

      it('does not walk a response that is not sampled', async () => {
        const harness = createHarness({ sampleRate: 0 });
        let body: () => unknown = () => ({ id: 1, created_at: new Date(0) });
        harness.handler = () => body();
        await withServer([harness.app], async ([url]) => {
          await call(`${url}/things/1`);
          body = withUnlistedKeys;
          await call(`${url}/things/1`);
        });
        await settle();
        expect(harness.recorded.logs).toEqual([]);
      });

      it('does not walk a response over the size cap', async () => {
        const harness = createHarness({ maxValidatedResponseLength: 50 });
        harness.handler = withUnlistedKeys;
        await withServer([harness.app], async ([url]) => {
          await call(`${url}/things/1`);
        });
        await settle();
        expect(harness.recorded.logs.map((log) => log.event)).toEqual([
          'openapi_contract_skipped'
        ]);
      });

      it('contains a walker that throws or returns junk, and keeps the spec check', async () => {
        const realModule = () =>
          evaluateModule(build.modules.getThing.response!, runtime);
        const throwing = () => {
          throw new TypeError(SECRET);
        };
        for (const k of [throwing, () => SECRET, () => [SECRET, 1]]) {
          const harness = createHarness({
            loadValidators: () =>
              inMemoryValidators({
                'response:getThing': () => ({ ...realModule(), k })
              })
          });
          const plain = createHarness({ validated: false });
          const value = () => ({ ...withUnlistedKeys(), id: SECRET });
          harness.handler = value;
          plain.handler = value;
          await withServer(
            [harness.app, plain.app],
            async ([url, baseline]) => {
              expect(await call(`${url}/things/1`)).toEqual(
                await call(`${baseline}/things/1`)
              );
            }
          );
          await settle();
          expect(
            harness.recorded.sentry.map((s) => s.fingerprint.slice(2))
          ).toEqual([['response_mismatch', 'type', '/id']]);
          expect(unlistedLines(harness.recorded)).toEqual([]);
          expect(
            harness.recorded.logs.filter(
              (log) => log.event === 'openapi_validation_internal_error'
            )
          ).toEqual(
            k === throwing
              ? [
                  {
                    event: 'openapi_validation_internal_error',
                    fields: { stage: 'unlisted_keys', error: 'TypeError' }
                  }
                ]
              : []
          );
          expect(everythingReported(harness.recorded)).not.toContain(SECRET);
        }
      });

      it('answers unchanged and logs one error record while the walker keeps throwing', async () => {
        const walks = jest.fn(() => {
          throw new TypeError(SECRET);
        });
        const harness = createHarness({
          loadValidators: () =>
            inMemoryValidators({
              'response:getThing': () => ({
                ...evaluateModule(build.modules.getThing.response!, runtime),
                k: walks
              })
            })
        });
        const plain = createHarness({ validated: false });
        harness.handler = withUnlistedKeys;
        plain.handler = withUnlistedKeys;
        await withServer([harness.app, plain.app], async ([url, baseline]) => {
          for (let i = 0; i < 5; i++) {
            expect(await call(`${url}/things/1`)).toEqual(
              await call(`${baseline}/things/1`)
            );
          }
        });
        await settle();
        expect(walks).toHaveBeenCalledTimes(5);
        expect(
          harness.recorded.logs.filter(
            (log) => log.event === 'openapi_validation_internal_error'
          )
        ).toEqual([
          {
            event: 'openapi_validation_internal_error',
            fields: { stage: 'unlisted_keys', error: 'TypeError' }
          }
        ]);
        expect(unlistedLines(harness.recorded)).toEqual([]);
        expect(everythingReported(harness.recorded)).not.toContain(SECRET);
      });

      it('stops only the walk while its switch is off, read on every response', async () => {
        let enabled = false;
        const walks = jest.fn();
        const harness = createHarness({
          unlistedKeysEnabled: () => enabled,
          loadValidators: () =>
            inMemoryValidators({
              'response:getThing': () => {
                const real = evaluateModule(
                  build.modules.getThing.response!,
                  runtime
                );
                return {
                  ...real,
                  k: (body: unknown) => {
                    walks();
                    return real.k!(body);
                  }
                };
              }
            })
        });
        const plain = createHarness({ validated: false });
        const value = () => ({ ...withUnlistedKeys(), id: SECRET });
        harness.handler = value;
        plain.handler = value;
        await withServer([harness.app, plain.app], async ([url, baseline]) => {
          expect(await call(`${url}/things/1`)).toEqual(
            await call(`${baseline}/things/1`)
          );
          await settle();
          expect(walks).not.toHaveBeenCalled();
          expect(unlistedLines(harness.recorded)).toEqual([]);
          expect(
            harness.recorded.emf.map((line) => JSON.parse(line).Outcome)
          ).toEqual(['response_mismatch']);
          enabled = true;
          expect(await call(`${url}/things/1`)).toEqual(
            await call(`${baseline}/things/1`)
          );
        });
        await settle();
        expect(walks).toHaveBeenCalledTimes(1);
        expect(unlistedLines(harness.recorded)).toHaveLength(1);
        expect(
          harness.recorded.emf.map((line) => JSON.parse(line).Outcome)
        ).toEqual(['response_mismatch', 'response_mismatch']);
        expect(everythingReported(harness.recorded)).not.toContain(SECRET);
      });
    });

    it('never fails a request when a validator throws', async () => {
      const throwing = (() => {
        throw new TypeError(SECRET);
      }) as unknown as OpenApiValidateFunction;
      const harness = createHarness({
        loadValidators: () =>
          inMemoryValidators({
            'request:getThing': () => ({ p: throwing }),
            'response:getThing': () => ({ r: throwing })
          })
      });
      const plain = createHarness({ validated: false });
      await withServer([harness.app, plain.app], async ([url, baseline]) => {
        expect(await call(`${url}/things/1`)).toEqual(
          await call(`${baseline}/things/1`)
        );
      });
      await settle();
      expect(harness.recorded.logs.map((log) => log.fields)).toEqual([
        { stage: 'request', error: 'TypeError' },
        { stage: 'response', error: 'TypeError' }
      ]);
      expect(everythingReported(harness.recorded)).not.toContain(SECRET);
    });
  });
});
