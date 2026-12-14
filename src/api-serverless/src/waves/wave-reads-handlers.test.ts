import { getAuthenticationContext } from '@/api/auth/auth';
import { dropsService } from '@/api/drops/drops.api.service';
import { waveDecisionsApiService } from '@/api/waves/wave-decisions-api.service';
import { AuthenticationContext } from '@/auth-context';
import { BadRequestException } from '@/exceptions';
import {
  handleGetWaveDecisions,
  handleGetWaveLeaderboard,
  handleGetWaveOutcomeDistribution,
  handleGetWaveOutcomes,
  handleListWaveCurationDrops,
  handleSearchDropsInWave
} from './wave-reads.handlers';

jest.mock('@/api/auth/auth', () => ({ getAuthenticationContext: jest.fn() }));

const anonymous = AuthenticationContext.notAuthenticated();
const ctx = { authenticationContext: anonymous, timer: undefined };

function request<T>(
  params: Record<string, string>,
  query: Record<string, unknown> = {}
): T {
  return { params, query } as unknown as T;
}

describe('wave read handlers', () => {
  beforeEach(() => {
    jest.mocked(getAuthenticationContext).mockResolvedValue(anonymous);
  });
  afterEach(() => jest.restoreAllMocks());

  it('reads outcomes of the wave named by waveId, with the old defaults', async () => {
    const outcomes = jest
      .spyOn(waveDecisionsApiService, 'getOutcomes')
      .mockResolvedValue({ page: 1, count: 0, data: [], next: false });

    await handleGetWaveOutcomes(request({ waveId: 'wave-1' }));
    expect(outcomes).toHaveBeenCalledWith(
      { wave_id: 'wave-1', page_size: 100, page: 1, sort_direction: 'DESC' },
      ctx
    );
  });

  it('reads the distribution of the outcome named by outcomeIndex', async () => {
    const distribution = jest
      .spyOn(waveDecisionsApiService, 'getOutcomeDistribution')
      .mockResolvedValue({ page: 1, count: 0, data: [], next: false });

    await handleGetWaveOutcomeDistribution(
      request(
        { waveId: 'wave-1', outcomeIndex: '2' },
        { page: '3', sort_direction: 'ASC' }
      )
    );
    expect(distribution).toHaveBeenCalledWith(
      {
        wave_id: 'wave-1',
        outcome_index: 2,
        page_size: 100,
        page: 3,
        sort_direction: 'ASC'
      },
      ctx
    );
  });

  it.each(['0', 'first'])('refuses outcomeIndex %s', async (outcomeIndex) => {
    const distribution = jest.spyOn(
      waveDecisionsApiService,
      'getOutcomeDistribution'
    );

    await expect(
      handleGetWaveOutcomeDistribution(
        request({ waveId: 'wave-1', outcomeIndex })
      )
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(distribution).not.toHaveBeenCalled();
  });

  it('searches the wave named by waveId', async () => {
    const search = jest
      .spyOn(dropsService, 'searchDropsContainingPhraseInWave')
      .mockResolvedValue({ page: 1, next: false, data: [] });

    await handleSearchDropsInWave(
      request({ waveId: 'wave-1' }, { term: 'gm', size: '5' })
    );
    expect(search).toHaveBeenCalledWith(
      { term: 'gm', page: 1, size: 5, wave_id: 'wave-1' },
      ctx
    );
  });

  it('refuses a search without a term', async () => {
    const search = jest.spyOn(
      dropsService,
      'searchDropsContainingPhraseInWave'
    );

    await expect(
      handleSearchDropsInWave(request({ waveId: 'wave-1' }))
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(search).not.toHaveBeenCalled();
  });

  it('reads decisions with the old defaults', async () => {
    const decisions = jest
      .spyOn(waveDecisionsApiService, 'searchConcludedWaveDecisions')
      .mockResolvedValue({ page: 1, next: false, count: 0, data: [] });

    await handleGetWaveDecisions(request({ id: 'wave-1' }));
    expect(decisions).toHaveBeenCalledWith(
      {
        wave_id: 'wave-1',
        page_size: 100,
        page: 1,
        is_additional_action_promised: null,
        sort_direction: 'DESC',
        sort: 'decision_time'
      },
      ctx
    );
  });

  it('reads the leaderboard with the old defaults', async () => {
    const leaderboard = jest
      .spyOn(dropsService, 'findLeaderboard')
      .mockResolvedValue({} as never);

    await handleGetWaveLeaderboard(request({ id: 'wave-1' }));
    expect(leaderboard).toHaveBeenCalledWith(
      {
        wave_id: 'wave-1',
        page_size: 50,
        page: 1,
        curation_id: null,
        unvoted_by_me: false,
        is_additional_action_promised: null,
        price_currency: null,
        min_price: null,
        max_price: null,
        sort_direction: 'ASC',
        sort: 'RANK'
      },
      ctx
    );
  });

  it('refuses an unknown leaderboard sort', async () => {
    const leaderboard = jest.spyOn(dropsService, 'findLeaderboard');

    await expect(
      handleGetWaveLeaderboard(request({ id: 'wave-1' }, { sort: 'LOUDEST' }))
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(leaderboard).not.toHaveBeenCalled();
  });

  it('reads the drops of a curation', async () => {
    const drops = jest
      .spyOn(dropsService, 'findWaveCurationDrops')
      .mockResolvedValue({} as never);

    await handleListWaveCurationDrops(
      request({ id: 'wave-1', curation_id: 'curation-1' }, { page_size: '10' })
    );
    expect(drops).toHaveBeenCalledWith(
      { wave_id: 'wave-1', curation_id: 'curation-1', page: 1, page_size: 10 },
      ctx
    );
  });
});
