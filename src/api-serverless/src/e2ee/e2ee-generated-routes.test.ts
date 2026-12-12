import { Server } from 'node:http';
import { NextFunction, Request, Response } from 'express';

jest.mock('@/api/auth/auth', () => ({
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getAuthenticationContext: jest.fn()
}));

jest.mock('@/content-moderation/moderation-developer-access', () => ({
  isModerationDeveloper: jest.fn().mockResolvedValue(false)
}));

import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { E2eePqService } from '@/api/e2ee/e2ee-pq.service';
import { E2EE_PQ_VECTORS as V } from '@/tests/fixtures/e2ee-pq.fixture';
import { getAuthenticationContext } from '@/api/auth/auth';
import { isModerationDeveloper } from '@/content-moderation/moderation-developer-access';
import { ApiCompliantException, apiCompliantErrorBody } from '@/exceptions';
import express from 'express';

const HEX32 = `0x${'ab'.repeat(32)}`;

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use(generatedOpenApiRoutes);
  app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof ApiCompliantException) {
      res.status(err.getStatusCode()).send(apiCompliantErrorBody(err));
      return;
    }
    next(err);
  });
  return app;
}

async function withServer<T>(
  callback: (baseUrl: string) => Promise<T>
): Promise<T> {
  const app = createTestApp();
  const server = await new Promise<Server>((resolve) => {
    const listeningServer = app.listen(0, () => resolve(listeningServer));
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected test server to listen on a TCP port');
    }
    return await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('E2EE generated routes', () => {
  const originalFlag = process.env.E2EE_DMS_ENABLED;

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.E2EE_DMS_ENABLED;
    else process.env.E2EE_DMS_ENABLED = originalFlag;
    jest.clearAllMocks();
  });

  it.each([
    ['GET', '/e2ee/me'],
    ['POST', '/e2ee/devices'],
    ['POST', `/e2ee/devices/${HEX32}/acknowledge`],
    ['POST', `/e2ee/devices/${HEX32}/pq-key`],
    ['GET', '/e2ee/pq/first-enrolment'],
    ['POST', '/e2ee/pq/first-enrolment'],
    ['POST', '/e2ee/pq/first-enrolment/actions'],
    ['POST', '/e2ee/pq/enrolments'],
    ['POST', '/e2ee/pq/grants'],
    ['GET', '/e2ee/profiles/profile-1/pq'],
    ['GET', `/e2ee/devices/${HEX32}`],
    ['POST', `/e2ee/groups/${HEX32}/entries`],
    ['GET', `/e2ee/groups/${HEX32}/log?device_key=${HEX32}`],
    ['POST', `/e2ee/groups/${HEX32}/messages`],
    ['PUT', `/e2ee/blobs/0x${'1'.repeat(32)}/chunks/0`],
    ['POST', '/e2ee/reports']
  ])(
    'answers %s %s with 404 E2EE_DISABLED while the flag is off',
    async (method, path) => {
      process.env.E2EE_DMS_ENABLED = 'false';
      await withServer(async (baseUrl) => {
        const response = await fetch(`${baseUrl}${path}`, {
          method,
          headers: { 'content-type': 'application/json' },
          body: method === 'GET' ? undefined : '{}'
        });
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({
          error: 'Encrypted messaging is not available',
          code: 'E2EE_DISABLED'
        });
      });
      expect(getAuthenticationContext).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['POST', `/e2ee/devices/${HEX32}/pq-key`],
    ['GET', '/e2ee/pq/first-enrolment'],
    ['POST', '/e2ee/pq/first-enrolment'],
    ['POST', '/e2ee/pq/first-enrolment/actions'],
    ['POST', '/e2ee/pq/enrolments'],
    ['POST', '/e2ee/pq/grants'],
    ['GET', '/e2ee/profiles/profile-1/pq']
  ])(
    'rejects proxy access to %s %s before touching keys',
    async (method, path) => {
      process.env.E2EE_DMS_ENABLED = 'true';
      jest.mocked(getAuthenticationContext).mockResolvedValueOnce({
        isAuthenticatedAsProxy: () => true
      } as never);
      await withServer(async (base) => {
        const response = await fetch(`${base}${path}`, {
          method,
          headers: { 'content-type': 'application/json' },
          body: method === 'GET' ? undefined : '{}'
        });
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: 'E2EE_FORBIDDEN' });
      });
    }
  );

  it('routes the private first-enrolment inbox and refuses unversioned or incomplete writes', async () => {
    process.env.E2EE_DMS_ENABLED = 'true';
    const state = {
      version: 1,
      profile_id: V.keys.profile,
      primary_wallet: V.keys.wallet,
      enabled: true,
      request: null,
      has_independent_proof: true
    };
    const caller = {
      authenticatedWallet: V.keys.wallet,
      accessTokenSession: { sessionId: 'synthetic-session' },
      isAuthenticatedAsProxy: () => false,
      getActingAsId: () => V.keys.profile
    };
    const inbox = jest
      .spyOn(E2eePqService.prototype, 'getFirstState')
      .mockResolvedValue(state);
    const start = jest
      .spyOn(E2eePqService.prototype, 'requestFirst')
      .mockResolvedValue(state);
    const act = jest
      .spyOn(E2eePqService.prototype, 'actOnFirst')
      .mockResolvedValue(state);
    try {
      await withServer(async (base) => {
        const url = base + '/e2ee/pq/first-enrolment';
        const call = async (body?: unknown, action = false) => {
          jest
            .mocked(getAuthenticationContext)
            .mockResolvedValueOnce(caller as never);
          return fetch(url + (action ? '/actions' : ''), {
            method: body ? 'POST' : 'GET',
            headers: { 'content-type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined
          });
        };
        const response = await call();
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toContain('no-store');
        expect(inbox).toHaveBeenCalledWith(
          V.keys.profile,
          undefined,
          expect.stringMatching(/^[0-9a-f]{64}$/)
        );
        const principal = inbox.mock.calls[0][2];
        jest
          .mocked(getAuthenticationContext)
          .mockResolvedValueOnce(caller as never);
        const personalized = await fetch(url + '?device_key=' + HEX32);
        expect(personalized.status).toBe(200);
        expect(inbox).toHaveBeenLastCalledWith(
          V.keys.profile,
          HEX32,
          principal
        );
        jest
          .mocked(getAuthenticationContext)
          .mockResolvedValueOnce(caller as never);
        expect((await fetch(url + '?device_key=invalid')).status).toBe(400);
        const proposal = {
          enrolment: V.enrolment.fields,
          device_keys: V.enrolment.device_keys,
          wallet_signature: V.enrolment.wallet_signature
        };
        const req = {
          version: 1,
          proposal,
          device_key: V.enrolment.device_keys[0],
          signature: V.enrolment.wallet_signature
        };
        expect((await call(req)).status).toBe(400);
        expect(start).not.toHaveBeenCalled();
        const valid = {
          ...req,
          proposal: { ...proposal, expected_backup_id: '0x' + 'aa'.repeat(16) }
        };
        expect((await call(valid)).status).toBe(200);
        expect(start).toHaveBeenCalledWith(V.keys.profile, valid, principal);
        const action = {
          version: 1,
          request_id: V.enrolment.id,
          action: 'cancel',
          actor: V.keys.wallet,
          challenge: HEX32,
          signature: V.enrolment.wallet_signature
        };
        expect(
          (await call({ ...action, version: undefined }, true)).status
        ).toBe(400);
        expect((await call({ ...action, version: '1' }, true)).status).toBe(
          400
        );
        expect((await call({ ...action, action: 'reset' }, true)).status).toBe(
          400
        );
        expect(act).not.toHaveBeenCalled();
        expect((await call(action, true)).status).toBe(200);
        expect(act).toHaveBeenCalledWith(V.keys.profile, action, principal);
      });
    } finally {
      inbox.mockRestore();
      start.mockRestore();
      act.mockRestore();
    }
  });

  it('rejects proxy sessions on the shared device notice list', async () => {
    jest.mocked(getAuthenticationContext).mockResolvedValueOnce({
      isAuthenticatedAsProxy: () => true
    } as never);
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/device-security-notices`);
      expect(response.status).toBe(403);
    });
  });

  it('rejects proxies and callers without a profile when enabled', async () => {
    process.env.E2EE_DMS_ENABLED = 'true';
    const mocked = jest.mocked(getAuthenticationContext);
    mocked.mockResolvedValueOnce({
      isAuthenticatedAsProxy: () => true,
      getActingAsId: () => 'someone'
    } as never);
    mocked.mockResolvedValueOnce({
      isAuthenticatedAsProxy: () => false,
      getActingAsId: () => null
    } as never);
    await withServer(async (baseUrl) => {
      const proxy = await fetch(`${baseUrl}/e2ee/me`);
      expect(proxy.status).toBe(403);
      expect(((await proxy.json()) as { code: string }).code).toBe(
        'E2EE_FORBIDDEN'
      );
      const noProfile = await fetch(`${baseUrl}/e2ee/me`);
      expect(noProfile.status).toBe(403);
      expect(((await noProfile.json()) as { code: string }).code).toBe(
        'E2EE_FORBIDDEN'
      );
    });
  });

  it('rejects malformed path parameters with E2EE_BAD_REQUEST', async () => {
    process.env.E2EE_DMS_ENABLED = 'true';
    jest.mocked(getAuthenticationContext).mockResolvedValue({
      isAuthenticatedAsProxy: () => false,
      getActingAsId: () => 'profile-1'
    } as never);
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/e2ee/devices/not-a-key`);
      expect(response.status).toBe(400);
      expect(((await response.json()) as { code: string }).code).toBe(
        'E2EE_BAD_REQUEST'
      );
    });
  });

  it('keeps trust-and-safety reads to moderators, flag or not', async () => {
    process.env.E2EE_DMS_ENABLED = 'false';
    const originalGroup = process.env.E2EE_TRUST_AND_SAFETY_GROUP_ID;
    delete process.env.E2EE_TRUST_AND_SAFETY_GROUP_ID;
    const mocked = jest.mocked(getAuthenticationContext);
    mocked.mockResolvedValueOnce({
      isAuthenticatedAsProxy: () => true,
      getActingAsId: () => 'someone'
    } as never);
    mocked.mockResolvedValue({
      isAuthenticatedAsProxy: () => false,
      getActingAsId: () => 'profile-1'
    } as never);
    try {
      await withServer(async (baseUrl) => {
        const proxy = await fetch(`${baseUrl}/e2ee/trust-and-safety/reports`);
        expect(proxy.status).toBe(403);
        const notModerator = await fetch(
          `${baseUrl}/e2ee/trust-and-safety/reports`
        );
        expect(notModerator.status).toBe(403);
        expect(await notModerator.json()).toEqual({
          error: 'Moderator access is required',
          code: 'E2EE_FORBIDDEN'
        });
        // The proxy was refused before any moderator check; the profile was
        // checked with the content-moderation queue's moderator check.
        expect(jest.mocked(isModerationDeveloper).mock.calls).toEqual([
          [
            'profile-1',
            expect.objectContaining({
              authenticationContext: expect.anything()
            })
          ]
        ]);
        const badId = await fetch(
          `${baseUrl}/e2ee/trust-and-safety/reports/not-an-id`
        );
        expect(badId.status).toBe(400);
        const cursorWithoutTime = await fetch(
          `${baseUrl}/e2ee/trust-and-safety/reports?before_id=0x${'0'.repeat(32)}`
        );
        expect(cursorWithoutTime.status).toBe(400);
      });
    } finally {
      if (originalGroup === undefined) {
        delete process.env.E2EE_TRUST_AND_SAFETY_GROUP_ID;
      } else {
        process.env.E2EE_TRUST_AND_SAFETY_GROUP_ID = originalGroup;
      }
    }
  });
});
