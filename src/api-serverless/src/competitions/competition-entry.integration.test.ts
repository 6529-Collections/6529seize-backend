import { createHash, randomUUID } from 'node:crypto';
import { v5 as uuidv5 } from 'uuid';
import { Wallet } from 'ethers';
import { AuthenticationContext } from '@/auth-context';
import { appFeatures } from '@/app-features';
import { userGroupsService } from '@/api/community-members/user-groups.service';
import { competitionEntryService as service } from './competition-entry.service';
import { competitionEntryRepository as repository } from '@/competitions/competition-entry.repository';
import { competitionEntryDropHooks as hooks } from '@/competitions/competition-entry-drop-hooks';
import {
  canonicalCompetitionJson,
  competitionPayloadHash
} from '@/competitions/competition-command-identity';
import { competitionCreditService } from '@/competitions/competition-credit.service';
import { competitionRepository } from '@/competitions/competition.repository';
import { NativeCompetitionReader } from '@/competitions/native-competition.reader';
import { describeWithSeed } from '@/tests/_setup/seed';
import { aWave, withWaves } from '@/tests/fixtures/wave.fixture';
import { anIdentity, withIdentities } from '@/tests/fixtures/identity.fixture';
import { aProfile, withProfiles } from '@/tests/fixtures/profile.fixture';
import {
  aUserGroup,
  withUserGroups
} from '@/tests/fixtures/user-group.fixture';
import { withProfileGroups } from '@/tests/fixtures/profile-group.fixture';
import { competitionService } from '@/competitions/competition.service';
import { ApiDropType } from '@/api/generated/models/ApiDropType';
import { sqlExecutor } from '@/sql-executor';
import * as tables from '@/constants';
import { dropsDb } from '@/drops/drops.db';
import { CreateOrUpdateDropModel } from '@/drops/create-or-update-drop.model';
import { DropType } from '@/entities/IDrop';
import { prePublicationModerationService } from '@/content-moderation/pre-publication-moderation.service';
import { ApiCreateCompetitionEntryRequest } from '@/api/generated/models/ApiCreateCompetitionEntryRequest';
import { ApiUpdateCompetitionEntryContentRequest } from '@/api/generated/models/ApiUpdateCompetitionEntryContentRequest';
import { wavesScopeService } from '@/waves-scope/waves-scope.service';
import { COMPETITION_ENTRY_EDIT_ERROR_CODES } from '@/competitions/competition-entry-edit-window';
import { competitionVoteChangeBudget } from '@/competitions/competition-vote-change-budget';
import { moderationFingerprint } from '@/content-moderation/moderation-review.types';
import { dropCreationService } from '@/api/drops/drop-creation.api.service';
import { NotFoundException } from '@/exceptions';
import { competitionVotingService } from './competition-voting.service';
import { createOrUpdateDrop } from '@/drops/create-or-update-drop.use-case';
import * as pushNotifications from '@/api/push-notifications/push-notifications.service';
import { apiDropV2Service } from '@/api/drops/api-drop-v2.service';
import { moderationReviewDb } from '@/content-moderation/moderation-review.db';
import { competitionCommandRepository } from '@/competitions/competition-command.repository';
import { Time } from '@/time';
import { WavesFrozenException } from '@/waves-freeze/waves-freeze';
import { stubWavesScope } from '@/tests/fixtures/waves-scope.fixture';
import {
  HELD_CASES,
  holdOnChain,
  wavesFrozenBeforeSwitchOn,
  writeMirroredPolicy
} from '@/tests/fixtures/waves-scope-held.fixture';
import { PageSortDirection } from '@/api/page-request';
import {
  withLegacyCompetitionGetFacade,
  isLegacyCompetitionGetFacadeScope
} from '@/competitions/legacy-competition-get-facade';

const actor = 'entry-author';
const nativeMembersId = randomUUID();
const nativeMembers = aUserGroup(
  { profile_group_id: nativeMembersId, is_direct_message: false },
  { id: 'native-only-members', name: 'Native-only members' }
);
const nativeExcluded = aUserGroup(
  { tdh_min: 101, is_direct_message: false },
  { id: 'native-only-tdh', name: 'Native-only TDH' }
);
const wallet = Wallet.createRandom();
const mentionedWallet = Wallet.createRandom();
const competitionId = '10000000-0000-4000-8000-000000000001';
const wave = aWave(
  { created_by: 'admin', chat_enabled: false, chat_group_id: 'chat-only' },
  { id: 'entry-hub', name: 'Entry hub' }
);
const privateParent = aWave(
  { visibility_group_id: 'private-parent-members' },
  { id: 'entry-private-parent', name: 'Private parent' }
);
const otherWave = aWave({}, { id: 'entry-other-hub', name: 'Other hub' });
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
/**
 * A new context for each test, made in the first beforeEach below. A
 * context keeps some reads for its life, as one request does, so one
 * context for the whole file would give a test an earlier test's reads.
 */
function newContext() {
  return {
    authenticationContext: new AuthenticationContext({
      authenticatedWallet: wallet.address,
      authenticatedProfileId: actor,
      roleProfileId: null,
      activeProxyActions: []
    })
  };
}
let ctx = newContext();
const participation = {
  group_id: null,
  signature_required: false,
  max_entries_per_participant: null,
  required_metadata: [],
  required_media: [],
  submission_type: null,
  identity_submission_strategy: null,
  identity_submission_duplicates: null,
  starts_at: null,
  ends_at: null,
  terms: null
};
const record = {
  id: competitionId,
  wave_id: wave.id,
  legacy_wave_id: null,
  execution_mode: 'ACTIVE',
  type: 'RANK',
  lifecycle: 'PUBLISHED',
  title: 'Entry fixture',
  participation_config: participation,
  voting_config: {
    group_id: null,
    credit_type: 'TDH',
    credit_scope: 'WAVE',
    credit_category: null,
    credit_creditor: null,
    credit_nfts: [],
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
};
let requestMetadata: { data_key: string; data_value: string }[] = [];
const request = (_label = 'content-a'): ApiCreateCompetitionEntryRequest => ({
  idempotency_key: randomUUID(),
  config_version: 1,
  drop: {
    wave_id: wave.id,
    drop_type: ApiDropType.Participatory,
    title: null,
    parts: [{ content: 'Original content', quoted_drop: null, media: [] }],
    metadata: requestMetadata,
    referenced_nfts: [],
    mentioned_users: [],
    mentioned_waves: [],
    signature: null
  }
});
async function updateParticipation(patch: Record<string, unknown>) {
  await sqlExecutor.execute(
    `update ${tables.COMPETITIONS_TABLE} set participation_config=:config where id=:id`,
    {
      id: competitionId,
      config: JSON.stringify({ ...participation, ...patch })
    }
  );
}
async function signedRequest(): Promise<ApiCreateCompetitionEntryRequest> {
  const input = request();
  const now = Date.now();
  const message = canonicalCompetitionJson({
    domain: '6529-competition-v1',
    audience: 'api.6529.io',
    chain_id: 1,
    action: 'ENTRY_CREATE',
    wave_id: wave.id,
    competition_id: competitionId,
    competition_entry_id: null,
    drop_id: null,
    config_version: 1,
    actor_profile_id: actor,
    actor_wallet: wallet.address.toLowerCase(),
    payload_hash: competitionPayloadHash({
      drop: input.drop,
      drop_id: null
    }),
    nonce: randomUUID(),
    issued_at: now,
    expires_at: now + 300000
  });
  return {
    ...input,
    signature: { message, signature: await wallet.signMessage(message) }
  };
}
async function model(dropId: string): Promise<CreateOrUpdateDropModel> {
  const drop = (await dropsDb.findDropById(dropId))!;
  return {
    ...(await repository.loadDropContent(drop, {})),
    drop_id: dropId,
    author_identity: actor,
    author_id: actor,
    signature: null,
    drop_type: DropType.CHAT,
    is_additional_action_promised: null
  };
}

describeWithSeed(
  'Native entry commands and content history',
  [
    withWaves([wave, privateParent, otherWave]),
    withUserGroups([nativeMembers, nativeExcluded, chainMembers]),
    withProfileGroups([
      { profile_group_id: nativeMembersId, profile_id: actor }
    ]),
    withProfiles([
      aProfile({
        external_id: actor,
        handle: 'entrant',
        primary_wallet: wallet.address
      })
    ]),
    withIdentities([
      anIdentity(
        { tdh: 100 },
        {
          profile_id: actor,
          consolidation_key: wallet.address,
          primary_address: wallet.address,
          handle: 'entrant'
        }
      ),
      anIdentity(
        { tdh: 100 },
        {
          profile_id: 'mentioned-profile',
          consolidation_key: mentionedWallet.address,
          primary_address: mentionedWallet.address,
          handle: 'mentioned'
        }
      )
    ]),
    { table: tables.COMPETITIONS_TABLE, rows: [record] },
    {
      table: tables.DROPS_TABLE,
      rows: ['content-a', 'content-b'].map((id) => ({
        id,
        wave_id: wave.id,
        author_id: actor,
        created_at: 1,
        parts_count: 1,
        drop_type: 'CHAT'
      }))
    },
    {
      table: tables.DROPS_PARTS_TABLE,
      rows: ['content-a', 'content-b'].map((id) => ({
        drop_id: id,
        wave_id: wave.id,
        drop_part_id: 1,
        content: 'Original content'
      }))
    }
  ],
  () => {
    let originalApiBaseUrl: string | undefined;
    beforeEach(() => {
      ctx = newContext();
      requestMetadata = [];
      originalApiBaseUrl = process.env.API_BASE_URL;
      process.env.API_BASE_URL = 'https://api.6529.io/api';
      jest
        .spyOn(userGroupsService, 'getGroupsUserIsEligibleFor')
        .mockResolvedValue([]);
    });
    afterEach(() => {
      jest.restoreAllMocks();
      if (originalApiBaseUrl === undefined) delete process.env.API_BASE_URL;
      else process.env.API_BASE_URL = originalApiBaseUrl;
    });

    describe('when the waves freeze starts during a lock wait', () => {
      const freeze = Date.UTC(2026, 10, 25);
      const names = ['FEATURE_WAVES_FROZEN', 'WAVES_FREEZE_AT'];
      const saved: Record<string, string | undefined> = {};
      beforeEach(() => {
        for (const name of names) saved[name] = process.env[name];
        delete process.env.FEATURE_WAVES_FROZEN;
        process.env.WAVES_FREEZE_AT = new Date(freeze).toISOString();
        // The hub's chat group has no group row, so the hub stays on
        // 6529.io and is never frozen. Here it moves: which waves move is
        // the waves scope's own test.
        stubWavesScope();
      });
      afterEach(() => {
        for (const name of names) {
          if (saved[name] === undefined) delete process.env[name];
          else process.env[name] = saved[name];
        }
      });

      /** The freeze time passes once `method` has its lock. */
      function freezeAfter(target: object, method: string) {
        const now = jest
          .spyOn(Time, 'currentMillis')
          .mockReturnValue(freeze - 1);
        const spyOn = jest.spyOn as (
          object: object,
          method: string
        ) => jest.SpyInstance;
        const original = (target as Record<string, any>)[method].bind(target);
        spyOn(target, method).mockImplementation(async (...args: unknown[]) => {
          const result = await original(...args);
          now.mockReturnValue(freeze + 1);
          return result;
        });
      }

      async function entryRows() {
        return sqlExecutor.execute(
          `select id from ${tables.COMPETITION_ENTRIES_TABLE}`
        );
      }

      it("refuses the entry before its drop is written (the author's profile lock)", async () => {
        freezeAfter(moderationReviewDb, 'lockProfile');
        const insertDrop = jest.spyOn(dropsDb, 'insertDrop');
        await expect(
          service.create(wave.id, competitionId, request(), ctx)
        ).rejects.toBeInstanceOf(WavesFrozenException);
        expect(insertDrop).not.toHaveBeenCalled();
        expect(await entryRows()).toEqual([]);
      });

      it("refuses the entry after its drop is written (the drop's lock)", async () => {
        freezeAfter(competitionCommandRepository, 'lockDrop');
        const insertDrop = jest.spyOn(dropsDb, 'insertDrop');
        await expect(
          service.create(wave.id, competitionId, request(), ctx)
        ).rejects.toBeInstanceOf(WavesFrozenException);
        // The drop write was rolled back with the refused entry.
        expect(insertDrop).toHaveBeenCalledTimes(1);
        expect(await entryRows()).toEqual([]);
      });
    });

    describe('in an imported wave the chain holds, before the switch-on', () => {
      wavesFrozenBeforeSwitchOn(FREEZE);

      it.each(HELD_CASES)(
        'refuses a new entry with 423 WAVES_FROZEN before its drop is written (%s, read from %s)',
        async (policy, way) => {
          jest
            .spyOn(userGroupsService, 'getGroupsUserIsEligibleFor')
            .mockResolvedValue([chainMembers.id]);
          await writeMirroredPolicy(wave.id, policy, chainMembers.id);
          // By the rule alone the wave stays on 6529.io and takes entries.
          await expect(
            service.create(wave.id, competitionId, request(), ctx)
          ).resolves.toMatchObject({ wave_id: wave.id });

          await holdOnChain(wave.id, way);
          const insertDrop = jest.spyOn(dropsDb, 'insertDrop');
          await expect(
            service.create(wave.id, competitionId, request(), ctx)
          ).rejects.toBeInstanceOf(WavesFrozenException);
          expect(insertDrop).not.toHaveBeenCalled();
          expect(
            await sqlExecutor.execute(
              `select id from ${tables.COMPETITION_ENTRIES_TABLE}`
            )
          ).toHaveLength(1);
        }
      );
    });

    it.each([false, true])(
      'reads native vote details through the legacy GET scope with primary=%s',
      async (primary) => {
        if (primary) {
          await sqlExecutor.execute(
            `update ${tables.COMPETITIONS_TABLE} set legacy_wave_id=:waveId where id=:id`,
            { waveId: wave.id, id: competitionId }
          );
        }
        const entry = await service.create(
          wave.id,
          competitionId,
          request(),
          ctx
        );
        await withLegacyCompetitionGetFacade(async () => {
          expect(
            await apiDropV2Service.findVoteSummaryByDropIdOrThrow(
              entry.drop_id,
              ctx
            )
          ).toEqual({});
        });
        // A second allocation replaces the first and records both values.
        for (const value of [7, -3]) {
          await competitionVotingService.vote(
            wave.id,
            competitionId,
            entry.id,
            { idempotency_key: randomUUID(), config_version: 1, value },
            ctx
          );
        }
        await withLegacyCompetitionGetFacade(async () => {
          expect(await dropsDb.findDropById(entry.drop_id)).toMatchObject({
            drop_type: primary ? DropType.PARTICIPATORY : DropType.CHAT
          });
          const voters = await apiDropV2Service.findVotersByDropIdOrThrow(
            entry.drop_id,
            { page: 1, page_size: 20, sort_direction: PageSortDirection.DESC },
            ctx
          );
          expect(voters).toMatchObject({
            count: 1,
            next: false,
            data: [{ vote: -3, voter: { id: actor } }]
          });
          const logs = await apiDropV2Service.findVoteEditLogsByDropIdOrThrow(
            entry.drop_id,
            { offset: 0, limit: 20, sort_direction: PageSortDirection.DESC },
            ctx
          );
          expect(logs).toMatchObject([
            { old_vote: 7, new_vote: -3, voter: { id: actor } },
            { old_vote: 0, new_vote: 7, voter: { id: actor } }
          ]);
          expect(
            await apiDropV2Service.findVoteSummaryByDropIdOrThrow(
              entry.drop_id,
              ctx
            )
          ).toMatchObject({
            vote_distribution: {
              positive_total: 0,
              negative_total: -3,
              positive_votes: [],
              negative_votes: [{ vote: -3, voter: { id: actor } }]
            }
          });
          expect(
            await apiDropV2Service.findVotersCsvByDropIdOrThrow(
              entry.drop_id,
              ctx
            )
          ).toMatchObject([{ handle: 'entrant', vote: -3 }]);
          expect(isLegacyCompetitionGetFacadeScope()).toBe(true);
        });
        expect(await dropsDb.findDropById(entry.drop_id)).toMatchObject({
          drop_type: DropType.COMPETITION
        });
      }
    );

    it.each([
      { mainStage: true, anonymous: false, expected: true },
      { mainStage: true, anonymous: true, expected: false },
      { mainStage: false, anonymous: false, expected: false }
    ])(
      'freezes artwork alert eligibility on confirmed entry creation: %j',
      async ({ mainStage, anonymous, expected }) => {
        if (mainStage)
          await sqlExecutor.execute(
            `insert into ${tables.COMPETITION_CAPABILITIES_TABLE} (capability,competition_id,wave_id,assigned_at) values ('MAIN_STAGE',:competitionId,:waveId,1)`,
            { competitionId, waveId: wave.id }
          );
        await updateParticipation({ anonymous_submissions: anonymous });
        const input = request();
        const created = await service.create(
          wave.id,
          competitionId,
          input,
          ctx
        );
        await service.create(wave.id, competitionId, input, ctx);
        const rows = await sqlExecutor.execute<{ eligible: string }>(
          `select json_unquote(json_extract(event, '$.data.artwork_alert_eligible')) as eligible from ${tables.COMPETITION_OUTBOX_TABLE} where json_unquote(json_extract(event, '$.competition_entry_id'))=:entry and json_unquote(json_extract(event, '$.event_type'))='COMPETITION_ENTRY_CREATED'`,
          { entry: created.id }
        );
        expect(rows).toEqual([{ eligible: String(expected) }]);
      }
    );

    it('enforces Main Stage traits and stores omitted defaults separately from the signed payload', async () => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        MAIN_STAGE_TRAIT_VALIDATION_ENABLED: 'true'
      });
      await sqlExecutor.execute(
        `insert into ${tables.COMPETITION_CAPABILITIES_TABLE} (capability,competition_id,wave_id,assigned_at) values ('MAIN_STAGE',:competitionId,:waveId,1)`,
        { competitionId, waveId: wave.id }
      );
      await updateParticipation({ signature_required: true });
      requestMetadata = Object.entries({
        title: 'Artwork',
        description: 'Artwork description',
        artist: 'Artist',
        memeName: 'Freestyle',
        palette: 'Color',
        pointsPower: '1',
        pointsWisdom: '2',
        pointsLoki: '-2',
        pointsSpeed: '0',
        food: 'Pie'
      }).map(([data_key, data_value]) => ({ data_key, data_value }));
      await expect(
        service.create(wave.id, competitionId, await signedRequest(), ctx)
      ).rejects.toThrow('pointsSpeed (INVALID_POINTS)');

      requestMetadata = requestMetadata.map((item) =>
        item.data_key === 'pointsSpeed' ? { ...item, data_value: '1.5' } : item
      );
      const input = await signedRequest();
      const entry = await service.create(wave.id, competitionId, input, ctx);
      const metadata = (
        await service.getContent(wave.id, competitionId, entry.id, ctx)
      ).metadata;
      expect(metadata).toEqual(
        expect.arrayContaining([
          { data_key: 'bonus', data_value: 'No' },
          { data_key: 'pepe', data_value: 'false' },
          { data_key: 'food', data_value: 'Pie' },
          { data_key: 'pointsSpeed', data_value: '1.5' }
        ])
      );
      const stored = await sqlExecutor.oneOrNull<{ signed_content: string }>(
        `select signed_content from ${tables.COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE} where entry_id=:id`,
        { id: entry.id }
      );
      expect(JSON.parse(stored!.signed_content)).toEqual(input.drop);
      await expect(
        service.create(wave.id, competitionId, input, ctx)
      ).resolves.toEqual(entry);
    });

    it('creates native submissions with obsolete vote tables physically absent', async () => {
      await sqlExecutor.execute(
        `update ${tables.COMPETITIONS_TABLE} set legacy_wave_id=:waveId where id=:id`,
        { waveId: wave.id, id: competitionId }
      );
      const entry = await service.create(
        wave.id,
        competitionId,
        request(),
        ctx
      );
      expect(await dropsDb.findDropById(entry.drop_id)).toMatchObject({
        drop_type: DropType.COMPETITION
      });
      for (const table of [
        tables.WAVE_LEADERBOARD_ENTRIES_TABLE,
        tables.DROP_REAL_VOTE_IN_TIME_TABLE
      ]) {
        expect(
          await sqlExecutor.execute(
            `select TABLE_NAME from information_schema.TABLES where TABLE_SCHEMA=database() and TABLE_NAME=:table`,
            { table }
          )
        ).toEqual([]);
      }
      expect(
        await competitionVotingService.vote(
          wave.id,
          competitionId,
          entry.id,
          {
            idempotency_key: randomUUID(),
            config_version: 1,
            value: 7
          },
          ctx
        )
      ).toMatchObject({ current_vote: 7 });
      for (const table of [
        tables.WAVE_LEADERBOARD_ENTRIES_TABLE,
        tables.DROP_REAL_VOTE_IN_TIME_TABLE,
        tables.DROP_REAL_VOTER_VOTE_IN_TIME_TABLE,
        tables.DROP_VOTER_STATE_TABLE
      ])
        expect(
          await sqlExecutor.execute(
            `select TABLE_NAME from information_schema.TABLES where TABLE_SCHEMA=database() and TABLE_NAME=:table`,
            { table }
          )
        ).toEqual([]);
      expect(
        await competitionVotingService.vote(
          wave.id,
          competitionId,
          entry.id,
          { idempotency_key: randomUUID(), config_version: 1, value: 8 },
          ctx
        )
      ).toMatchObject({ current_vote: 8 });
    });
    it('masks cross-wave content routes and a private parent from anonymous readers', async () => {
      const entry = await service.create(
        wave.id,
        competitionId,
        request(),
        ctx
      );
      expect(
        await service.getContent(wave.id, competitionId, entry.id, {})
      ).toMatchObject({
        parts: [{ content: 'Original content' }],
        signature: null
      });
      await expect(
        service.getContent(otherWave.id, competitionId, entry.id, {})
      ).rejects.toBeInstanceOf(NotFoundException);
      await sqlExecutor.execute(
        `update ${tables.WAVES_TABLE} set parent_wave_id=:parentId where id=:waveId`,
        { parentId: privateParent.id, waveId: wave.id }
      );
      await expect(
        service.getContent(wave.id, competitionId, entry.id, {})
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(await repository.getContent(entry.id, {})).not.toBeNull();
    });

    it('does not return a moderated snapshot to an anonymous reader', async () => {
      const entry = await service.create(
        wave.id,
        competitionId,
        request(),
        ctx
      );
      await sqlExecutor.execute(
        `insert into ${tables.CONTENT_MODERATION_DROP_STATES_TABLE} (drop_id,status,updated_at) values (:dropId,'MODERATOR_REMOVED',1)`,
        { dropId: entry.drop_id }
      );
      await expect(
        service.getContent(wave.id, competitionId, entry.id, {})
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(await repository.getContent(entry.id, {})).not.toBeNull();
    });

    it('keeps maximum-safe sign switches exact in votes, history and Main Stage metrics', async () => {
      const entry = await service.create(
        wave.id,
        competitionId,
        request(),
        ctx
      );
      const maximum = Number.MAX_SAFE_INTEGER;
      await sqlExecutor.execute(
        `update ${tables.IDENTITIES_TABLE} set tdh=:maximum where profile_id=:actor`,
        { maximum, actor }
      );
      await sqlExecutor.execute(
        `insert into ${tables.COMPETITION_CAPABILITIES_TABLE} (capability,competition_id,wave_id,assigned_at) values ('MAIN_STAGE',:competitionId,:waveId,1)`,
        { competitionId, waveId: wave.id }
      );
      for (const value of [maximum, 1 - maximum, maximum]) {
        const budget = await competitionVotingService.vote(
          wave.id,
          competitionId,
          entry.id,
          {
            idempotency_key: randomUUID(),
            config_version: 1,
            value
          },
          ctx
        );
        expect(budget.current_vote).toBe(value);
        expect(budget.spent).toBe(Math.abs(value));
        const [metric] = await sqlExecutor.execute<{ value: string }>(
          `select cast(value_sum as char) as value from ${tables.METRIC_ROLLUP_HOUR_TABLE} where metric='MAIN_STAGE_VOTE' and scope=:actor`,
          { actor }
        );
        expect(metric.value).toBe(String(value));
      }
      expect(
        await sqlExecutor.execute(
          `select cast(previous_value as char) as previous_value,cast(value as char) as value,cast(credit_delta as char) as credit_delta from ${tables.COMPETITION_VOTE_HISTORY_TABLE} where entry_id=:entryId order by sequence`,
          { entryId: entry.id }
        )
      ).toEqual([
        {
          previous_value: '0',
          value: String(maximum),
          credit_delta: String(maximum)
        },
        {
          previous_value: String(maximum),
          value: String(1 - maximum),
          credit_delta: '-1'
        },
        {
          previous_value: String(1 - maximum),
          value: String(maximum),
          credit_delta: '1'
        }
      ]);
    });

    it('rolls back newly created content when the entry snapshot cannot be saved', async () => {
      jest
        .spyOn(prePublicationModerationService, 'evaluate')
        .mockResolvedValue(undefined);
      jest
        .spyOn(repository, 'saveContent')
        .mockRejectedValue(new Error('snapshot failure'));
      await expect(
        service.create(
          wave.id,
          competitionId,
          {
            idempotency_key: randomUUID(),
            config_version: 1,
            drop: {
              wave_id: wave.id,
              drop_type: ApiDropType.Chat,
              title: null,
              parts: [{ content: 'Rolled back', quoted_drop: null, media: [] }],
              metadata: [],
              referenced_nfts: [],
              mentioned_users: [],
              mentioned_waves: [],
              signature: null
            }
          },
          ctx
        )
      ).rejects.toThrow('snapshot failure');
      expect(
        await sqlExecutor.execute(`select id from ${tables.DROPS_TABLE}`)
      ).toHaveLength(2);
      expect(
        await sqlExecutor.execute(
          `select id from ${tables.COMPETITION_ENTRIES_TABLE}`
        )
      ).toEqual([]);
      expect(
        await sqlExecutor.execute(
          `select id from ${tables.COMPETITION_COMMANDS_TABLE}`
        )
      ).toEqual([]);
    });

    it('rejects presentation changes for both signed and unsigned competition drops', async () => {
      for (const input of [await signedRequest(), request()]) {
        const entry = await service.create(wave.id, competitionId, input, ctx);
        await expect(
          dropCreationService.toggleHideLinkPreview(
            { dropId: entry.drop_id, hideLinkPreview: true },
            ctx
          )
        ).rejects.toThrow('cannot be edited');
        expect(
          await sqlExecutor.execute(
            `select version from ${tables.COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE} where entry_id=:id`,
            { id: entry.id }
          )
        ).toEqual([{ version: 1 }]);
      }
    });

    it('keeps chat editable while rejecting conversion of an existing chat drop', async () => {
      const editable = await model('content-a');
      const edit = await sqlExecutor.executeNativeQueriesInTransaction(
        (connection) =>
          hooks.prepareUpdate(editable, async () => {}, { ...ctx, connection })
      );
      expect(edit.entries).toEqual([]);
      await expect(
        service.create(
          wave.id,
          competitionId,
          {
            ...request(),
            drop_id: 'content-a'
          } as ApiCreateCompetitionEntryRequest,
          ctx
        )
      ).rejects.toThrow('existing drops cannot be entered');
      expect((await dropsDb.findDropById('content-a'))?.drop_type).toBe('CHAT');
    });

    it('never reuses a competition drop, including withdrawn entries and winners', async () => {
      const entry = await service.create(
        wave.id,
        competitionId,
        request(),
        ctx
      );
      for (const status of ['ACTIVE', 'WITHDRAWN', 'WINNER']) {
        await sqlExecutor.execute(
          `update ${tables.COMPETITION_ENTRIES_TABLE} set status=:status where id=:id`,
          { status, id: entry.id }
        );
        await expect(
          service.create(
            wave.id,
            competitionId,
            {
              ...request(),
              drop_id: entry.drop_id
            } as ApiCreateCompetitionEntryRequest,
            ctx
          )
        ).rejects.toThrow('existing drops cannot be entered');
        await expect(
          repository.assertDropAvailable(entry.drop_id, randomUUID(), {})
        ).rejects.toThrow('exactly one decision');
      }
      expect(
        await sqlExecutor.execute(
          `select id from ${tables.COMPETITION_ENTRIES_TABLE}`
        )
      ).toHaveLength(1);
    });

    it('keeps historical moderation suppression if stored content changes outside the application', async () => {
      const entry = await service.create(
        wave.id,
        competitionId,
        request(),
        ctx
      );
      const content = (await repository.getContent(entry.id, {}))!;
      const revision = moderationFingerprint({
        title: content.title,
        parts: content.parts.map((part) => ({ content: part.content }))
      });
      await sqlExecutor.execute(
        `insert into ${tables.CONTENT_MODERATION_ITEMS_TABLE} (id,subject_type,subject_id,operation,policy_family,policy_version,content_fingerprint,scope,outcome,\`trigger\`,review_status,suppressed,created_at,updated_at)
        values (:id,'DROP',:dropId,'REPORT','WAVE_CONTENT','test',:revision,:scope,'ALLOW','REPORT','REVIEWED',true,1,1)`,
        {
          id: 'a'.repeat(64),
          dropId: entry.drop_id,
          revision,
          scope: JSON.stringify({ published_revision: revision })
        }
      );
      await sqlExecutor.execute(
        `update ${tables.DROPS_PARTS_TABLE} set content='New shared chat' where drop_id=:dropId`,
        { dropId: entry.drop_id }
      );
      await expect(
        service.getContent(wave.id, competitionId, entry.id, ctx)
      ).rejects.toThrow('unavailable');
      await expect(
        service.getContent(wave.id, competitionId, entry.id, {})
      ).rejects.toThrow('unavailable');
      expect(await repository.getContent(entry.id, {})).toMatchObject({
        parts: [{ content: 'Original content' }]
      });
    });

    it('serializes IDENTITY duplicate rules using normalized entry snapshots', async () => {
      await updateParticipation({
        submission_type: 'IDENTITY',
        identity_submission_strategy: 'ONLY_MYSELF',
        identity_submission_duplicates: 'NEVER_ALLOW'
      });
      await sqlExecutor.execute(
        `insert into ${tables.DROP_METADATA_TABLE} (drop_id,data_key,data_value) values ('content-a','identity','entrant'),('content-b','identity','entrant')`
      );
      requestMetadata = [{ data_key: 'identity', data_value: 'entrant' }];
      const attempts = await Promise.allSettled([
        service.create(wave.id, competitionId, request(), ctx),
        service.create(wave.id, competitionId, request('content-b'), ctx)
      ]);
      expect(
        attempts.filter((result) => result.status === 'fulfilled')
      ).toHaveLength(1);
      const [entry] = await sqlExecutor.execute<{ id: string }>(
        `select id from ${tables.COMPETITION_ENTRIES_TABLE}`
      );
      expect(await repository.getContent(entry.id, {})).toMatchObject({
        metadata: [{ data_key: 'identity', data_value: actor }]
      });
      expect(
        await sqlExecutor.execute(
          `select data_value from ${tables.DROP_METADATA_TABLE} where drop_id in ('content-a','content-b')`
        )
      ).toEqual([{ data_value: 'entrant' }, { data_value: 'entrant' }]);
    });

    it('atomically creates new signed competition content through moderation despite chat-only restrictions', async () => {
      const execute = createOrUpdateDrop.execute.bind(createOrUpdateDrop);
      jest
        .spyOn(createOrUpdateDrop, 'execute')
        .mockImplementation(async (...args) => ({
          ...(await execute(...args)),
          pending_push_notification_ids: [101, 102]
        }));
      jest
        .spyOn(pushNotifications, 'sendIdentityPushNotifications')
        .mockResolvedValue(undefined);
      const evaluate = jest
        .spyOn(prePublicationModerationService, 'evaluate')
        .mockResolvedValue(undefined);
      const input: ApiCreateCompetitionEntryRequest = {
        idempotency_key: randomUUID(),
        config_version: 1,
        drop: {
          wave_id: wave.id,
          drop_type: ApiDropType.Participatory,
          title: '  Entry title  ',
          parts: [
            {
              content: 'A signed native submission',
              quoted_drop: null,
              media: []
            }
          ],
          metadata: [],
          referenced_nfts: [],
          mentioned_users: [],
          mentioned_waves: [],
          signature: null
        }
      };
      const original = JSON.parse(JSON.stringify(input.drop));
      const now = Date.now();
      const message = canonicalCompetitionJson({
        domain: '6529-competition-v1',
        audience: 'api.6529.io',
        chain_id: 1,
        action: 'ENTRY_CREATE',
        wave_id: wave.id,
        competition_id: competitionId,
        competition_entry_id: null,
        drop_id: null,
        config_version: 1,
        actor_profile_id: actor,
        actor_wallet: wallet.address.toLowerCase(),
        payload_hash: competitionPayloadHash({
          drop: input.drop,
          drop_id: null
        }),
        nonce: randomUUID(),
        issued_at: now,
        expires_at: now + 300000
      });
      input.signature = {
        message,
        signature: await wallet.signMessage(message)
      };
      const entry = await service.create(wave.id, competitionId, input, ctx);
      const event = await sqlExecutor.oneOrNull<{ event: string }>(
        `select event from ${tables.COMPETITION_OUTBOX_TABLE} where competition_id=:competitionId and semantic_key=:semanticKey`,
        {
          competitionId,
          semanticKey: `${competitionId}:entry:${input.idempotency_key}`
        }
      );
      expect(JSON.parse(event!.event)).toMatchObject({
        event_type: 'COMPETITION_ENTRY_CREATED',
        competition_entry_id: entry.id,
        data: { pending_push_notification_ids: [101, 102] }
      });
      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(input.drop).toEqual(original);
      const drop = (await dropsDb.findDropById(entry.drop_id))!;
      expect(drop).toMatchObject({
        drop_type: 'COMPETITION',
        title: 'Entry title',
        signature: null
      });
      const replay = await service.create(wave.id, competitionId, input, ctx);
      expect(replay).toEqual(entry);
      expect(evaluate).toHaveBeenCalledTimes(1);
      const stored = await sqlExecutor.oneOrNull<{
        signed_payload: string;
        signed_content: string;
      }>(
        `select signed_payload,signed_content from ${tables.COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE} where entry_id=:id`,
        { id: entry.id }
      );
      expect(JSON.parse(stored!.signed_payload)).toEqual({
        drop: original,
        drop_id: null
      });
      expect(JSON.parse(stored!.signed_content)).toEqual(original);
    });

    it('serializes duplicate retries, retains competition content and exposes no signature fields', async () => {
      const input = await signedRequest();
      const [first, retry] = await Promise.all([
        service.create(wave.id, competitionId, input, ctx),
        service.create(wave.id, competitionId, input, ctx)
      ]);
      expect(retry).toEqual(first);
      expect(
        await sqlExecutor.execute(
          `select id from ${tables.COMPETITION_ENTRIES_TABLE}`
        )
      ).toHaveLength(1);
      expect(
        await sqlExecutor.execute(
          `select version from ${tables.COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE}`
        )
      ).toEqual([{ version: 1 }]);
      const content = await service.getContent(
        wave.id,
        competitionId,
        first.id,
        ctx
      );
      expect(content.signature).toBeNull();
      expect(content).not.toHaveProperty('signer_address');
      expect(content).not.toHaveProperty('signed_payload');
      expect(content).toMatchObject({
        drop_type: ApiDropType.Participatory,
        parts: input.drop.parts
      });
      expect((await dropsDb.findDropById(first.drop_id))!.drop_type).toBe(
        'COMPETITION'
      );
      const editable = await model(first.drop_id);
      await expect(
        sqlExecutor.executeNativeQueriesInTransaction((connection) =>
          hooks.prepareUpdate(editable, async () => {}, { ...ctx, connection })
        )
      ).rejects.toThrow('cannot be edited');
    });

    it('rejects tampered signed submission content without consuming the command or nonce', async () => {
      const input = await signedRequest();
      input.drop.parts[0].content = 'Changed after signing';
      await expect(
        service.create(wave.id, competitionId, input, ctx)
      ).rejects.toThrow();
      expect(
        await sqlExecutor.execute(
          `select id from ${tables.COMPETITION_COMMANDS_TABLE}`
        )
      ).toEqual([]);
      expect(
        await sqlExecutor.execute(
          `select id from ${tables.COMPETITION_SIGNATURE_NONCES_TABLE}`
        )
      ).toEqual([]);
    });

    it('serializes participant limits and competing active associations', async () => {
      await updateParticipation({ max_entries_per_participant: 1 });
      const attempts = await Promise.allSettled([
        service.create(wave.id, competitionId, request(), ctx),
        service.create(wave.id, competitionId, request('content-b'), ctx)
      ]);
      expect(
        attempts.filter((result) => result.status === 'fulfilled')
      ).toHaveLength(1);
      expect(
        attempts.filter((result) => result.status === 'rejected')
      ).toHaveLength(1);
      expect(
        await sqlExecutor.execute(
          `select id from ${tables.COMPETITION_ENTRIES_TABLE}`
        )
      ).toHaveLength(1);
    });

    it('allows native-only group members and applies changed scopes to reads, entries and votes', async () => {
      await updateParticipation({ group_id: nativeMembers.id });
      const setVotingGroup = async (groupId: string) =>
        sqlExecutor.execute(
          `update ${tables.COMPETITIONS_TABLE} set voting_config=:config where id=:id`,
          {
            id: competitionId,
            config: JSON.stringify({
              ...record.voting_config,
              group_id: groupId
            })
          }
        );
      await setVotingGroup(nativeMembers.id);
      expect(
        (await competitionService.getCompetition(wave.id, competitionId, ctx))
          .permissions
      ).toMatchObject({ submit: true, vote: true });
      const entry = await service.create(
        wave.id,
        competitionId,
        request(),
        ctx
      );
      await expect(
        competitionVotingService.vote(
          wave.id,
          competitionId,
          entry.id,
          {
            idempotency_key: randomUUID(),
            config_version: 1,
            value: 1
          },
          ctx
        )
      ).resolves.toMatchObject({ current_vote: 1 });

      await updateParticipation({ group_id: nativeExcluded.id });
      await setVotingGroup(nativeExcluded.id);
      expect(
        (await competitionService.getCompetition(wave.id, competitionId, ctx))
          .permissions
      ).toMatchObject({ submit: false, vote: false });
      await expect(
        service.create(wave.id, competitionId, request(), ctx)
      ).rejects.toThrow('not eligible');
      await expect(
        competitionVotingService.vote(
          wave.id,
          competitionId,
          entry.id,
          {
            idempotency_key: randomUUID(),
            config_version: 1,
            value: 2
          },
          ctx
        )
      ).rejects.toThrow('not eligible');
    });

    it('enforces current participation eligibility, posting suspension and required content', async () => {
      await updateParticipation({ group_id: 'members' });
      await expect(
        service.create(wave.id, competitionId, request(), ctx)
      ).rejects.toThrow('not eligible');
      await updateParticipation({ required_media: ['IMAGE'] });
      await expect(
        service.create(wave.id, competitionId, request(), ctx)
      ).rejects.toThrow('media of type IMAGE');
      await updateParticipation({});
      jest
        .spyOn(prePublicationModerationService, 'assertPostingAllowed')
        .mockRejectedValue(new Error('posting suspended'));
      await expect(
        service.create(wave.id, competitionId, request(), ctx)
      ).rejects.toThrow('posting suspended');
      expect(
        await sqlExecutor.execute(
          `select id from ${tables.COMPETITION_ENTRIES_TABLE}`
        )
      ).toEqual([]);
    });

    it('deletes an entry and its votes while releasing the budget', async () => {
      const entry = await service.create(
        wave.id,
        competitionId,
        request(),
        ctx
      );
      await sqlExecutor.execute(
        `insert into ${tables.COMPETITION_VOTES_TABLE} (id,competition_id,entry_id,voter_profile_id,value,credit_spent,created_at,updated_at) values (:id,:competitionId,:entryId,:actor,70,70,1,1)`,
        { id: randomUUID(), competitionId, entryId: entry.id, actor }
      );
      const current = (await competitionRepository.findCompetitionRecordById(
        competitionId,
        {}
      ))!;
      const competition = await new NativeCompetitionReader(
        competitionRepository,
        {}
      ).getCompetition(current, Date.now());
      expect(
        await competitionCreditService.getBudget(
          competition,
          actor,
          undefined,
          {}
        )
      ).toMatchObject({ spent: 70, remaining: 30 });
      await sqlExecutor.executeNativeQueriesInTransaction(
        async (connection) => {
          const tx = { ...ctx, connection };
          const entries = await hooks.lockForDelete(entry.drop_id, tx);
          await hooks.beforeDelete(
            (await dropsDb.findDropById(entry.drop_id, connection))!,
            entries,
            actor,
            tx
          );
          await sqlExecutor.execute(
            `delete from ${tables.DROPS_TABLE} where id=:id`,
            { id: entry.drop_id },
            { wrappedConnection: connection }
          );
        },
        { isolationLevel: 'READ COMMITTED' }
      );
      expect(
        await competitionCreditService.getBudget(
          competition,
          actor,
          undefined,
          {}
        )
      ).toMatchObject({ spent: 0, remaining: 100 });
      expect(
        await sqlExecutor.execute(
          `select value from ${tables.COMPETITION_VOTES_TABLE}`
        )
      ).toEqual([]);
      expect(await repository.getContent(entry.id, {})).toMatchObject({
        parts: [{ content: 'Original content' }]
      });
      await expect(
        service.getContent(wave.id, competitionId, entry.id, ctx)
      ).rejects.toThrow('not found');
      expect(
        await competitionRepository.findNativeEntry(competitionId, entry.id, {})
      ).toBeNull();
    });

    it('rejects unsigned edits and retains signed revisions privately after deletion', async () => {
      const entry = await service.create(
        wave.id,
        competitionId,
        request(),
        ctx
      );
      const editable = await model(entry.drop_id);
      await expect(
        sqlExecutor.executeNativeQueriesInTransaction(
          (connection) =>
            hooks.prepareUpdate(editable, async () => {}, {
              ...ctx,
              connection
            }),
          { isolationLevel: 'READ COMMITTED' }
        )
      ).rejects.toThrow('cannot be edited');
      expect(await repository.getContent(entry.id, {})).toMatchObject({
        parts: [{ content: 'Original content' }]
      });
      await sqlExecutor.executeNativeQueriesInTransaction(
        async (connection) => {
          const tx = { ...ctx, connection };
          const entries = await hooks.lockForDelete(entry.drop_id, tx);
          await hooks.beforeDelete(
            (await dropsDb.findDropById(entry.drop_id, connection))!,
            entries,
            actor,
            tx
          );
          await sqlExecutor.execute(
            `delete from ${tables.DROPS_TABLE} where id=:id`,
            { id: entry.drop_id },
            { wrappedConnection: connection }
          );
        },
        { isolationLevel: 'READ COMMITTED' }
      );
      expect(
        await competitionRepository.findNativeEntry(competitionId, entry.id, {})
      ).toBeNull();
      expect(
        await sqlExecutor.execute(
          `select version from ${tables.COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE} order by version`
        )
      ).toEqual([{ version: 1 }]);
      await expect(
        service.getContent(wave.id, competitionId, entry.id, ctx)
      ).rejects.toThrow('not found');
    });

    describe('author edits inside the 15-minute window', () => {
      const editDrop = (content: string) => ({
        ...request().drop,
        parts: [{ content, quoted_drop: null, media: [] }]
      });
      // Unsigned, as a client that skips the required signature would send.
      const edit = (content: string): ApiUpdateCompetitionEntryContentRequest =>
        ({
          idempotency_key: randomUUID(),
          config_version: 1,
          drop: editDrop(content)
        }) as unknown as ApiUpdateCompetitionEntryContentRequest;
      async function signedEdit(
        entry: { id: string; drop_id: string },
        content: string | ApiUpdateCompetitionEntryContentRequest,
        now = Date.now(),
        target: { entryId: string | null; dropId: string | null } = {
          entryId: entry.id,
          dropId: entry.drop_id
        }
      ): Promise<ApiUpdateCompetitionEntryContentRequest> {
        const input = typeof content === 'string' ? edit(content) : content;
        const message = canonicalCompetitionJson({
          domain: '6529-competition-v1',
          audience: 'api.6529.io',
          chain_id: 1,
          action: 'ENTRY_CREATE',
          wave_id: wave.id,
          competition_id: competitionId,
          competition_entry_id: target.entryId,
          drop_id: target.dropId,
          config_version: 1,
          actor_profile_id: actor,
          actor_wallet: wallet.address.toLowerCase(),
          payload_hash: competitionPayloadHash({
            drop: input.drop,
            drop_id: target.dropId
          }),
          nonce: randomUUID(),
          issued_at: now,
          expires_at: now + 300000
        });
        return {
          ...input,
          signature: { message, signature: await wallet.signMessage(message) }
        };
      }
      async function versions(entryId: string) {
        return sqlExecutor.execute<{
          version: number;
          votes_reset: number | null;
        }>(
          `select version,votes_reset from ${tables.COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE} where entry_id=:entryId order by version`,
          { entryId }
        );
      }
      async function budget() {
        const current = (await competitionRepository.findCompetitionRecordById(
          competitionId,
          {}
        ))!;
        const competition = await new NativeCompetitionReader(
          competitionRepository,
          {}
        ).getCompetition(current, Date.now());
        return competitionCreditService.getBudget(
          competition,
          actor,
          undefined,
          {}
        );
      }
      const codeOf = (promise: Promise<unknown>) =>
        promise.then(
          () => undefined,
          (error: { code?: string }) => error.code
        );

      it('replaces the content in place, keeps the previous revision and marks the drop edited', async () => {
        const entry = await service.create(
          wave.id,
          competitionId,
          request(),
          ctx
        );
        const before = (await dropsDb.findDropById(entry.drop_id))!;
        const updated = await service.update(
          wave.id,
          competitionId,
          entry.id,
          await signedEdit(entry, 'Edited content'),
          ctx
        );
        expect(updated).toMatchObject({
          id: entry.id,
          drop_id: entry.drop_id,
          wave_id: wave.id,
          competition_id: competitionId,
          status: 'ACTIVE'
        });
        const after = (await dropsDb.findDropById(entry.drop_id))!;
        expect(after).toMatchObject({
          drop_type: 'COMPETITION',
          created_at: before.created_at,
          serial_no: before.serial_no
        });
        expect(after.updated_at).not.toBeNull();
        expect(
          await service.getContent(wave.id, competitionId, entry.id, ctx)
        ).toMatchObject({ parts: [{ content: 'Edited content' }] });
        expect(await versions(entry.id)).toEqual([
          { version: 1, votes_reset: null },
          { version: 2, votes_reset: 0 }
        ]);
        const first = await sqlExecutor.oneOrNull<{ content: string }>(
          `select content from ${tables.COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE} where entry_id=:entryId and version=1`,
          { entryId: entry.id }
        );
        expect(
          typeof first!.content === 'string'
            ? JSON.parse(first!.content)
            : first!.content
        ).toMatchObject({ parts: [{ content: 'Original content' }] });
        const event = await sqlExecutor.oneOrNull<{ event: string }>(
          `select event from ${tables.COMPETITION_OUTBOX_TABLE} where competition_id=:competitionId and semantic_key=:semanticKey`,
          {
            competitionId,
            semanticKey: `${competitionId}:entry-content:${entry.id}:2`
          }
        );
        expect(JSON.parse(event!.event)).toMatchObject({
          event_type: 'COMPETITION_ENTRY_UPDATED',
          competition_entry_id: entry.id,
          data: { content_revision: 2, actor_id: actor, votes_reset: 0 }
        });
      });

      it("resets the entry's votes, frees the voters' credit and lets them vote again", async () => {
        const entry = await service.create(
          wave.id,
          competitionId,
          request(),
          ctx
        );
        await competitionVotingService.vote(
          wave.id,
          competitionId,
          entry.id,
          { idempotency_key: randomUUID(), config_version: 1, value: 70 },
          ctx
        );
        expect(await budget()).toMatchObject({ spent: 70, remaining: 30 });
        // A second voter, so the notice has someone other than the artist.
        await competitionVotingService.vote(
          wave.id,
          competitionId,
          entry.id,
          { idempotency_key: randomUUID(), config_version: 1, value: 30 },
          {
            authenticationContext: new AuthenticationContext({
              authenticatedWallet: mentionedWallet.address,
              authenticatedProfileId: 'mentioned-profile',
              roleProfileId: null,
              activeProxyActions: []
            })
          }
        );
        await service.update(
          wave.id,
          competitionId,
          entry.id,
          await signedEdit(entry, 'Edited after a vote'),
          ctx
        );
        expect(
          await sqlExecutor.execute(
            `select value from ${tables.COMPETITION_VOTES_TABLE} where entry_id=:entryId`,
            { entryId: entry.id }
          )
        ).toEqual([]);
        expect(
          await sqlExecutor.execute(
            `select real_time_rating from ${tables.COMPETITION_ENTRY_RUNTIME_TABLE} where entry_id=:entryId and real_time_rating<>0`,
            { entryId: entry.id }
          )
        ).toEqual([]);
        expect(await budget()).toMatchObject({ spent: 0, remaining: 100 });
        expect(await versions(entry.id)).toEqual([
          { version: 1, votes_reset: null },
          { version: 2, votes_reset: 2 }
        ]);
        // The other voter gets the returned-credit notice for the reset
        // vote; the artist is not told about their own edit.
        const notices = await sqlExecutor.execute<{
          voter_profile_id: string;
          amount: number | string;
          reason: string;
        }>(
          `select r.voter_profile_id, r.amount, json_unquote(json_extract(c.context,'$.reason')) as reason
           from ${tables.VOTING_CREDIT_RELEASE_RECIPIENTS_TABLE} r
           join ${tables.VOTING_CREDIT_RELEASES_TABLE} c on c.id=r.release_id`
        );
        expect(
          notices.map((row) => ({ ...row, amount: Number(row.amount) }))
        ).toEqual([
          {
            voter_profile_id: 'mentioned-profile',
            amount: 30,
            reason: 'AUTHOR_EDITED'
          }
        ]);
        // The release id is recomputable from the stored revision alone:
        // sha256 of its signed message as a JSON string, then uuidv5 of
        // "credit-release:<entry>:edit:<key>" in the competition namespace.
        const [stored] = await sqlExecutor.execute<{
          signature_message: string;
        }>(
          `select signature_message from ${tables.COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE} where entry_id=:entryId and version=2`,
          { entryId: entry.id }
        );
        const editKey = createHash('sha256')
          .update(JSON.stringify(stored!.signature_message), 'utf8')
          .digest('hex');
        expect(
          await sqlExecutor.execute(
            `select id from ${tables.VOTING_CREDIT_RELEASES_TABLE}`
          )
        ).toEqual([
          {
            id: uuidv5(
              `credit-release:${entry.id}:edit:${editKey}`,
              competitionId
            )
          }
        ]);
        // The vote history stays for audit.
        expect(
          (
            await sqlExecutor.execute(
              `select value from ${tables.COMPETITION_VOTE_HISTORY_TABLE} where entry_id=:entryId`,
              { entryId: entry.id }
            )
          ).length
        ).toBeGreaterThan(0);
        expect(
          await competitionVotingService.vote(
            wave.id,
            competitionId,
            entry.id,
            { idempotency_key: randomUUID(), config_version: 1, value: 5 },
            ctx
          )
        ).toMatchObject({ current_vote: 5 });
      });

      it("lets the voter's first vote back after the reset skip the vote-change budget", async () => {
        const entry = await service.create(
          wave.id,
          competitionId,
          request(),
          ctx
        );
        const vote = (value: number) =>
          competitionVotingService.vote(
            wave.id,
            competitionId,
            entry.id,
            { idempotency_key: randomUUID(), config_version: 1, value },
            ctx
          );
        await vote(70);
        await service.update(
          wave.id,
          competitionId,
          entry.id,
          await signedEdit(entry, 'Edited after a vote'),
          ctx
        );
        const spend = jest
          .spyOn(competitionVoteChangeBudget, 'spend')
          .mockResolvedValue(undefined);
        await vote(70);
        expect(spend).not.toHaveBeenCalled();
        await vote(40);
        expect(spend).toHaveBeenCalledTimes(1);
      });

      it('keeps collaboration and mention notices across an edit and clears notices about removed reactions', async () => {
        const entry = await service.create(
          wave.id,
          competitionId,
          {
            ...request(),
            drop: {
              ...request().drop,
              parts: [
                { content: 'For @mentioned', quoted_drop: null, media: [] }
              ],
              mentioned_users: [
                {
                  mentioned_profile_id: 'mentioned-profile',
                  handle_in_content: 'mentioned'
                }
              ]
            }
          },
          ctx
        );
        for (const cause of [
          'MEME_COLLABORATION',
          'IDENTITY_MENTIONED',
          'DROP_REACTED'
        ]) {
          await sqlExecutor.execute(
            `insert into ${tables.IDENTITY_NOTIFICATIONS_TABLE} (identity_id,related_drop_id,cause,additional_data,created_at,wave_id) values ('mentioned-profile',:dropId,:cause,'{}',1,:waveId)`,
            { dropId: entry.drop_id, cause, waveId: wave.id }
          );
        }
        const notices = () =>
          sqlExecutor.execute<{ id: number; cause: string }>(
            `select id,cause from ${tables.IDENTITY_NOTIFICATIONS_TABLE} where related_drop_id=:dropId and identity_id='mentioned-profile' order by id`,
            { dropId: entry.drop_id }
          );
        const before = await notices();
        const notify = jest.spyOn(
          createOrUpdateDrop as unknown as {
            notifyWaveDropRecipients: (
              params: { directlyMentionedIdentityIds: string[] },
              ctx: unknown
            ) => Promise<number[]>;
          },
          'notifyWaveDropRecipients'
        );
        await service.update(
          wave.id,
          competitionId,
          entry.id,
          await signedEdit(entry, {
            ...edit('Still for @mentioned'),
            drop: {
              ...editDrop('Still for @mentioned'),
              mentioned_users: [
                {
                  mentioned_profile_id: 'mentioned-profile',
                  handle_in_content: 'mentioned'
                }
              ]
            }
          }),
          ctx
        );
        // The mention notice and the collaboration invitation stay; the
        // reaction notice goes with the reactions. The person already
        // mentioned is not notified (or pushed) again.
        expect(await notices()).toEqual(
          before.filter((row) => row.cause !== 'DROP_REACTED')
        );
        expect(notify).toHaveBeenCalledWith(
          expect.objectContaining({ directlyMentionedIdentityIds: [] }),
          expect.anything()
        );
      });

      it('accepts an edit at 14:59.999 and refuses it at 15:00', async () => {
        const entry = await service.create(
          wave.id,
          competitionId,
          request(),
          ctx
        );
        const now = jest.spyOn(Date, 'now');
        now.mockReturnValue(Number(entry.submitted_at) + 15 * 60_000);
        expect(
          await codeOf(
            service.update(
              wave.id,
              competitionId,
              entry.id,
              edit('Too late'),
              ctx
            )
          )
        ).toBe(COMPETITION_ENTRY_EDIT_ERROR_CODES.WINDOW_CLOSED);
        now.mockReturnValue(Number(entry.submitted_at) + 15 * 60_000 - 1);
        await service.update(
          wave.id,
          competitionId,
          entry.id,
          await signedEdit(entry, 'Just in time'),
          ctx
        );
        now.mockRestore();
        expect(
          await service.getContent(wave.id, competitionId, entry.id, ctx)
        ).toMatchObject({ parts: [{ content: 'Just in time' }] });
      });

      it('refuses an edit whose drop write waited past the deadline, and rolls it back', async () => {
        const entry = await service.create(
          wave.id,
          competitionId,
          request(),
          ctx
        );
        const deadline = Number(entry.submitted_at) + 15 * 60_000;
        let clock = deadline - 1_000;
        const now = jest.spyOn(Date, 'now').mockImplementation(() => clock);
        const execute = createOrUpdateDrop.execute.bind(createOrUpdateDrop);
        // The drop write's lock waits end after the window has closed.
        const write = jest
          .spyOn(createOrUpdateDrop, 'execute')
          .mockImplementation(async (...args) => {
            const written = await execute(...args);
            clock = deadline;
            return written;
          });
        try {
          const late = await signedEdit(entry, 'Waited too long', clock);
          expect(
            await codeOf(
              service.update(wave.id, competitionId, entry.id, late, ctx)
            )
          ).toBe(COMPETITION_ENTRY_EDIT_ERROR_CODES.WINDOW_CLOSED);
        } finally {
          write.mockRestore();
          now.mockRestore();
        }
        expect(
          await service.getContent(wave.id, competitionId, entry.id, ctx)
        ).not.toMatchObject({ parts: [{ content: 'Waited too long' }] });
        expect(await versions(entry.id)).toHaveLength(1);
      });

      it("refuses someone else's entry and an entry that is no longer active", async () => {
        const entry = await service.create(
          wave.id,
          competitionId,
          request(),
          ctx
        );
        const otherWallet = Wallet.createRandom();
        const other = {
          authenticationContext: new AuthenticationContext({
            authenticatedWallet: otherWallet.address,
            authenticatedProfileId: 'someone-else',
            roleProfileId: null,
            activeProxyActions: []
          })
        };
        expect(
          await codeOf(
            service.update(
              wave.id,
              competitionId,
              entry.id,
              edit('Not mine'),
              other
            )
          )
        ).toBe(COMPETITION_ENTRY_EDIT_ERROR_CODES.NOT_AUTHOR);
        await sqlExecutor.execute(
          `update ${tables.COMPETITION_ENTRIES_TABLE} set status='WINNER' where id=:id`,
          { id: entry.id }
        );
        expect(
          await codeOf(
            service.update(
              wave.id,
              competitionId,
              entry.id,
              edit('After winning'),
              ctx
            )
          )
        ).toBe(COMPETITION_ENTRY_EDIT_ERROR_CODES.NOT_ACTIVE);
        expect(await versions(entry.id)).toEqual([
          { version: 1, votes_reset: null }
        ]);
      });

      it('gives the shared in-window refusals codes the website can localize', async () => {
        const entry = await service.create(
          wave.id,
          competitionId,
          request(),
          ctx
        );
        expect(
          await codeOf(
            service.update(
              wave.id,
              competitionId,
              entry.id,
              { ...(await signedEdit(entry, 'Old rules')), config_version: 2 },
              ctx
            )
          )
        ).toBe('COMPETITION_CONFIG_CHANGED');
        // A signature from a client clock running ahead.
        expect(
          await codeOf(
            service.update(
              wave.id,
              competitionId,
              entry.id,
              await signedEdit(entry, 'Clock ahead', Date.now() + 600_000),
              ctx
            )
          )
        ).toBe('COMPETITION_SIGNATURE_EXPIRED');
        await updateParticipation({ ends_at: 1 });
        expect(
          await codeOf(
            service.update(
              wave.id,
              competitionId,
              entry.id,
              await signedEdit(entry, 'After closing'),
              ctx
            )
          )
        ).toBe('COMPETITION_PARTICIPATION_CLOSED');
      });

      it('refuses an edit made through a proxy acting for the artist', async () => {
        const entry = await service.create(
          wave.id,
          competitionId,
          request(),
          ctx
        );
        const proxy = {
          authenticationContext: new AuthenticationContext({
            authenticatedWallet: Wallet.createRandom().address,
            authenticatedProfileId: 'proxy-profile',
            roleProfileId: actor,
            activeProxyActions: []
          })
        };
        expect(
          await codeOf(
            service.update(
              wave.id,
              competitionId,
              entry.id,
              edit('By proxy'),
              proxy
            )
          )
        ).toBe(COMPETITION_ENTRY_EDIT_ERROR_CODES.NOT_AUTHOR);
      });

      it('refuses entries of a wave that moved to the 6529 Network', async () => {
        const entry = await service.create(
          wave.id,
          competitionId,
          request(),
          ctx
        );
        jest.spyOn(wavesScopeService, 'waveStays').mockResolvedValue(false);
        expect(
          await codeOf(
            service.update(wave.id, competitionId, entry.id, edit('Moved'), ctx)
          )
        ).toBe(COMPETITION_ENTRY_EDIT_ERROR_CODES.WAVE_MOVED);
      });

      it('signs every edit, even where entries need no signature', async () => {
        const entry = await service.create(
          wave.id,
          competitionId,
          request(),
          ctx
        );
        await expect(
          service.update(
            wave.id,
            competitionId,
            entry.id,
            edit('Unsigned'),
            ctx
          )
        ).rejects.toMatchObject({
          message: 'An edit must be signed by the artist',
          code: 'COMPETITION_SIGNATURE_REQUIRED'
        });
        await service.update(
          wave.id,
          competitionId,
          entry.id,
          await signedEdit(entry, 'Signed'),
          ctx
        );
        expect(await versions(entry.id)).toEqual([
          { version: 1, votes_reset: null },
          { version: 2, votes_reset: 0 }
        ]);
      });

      it('requires a fresh signature over the new content, this entry and its drop', async () => {
        await updateParticipation({ signature_required: true });
        const entry = await service.create(
          wave.id,
          competitionId,
          await signedRequest(),
          ctx
        );
        await expect(
          service.update(
            wave.id,
            competitionId,
            entry.id,
            edit('Unsigned'),
            ctx
          )
        ).rejects.toMatchObject({
          message: 'An edit must be signed by the artist',
          code: 'COMPETITION_SIGNATURE_REQUIRED'
        });
        const tampered = await signedEdit(entry, 'Signed content');
        tampered.drop.parts[0].content = 'Changed after signing';
        await expect(
          service.update(wave.id, competitionId, entry.id, tampered, ctx)
        ).rejects.toThrow('Invalid decision signature');
        // A new entry's signature (no entry or drop) cannot sign an edit.
        await expect(
          service.update(
            wave.id,
            competitionId,
            entry.id,
            await signedEdit(entry, 'Create signature', Date.now(), {
              entryId: null,
              dropId: null
            }),
            ctx
          )
        ).rejects.toThrow('Invalid decision signature');
        expect(await versions(entry.id)).toEqual([
          { version: 1, votes_reset: null }
        ]);
        const signed = await signedEdit(entry, 'Signed content');
        await service.update(wave.id, competitionId, entry.id, signed, ctx);
        const stored = await sqlExecutor.oneOrNull<{
          signed_payload: string;
          signature: string;
        }>(
          `select signed_payload,signature from ${tables.COMPETITION_ENTRY_CONTENT_VERSIONS_TABLE} where entry_id=:entryId and version=2`,
          { entryId: entry.id }
        );
        expect(stored!.signature).toBe(signed.signature!.signature);
        expect(JSON.parse(stored!.signed_payload)).toEqual({
          drop: signed.drop,
          drop_id: entry.drop_id
        });
        // The same signed edit replays as the same result, never twice.
        await service.update(wave.id, competitionId, entry.id, signed, ctx);
        expect(await versions(entry.id)).toHaveLength(2);
        // Its signature under a new command key is a spent nonce.
        await expect(
          service.update(
            wave.id,
            competitionId,
            entry.id,
            { ...signed, idempotency_key: randomUUID() },
            ctx
          )
        ).rejects.toThrow('Signature nonce already consumed');
        expect(await versions(entry.id)).toHaveLength(2);
      });
    });
  }
);
