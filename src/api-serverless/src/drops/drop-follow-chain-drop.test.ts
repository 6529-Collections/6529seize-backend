import { ApiDropSubscriptionTargetAction } from '@/api/generated/models/ApiDropSubscriptionTargetAction';
import { IDENTITY_SUBSCRIPTION_TARGET_ID_MAX_LENGTH } from '@/entities/IIdentitySubscription';
import { CustomApiCompliantException, NotFoundException } from '@/exceptions';
import { DropsApiService } from './drops.api.service';

/** A drop made on the 6529 Network: its 6529.io id is its chain id. */
const CHAIN_DROP = `0x${'cd'.repeat(32)}`;
const DROP = '0c9a3a52-55d4-4b0e-8a39-2c5c1d2f7b10';
const WAVE = '6f1d2b1e-6a0c-4f43-9e47-0d3f0b4c2a11';

/** A DropsApiService with only what following a drop uses. */
function aService(options: { dropFound?: boolean } = {}) {
  const svc = Object.create(DropsApiService.prototype) as DropsApiService;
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
    })
  };
  Object.assign(svc, {
    identitySubscriptionsDb: subscriptionsDb,
    metricsRecorder: { recordActiveIdentity: jest.fn() }
  });
  const findDrop = jest
    .spyOn(svc, 'findDropByIdOrThrow')
    .mockImplementation(async ({ dropId }) => {
      if (options.dropFound === false) {
        throw new NotFoundException(`Drop ${dropId} not found`);
      }
      return { id: dropId, wave: { id: WAVE } } as any;
    });
  return { svc, subscriptionsDb, findDrop };
}

const follow = (svc: DropsApiService, dropId: string) =>
  svc.addDropSubscriptionActions({
    subscriber: 'alice',
    dropId,
    actions: [ApiDropSubscriptionTargetAction.Replied],
    authenticationContext: {} as any
  });

describe('DropsApiService: following a drop made on the 6529 Network', () => {
  afterEach(() => jest.restoreAllMocks());

  it('follows it: the subscriptions column holds its 66-character id', async () => {
    expect(CHAIN_DROP.length).toBeLessThanOrEqual(
      IDENTITY_SUBSCRIPTION_TARGET_ID_MAX_LENGTH
    );
    const { svc, subscriptionsDb } = aService();
    await expect(follow(svc, CHAIN_DROP)).resolves.toEqual([
      ApiDropSubscriptionTargetAction.Replied
    ]);
    expect(subscriptionsDb.addIdentitySubscription).toHaveBeenCalledWith(
      expect.objectContaining({ target_id: CHAIN_DROP, wave_id: WAVE }),
      'tx'
    );
  });

  it("still answers 409, writing nothing, for an id the column can't hold", async () => {
    const tooLong = 'x'.repeat(IDENTITY_SUBSCRIPTION_TARGET_ID_MAX_LENGTH + 1);
    const { svc, subscriptionsDb, findDrop } = aService();
    const refused = await follow(svc, tooLong).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(CustomApiCompliantException);
    expect((refused as CustomApiCompliantException).getStatusCode()).toBe(409);
    expect((refused as CustomApiCompliantException).code).toBe(
      'CHAIN_DROP_FOLLOW_NOT_OPEN'
    );
    expect(findDrop).toHaveBeenCalledWith(
      { dropId: tooLong },
      { authenticationContext: {} }
    );
    expect(
      subscriptionsDb.executeNativeQueriesInTransaction
    ).not.toHaveBeenCalled();
  });

  it('answers 404 for a drop that is not there or not visible, whatever its id', async () => {
    const { svc } = aService({ dropFound: false });
    await expect(follow(svc, CHAIN_DROP)).rejects.toBeInstanceOf(
      NotFoundException
    );
  });

  it('follows a drop with a 6529.io id as before', async () => {
    const { svc, subscriptionsDb } = aService();
    await expect(follow(svc, DROP)).resolves.toEqual([
      ApiDropSubscriptionTargetAction.Replied
    ]);
    expect(subscriptionsDb.addIdentitySubscription).toHaveBeenCalledWith(
      expect.objectContaining({ target_id: DROP, wave_id: WAVE }),
      'tx'
    );
  });
});
