import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { resolve } from 'node:path';
import express from 'express';
import passport from 'passport';
import { Strategy as AnonymousStrategy } from 'passport-anonymous';
import { ExtractJwt, Strategy as JwtStrategy } from 'passport-jwt';
import { parse } from 'yaml';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { maybeAuthenticatedUser } from '@/api/auth/auth';
import type { GetGroupByIdRequest } from '@/api/generated/routes/operations';
import {
  openApiOperation,
  runOpenApiOperation
} from '@/api/openapi-validation/openapi-route-validation';
import { buildOpenApiValidation } from '../../generate-openapi-validators';
import { USER_GROUPS_TABLE } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { handleGetGroupById } from './user-groups.handlers';

jest.mock('passport', () => {
  const actual = jest.requireActual<typeof import('passport')>('passport');
  // ts-jest's namespace import misses this inherited CommonJS method.
  return {
    __esModule: true,
    default: actual,
    authenticate: actual.authenticate.bind(actual)
  };
});

/** Evaluates a generated validator module; `./runtime` is its only require. */
function evaluateModule(code: string, runtime?: unknown): any {
  const module = { exports: {} };
  new Function('module', 'exports', 'require', code)(
    module,
    module.exports,
    (id: string) => {
      if (id !== './runtime') throw new Error(`unexpected require ${id}`);
      return runtime;
    }
  );
  return module.exports;
}

type Spec = {
  paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
};

/** The 200 response validator the API runs, built from the real spec. */
function groupResponseValidator(spec: Spec): (body: unknown) => boolean {
  const build = buildOpenApiValidation(spec as never, [
    {
      operationId: 'getGroupById',
      method: 'get',
      openApiPath: '/groups/{group_id}',
      responseMode: 'json',
      operation: spec.paths['/groups/{group_id}'].get
    }
  ]);
  const code = build.modules.getGroupById?.response;
  if (!code) throw new Error('getGroupById has no response validator');
  return evaluateModule(code, evaluateModule(build.runtimeCode)).r;
}

describe('get group by ID OpenAPI contract', () => {
  it('documents the existing success body, errors, and optional bearer auth', () => {
    const spec = parse(
      readFileSync(resolve(__dirname, '../../openapi.yaml'), 'utf8')
    );
    const operation = spec.paths['/groups/{group_id}'].get;
    const jsonResponse = (status: string) =>
      operation.responses[status].content['application/json'].schema;

    expect(operation.security).toEqual([{}, { bearerAuth: [] }]);
    expect(operation.parameters).toMatchObject([
      {
        name: 'group_id',
        in: 'path',
        required: true,
        schema: { type: 'string' }
      }
    ]);
    expect(jsonResponse('200')).toEqual({
      $ref: '#/components/schemas/ApiGroupDetails'
    });
    expect(
      spec.components.schemas.ApiGroupDetails.properties.created_by.oneOf
    ).toEqual([
      { type: 'object', nullable: true, enum: [null] },
      { $ref: '#/components/schemas/ApiProfileMin' }
    ]);
    for (const status of ['404', '503']) {
      expect(jsonResponse(status)).toEqual({
        $ref: '#/components/schemas/ApiErrorResponse'
      });
    }
  });

  it('serves the existing anonymous JSON response with a missing creator', async () => {
    const groupId = randomUUID();
    const privateGroupId = randomUUID();
    const createdBy = randomUUID();
    const createdAt = new Date('2025-01-01T00:00:00Z');
    await sqlExecutor.execute(
      `insert into ${USER_GROUPS_TABLE}
         (id, name, created_by, created_at, visible, is_private,
          owns_meme, owns_gradient, owns_nextgen, owns_lab)
       values
         (:groupId, 'Public group', :createdBy, :createdAt, true, false,
          false, false, false, false),
         (:privateGroupId, 'Private group', :createdBy, :createdAt, true, true,
          false, false, false, false)`,
      { groupId, privateGroupId, createdBy, createdAt }
    );

    passport.use(
      new JwtStrategy(
        {
          jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
          secretOrKey: randomUUID()
        },
        (_payload, done) => done(null, false)
      )
    );
    passport.use(new AnonymousStrategy());
    const app = express();
    app.use(passport.initialize());
    // The same chain as the generated route: contract, optional auth, then
    // the handler through runOpenApiOperation.
    app.get(
      '/api/groups/:group_id',
      openApiOperation('getGroupById'),
      maybeAuthenticatedUser(),
      (req, res, next) => {
        const request = req as unknown as GetGroupByIdRequest;
        runOpenApiOperation(request, res, () =>
          handleGetGroupById(request)
        ).catch(next);
      }
    );
    app.use(customErrorMiddleware());
    const server = await new Promise<Server>((ready) => {
      const listener = app.listen(0, '127.0.0.1', () => ready(listener));
    });

    try {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Missing group contract test port');
      }
      const base = `http://127.0.0.1:${address.port}/api/groups`;
      const response = await fetch(`${base}/${groupId}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as Record<string, unknown>;
      const spec = parse(
        readFileSync(resolve(__dirname, '../../openapi.yaml'), 'utf8')
      ) as Spec;
      const matchesSpec = groupResponseValidator(spec);
      expect(matchesSpec(body)).toBe(true);
      // The check bites: a wrong field type fails it.
      expect(matchesSpec({ ...body, created_at: 'soon' })).toBe(false);
      expect(body).toMatchObject({
        id: groupId,
        name: 'Public group',
        created_at: createdAt.getTime(),
        created_by: null,
        visible: true,
        is_private: false,
        group: {
          identity_group_id: null,
          identity_group_identities_count: 0
        }
      });

      for (const invisibleId of [privateGroupId, randomUUID()]) {
        const inaccessible = await fetch(`${base}/${invisibleId}`);
        expect(inaccessible.status).toBe(404);
        await expect(inaccessible.json()).resolves.toEqual({
          error: `Group with id ${invisibleId} not found`
        });
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((closed, fail) => {
        server.close((error) => (error ? fail(error) : closed()));
      });
      await sqlExecutor.execute(
        `delete from ${USER_GROUPS_TABLE} where id in (:groupIds)`,
        { groupIds: [groupId, privateGroupId] }
      );
    }
  });
});
