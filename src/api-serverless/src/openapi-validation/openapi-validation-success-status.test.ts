import { once } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, {
  type NextFunction,
  type Request,
  type Response
} from 'express';
import { buildOpenApiValidation } from '../../generate-openapi-validators';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { BadRequestException, NotFoundException } from '@/exceptions';
import { createOpenApiValidation } from '@/api/openapi-validation/openapi-validation';
import { OpenApiValidationReporter } from '@/api/openapi-validation/openapi-validation-reporter';
import type { OpenApiValidationMode } from '@/api/openapi-validation/openapi-validation-config';

// Extension A at run time: a route generated for a 201 or 204 passes its
// status to runOpenApiOperation, which sets it once the handler returns.

const thing = {
  content: {
    'application/json': {
      schema: { $ref: '#/components/schemas/ApiThing' }
    }
  }
};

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
      operationId: 'createThing',
      method: 'post',
      openApiPath: '/things',
      responseMode: 'json',
      successStatus: '201',
      operation: { responses: { '201': thing, '400': {} } }
    },
    {
      operationId: 'deleteThing',
      method: 'delete',
      openApiPath: '/things',
      responseMode: 'json',
      successStatus: '204',
      operation: { responses: { '204': {}, '404': {} } }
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

type Answer = {
  status?: number;
  headers: http.IncomingHttpHeaders;
  body: string;
};

async function serve(
  mode: OpenApiValidationMode,
  handler: () => unknown
): Promise<{ post: Answer; remove: Answer; reports: string[][] }> {
  const reports: string[][] = [];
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
      log: (event) => reports.push([event]),
      info: () => undefined,
      emf: () => undefined,
      sentry: (_message, fingerprint) => reports.push(fingerprint.slice(2)),
      now: () => 0
    }),
    settings: () => ({ mode, responseSampleRate: 1 })
  });
  const wrap =
    (status: number) =>
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        await validation.runOpenApiOperation(req, res, handler, status);
      } catch (error) {
        next(error);
      }
    };
  const app = express();
  app.post('/things', validation.openApiOperation('createThing'), wrap(201));
  app.delete('/things', validation.openApiOperation('deleteThing'), wrap(204));
  app.use(customErrorMiddleware());
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const call = (method: string) =>
    new Promise<Answer>((resolve, reject) => {
      http
        .request(
          { host: '127.0.0.1', port, path: '/things', method, agent: false },
          (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () =>
              resolve({
                status: response.statusCode,
                headers: response.headers,
                body: Buffer.concat(chunks).toString('utf8')
              })
            );
          }
        )
        .on('error', reject)
        .end();
    });
  try {
    const post = await call('POST');
    const remove = await call('DELETE');
    return { post, remove, reports };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('runOpenApiOperation with a documented success status', () => {
  it.each<OpenApiValidationMode>(['off', 'log'])(
    'sends a 201 with its body and a 204 without one (validation %s)',
    async (mode) => {
      const { post, remove, reports } = await serve(mode, () => ({ id: 1 }));

      expect(post.status).toBe(201);
      expect(post.headers['content-type']).toBe(
        'application/json; charset=utf-8'
      );
      expect(post.body).toBe('{"id":1}');
      expect(remove.status).toBe(204);
      expect(remove.headers['content-type']).toBeUndefined();
      expect(remove.headers['content-length']).toBeUndefined();
      expect(remove.body).toBe('');
      expect(reports).toEqual([]);
    }
  );

  it('validates a 201 against the 201 response', async () => {
    const { post, reports } = await serve('log', () => ({ id: 'x' }));

    expect(post.status).toBe(201);
    expect(post.body).toBe('{"id":"x"}');
    expect(reports).toEqual([
      ['openapi_contract_mismatch'],
      ['response_mismatch', 'type', '/id']
    ]);
  });

  it.each<OpenApiValidationMode>(['off', 'log'])(
    'keeps the status and body of an error the handler throws (validation %s)',
    async (mode) => {
      const badRequest = await serve(mode, () => {
        throw new BadRequestException('bad thing');
      });
      const notFound = await serve(mode, () =>
        Promise.reject(new NotFoundException('no thing'))
      );

      expect([badRequest.post.status, badRequest.remove.status]).toEqual([
        400, 400
      ]);
      expect(badRequest.post.body).toBe('{"error":"bad thing"}');
      expect([notFound.post.status, notFound.remove.status]).toEqual([
        404, 404
      ]);
      expect(notFound.remove.body).toBe('{"error":"no thing"}');
    }
  );
});
