import { AuthenticationContext } from '@/auth-context';
import { curationsDb } from '@/api/curations/curations.db';
import {
  IDENTITY_ON_CHAIN_MESSAGE,
  IdentityFrozenException
} from '@/identity-freeze/identity-freeze';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException
} from '@/exceptions';
import type { ApiIdentity } from '@/api/generated/models/ApiIdentity';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { wavesApiDb } from '@/api/waves/waves.api.db';
import {
  ProfileWaveConflictException,
  profileWavesDb
} from '@/profiles/profile-waves.db';
import {
  expectCommitted,
  expectRefusedAtCommit,
  fakeTransactionalDb,
  freezeClock
} from '@/tests/fixtures/freeze-at-commit.fixture';
import { ProfileWavesApiService } from './profile-waves.api.service';

describe('native profile curation after switch-on', () => {
  const service = new ProfileWavesApiService();
  const ctx = {
    authenticationContext: AuthenticationContext.fromProfileId('owner')
  };
  const request = {
    expected_profile_wave_id: null,
    expected_profile_curation_id: null,
    wave_id: '0x' + 'a'.repeat(64),
    profile_curation_id: 'selection'
  };
  const wave = {
    id: request.wave_id,
    created_by: 'owner',
    is_direct_message: false,
    visibility_group_id: null
  };
  const steps = {
    set: (context = ctx) => service.setProfileWave('alice', request, context),
    clear: (context = ctx) => service.clearProfileWave('alice', context)
  };
  type Wave = Awaited<ReturnType<typeof wavesApiDb.findWaveByIdForUpdate>>;
  type Curation = Awaited<ReturnType<typeof curationsDb.lockWaveCurationById>>;
  function setup() {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      FEATURE_WAVES_ON_CHAIN: 'true',
      FEATURE_IDENTITY_ON_CHAIN: 'true',
      FEATURE_IDENTITY_FROZEN: 'false',
      FEATURE_WAVES_FROZEN: 'false'
    });
    const tx = fakeTransactionalDb();
    jest
      .spyOn(profileWavesDb, 'executeNativeQueriesInTransaction')
      .mockImplementation(
        tx.executeNativeQueriesInTransaction as typeof profileWavesDb.executeNativeQueriesInTransaction
      );
    const owner = jest
      .spyOn(identityFetcher, 'getProfileIdByIdentityKeyOrThrow')
      .mockResolvedValue('owner');
    jest
      .spyOn(identityFetcher, 'getIdentityAndConsolidationsByIdentityKey')
      .mockResolvedValue({ id: 'owner' } as ApiIdentity);
    const lockWave = jest
      .spyOn(wavesApiDb, 'findWaveByIdForUpdate')
      .mockResolvedValue(wave as Wave);
    const lockCuration = jest
      .spyOn(curationsDb, 'lockWaveCurationById')
      .mockResolvedValue({
        id: request.profile_curation_id,
        wave_id: request.wave_id
      } as Curation);
    const effective = jest
      .spyOn(profileWavesDb, 'findEffectiveProfileWaveByProfileId')
      .mockResolvedValue(null);
    const selected = jest
      .spyOn(profileWavesDb, 'findByProfileId')
      .mockResolvedValue({
        profile_id: 'owner',
        wave_id: request.wave_id,
        profile_curation_id: null
      });
    const set = jest
      .spyOn(profileWavesDb, 'setProfileWave')
      .mockResolvedValue(undefined);
    const clear = jest
      .spyOn(profileWavesDb, 'deleteByProfileId')
      .mockResolvedValue(undefined);
    return {
      tx,
      owner,
      lockWave,
      lockCuration,
      selected,
      effective,
      set,
      clear
    };
  }
  afterEach(() => jest.restoreAllMocks());

  it('locks the public Wave and matching curation in the owner transaction', async () => {
    const { tx, lockWave, lockCuration, set } = setup();
    await steps.set();
    const context = expect.objectContaining({
      connection: expect.objectContaining({ connection: tx.connection })
    });
    expect(lockWave).toHaveBeenCalledWith(request.wave_id, context);
    expect(lockCuration).toHaveBeenCalledWith(
      { id: request.profile_curation_id, wave_id: request.wave_id },
      context
    );
    expect(set).toHaveBeenCalledWith(
      {
        profileId: 'owner',
        insertOnly: true,
        waveId: request.wave_id,
        profileCurationId: request.profile_curation_id
      },
      context
    );
    expectCommitted(tx.statements);
  });

  it('clears a native preference even after curation removal and tolerates a retry', async () => {
    const { selected, clear } = setup();
    await steps.clear();
    expect(selected).toHaveBeenCalledWith('owner', expect.anything(), true);
    expect(clear).toHaveBeenCalledWith('owner', expect.anything());
    selected.mockResolvedValue(null);
    await steps.clear();
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('only replaces the exact previous Wave and curation shown to the owner', async () => {
    const { effective, set } = setup();
    effective.mockResolvedValue({
      profile_wave_id: 'legacy',
      profile_curation_id: 'old'
    });
    const confirmed = {
      ...request,
      expected_profile_wave_id: 'legacy',
      expected_profile_curation_id: 'old'
    };
    for (const stale of [
      request,
      { ...confirmed, expected_profile_wave_id: 'different' },
      { ...confirmed, expected_profile_curation_id: 'different' }
    ]) {
      await expect(service.setProfileWave('alice', stale, ctx)).rejects.toThrow(
        'Your profile Wave selection changed'
      );
    }
    expect(set).not.toHaveBeenCalled();
    await service.setProfileWave('alice', confirmed, ctx);
    expect(effective).toHaveBeenCalledWith(
      'owner',
      expect.objectContaining({ connection: expect.anything() }),
      true
    );
    expect(set).toHaveBeenCalledTimes(1);
    effective.mockResolvedValue({
      profile_wave_id: request.wave_id,
      profile_curation_id: request.profile_curation_id
    });
    await service.setProfileWave('alice', confirmed, ctx);
    expect(set).toHaveBeenCalledTimes(1);
  });

  it('requires both expected IDs before a replacement', async () => {
    const { set } = setup();
    const target = {
      wave_id: request.wave_id,
      profile_curation_id: request.profile_curation_id
    };
    for (const incomplete of [
      target,
      { ...target, expected_profile_wave_id: null },
      { ...target, expected_profile_curation_id: null }
    ]) {
      await expect(
        service.setProfileWave('alice', incomplete, ctx)
      ).rejects.toThrow(BadRequestException);
    }
    expect(set).not.toHaveBeenCalled();
  });

  it.each(['set', 'clear'] as const)(
    '%s reports a conflict after a deadlock rolls back',
    async (step) => {
      const stubs = setup();
      stubs[step].mockRejectedValue({ code: 'ER_LOCK_DEADLOCK', errno: 1213 });
      await expect(steps[step]()).rejects.toThrow(ProfileWaveConflictException);
      expect(stubs.tx.statements.slice(-2)).toEqual(['ROLLBACK', 'RELEASE']);
    }
  );

  it('keeps direct legacy deletion and incomplete requests frozen', async () => {
    const { selected, set, clear } = setup();
    selected.mockResolvedValue({
      profile_id: 'owner',
      wave_id: 'legacy',
      profile_curation_id: null
    });
    await expect(steps.clear()).rejects.toThrow(IdentityFrozenException);
    await expect(
      service.setProfileWave('alice', { wave_id: request.wave_id }, ctx)
    ).rejects.toThrow(IdentityFrozenException);
    expect(set).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
  });

  it.each([
    { created_by: 'other' },
    { is_direct_message: true },
    { visibility_group_id: 'private' }
  ])('refuses an ineligible Wave %o', async (overrides) => {
    const { lockWave, set } = setup();
    lockWave.mockResolvedValue({ ...wave, ...overrides } as Wave);
    await expect(steps.set()).rejects.toThrow(ForbiddenException);
    expect(set).not.toHaveBeenCalled();
  });

  it('rejects a curation missing from the selected Wave', async () => {
    const { lockCuration, set } = setup();
    lockCuration.mockResolvedValue(null);
    await expect(steps.set()).rejects.toThrow(NotFoundException);
    expect(set).not.toHaveBeenCalled();
  });

  it.each(['set', 'clear'] as const)(
    '%s refuses proxies and other profiles',
    async (step) => {
      const stubs = setup();
      const proxy = new AuthenticationContext({
        authenticatedWallet: '0x123',
        authenticatedProfileId: 'proxy',
        roleProfileId: 'owner',
        activeProxyActions: []
      });
      await expect(
        steps[step]({ authenticationContext: proxy })
      ).rejects.toThrow(ForbiddenException);
      stubs.owner.mockResolvedValue('other');
      await expect(steps[step]()).rejects.toThrow(ForbiddenException);
      expect(stubs[step]).not.toHaveBeenCalled();
    }
  );

  it.each(['set', 'clear'] as const)(
    '%s rolls back when a freeze starts at commit',
    async (step) => {
      const stubs = setup();
      stubs[step].mockImplementation(async () => {
        process.env.FEATURE_WAVES_FROZEN = 'true';
      });
      await expectRefusedAtCommit(
        steps[step](),
        stubs.tx.statements,
        IDENTITY_ON_CHAIN_MESSAGE
      );
      expect(stubs[step]).toHaveBeenCalledTimes(1);
    }
  );
});

describe('a profile wave change admitted before the identity freeze that commits after it', () => {
  const service = new ProfileWavesApiService();
  const ctx = {
    authenticationContext: AuthenticationContext.fromProfileId('profile-1')
  };
  let clock: ReturnType<typeof freezeClock>;
  let tx: ReturnType<typeof fakeTransactionalDb>;

  /** `onWrite` runs at the profile wave row's write. */
  function stub(onWrite: () => void) {
    jest
      .spyOn(profileWavesDb, 'executeNativeQueriesInTransaction')
      .mockImplementation(tx.executeNativeQueriesInTransaction as any);
    jest
      .spyOn(identityFetcher, 'getProfileIdByIdentityKeyOrThrow')
      .mockResolvedValue('profile-1');
    jest.spyOn(wavesApiDb, 'findWaveById').mockResolvedValue({
      id: 'wave-1',
      created_by: 'profile-1',
      is_direct_message: false,
      visibility_group_id: null
    } as any);
    jest
      .spyOn(identityFetcher, 'getIdentityAndConsolidationsByIdentityKey')
      .mockResolvedValue({ id: 'profile-1' } as any);
    const set = jest
      .spyOn(profileWavesDb, 'setProfileWave')
      .mockImplementation(async () => onWrite());
    const clear = jest
      .spyOn(profileWavesDb, 'deleteByProfileId')
      .mockImplementation(async () => onWrite());
    return { set, clear };
  }

  const steps = {
    set: () => service.setProfileWave('alice', { wave_id: 'wave-1' }, ctx),
    clear: () => service.clearProfileWave('alice', ctx)
  };

  beforeEach(() => {
    clock = freezeClock();
    tx = fakeTransactionalDb();
  });
  afterEach(() => {
    clock.restore();
    jest.restoreAllMocks();
  });

  it.each(['set', 'clear'] as const)(
    '%s refuses at COMMIT and rolls back',
    async (step) => {
      const writes = stub(() => clock.pass());
      await expectRefusedAtCommit(steps[step](), tx.statements);
      expect(writes[step]).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          connection: expect.objectContaining({ connection: tx.connection })
        })
      );
    }
  );

  it.each(['set', 'clear'] as const)(
    '%s commits when it ends before T',
    async (step) => {
      stub(() => undefined);
      await expect(steps[step]()).resolves.toEqual({ id: 'profile-1' });
      expectCommitted(tx.statements);
    }
  );
});
