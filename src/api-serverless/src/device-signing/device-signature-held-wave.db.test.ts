import { AuthenticationContext } from '@/auth-context';
import { DbPoolName } from '@/db-query.options';
import { DropType } from '@/entities/IDrop';
import { dbSupplier, sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  aUserGroup,
  withUserGroups
} from '@/tests/fixtures/user-group.fixture';
import { aWave, withWaves } from '@/tests/fixtures/wave.fixture';
import {
  HELD_CASES,
  holdOnChain,
  writeMirroredPolicy
} from '@/tests/fixtures/waves-scope-held.fixture';
import {
  relayScopeMode,
  WaveRelayScope
} from '@/wave-relay-publish/wave-relay-scope';
import { DeviceEventKind } from './device-event';
import {
  DEVICE_SIGNATURE_REQUIRED_CODE,
  DeviceSignedWritesService
} from './device-signed-writes.service';

const FREEZE = Date.UTC(2026, 10, 25);
/** A group made after the freeze, as the chain mirror writes one. */
const chainMembers = aUserGroup(
  {
    visible: true,
    is_private: false,
    is_direct_message: false,
    created_at: new Date(FREEZE + 60_000)
  },
  { id: 'chain-members', name: 'Chain members' }
);
/** The chain holds it; by the rule alone it would stay. */
const HELD = 'held-wave';
/** The same policy with no hold: it truly stays. */
const STAYING = 'staying-wave';
/** The records wave, which stays even while the chain holds it. */
const RECORDS = 'records-wave';

/** Each wave's chat drop. */
const dropOf = (waveId: string) => `${waveId}-drop`;

const SETTINGS = [
  'FEATURE_WAVES_DEVICE_SIGNATURE_REQUIRED',
  'FEATURE_WAVES_ON_CHAIN',
  'WAVES_SWITCH_ON_AT',
  'WAVES_SETTLEMENT_NETWORK_ID',
  'WAVES_FREEZE_AT',
  'SIGNED_RECORDS_WAVE_ID'
];

const ctx = () => ({
  authenticationContext: new AuthenticationContext({
    authenticatedWallet: '0x1111111111111111111111111111111111111111',
    authenticatedProfileId: 'author',
    roleProfileId: null,
    activeProxyActions: []
  })
});

const write = jest.fn(async () => ({ id: 'drop-1' }));

/**
 * Each route's unsigned write of a chat drop in the wave, as
 * drops-writes.handlers.ts hands it to the service.
 */
const ROUTES: readonly (readonly [
  string,
  (service: DeviceSignedWritesService, waveId: string) => Promise<unknown>
])[] = [
  [
    'POST /drops',
    (service, waveId) =>
      service.createDrop(
        { envelope: undefined, waveId, replyToDropId: null, body: {} },
        write,
        ctx()
      )
  ],
  [
    'POST /drops/{drop_id}',
    (service, waveId) =>
      service.mutateDrop(
        {
          envelope: undefined,
          kind: DeviceEventKind.EDIT,
          dropId: dropOf(waveId),
          waveId,
          body: {}
        },
        write,
        ctx()
      )
  ],
  [
    'DELETE /drops/{drop_id}',
    (service, waveId) =>
      service.mutateDrop(
        {
          envelope: undefined,
          kind: DeviceEventKind.TOMBSTONE,
          dropId: dropOf(waveId),
          body: null
        },
        write,
        ctx()
      )
  ],
  [
    'POST /drops/{drop_id}/ratings',
    (service, waveId) =>
      service.assertUnsignedChatRatingAllowed(dropOf(waveId), ctx())
  ],
  [
    'POST /drops/{drop_id}/reaction',
    (service, waveId) =>
      service.mutateDrop(
        {
          envelope: undefined,
          kind: DeviceEventKind.REACT,
          dropId: dropOf(waveId),
          body: { on: true, reaction: ':+1:' }
        },
        write,
        ctx()
      )
  ],
  [
    'DELETE /drops/{drop_id}/reaction',
    (service, waveId) =>
      service.mutateDrop(
        {
          envelope: undefined,
          kind: DeviceEventKind.REACT,
          dropId: dropOf(waveId),
          body: { on: false }
        },
        write,
        ctx()
      )
  ]
];

/**
 * The service with the API's real wave scope (WaveRelayScope, on the
 * test database); the drops and the signing store are stand-ins.
 */
function aService(): DeviceSignedWritesService {
  const drops = {
    findDropById: jest.fn(async (dropId: string) => ({
      wave_id: dropId.replace(/-drop$/, ''),
      drop_type: DropType.CHAT
    })),
    findWaveByIdOrNull: jest.fn(async (waveId: string) => ({
      id: waveId,
      is_direct_message: false
    })),
    findWaveIdByDropId: jest.fn()
  };
  const db = {
    deleteDropAuthorSignature: jest.fn(),
    executeNativeQueriesInTransaction: jest.fn(async (work: any) =>
      work({ writer: true })
    )
  };
  return new DeviceSignedWritesService(
    db as any,
    {} as any,
    drops as any,
    () => Date.now(),
    new WaveRelayScope(dbSupplier)
  );
}

describeWithSeed(
  'Unsigned chat writes in a wave the chain holds, before the index is ready',
  [
    withWaves(
      [HELD, STAYING, RECORDS].map((id) => aWave({}, { id, name: id }))
    ),
    withUserGroups([chainMembers])
  ],
  () => {
    const saved: Record<string, string | undefined> = {};
    beforeEach(() => {
      for (const name of SETTINGS) {
        saved[name] = process.env[name];
        delete process.env[name];
      }
      // Switched on and signatures required; the chain index has not run,
      // so the API reads the scope as `not_ready`.
      process.env.FEATURE_WAVES_DEVICE_SIGNATURE_REQUIRED = 'true';
      process.env.FEATURE_WAVES_ON_CHAIN = 'true';
      process.env.WAVES_FREEZE_AT = new Date(FREEZE).toISOString();
      process.env.SIGNED_RECORDS_WAVE_ID = RECORDS;
      write.mockClear();
    });
    afterEach(() => {
      for (const name of SETTINGS) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    });

    it.each(HELD_CASES)(
      'refuses each unsigned chat write in a wave the chain holds, and takes it in one that stays (%s, read from %s)',
      async (policy, way) => {
        for (const id of [HELD, STAYING]) {
          await writeMirroredPolicy(id, policy, chainMembers.id);
        }
        await holdOnChain(HELD, way);
        await holdOnChain(RECORDS, way);
        expect(
          (await relayScopeMode(sqlExecutor, { forcePool: DbPoolName.WRITE }))
            .mode
        ).toBe('hold');
        const service = aService();
        for (const [route, unsigned] of ROUTES) {
          await expect(unsigned(service, HELD)).rejects.toMatchObject({
            code: DEVICE_SIGNATURE_REQUIRED_CODE
          });
          for (const id of [STAYING, RECORDS]) {
            await expect(
              unsigned(service, id).then(() => `${route} taken`)
            ).resolves.toBe(`${route} taken`);
          }
        }
        // Five of the six routes write (a rating is only checked here), in
        // the two waves that stay.
        expect(write).toHaveBeenCalledTimes(10);
      }
    );
  }
);
