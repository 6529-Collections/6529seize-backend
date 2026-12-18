import express, { NextFunction, Request, Response } from 'express';
import { AuthenticationContext } from '@/auth-context';
import { askTestApp } from '@/tests/http-test-server';

const mockAuthenticationContext = jest.fn();
jest.mock('@/api/auth/auth', () => ({
  ...jest.requireActual('@/api/auth/auth'),
  getAuthenticationContext: (...args: unknown[]) =>
    mockAuthenticationContext(...args),
  needsAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next(),
  maybeAuthenticatedUser:
    () => (_req: Request, _res: Response, next: NextFunction) =>
      next()
}));

import { customErrorMiddleware } from '@/api/api-error-middleware';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { mentionAliasesService } from '@/mention-aliases/mention-aliases.service';

const ALIAS_ID = '5b3f1c9e-8a4d-4c7b-9e2f-1a6d3c8b7e40';
const ALIAS = {
  id: ALIAS_ID,
  alias: 'crew',
  members: [{ profile_id: 'friend', handle: 'friend', pfp: null }]
};

function generatedApp() {
  const app = express();
  app.use(express.json());
  app.use(generatedOpenApiRoutes);
  app.use(customErrorMiddleware());
  return app;
}

describe('mention alias writes on the generated router', () => {
  let create: jest.SpyInstance;
  let update: jest.SpyInstance;
  let remove: jest.SpyInstance;

  beforeEach(() => {
    jest.restoreAllMocks();
    mockAuthenticationContext.mockResolvedValue(
      AuthenticationContext.fromProfileId('owner')
    );
    create = jest
      .spyOn(mentionAliasesService, 'create')
      .mockResolvedValue(ALIAS as any);
    update = jest
      .spyOn(mentionAliasesService, 'update')
      .mockResolvedValue(ALIAS as any);
    remove = jest
      .spyOn(mentionAliasesService, 'delete')
      .mockResolvedValue(undefined);
  });

  it('creates with 201, updates with 200 and deletes with an empty 204', async () => {
    const body = { alias: '@crew', member_profile_ids: ['friend', 'friend2'] };
    const answers = await askTestApp(generatedApp(), [
      { method: 'POST', path: '/mention-aliases', body },
      { method: 'POST', path: '/mention-aliases/', body },
      { method: 'PUT', path: `/mention-aliases/${ALIAS_ID}`, body },
      { method: 'DELETE', path: `/mention-aliases/${ALIAS_ID}` }
    ]);
    expect(answers.map((a) => [a.status, a.text])).toEqual([
      [201, JSON.stringify(ALIAS)],
      [201, JSON.stringify(ALIAS)],
      [200, JSON.stringify(ALIAS)],
      [204, '']
    ]);
    expect(create).toHaveBeenCalledWith('owner', {
      alias: '@crew',
      member_profile_ids: ['friend', 'friend2']
    });
    expect(update).toHaveBeenCalledWith('owner', ALIAS_ID, {
      alias: '@crew',
      member_profile_ids: ['friend', 'friend2']
    });
    expect(remove).toHaveBeenCalledWith('owner', ALIAS_ID);
  });

  it('checks the profile first, then the body, then the alias id', async () => {
    const body = { alias: '@crew', member_profile_ids: ['friend'] };
    mockAuthenticationContext.mockResolvedValueOnce(
      AuthenticationContext.notAuthenticated()
    );
    const answers = await askTestApp(generatedApp(), [
      // no profile
      { method: 'PUT', path: '/mention-aliases/not-a-uuid', body: {} },
      // bad body before the bad id
      {
        method: 'PUT',
        path: '/mention-aliases/not-a-uuid',
        body: { ...body, alias: 'x' }
      },
      { method: 'PUT', path: '/mention-aliases/not-a-uuid', body },
      { method: 'DELETE', path: '/mention-aliases/not-a-uuid' },
      {
        method: 'POST',
        path: '/mention-aliases',
        body: { ...body, member_profile_ids: ['friend', 'friend'] }
      }
    ]);
    expect(answers.map((a) => a.status)).toEqual([403, 400, 400, 400, 400]);
    expect(JSON.parse(answers[0].text).error).toBe('A profile is required.');
    // A bad body and a bad id: the body is checked first, as before.
    expect(JSON.parse(answers[1].text).error).not.toMatch(/aliasId/);
    expect(JSON.parse(answers[2].text).error).toMatch(/aliasId/);
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
});
