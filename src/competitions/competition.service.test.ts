import { CompetitionCursorCodec } from '@/competitions/competition-cursor';
import { AuthenticationContext } from '@/auth-context';
import { CompetitionService } from '@/competitions/competition.service';
import {
  CompetitionExecutionMode,
  CompetitionLifecycle,
  CompetitionType
} from '@/entities/ICompetition';
import { WaveType } from '@/entities/IWave';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { BadRequestException, NotFoundException } from '@/exceptions';
import { aWave } from '@/tests/fixtures/wave.fixture';
import { assertCompetitionOpen } from '@/api/competitions/competition-command-access';
import type { DefaultCompetitionRecord } from '@/competitions/default-competition';
import { NativeCompetitionReader } from '@/competitions/native-competition.reader';
import { competitionCommandRepository } from '@/competitions/competition-command.repository';
import { competitionEntryRepository } from '@/competitions/competition-entry.repository';

function nativeRecord(id: string, waveId: string, createdAt: number) {
  return {
    id,
    wave_id: waveId,
    legacy_wave_id: null,
    execution_mode: CompetitionExecutionMode.DISABLED,
    type: CompetitionType.RANK,
    lifecycle: CompetitionLifecycle.PUBLISHED,
    title: id,
    description: null,
    participation_config: {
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
    },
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
    participation_starts_at: null,
    participation_ends_at: null,
    voting_starts_at: null,
    voting_ends_at: null,
    created_at: createdAt,
    updated_at: createdAt,
    published_at: createdAt,
    ended_at: null,
    cancelled_at: null,
    archived_at: null
  };
}

describe('CompetitionService', () => {
  const wave = aWave(
    { type: WaveType.CHAT },
    { id: 'wave-a', name: 'Hub A', serial_no: 1 }
  );
  const first = nativeRecord(
    '00000000-0000-4000-8000-000000000001',
    wave.id,
    10
  );
  const second = nativeRecord(
    '00000000-0000-4000-8000-000000000002',
    wave.id,
    20
  );
  const repository = {
    listCompetitionRecordsForWave: jest.fn(),
    listDefaultCompetitionRecords: jest.fn(),
    getLegacyDecisionSummary: jest
      .fn()
      .mockResolvedValue({ last_decision_time: null, decisions_done: 0 }),
    findCompetitionRecordById: jest.fn(),
    findImportedChainDecisionId: jest.fn().mockResolvedValue(null),
    findFeedEntryReferences: jest.fn().mockResolvedValue([]),
    parseCompetitionRecord: jest.fn((record) => record),
    findCapabilities: jest.fn().mockResolvedValue([]),
    findNativeEntry: jest.fn(),
    listNativeLeaderboard: jest.fn(),
    listNativeVoters: jest.fn(),
    listNativeOutcomes: jest.fn(),
    listNativeDistribution: jest.fn(),
    listNativePauses: jest.fn()
  };
  const wavesDb = { findWaveById: jest.fn() };
  const groupsService = {
    getGroupsUserIsEligibleFor: jest.fn(),
    getGroupsUserIsEligibleForByIds: jest.fn()
  };
  const service = new CompetitionService(
    repository as never,
    wavesDb as never,
    groupsService as never,
    new CompetitionCursorCodec()
  );

  it.each([false, true])(
    'allows viewing draft feed entries only with delegated Wave read access (%s)',
    async (canRead) => {
      const types = [ProfileProxyActionType.CREATE_WAVE];
      if (canRead) types.push(ProfileProxyActionType.READ_WAVE);
      const ctx = {
        authenticationContext: new AuthenticationContext({
          authenticatedWallet: null,
          authenticatedProfileId: 'delegate',
          roleProfileId: wave.created_by,
          activeProxyActions: types.map((type) => ({
            id: type,
            type,
            credit_amount: null,
            credit_spent: null
          }))
        })
      };
      await service.findFeedEntryReferences(wave, ['drop'], [], ctx);
      expect(repository.findFeedEntryReferences).toHaveBeenCalledWith(
        wave.id,
        ['drop'],
        canRead,
        ctx
      );
    }
  );

  beforeEach(() => {
    jest.clearAllMocks();
    jest
      .spyOn(competitionEntryRepository, 'countActiveByCompetitionIds')
      .mockResolvedValue({});
    repository.listNativePauses.mockResolvedValue({
      data: [],
      has_more: false,
      next_cursor: null
    });
    wavesDb.findWaveById.mockResolvedValue(wave);
    groupsService.getGroupsUserIsEligibleFor.mockResolvedValue([]);
    groupsService.getGroupsUserIsEligibleForByIds.mockResolvedValue([]);
    repository.listCompetitionRecordsForWave.mockResolvedValue([first, second]);
    repository.listDefaultCompetitionRecords.mockResolvedValue([first, second]);
    repository.findCompetitionRecordById.mockImplementation(async (id) =>
      [first, second].find((record) => record.id === id)
    );
    repository.listNativeOutcomes.mockResolvedValue({
      data: [],
      has_more: false,
      next_cursor: null
    });
    repository.listNativeDistribution.mockResolvedValue({
      data: [],
      has_more: false,
      next_cursor: null
    });
    repository.findNativeEntry.mockResolvedValue(null);
    repository.listNativeVoters.mockResolvedValue({
      data: [],
      has_more: false,
      next_cursor: null
    });
  });

  it('binds leaderboard cursors to the Additional Action filter', async () => {
    repository.listNativeLeaderboard.mockResolvedValue({
      data: [{ drop_id: 'promised-without-plan' }],
      has_more: true
    });
    const request = {
      limit: 1,
      direction: 'DESC' as const,
      sort: 'rating' as const,
      is_additional_action_promised: true
    };
    const page = await service.listLeaderboard(wave.id, first.id, request, {});
    expect(page.next_cursor).toEqual(expect.any(String));
    await service.listLeaderboard(
      wave.id,
      first.id,
      { ...request, cursor: page.next_cursor! },
      {}
    );
    expect(repository.listNativeLeaderboard).toHaveBeenLastCalledWith(
      first.id,
      expect.objectContaining({
        offset: 1,
        is_additional_action_promised: true
      }),
      {}
    );
    for (const filter of [undefined, false]) {
      await expect(
        service.listLeaderboard(
          wave.id,
          first.id,
          {
            ...request,
            cursor: page.next_cursor!,
            is_additional_action_promised: filter
          },
          {}
        )
      ).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('accepts unfiltered leaderboard cursors issued before the promise filter existed', async () => {
    repository.listNativeLeaderboard.mockResolvedValue({
      data: [],
      has_more: false
    });
    const cursor = new CompetitionCursorCodec().encode(
      `competition:${first.id}:leaderboard`,
      {
        filters: {},
        direction: 'DESC',
        sort: 'rating',
        price_currency: null,
        min_price: null,
        max_price: null
      },
      50
    );
    await service.listLeaderboard(
      wave.id,
      first.id,
      { cursor, limit: 50, direction: 'DESC', sort: 'rating' },
      {}
    );
    expect(repository.listNativeLeaderboard).toHaveBeenLastCalledWith(
      first.id,
      expect.objectContaining({
        offset: 50,
        is_additional_action_promised: undefined
      }),
      {}
    );
  });

  it('resolves the default over every record without hydrating competitions or resolving action groups', async () => {
    const records: DefaultCompetitionRecord[] = Array.from(
      { length: 150 },
      (_, index) => ({
        ...nativeRecord(String(index), wave.id, index),
        participation_starts_at: Date.now() + 100000,
        voting_starts_at: Date.now() + 100000,
        participation_ends_at: Date.now() + 200000,
        voting_ends_at: Date.now() + 200000
      })
    );
    records.push({
      ...first,
      participation_starts_at: null,
      voting_starts_at: null,
      participation_ends_at: null,
      voting_ends_at: null
    });
    repository.listDefaultCompetitionRecords.mockResolvedValue(records);
    await expect(
      service.getDefaultCompetition(wave.id, {})
    ).resolves.toMatchObject({ competition_id: first.id });
    expect(repository.findCompetitionRecordById).not.toHaveBeenCalled();
    expect(repository.findCapabilities).not.toHaveBeenCalled();
    expect(repository.getLegacyDecisionSummary).not.toHaveBeenCalled();
    expect(
      groupsService.getGroupsUserIsEligibleForByIds
    ).not.toHaveBeenCalled();
  });

  it('masks unreadable default selection before inspecting records', async () => {
    wavesDb.findWaveById.mockResolvedValue({
      ...wave,
      visibility_group_id: 'hidden'
    });
    await expect(
      service.getDefaultCompetition(wave.id, {})
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(repository.listDefaultCompetitionRecords).not.toHaveBeenCalled();
  });

  it('masks anonymous restricted and missing waves with identical 404 errors', async () => {
    const getError = async () => {
      try {
        await service.getDefaultCompetition(wave.id, {});
        throw new Error('Expected a masked response');
      } catch (error) {
        expect(error).toBeInstanceOf(NotFoundException);
        const masked = error as NotFoundException;
        return { status: masked.getStatusCode(), message: masked.message };
      }
    };
    wavesDb.findWaveById.mockResolvedValue({
      ...wave,
      visibility_group_id: 'restricted'
    });
    const restricted = await getError();
    wavesDb.findWaveById.mockResolvedValue(null);
    expect(await getError()).toEqual(restricted);
    expect(restricted.status).toBe(404);
    expect(repository.listDefaultCompetitionRecords).not.toHaveBeenCalled();
  });

  it('excludes drafts even when the viewer administers the wave', async () => {
    repository.listDefaultCompetitionRecords.mockResolvedValue([
      { ...first, lifecycle: CompetitionLifecycle.DRAFT }
    ]);
    await expect(
      service.getDefaultCompetition(wave.id, {})
    ).resolves.toMatchObject({ competition_id: null });
  });

  it('returns zero/one/many resources without a current competition projection', async () => {
    const page = await service.listCompetitions(
      wave.id,
      { limit: 1, direction: 'ASC', sort: 'created_at' },
      {}
    );
    expect(page.data.map((competition) => competition.id)).toEqual([first.id]);
    expect(page.has_more).toBe(true);
    expect(page.next_cursor).not.toBeNull();
    expect(page.data[0]).not.toHaveProperty('storage_mode');
    expect(page.data[0]).not.toHaveProperty('execution_mode');
    expect(page.data[0]).not.toHaveProperty('current');

    const next = await service.listCompetitions(
      wave.id,
      {
        limit: 1,
        direction: 'ASC',
        sort: 'created_at',
        cursor: page.next_cursor!
      },
      {}
    );
    expect(next.data.map((competition) => competition.id)).toEqual([second.id]);
    expect(next.has_more).toBe(false);
  });

  it('keeps entry and vote permissions false for anonymous readers', async () => {
    const competition = await service.getCompetition(wave.id, first.id, {});
    expect(competition.your_active_entries_count).toBeNull();
    expect(
      competitionEntryRepository.countActiveByCompetitionIds
    ).not.toHaveBeenCalled();
    expect(competition.permissions).toMatchObject({
      view: true,
      submit: false,
      vote: false,
      administer: false
    });
  });

  it('returns the acting profile count and batches counts for a competition page', async () => {
    const counts = jest.mocked(
      competitionEntryRepository.countActiveByCompetitionIds
    );
    counts.mockResolvedValue({ [first.id]: 3 });
    const readContext = {
      authenticationContext: {
        isUserFullyAuthenticated: () => true,
        isAuthenticatedAsProxy: () => false,
        getActingAsId: () => 'profile-viewer',
        hasRightsTo: () => true
      }
    } as never;
    const detail = await service.getCompetition(wave.id, first.id, readContext);
    expect(detail.your_active_entries_count).toBe(3);
    expect(counts).toHaveBeenLastCalledWith(
      [first.id],
      'profile-viewer',
      readContext
    );

    counts.mockClear();
    const page = await service.listCompetitions(
      wave.id,
      { limit: 10, direction: 'ASC', sort: 'created_at' },
      readContext
    );
    expect(
      page.data.map((competition) => competition.your_active_entries_count)
    ).toEqual([3, 0]);
    expect(counts).toHaveBeenCalledTimes(1);
    expect(counts).toHaveBeenCalledWith(
      [first.id, second.id],
      'profile-viewer',
      readContext
    );
  });

  it('keeps submit and vote permissions false when native execution is disabled', async () => {
    const authenticationContext = {
      isUserFullyAuthenticated: () => true,
      isAuthenticatedAsProxy: () => false,
      getActingAsId: () => 'profile-viewer',
      hasRightsTo: () => true
    };
    const competition = await service.getCompetition(wave.id, first.id, {
      authenticationContext
    } as never);
    expect(competition.permissions).toMatchObject({
      view: true,
      submit: false,
      vote: false
    });
  });

  it('does not probe archive activity on detail or collection reads', async () => {
    const activity = jest
      .spyOn(competitionCommandRepository, 'hasActivity')
      .mockResolvedValue(true);
    const readContext = {
      authenticationContext: {
        isUserFullyAuthenticated: () => true,
        isAuthenticatedAsProxy: () => false,
        getActingAsId: () => wave.created_by,
        hasRightsTo: () => true
      }
    } as never;
    try {
      const page = await service.listCompetitions(
        wave.id,
        { limit: 10, direction: 'ASC', sort: 'created_at' },
        readContext
      );
      expect(page.data[0].permissions).not.toHaveProperty(
        'archive_requires_reason'
      );
      expect(activity).not.toHaveBeenCalled();
      const detail = await service.getCompetition(
        wave.id,
        first.id,
        readContext
      );
      expect(detail.permissions).not.toHaveProperty('archive_requires_reason');
      expect(activity).not.toHaveBeenCalled();
    } finally {
      activity.mockRestore();
    }
  });

  it("shows a decision the chain counts the eligibility an imported one shows, though 6529.io's runtime never runs it", async () => {
    const chainMade = {
      ...first,
      execution_mode: CompetitionExecutionMode.DISABLED,
      chain_id: `0x${'d1'.repeat(32)}`,
      participation_config: {
        ...first.participation_config,
        group_id: 'entry-group'
      },
      voting_config: { ...first.voting_config, group_id: 'vote-group' }
    };
    repository.findCompetitionRecordById.mockResolvedValue(chainMade);
    const read = async (eligible: string[], record: object = chainMade) => {
      repository.findCompetitionRecordById.mockResolvedValue(record);
      groupsService.getGroupsUserIsEligibleForByIds.mockResolvedValue(eligible);
      return (
        await service.getCompetition(wave.id, first.id, {
          authenticationContext: {
            isUserFullyAuthenticated: () => true,
            isAuthenticatedAsProxy: () => false,
            getActingAsId: () => 'profile-viewer',
            hasRightsTo: () => true
          }
        } as never)
      ).permissions;
    };
    // A member of both groups, in open periods.
    expect(await read(['entry-group', 'vote-group'])).toMatchObject({
      submit: true,
      vote: true
    });
    // Not a member.
    expect(await read([])).toMatchObject({ submit: false, vote: false });
    // A member, after the periods ended.
    const ended = {
      ...chainMade,
      participation_config: {
        ...chainMade.participation_config,
        ends_at: 1_000
      },
      voting_config: { ...chainMade.voting_config, ends_at: 1_000 }
    };
    expect(await read(['entry-group', 'vote-group'], ended)).toMatchObject({
      submit: false,
      vote: false
    });
    // Without a chain id, a DISABLED decision still offers nothing.
    const { chain_id: _chainId, ...disabled } = chainMade;
    expect(await read(['entry-group', 'vote-group'], disabled)).toMatchObject({
      submit: false,
      vote: false
    });
  });

  it('resolves native-only access groups for detail and list permissions', async () => {
    const scoped = {
      ...first,
      execution_mode: CompetitionExecutionMode.ACTIVE,
      participation_config: {
        ...first.participation_config,
        group_id: 'entry-group'
      },
      voting_config: { ...first.voting_config, group_id: 'vote-group' }
    };
    repository.findCompetitionRecordById.mockResolvedValue(scoped);
    repository.listCompetitionRecordsForWave.mockResolvedValue([scoped]);
    groupsService.getGroupsUserIsEligibleForByIds.mockResolvedValue([
      'entry-group'
    ]);
    const authenticationContext = {
      isUserFullyAuthenticated: () => true,
      isAuthenticatedAsProxy: () => false,
      getActingAsId: () => 'profile-viewer',
      hasRightsTo: () => true
    };
    const readContext = { authenticationContext } as never;
    const detail = await service.getCompetition(wave.id, first.id, readContext);
    const list = await service.listCompetitions(
      wave.id,
      { limit: 10, direction: 'ASC', sort: 'created_at' },
      readContext
    );
    for (const competition of [detail, list.data[0]]) {
      expect(competition.permissions).toMatchObject({
        submit: true,
        vote: false
      });
    }
    expect(groupsService.getGroupsUserIsEligibleForByIds).toHaveBeenCalledWith(
      'profile-viewer',
      ['entry-group', 'vote-group'],
      undefined
    );
    // A stale wave cache must not grant access after the native scope changes.
    groupsService.getGroupsUserIsEligibleFor.mockResolvedValue([
      'entry-group',
      'vote-group'
    ]);
    groupsService.getGroupsUserIsEligibleForByIds.mockResolvedValue([]);
    expect(
      (
        await service.getCompetition(wave.id, first.id, {
          authenticationContext
        } as never)
      ).permissions
    ).toMatchObject({ submit: false, vote: false });
  });

  it.each([
    { name: 'paused backlog', pauseEnd: 120, now: 121, accepted: true },
    { name: 'exact next decision', pauseEnd: 120, now: 140, accepted: true },
    {
      name: 'later unpaused overdue decision',
      pauseEnd: 120,
      now: 141,
      accepted: false
    },
    {
      name: 'final skipped decision',
      pauseEnd: null,
      now: 141,
      accepted: false
    }
  ])(
    'keeps commands and permissions aligned for $name',
    async ({ pauseEnd, now, accepted }) => {
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      const record = {
        ...first,
        execution_mode: CompetitionExecutionMode.ACTIVE,
        decision_config: {
          ...first.decision_config,
          strategy: {
            first_decision_time: 100,
            subsequent_decisions: [20, 20],
            is_rolling: false
          },
          next_decision_time: 100
        }
      };
      repository.findCompetitionRecordById.mockResolvedValue(record);
      repository.listNativePauses.mockResolvedValue({
        data: [
          {
            id: 'pause',
            competition_id: first.id,
            start_time: 100,
            end_time: pauseEnd,
            reason: null
          }
        ],
        has_more: false,
        next_cursor: null
      });
      const authenticationContext = {
        isUserFullyAuthenticated: () => true,
        isAuthenticatedAsProxy: () => false,
        getActingAsId: () => 'profile-viewer',
        hasRightsTo: () => true
      };
      try {
        const publicCompetition = await service.getCompetition(
          wave.id,
          first.id,
          { authenticationContext } as never
        );
        expect(publicCompetition.permissions).toMatchObject({
          submit: accepted,
          vote: accepted
        });
        expect(publicCompetition).not.toHaveProperty('decision_pauses');
        const domain = await new NativeCompetitionReader(
          repository as never,
          {}
        ).getCompetition(record, now);
        for (const action of ['submit', 'vote'] as const) {
          if (accepted)
            expect(() =>
              assertCompetitionOpen(domain, now, action)
            ).not.toThrow();
          else
            expect(() => assertCompetitionOpen(domain, now, action)).toThrow(
              'being finalized'
            );
        }
      } finally {
        clock.mockRestore();
      }
    }
  );

  it('masks private waves before looking up a competition', async () => {
    wavesDb.findWaveById.mockResolvedValue({
      ...wave,
      visibility_group_id: 'private-group'
    });
    await expect(
      service.getCompetition(wave.id, first.id, {})
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(repository.findCompetitionRecordById).not.toHaveBeenCalled();
  });

  it('masks competition IDs that belong to another wave', async () => {
    repository.findCompetitionRecordById.mockResolvedValue({
      ...first,
      wave_id: 'wave-b'
    });
    await expect(
      service.getCompetition(wave.id, first.id, {})
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('decodes and advances the authorized voter cursor on a projected page and uses durable fallback on uncertainty', async () => {
    const request = { limit: 1, direction: 'DESC' as const };
    const projected = {
      data: [{ profile_id: 'voter', votes: -2, credit_spent: 6 }],
      has_more: true,
      next_cursor: null
    };
    const display = jest
      .fn()
      .mockResolvedValueOnce(projected)
      .mockResolvedValueOnce(null);
    const result = await service.listVoters(
      wave.id,
      first.id,
      request,
      undefined,
      {},
      display
    );
    expect(result.data).toEqual(projected.data);
    expect(repository.listNativeVoters).not.toHaveBeenCalled();
    expect(result.next_cursor).toBeTruthy();
    await service.listVoters(
      wave.id,
      first.id,
      { ...request, cursor: result.next_cursor! },
      undefined,
      {},
      display
    );
    expect(display.mock.calls[1][1]).toMatchObject({ offset: 1, limit: 1 });
    expect(repository.listNativeVoters).toHaveBeenCalledTimes(1);
    await expect(
      service.listVoters(
        wave.id,
        first.id,
        { ...request, direction: 'ASC', cursor: result.next_cursor! },
        undefined,
        {},
        display
      )
    ).rejects.toThrow();
    expect(display).toHaveBeenCalledTimes(2);
  });

  it('never projects a private wave before the authorized read', async () => {
    wavesDb.findWaveById.mockResolvedValue({
      ...wave,
      visibility_group_id: 'private-group'
    });
    const display = jest.fn();
    await expect(
      service.listVoters(
        wave.id,
        first.id,
        { limit: 1, direction: 'DESC' },
        undefined,
        {},
        display
      )
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(display).not.toHaveBeenCalled();
  });

  it('masks voter filters for entries outside the requested competition', async () => {
    const otherCompetitionEntryId = '20000000-0000-4000-8000-000000000001';

    await expect(
      service.listVoters(
        wave.id,
        first.id,
        { limit: 50, direction: 'DESC' },
        otherCompetitionEntryId,
        {}
      )
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(repository.findNativeEntry).toHaveBeenCalledWith(
      first.id,
      otherCompetitionEntryId,
      expect.any(Object)
    );
    expect(repository.listNativeVoters).not.toHaveBeenCalled();
  });

  it('validates distribution ownership beyond the first internal outcome page', async () => {
    const outcomes = Array.from({ length: 501 }, (_, index) => ({
      id: index === 500 ? 'outcome-late' : `outcome-${index}`
    }));
    repository.listNativeOutcomes.mockImplementation(
      async (
        _competitionId: string,
        request: { readonly offset: number; readonly limit: number }
      ) => {
        const data = outcomes.slice(
          request.offset,
          request.offset + request.limit
        );
        return {
          data,
          has_more: request.offset + data.length < outcomes.length,
          next_cursor: null
        };
      }
    );

    await expect(
      service.listDistribution(
        wave.id,
        first.id,
        'outcome-late',
        { limit: 50, direction: 'ASC' },
        {}
      )
    ).resolves.toEqual({ data: [], has_more: false, next_cursor: null });
    expect(repository.listNativeOutcomes).toHaveBeenCalledTimes(2);
  });

  it('exposes native hub capabilities without rollout configuration', async () => {
    await expect(service.getHub(wave.id, {})).resolves.toMatchObject({
      id: wave.id,
      capabilities: { competitions: true }
    });
    expect(wavesDb.findWaveById).toHaveBeenCalled();
  });
});
