import express from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { getAuthenticationContext } from '@/api/auth/auth';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import * as deviceSigningHandlers from '@/api/device-signing/device-signing.handlers';
import { dropsMappers } from '@/api/drops/drops.mappers';
import { ApiDrop } from '@/api/generated/models/ApiDrop';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { AuthenticationContext } from '@/auth-context';
import { dropsDb } from '@/drops/drops.db';
import { DropEntity } from '@/entities/IDrop';
import { Timer } from '@/time';

jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: jest.fn(),
  getAuthenticatedProfileIdOrNull: jest.fn(),
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next()
}));

const DROP_ID = '3b0a6f0e-8d0c-4c1e-9a61-2f5f6d1c7e10';
const ENTITY = { id: DROP_ID, wave_id: 'wave-1' } as DropEntity;
const API_DROP = {
  id: DROP_ID,
  serial_no: 7,
  wave: { id: 'wave-1' },
  parts: [{ part_id: 1, content: 'gm' }],
  rating: 12
} as unknown as ApiDrop;

let server: Server;
let baseUrl: string;

async function get(path: string): Promise<{
  status: number;
  cacheControl: string | null;
  json: unknown;
}> {
  const response = await fetch(`${baseUrl}${path}`);
  return {
    status: response.status,
    cacheControl: response.headers.get('cache-control'),
    json: await response.json()
  };
}

beforeAll(async () => {
  const app = express();
  app.use((req, _res, next) => {
    (req as any).timer = new Timer(`${req.method} ${req.url}`);
    next();
  });
  app.use(generatedOpenApiRoutes);
  app.use(customErrorMiddleware());
  server = await new Promise<Server>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

let findDrop: jest.SpyInstance;
let mapDrops: jest.SpyInstance;
let eligibleGroups: jest.SpyInstance;

beforeEach(() => {
  jest.restoreAllMocks();
  jest
    .mocked(getAuthenticationContext)
    .mockResolvedValue(AuthenticationContext.notAuthenticated());
  eligibleGroups = jest
    .spyOn(userGroupsService, 'getGroupsUserIsEligibleFor')
    .mockResolvedValue([]);
  findDrop = jest
    .spyOn(dropsDb, 'findDropByIdWithEligibilityCheck')
    .mockResolvedValue(null);
  mapDrops = jest
    .spyOn(dropsMappers, 'convertToDropFulls')
    .mockResolvedValue([API_DROP]);
});

describe('GET /drops/{dropId} (deprecated v1 drop read)', () => {
  it('answers the full ApiDrop of a drop the caller can read, uncached', async () => {
    findDrop.mockResolvedValue(ENTITY);

    const response = await get(`/drops/${DROP_ID}`);

    expect(response).toEqual({
      status: 200,
      cacheControl: null,
      json: API_DROP
    });
    expect(findDrop).toHaveBeenCalledWith(DROP_ID, [], undefined);
    expect(mapDrops).toHaveBeenCalledWith(
      {
        dropEntities: [ENTITY],
        authenticationContext: expect.any(AuthenticationContext)
      },
      undefined
    );
  });

  it('answers 404 for an unknown drop id', async () => {
    const response = await get(`/drops/${DROP_ID}`);

    expect(response).toEqual({
      status: 404,
      cacheControl: null,
      json: { error: `Drop ${DROP_ID} not found` }
    });
    expect(mapDrops).not.toHaveBeenCalled();
  });

  it.each(['abc', 'a1b2c3d', 'not-a-uuid-at-all'])(
    'looks up the malformed id %s as sent and answers 404, not 400',
    async (id) => {
      const response = await get(`/drops/${id}`);

      expect(response.status).toBe(404);
      expect(response.json).toEqual({ error: `Drop ${id} not found` });
      expect(findDrop).toHaveBeenCalledWith(id, [], undefined);
    }
  );

  it('answers 404 to a caller outside the wave and the drop to a member', async () => {
    // The wave read rule lives in findDropByIdWithEligibilityCheck's SQL
    // (drops.db.test.ts): it finds no drop for a caller without the wave's
    // visibility group.
    findDrop.mockImplementation(async (_id: string, groups: string[]) =>
      groups.includes('wave-group') ? ENTITY : null
    );

    const outsider = await get(`/drops/${DROP_ID}`);

    expect(outsider.status).toBe(404);
    expect(outsider.json).toEqual({ error: `Drop ${DROP_ID} not found` });
    expect(eligibleGroups).toHaveBeenCalledWith(null);
    expect(findDrop).toHaveBeenLastCalledWith(DROP_ID, [], undefined);

    jest
      .mocked(getAuthenticationContext)
      .mockResolvedValue(AuthenticationContext.fromProfileId('member'));
    eligibleGroups.mockResolvedValue(['wave-group']);

    const member = await get(`/drops/${DROP_ID}`);

    expect(member.status).toBe(200);
    expect(member.json).toEqual(API_DROP);
    expect(eligibleGroups).toHaveBeenCalledWith('member');
    expect(findDrop).toHaveBeenLastCalledWith(
      DROP_ID,
      ['wave-group'],
      undefined
    );
  });

  it('leaves GET /drops/signed-events to its own route', async () => {
    const signedEvents = jest
      .spyOn(deviceSigningHandlers, 'handleGetDropsSignedEvents')
      .mockResolvedValue({ events: [] } as never);

    const response = await get('/drops/signed-events?drop_ids=a');

    expect(response.status).toBe(200);
    expect(signedEvents).toHaveBeenCalled();
    expect(findDrop).not.toHaveBeenCalled();
  });
});
