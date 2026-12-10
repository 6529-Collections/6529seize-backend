import { randomUUID } from 'node:crypto';
import { Request, Response } from 'express';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import { competitionLifecycleService } from '@/api/competitions/competition-lifecycle.service';
import { competitionVotingService } from '@/api/competitions/competition-voting.service';
import { DropPollsApiService } from '@/api/drops/drop-polls.api.service';
import { dropPollsDb } from '@/api/drops/drop-polls.db';
import { WaveApiService } from '@/api/waves/wave.api.service';
import { WaveMetadataApiService } from '@/api/waves/wave-metadata.api.service';
import { waveMetadataDb } from '@/api/waves/wave-metadata.db';
import { WavesApiDb } from '@/api/waves/waves.api.db';
import { AuthenticationContext } from '@/auth-context';
import {
  COMPETITION_COMMANDS_TABLE,
  COMPETITION_VOTES_TABLE,
  COMPETITIONS_TABLE,
  DROP_POLL_VOTES_TABLE,
  DROP_POLLS_TABLE,
  DROPS_TABLE,
  RATINGS_TABLE,
  USER_GROUPS_TABLE,
  WAVES_METADATA_TABLE,
  WAVES_TABLE
} from '@/constants';
import { dropsDb } from '@/drops/drops.db';
import { RateMatter } from '@/entities/IRating';
import { ratingsService } from '@/rates/ratings.service';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  aUserGroup,
  withUserGroups
} from '@/tests/fixtures/user-group.fixture';
import { aWave, withWaves } from '@/tests/fixtures/wave.fixture';
import { wavesFrozenBeforeSwitchOn } from '@/tests/fixtures/waves-scope-held.fixture';
import { Timer } from '@/time';
import { assertPollCreationOpen } from '@/waves-freeze/waves-chain-polls';
import {
  WAVES_FROZEN_CODE,
  WAVES_FROZEN_STATUS
} from '@/waves-freeze/waves-freeze';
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
/** The admin group of the wave made on the chain. */
const GROUP = 'chain-made-wave-admins';
/**
 * A decision made on the chain in that wave. The chain mirror writes it
 * with its chain id, and DISABLED: 6529.io's own runtime leaves it to the
 * chain, so its own open check answers an entry or a vote with 409.
 */
const DECISION = '30000000-0000-4000-8000-000000000001';
const CHAIN_DECISION = '0x' + 'de'.repeat(32);
/** An entry of that decision, as a vote names it. */
const ENTRY = '30000000-0000-4000-8000-000000000002';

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
/**
 * What a new pinned drop calls after its write: the wave's answer and the
 * identity metrics. Neither matters here; with them, a write the freeze
 * let through reads as taken.
 */
const waveMappers = { waveEntityToApiWave: async () => ({}) };
const metricsRecorder = { recordActiveIdentity: async () => undefined };
const wavesApiDb = new WavesApiDb(() => sqlExecutor);
const waves = new WaveApiService(
  wavesApiDb,
  groups as never,
  waveMappers as never,
  STUB,
  STUB,
  STUB,
  STUB,
  STUB,
  STUB,
  STUB,
  STUB,
  metricsRecorder as never,
  STUB,
  // A new pinned drop is read from the drops table.
  dropsDb,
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

/**
 * The same writes as the freeze middleware sees them, for the wave, and a
 * new decision, an entry and a vote in the wave's decision.
 */
const REQUESTS = (waveId: string) =>
  [
    ['POST', `/v2/waves/${waveId}/metadata`, {}],
    ['DELETE', `/v2/waves/${waveId}/metadata/1`, undefined],
    ['POST', `/v2/drops/${dropOf(waveId)}/poll/vote`, {}],
    ['POST', '/drops', { wave_id: waveId, poll: {} }],
    ['POST', `/waves/${waveId}/rep/rating`, {}],
    ['POST', `/v3/waves/${waveId}/competitions`, {}],
    ['POST', `/v3/waves/${waveId}/competitions/${DECISION}/entries`, {}],
    [
      'PUT',
      `/v3/waves/${waveId}/competitions/${DECISION}/entries/${ENTRY}/votes/me`,
      {}
    ]
  ] as const;

/**
 * More of 6529.io's own writes to the wave, as their routes hand them to
 * the services: a new decision; a vote in its decision (the decision lock
 * runs the freeze check before the decision's own open check, so this is
 * the freeze's refusal, not the 409); a new pinned drop, which is the
 * wave's description drop; and hiding a group the wave uses.
 */
const DECISION_AND_GROUP_WRITES: readonly (readonly [
  string,
  () => Promise<unknown>
])[] = [
  [
    'new decision',
    () =>
      competitionLifecycleService.create(
        CHAIN_MADE,
        { idempotency_key: randomUUID(), config: {} } as never,
        ctxOf(CREATOR)
      )
  ],
  [
    'vote in its decision',
    () =>
      competitionVotingService.vote(
        CHAIN_MADE,
        DECISION,
        ENTRY,
        { idempotency_key: randomUUID(), config_version: 1, value: 1 },
        ctxOf(RATER)
      )
  ],
  [
    'new pinned drop',
    () =>
      waves.setPinnedDrop(
        CHAIN_MADE,
        { drop_id: dropOf(CHAIN_MADE) },
        ctxOf(CREATOR)
      )
  ],
  [
    'hiding a group it uses',
    () =>
      userGroupsService.changeVisibility(
        {
          group_id: GROUP,
          old_version_id: null,
          visible: false,
          profile_id: CREATOR
        },
        ctxOf(CREATOR)
      )
  ]
];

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

/** An error's status and code, as a refusal; "passed" for none. */
function described(error: unknown): string {
  if (error === undefined) return 'passed';
  const refused = error as { getStatusCode?: () => number; code?: string };
  return `refused ${refused.getStatusCode?.()} ${refused.code}`;
}

/** A write's outcome, named: its refusal's status and code, or taken. */
function refusal(name: string, write: Promise<unknown>): Promise<string> {
  return write.then(
    () => `${name} taken`,
    (error) => `${name} ${described(error)}`
  );
}

/**
 * What the middleware does with each of the wave's requests, named, so a
 * failure lists every request.
 */
async function middlewareOutcomes(waveId: string): Promise<string[]> {
  const outcomes: string[] = [];
  for (const [method, path, body] of REQUESTS(waveId))
    outcomes.push(
      `${method} ${path} ${described(await throughMiddleware(method, path, body))}`
    );
  return outcomes;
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

/** What the decision and group writes could change. */
async function decisionAndGroupState(): Promise<unknown> {
  return {
    wave: await waveRow(CHAIN_MADE),
    group: (
      await sqlExecutor.execute(
        `select * from ${USER_GROUPS_TABLE} where id = :id`,
        { id: GROUP }
      )
    )[0],
    decisions: await count(COMPETITIONS_TABLE),
    votes: await count(COMPETITION_VOTES_TABLE),
    commands: await count(COMPETITION_COMMANDS_TABLE)
  };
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
            is_direct_message: id === CHAIN_DM,
            admin_group_id: id === CHAIN_MADE ? GROUP : null
          },
          { id, name: id }
        )
      )
    ),
    withUserGroups([
      aUserGroup(
        { visible: true, is_private: false, is_direct_message: false },
        { id: GROUP, name: GROUP }
      )
    ]),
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
    },
    {
      table: COMPETITIONS_TABLE,
      rows: [
        {
          id: DECISION,
          wave_id: CHAIN_MADE,
          chain_id: CHAIN_DECISION,
          execution_mode: 'DISABLED',
          type: 'RANK',
          lifecycle: 'PUBLISHED',
          title: 'Made on the chain',
          participation_config: {},
          voting_config: {
            group_id: null,
            credit_type: 'TDH',
            credit_scope: 'WAVE',
            signature_required: false,
            starts_at: null,
            ends_at: null,
            max_votes_per_identity_to_entry: null,
            forbid_negative_votes: false
          },
          decision_config: {
            strategy: null,
            next_decision_time: null,
            winning_min_threshold: null,
            winning_max_threshold: null,
            winning_threshold_min_duration_ms: 0,
            max_winners: null,
            time_lock_ms: null
          },
          winner_config: {
            max_winners: null,
            winning_min_threshold: null,
            winning_max_threshold: null,
            winning_threshold_min_duration_ms: 0
          },
          outcome_config: [],
          config_version: 1,
          published_at: MADE,
          created_at: MADE,
          updated_at: MADE
        }
      ]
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
      expect(await middlewareOutcomes(CHAIN_MADE)).toEqual(
        REQUESTS(CHAIN_MADE).map(
          ([method, path]) =>
            `${method} ${path} refused ${WAVES_FROZEN_STATUS} ${WAVES_FROZEN_CODE}`
        )
      );
      expect(await middlewareOutcomes(MADE_HERE)).toEqual(
        REQUESTS(MADE_HERE).map(([method, path]) => `${method} ${path} passed`)
      );
      // The wave edit routes leave the freeze to the service, whose check
      // passes the wave made here; so does a new poll's.
      await expect(
        assertWaveWritable(MADE_HERE, ctxOf(CREATOR))
      ).resolves.toBeUndefined();
      await expect(
        assertPollCreationOpen(MADE_HERE, ctxOf(CREATOR))
      ).resolves.toBeUndefined();
    });

    it('refuses a new decision, a vote in its decision, a new pinned drop and hiding a group it uses with 423 WAVES_FROZEN, and writes nothing', async () => {
      // The vote reads the wave as its voter sees it: public.
      const eligible = jest
        .spyOn(userGroupsService, 'getGroupsUserIsEligibleFor')
        .mockResolvedValue([]);
      try {
        const before = await decisionAndGroupState();
        const outcomes: string[] = [];
        for (const [name, write] of DECISION_AND_GROUP_WRITES)
          outcomes.push(await refusal(name, write()));
        expect(outcomes).toEqual(
          DECISION_AND_GROUP_WRITES.map(
            ([name]) =>
              `${name} refused ${WAVES_FROZEN_STATUS} ${WAVES_FROZEN_CODE}`
          )
        );
        expect(await decisionAndGroupState()).toEqual(before);
      } finally {
        eligible.mockRestore();
      }
    });
  }
);
