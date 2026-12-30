jest.mock('@/api/auth/auth', () => ({
  maybeAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getAuthenticationContext: jest.fn()
}));

import express from 'express';
import { getAuthenticationContext } from '@/api/auth/auth';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { e2eeDb } from '@/e2ee/e2ee.db';
import { ApiCompliantException, apiCompliantErrorBody } from '@/exceptions';
import { E2EE_PQ_VECTORS } from '@/tests/fixtures/e2ee-pq.fixture';
import fc from 'fast-check';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { ChainKind } from '@/chain-ids/chain-id.resolver';
import { chainIdInputs } from '@/api/chain-ids/chain-id-inputs.middleware';
import { nativeCompetitionId } from '@/waves-chain-mirror/waves-chain-mirror.ids';

const chainId = (byte: string) => `0x${byte.repeat(32)}`;

const WAVE = chainId('a1');
const WAVE_ID = '842962c6-1996-4e1e-816b-033c6b562205';
const IDENTITY = chainId('b2');
const PROFILE_ID = '0f82f1bb-87b4-11ee-9d82-029a0e4b6159';
const GROUP = chainId('c3');
const GROUP_ID = 'bd2e87b2-91c6-4f55-8437-712df53e4194';
const ENTRY = chainId('d4');
const DROP_ID = '11111111-2222-4333-8444-555555555555';
const DECISION = chainId('3c');
const COMPETITION_ID = '9a404fbe-be9b-5cbb-a70b-872173014744';
const COMPETITION_ENTRY_ID = '7e1d2c3b-4a59-4687-8a9b-0c1d2e3f4a5b';
const UNKNOWN = chainId('ee');
const WALLET = `0x${'ab'.repeat(20)}`;

const KNOWN: Record<ChainKind, Record<string, string>> = {
  wave: { [WAVE]: WAVE_ID },
  identity: { [IDENTITY]: PROFILE_ID },
  group: { [GROUP]: GROUP_ID },
  entry: { [ENTRY]: DROP_ID },
  competition: { [DECISION]: COMPETITION_ID }
};

function fakeResolver() {
  return {
    toSiteIds: jest.fn(async (kind: ChainKind, ids: string[]) => {
      const known = KNOWN[kind];
      return new Map(
        ids.filter((id) => known[id]).map((id) => [id, known[id]])
      );
    }),
    competitionEntryIds: jest.fn(
      async (competitionId: string, ids: string[]) =>
        new Map(
          competitionId === COMPETITION_ID
            ? ids
                .filter((id) => id === ENTRY)
                .map((id) => [id, COMPETITION_ENTRY_ID])
            : []
        )
    )
  };
}

interface FakeRequest {
  url: string;
  originalUrl: string;
  method: string;
  query: Record<string, unknown>;
  body?: unknown;
}

async function send(
  resolver: ReturnType<typeof fakeResolver>,
  url: string,
  { query = {}, body, method = 'GET' }: Partial<FakeRequest> = {}
): Promise<FakeRequest> {
  const req: FakeRequest = {
    url,
    originalUrl: `/api${url}`,
    method,
    query,
    body
  };
  const next = jest.fn();
  await chainIdInputs(resolver)(req as any, {} as any, next);
  expect(next).toHaveBeenCalledWith();
  return req;
}

describe('chainIdInputs', () => {
  let resolver: ReturnType<typeof fakeResolver>;

  beforeEach(() => {
    resolver = fakeResolver();
  });

  it("rewrites a path's chain ids to 6529.io ids and keeps the query string", async () => {
    const req = await send(resolver, `/waves/${WAVE}/drops?limit=5`);
    expect(req.url).toBe(`/waves/${WAVE_ID}/drops?limit=5`);
    expect(req.originalUrl).toBe(`/api/waves/${WAVE}/drops?limit=5`);
    expect((await send(resolver, `/identities/${IDENTITY}`)).url).toBe(
      `/identities/${PROFILE_ID}`
    );
    expect(
      (await send(resolver, `/profiles/${IDENTITY}/cic/rating/${IDENTITY}`)).url
    ).toBe(`/profiles/${PROFILE_ID}/cic/rating/${PROFILE_ID}`);
    expect((await send(resolver, `/groups/${GROUP}`)).url).toBe(
      `/groups/${GROUP_ID}`
    );
    expect((await send(resolver, `/v2/drops/${ENTRY}/replies`)).url).toBe(
      `/v2/drops/${DROP_ID}/replies`
    );
  });

  it('matches literal segments in any letter case, and an uppercase chain id', async () => {
    const upper = WAVE.toUpperCase().replace('0X', '0x');
    expect((await send(resolver, `/V2/Waves/${upper}/drops`)).url).toBe(
      `/V2/Waves/${WAVE_ID}/drops`
    );
  });

  it('takes a 0X prefix, as the spec patterns do', async () => {
    const req = await send(
      resolver,
      `/v3/waves/${WAVE.toUpperCase()}/competitions/${DECISION.toUpperCase()}/entries/${ENTRY.toUpperCase()}`
    );
    expect(req.url).toBe(
      `/v3/waves/${WAVE_ID}/competitions/${COMPETITION_ID}/entries/${COMPETITION_ENTRY_ID}`
    );
  });

  it("rewrites a competition path's wave, decision and entry", async () => {
    const req = await send(
      resolver,
      `/v3/waves/${WAVE}/competitions/${DECISION}/entries/${ENTRY}/votes/me`,
      { method: 'PUT' }
    );
    expect(req.url).toBe(
      `/v3/waves/${WAVE_ID}/competitions/${COMPETITION_ID}/entries/${COMPETITION_ENTRY_ID}/votes/me`
    );
    expect(resolver.competitionEntryIds).toHaveBeenCalledWith(
      COMPETITION_ID,
      [ENTRY],
      expect.anything()
    );
  });

  it('maps a decision the tables do not know to its native competition id', async () => {
    const req = await send(
      resolver,
      `/v3/waves/w-1/competitions/${UNKNOWN}?limit=5`
    );
    expect(req.url).toBe(
      `/v3/waves/w-1/competitions/${nativeCompetitionId(UNKNOWN)}?limit=5`
    );
  });

  it("rewrites a competition's entry query values, inside the competition", async () => {
    const req = await send(
      resolver,
      `/v3/waves/w-1/competitions/${COMPETITION_ID}/entry-contexts`,
      { query: { entry_ids: `${ENTRY},${COMPETITION_ENTRY_ID}` } }
    );
    expect(req.query.entry_ids).toBe(
      `${COMPETITION_ENTRY_ID},${COMPETITION_ENTRY_ID}`
    );
    expect(req.url).toBe(
      `/v3/waves/w-1/competitions/${COMPETITION_ID}/entry-contexts`
    );
  });

  it('rewrites query values: one id, a list, a repeated parameter', async () => {
    const req = await send(resolver, '/drops', {
      query: {
        wave_id: WAVE,
        author: IDENTITY,
        group_id: GROUP,
        ids: `${ENTRY},${UNKNOWN},plain`,
        limit: '10'
      }
    });
    expect(req.query).toEqual({
      wave_id: WAVE_ID,
      author: PROFILE_ID,
      group_id: GROUP_ID,
      ids: `${DROP_ID},${UNKNOWN},plain`,
      limit: '10'
    });
    const repeated = await send(resolver, '/drops', {
      query: { wave_id: [WAVE, 'w-2'] }
    });
    expect(repeated.query.wave_id).toEqual([WAVE_ID, 'w-2']);
  });

  it("rewrites a new drop's body fields, nested and in arrays", async () => {
    const body = {
      wave_id: WAVE,
      reply_to: { drop_id: ENTRY, drop_part_id: 1 },
      parts: [
        { content: WAVE, quoted_drop: { drop_id: ENTRY, drop_part_id: 1 } },
        { content: 'no quote' }
      ],
      mentioned_users: [
        { mentioned_profile_id: IDENTITY, handle_in_content: 'x' }
      ],
      mentioned_waves: [{ wave_id: WAVE, wave_name_in_content: 'w' }],
      collaborator_ids: [IDENTITY, UNKNOWN, 'p-1'],
      signer_address: WALLET,
      title: IDENTITY
    };
    const req = await send(resolver, '/drops', { method: 'POST', body });
    expect(req.body).toEqual({
      wave_id: WAVE_ID,
      reply_to: { drop_id: DROP_ID, drop_part_id: 1 },
      parts: [
        { content: WAVE, quoted_drop: { drop_id: DROP_ID, drop_part_id: 1 } },
        { content: 'no quote' }
      ],
      mentioned_users: [
        { mentioned_profile_id: PROFILE_ID, handle_in_content: 'x' }
      ],
      mentioned_waves: [{ wave_id: WAVE_ID, wave_name_in_content: 'w' }],
      collaborator_ids: [PROFILE_ID, UNKNOWN, 'p-1'],
      signer_address: WALLET,
      title: IDENTITY
    });
  });

  it.each([
    ['/e2ee/pq/grants', 'grant'],
    ['/e2ee/pq/enrolments', 'enrolment']
  ])('leaves the signed profile in %s untouched', async (url, field) => {
    const req = await send(resolver, url, {
      method: 'POST',
      body: { [field]: { profile: IDENTITY } }
    });
    expect(req.body).toEqual({ [field]: { profile: IDENTITY } });
    expect(resolver.toSiteIds).not.toHaveBeenCalled();
  });

  it('asks the resolver once per kind', async () => {
    await send(resolver, `/v3/waves/${WAVE}/competitions/${DECISION}/entries`, {
      method: 'POST',
      body: {
        drop: {
          wave_id: WAVE,
          mentioned_waves: [{ wave_id: UNKNOWN }],
          parts: [{ quoted_drop: { drop_id: ENTRY } }],
          mentioned_users: [{ mentioned_profile_id: IDENTITY }],
          collaborator_ids: [IDENTITY]
        }
      }
    });
    const calls = resolver.toSiteIds.mock.calls.map(([kind, ids]) => [
      kind,
      [...ids].sort((a, b) => a.localeCompare(b))
    ]);
    expect(calls).toEqual(
      expect.arrayContaining([
        ['wave', [WAVE, UNKNOWN]],
        ['competition', [DECISION]],
        ['entry', [ENTRY]],
        ['identity', [IDENTITY]]
      ])
    );
    expect(calls).toHaveLength(4);
  });

  it('routes the identity subscription target by its type', async () => {
    for (const [type, id, siteId] of [
      ['IDENTITY', IDENTITY, PROFILE_ID],
      ['WAVE', WAVE, WAVE_ID],
      ['DROP', ENTRY, DROP_ID]
    ]) {
      expect(
        (await send(resolver, `/identity-subscriptions/incoming/${type}/${id}`))
          .url
      ).toBe(`/identity-subscriptions/incoming/${type}/${siteId}`);
    }
  });

  it('leaves unknown chain ids, other ids and other places alone', async () => {
    for (const url of [
      `/waves/${UNKNOWN}`,
      `/waves/${WAVE_ID}`,
      `/waves/${WAVE}0`,
      `/identities/${WALLET}`,
      `/e2ee/groups/${GROUP}`,
      `/nfts/${WAVE}`,
      `/v3/drops/${DECISION}`
    ]) {
      expect((await send(resolver, url)).url).toBe(url);
    }
    const req = await send(resolver, '/e2ee/groups/x/entries', {
      method: 'POST',
      body: { group_id: GROUP, wave_id: WAVE }
    });
    expect(req.body).toEqual({ group_id: GROUP, wave_id: WAVE });
  });

  it('never calls the resolver for a request without chain ids', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.constantFrom(
              'waves',
              'drops',
              'v3',
              'competitions',
              'identities'
            ),
            fc.uuid(),
            fc.stringMatching(/^0x[0-9a-f]{40}$/),
            fc.stringMatching(/^[a-z0-9-]{1,20}$/)
          ),
          { maxLength: 8 }
        ),
        fc.dictionary(
          fc.constantFrom('wave_id', 'author', 'ids', 'group_id'),
          fc.oneof(fc.uuid(), fc.stringMatching(/^0x[0-9a-f]{40}$/))
        ),
        async (segments, query) => {
          const url = `/${segments.join('/')}`;
          const req = await send(resolver, url, { query: { ...query } });
          expect(req.url).toBe(url);
          expect(req.query).toEqual(query);
          expect(resolver.toSiteIds).not.toHaveBeenCalled();
        }
      )
    );
  });

  it('fails a write when the lookup fails', async () => {
    const error = new Error('down');
    const next = jest.fn();
    const req = { url: `/waves/${WAVE}`, method: 'POST', query: {} };
    await chainIdInputs({
      toSiteIds: jest.fn().mockRejectedValue(error),
      competitionEntryIds: jest.fn()
    })(req as any, {} as any, next);
    expect(next).toHaveBeenCalledWith(error);
    expect(req.url).toBe(`/waves/${WAVE}`);
  });

  it.each(['GET', 'HEAD', 'OPTIONS'])(
    'goes on with the ids as sent for a %s when the lookup fails',
    async (method) => {
      const next = jest.fn();
      const req = {
        url: `/waves/${WAVE}/drops?drop_id=${ENTRY}`,
        method,
        query: { drop_id: ENTRY }
      };
      await chainIdInputs({
        toSiteIds: jest.fn().mockRejectedValue(new Error('down')),
        competitionEntryIds: jest.fn()
      })(req as any, {} as any, next);
      expect(next).toHaveBeenCalledWith();
      expect(req.url).toBe(`/waves/${WAVE}/drops?drop_id=${ENTRY}`);
      expect(req.query).toEqual({ drop_id: ENTRY });
    }
  );

  it.each(['GET', 'HEAD', 'OPTIONS'])(
    "still maps a decision's chain id for a %s when the lookup fails",
    async (method) => {
      const next = jest.fn();
      const req = {
        url: `/v3/waves/${WAVE}/competitions/${DECISION}/entries?limit=5`,
        method,
        query: { limit: '5' }
      };
      await chainIdInputs({
        toSiteIds: jest.fn().mockRejectedValue(new Error('down')),
        competitionEntryIds: jest.fn()
      })(req as any, {} as any, next);
      expect(next).toHaveBeenCalledWith();
      expect(req.url).toBe(
        `/v3/waves/${WAVE}/competitions/${nativeCompetitionId(DECISION)}/entries?limit=5`
      );
    }
  );
});

describe('chainIdInputs in an Express app', () => {
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    const router = express.Router();
    router.use(chainIdInputs(fakeResolver()));
    const echo: express.RequestHandler = (req, res) => {
      res.json({ url: req.url, query: req.query, body: req.body });
    };
    router.get('/drops', echo);
    router.post('/drops', echo);
    router.get('/waves/:id', echo);
    router.use(generatedOpenApiRoutes);
    const errors: express.ErrorRequestHandler = (err, _req, res, next) => {
      if (err instanceof ApiCompliantException) {
        res.status(err.getStatusCode()).send(apiCompliantErrorBody(err));
        return;
      }
      next(err);
    };
    router.use(errors);
    app.use('/api', router);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function call(method: string, path: string, body?: unknown) {
    return new Promise<any>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path,
          headers: payload
            ? {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload)
              }
            : {}
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => resolve(JSON.parse(data)));
        }
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  it('hands the next handler the parsed query with 6529.io ids', async () => {
    const seen = await call(
      'GET',
      `/api/drops?wave_id=${WAVE}&author=${IDENTITY}&ids=${ENTRY},${UNKNOWN}`
    );
    expect(seen.query).toEqual({
      wave_id: WAVE_ID,
      author: PROFILE_ID,
      ids: `${DROP_ID},${UNKNOWN}`
    });
  });

  describe('post-quantum device approval', () => {
    const originalFlag = process.env.E2EE_DMS_ENABLED;

    beforeEach(() => {
      process.env.E2EE_DMS_ENABLED = 'true';
      jest.mocked(getAuthenticationContext).mockResolvedValue({
        isAuthenticatedAsProxy: () => false,
        getActingAsId: () => PROFILE_ID
      } as never);
    });

    afterEach(() => {
      if (originalFlag === undefined) delete process.env.E2EE_DMS_ENABLED;
      else process.env.E2EE_DMS_ENABLED = originalFlag;
      jest.restoreAllMocks();
      jest.mocked(getAuthenticationContext).mockReset();
    });

    it('returns the same PQ record by chain identity and profile id', async () => {
      jest
        .spyOn(e2eeDb, 'executeNativeQueriesInTransaction')
        .mockImplementation((read) => read({} as never));
      const lookup = jest
        .spyOn(e2eeDb, 'getCurrentPqEnrolment')
        .mockResolvedValue(null);
      jest.spyOn(e2eeDb, 'getPreviousPqEnrolments').mockResolvedValue([]);
      jest.spyOn(e2eeDb, 'getDevicesOfProfile').mockResolvedValue([]);
      const get = async (id: string) => {
        const response = await fetch(
          `http://127.0.0.1:${port}/api/e2ee/profiles/${id}/pq`
        );
        expect(response.status).toBe(200);
        return response.json();
      };
      const record = await get(PROFILE_ID);
      expect(record).toMatchObject({ profile_id: PROFILE_ID });
      expect(await get(IDENTITY)).toEqual(record);
      expect(lookup.mock.calls.map(([id]) => id)).toEqual([
        PROFILE_ID,
        PROFILE_ID
      ]);
    });

    it('rejects a chain id in a signed grant without rewriting its profile', async () => {
      jest.spyOn(e2eeDb, 'hitRateCounters').mockResolvedValue(new Map());
      const lookup = jest.spyOn(e2eeDb, 'getPqGrant').mockResolvedValue(null);
      const vector = E2EE_PQ_VECTORS.grants[0];
      const response = await fetch(
        `http://127.0.0.1:${port}/api/e2ee/pq/grants`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            grant: { ...vector.fields, profile: IDENTITY },
            signer_public_key: vector.signer_public_key,
            signature: vector.signature
          })
        }
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        code: 'E2EE_BAD_PQ_GRANT',
        reason: 'profile'
      });
      expect(lookup).not.toHaveBeenCalled();
    });
  });

  it('hands the next handler the path and body with 6529.io ids', async () => {
    expect((await call('GET', `/api/waves/${WAVE}?x=1`)).url).toBe(
      `/waves/${WAVE_ID}?x=1`
    );
    const seen = await call('POST', '/api/drops', {
      wave_id: WAVE,
      reply_to: { drop_id: ENTRY }
    });
    expect(seen.body).toEqual({
      wave_id: WAVE_ID,
      reply_to: { drop_id: DROP_ID }
    });
  });
});
