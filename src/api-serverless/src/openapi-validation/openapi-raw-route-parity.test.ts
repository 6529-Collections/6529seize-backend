const mockCacheStore = new Map<string, string>();

jest.mock('passport', () => {
  const instance = new (jest.requireActual('passport').Passport)();
  return {
    __esModule: true,
    default: instance,
    authenticate: instance.authenticate.bind(instance)
  };
});

jest.mock('@/redis', () => ({
  redisGet: jest.fn(async (key: string) => {
    const stored = mockCacheStore.get(key);
    return stored ? JSON.parse(stored) : null;
  }),
  redisSetJson: jest.fn(async (key: string, value: unknown) => {
    mockCacheStore.set(key, JSON.stringify(value));
  })
}));

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Request, type Response, type Router } from 'express';
import * as Joi from 'joi';
import { sign } from 'jsonwebtoken';
import passport from 'passport';
import { Strategy as AnonymousStrategy } from 'passport-anonymous';
import { ExtractJwt, Strategy as JwtStrategy } from 'passport-jwt';
import * as ts from 'typescript';
// Required as app.ts requires it: the package has no types here.
const compression = require('compression');
import { generateOpenApiRouteFiles } from '../../generate-openapi-routes';
import {
  buildOpenApiValidation,
  type ValidatedOperationSource
} from '../../generate-openapi-validators';
import {
  ACCESS_CONTROL_ALLOW_ORIGIN_HEADER,
  CONTENT_TYPE_HEADER,
  corsOptions,
  JSON_HEADER_VALUE
} from '@/api/api-constants';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { returnCSVResult } from '@/api/api-helpers';
import * as asyncRouterModule from '@/api/async.router';
import * as authModule from '@/api/auth/auth';
import {
  WAVE_LOGS_TIMEOUT_TTL,
  WaveLogsUnavailableException
} from '@/api/drops/wave-logs-timeout';
import { createOpenApiValidation } from '@/api/openapi-validation/openapi-validation';
import { OpenApiValidationReporter } from '@/api/openapi-validation/openapi-validation-reporter';
import type {
  OpenApiOperationValidators,
  OpenApiValidatorKind
} from '@/api/openapi-validation/openapi-validation.types';
import * as requestCacheModule from '@/api/request-cache';
import { getValidatedByJoiOrThrow } from '@/api/validation';
import { BadRequestException, NotFoundException } from '@/exceptions';
import * as timeModule from '@/time';

// For each pattern the raw response mode exists for, the same handler is
// served by a hand-written route (registered the way the real ones are) and by
// the route the generator emits for it, and every answer must match: status,
// every header in order, and the body bytes.

const JWT_SECRET = 'raw-route-parity-secret';
const HANDLERS_IMPORT = '@/api/raw-parity/raw-parity.handlers';

const ROWS = [
  { id: 1, name: 'Memes <1>' },
  { id: 2, name: 'Lab & co' }
];

/** As `nextgen.routes.ts` writes its allowlist answers. */
function endWithJson(res: Response, result: unknown) {
  res.setHeader(CONTENT_TYPE_HEADER, JSON_HEADER_VALUE);
  res.setHeader(
    ACCESS_CONTROL_ALLOW_ORIGIN_HEADER,
    corsOptions.origin as string
  );
  res.end(JSON.stringify(result));
}

const handlers = {
  /** JSON or CSV by query, with a legacy text 404 (gas, royalties, TDH metrics). */
  async handleReport(req: Request, res: Response) {
    if (req.params.kind !== 'memes') {
      return res.status(404).send('Not found');
    }
    if (req.query.fail) {
      throw new BadRequestException('Invalid report');
    }
    if (req.query.download) {
      return returnCSVResult('report_memes', ROWS, res);
    }
    if (req.query.big) {
      // Over compression's 1 kB threshold: sent gzipped.
      return res.json(
        Array.from({ length: 100 }, (_, id) => ({ id, name: 'x' }))
      );
    }
    if (req.query.after_send) {
      res.json(ROWS);
      throw new Error('Failed after sending');
    }
    return res.json(ROWS);
  },
  /** `res.end` JSON with a CORS header (nextgen proofs and allowlists). */
  async handleProof(req: Request, res: Response) {
    const root = req.params.root;
    if (root === 'bad') {
      return res.status(400).send({});
    }
    if (root === 'boom') {
      throw new Error('Database unavailable');
    }
    endWithJson(res, root === 'none' ? null : { id: 7 });
  },
  /** Status chosen by the handler, stringified JSON with CORS (rememes). */
  handleCheck(req: Request, res: Response) {
    if (req.body?.name === 'boom') {
      throw new Error('Validator unavailable');
    }
    const body = { valid: req.body?.name === 'ok' };
    res.setHeader(CONTENT_TYPE_HEADER, JSON_HEADER_VALUE);
    res.setHeader(
      ACCESS_CONTROL_ALLOW_ORIGIN_HEADER,
      corsOptions.origin as string
    );
    res
      .status(body.valid ? 200 : 400)
      .send(JSON.stringify(body))
      .end();
  },
  /** A header set before an error is thrown (`GET /waves/:id/logs`). */
  async handleLogs(req: Request, res: Response) {
    try {
      if (req.params.id === 'slow') {
        throw new WaveLogsUnavailableException();
      }
      if (req.params.id === 'gone') {
        throw new NotFoundException('Wave not found');
      }
      res.send([{ id: 1 }]);
    } catch (error) {
      if (error instanceof WaveLogsUnavailableException) {
        res.setHeader(
          'Retry-After',
          WAVE_LOGS_TIMEOUT_TTL.toSeconds().toString()
        );
      }
      throw error;
    }
  },
  /** `Set-Cookie` with a 201 (wallet auth session login and refresh). */
  async handleCreateSession(req: Request, res: Response) {
    const request = getValidatedByJoiOrThrow(
      req.body,
      Joi.object<{ address: string; client: string }>({
        address: Joi.string().required(),
        client: Joi.string().valid('web', 'native').required()
      })
    );
    if (request.client === 'native') {
      // A token that is not a string is not an ApiSession.
      res
        .status(201)
        .send({ token: request.address === 'bad' ? 7 : 'native-token' });
      return;
    }
    res.setHeader('Set-Cookie', [
      'session=abc; Path=/; HttpOnly; Secure; SameSite=Lax',
      'csrf=def; Path=/; Secure; SameSite=Strict'
    ]);
    res.status(201).send({ token: 'web-token' });
  },
  /** `Set-Cookie` with a 204 (wallet auth session logout). */
  async handleLogoutSession(req: Request, res: Response) {
    if (req.body?.client === 'native') {
      res.status(204).send();
      return;
    }
    res.setHeader(
      'Set-Cookie',
      'session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax'
    );
    res.status(204).send();
  }
};

function handWrittenRouter(): Router {
  const { needsAuthenticatedUser, maybeAuthenticatedUser } = authModule;
  const { cacheRequest } = requestCacheModule;
  const router = asyncRouterModule.asyncRouter();
  router.get(
    '/reports/:kind',
    needsAuthenticatedUser(),
    cacheRequest(),
    handlers.handleReport
  );
  router.get('/proofs/:root', needsAuthenticatedUser(), handlers.handleProof);
  router.post('/checks', handlers.handleCheck);
  router.get('/logs/:id', maybeAuthenticatedUser(), handlers.handleLogs);
  router.post('/sessions', handlers.handleCreateSession);
  router.post('/sessions/logout', handlers.handleLogoutSession);
  return router;
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown) => ({
  content: { 'application/json': { schema } }
});

function rawOperation(
  operationId: string,
  auth: 'none' | 'required' | 'optional',
  handler: keyof typeof handlers,
  responses: Record<string, unknown>,
  extra: { cache?: boolean; parameters?: unknown[]; requestBody?: unknown } = {}
) {
  const security = {
    none: [],
    required: [{ bearerAuth: [] }],
    optional: [{ bearerAuth: [] }, {}]
  }[auth];
  return {
    operationId,
    security,
    'x-6529-router': {
      enabled: true,
      auth,
      responseMode: 'raw',
      handler: { import: HANDLERS_IMPORT, name: handler },
      ...(extra.cache ? { cache: extra.cache } : {})
    },
    ...(extra.parameters ? { parameters: extra.parameters } : {}),
    ...(extra.requestBody ? { requestBody: extra.requestBody } : {}),
    responses
  };
}

const pathParameter = (name: string) => ({
  name,
  in: 'path',
  required: true,
  schema: { type: 'string' }
});

const document = {
  paths: {
    '/reports/{kind}': {
      get: rawOperation(
        'getReport',
        'required',
        'handleReport',
        {
          '200': {
            content: {
              'application/json': {
                schema: { type: 'array', items: ref('ApiReportRow') }
              },
              'text/csv': { schema: { type: 'string', format: 'binary' } }
            }
          },
          '400': {},
          '401': {},
          '404': {
            content: { 'text/html': { schema: { type: 'string' } } }
          },
          '500': {}
        },
        {
          cache: true,
          parameters: [
            pathParameter('kind'),
            { name: 'download', in: 'query', schema: { type: 'string' } },
            { name: 'fail', in: 'query', schema: { type: 'string' } },
            { name: 'after_send', in: 'query', schema: { type: 'string' } }
          ]
        }
      )
    },
    '/proofs/{root}': {
      get: rawOperation(
        'getProof',
        'required',
        'handleProof',
        { '200': json(ref('ApiProof')), '400': {}, '401': {}, '500': {} },
        { parameters: [pathParameter('root')] }
      )
    },
    '/checks': {
      post: rawOperation(
        'validateCheck',
        'none',
        'handleCheck',
        {
          '200': json(ref('ApiCheckResult')),
          '400': json(ref('ApiCheckResult')),
          '500': {}
        },
        { requestBody: json(ref('ApiCheckRequest')) }
      )
    },
    '/logs/{id}': {
      get: rawOperation(
        'getLogs',
        'optional',
        'handleLogs',
        {
          '200': json({ type: 'array', items: ref('ApiProof') }),
          '404': {},
          '503': {}
        },
        { parameters: [pathParameter('id')] }
      )
    },
    '/sessions': {
      post: rawOperation(
        'createSession',
        'none',
        'handleCreateSession',
        { '201': json(ref('ApiSession')), '400': {} },
        { requestBody: json(ref('ApiSessionRequest')) }
      )
    },
    '/sessions/logout': {
      post: rawOperation(
        'logoutSession',
        'none',
        'handleLogoutSession',
        { '204': {}, '400': {} },
        { requestBody: json(ref('ApiSessionRequest')) }
      )
    }
  },
  components: {
    schemas: {
      ApiReportRow: {
        type: 'object',
        required: ['id', 'name'],
        properties: { id: { type: 'integer' }, name: { type: 'string' } }
      },
      ApiProof: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'integer' } }
      },
      ApiCheckRequest: {
        type: 'object',
        properties: { name: { type: 'string' } }
      },
      ApiCheckResult: {
        type: 'object',
        required: ['valid'],
        properties: { valid: { type: 'boolean' } }
      },
      ApiSessionRequest: {
        type: 'object',
        properties: {
          address: { type: 'string' },
          client: { type: 'string' }
        }
      },
      ApiSession: {
        type: 'object',
        required: ['token'],
        properties: { token: { type: 'string' } }
      }
    }
  }
};

const build = buildOpenApiValidation(
  document,
  Object.entries(document.paths).flatMap(([openApiPath, item]) =>
    Object.entries(item).map(
      ([method, operation]): ValidatedOperationSource => ({
        operationId: operation.operationId,
        method,
        openApiPath,
        responseMode: 'raw',
        declaredRawResponse: true,
        operation
      })
    )
  )
);

/** Evaluates CommonJS code with a fixed set of modules it may require. */
function evaluate(code: string, modules: Record<string, unknown>): any {
  const module = { exports: {} as Record<string, unknown> };
  const requireModule = (id: string) => {
    if (!(id in modules)) throw new Error(`unexpected require ${id}`);
    return modules[id];
  };
  new Function('module', 'exports', 'require', code)(
    module,
    module.exports,
    requireModule
  );
  return module.exports;
}

const validatorRuntime = evaluate(build.runtimeCode, {});

type Recorded = { event: string; fields: Record<string, unknown> }[];

/** The router the generator emits for `document`, compiled and loaded. */
function generatedRouter(mode: 'off' | 'log', recorded: Recorded): Router {
  const routes = generateOpenApiRouteFiles(document as never).find(
    (file) => file.relativePath === 'openapi-generated.routes.ts'
  );
  if (!routes) throw new Error('routes file not generated');
  const validation = createOpenApiValidation({
    contracts: build.contracts,
    propertyNames: build.propertyNames,
    loadValidators: () => ({
      requestValidators: 0,
      responseValidators: 0,
      load: (kind: OpenApiValidatorKind, operationId: string) => {
        const code = build.modules[operationId]?.[kind];
        if (!code) throw new Error(`no ${kind} module for ${operationId}`);
        return evaluate(code, {
          './runtime': validatorRuntime
        }) as OpenApiOperationValidators;
      }
    }),
    reporter: new OpenApiValidationReporter({
      log: (event, fields) => recorded.push({ event, fields }),
      info: () => undefined,
      emf: () => undefined,
      sentry: () => undefined,
      now: () => 0
    }),
    settings: () => ({ mode, responseSampleRate: 1 }) as never
  });
  const compiled = ts.transpileModule(routes.content, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true
    }
  }).outputText;
  return evaluate(compiled, {
    '@/api/async.router': asyncRouterModule,
    '@/api/auth/auth': authModule,
    '@/api/request-cache': requestCacheModule,
    '@/time': timeModule,
    '@/api/openapi-validation/openapi-route-validation': validation,
    [HANDLERS_IMPORT]: handlers
  }).default;
}

type Answer =
  | { status: number; headers: string[]; body: string }
  | { error: string };

interface Call {
  method: 'GET' | 'POST';
  path: string;
  token?: boolean;
  body?: string;
}

/** Starts `router` under `/api` as the API mounts its routes. */
async function serve(router: Router): Promise<{
  call: (call: Call) => Promise<Answer>;
  close: () => Promise<void>;
}> {
  const app = express();
  app.use(compression());
  app.use(passport.initialize());
  app.use(express.json());
  app.use('/api', router);
  app.use(customErrorMiddleware());
  const server = http.createServer(app);
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  const token = sign({ sub: '0xabc' }, JWT_SECRET, { algorithm: 'HS256' });
  const call = ({ method, path, token: withToken, body }: Call) =>
    new Promise<Answer>((resolve) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path: `/api${path}`,
          agent: false,
          headers: {
            'accept-encoding': 'gzip',
            ...(withToken ? { authorization: `Bearer ${token}` } : {}),
            ...(body === undefined
              ? {}
              : {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(body)
                })
          }
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('error', (error) => resolve({ error: error.message }));
          response.on('end', () =>
            resolve({
              status: response.statusCode ?? 0,
              // Date is the only header that may differ between two runs.
              headers: response.rawHeaders.filter(
                (_value, index, all) =>
                  all[index - (index % 2)].toLowerCase() !== 'date'
              ),
              body: Buffer.concat(chunks).toString('latin1')
            })
          );
        }
      );
      request.on('error', (error) => resolve({ error: error.message }));
      request.end(body);
    });
  return {
    call,
    close: () => new Promise((resolve) => server.close(() => resolve()))
  };
}

function headerOf(answer: Answer, name: string): string | undefined {
  if (!('headers' in answer)) return undefined;
  const index = answer.headers.findIndex(
    (value, i) => i % 2 === 0 && value.toLowerCase() === name
  );
  return index < 0 ? undefined : answer.headers[index + 1];
}

async function waitForCacheEntries(count: number) {
  for (
    let attempt = 0;
    attempt < 100 && mockCacheStore.size < count;
    attempt++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Each call's answer, with the request cache empty at the start. */
async function answers(router: Router, calls: Call[]): Promise<Answer[]> {
  mockCacheStore.clear();
  const server = await serve(router);
  try {
    const result: Answer[] = [];
    for (const call of calls) {
      const size = mockCacheStore.size;
      const answer = await server.call(call);
      result.push(answer);
      // The cache stores a miss after the answer is sent; the next call
      // must see it.
      if (
        'status' in answer &&
        answer.status === 200 &&
        headerOf(answer, 'x-cache') === 'MISS'
      ) {
        await waitForCacheEntries(size + 1);
      }
    }
    return result;
  } finally {
    await server.close();
  }
}

const SCENARIOS: Record<string, Call[]> = {
  'JSON or CSV by query, cached': [
    { method: 'GET', path: '/reports/memes', token: true },
    { method: 'GET', path: '/reports/memes', token: true },
    { method: 'GET', path: '/reports/memes?download=true', token: true },
    { method: 'GET', path: '/reports/memes?download=true', token: true },
    { method: 'GET', path: '/reports/memes?big=1', token: true },
    { method: 'GET', path: '/reports/memes' },
    { method: 'GET', path: '/reports/memes?fail=1', token: true },
    { method: 'GET', path: '/reports/lab', token: true }
  ],
  'res.end JSON with CORS': [
    { method: 'GET', path: '/proofs/root', token: true },
    { method: 'GET', path: '/proofs/none', token: true },
    { method: 'GET', path: '/proofs/root' },
    { method: 'GET', path: '/proofs/bad', token: true },
    { method: 'GET', path: '/proofs/boom', token: true }
  ],
  'status chosen by the handler': [
    { method: 'POST', path: '/checks', body: '{"name":"ok"}' },
    { method: 'POST', path: '/checks', body: '{"name":"no"}' },
    { method: 'POST', path: '/checks', body: '{"name":"boom"}' },
    { method: 'POST', path: '/checks', body: '{"name":' }
  ],
  'Retry-After before an error': [
    { method: 'GET', path: '/logs/wave' },
    { method: 'GET', path: '/logs/wave', token: true },
    { method: 'GET', path: '/logs/slow' },
    { method: 'GET', path: '/logs/gone' }
  ],
  'Set-Cookie with 201 and 204': [
    {
      method: 'POST',
      path: '/sessions',
      body: '{"address":"0xabc","client":"web"}'
    },
    {
      method: 'POST',
      path: '/sessions',
      body: '{"address":"0xabc","client":"native"}'
    },
    { method: 'POST', path: '/sessions', body: '{"client":"web"}' },
    { method: 'POST', path: '/sessions/logout', body: '{"client":"web"}' },
    { method: 'POST', path: '/sessions/logout', body: '{"client":"native"}' }
  ]
};

describe('raw generated routes answer as hand-written ones', () => {
  beforeAll(() => {
    passport.use(
      new JwtStrategy(
        {
          jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
          secretOrKey: JWT_SECRET,
          algorithms: ['HS256']
        },
        ({ sub: wallet }, done) => done(null, { wallet })
      )
    );
    passport.use(new AnonymousStrategy());
  });

  describe.each(['off', 'log'] as const)('with validation %s', (mode) => {
    it.each(Object.entries(SCENARIOS))('%s', async (_name, calls) => {
      const recorded: Recorded = [];
      const expected = await answers(handWrittenRouter(), calls);
      const actual = await answers(generatedRouter(mode, recorded), calls);

      expect(actual).toEqual(expected);
      expect(expected.every((answer) => 'status' in answer)).toBe(true);
    });
  });

  it('answers the hand-written statuses, headers and bodies', async () => {
    const [json, jsonHit, csv, , big, refused, failed, legacy] = await answers(
      generatedRouter('log', []),
      SCENARIOS['JSON or CSV by query, cached']
    );
    expect(json).toMatchObject({ status: 200, body: JSON.stringify(ROWS) });
    expect(headerOf(jsonHit, 'x-cache')).toBe('HIT');
    expect(csv).toMatchObject({ status: 200 });
    expect(headerOf(csv, 'content-type')).toBe('text/csv; charset=utf-8');
    expect(headerOf(csv, 'content-disposition')).toBe(
      'attachment; filename="report_memes.csv"'
    );
    expect(headerOf(big, 'content-encoding')).toBe('gzip');
    expect(refused).toMatchObject({ status: 401 });
    expect(failed).toMatchObject({ status: 400 });
    expect(legacy).toMatchObject({ status: 404, body: 'Not found' });

    const [, , slow] = await answers(
      generatedRouter('log', []),
      SCENARIOS['Retry-After before an error']
    );
    expect(slow).toMatchObject({ status: 503 });
    expect(headerOf(slow, 'retry-after')).toBe(
      WAVE_LOGS_TIMEOUT_TTL.toSeconds().toString()
    );

    const [web, , , logout] = await answers(
      generatedRouter('log', []),
      SCENARIOS['Set-Cookie with 201 and 204']
    );
    expect(web).toMatchObject({ status: 201 });
    expect(
      'headers' in web &&
        web.headers.filter(
          (_value, i, all) => i % 2 === 1 && all[i - 1] === 'Set-Cookie'
        )
    ).toEqual([
      'session=abc; Path=/; HttpOnly; Secure; SameSite=Lax',
      'csrf=def; Path=/; Secure; SameSite=Strict'
    ]);
    expect(logout).toMatchObject({ status: 204, body: '' });
  });

  it('validates the JSON a raw handler sends, without changing it', async () => {
    const recorded: Recorded = [];
    await answers(generatedRouter('log', recorded), [
      { method: 'GET', path: '/proofs/root', token: true },
      { method: 'GET', path: '/proofs/none', token: true },
      { method: 'GET', path: '/reports/memes?download=true', token: true },
      {
        method: 'POST',
        path: '/sessions',
        body: '{"address":"0xabc","client":"web"}'
      },
      {
        method: 'POST',
        path: '/sessions',
        body: '{"address":"bad","client":"native"}'
      }
    ]);

    // `null` is not an ApiProof, and a numeric token is not an ApiSession:
    // the only mismatches, from the second answer and the last (a 201).
    expect(recorded).toEqual([
      {
        event: 'openapi_contract_mismatch',
        fields: expect.objectContaining({
          operationId: 'getProof',
          direction: 'response',
          outcome: 'response_mismatch',
          status: 200
        })
      },
      {
        event: 'openapi_contract_mismatch',
        fields: expect.objectContaining({
          operationId: 'createSession',
          direction: 'response',
          outcome: 'response_mismatch',
          status: 201
        })
      }
    ]);
  });

  it('handles an error thrown after the answer was sent as a hand-written route does', async () => {
    const call: Call = {
      method: 'GET',
      path: '/reports/memes?after_send=1',
      token: true
    };
    const [expected] = await answers(handWrittenRouter(), [call]);
    const [actual] = await answers(generatedRouter('log', []), [call]);

    expect(actual).toEqual(expected);
    expect(expected).toMatchObject({ status: 200, body: JSON.stringify(ROWS) });
  });
});
