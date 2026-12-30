import { readCompetitionEntryContexts } from './competition-entry-context.reader';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import {
  handleGetWaveCompetitionV3,
  handleGetDefaultWaveCompetitionV3,
  handleListCompetitionLeaderboardV3,
  handleListCompetitionVotersV3,
  handleListWaveCompetitionsV3
} from '@/api/competitions/competitions-v3.handlers';
import { getAuthenticationContext } from '@/api/auth/auth';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import {
  competitionService,
  PublicCompetition
} from '@/competitions/competition.service';
import { CompetitionComputedPhase } from '@/competitions/competition.types';
import {
  CompetitionCapability,
  CompetitionLifecycle,
  CompetitionType
} from '@/entities/ICompetition';
import { ApiCompetitionType } from '@/api/generated/models/ApiCompetitionType';
import { ApiCompetitionLifecycle } from '@/api/generated/models/ApiCompetitionLifecycle';
import { ApiCompetitionComputedPhase } from '@/api/generated/models/ApiCompetitionComputedPhase';
import { ApiCompetitionCapability } from '@/api/generated/models/ApiCompetitionCapability';
import { ApiCompetitionParticipationConfigRequiredMediaEnum } from '@/api/generated/models/ApiCompetitionParticipationConfig';
import { BadRequestException } from '@/exceptions';
import { stubWavesScope } from '@/tests/fixtures/waves-scope.fixture';

jest.mock('./competition-entry-context.reader', () => ({
  readCompetitionEntryContexts: jest.fn()
}));

jest.mock('@/api/auth/auth', () => ({
  getAuthenticationContext: jest.fn()
}));
jest.mock('@/api/identities/identity.fetcher', () => ({
  identityFetcher: { getOverviewsByIds: jest.fn() }
}));
jest.mock('@/competitions/competition.service', () => ({
  competitionService: {
    getCompetition: jest.fn(),
    getDefaultCompetition: jest.fn(),
    listCompetitions: jest.fn(),
    listVoters: jest.fn(),
    listLeaderboard: jest.fn()
  }
}));
jest.mock('@/time', () => ({
  ...jest.requireActual('@/time'),
  Timer: { getFromRequest: jest.fn().mockReturnValue(undefined) }
}));

const competitionId = '10000000-0000-4000-8000-000000000001';
const publicCompetition: PublicCompetition = {
  id: competitionId,
  wave_id: 'wave-a',
  type: CompetitionType.RANK,
  title: 'Competition',
  description: null,
  lifecycle: CompetitionLifecycle.PUBLISHED,
  computed_phase: CompetitionComputedPhase.PARTICIPATION_OPEN,
  config_version: 1,
  participation: {
    group_id: null,
    signature_required: false,
    max_entries_per_participant: 1,
    required_metadata: [{ name: 'Artist', type: 'STRING' }],
    required_media: ['IMAGE'],
    submission_type: null,
    identity_submission_strategy: null,
    identity_submission_duplicates: null,
    starts_at: 1,
    ends_at: 1000,
    terms: 'Submit original artwork.'
  },
  voting: {
    group_id: null,
    credit_type: 'CARD_SET_TDH',
    credit_scope: 'WAVE',
    credit_category: null,
    credit_creditor: null,
    credit_nfts: [{ contract: `0x${'a'.repeat(40)}`, token_id: 1 }],
    signature_required: false,
    starts_at: 1000,
    ends_at: 2000,
    max_votes_per_identity_to_entry: null,
    forbid_negative_votes: false
  },
  decisions: {
    strategy: {
      first_decision_time: 2000,
      subsequent_decisions: [],
      is_rolling: false
    },
    next_decision_time: 2000,
    winning_min_threshold: null,
    winning_max_threshold: null,
    winning_threshold_min_duration_ms: 0,
    max_winners: null,
    time_lock_ms: null
  },
  winners: {
    max_winners: null,
    winning_min_threshold: null,
    winning_max_threshold: null,
    winning_threshold_min_duration_ms: 0
  },
  outcome_config: [{ type: 'MANUAL', description: 'Curator selection' }],
  capabilities: [CompetitionCapability.CURATION],
  presentation: [
    {
      data_key: 'wave_display.submission.button_label',
      data_value: 'Submit art'
    }
  ],
  permissions: {
    view: true,
    submit: false,
    vote: false,
    administer: false
  },
  created_at: 1,
  updated_at: 1,
  published_at: 1,
  ended_at: null,
  cancelled_at: null,
  archived_at: null
};

// Waves scope lookups read the database; here every wave moves.
beforeEach(() => {
  stubWavesScope();
  // No entry here is on the chain.
  jest.spyOn(chainIdResolver, 'toChainIds').mockResolvedValue(new Map());
  jest.mocked(competitionService.listLeaderboard).mockResolvedValue({
    data: [],
    next_cursor: null,
    has_more: false
  });
});

describe('competition v3 handlers', () => {
  const authenticationContext = { id: 'auth-context' };

  beforeEach(() => {
    jest.clearAllMocks();
    (getAuthenticationContext as jest.Mock).mockResolvedValue(
      authenticationContext
    );
    (competitionService.getCompetition as jest.Mock).mockResolvedValue(
      publicCompetition
    );
    (competitionService.listCompetitions as jest.Mock).mockResolvedValue({
      data: [publicCompetition],
      next_cursor: null,
      has_more: false
    });
  });

  it('returns the authoritative default with optional viewer context and rejects query overrides', async () => {
    const selection = {
      competition_id: competitionId,
      evaluated_at: 100,
      next_refresh_at: 200
    };
    (competitionService.getDefaultCompetition as jest.Mock).mockResolvedValue(
      selection
    );
    await expect(
      handleGetDefaultWaveCompetitionV3({
        params: { wave_id: 'wave-a' },
        query: {}
      } as never)
    ).resolves.toEqual(selection);
    expect(competitionService.getDefaultCompetition).toHaveBeenCalledWith(
      'wave-a',
      { timer: undefined, authenticationContext }
    );
    await expect(
      handleGetDefaultWaveCompetitionV3({
        params: { wave_id: 'wave-a' },
        query: { competition_id: competitionId }
      } as never)
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('passes optional authentication and validated stable paging defaults', async () => {
    await expect(
      handleListWaveCompetitionsV3({
        params: { wave_id: 'wave-a' },
        query: {}
      } as never)
    ).resolves.toMatchObject({
      data: [{ id: competitionId }],
      next_cursor: null,
      has_more: false
    });
    expect(competitionService.listCompetitions).toHaveBeenCalledWith(
      'wave-a',
      expect.objectContaining({
        sort: 'created_at',
        direction: 'ASC',
        limit: 50
      }),
      { authenticationContext, timer: undefined }
    );
  });

  it('rejects unknown query parameters before reading data', async () => {
    await expect(
      handleGetWaveCompetitionV3({
        params: { wave_id: 'wave-a', competition_id: competitionId },
        query: { current: 'true' }
      } as never)
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(competitionService.getCompetition).not.toHaveBeenCalled();
  });

  it('maps configured collections and enums into the public detail response', async () => {
    const response = await handleGetWaveCompetitionV3({
      params: { wave_id: 'wave-a', competition_id: competitionId },
      query: {}
    } as never);
    expect(response).toMatchObject({
      type: ApiCompetitionType.Rank,
      lifecycle: ApiCompetitionLifecycle.Published,
      computed_phase: ApiCompetitionComputedPhase.ParticipationOpen,
      participation: {
        required_metadata: [{ name: 'Artist', type: 'STRING' }],
        required_media: [
          ApiCompetitionParticipationConfigRequiredMediaEnum.Image
        ]
      },
      voting: {
        credit_nfts: [{ contract: `0x${'a'.repeat(40)}`, token_id: 1 }]
      },
      capabilities: [ApiCompetitionCapability.Curation],
      outcome_config: [{ type: 'MANUAL', description: 'Curator selection' }],
      presentation: [
        {
          data_key: 'wave_display.submission.button_label',
          data_value: 'Submit art'
        }
      ]
    });
  });

  it('rejects malformed voter entry filters before reading data', async () => {
    await expect(
      handleListCompetitionVotersV3({
        params: { wave_id: 'wave-a', competition_id: competitionId },
        query: { entry_id: 'not-a-uuid' }
      } as never)
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(competitionService.listVoters).not.toHaveBeenCalled();
  });

  it('embeds voter profiles from one batched lookup and omits unresolved ones', async () => {
    const page = {
      data: [
        { profile_id: 'p1', votes: 5, credit_spent: 7 },
        { profile_id: 'p2', votes: -3, credit_spent: 3 },
        { profile_id: 'p1', votes: 1, credit_spent: 1 },
        { profile_id: 'gone', votes: 1, credit_spent: 1 }
      ],
      next_cursor: 'next',
      has_more: true
    };
    const p1 = { id: 'p1', handle: 'alice', pfp: null, primary_address: '0x1' };
    const p2 = {
      id: 'p2',
      handle: null,
      pfp: 'ipfs://p2',
      primary_address: '0x2'
    };
    (competitionService.listVoters as jest.Mock).mockResolvedValue(page);
    (identityFetcher.getOverviewsByIds as jest.Mock).mockResolvedValue({
      p1,
      p2
    });

    const response = await handleListCompetitionVotersV3({
      params: { wave_id: 'wave-a', competition_id: competitionId },
      query: {}
    } as never);

    expect(identityFetcher.getOverviewsByIds).toHaveBeenCalledTimes(1);
    expect(identityFetcher.getOverviewsByIds).toHaveBeenCalledWith(
      ['p1', 'p2', 'gone'],
      { authenticationContext, timer: undefined }
    );
    expect(response).toEqual({
      data: [
        { profile_id: 'p1', votes: 5, credit_spent: 7, voter: p1 },
        { profile_id: 'p2', votes: -3, credit_spent: 3, voter: p2 },
        { profile_id: 'p1', votes: 1, credit_spent: 1, voter: p1 },
        { profile_id: 'gone', votes: 1, credit_spent: 1 }
      ],
      next_cursor: 'next',
      has_more: true
    });
    expect(response.data[3]).not.toHaveProperty('voter');
  });

  it('skips the identity lookup for an empty voter page', async () => {
    (competitionService.listVoters as jest.Mock).mockResolvedValue({
      data: [],
      next_cursor: null,
      has_more: false
    });

    await expect(
      handleListCompetitionVotersV3({
        params: { wave_id: 'wave-a', competition_id: competitionId },
        query: {}
      } as never)
    ).resolves.toEqual({ data: [], next_cursor: null, has_more: false });
    expect(identityFetcher.getOverviewsByIds).not.toHaveBeenCalled();
  });
});

it.each([
  'rating',
  'real_time_rating',
  'decision_rating',
  'submitted_at',
  'trend'
])('forwards leaderboard sort %s in the competition scope', async (sort) => {
  const setHeader = jest.fn();
  await handleListCompetitionLeaderboardV3({
    params: { wave_id: 'wave-a', competition_id: competitionId },
    query: { sort },
    res: { setHeader }
  } as never);
  expect(setHeader).toHaveBeenCalledWith(
    'X-6529-Leaderboard-Order',
    'finalized'
  );
  expect(competitionService.listLeaderboard).toHaveBeenLastCalledWith(
    'wave-a',
    competitionId,
    expect.objectContaining({ sort, direction: 'DESC' }),
    expect.anything()
  );
});

it.each([
  ['true', true],
  ['false', false],
  [undefined, undefined]
])(
  'accepts the optional Additional Action filter %s',
  async (value, expected) => {
    await handleListCompetitionLeaderboardV3({
      params: { wave_id: 'wave-a', competition_id: competitionId },
      query: value === undefined ? {} : { is_additional_action_promised: value }
    } as never);
    expect(competitionService.listLeaderboard).toHaveBeenLastCalledWith(
      'wave-a',
      competitionId,
      expect.objectContaining({ is_additional_action_promised: expected }),
      expect.anything()
    );
  }
);

it('rejects invalid Additional Action filters', async () => {
  await expect(
    handleListCompetitionLeaderboardV3({
      params: { wave_id: 'wave-a', competition_id: competitionId },
      query: { is_additional_action_promised: 'maybe' }
    } as never)
  ).rejects.toBeInstanceOf(BadRequestException);
});

it('preserves curation price ordering and bounds in the competition scope', async () => {
  await handleListCompetitionLeaderboardV3({
    params: { wave_id: 'wave-a', competition_id: competitionId },
    query: {
      sort: 'price',
      direction: 'ASC',
      price_currency: 'ETH',
      min_price: '0',
      max_price: '3'
    }
  } as never);
  expect(competitionService.listLeaderboard).toHaveBeenLastCalledWith(
    'wave-a',
    competitionId,
    expect.objectContaining({
      sort: 'price',
      direction: 'ASC',
      price_currency: 'ETH',
      min_price: 0,
      max_price: 3
    }),
    expect.anything()
  );
});

it.each([{ min_price: -1 }, { max_price: -1 }, { price_currency: ' ' }])(
  'rejects invalid native price filters %j',
  async (query) => {
    await expect(
      handleListCompetitionLeaderboardV3({
        params: { wave_id: 'wave-a', competition_id: competitionId },
        query
      } as never)
    ).rejects.toBeInstanceOf(BadRequestException);
  }
);

it('embeds authorized cards with the leaderboard page when requested', async () => {
  const page = {
    data: [
      {
        entry_id: 'hidden',
        drop_id: 'hidden-drop',
        competition_id: competitionId
      },
      { entry_id: 'entry', drop_id: 'drop', competition_id: competitionId }
    ],
    has_more: false,
    next_cursor: null
  };
  jest
    .mocked(competitionService.listLeaderboard)
    .mockResolvedValue(page as never);
  const cards = [{ entry: { id: 'entry' }, drop: { id: 'drop' } }];
  jest
    .mocked(readCompetitionEntryContexts)
    .mockResolvedValue({ data: cards } as never);
  const result = await handleListCompetitionLeaderboardV3({
    params: { wave_id: 'wave-a', competition_id: competitionId },
    query: { include: 'cards' }
  } as never);
  expect(result).toEqual({
    ...page,
    data: page.data.map((entry) => ({ ...entry, chain_id: null })),
    cards
  });
  expect(readCompetitionEntryContexts).toHaveBeenCalledWith(
    'wave-a',
    competitionId,
    ['hidden', 'entry'],
    expect.anything(),
    true
  );
});
