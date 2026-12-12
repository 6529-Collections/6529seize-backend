import { ApiWaveSubscriptionTargetAction } from '@/api/generated/models/ApiWaveSubscriptionTargetAction';
import { IDENTITY_SUBSCRIPTION_TARGET_ID_MAX_LENGTH } from '@/entities/IIdentitySubscription';
import { CustomApiCompliantException, NotFoundException } from '@/exceptions';
import { wavesChangedNotifier } from './waves-changed.notifier';
import { WaveApiService } from './wave.api.service';

/** A wave made on the 6529 Network: its 6529.io id is its chain id. */
const CHAIN_WAVE = `0x${'ab'.repeat(32)}`;
const WAVE = '6f1d2b1e-6a0c-4f43-9e47-0d3f0b4c2a11';
/** An id longer than the subscriptions column holds. */
const TOO_LONG = 'x'.repeat(IDENTITY_SUBSCRIPTION_TARGET_ID_MAX_LENGTH + 1);

/** A WaveApiService with only what joining and leaving use. */
function aService(options: { waveFound?: boolean } = {}) {
  const svc = Object.create(WaveApiService.prototype) as WaveApiService;
  const subscriptions: string[] = [];
  const subscriptionsDb = {
    executeNativeQueriesInTransaction: jest.fn(
      async (run: (connection: unknown) => Promise<unknown>) => run('tx')
    ),
    findIdentitySubscriptionActionsOfTarget: jest.fn(async () => [
      ...subscriptions
    ]),
    addIdentitySubscription: jest.fn(async (row: { target_action: string }) => {
      subscriptions.push(row.target_action);
    }),
    deleteIdentitySubscription: jest.fn(async () => {
      subscriptions.length = 0;
    })
  };
  Object.assign(svc, {
    userGroupsService: {
      getGroupsUserIsEligibleFor: jest.fn().mockResolvedValue([])
    },
    identitySubscriptionsDb: subscriptionsDb,
    waveGroupNotificationSubscriptionsDb: {
      addDefaultGroupsForWaveSubscription: jest.fn(),
      deleteForWave: jest.fn()
    },
    metricsRecorder: { recordActiveIdentity: jest.fn() }
  });
  const findWave = jest
    .spyOn(svc, 'findWaveByIdOrThrow')
    .mockImplementation(async (id: string) => {
      if (options.waveFound === false) {
        throw new NotFoundException(`Wave ${id} not found`);
      }
      return {} as any;
    });
  return { svc, subscriptionsDb, findWave };
}

const join = (svc: WaveApiService, waveId: string) =>
  svc.addWaveSubscriptionActions({
    subscriber: 'alice',
    waveId,
    actions: [ApiWaveSubscriptionTargetAction.DropCreated]
  });

describe('WaveApiService: joining a wave made on the 6529 Network', () => {
  let notify: jest.SpyInstance;
  beforeEach(() => {
    notify = jest
      .spyOn(wavesChangedNotifier, 'notify')
      .mockResolvedValue(undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('joins a wave made on the 6529 Network, now that the column holds its id', async () => {
    expect(CHAIN_WAVE.length).toBeLessThanOrEqual(
      IDENTITY_SUBSCRIPTION_TARGET_ID_MAX_LENGTH
    );
    const { svc, subscriptionsDb } = aService();
    await expect(join(svc, CHAIN_WAVE)).resolves.toEqual([
      ApiWaveSubscriptionTargetAction.DropCreated
    ]);
    expect(subscriptionsDb.addIdentitySubscription).toHaveBeenCalledWith(
      expect.objectContaining({ target_id: CHAIN_WAVE, wave_id: CHAIN_WAVE }),
      'tx'
    );
  });

  it("answers 409 with a plain reason, writing nothing, for an id the subscriptions column can't hold", async () => {
    const { svc, subscriptionsDb, findWave } = aService();
    const refused = await join(svc, TOO_LONG).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(CustomApiCompliantException);
    expect((refused as CustomApiCompliantException).getStatusCode()).toBe(409);
    expect((refused as CustomApiCompliantException).message).toBe(
      "Joining waves made on the 6529 Network isn't open yet."
    );
    expect((refused as CustomApiCompliantException).code).toBe(
      'CHAIN_WAVE_JOIN_NOT_OPEN'
    );
    expect(findWave).toHaveBeenCalledWith(TOO_LONG, [], {});
    expect(
      subscriptionsDb.executeNativeQueriesInTransaction
    ).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('answers 404 for a wave that is not there or not visible, whatever its id', async () => {
    const { svc } = aService({ waveFound: false });
    await expect(join(svc, CHAIN_WAVE)).rejects.toBeInstanceOf(
      NotFoundException
    );
  });

  it('joins a wave with a 6529.io id as before', async () => {
    const { svc, subscriptionsDb } = aService();
    await expect(join(svc, WAVE)).resolves.toEqual([
      ApiWaveSubscriptionTargetAction.DropCreated
    ]);
    expect(subscriptionsDb.addIdentitySubscription).toHaveBeenCalledWith(
      expect.objectContaining({ target_id: WAVE, wave_id: WAVE }),
      'tx'
    );
    expect(notify).toHaveBeenCalledWith([
      { profileId: 'alice', waveIds: [WAVE], reason: 'FOLLOWED' }
    ]);
  });

  it('lets anyone leave a wave made on the 6529 Network: nothing to remove, no error', async () => {
    const { svc, subscriptionsDb } = aService();
    await expect(
      svc.removeWaveSubscriptionActions({
        subscriber: 'alice',
        waveId: CHAIN_WAVE,
        actions: [ApiWaveSubscriptionTargetAction.DropCreated]
      })
    ).resolves.toEqual([]);
    expect(subscriptionsDb.deleteIdentitySubscription).toHaveBeenCalled();
  });
});
