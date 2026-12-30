import express from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { getAuthenticationContext } from '@/api/auth/auth';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import { curationsApiService } from '@/api/curations/curations.api.service';
import { DeviceEventKind } from '@/api/device-signing/device-event';
import { deviceSignedWritesService } from '@/api/device-signing/device-signed-writes.service';
import { dropBookmarksApiService } from '@/api/drops/drop-bookmarks.api.service';
import { dropCheeringService } from '@/api/drops/drop-cheering.service';
import { dropCreationService } from '@/api/drops/drop-creation.api.service';
import { dropsService } from '@/api/drops/drops.api.service';
import { reactionsService } from '@/api/drops/reactions.service';
import { ApiDrop } from '@/api/generated/models/ApiDrop';
import { ApiDropSubscriptionTargetAction } from '@/api/generated/models/ApiDropSubscriptionTargetAction';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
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
jest.mock('@/api/api-helpers', () => ({
  ...jest.requireActual('@/api/api-helpers'),
  giveReadReplicaTimeToCatchUp: jest.fn().mockResolvedValue(undefined)
}));

type Context = Awaited<ReturnType<typeof getAuthenticationContext>>;

const DROP = { id: 'drop-1' } as ApiDrop;
const CTX = expect.objectContaining({ timer: expect.any(Timer) });

function context({
  profileId = 'profile-1',
  proxyActions
}: {
  profileId?: string | null;
  proxyActions?: Partial<Record<ProfileProxyActionType, unknown>>;
} = {}): Context {
  return {
    getActingAsId: () => profileId,
    isAuthenticatedAsProxy: () => proxyActions !== undefined,
    activeProxyActions: proxyActions ?? {},
    authenticatedWallet: '0xwallet'
  } as unknown as Context;
}

let server: Server;
let baseUrl: string;

async function send(
  method: 'POST' | 'DELETE',
  path: string,
  body?: unknown
): Promise<{ status: number; json: unknown }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, json: await response.json() };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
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

beforeEach(() => {
  jest.restoreAllMocks();
  jest.mocked(getAuthenticationContext).mockResolvedValue(context());
  jest
    .spyOn(deviceSignedWritesService, 'mutateDrop')
    .mockImplementation((_args, write) => write());
});

describe('drop writes on the generated router', () => {
  it('guides a wallet awaiting its identity without asking it to claim a handle', async () => {
    const before = process.env.FEATURE_IDENTITY_ON_CHAIN;
    process.env.FEATURE_IDENTITY_ON_CHAIN = 'true';
    try {
      jest
        .mocked(getAuthenticationContext)
        .mockResolvedValue(context({ profileId: null }));
      const result = await send('POST', '/drops', {});
      expect(result.status).toBe(403);
      expect(result.json).toMatchObject({
        error: expect.stringContaining('without a custom handle')
      });
    } finally {
      if (before === undefined) delete process.env.FEATURE_IDENTITY_ON_CHAIN;
      else process.env.FEATURE_IDENTITY_ON_CHAIN = before;
    }
  });

  it('deletes a drop as an unsigned tombstone and answers {}', async () => {
    const remove = jest
      .spyOn(dropCreationService, 'deleteDropById')
      .mockResolvedValue(undefined as never);

    const response = await send('DELETE', '/drops/drop-1');

    expect(response).toEqual({ status: 200, json: {} });
    expect(deviceSignedWritesService.mutateDrop).toHaveBeenCalledWith(
      {
        envelope: undefined,
        kind: DeviceEventKind.TOMBSTONE,
        dropId: 'drop-1',
        body: null
      },
      expect.any(Function),
      CTX
    );
    expect(remove).toHaveBeenCalledWith({ id: 'drop-1' }, CTX);
  });

  it.each([
    ['POST', 'addDropCuration'],
    ['DELETE', 'removeDropCuration']
  ] as const)(
    '%s /drops/{dropId}/curations calls %s and answers {}',
    async (method, name) => {
      const call = jest
        .spyOn(curationsApiService, name)
        .mockResolvedValue(undefined as never);

      const response = await send(method, '/drops/drop-1/curations', {
        curation_id: 'curation-1',
        priority_order: 2
      });

      expect(response).toEqual({ status: 200, json: {} });
      expect(call).toHaveBeenCalledWith(
        'drop-1',
        { curation_id: 'curation-1', priority_order: 2 },
        CTX
      );
    }
  );

  it('refuses a curation request without curation_id', async () => {
    const call = jest.spyOn(curationsApiService, 'addDropCuration');

    const response = await send('POST', '/drops/drop-1/curations', {});

    expect(response.status).toBe(400);
    expect(call).not.toHaveBeenCalled();
  });

  it('toggles the link preview and answers the drop', async () => {
    const toggle = jest
      .spyOn(dropCreationService, 'toggleHideLinkPreview')
      .mockResolvedValue(DROP);

    const response = await send(
      'POST',
      '/drops/drop-1/toggle-hide-link-preview',
      { hide_link_preview: true }
    );

    expect(response).toEqual({ status: 200, json: DROP });
    expect(toggle).toHaveBeenCalledWith(
      { dropId: 'drop-1', hideLinkPreview: true },
      CTX
    );
  });

  it('rates a drop and answers the drop', async () => {
    jest
      .spyOn(deviceSignedWritesService, 'assertUnsignedChatRatingAllowed')
      .mockResolvedValue(undefined);
    jest
      .spyOn(userGroupsService, 'getGroupsUserIsEligibleFor')
      .mockResolvedValue(['group-1']);
    const cheer = jest
      .spyOn(dropCheeringService, 'updateCheers')
      .mockResolvedValue(undefined as never);
    jest.spyOn(dropsService, 'findDropByIdOrThrow').mockResolvedValue(DROP);

    const response = await send('POST', '/drops/drop-1/ratings', {
      rating: 5
    });

    expect(response).toEqual({ status: 200, json: DROP });
    expect(cheer).toHaveBeenCalledWith(
      {
        rater_profile_id: 'profile-1',
        groupIdsUserIsEligibleFor: ['group-1'],
        drop_id: 'drop-1',
        newCheers: 5
      },
      CTX
    );
  });

  it.each([
    ['POST', 'addDropSubscriptionActions'],
    ['DELETE', 'removeDropSubscriptionActions']
  ] as const)(
    '%s /drops/{dropId}/subscriptions calls %s without the vote action',
    async (method, name) => {
      const call = jest
        .spyOn(dropsService, name)
        .mockResolvedValue([ApiDropSubscriptionTargetAction.Replied]);

      const response = await send(method, '/drops/drop-1/subscriptions', {
        actions: [
          ApiDropSubscriptionTargetAction.Replied,
          ApiDropSubscriptionTargetAction.Voted
        ]
      });

      expect(response).toEqual({
        status: 200,
        json: { actions: [ApiDropSubscriptionTargetAction.Replied] }
      });
      expect(call).toHaveBeenCalledWith(
        expect.objectContaining({
          dropId: 'drop-1',
          subscriber: 'profile-1',
          actions: [ApiDropSubscriptionTargetAction.Replied]
        })
      );
    }
  );

  it('supports following a drop made on the 6529 Network', async () => {
    const chainDropId = `0x${'cd'.repeat(32)}`;
    const call = jest
      .spyOn(dropsService, 'addDropSubscriptionActions')
      .mockResolvedValue([ApiDropSubscriptionTargetAction.Replied]);

    const response = await send('POST', `/drops/${chainDropId}/subscriptions`, {
      actions: [ApiDropSubscriptionTargetAction.Replied]
    });

    expect(response).toEqual({
      status: 200,
      json: { actions: [ApiDropSubscriptionTargetAction.Replied] }
    });
    expect(call).toHaveBeenCalledWith(
      expect.objectContaining({ dropId: chainDropId })
    );
  });

  it('refuses a subscription from a caller without a profile', async () => {
    jest
      .mocked(getAuthenticationContext)
      .mockResolvedValue(context({ profileId: null }));
    const call = jest.spyOn(dropsService, 'addDropSubscriptionActions');

    const response = await send('POST', '/drops/drop-1/subscriptions', {
      actions: [ApiDropSubscriptionTargetAction.Replied]
    });

    expect(response.status).toBe(403);
    expect(response.json).toMatchObject({
      error: 'Please create a profile first'
    });
    expect(call).not.toHaveBeenCalled();
  });

  it('adds a reaction as an unsigned react event and answers the drop', async () => {
    const add = jest
      .spyOn(reactionsService, 'addReaction')
      .mockResolvedValue(DROP);

    const response = await send('POST', '/drops/drop-1/reaction', {
      reaction: ':fire:'
    });

    expect(response).toEqual({ status: 200, json: DROP });
    expect(deviceSignedWritesService.mutateDrop).toHaveBeenCalledWith(
      {
        envelope: undefined,
        kind: DeviceEventKind.REACT,
        dropId: 'drop-1',
        body: { on: true, reaction: ':fire:' }
      },
      expect.any(Function),
      CTX
    );
    expect(add).toHaveBeenCalledWith('drop-1', 'profile-1', ':fire:', CTX);
  });

  it('removes a reaction as an unsigned react event and answers the drop', async () => {
    const remove = jest
      .spyOn(reactionsService, 'removeReaction')
      .mockResolvedValue(DROP);

    const response = await send('DELETE', '/drops/drop-1/reaction', {
      reaction: ':fire:'
    });

    expect(response).toEqual({ status: 200, json: DROP });
    expect(deviceSignedWritesService.mutateDrop).toHaveBeenCalledWith(
      {
        envelope: undefined,
        kind: DeviceEventKind.REACT,
        dropId: 'drop-1',
        body: { on: false }
      },
      expect.any(Function),
      CTX
    );
    expect(remove).toHaveBeenCalledWith('drop-1', 'profile-1', CTX);
  });

  it('removes a reaction when the DELETE has no body', async () => {
    const remove = jest
      .spyOn(reactionsService, 'removeReaction')
      .mockResolvedValue(DROP);

    const response = await send('DELETE', '/drops/drop-1/reaction');

    expect(response).toEqual({ status: 200, json: DROP });
    expect(deviceSignedWritesService.mutateDrop).toHaveBeenCalledWith(
      expect.objectContaining({ envelope: undefined, body: { on: false } }),
      expect.any(Function),
      CTX
    );
    expect(remove).toHaveBeenCalledWith('drop-1', 'profile-1', CTX);
  });

  it('removes a reaction when the body has no reaction', async () => {
    const remove = jest
      .spyOn(reactionsService, 'removeReaction')
      .mockResolvedValue(DROP);

    const response = await send('DELETE', '/drops/drop-1/reaction', {});

    expect(response).toEqual({ status: 200, json: DROP });
    expect(deviceSignedWritesService.mutateDrop).toHaveBeenCalledWith(
      expect.objectContaining({ envelope: undefined, body: { on: false } }),
      expect.any(Function),
      CTX
    );
    expect(remove).toHaveBeenCalledWith('drop-1', 'profile-1', CTX);
  });

  it('refuses a reaction from a proxy without the rating right', async () => {
    jest
      .mocked(getAuthenticationContext)
      .mockResolvedValue(context({ proxyActions: {} }));
    const add = jest.spyOn(reactionsService, 'addReaction');

    const response = await send('POST', '/drops/drop-1/reaction', {
      reaction: ':fire:'
    });

    expect(response.status).toBe(403);
    expect(add).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', 'boostDrop'],
    ['DELETE', 'deleteDropBoost']
  ] as const)(
    '%s /drops/{dropId}/boosts calls %s and answers {}',
    async (method, name) => {
      const call = jest
        .spyOn(dropsService, name)
        .mockResolvedValue(undefined as never);

      const response = await send(method, '/drops/drop-1/boosts');

      expect(response).toEqual({ status: 200, json: {} });
      expect(call).toHaveBeenCalledWith('drop-1', CTX);
    }
  );

  it.each([
    ['POST', 'bookmarkDrop'],
    ['DELETE', 'unbookmarkDrop']
  ] as const)(
    '%s /drops/{dropId}/bookmark calls %s and answers the drop',
    async (method, name) => {
      const call = jest
        .spyOn(dropBookmarksApiService, name)
        .mockResolvedValue(DROP);

      const response = await send(method, '/drops/drop-1/bookmark');

      expect(response).toEqual({ status: 200, json: DROP });
      expect(call).toHaveBeenCalledWith('drop-1', CTX);
    }
  );
});
