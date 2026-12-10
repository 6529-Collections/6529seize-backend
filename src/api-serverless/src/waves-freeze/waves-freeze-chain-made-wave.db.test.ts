import { Request, Response } from 'express';
import { DropPollsApiService } from '@/api/drops/drop-polls.api.service';
import { dropPollsDb } from '@/api/drops/drop-polls.db';
import { WaveApiService } from '@/api/waves/wave.api.service';
import { WaveMetadataApiService } from '@/api/waves/wave-metadata.api.service';
import { waveMetadataDb } from '@/api/waves/wave-metadata.db';
import { WavesApiDb } from '@/api/waves/waves.api.db';
import { AuthenticationContext } from '@/auth-context';
import {
  DROP_POLL_VOTES_TABLE,
  DROP_POLLS_TABLE,
  DROPS_TABLE,
  RATINGS_TABLE,
  WAVES_METADATA_TABLE,
  WAVES_TABLE
} from '@/constants';
import { dropsDb } from '@/drops/drops.db';
import { RateMatter } from '@/entities/IRating';
import { ratingsService } from '@/rates/ratings.service';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { aWave, withWaves } from '@/tests/fixtures/wave.fixture';
import { wavesFrozenBeforeSwitchOn } from '@/tests/fixtures/waves-scope-held.fixture';
import { Timer } from '@/time';
import { assertPollCreationOpen } from '@/waves-freeze/waves-chain-polls';
import { WAVES_FROZEN_CODE } from '@/waves-freeze/waves-freeze';
import { assertWaveWritable } from '@/waves-freeze/waves-freeze-scope';
import { StayReason } from '@/waves-scope/waves-scope';
import { wavesScopeService } from '@/waves-scope/waves-scope.service';
import { wavesFreezeMiddleware } from './waves-freeze.middleware';

const FREEZE = Date.UTC(2026, 10, 25);
/** The chain's WAVE_CREATED time, which the mirror writes as created_at. */
const MADE = FREEZE + 60_000;
/** Made on the chain: the mirror writes it with its chain id as its id. */
const CHAIN_MADE = '0x' + 'cd'.repeat(32);
/** The same row with a 6529.io id: a wave made here after the freeze. */
const MADE_HERE = 'made-here-after-freeze';
/** A direct message with a chain id. */
const CHAIN_DM = '0x' + 'dc'.repeat(32);
const CREATOR = 'creator';
const RATER = 'rater';

/** Each wave's chat drop. */
const dropOf = (waveId: string) => `${waveId}-drop`;

const ctxOf = (profileId: string): RequestContext => ({
  authenticationContext: AuthenticationContext.fromProfileId(profileId),
  timer: new Timer('waves-freeze-chain-made-wave')
});

/** The groups the caller is in: none (every wave here is public). */
const groups = {
  getGroupsUserIsEligibleFor: jest.fn(async () => [] as string[])
};

const STUB = {} as never;
const wavesApiDb = new WavesApiDb(() => sqlExecutor);
const waves = new WaveApiService(
  wavesApiDb,
  groups as never,
  STUB,
  STUB,
  STUB,
  STUB,
  STUB,
  STUB,
  STUB,
  STUB,
  STUB,
  STUB,
  STUB,
  STUB,
  STUB
);
const metadata = new WaveMetadataApiService(
  waveMetadataDb,
  wavesApiDb,
  groups as never
);
const polls = new DropPollsApiService(
  dropPollsDb,
  dropsDb,
  wavesApiDb,
  groups as never,
  STUB,
  STUB,
  STUB,
  STUB
);

/**
 * Each of 6529.io's own writes to a wave the freeze holds, as its route
 * hands it to the service, by the wave's creator (a rating by another
 * identity, as a creator can't rate their own wave).
 */
const WRITES: readonly (readonly [
  string,
  (waveId: string) => Promise<unknown>
])[] = [
  [
    'wave edit',
    (waveId) =>
      waves.updateWave(waveId, { name: 'Edited' } as never, ctxOf(CREATOR))
  ],
  [
    'wave hub edit',
    (waveId) => waves.updateWaveHub(waveId, { name: 'Edited' }, ctxOf(CREATOR))
  ],
  ['wave delete', (waveId) => waves.deleteWave(waveId, ctxOf(CREATOR))],
  [
    'metadata',
    (waveId) =>
      metadata.create(
        { waveId, dataKey: 'key', dataValue: 'value' },
        ctxOf(CREATOR)
      )
  ],
  [
    'poll ballot',
    (waveId) =>
      polls.vote(
        { dropId: dropOf(waveId), voterId: CREATOR, options: [1] },
        ctxOf(CREATOR)
      )
  ],
  // POST /drops with a poll runs this before any other work.
  ['new poll', (waveId) => assertPollCreationOpen(waveId, ctxOf(CREATOR))],
  [
    'wave REP',
    (waveId) =>
      ratingsService.updateRating(
        {
          authenticationContext: AuthenticationContext.fromProfileId(RATER),
          rater_profile_id: RATER,
          matter: RateMatter.WAVE_REP,
          matter_category: '',
          matter_target_id: waveId,
          rating: 1
        },
        ctxOf(RATER)
      )
  ]
];

/** The same writes as the freeze middleware sees them, for the wave. */
const REQUESTS = (waveId: string) =>
  [
    ['POST', `/v2/waves/${waveId}/metadata`, {}],
    ['DELETE', `/v2/waves/${waveId}/metadata/1`, undefined],
    ['POST', `/v2/drops/${dropOf(waveId)}/poll/vote`, {}],
    ['POST', '/drops', { wave_id: waveId, poll: {} }],
    ['POST', `/waves/${waveId}/rep/rating`, {}]
  ] as const;

/** What the middleware passes on: an error, or nothing. */
function throughMiddleware(
  method: string,
  path: string,
  body: unknown
): Promise<unknown> {
  return new Promise((resolve) =>
    wavesFreezeMiddleware()(
      { method, path, body } as Request,
      {} as Response,
      (error?: unknown) => resolve(error)
    )
  );
}

/** A write's outcome, named: its refusal's code, or that it was taken. */
function outcome(name: string, write: Promise<unknown>): Promise<string> {
  return write.then(
    () => `${name} taken`,
    (error) => `${name} refused ${error?.code}`
  );
}

async function count(table: string): Promise<number> {
  const rows = await sqlExecutor.execute<{ n: number }>(
    `select count(*) as n from ${table}`
  );
  return Number(rows[0].n);
}

async function waveRow(id: string): Promise<unknown> {
  return (
    await sqlExecutor.execute(`select * from ${WAVES_TABLE} where id = :id`, {
      id
    })
  )[0];
}

describeWithSeed(
  'Writes to a wave made on the chain, before the switch-on',
  [
    withWaves(
      [CHAIN_MADE, MADE_HERE, CHAIN_DM].map((id) =>
        aWave(
          {
            created_by: CREATOR,
            created_at: MADE,
            is_direct_message: id === CHAIN_DM
          },
          { id, name: id }
        )
      )
    ),
    {
      table: DROPS_TABLE,
      rows: [CHAIN_MADE, MADE_HERE].map((waveId, index) => ({
        id: dropOf(waveId),
        wave_id: waveId,
        author_id: CREATOR,
        created_at: MADE + 1,
        drop_type: 'CHAT',
        serial_no: index + 1,
        parts_count: 1
      }))
    }
  ],
  () => {
    wavesFrozenBeforeSwitchOn(FREEZE);

    it('reads it as moving; the same wave made here stays, and so does a direct message with a chain id', async () => {
      const scopes = await wavesScopeService.waveScopes(
        [CHAIN_MADE, MADE_HERE, CHAIN_DM],
        {}
      );
      expect(scopes.get(CHAIN_MADE)).toMatchObject({
        stays: false,
        reasons: [],
        movedOnChain: false
      });
      expect(scopes.get(MADE_HERE)?.reasons).toEqual([
        StayReason.CREATED_AFTER_FREEZE
      ]);
      expect(scopes.get(CHAIN_DM)?.reasons).toEqual([
        StayReason.DIRECT_MESSAGE
      ]);
      expect(await wavesScopeService.waveStays(CHAIN_MADE, {})).toBe(false);
      expect(await wavesScopeService.waveStays(MADE_HERE, {})).toBe(true);
    });

    it('refuses its wave edits, metadata, polls and wave REP with WAVES_FROZEN, and writes nothing', async () => {
      const before = await waveRow(CHAIN_MADE);
      for (const [name, write] of WRITES) {
        expect(await outcome(name, write(CHAIN_MADE))).toBe(
          `${name} refused ${WAVES_FROZEN_CODE}`
        );
      }
      expect(await waveRow(CHAIN_MADE)).toEqual(before);
      expect(await count(DROPS_TABLE)).toBe(2);
      expect(await count(WAVES_METADATA_TABLE)).toBe(0);
      expect(await count(DROP_POLLS_TABLE)).toBe(0);
      expect(await count(DROP_POLL_VOTES_TABLE)).toBe(0);
      expect(await count(RATINGS_TABLE)).toBe(0);
    });

    it('refuses the same writes at the freeze middleware, and passes them for the same wave made here', async () => {
      for (const [method, path, body] of REQUESTS(CHAIN_MADE)) {
        expect(await throughMiddleware(method, path, body)).toMatchObject({
          code: WAVES_FROZEN_CODE
        });
      }
      for (const [method, path, body] of REQUESTS(MADE_HERE)) {
        expect(await throughMiddleware(method, path, body)).toBeUndefined();
      }
      // The wave edit routes leave the freeze to the service, whose check
      // passes the wave made here; so does a new poll's.
      await expect(
        assertWaveWritable(MADE_HERE, ctxOf(CREATOR))
      ).resolves.toBeUndefined();
      await expect(
        assertPollCreationOpen(MADE_HERE, ctxOf(CREATOR))
      ).resolves.toBeUndefined();
    });
  }
);
