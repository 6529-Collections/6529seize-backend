import { Server } from 'node:http';
import express, { NextFunction, Request, Response } from 'express';

jest.mock('@/api/auth/auth', () => ({
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getAuthenticationContext: jest.fn()
}));

import { ApiCicStatementGroup } from '@/api/generated/models/ApiCicStatementGroup';
import { ApiProfileClassification } from '@/api/generated/models/ApiProfileClassification';
import type { ApiProfileMin } from '@/api/generated/models/ApiProfileMin';
import type { ApiProfileProxy } from '@/api/generated/models/ApiProfileProxy';
import { ApiProfileProxyActionType } from '@/api/generated/models/ApiProfileProxyActionType';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { DEFAULT_MAX_SIZE, PageSortDirection } from '@/api/page-request';
import { collectedService } from '@/api/profiles/collected/collected.service';
import {
  CardSeizedStatus,
  CollectionType
} from '@/api/profiles/collected/collected.types';
import { profileWavesApiService } from '@/api/profiles/profile-waves.api.service';
import { profileProxyApiService } from '@/api/proxies/proxy.api.service';
import { cicService } from '@/cic/cic.service';
import { moderationPresentationService } from '@/content-moderation/moderation-presentation.service';
import { CicStatement, CicStatementGroup } from '@/entities/ICICStatement';
import {
  ApiCompliantException,
  apiCompliantErrorBody,
  NotFoundException
} from '@/exceptions';
import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const responseContract = failOnResponseMismatches();

jest.mock('@/api/generated/routes/openapi-operation-contracts', () => ({
  ...jest.requireActual('@/api/generated/routes/openapi-operation-contracts'),
  loadOpenApiValidators: () =>
    jest
      .requireActual('@/api/openapi-validation/spec-validators-for-tests')
      .lazySpecValidatorSet()
}));

function createTestApp() {
  const app = express();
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

async function get(path: string): Promise<{
  status: number;
  body: any;
  display: string | null;
}> {
  const server = await new Promise<Server>((resolve) => {
    const listening = createTestApp().listen(0, '127.0.0.1', () =>
      resolve(listening)
    );
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected test server to listen on a TCP port');
    }
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`);
    return {
      status: response.status,
      body: await response.json(),
      display: response.headers.get('x-6529-display')
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const profileMin = (id: string, handle: string): ApiProfileMin => ({
  id,
  chain_id: null,
  handle,
  pfp: null,
  banner1_color: null,
  banner2_color: null,
  cic: 0,
  rep: 0,
  tdh: 0,
  tdh_rate: 0,
  xtdh: 0,
  xtdh_rate: 0,
  level: 0,
  classification: ApiProfileClassification.Pseudonym,
  sub_classification: null,
  primary_address: '0x0000000000000000000000000000000000000001',
  subscribed_actions: [],
  archived: false,
  active_main_stage_submission_ids: [],
  winner_main_stage_drop_ids: [],
  artist_of_prevote_cards: [],
  profile_wave_id: null,
  is_wave_creator: false
});

const proxyRows: ApiProfileProxy[] = [
  {
    id: 'proxy-1',
    granted_to: profileMin('00000000-0000-4000-8000-000000000002', 'grantee'),
    created_at: 1_700_000_000_000,
    created_by: profileMin('00000000-0000-4000-8000-000000000001', 'grantor'),
    actions: [
      {
        id: 'action-1',
        proxy_id: 'proxy-1',
        action_type: ApiProfileProxyActionType.ReadWave,
        credit_amount: null,
        credit_spent: null,
        start_time: 1_700_000_000_000,
        end_time: null,
        created_at: 1_700_000_000_000,
        accepted_at: 1_700_000_000_000,
        rejected_at: null,
        revoked_at: null,
        is_active: true
      }
    ]
  }
];

function profileFound(id = 'profile-1') {
  return jest
    .spyOn(identityFetcher, 'getProfileIdByIdentityKeyOrThrow')
    .mockResolvedValue(id);
}

function profileMissing() {
  return jest
    .spyOn(identityFetcher, 'getProfileIdByIdentityKeyOrThrow')
    .mockImplementation(async ({ identityKey }) => {
      throw new NotFoundException(
        `Profile not found for identity ${identityKey}`
      );
    });
}

describe('profile reads on the generated router', () => {
  const validationEnv = process.env.OPENAPI_REQUEST_VALIDATION;
  beforeAll(() => {
    process.env.OPENAPI_REQUEST_VALIDATION = 'log';
  });
  afterAll(() => {
    if (validationEnv === undefined)
      delete process.env.OPENAPI_REQUEST_VALIDATION;
    else process.env.OPENAPI_REQUEST_VALIDATION = validationEnv;
  });
  afterEach(() => jest.restoreAllMocks());

  describe('proxies', () => {
    it.each([
      [
        '/profiles/Punk6529/proxies',
        'getProfileReceivedAndGrantedProxies',
        { profile_id: 'profile-1' }
      ],
      [
        '/profiles/Punk6529/proxies/received',
        'getProfileReceivedProfileProxies',
        { target_id: 'profile-1' }
      ],
      [
        '/profiles/Punk6529/proxies/granted',
        'getProfileGrantedProfileProxies',
        { created_by: 'profile-1' }
      ]
    ] as const)(
      'GET %s resolves the identity as sent and lists its proxies',
      async (path, method, filter) => {
        const resolve = profileFound();
        const list = jest
          .spyOn(profileProxyApiService, method)
          .mockResolvedValue(proxyRows);

        await expect(get(path)).resolves.toEqual({
          status: 200,
          body: proxyRows,
          display: null
        });
        expect(resolve).toHaveBeenCalledWith(
          { identityKey: 'Punk6529' },
          expect.anything()
        );
        expect(list).toHaveBeenCalledWith(filter);
      }
    );

    it.each([
      '/profiles/nobody/proxies',
      '/profiles/nobody/proxies/received',
      '/profiles/nobody/proxies/granted'
    ])('GET %s answers 404 for an unknown identity', async (path) => {
      profileMissing();
      const listAll = jest.spyOn(
        profileProxyApiService,
        'getProfileReceivedAndGrantedProxies'
      );

      await expect(get(path)).resolves.toEqual({
        status: 404,
        body: { error: 'Profile not found for identity nobody' },
        display: null
      });
      expect(listAll).not.toHaveBeenCalled();
    });
  });

  describe('GET /profiles/:identity/cic/statements', () => {
    const stored: CicStatement[] = [
      {
        id: 'statement-1',
        profile_id: 'profile-1',
        statement_group: CicStatementGroup.SOCIAL_MEDIA_ACCOUNT,
        statement_type: 'X',
        statement_comment: null,
        statement_value: 'https://x.com/punk6529',
        crated_at: new Date('2024-01-02T03:04:05.000Z')
      },
      {
        id: 'statement-2',
        profile_id: 'profile-1',
        statement_group: CicStatementGroup.CONTACT,
        statement_type: 'EMAIL',
        statement_comment: 'work',
        statement_value: 'hidden by moderation',
        crated_at: new Date('2024-02-03T04:05:06.000Z')
      }
    ];

    it('returns the statements as moderation shows them, marked finalized', async () => {
      const resolve = jest
        .spyOn(identityFetcher, 'getProfileIdByIdentityKey')
        .mockResolvedValue('profile-1');
      const read = jest
        .spyOn(cicService, 'getCicStatementsByProfileId')
        .mockResolvedValue(stored);
      const shown = [stored[0]];
      const moderate = jest
        .spyOn(moderationPresentationService, 'cicStatements')
        .mockResolvedValue(shown);

      await expect(get('/profiles/Punk6529/cic/statements')).resolves.toEqual({
        status: 200,
        body: [
          {
            ...stored[0],
            statement_group: ApiCicStatementGroup.SocialMediaAccount,
            crated_at: '2024-01-02T03:04:05.000Z'
          }
        ],
        display: 'finalized'
      });
      expect(resolve).toHaveBeenCalledWith(
        { identityKey: 'punk6529' },
        expect.anything()
      );
      expect(read).toHaveBeenCalledWith('profile-1');
      expect(moderate).toHaveBeenCalledWith(stored, expect.anything());
    });

    it('answers an unknown identity with an empty list, marked finalized', async () => {
      jest
        .spyOn(identityFetcher, 'getProfileIdByIdentityKey')
        .mockResolvedValue(null);
      const read = jest.spyOn(cicService, 'getCicStatementsByProfileId');
      const moderate = jest.spyOn(
        moderationPresentationService,
        'cicStatements'
      );

      await expect(get('/profiles/nobody/cic/statements')).resolves.toEqual({
        status: 200,
        body: [],
        display: 'finalized'
      });
      expect(read).not.toHaveBeenCalled();
      expect(moderate).not.toHaveBeenCalled();
    });

    it('marks an error answer finalized too', async () => {
      jest
        .spyOn(identityFetcher, 'getProfileIdByIdentityKey')
        .mockResolvedValue('profile-1');
      jest
        .spyOn(cicService, 'getCicStatementsByProfileId')
        .mockRejectedValue(new NotFoundException('Profile profile-1 gone'));

      await expect(get('/profiles/punk6529/cic/statements')).resolves.toEqual({
        status: 404,
        body: { error: 'Profile profile-1 gone' },
        display: 'finalized'
      });
    });
  });

  describe('GET /profiles/:identity/cic/statements/:statement_id', () => {
    const stored: CicStatement = {
      id: 'statement-1',
      profile_id: 'profile-1',
      statement_group: CicStatementGroup.SOCIAL_MEDIA_ACCOUNT,
      statement_type: 'X',
      statement_comment: null,
      statement_value: 'https://x.com/punk6529',
      crated_at: new Date('2024-01-02T03:04:05.000Z')
    };

    it('returns the statement as moderation shows it, marked finalized', async () => {
      const resolve = profileFound();
      const read = jest
        .spyOn(cicService, 'getCicStatementByIdAndProfileIdOrThrow')
        .mockResolvedValue(stored);
      const shown = { ...stored, statement_value: 'shown value' };
      const moderate = jest
        .spyOn(moderationPresentationService, 'cicStatements')
        .mockResolvedValue([shown]);

      await expect(
        get('/profiles/Punk6529/cic/statements/statement-1')
      ).resolves.toEqual({
        status: 200,
        body: {
          ...shown,
          statement_group: ApiCicStatementGroup.SocialMediaAccount,
          crated_at: '2024-01-02T03:04:05.000Z'
        },
        display: 'finalized'
      });
      expect(resolve).toHaveBeenCalledWith(
        { identityKey: 'punk6529' },
        expect.anything()
      );
      expect(read).toHaveBeenCalledWith({
        id: 'statement-1',
        profile_id: 'profile-1'
      });
      expect(moderate).toHaveBeenCalledWith([stored], expect.anything());
    });

    it('marks a 404 for an unknown identity finalized too', async () => {
      profileMissing();
      const read = jest.spyOn(
        cicService,
        'getCicStatementByIdAndProfileIdOrThrow'
      );

      await expect(
        get('/profiles/Nobody/cic/statements/statement-1')
      ).resolves.toEqual({
        status: 404,
        body: { error: 'Profile not found for identity nobody' },
        display: 'finalized'
      });
      expect(read).not.toHaveBeenCalled();
    });

    it('marks a 404 for an unknown statement finalized too', async () => {
      profileFound();
      jest
        .spyOn(cicService, 'getCicStatementByIdAndProfileIdOrThrow')
        .mockRejectedValue(
          new NotFoundException(
            'CIC statement nope not found for profile profile-1'
          )
        );

      await expect(
        get('/profiles/punk6529/cic/statements/nope')
      ).resolves.toEqual({
        status: 404,
        body: { error: 'CIC statement nope not found for profile profile-1' },
        display: 'finalized'
      });
    });
  });

  describe('GET /profiles/:identity/wave', () => {
    it('reads the profile wave by the lower-cased identity', async () => {
      const wave = { profile_wave_id: 'wave-1', profile_curation_id: null };
      const read = jest
        .spyOn(profileWavesApiService, 'getProfileWave')
        .mockResolvedValue(wave);

      await expect(get('/profiles/Punk6529/wave')).resolves.toEqual({
        status: 200,
        body: wave,
        display: null
      });
      expect(read).toHaveBeenCalledWith('punk6529', expect.anything());
    });

    it('answers 404 for an unknown identity', async () => {
      jest
        .spyOn(profileWavesApiService, 'getProfileWave')
        .mockRejectedValue(
          new NotFoundException('Profile not found for identity nobody')
        );

      await expect(get('/profiles/nobody/wave')).resolves.toEqual({
        status: 404,
        body: { error: 'Profile not found for identity nobody' },
        display: null
      });
    });
  });

  describe('GET /profiles/:identity/collected', () => {
    const page = { count: 0, page: 1, next: false, data: [] };

    it('fills the old defaults and keeps the identity as sent', async () => {
      const read = jest
        .spyOn(collectedService, 'getCollectedCards')
        .mockResolvedValue(page);

      await expect(get('/profiles/Punk6529/collected')).resolves.toEqual({
        status: 200,
        body: page,
        display: null
      });
      expect(read).toHaveBeenCalledWith({
        identity: 'Punk6529',
        account_for_consolidations: true,
        seized: CardSeizedStatus.ALL,
        page: 1,
        page_size: 50,
        sort_direction: PageSortDirection.ASC,
        sort: 'token_id'
      });
    });

    it('passes the filters the web app sends', async () => {
      const read = jest
        .spyOn(collectedService, 'getCollectedCards')
        .mockResolvedValue(page);

      await get(
        '/profiles/punk6529/collected?collection=MEMES&account_for_consolidations=false&seized=SEIZED&szn=3&page=2&page_size=24&sort_direction=DESC&sort=tdh'
      );

      expect(read).toHaveBeenCalledWith({
        identity: 'punk6529',
        collection: CollectionType.MEMES,
        account_for_consolidations: false,
        seized: CardSeizedStatus.SEIZED,
        szn: '3',
        page: 2,
        page_size: 24,
        sort_direction: PageSortDirection.DESC,
        sort: 'tdh'
      });
    });

    it.each([
      ['sort=balance', '"sort" must be one of [token_id, tdh, rank]'],
      [
        `page_size=${DEFAULT_MAX_SIZE + 1}`,
        `"page_size" must be less than or equal to ${DEFAULT_MAX_SIZE}`
      ],
      ['page=0', '"page" must be a positive number']
    ])('answers 400 for %s, before any read', async (query, error) => {
      const read = jest.spyOn(collectedService, 'getCollectedCards');

      await expect(
        get(`/profiles/punk6529/collected?${query}`)
      ).resolves.toEqual({
        status: 400,
        body: { error },
        display: null
      });
      expect(read).not.toHaveBeenCalled();
    });
  });
});
