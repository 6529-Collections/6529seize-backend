import 'reflect-metadata';
// Preserve Passport's real prototype methods through ts-jest's namespace
// interop; authentication and JWT verification still run normally.
jest.mock('passport', () => {
  const actual = jest.requireActual<typeof import('passport')>('passport');
  return {
    __esModule: true,
    default: actual,
    authenticate: actual.authenticate.bind(actual),
    initialize: actual.initialize.bind(actual),
    use: actual.use.bind(actual)
  };
});
import express, { ErrorRequestHandler } from 'express';
import * as passport from 'passport';
import { Strategy as JwtStrategy, ExtractJwt } from 'passport-jwt';
import { Strategy as AnonymousStrategy } from 'passport-anonymous';
import * as jwt from 'jsonwebtoken';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  PROFILES_ACTIVITY_LOGS_TABLE,
  IDENTITY_CHAIN_MIRROR_STATE_TABLE
} from '@/constants';
import * as completed from '@/identity-chain-mirror/completed-ratings';
import { sqlExecutor } from '@/sql-executor';
import { identitiesDb } from '@/identities/identities.db';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import { Timer } from '@/time';
import { ApiCompliantException } from '@/exceptions';
import generatedOpenApiRoutes from '@/api/generated/routes/openapi-generated.routes';
import { aWave, withWaves } from '@/tests/fixtures/wave.fixture';
import { ApiProfileActivityLog } from './profile-activity-logs-api.service';
import { CountlessPage } from '@/api/page-request';

const secret = 'disposable-nic-test-signing-key';
const wave = aWave({});
const member = aWave({ visibility_group_id: 'member' });
const hidden = aWave({ visibility_group_id: 'other' });
const rows = [
  { id: 'handle', type: 'HANDLE_EDIT', matter: null },
  { id: 'cic', type: 'RATING_EDIT', matter: 'CIC' },
  { id: 'rep', type: 'RATING_EDIT', matter: 'REP' },
  { id: 'wave-rep', type: 'RATING_EDIT', matter: 'WAVE_REP' },
  { id: 'picture', type: 'PFP_EDIT', matter: null }
].map((row, i) => ({
  id: row.id,
  profile_id: 'owner',
  target_id: row.matter === 'WAVE_REP' ? wave.id : 'visitor',
  type: row.type,
  additional_data_1: row.matter,
  contents: JSON.stringify({ rating_matter: row.matter }),
  created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i))
}));

describeWithSeed(
  'NIC profile logs HTTP contract',
  [
    withWaves([wave, member, hidden]),
    { table: PROFILES_ACTIVITY_LOGS_TABLE, rows }
  ],
  () => {
    let server: Server;
    let origin: string;
    beforeEach(async () => {
      jest
        .spyOn(identitiesDb, 'getProfileIdByIdentityKeyFast')
        .mockImplementation(async ({ identityKey }) => identityKey);
      jest
        .spyOn(identitiesDb, 'getProfileIdByWallet')
        .mockImplementation(async (wallet) => wallet);
      jest
        .spyOn(identitiesDb, 'getProfileHandlesByIds')
        .mockResolvedValue({ owner: 'owner', visitor: 'visitor' });
      jest
        .spyOn(userGroupsService, 'getGroupsUserIsEligibleFor')
        .mockResolvedValue([]);
      jest
        .spyOn(Timer, 'getFromRequest')
        .mockReturnValue(new Timer('nic-http-test'));
      passport.use(
        new JwtStrategy(
          {
            jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
            secretOrKey: secret,
            algorithms: ['HS256']
          },
          (payload, done) => done(null, { wallet: payload.sub, role: null })
        )
      );
      passport.use(new AnonymousStrategy());
      const app = express();
      app.use(passport.initialize());
      app.use(generatedOpenApiRoutes);
      const errors: ErrorRequestHandler = (error, _req, res, _next) =>
        res
          .status(
            error instanceof ApiCompliantException ? error.getStatusCode() : 500
          )
          .json({ error: error.message });
      app.use(errors);
      server = await new Promise<Server>((resolve) => {
        const started = app.listen(0, '127.0.0.1', () => resolve(started));
      });
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterEach(async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
      jest.restoreAllMocks();
    });
    async function get(query: string, viewer?: string) {
      const headers: Record<string, string> = viewer
        ? {
            Authorization: `Bearer ${jwt.sign({ ct: 'web', sid: '7d0f5b5e-2c1c-4c2e-9d4b-0b3a1a2c3d4e', sub: viewer }, secret, { algorithm: 'HS256', expiresIn: 60 })}`
          }
        : {};
      return fetch(`${origin}/profile-logs?${query}`, { headers });
    }
    it.each([undefined, 'visitor', 'owner'])(
      'keeps identity and NIC entries for viewer %s through real authentication, route, service and SQL',
      async (viewer) => {
        const query = 'profile=owner&activity_scope=NIC&page_size=2';
        const first = await get(query, viewer);
        expect(first.status).toBe(200);
        const page = (await first.json()) as {
          page: number;
          next: boolean;
          next_cursor: string;
          data: ApiProfileActivityLog[];
        };
        expect(page.data.map((log) => log.id)).toEqual(['picture', 'cic']);
        expect(page.next).toBe(true);
        expect(page.data).toHaveLength(2);
        expect(page.next_cursor).toEqual(expect.any(String));
        const second = await get(
          `${query}&page=2&cursor=${page.next_cursor}`,
          viewer
        );
        const end =
          (await second.json()) as CountlessPage<ApiProfileActivityLog>;
        expect(second.status).toBe(200);
        expect(end.data.map((log: ApiProfileActivityLog) => log.id)).toEqual([
          'handle'
        ]);
        expect(end).toMatchObject({ page: 2, next: false, next_cursor: null });
        expect(page.data[0]).not.toHaveProperty('nic_cursor_created_at');
        expect(
          (
            await get(
              `${query}&page=2&cursor=${page.next_cursor}&log_type=HANDLE_EDIT`,
              viewer
            )
          ).status
        ).toBe(400);
      }
    );
    it('keeps the incoming NIC target and cursor when profile is explicitly empty', async () => {
      const query = 'target=visitor&activity_scope=NIC&page_size=1';
      const first = await (await get(query)).json();
      const empty = await (await get(query + '&profile=')).json();
      expect(empty).toEqual(first);
      expect(empty).toMatchObject({ data: [{ id: 'picture' }], next: true });
    });

    it('interleaves a completed edit with signed-in Wave activity before paging and hides other groups', async () => {
      await sqlExecutor.execute(
        `insert into ${IDENTITY_CHAIN_MIRROR_STATE_TABLE} (id,chain_id,events_next_height,updated_at)
          values ('identity','network',9,100)`
      );
      await sqlExecutor.execute(
        `insert into ${PROFILES_ACTIVITY_LOGS_TABLE} (id,profile_id,target_id,type,contents,additional_data_1,created_at)
        values ('allowed','owner',:member,'RATING_EDIT','{}','WAVE_REP','2026-01-01 00:00:06'),
               ('hidden','owner',:hidden,'RATING_EDIT','{}','WAVE_REP','2026-01-01 00:00:08')`,
        { member: member.id, hidden: hidden.id }
      );
      jest
        .mocked(userGroupsService.getGroupsUserIsEligibleFor)
        .mockResolvedValue(['member']);
      jest.spyOn(completed, 'completedNetworkRatings').mockResolvedValue({
        status: 'completed',
        network: 'network',
        from: 9,
        events: [
          {
            height: 9,
            block_time_ms: Date.UTC(2026, 0, 1, 0, 0, 5),
            rater_profile_id: 'owner',
            target_profile_id: 'visitor',
            rater_principal: 'a',
            target_principal: 'b',
            blockRoot: 'root',
            txId: 'tx',
            proxy_grant: null,
            matter: 'REP',
            matter_category: 'art',
            old_rating: 5,
            new_rating: 7,
            total_after: 7,
            origin: 'OPERATION',
            by_import: false,
            writer: 'tx:RATING_SET'
          }
        ]
      });
      const read = async (page: number, viewer?: string) => {
        const response = await get(
          `page=${page}&page_size=2&log_type=RATING_EDIT,HANDLE_EDIT`,
          viewer
        );
        expect(response.status).toBe(200);
        expect(response.headers.get('X-6529-Display')).toBe('completed');
        return (await response.json()) as CountlessPage<ApiProfileActivityLog>;
      };
      const first = await read(1, 'visitor');
      const second = await read(2, 'visitor');
      const end = await read(3, 'visitor');
      expect(first).toMatchObject({
        next: true,
        data: [
          { id: 'allowed' },
          {
            profile_id: 'owner',
            target_id: 'visitor',
            contents: { new_rating: 7 }
          }
        ]
      });
      expect(second).toMatchObject({
        next: true,
        data: [{ id: 'wave-rep' }, { id: 'rep' }]
      });
      expect(end).toMatchObject({
        next: false,
        data: [{ id: 'cic' }, { id: 'handle' }]
      });
      const visitor = await read(1);
      expect(visitor.data.map((row) => row.id)).toEqual([
        first.data[1].id,
        'wave-rep'
      ]);
    });

    it('retries the same cursor concurrently and returns a full final page consistently', async () => {
      const query = 'profile=owner&activity_scope=NIC&page_size=2';
      const first = (await (await get(query, 'owner')).json()) as {
        next_cursor: string;
      };
      const next = `${query}&page=2&cursor=${first.next_cursor}`;
      const responses = await Promise.all([
        get(next, 'owner'),
        get(next, 'owner')
      ]);
      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      const pages = await Promise.all(
        responses.map((response) => response.json())
      );
      expect(pages[0]).toEqual(pages[1]);
      expect(pages[0]).toMatchObject({
        page: 2,
        next: false,
        next_cursor: null
      });
      const final = (await (
        await get('profile=owner&activity_scope=NIC&page_size=3')
      ).json()) as CountlessPage<ApiProfileActivityLog>;
      expect(final.data).toHaveLength(3);
      expect(final).toMatchObject({ next: false, next_cursor: null });
    });
    it('keeps missing-profile history empty and rejects non-string cursors', async () => {
      jest
        .spyOn(identitiesDb, 'getProfileIdByIdentityKeyFast')
        .mockResolvedValue(null);
      const response = await get(
        'profile=missing&activity_scope=NIC&page_size=2'
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        data: [],
        next: false,
        next_cursor: null
      });
      expect(
        (
          await get(
            'profile=owner&activity_scope=NIC&page_size=2&cursor=x&cursor=y'
          )
        ).status
      ).toBe(400);
    });
    it('keeps incoming, cleared/selected log types, legacy All, REP, wave REP and network requests distinct', async () => {
      const incoming = (await (
        await get(
          'target=visitor&activity_scope=NIC&page_size=10&log_type=HANDLE_EDIT'
        )
      ).json()) as CountlessPage<ApiProfileActivityLog>;
      expect(incoming.data.map((log: ApiProfileActivityLog) => log.id)).toEqual(
        ['handle']
      );
      for (const query of [
        'profile=owner&page_size=10',
        'profile=owner&page_size=10&rating_matter=REP',
        'target=' + wave.id + '&rating_matter=WAVE_REP&page_size=10',
        'page_size=10'
      ]) {
        const response = await get(query);
        expect(response.status).toBe(200);
        const body =
          (await response.json()) as CountlessPage<ApiProfileActivityLog>;
        expect(body).not.toHaveProperty('next_cursor');
        expect(
          body.data.some((log: ApiProfileActivityLog) =>
            ['rep', 'wave-rep'].includes(log.id)
          )
        ).toBe(true);
      }
    });
    it('rejects missing cursors and unsupported NIC combinations', async () => {
      for (const query of [
        'activity_scope=NIC&page_size=10',
        'activity_scope=NIC&profile=owner&page=2&page_size=10',
        'activity_scope=NIC&profile=owner&rating_matter=CIC&page_size=10',
        'profile=owner&cursor=bad'
      ])
        expect((await get(query)).status).toBe(400);
    });
    it.each([
      'page=1x',
      'page=0',
      'page=1.5',
      'page=2&cursor=',
      'page_size=0',
      'page_size=nope',
      'page_size=1&page_size=2',
      'profile=visitor',
      'log_type=RATING_EDIT&log_type=HANDLE_EDIT'
    ])(
      'rejects malformed NIC query before legacy normalization: %s',
      async (paging) => {
        const size = paging.startsWith('page_size=') ? '' : '&page_size=2';
        expect(
          (await get(`profile=owner&activity_scope=NIC${size}&${paging}`))
            .status
        ).toBe(400);
      }
    );
    it('preserves frontend log-type normalization in NIC and legacy views', async () => {
      // The existing frontend includes PROXY_DROP_RATING_EDIT in its default
      // selection. Preserve the shared route's tolerance of unknown log types.
      const filter =
        'profile=owner&page_size=10&log_type=rating_edit,HANDLE_EDIT,PROXY_DROP_RATING_EDIT';
      const legacy = await get(filter);
      const nic = await get(`${filter}&activity_scope=NIC`);
      expect(legacy.status).toBe(200);
      expect(nic.status).toBe(200);
      const legacyBody =
        (await legacy.json()) as CountlessPage<ApiProfileActivityLog>;
      const nicBody =
        (await nic.json()) as CountlessPage<ApiProfileActivityLog>;
      expect(legacyBody.data.map((row) => row.id)).toEqual([
        'wave-rep',
        'rep',
        'cic',
        'handle'
      ]);
      expect(nicBody.data.map((row) => row.id)).toEqual(['cic', 'handle']);
    });
    it('defaults an omitted NIC page size to a valid bounded page', async () => {
      const response = await get('profile=owner&activity_scope=NIC');
      expect(response.status).toBe(200);
      const body =
        (await response.json()) as CountlessPage<ApiProfileActivityLog>;
      expect(body.data.map((row) => row.id)).toEqual([
        'picture',
        'cic',
        'handle'
      ]);
      expect(body).toMatchObject({ page: 1, next: false, next_cursor: null });
    });
  }
);
