import express from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { customErrorMiddleware } from '@/api/api-error-middleware';
import { getAuthenticationContext } from '@/api/auth/auth';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import { curationsApiService } from '@/api/curations/curations.api.service';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import {
  legacyWaveCreation,
  legacyWaveHubPatch
} from '@/api/waves/wave-hub.schemas';
import { invalidateAnonymousWaveResponse } from '@/api/waves/wave-response-cache';
import { waveScoreService } from '@/api/waves/wave-score.service';
import { waveApiService } from '@/api/waves/wave.api.service';
import { wavesApiDb } from '@/api/waves/waves.api.db';
import { AuthenticationContext } from '@/auth-context';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { abusivenessCheckService } from '@/profiles/abusiveness-check.service';
import { ratingsService } from '@/rates/ratings.service';
import { aWave } from '@/tests/fixtures/wave.fixture';
import { Timer } from '@/time';

jest.mock('@/api/auth/auth', () => ({
  ...jest.requireActual('@/api/auth/auth'),
  getAuthenticationContext: jest.fn(),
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
jest.mock('@/api/waves/wave.api.service', () => ({
  ...jest.requireActual('@/api/waves/wave.api.service'),
  waveApiService: {
    createWave: jest.fn(),
    findOrCreateDirectMessageWave: jest.fn(),
    updateWaveHub: jest.fn(),
    deleteWave: jest.fn(),
    addWaveSubscriptionActions: jest.fn(),
    removeWaveSubscriptionActions: jest.fn(),
    pinWave: jest.fn(),
    unPinWave: jest.fn(),
    muteWave: jest.fn(),
    unmuteWave: jest.fn(),
    setPinnedDrop: jest.fn()
  }
}));
jest.mock('@/api/waves/wave-hub.schemas', () => ({
  ...jest.requireActual('@/api/waves/wave-hub.schemas'),
  legacyWaveCreation: jest.fn(),
  legacyWaveHubPatch: jest.fn()
}));
jest.mock('@/api/waves/wave-response-cache', () => ({
  ...jest.requireActual('@/api/waves/wave-response-cache'),
  invalidateAnonymousWaveResponse: jest.fn()
}));
jest.mock('@/api/waves/wave-score.service', () => ({
  ...jest.requireActual('@/api/waves/wave-score.service'),
  waveScoreService: { requestWaveScoreRefreshBestEffort: jest.fn() }
}));
jest.mock('@/api/waves/waves.api.db', () => ({
  ...jest.requireActual('@/api/waves/waves.api.db'),
  wavesApiDb: { findWaveById: jest.fn() }
}));
jest.mock('@/api/curations/curations.api.service', () => ({
  ...jest.requireActual('@/api/curations/curations.api.service'),
  curationsApiService: {
    createWaveCuration: jest.fn(),
    updateWaveCuration: jest.fn(),
    deleteWaveCuration: jest.fn()
  }
}));
jest.mock('@/api/community-members/user-groups.service', () => ({
  ...jest.requireActual('@/api/community-members/user-groups.service'),
  userGroupsService: {
    findOrCreateDirectMessageGroup: jest.fn(),
    getGroupsUserIsEligibleFor: jest.fn()
  }
}));
jest.mock('@/api/identities/identity.fetcher', () => ({
  identityFetcher: { getIdentityAndConsolidationsByIdentityKey: jest.fn() }
}));
jest.mock('@/profiles/abusiveness-check.service', () => ({
  ...jest.requireActual('@/profiles/abusiveness-check.service'),
  abusivenessCheckService: { checkRepPhrase: jest.fn() }
}));
jest.mock('@/rates/ratings.service', () => ({
  ...jest.requireActual('@/rates/ratings.service'),
  ratingsService: { updateRating: jest.fn() }
}));

const authContext = jest.mocked(getAuthenticationContext);
const waves = jest.mocked(waveApiService);
const curations = jest.mocked(curationsApiService);
const CREATOR_WALLET = '0x1111111111111111111111111111111111111111';
const RECIPIENT_WALLET = '0x2222222222222222222222222222222222222222';
const WAVE = { id: 'wave-1', name: 'A wave' };
const NO_PROFILE = 'Please create a profile first';

let server: Server;
let baseUrl: string;

function proxyContext(actions: ProfileProxyActionType[]) {
  return new AuthenticationContext({
    authenticatedWallet: '0xproxy',
    authenticatedProfileId: 'proxy-profile',
    roleProfileId: 'grantor-profile',
    activeProxyActions: actions.map((type, index) => ({
      id: `action-${index}`,
      type,
      credit_amount: null,
      credit_spent: null
    }))
  });
}
const EVERY_PROXY_ACTION = Object.values(ProfileProxyActionType);
const NO_ACTIONS: ProfileProxyActionType[] = [];

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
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
  jest.clearAllMocks();
  authContext.mockResolvedValue(AuthenticationContext.fromProfileId('member'));
});

describe('POST /waves', () => {
  const CHAT_WAVE = {
    wave: { type: 'CHAT' },
    chat: { scope: { group_id: null }, enabled: true },
    participation: { scope: { group_id: 'participants' } }
  };

  it('gives an old chat wave its participation group as chat group, with 200', async () => {
    jest.mocked(legacyWaveCreation).mockReturnValue(CHAT_WAVE as any);
    waves.createWave.mockResolvedValue(WAVE as any);

    await expect(call('POST', '/waves', { any: 'body' })).resolves.toEqual({
      status: 200,
      body: WAVE
    });
    expect(waves.createWave).toHaveBeenCalledWith(
      {
        ...CHAT_WAVE,
        chat: { scope: { group_id: 'participants' }, enabled: true }
      },
      false,
      expect.anything()
    );
  });

  it.each([
    [
      'a caller without a profile',
      AuthenticationContext.notAuthenticated(),
      NO_PROFILE
    ],
    [
      'a proxy without CREATE_WAVE',
      proxyContext(NO_ACTIONS),
      'Proxy is not allowed to create waves'
    ]
  ])('refuses %s with 403', async (_case, context, error) => {
    authContext.mockResolvedValue(context);
    await expect(call('POST', '/waves', {})).resolves.toEqual({
      status: 403,
      body: { error }
    });
    expect(waves.createWave).not.toHaveBeenCalled();
  });
});

describe('POST /waves/direct-message/new', () => {
  const originalCutoff = process.env.LEGACY_DM_DELETION_CUTOFF;

  beforeEach(() => {
    process.env.LEGACY_DM_DELETION_CUTOFF = '2999-01-01T00:00:00Z';
    authContext.mockResolvedValue(
      AuthenticationContext.fromProfileId('creator')
    );
    jest
      .mocked(identityFetcher.getIdentityAndConsolidationsByIdentityKey)
      .mockResolvedValue({
        id: 'creator',
        primary_wallet: CREATOR_WALLET,
        wallets: [{ wallet: CREATOR_WALLET }]
      } as any);
    jest
      .mocked(userGroupsService.findOrCreateDirectMessageGroup)
      .mockResolvedValue({ id: 'dm-group' } as any);
    waves.findOrCreateDirectMessageWave.mockResolvedValue({
      id: 'dm-wave'
    } as any);
  });

  afterAll(() => {
    if (originalCutoff === undefined) {
      delete process.env.LEGACY_DM_DELETION_CUTOFF;
    } else {
      process.env.LEGACY_DM_DELETION_CUTOFF = originalCutoff;
    }
  });

  function createDm(identityAddresses: unknown) {
    return call('POST', '/waves/direct-message/new', {
      identity_addresses: identityAddresses
    });
  }

  it('passes de-duplicated lowercase recipients to group creation, with 200', async () => {
    await expect(
      createDm([
        RECIPIENT_WALLET,
        RECIPIENT_WALLET.toUpperCase().replace('0X', '0x')
      ])
    ).resolves.toEqual({ status: 200, body: { id: 'dm-wave' } });
    expect(
      userGroupsService.findOrCreateDirectMessageGroup
    ).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'creator' }),
      [RECIPIENT_WALLET],
      expect.anything()
    );
  });

  it('rejects the creator own wallet as a recipient with 400', async () => {
    await expect(
      createDm([
        RECIPIENT_WALLET,
        CREATOR_WALLET.toUpperCase().replace('0X', '0x')
      ])
    ).resolves.toEqual({
      status: 400,
      body: { error: 'You cannot DM yourself.' }
    });
    expect(
      userGroupsService.findOrCreateDirectMessageGroup
    ).not.toHaveBeenCalled();
  });

  it('rejects recipients that are not wallet addresses with 400', async () => {
    expect((await createDm(['some-handle'])).status).toBe(400);
    expect(
      userGroupsService.findOrCreateDirectMessageGroup
    ).not.toHaveBeenCalled();
  });

  it('refuses a caller without a profile with 403, and a lost profile with 404', async () => {
    authContext.mockResolvedValueOnce(AuthenticationContext.notAuthenticated());
    await expect(createDm([RECIPIENT_WALLET])).resolves.toEqual({
      status: 403,
      body: { error: NO_PROFILE }
    });
    jest
      .mocked(identityFetcher.getIdentityAndConsolidationsByIdentityKey)
      .mockResolvedValueOnce(null);
    await expect(createDm([RECIPIENT_WALLET])).resolves.toEqual({
      status: 404,
      body: { error: 'Profile not found' }
    });
  });

  it('refuses a proxy without CREATE_WAVE with 403', async () => {
    authContext.mockResolvedValue(proxyContext(NO_ACTIONS));
    await expect(createDm([RECIPIENT_WALLET])).resolves.toEqual({
      status: 403,
      body: { error: 'Proxy is not allowed to create waves' }
    });
  });

  it('answers 403 LEGACY_DM_CLOSED after the cutoff', async () => {
    process.env.LEGACY_DM_DELETION_CUTOFF = '2000-01-01T00:00:00Z';
    const answer = await createDm([RECIPIENT_WALLET]);
    expect(answer.status).toBe(403);
    expect(answer.body).toEqual(
      expect.objectContaining({ code: 'LEGACY_DM_CLOSED' })
    );
    expect(
      userGroupsService.findOrCreateDirectMessageGroup
    ).not.toHaveBeenCalled();
  });
});

describe('POST and DELETE /waves/:id', () => {
  it('updates the wave hub, drops the anonymous copy and answers 200 with the wave', async () => {
    jest.mocked(legacyWaveHubPatch).mockReturnValue({ name: 'B' } as any);
    waves.updateWaveHub.mockResolvedValue(WAVE as any);

    await expect(call('POST', '/waves/wave-1', { name: 'B' })).resolves.toEqual(
      { status: 200, body: WAVE }
    );
    expect(waves.updateWaveHub).toHaveBeenCalledWith(
      'wave-1',
      { name: 'B' },
      expect.anything()
    );
    expect(invalidateAnonymousWaveResponse).toHaveBeenCalledWith('wave-1');
  });

  it('deletes the wave, drops the anonymous copy and answers 200 with {}', async () => {
    await expect(call('DELETE', '/waves/wave-1')).resolves.toEqual({
      status: 200,
      body: {}
    });
    expect(waves.deleteWave).toHaveBeenCalledWith('wave-1', expect.anything());
    expect(invalidateAnonymousWaveResponse).toHaveBeenCalledWith('wave-1');
  });
});

describe('POST and DELETE /waves/:id/subscriptions', () => {
  it.each([
    ['POST', 'addWaveSubscriptionActions'],
    ['DELETE', 'removeWaveSubscriptionActions']
  ] as const)(
    '%s changes the actions and answers 200 with them',
    async (method, fn) => {
      waves[fn].mockResolvedValue(['DROP_CREATED'] as any);
      await expect(
        call(method, '/waves/wave-1/subscriptions', {
          actions: ['DROP_CREATED']
        })
      ).resolves.toEqual({ status: 200, body: { actions: ['DROP_CREATED'] } });
      expect(waves[fn]).toHaveBeenCalledWith({
        waveId: 'wave-1',
        subscriber: 'member',
        actions: ['DROP_CREATED']
      });
      expect(
        waveScoreService.requestWaveScoreRefreshBestEffort
      ).toHaveBeenCalledWith(['wave-1'], expect.anything(), expect.anything());
    }
  );

  it.each([
    ['POST', NO_PROFILE, AuthenticationContext.notAuthenticated()],
    [
      'POST',
      'Proxy is not allowed to read waves or subscribe to them',
      proxyContext(NO_ACTIONS)
    ],
    [
      'DELETE',
      'Proxy is not allowed to read waves or unsubscribe for them',
      proxyContext(NO_ACTIONS)
    ]
  ])('%s refuses with 403 "%s"', async (method, error, context) => {
    authContext.mockResolvedValue(context);
    await expect(
      call(method, '/waves/wave-1/subscriptions', { actions: [] })
    ).resolves.toEqual({ status: 403, body: { error } });
  });

  it('answers an unknown action with 400', async () => {
    expect(
      (await call('POST', '/waves/wave-1/subscriptions', { actions: ['X'] }))
        .status
    ).toBe(400);
    expect(waves.addWaveSubscriptionActions).not.toHaveBeenCalled();
  });
});

describe('pins and mutes', () => {
  const ACTIONS = [
    ['POST', '/waves/wave-1/pins', 'pinWave', 'pin waves'],
    ['DELETE', '/waves/wave-1/pins', 'unPinWave', 'unpin waves'],
    ['POST', '/waves/wave-1/mute', 'muteWave', 'mute waves'],
    ['DELETE', '/waves/wave-1/mute', 'unmuteWave', 'unmute waves']
  ] as const;

  it.each(ACTIONS)('%s %s answers 200 with {}', async (method, path, fn) => {
    await expect(call(method, path)).resolves.toEqual({
      status: 200,
      body: {}
    });
    expect(waves[fn]).toHaveBeenCalledWith(
      { waveId: 'wave-1' },
      expect.anything()
    );
  });

  it.each(ACTIONS)(
    '%s %s refuses a proxy even with every action',
    async (method, path, fn, what) => {
      authContext.mockResolvedValue(proxyContext(EVERY_PROXY_ACTION));
      await expect(call(method, path)).resolves.toEqual({
        status: 403,
        body: { error: `Proxy is not allowed to ${what}` }
      });
      expect(waves[fn]).not.toHaveBeenCalled();
    }
  );

  it.each(ACTIONS)(
    '%s %s refuses a caller without a profile',
    async (method, path) => {
      authContext.mockResolvedValue(AuthenticationContext.notAuthenticated());
      await expect(call(method, path)).resolves.toEqual({
        status: 403,
        body: { error: NO_PROFILE }
      });
    }
  );
});

describe('POST /waves/:id/pinned-drop', () => {
  it('pins the drop and answers 200 with the wave', async () => {
    waves.setPinnedDrop.mockResolvedValue(WAVE as any);
    await expect(
      call('POST', '/waves/wave-1/pinned-drop', { drop_id: 'drop-1' })
    ).resolves.toEqual({ status: 200, body: WAVE });
    expect(waves.setPinnedDrop).toHaveBeenCalledWith(
      'wave-1',
      { drop_id: 'drop-1' },
      expect.anything()
    );
  });

  it('answers a body without drop_id with 400', async () => {
    expect((await call('POST', '/waves/wave-1/pinned-drop', {})).status).toBe(
      400
    );
    expect(waves.setPinnedDrop).not.toHaveBeenCalled();
  });
});

describe('wave curations', () => {
  const CURATION = { name: 'Best', group_id: 'curators' };

  it('creates, updates and deletes with 200', async () => {
    curations.createWaveCuration.mockResolvedValue({ id: 'c-1' } as any);
    curations.updateWaveCuration.mockResolvedValue({ id: 'c-1' } as any);

    await expect(
      call('POST', '/waves/wave-1/curations', CURATION)
    ).resolves.toEqual({ status: 200, body: { id: 'c-1' } });
    await expect(
      call('POST', '/waves/wave-1/curations/c-1', CURATION)
    ).resolves.toEqual({ status: 200, body: { id: 'c-1' } });
    await expect(
      call('DELETE', '/waves/wave-1/curations/c-1')
    ).resolves.toEqual({ status: 200, body: {} });
    expect(curations.updateWaveCuration).toHaveBeenCalledWith(
      'wave-1',
      'c-1',
      expect.objectContaining({ name: 'Best' }),
      expect.anything()
    );
    expect(curations.deleteWaveCuration).toHaveBeenCalledWith(
      'wave-1',
      'c-1',
      expect.anything()
    );
  });

  it.each(['/waves/wave-1/curations', '/waves/wave-1/curations/c-1'])(
    'POST %s answers an invalid curation with 400',
    async (path) => {
      expect((await call('POST', path, {})).status).toBe(400);
      expect(curations.createWaveCuration).not.toHaveBeenCalled();
      expect(curations.updateWaveCuration).not.toHaveBeenCalled();
    }
  );
});

describe('POST /waves/:id/rep/rating', () => {
  beforeEach(() => {
    jest
      .mocked(userGroupsService.getGroupsUserIsEligibleFor)
      .mockResolvedValue([]);
    jest.mocked(wavesApiDb.findWaveById).mockResolvedValue({
      ...aWave({ created_by: 'creator' }, { id: 'wave-1', name: 'A wave' }),
      visibility_group_id: null
    } as any);
    jest
      .mocked(abusivenessCheckService.checkRepPhrase)
      .mockResolvedValue({ status: 'ALLOWED' } as any);
  });

  it('rates the wave and answers 200 with {}', async () => {
    await expect(
      call('POST', '/waves/wave-1/rep/rating', {
        amount: 5,
        category: ' Builder '
      })
    ).resolves.toEqual({ status: 200, body: {} });
    expect(ratingsService.updateRating).toHaveBeenCalledWith(
      expect.objectContaining({
        rater_profile_id: 'member',
        matter_category: 'Builder',
        matter_target_id: 'wave-1',
        rating: 5
      }),
      expect.anything()
    );
  });

  it.each([
    [
      'a proxy',
      proxyContext(EVERY_PROXY_ACTION),
      'Proxy is not allowed to give Wave REP'
    ],
    [
      'a caller without a profile',
      AuthenticationContext.notAuthenticated(),
      NO_PROFILE
    ]
  ])('refuses %s with 403', async (_case, context, error) => {
    authContext.mockResolvedValue(context);
    await expect(
      call('POST', '/waves/wave-1/rep/rating', { amount: 5 })
    ).resolves.toEqual({ status: 403, body: { error } });
    expect(ratingsService.updateRating).not.toHaveBeenCalled();
  });

  it('answers its creator and a missing amount with 400', async () => {
    authContext.mockResolvedValue(
      AuthenticationContext.fromProfileId('creator')
    );
    await expect(
      call('POST', '/waves/wave-1/rep/rating', { amount: 5 })
    ).resolves.toEqual({
      status: 400,
      body: { error: 'Wave creator can not rate their own wave' }
    });
    expect((await call('POST', '/waves/wave-1/rep/rating', {})).status).toBe(
      400
    );
    expect(ratingsService.updateRating).not.toHaveBeenCalled();
  });
});
