import { randomUUID } from 'node:crypto';
import { AuthenticationContext } from '@/auth-context';
import { appFeatures } from '@/app-features';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import { ApiSetCompetitionVoteRequest } from '@/api/generated/models/ApiSetCompetitionVoteRequest';
import * as tables from '@/constants';
import { IdentityNotificationEntity } from '@/entities/IIdentityNotification';
import { competitionCreditService } from '@/competitions/competition-credit.service';
import * as redis from '@/redis';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { anIdentity, withIdentities } from '@/tests/fixtures/identity.fixture';
import { aWave, withWaves } from '@/tests/fixtures/wave.fixture';
import {
  aUserGroup,
  withUserGroups
} from '@/tests/fixtures/user-group.fixture';
import {
  HELD_CASES,
  holdOnChain,
  wavesFrozenBeforeSwitchOn,
  writeMirroredPolicy
} from '@/tests/fixtures/waves-scope-held.fixture';
import { competitionVotingService as service } from './competition-voting.service';
import { nativeCompetitionRuntimeService } from '@/competitions/native-competition-runtime.service';
import { Time } from '@/time';
import { WavesFrozenException } from '@/waves-freeze/waves-freeze';
import { competitionExecutionRouter } from '@/competitions/competition-execution.router';
import { CompetitionExecutionMode } from '@/entities/ICompetition';

const author = 'competition-author';
const voter = 'competition-voter';
const competitionId = '20000000-0000-4000-8000-000000000001';
const entryId = '20000000-0000-4000-8000-000000000002';
const dropId = 'competition-submission';
const visibilityGroup = 'competition-members';
const wave = aWave({}, { id: 'competition-hub', name: 'Competition hub' });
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
const context = (profileId = voter) => ({
  authenticationContext: new AuthenticationContext({
    authenticatedWallet: '0x0000000000000000000000000000000000000001',
    authenticatedProfileId: profileId,
    roleProfileId: null,
    activeProxyActions: []
  })
});
const vote = (
  value: number,
  request: Partial<ApiSetCompetitionVoteRequest> = {},
  profileId = voter
) =>
  service.vote(
    wave.id,
    competitionId,
    entryId,
    { idempotency_key: randomUUID(), config_version: 1, value, ...request },
    context(profileId)
  );
const notifications = () =>
  sqlExecutor.execute<IdentityNotificationEntity>(
    `select * from ${tables.IDENTITY_NOTIFICATIONS_TABLE} order by id`
  );

describeWithSeed(
  'Native competition vote notifications',
  [
    withWaves([wave]),
    withUserGroups([chainMembers]),
    withIdentities(
      [author, voter].map((profileId, index) =>
        anIdentity(
          { tdh: 100 },
          {
            profile_id: profileId,
            consolidation_key: `0xfixture${index}`,
            primary_address: `0xfixture${index}`,
            handle: profileId
          }
        )
      )
    ),
    {
      table: tables.COMPETITIONS_TABLE,
      rows: [
        {
          id: competitionId,
          wave_id: wave.id,
          execution_mode: 'ACTIVE',
          type: 'RANK',
          lifecycle: 'PUBLISHED',
          title: 'Notification fixture',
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
          published_at: 1,
          created_at: 1,
          updated_at: 1
        }
      ]
    },
    {
      table: tables.DROPS_TABLE,
      rows: [
        {
          id: dropId,
          wave_id: wave.id,
          author_id: author,
          created_at: 1,
          parts_count: 1,
          drop_type: 'COMPETITION'
        }
      ]
    },
    {
      table: tables.COMPETITION_ENTRIES_TABLE,
      rows: [
        {
          id: entryId,
          competition_id: competitionId,
          wave_id: wave.id,
          drop_id: dropId,
          submitter_id: author,
          status: 'ACTIVE',
          config_version: 1,
          submitted_at: 1
        }
      ]
    },
    {
      table: tables.COMPETITION_VOTES_TABLE,
      rows: [
        {
          id: 'author-vote',
          competition_id: competitionId,
          entry_id: entryId,
          voter_profile_id: author,
          value: 4,
          credit_spent: 4,
          created_at: 1,
          updated_at: 1
        }
      ]
    }
  ],
  () => {
    let originalNotifier: string | undefined;
    let originalPush: string | undefined;
    beforeEach(() => {
      originalNotifier = process.env.USER_NOTIFIER_ACTIVATED;
      originalPush = process.env.PUSH_NOTIFICATIONS_ACTIVATED;
      process.env.USER_NOTIFIER_ACTIVATED = 'true';
      process.env.PUSH_NOTIFICATIONS_ACTIVATED = 'true';
      jest
        .spyOn(userGroupsService, 'getGroupsUserIsEligibleFor')
        .mockResolvedValue([visibilityGroup]);
    });
    afterEach(() => {
      jest.restoreAllMocks();
      if (originalNotifier === undefined)
        delete process.env.USER_NOTIFIER_ACTIVATED;
      else process.env.USER_NOTIFIER_ACTIVATED = originalNotifier;
      if (originalPush === undefined)
        delete process.env.PUSH_NOTIFICATIONS_ACTIVATED;
      else process.env.PUSH_NOTIFICATIONS_ACTIVATED = originalPush;
    });

    it('refuses a vote when the waves freeze starts during the credit reconciliation', async () => {
      const freeze = Date.UTC(2026, 10, 25);
      const saved = {
        flag: process.env.FEATURE_WAVES_FROZEN,
        at: process.env.WAVES_FREEZE_AT
      };
      delete process.env.FEATURE_WAVES_FROZEN;
      process.env.WAVES_FREEZE_AT = new Date(freeze).toISOString();
      try {
        const now = jest
          .spyOn(Time, 'currentMillis')
          .mockReturnValue(freeze - 1);
        const reconcile =
          nativeCompetitionRuntimeService.reconcileVoterCredit.bind(
            nativeCompetitionRuntimeService
          );
        // The reconciliation takes the voter's credit rows after the
        // decision lock; the freeze starts while it waits.
        jest
          .spyOn(nativeCompetitionRuntimeService, 'reconcileVoterCredit')
          .mockImplementation(async (...args) => {
            const result = await reconcile(...args);
            now.mockReturnValue(freeze + 1);
            return result;
          });
        await expect(vote(10)).rejects.toBeInstanceOf(WavesFrozenException);
        expect(
          await sqlExecutor.execute(
            `select sequence from ${tables.COMPETITION_VOTE_HISTORY_TABLE}`
          )
        ).toEqual([]);
      } finally {
        if (saved.flag === undefined) delete process.env.FEATURE_WAVES_FROZEN;
        else process.env.FEATURE_WAVES_FROZEN = saved.flag;
        if (saved.at === undefined) delete process.env.WAVES_FREEZE_AT;
        else process.env.WAVES_FREEZE_AT = saved.at;
      }
    });

    it.each([null, visibilityGroup])(
      'creates a vote notification and durable push with visibility %s',
      async (visibilityGroupId) => {
        await sqlExecutor.execute(
          `update ${tables.WAVES_TABLE} set visibility_group_id=:visibilityGroupId where id=:id`,
          { id: wave.id, visibilityGroupId }
        );
        await expect(vote(10)).resolves.toMatchObject({ current_vote: 10 });
        const rows = await notifications();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          identity_id: author,
          additional_identity_id: voter,
          related_drop_id: dropId,
          wave_id: wave.id,
          cause: 'DROP_VOTED',
          visibility_group_id: visibilityGroupId
        });
        expect(JSON.parse(rows[0].additional_data)).toEqual({
          vote: 10,
          vote_change: 10,
          total_vote: 14
        });
        expect(
          await sqlExecutor.execute(
            `select notification_id from ${tables.PUSH_NOTIFICATION_OUTBOX_TABLE}`
          )
        ).toEqual([{ notification_id: rows[0].id }]);
      }
    );

    it.each([
      [15, 5, 19],
      [3, -7, 7],
      [0, -10, 4],
      [-3, -13, 1]
    ])(
      'notifies when a vote changes from 10 to %s',
      async (value, change, total) => {
        await vote(10);
        await vote(value);
        const rows = await notifications();
        expect(rows).toHaveLength(2);
        expect(JSON.parse(rows[1].additional_data)).toEqual({
          vote: value,
          vote_change: change,
          total_vote: total
        });
      }
    );

    it('does not duplicate notifications on retries or unchanged replacement votes', async () => {
      const request = { idempotency_key: randomUUID() };
      await vote(10, request);
      await vote(10, request);
      await vote(10);
      expect(await notifications()).toHaveLength(1);
      expect(
        await sqlExecutor.execute(
          `select notification_id from ${tables.PUSH_NOTIFICATION_OUTBOX_TABLE}`
        )
      ).toHaveLength(1);
      expect(
        await sqlExecutor.execute(
          `select sequence from ${tables.COMPETITION_VOTE_HISTORY_TABLE}`
        )
      ).toHaveLength(1);
    });

    it('rejects vote changes past the per-minute budget without writing them', async () => {
      const counts = new Map<string, number>();
      jest
        .spyOn(redis, 'redisIncrementWithExpiry')
        .mockImplementation(async (key) => {
          counts.set(key, (counts.get(key) ?? 0) + 1);
          return counts.get(key)!;
        });
      const original = process.env.COMPETITION_VOTE_CHANGES_PER_MINUTE;
      process.env.COMPETITION_VOTE_CHANGES_PER_MINUTE = '2';
      try {
        await vote(10);
        await vote(11);
        const rejected = await vote(12).catch((error: unknown) => error);
        expect(rejected).toMatchObject({
          code: 'VOTE_CHANGE_LIMIT',
          message: expect.stringContaining('Too many vote changes')
        });
        expect((rejected as { getStatusCode(): number }).getStatusCode()).toBe(
          429
        );
        // Re-sending the current value is not a change and is not counted.
        await expect(vote(11)).resolves.toMatchObject({ current_vote: 11 });
        expect(
          await sqlExecutor.execute(
            `select value from ${tables.COMPETITION_VOTE_HISTORY_TABLE} order by sequence`
          )
        ).toEqual([{ value: 10 }, { value: 11 }]);
        expect(
          await sqlExecutor.execute(
            `select value from ${tables.COMPETITION_VOTES_TABLE} where voter_profile_id=:voter`,
            { voter }
          )
        ).toEqual([{ value: 11 }]);
        expect(await notifications()).toHaveLength(2);
      } finally {
        if (original === undefined)
          delete process.env.COMPETITION_VOTE_CHANGES_PER_MINUTE;
        else process.env.COMPETITION_VOTE_CHANGES_PER_MINUTE = original;
      }
    });

    it('does not notify the submitter about their own votes', async () => {
      await expect(vote(10, {}, author)).resolves.toMatchObject({
        current_vote: 10
      });
      expect(await notifications()).toEqual([]);
      expect(
        await sqlExecutor.execute(
          `select notification_id from ${tables.PUSH_NOTIFICATION_OUTBOX_TABLE}`
        )
      ).toEqual([]);
    });

    it('rolls back the notification and push alongside a failed vote command', async () => {
      const getBudget = competitionCreditService.getBudget.bind(
        competitionCreditService
      );
      // Read current credit, then reconciled spending; fail the final response
      // read after the vote, notification and push have been written.
      jest
        .spyOn(competitionCreditService, 'getBudget')
        .mockImplementationOnce(getBudget)
        .mockImplementationOnce(getBudget)
        .mockRejectedValueOnce(new Error('Final budget read failed'));
      const request = { idempotency_key: randomUUID() };
      await expect(vote(10, request)).rejects.toThrow(
        'Final budget read failed'
      );
      expect(await notifications()).toEqual([]);
      expect(
        await sqlExecutor.execute(
          `select notification_id from ${tables.PUSH_NOTIFICATION_OUTBOX_TABLE}`
        )
      ).toEqual([]);
      expect(
        await sqlExecutor.execute(
          `select id from ${tables.COMPETITION_COMMANDS_TABLE}`
        )
      ).toEqual([]);
      expect(
        await sqlExecutor.execute(
          `select value from ${tables.COMPETITION_VOTES_TABLE} where voter_profile_id=:voter`,
          { voter }
        )
      ).toEqual([]);
      await expect(vote(10, request)).resolves.toMatchObject({
        current_vote: 10
      });
      expect(await notifications()).toHaveLength(1);
    });

    it('serializes concurrent allocations against the current voter budget', async () => {
      const secondEntry = randomUUID();
      await sqlExecutor.execute(
        `insert into ${tables.DROPS_TABLE}
         (id,wave_id,author_id,created_at,parts_count,drop_type)
         values ('second-submission',:waveId,:author,2,1,'COMPETITION')`,
        { waveId: wave.id, author }
      );
      await sqlExecutor.execute(
        `insert into ${tables.COMPETITION_ENTRIES_TABLE}
         (id,competition_id,wave_id,drop_id,submitter_id,status,config_version,submitted_at)
         values (:secondEntry,:competitionId,:waveId,'second-submission',:author,'ACTIVE',1,2)`,
        { secondEntry, competitionId, waveId: wave.id, author }
      );
      const results = await Promise.allSettled([
        vote(70),
        service.vote(
          wave.id,
          competitionId,
          secondEntry,
          { idempotency_key: randomUUID(), config_version: 1, value: 70 },
          context()
        )
      ]);
      expect(
        results.filter((result) => result.status === 'fulfilled')
      ).toHaveLength(1);
      expect(results.find((result) => result.status === 'rejected')).toEqual({
        status: 'rejected',
        reason: expect.objectContaining({
          message: 'Vote exceeds available credit or entry voting limits'
        })
      });
      expect(
        await sqlExecutor.execute(
          `select sum(credit_spent) as spent from ${tables.COMPETITION_VOTES_TABLE} where voter_profile_id=:voter`,
          { voter }
        )
      ).toEqual([{ spent: 70 }]);
    });

    describe('in an imported wave the chain holds, before the switch-on', () => {
      wavesFrozenBeforeSwitchOn(FREEZE);
      const decision = {
        execution_mode: CompetitionExecutionMode.ACTIVE,
        capabilities: [],
        wave_id: wave.id
      };
      const runsHere = () =>
        competitionExecutionRouter.isNativeExecutionAllowed(decision, {});

      it.each(HELD_CASES)(
        'refuses votes with 423 WAVES_FROZEN and runs no decision here (%s, read from %s)',
        async (policy, way) => {
          jest
            .spyOn(userGroupsService, 'getGroupsUserIsEligibleFor')
            .mockResolvedValue([chainMembers.id]);
          await writeMirroredPolicy(wave.id, policy, chainMembers.id);
          // By the rule alone the wave stays on 6529.io: it takes votes,
          // and the decision loop runs its decision.
          await expect(vote(10)).resolves.toMatchObject({ current_vote: 10 });
          expect(await runsHere()).toBe(true);

          await holdOnChain(wave.id, way);
          // The chain holds it: the freeze's refusal, and the decision
          // loop leaves the decision to the chain.
          await expect(vote(11)).rejects.toBeInstanceOf(WavesFrozenException);
          expect(await runsHere()).toBe(false);
          expect(
            await sqlExecutor.execute(
              `select value from ${tables.COMPETITION_VOTES_TABLE} where voter_profile_id=:voter`,
              { voter }
            )
          ).toEqual([{ value: 10 }]);
        }
      );
    });
  }
);
