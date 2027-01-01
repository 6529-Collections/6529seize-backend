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

import { getAuthenticationContext } from '@/api/auth/auth';
import { membershipEligibilityUnavailable } from '@/api/community-members/eligibility-unavailable';
import type { ApiIdentity } from '@/api/generated/models/ApiIdentity';
import type { ApiIdentityActivity } from '@/api/generated/models/ApiIdentityActivity';
import { ApiProfileClassification } from '@/api/generated/models/ApiProfileClassification';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { identitiesActivityApiService } from '@/api/identities/identities.activity.api.service';
import { handleSearchIdentities } from '@/api/identities/identities.handlers';
import { identitiesService } from '@/api/identities/identities.service';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { identityMutesApiService } from '@/api/identity-mutes/identity-mutes.api.service';
import { identityMutesDb } from '@/api/identity-mutes/identity-mutes.db';
import { AuthenticationContext } from '@/auth-context';
import { ProfileClassification } from '@/entities/IProfile';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import {
  ApiCompliantException,
  apiCompliantErrorBody,
  BadRequestException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import express from 'express';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

failOnResponseMismatches();

jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .lazySpecValidatorSet()
}));

const anonymous = AuthenticationContext.notAuthenticated();
const member = AuthenticationContext.fromProfileId('member');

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

async function get(path: string): Promise<{ status: number; body: unknown }> {
  return send('GET', path);
}

async function send(
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; body: unknown }> {
  const app = createTestApp();
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected test server to listen on a TCP port');
    }
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers:
        body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const proxy = new AuthenticationContext({
  authenticatedWallet: '0xproxy',
  authenticatedProfileId: 'proxy-profile',
  roleProfileId: 'grantor-profile',
  activeProxyActions: [
    {
      id: 'action-1',
      type: ProfileProxyActionType.READ_WAVE,
      credit_amount: null,
      credit_spent: null
    }
  ]
});

const identity = (id: string | null): ApiIdentity => ({
  id,
  chain_id: null,
  handle: id,
  normalised_handle: id,
  pfp: null,
  cic: 0,
  rep: 0,
  level: 0,
  tdh: 0,
  tdh_rate: 0,
  xtdh: 0,
  xtdh_rate: 0,
  consolidation_key: '0xabc',
  display: '0xabc',
  primary_wallet: '0xabc',
  banner1: null,
  banner2: null,
  classification: ApiProfileClassification.Pseudonym,
  sub_classification: null,
  active_main_stage_submission_ids: [],
  winner_main_stage_drop_ids: [],
  artist_of_prevote_cards: [],
  profile_wave_id: null,
  is_wave_creator: false
});

describe('identity routes on the generated router', () => {
  const validationEnv = {
    OPENAPI_REQUEST_VALIDATION: process.env.OPENAPI_REQUEST_VALIDATION,
    OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE:
      process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE
  };
  beforeAll(() => {
    process.env.OPENAPI_REQUEST_VALIDATION = 'log';
    process.env.OPENAPI_RESPONSE_VALIDATION_SAMPLE_RATE = '1';
  });
  afterAll(() => {
    for (const [name, value] of Object.entries(validationEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  beforeEach(() => {
    jest.mocked(getAuthenticationContext).mockResolvedValue(anonymous);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('GET /identities', () => {
    it('lists identities without a handle and passes optional filters', async () => {
      const search = jest
        .spyOn(identitiesService, 'searchIdentities')
        .mockResolvedValue([]);
      const query = new URLSearchParams({
        classification: ProfileClassification.ORGANIZATION,
        subclassification: '  Arts & Culture: Museum  '
      });

      await expect(get(`/identities?${query}`)).resolves.toEqual({
        status: 200,
        body: []
      });
      expect(search).toHaveBeenCalledWith(
        {
          handle: null,
          search: null,
          only_profile_owners: false,
          limit: 20,
          wave_id: null,
          group_id: null,
          classification: ProfileClassification.ORGANIZATION,
          subclassification: 'Arts & Culture: Museum'
        },
        expect.objectContaining({ authenticationContext: anonymous })
      );
    });

    it('passes a trimmed handle, the limit, the wave and the group', async () => {
      const search = jest
        .spyOn(identitiesService, 'searchIdentities')
        .mockResolvedValue([]);

      await expect(
        get('/identities?handle=%20Punk%20&limit=5&wave_id=w1&group_id=g1')
      ).resolves.toMatchObject({ status: 200 });
      expect(search).toHaveBeenCalledWith(
        {
          handle: 'Punk',
          search: null,
          only_profile_owners: false,
          limit: 5,
          wave_id: 'w1',
          group_id: 'g1',
          classification: null,
          subclassification: null
        },
        expect.anything()
      );
    });

    it('passes a trimmed search and only_profile_owners', async () => {
      const search = jest
        .spyOn(identitiesService, 'searchIdentities')
        .mockResolvedValue([identity('punk')]);

      await expect(
        get('/identities?search=%20Punk.eth%20&only_profile_owners=true')
      ).resolves.toEqual({ status: 200, body: [identity('punk')] });
      expect(search).toHaveBeenCalledWith(
        {
          handle: null,
          search: 'Punk.eth',
          only_profile_owners: true,
          limit: 20,
          wave_id: null,
          group_id: null,
          classification: null,
          subclassification: null
        },
        expect.anything()
      );
    });

    it.each(['false', '1', ''])(
      'keeps wallets without a profile for only_profile_owners=%s',
      async (value) => {
        const search = jest
          .spyOn(identitiesService, 'searchIdentities')
          .mockResolvedValue([]);

        await get(`/identities?search=punk&only_profile_owners=${value}`);

        expect(search).toHaveBeenCalledWith(
          expect.objectContaining({ only_profile_owners: false }),
          expect.anything()
        );
      }
    );

    // 85% of production requests send a `page` the route does not read.
    it('ignores a page parameter and reads a non-number limit as 20', async () => {
      const search = jest
        .spyOn(identitiesService, 'searchIdentities')
        .mockResolvedValue([]);

      await expect(get('/identities?page=3&limit=abc')).resolves.toEqual({
        status: 200,
        body: []
      });
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({ handle: null, limit: 20 }),
        expect.anything()
      );
    });

    it.each([
      ['handle=ab', 'Handle must be at least 3 characters.'],
      ['handle=%20%20ab%20', 'Handle must be at least 3 characters.'],
      ['search=ab', 'Search must be between 3 and 100 characters.'],
      ['search=%20%20ab%20', 'Search must be between 3 and 100 characters.'],
      [
        `search=${'a'.repeat(101)}`,
        'Search must be between 3 and 100 characters.'
      ],
      ['search=punk&handle=punk', 'Send search or handle, not both.'],
      ['limit=0', 'Limit must be between 1 and 100.'],
      ['limit=101', 'Limit must be between 1 and 100.']
    ])('refuses %s with 400', async (query, error) => {
      const search = jest.spyOn(identitiesService, 'searchIdentities');

      await expect(get(`/identities?${query}`)).resolves.toEqual({
        status: 400,
        body: { error }
      });
      expect(search).not.toHaveBeenCalled();
    });

    it.each(['classification=UNKNOWN', 'subclassification='])(
      'refuses %s with 400',
      async (query) => {
        const search = jest.spyOn(identitiesService, 'searchIdentities');

        await expect(get(`/identities?${query}`)).resolves.toMatchObject({
          status: 400
        });
        expect(search).not.toHaveBeenCalled();
      }
    );

    it('passes the 403, 404 and 503 the search sends', async () => {
      const search = jest.spyOn(identitiesService, 'searchIdentities');
      search.mockRejectedValueOnce(new ForbiddenException('not a member'));
      await expect(get('/identities?group_id=g1')).resolves.toEqual({
        status: 403,
        body: { error: 'not a member' }
      });
      search.mockRejectedValueOnce(new NotFoundException('no wave'));
      await expect(get('/identities?wave_id=w1')).resolves.toEqual({
        status: 404,
        body: { error: 'no wave' }
      });
      search.mockRejectedValueOnce(membershipEligibilityUnavailable('test'));
      await expect(get('/identities?wave_id=w1')).resolves.toMatchObject({
        status: 503
      });
    });

    // The old route tested the raw query value, so any value (even "false")
    // leaves the caller out. Kept as it was.
    it.each(['true', 'false', '1'])(
      'leaves the caller out for ignore_authenticated_user=%s',
      async (value) => {
        jest.mocked(getAuthenticationContext).mockResolvedValue(member);
        jest
          .spyOn(identitiesService, 'searchIdentities')
          .mockResolvedValue([identity('member'), identity('other')]);

        const { body } = await get(
          `/identities?handle=abc&ignore_authenticated_user=${value}`
        );

        expect(body).toEqual([identity('other')]);
      }
    );

    it('keeps wallets without a profile when a caller without a profile sets ignore_authenticated_user', async () => {
      jest
        .spyOn(identitiesService, 'searchIdentities')
        .mockResolvedValue([identity(null), identity('other')]);

      const { body } = await get(
        '/identities?search=abc&ignore_authenticated_user=true'
      );

      expect(body).toEqual([identity(null), identity('other')]);
    });

    it('leaves only the caller out of a search that finds wallets without a profile', async () => {
      jest.mocked(getAuthenticationContext).mockResolvedValue(member);
      jest
        .spyOn(identitiesService, 'searchIdentities')
        .mockResolvedValue([identity('member'), identity(null)]);

      const { body } = await get(
        '/identities?search=abc&ignore_authenticated_user=true'
      );

      expect(body).toEqual([identity(null)]);
    });

    it('keeps the caller without ignore_authenticated_user', async () => {
      jest.mocked(getAuthenticationContext).mockResolvedValue(member);
      jest
        .spyOn(identitiesService, 'searchIdentities')
        .mockResolvedValue([identity('member'), identity('other')]);

      await expect(
        handleSearchIdentities({ query: { handle: 'abc' } } as never)
      ).resolves.toEqual([identity('member'), identity('other')]);
    });
  });

  describe('GET /identities/by-wallet/{wallet}', () => {
    it('looks the wallet up in lower case', async () => {
      const lookup = jest
        .spyOn(identityFetcher, 'getIdentityAndConsolidationsByIdentityKey')
        .mockResolvedValue(identity('member'));

      await expect(
        get('/identities/by-wallet/0xABCDEF0123456789abcdef0123456789ABCDEF01')
      ).resolves.toEqual({ status: 200, body: identity('member') });
      expect(lookup).toHaveBeenCalledWith(
        { identityKey: '0xabcdef0123456789abcdef0123456789abcdef01' },
        { timer: undefined, profileDisplay: true }
      );
    });

    it.each(['punk6529', '6529', '0x1234'])(
      'refuses %s with 400',
      async (wallet) => {
        const lookup = jest.spyOn(
          identityFetcher,
          'getIdentityAndConsolidationsByIdentityKey'
        );

        await expect(get(`/identities/by-wallet/${wallet}`)).resolves.toEqual({
          status: 400,
          body: { error: `Invalid wallet ${wallet}` }
        });
        expect(lookup).not.toHaveBeenCalled();
      }
    );

    it('answers 404 when the lookup finds nothing', async () => {
      jest
        .spyOn(identityFetcher, 'getIdentityAndConsolidationsByIdentityKey')
        .mockResolvedValue(null);
      const wallet = '0x0000000000000000000000000000000000000001';

      await expect(get(`/identities/by-wallet/${wallet}`)).resolves.toEqual({
        status: 404,
        body: { error: `Identity ${wallet} not found` }
      });
    });
  });

  describe('GET /identities/{identity_key}', () => {
    it.each([
      ['punk6529', 'punk6529'],
      ['Punk6529', 'punk6529'],
      [
        '0xABCDEF0123456789abcdef0123456789ABCDEF01',
        '0xabcdef0123456789abcdef0123456789abcdef01'
      ],
      [
        'id-0xABCDEF0123456789abcdef0123456789ABCDEF01',
        'id-0xabcdef0123456789abcdef0123456789abcdef01'
      ],
      [
        '9A3E4F1C-1D2B-4C5D-8E6F-0123456789AB',
        '9a3e4f1c-1d2b-4c5d-8e6f-0123456789ab'
      ],
      ['Punk6529.eth', 'punk6529.eth'],
      ['by-wallet', 'by-wallet'],
      ['punk%206529', 'punk 6529']
    ])('looks %s up as %s', async (key, identityKey) => {
      const lookup = jest
        .spyOn(identityFetcher, 'getIdentityAndConsolidationsByIdentityKey')
        .mockResolvedValue(identity('member'));

      await expect(get(`/identities/${key}`)).resolves.toEqual({
        status: 200,
        body: identity('member')
      });
      expect(lookup).toHaveBeenCalledWith(
        { identityKey },
        { timer: undefined, profileDisplay: true }
      );
    });

    it('returns an identity with a null id as the lookup gives it', async () => {
      jest
        .spyOn(identityFetcher, 'getIdentityAndConsolidationsByIdentityKey')
        .mockResolvedValue(identity(null));

      await expect(
        get('/identities/0x0000000000000000000000000000000000000001')
      ).resolves.toEqual({ status: 200, body: identity(null) });
    });

    it('answers 404 with the key in lower case when the lookup finds nothing', async () => {
      jest
        .spyOn(identityFetcher, 'getIdentityAndConsolidationsByIdentityKey')
        .mockResolvedValue(null);

      await expect(get('/identities/No-Such-Identity')).resolves.toEqual({
        status: 404,
        body: { error: 'Identity no-such-identity not found' }
      });
    });
  });

  describe('GET /identities/{id}/activity', () => {
    it('passes the key as given and returns the counts', async () => {
      const activity: ApiIdentityActivity = {
        last_date: '19.12.2026',
        date_samples: new Array<number>(365).fill(0)
      };
      const read = jest
        .spyOn(identitiesActivityApiService, 'getIdentityActivity')
        .mockResolvedValue(activity);

      await expect(get('/identities/Punk6529/activity')).resolves.toEqual({
        status: 200,
        body: activity
      });
      expect(read).toHaveBeenCalledWith(
        { identity: 'Punk6529' },
        { timer: undefined }
      );
    });

    it('passes the 404 for an unknown key', async () => {
      jest
        .spyOn(identitiesActivityApiService, 'getIdentityActivity')
        .mockRejectedValue(new NotFoundException('Profile not found'));

      await expect(get('/identities/nobody/activity')).resolves.toEqual({
        status: 404,
        body: { error: 'Profile not found' }
      });
    });
  });

  describe('GET /identities/{id}/mute', () => {
    it('passes the key and the caller and returns the state', async () => {
      jest.mocked(getAuthenticationContext).mockResolvedValue(member);
      const read = jest
        .spyOn(identityMutesApiService, 'getIdentityMuteState')
        .mockResolvedValue({ muted: true });

      await expect(get('/identities/Target/mute')).resolves.toEqual({
        status: 200,
        body: { muted: true }
      });
      expect(read).toHaveBeenCalledWith('Target', {
        authenticationContext: member,
        timer: undefined
      });
    });

    it.each([
      [400, new BadRequestException(`You can't mute your own profile`)],
      [403, new ForbiddenException('Please create a profile first')],
      [404, new NotFoundException('Identity not found')]
    ])('passes the %s the service sends', async (status, error) => {
      jest
        .spyOn(identityMutesApiService, 'getIdentityMuteState')
        .mockRejectedValue(error);

      await expect(get('/identities/target/mute')).resolves.toEqual({
        status,
        body: { error: error.message }
      });
    });
  });

  describe('GET /identities/{id}/subscriptions', () => {
    it('refuses a caller without a profile with 403', async () => {
      const lookup = jest.spyOn(identityFetcher, 'getProfileIdByIdentityKey');

      await expect(get('/identities/target/subscriptions')).resolves.toEqual({
        status: 403,
        body: { error: 'Please create a profile first' }
      });
      expect(lookup).not.toHaveBeenCalled();
    });

    it('refuses a proxy session with 403 before any lookup', async () => {
      jest.mocked(getAuthenticationContext).mockResolvedValue(
        new AuthenticationContext({
          authenticatedWallet: '0xproxy',
          authenticatedProfileId: 'proxy-profile',
          roleProfileId: 'grantor-profile',
          activeProxyActions: [
            {
              id: 'action-1',
              type: ProfileProxyActionType.READ_WAVE,
              credit_amount: null,
              credit_spent: null
            }
          ]
        })
      );
      const lookup = jest.spyOn(identityFetcher, 'getProfileIdByIdentityKey');

      await expect(get('/identities/target/subscriptions')).resolves.toEqual({
        status: 403,
        body: { error: 'Proxies cannot manage identity subscriptions' }
      });
      expect(lookup).not.toHaveBeenCalled();
    });

    it('returns the actions and the reverse follow', async () => {
      jest.mocked(getAuthenticationContext).mockResolvedValue(member);
      jest
        .spyOn(identityFetcher, 'getProfileIdByIdentityKey')
        .mockResolvedValue('member');
      jest
        .spyOn(identityFetcher, 'getOverviewsByIds')
        .mockResolvedValue({ member: { subscribed_actions: [] } as never });

      await expect(get('/identities/me/subscriptions')).resolves.toEqual({
        status: 200,
        body: { actions: [], follows_viewer: false }
      });
    });
  });

  describe.each([
    ['POST', 'muteIdentity', true],
    ['DELETE', 'unmuteIdentity', false]
  ] as const)('%s /identities/{id}/mute', (method, write, muted) => {
    it('passes the key and the caller and returns the state', async () => {
      jest.mocked(getAuthenticationContext).mockResolvedValue(member);
      const change = jest
        .spyOn(identityMutesApiService, write)
        .mockResolvedValue({ muted });

      await expect(send(method, '/identities/Target/mute')).resolves.toEqual({
        status: 200,
        body: { muted }
      });
      expect(change).toHaveBeenCalledWith('Target', {
        authenticationContext: member,
        timer: undefined
      });
    });

    it.each([
      [anonymous, 403, 'Please create a profile first'],
      [proxy, 403, 'Proxies cannot manage identity mutes'],
      [member, 400, "You can't mute your own profile"]
    ])('refuses with %#: %s before writing', async (context, status, error) => {
      jest.mocked(getAuthenticationContext).mockResolvedValue(context);
      jest
        .spyOn(identityFetcher, 'getProfileIdByIdentityKeyOrThrow')
        .mockResolvedValue('member');
      const db = jest.spyOn(identityMutesDb, write);

      await expect(send(method, '/identities/me/mute')).resolves.toEqual({
        status,
        body: { error }
      });
      expect(db).not.toHaveBeenCalled();
    });

    it('refuses an unknown identity with 404 before writing', async () => {
      jest.mocked(getAuthenticationContext).mockResolvedValue(member);
      jest
        .spyOn(identityFetcher, 'getProfileIdByIdentityKeyOrThrow')
        .mockRejectedValue(new NotFoundException('Identity nobody not found'));
      const db = jest.spyOn(identityMutesDb, write);

      await expect(send(method, '/identities/nobody/mute')).resolves.toEqual({
        status: 404,
        body: { error: 'Identity nobody not found' }
      });
      expect(db).not.toHaveBeenCalled();
    });
  });

  describe.each([
    ['POST', 'addIdentitySubscriptionActions', ['DROP_CREATED', 'DROP_VOTED']],
    ['DELETE', 'removeIdentitySubscriptionActions', ['DROP_CREATED']]
  ] as const)('%s /identities/{id}/subscriptions', (method, write, passed) => {
    it('passes the actions for the target wallet', async () => {
      jest.mocked(getAuthenticationContext).mockResolvedValue(member);
      const lookup = jest
        .spyOn(identityFetcher, 'getIdentityAndConsolidationsByIdentityKey')
        .mockResolvedValue({ primary_wallet: '0xtarget' } as never);
      const change = jest
        .spyOn(identitiesService, write)
        .mockResolvedValue(['DROP_CREATED'] as never);

      await expect(
        send(method, '/identities/Target/subscriptions', {
          actions: ['DROP_CREATED', 'DROP_VOTED']
        })
      ).resolves.toEqual({ status: 200, body: { actions: ['DROP_CREATED'] } });
      expect(lookup).toHaveBeenCalledWith(
        { identityKey: 'Target' },
        { timer: undefined, authenticationContext: member }
      );
      expect(change).toHaveBeenCalledWith({
        identityAddress: '0xtarget',
        subscriber: 'member',
        actions: passed
      });
    });

    it.each([
      [anonymous, 403, 'Please create a profile first', {}],
      [proxy, 403, 'Proxies cannot manage identity subscriptions', {}],
      [member, 400, '"actions" is required', {}],
      [member, 400, undefined, { actions: ['NOT_AN_ACTION'] }],
      [member, 400, undefined, { actions: [], extra: true }]
    ])(
      'refuses with %#: %s before any lookup',
      async (context, status, error, body) => {
        jest.mocked(getAuthenticationContext).mockResolvedValue(context);
        const lookup = jest.spyOn(
          identityFetcher,
          'getIdentityAndConsolidationsByIdentityKey'
        );
        const change = jest.spyOn(identitiesService, write);

        const response = await send(
          method,
          '/identities/target/subscriptions',
          body
        );
        expect(response.status).toBe(status);
        if (error) expect(response.body).toEqual({ error });
        expect(lookup).not.toHaveBeenCalled();
        expect(change).not.toHaveBeenCalled();
      }
    );

    it('refuses an identity with no wallet with 404', async () => {
      jest.mocked(getAuthenticationContext).mockResolvedValue(member);
      jest
        .spyOn(identityFetcher, 'getIdentityAndConsolidationsByIdentityKey')
        .mockResolvedValue(null);
      const change = jest.spyOn(identitiesService, write);

      await expect(
        send(method, '/identities/nobody/subscriptions', { actions: [] })
      ).resolves.toEqual({
        status: 404,
        body: { error: 'Identity nobody not found' }
      });
      expect(change).not.toHaveBeenCalled();
    });

    it('passes the refusals the service sends', async () => {
      jest.mocked(getAuthenticationContext).mockResolvedValue(member);
      jest
        .spyOn(identityFetcher, 'getIdentityAndConsolidationsByIdentityKey')
        .mockResolvedValue({ primary_wallet: '0xtarget' } as never);
      const error = new BadRequestException(
        `You can't follow a profile you have blocked`
      );
      jest.spyOn(identitiesService, write).mockRejectedValue(error);

      await expect(
        send(method, '/identities/target/subscriptions', { actions: [] })
      ).resolves.toEqual({ status: 400, body: { error: error.message } });
    });
  });
});
