const mockLockCompetition = jest.fn();
const mockReadCompetition = jest.fn();
const mockFindSaved = jest.fn();
const mockGetHub = jest.fn();

jest.mock('@/competitions/competition-command.repository', () => ({
  competitionConflict: (message: string) => {
    throw new Error(message);
  },
  competitionCommandRepository: {
    lockCompetition: (...args: unknown[]) => mockLockCompetition(...args),
    findSavedCommand: (...args: unknown[]) => mockFindSaved(...args),
    command: jest.fn(),
    lockWave: jest.fn()
  }
}));
jest.mock('@/competitions/native-competition.reader', () => ({
  NativeCompetitionReader: jest.fn().mockImplementation(() => ({
    getCompetition: (...args: unknown[]) => mockReadCompetition(...args)
  }))
}));
jest.mock('@/competitions/competition.service', () => ({
  competitionService: {
    getHub: (...args: unknown[]) => mockGetHub(...args),
    getCompetition: jest.fn()
  }
}));
jest.mock('@/api/waves/wave.api.service', () => ({
  waveApiService: {
    prepareWaveCreation: jest.fn(),
    createWave: jest.fn(),
    validateNativeCompetitionConfiguration: jest.fn()
  }
}));
jest.mock('@/api/identities/identity.fetcher', () => ({ identityFetcher: {} }));

import { AuthenticationContext } from '@/auth-context';
import { competitionCommandRepository } from '@/competitions/competition-command.repository';
import { CompetitionLifecycle } from '@/entities/ICompetition';
import { RequestContext } from '@/request.context';
import { Time } from '@/time';
import { WavesFrozenException } from '@/waves-freeze/waves-freeze';
import * as commandAccess from './competition-command-access';
import { lockNativeCompetition } from './competition-command-access';
import { competitionLifecycleService } from './competition-lifecycle.service';
import { WaveHubCreationService } from './wave-hub-creation.service';
import { waveApiService } from '@/api/waves/wave.api.service';
import { stubWavesScope } from '@/tests/fixtures/waves-scope.fixture';

const NAMES = [
  'FEATURE_WAVES_FROZEN',
  'FEATURE_WAVES_FREEZE_KEEP_MAIN_STAGE',
  'WAVES_FREEZE_AT',
  'MAIN_STAGE_WAVE_ID'
];

// Every wave moves unless a test says otherwise.
beforeEach(() => {
  stubWavesScope();
});

describe('decision writes during the waves freeze', () => {
  const original: Record<string, string | undefined> = {};
  beforeAll(() => {
    for (const name of NAMES) original[name] = process.env[name];
  });
  beforeEach(() => {
    jest.clearAllMocks();
    for (const name of NAMES) delete process.env[name];
    mockLockCompetition.mockResolvedValue({
      id: 'comp',
      wave_id: 'wave',
      config_version: 3
    });
  });
  afterAll(() => {
    for (const name of NAMES) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  });

  const ctx: RequestContext = {
    authenticationContext: new AuthenticationContext({
      authenticatedWallet: '0x1111111111111111111111111111111111111111',
      authenticatedProfileId: 'admin',
      roleProfileId: null,
      activeProxyActions: []
    })
  };

  function decision(capabilities: string[], waveId = 'wave') {
    return { id: 'comp', wave_id: waveId, capabilities };
  }

  it('locks and returns a decision when waves are not frozen', async () => {
    mockReadCompetition.mockResolvedValue(decision([]));
    await expect(
      lockNativeCompetition('wave', 'comp', 3, ctx)
    ).resolves.toEqual({
      record: expect.objectContaining({ id: 'comp' }),
      competition: decision([])
    });
  });

  it('refuses every entry, vote, edit and action while frozen', async () => {
    process.env.FEATURE_WAVES_FROZEN = 'true';
    mockReadCompetition.mockResolvedValue(decision(['MAIN_STAGE']));
    await expect(
      lockNativeCompetition('wave', 'comp', 3, ctx)
    ).rejects.toBeInstanceOf(WavesFrozenException);
  });

  it("keeps a staying wave's decisions open while frozen", async () => {
    process.env.FEATURE_WAVES_FROZEN = 'true';
    stubWavesScope({ staying: ['members-only'] });
    mockReadCompetition.mockResolvedValue(decision([], 'members-only'));
    await expect(
      lockNativeCompetition('members-only', 'comp', 3, ctx)
    ).resolves.toEqual(expect.objectContaining({ record: expect.anything() }));
    mockReadCompetition.mockResolvedValue(decision([], 'wave'));
    await expect(
      lockNativeCompetition('wave', 'comp', 3, ctx)
    ).rejects.toBeInstanceOf(WavesFrozenException);
  });

  it('keeps the Main Stage open when the freeze keeps it', async () => {
    process.env.FEATURE_WAVES_FROZEN = 'true';
    process.env.FEATURE_WAVES_FREEZE_KEEP_MAIN_STAGE = 'true';
    mockReadCompetition.mockResolvedValue(decision(['MAIN_STAGE']));
    await expect(
      lockNativeCompetition('wave', 'comp', 3, ctx)
    ).resolves.toEqual(expect.objectContaining({ record: expect.anything() }));
    mockReadCompetition.mockResolvedValue(decision(['CURATION']));
    await expect(
      lockNativeCompetition('wave', 'comp', 3, ctx)
    ).rejects.toBeInstanceOf(WavesFrozenException);
  });

  it('creates no decision while frozen, before any other check', async () => {
    process.env.FEATURE_WAVES_FROZEN = 'true';
    process.env.FEATURE_WAVES_FREEZE_KEEP_MAIN_STAGE = 'true';
    await expect(
      competitionLifecycleService.create(
        'wave',
        { idempotency_key: 'k', config: {} } as any,
        {}
      )
    ).rejects.toBeInstanceOf(WavesFrozenException);
  });

  it('creates no wave hub while frozen, but replays one made before', async () => {
    process.env.FEATURE_WAVES_FROZEN = 'true';
    const service = new WaveHubCreationService();
    const request = {
      idempotency_key: 'k',
      name: 'Hub',
      visibility: { scope: { group_id: null } },
      chat: { scope: { group_id: null } },
      admin_group: { group_id: 'admins' }
    } as any;
    mockFindSaved.mockResolvedValue(null);
    await expect(service.create(request, ctx)).rejects.toBeInstanceOf(
      WavesFrozenException
    );
    mockFindSaved.mockResolvedValue({ id: 'hub' });
    mockGetHub.mockResolvedValue({ id: 'hub' });
    // The replayed hub is not on the chain, so it has no chain id.
    await expect(service.create(request, ctx)).resolves.toEqual({
      id: 'hub',
      chain_id: null
    });
  });

  it('creates no members-only wave hub while frozen either', async () => {
    process.env.FEATURE_WAVES_FROZEN = 'true';
    mockFindSaved.mockResolvedValue(null);
    jest
      .mocked(waveApiService.prepareWaveCreation)
      .mockRejectedValue(new Error('past the waves freeze check'));
    await expect(
      new WaveHubCreationService().create(
        {
          idempotency_key: 'k',
          name: 'Hub',
          visibility: { scope: { group_id: 'members' } },
          chat: { scope: { group_id: 'members' } },
          admin_group: { group_id: 'admins' }
        } as any,
        ctx
      )
    ).rejects.toBeInstanceOf(WavesFrozenException);
    expect(waveApiService.prepareWaveCreation).not.toHaveBeenCalled();
  });

  describe('inside the command transaction', () => {
    const service = competitionLifecycleService as any;
    beforeEach(() => {
      jest
        .spyOn(commandAccess, 'administerCompetitionWave')
        .mockResolvedValue({ wave: {} } as any);
      jest
        .mocked(competitionCommandRepository.command)
        .mockImplementation(async (_actor, _key, _command, work) =>
          work({} as any)
        );
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('clones no decision while frozen, not even the kept Main Stage', async () => {
      process.env.FEATURE_WAVES_FROZEN = 'true';
      process.env.FEATURE_WAVES_FREEZE_KEEP_MAIN_STAGE = 'true';
      mockLockCompetition.mockResolvedValue({
        id: 'comp',
        wave_id: 'wave',
        config_version: 3,
        lifecycle: CompetitionLifecycle.ENDED
      });
      mockReadCompetition.mockResolvedValue(decision(['MAIN_STAGE']));
      // Reading the rules is the clone's first step past the freeze check.
      const pastFreeze = new Error('past the waves freeze check');
      jest.spyOn(service, 'commandConfiguration').mockResolvedValue({
        get rules(): never {
          throw pastFreeze;
        }
      });
      const persistNew = jest
        .spyOn(service, 'persistNew')
        .mockResolvedValue(undefined);
      const clone = () =>
        competitionLifecycleService.action(
          'wave',
          'comp',
          'clone',
          { idempotency_key: 'k', config_version: 3 } as any,
          ctx
        );
      await expect(clone()).rejects.toBeInstanceOf(WavesFrozenException);
      expect(persistNew).not.toHaveBeenCalled();
      delete process.env.FEATURE_WAVES_FROZEN;
      await expect(clone()).rejects.toBe(pastFreeze);
    });

    it('creates no decision when the wave lock wait passes the freeze', async () => {
      const freeze = Date.UTC(2026, 10, 25);
      process.env.WAVES_FREEZE_AT = new Date(freeze).toISOString();
      const now = jest.spyOn(Time, 'currentMillis').mockReturnValue(freeze - 1);
      jest
        .mocked(competitionCommandRepository.lockWave)
        .mockImplementation(async () => {
          now.mockReturnValue(freeze + 1);
        });
      jest
        .spyOn(service, 'normalizeConfiguration')
        .mockResolvedValue({ rules: { type: 'RANK' } });
      const persistNew = jest
        .spyOn(service, 'persistNew')
        .mockResolvedValue(undefined);
      await expect(
        competitionLifecycleService.create(
          'wave',
          { idempotency_key: 'k', config: {} } as any,
          ctx
        )
      ).rejects.toBeInstanceOf(WavesFrozenException);
      expect(competitionCommandRepository.lockWave).toHaveBeenCalledTimes(1);
      expect(persistNew).not.toHaveBeenCalled();
    });
  });
});
