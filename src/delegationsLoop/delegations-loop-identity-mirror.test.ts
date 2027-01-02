jest.mock('@/identity-chain-mirror/daily-tdh.db', () => ({
  dailyTdhDb: { refresh: jest.fn() }
}));
// The delegations loop runs the identity mirror after its earlier steps and
// re-keys the consolidated tables for wallets the chain regrouped. Every
// side effect is mocked.
jest.mock('../sentry.context', () => ({
  wrapLambdaHandler: (fn: unknown) => fn
}));
jest.mock('../secrets', () => ({
  doInDbContext: jest.fn(async (work: () => Promise<void>) => work())
}));
jest.mock('../db', () => ({
  fetchAllConsolidatedTdh: jest.fn()
}));
jest.mock('../ens', () => ({
  discoverEnsConsolidations: jest.fn(),
  discoverEnsDelegations: jest.fn()
}));
jest.mock('../aggregatedActivityLoop/aggregated_activity', () => ({
  consolidateActivity: jest.fn()
}));
jest.mock('../api-serverless/src/identities/identities.service', () => ({
  identitiesService: { updatePrimaryAddresses: jest.fn() }
}));
jest.mock('../nftOwnersLoop/nft_owners', () => ({
  consolidateNftOwners: jest.fn()
}));
jest.mock('../ownersBalancesLoop/owners_balances', () => ({
  consolidateOwnerBalances: jest.fn()
}));
jest.mock('../subscriptionsDaily/subscriptions', () => ({
  consolidateSubscriptions: jest.fn()
}));
jest.mock('../tdhLoop/tdh', () => ({ updateTDH: jest.fn() }));
jest.mock('../tdhLoop/tdh_consolidation', () => ({
  consolidateAndPersistTDH: jest.fn()
}));
jest.mock('./reconsolidation', () => ({
  getAffectedWalletsForAddresses: jest.fn()
}));
jest.mock('./delegations-loop-health', () => ({
  DelegationsLoopHealth: {
    start: jest.fn((maintenance: boolean) => ({
      maintenance,
      committedStage: jest.fn(),
      completed: jest.fn(),
      failed: jest.fn()
    }))
  }
}));
jest.mock('../identity-tdh-sync', () => ({
  resumePendingIdentityTdhSync: jest.fn(),
  startIdentitySyncBudget: jest.fn()
}));
jest.mock('../identity-chain-mirror/identity-chain-mirror.service', () => ({
  identityChainMirror: {
    run: jest.fn(),
    followProfileSites: jest.fn(async () => []),
    pendingRegroups: jest.fn(async () => []),
    regroupsDone: jest.fn(async () => undefined),
    unfinishedRegroups: jest.fn(async () => 0),
    regroupsStarted: jest.fn(async () => undefined)
  }
}));

import * as db from '../db';
import * as ens from '../ens';
import { resumePendingIdentityTdhSync } from '../identity-tdh-sync';
import { consolidateSubscriptions } from '../subscriptionsDaily/subscriptions';
import { updateTDH } from '../tdhLoop/tdh';
import { identityChainMirror } from '../identity-chain-mirror/identity-chain-mirror.service';
import { getAffectedWalletsForAddresses } from './reconsolidation';
import { DelegationsLoopHealth } from './delegations-loop-health';
import { handler } from './index';

const A = '0x' + '01'.repeat(20);
const C = '0x' + '03'.repeat(20);
const invoke = (msLeft?: number) =>
  (
    handler as unknown as (
      event: unknown,
      context?: { getRemainingTimeInMillis: () => number }
    ) => Promise<unknown>
  )(
    {},
    msLeft === undefined
      ? undefined
      : { getRemainingTimeInMillis: () => msLeft }
  );

/** The scheduled run's health (not the re-keying's): `completed` says it ended well. */
const scheduledHealth = () =>
  jest
    .mocked(DelegationsLoopHealth.start)
    .mock.results.map(
      (result) =>
        result.value as unknown as {
          maintenance: boolean;
          completed: jest.Mock;
        }
    )
    .find((health) => !health.maintenance)!;

function report(regroupedWallets: string[]) {
  return {
    mode: 'feed',
    identities: 1,
    ratingTargets: 0,
    delegationWallets: 0,
    feedBlocks: 3,
    skippedTooManyWallets: [],
    skippedInactive: [],
    failed: [],
    docProblems: [],
    biosTooLong: 0,
    regroupedWallets,
    nextHeight: 10
  };
}

describe('delegations loop and the identity mirror', () => {
  const env = process.env;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...env };
    delete process.env.IDENTITY_FREEZE_AT;
    // Identities are on the chain: the mirror's flag alone decides here.
    process.env.FEATURE_IDENTITY_ON_CHAIN = 'true';
    delete process.env.IDENTITY_SWITCH_ON_AT;
    jest.mocked(db.fetchAllConsolidatedTdh).mockResolvedValue([]);
    jest.mocked(identityChainMirror.pendingRegroups).mockResolvedValue([]);
    jest.mocked(identityChainMirror.unfinishedRegroups).mockResolvedValue(0);
    jest
      .mocked(getAffectedWalletsForAddresses)
      .mockResolvedValue(new Set<string>());
    jest.mocked(updateTDH).mockResolvedValue({
      block: 100,
      blockTimestamp: new Date(0),
      tdh: []
    });
  });
  afterAll(() => {
    process.env = env;
  });

  it('retries a failed publication independently of the identity mirror', async () => {
    delete process.env.FEATURE_IDENTITY_CHAIN_MIRROR;
    const { dailyTdhDb } = await import('@/identity-chain-mirror/daily-tdh.db');
    jest
      .mocked(dailyTdhDb.refresh)
      .mockRejectedValueOnce(new Error('incomplete lists'));
    await invoke();
    await invoke();
    expect(dailyTdhDb.refresh).toHaveBeenCalledTimes(2);
    expect(ens.discoverEnsDelegations).toHaveBeenCalledTimes(2);
  });

  it('does not run the mirror while its flag is off', async () => {
    delete process.env.FEATURE_IDENTITY_CHAIN_MIRROR;
    await invoke();
    expect(identityChainMirror.run).not.toHaveBeenCalled();
    expect(ens.discoverEnsDelegations).toHaveBeenCalledTimes(1);
    expect(resumePendingIdentityTdhSync).toHaveBeenCalledTimes(1);
    expect(scheduledHealth().completed).toHaveBeenCalledTimes(1);
  });

  it('does not run the mirror before switch-on, with its flag set ahead', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    delete process.env.FEATURE_IDENTITY_ON_CHAIN;
    process.env.IDENTITY_SWITCH_ON_AT = '2099-01-01T00:00:00Z';
    await invoke();
    expect(identityChainMirror.run).not.toHaveBeenCalled();
    expect(scheduledHealth().completed).toHaveBeenCalledTimes(1);
  });

  it('runs the mirror once identities are on the chain and its flag is on', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    await invoke();
    expect(identityChainMirror.run).toHaveBeenCalledTimes(1);
  });

  it('runs the mirror after ENS discovery and the pending identities sync, then reports indexing complete', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    jest.mocked(identityChainMirror.run).mockResolvedValue(report([]) as never);
    await invoke();
    expect(identityChainMirror.run).toHaveBeenCalledTimes(1);
    const order = [
      jest.mocked(ens.discoverEnsDelegations),
      jest.mocked(resumePendingIdentityTdhSync),
      jest.mocked(identityChainMirror.run),
      scheduledHealth().completed
    ].map((fn) => fn.mock.invocationCallOrder[0]);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(scheduledHealth().completed).toHaveBeenCalledTimes(1);
    expect(updateTDH).not.toHaveBeenCalled();
  });

  it('re-keys what a stopped mirror run regrouped, then fails the run', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    jest.mocked(identityChainMirror.run).mockResolvedValue({
      ...report([A]),
      error: 'lost connection'
    } as never);
    jest.mocked(identityChainMirror.pendingRegroups).mockResolvedValue([A]);
    jest
      .mocked(getAffectedWalletsForAddresses)
      .mockResolvedValue(new Set([A]) as never);
    await expect(invoke()).rejects.toThrow('lost connection');
    expect(getAffectedWalletsForAddresses).toHaveBeenCalledWith(
      [A],
      expect.anything()
    );
    expect(identityChainMirror.regroupsDone).toHaveBeenCalledWith(
      [A],
      expect.any(Number)
    );
    expect(identityChainMirror.followProfileSites).not.toHaveBeenCalled();
    // A failed mirror leaves the run's indexing pending.
    expect(scheduledHealth().completed).not.toHaveBeenCalled();
  });

  it('runs the profile site followers before a stuck rating events follower fails the run', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    jest.mocked(identityChainMirror.run).mockResolvedValue({
      ...report([]),
      ratingEventsStuck: 'Rating events stuck at 101 for 5 runs: down'
    } as never);
    await expect(invoke()).rejects.toThrow(
      'Identity chain mirror: Rating events stuck at 101 for 5 runs: down'
    );
    expect(identityChainMirror.followProfileSites).toHaveBeenCalledTimes(1);
  });

  it('re-keys wallets an earlier run queued but did not re-key', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    // This run regroups nothing; a run killed after its commits left C.
    jest.mocked(identityChainMirror.run).mockResolvedValue(report([]) as never);
    jest.mocked(identityChainMirror.pendingRegroups).mockResolvedValue([C]);
    jest
      .mocked(getAffectedWalletsForAddresses)
      .mockResolvedValue(new Set([C]) as never);
    await invoke();
    expect(getAffectedWalletsForAddresses).toHaveBeenCalledWith([C], []);
    expect(identityChainMirror.regroupsDone).toHaveBeenCalledWith(
      [C],
      expect.any(Number)
    );
  });

  it('keeps queued wallets when re-keying fails', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    jest.mocked(identityChainMirror.run).mockResolvedValue(report([]) as never);
    jest.mocked(identityChainMirror.pendingRegroups).mockResolvedValue([C]);
    jest
      .mocked(getAffectedWalletsForAddresses)
      .mockRejectedValue(new Error('tdh read failed'));
    await expect(invoke()).rejects.toThrow('tdh read failed');
    expect(identityChainMirror.regroupsDone).not.toHaveBeenCalled();
  });

  it('sizes the mirror run by the time the Lambda has left', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    jest.mocked(identityChainMirror.run).mockResolvedValue(report([]) as never);
    await invoke(7 * 60_000);
    // 7 minutes left: 4 kept for the re-keying and the end.
    expect(identityChainMirror.run).toHaveBeenCalledWith({
      budgetMs: 3 * 60_000
    });
    expect(identityChainMirror.followProfileSites).toHaveBeenCalledWith(
      undefined,
      expect.any(Number)
    );
    jest.clearAllMocks();
    await invoke(4 * 60_000 + 10_000);
    expect(identityChainMirror.run).not.toHaveBeenCalled();
    expect(identityChainMirror.pendingRegroups).toHaveBeenCalled();
  });

  it("fails the run with the mirror's error when re-keying fails after it", async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    jest.mocked(identityChainMirror.run).mockResolvedValue({
      ...report([A]),
      error: 'lost connection'
    } as never);
    jest.mocked(identityChainMirror.pendingRegroups).mockResolvedValue([A]);
    jest
      .mocked(getAffectedWalletsForAddresses)
      .mockRejectedValueOnce(new Error('tdh read failed'));
    await expect(invoke()).rejects.toThrow('lost connection');
    expect(identityChainMirror.regroupsDone).not.toHaveBeenCalled();
  });

  it('halves again after a halved batch did not finish either', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    jest.mocked(identityChainMirror.run).mockResolvedValue(report([]) as never);
    jest.mocked(identityChainMirror.pendingRegroups).mockResolvedValue([A]);
    jest
      .mocked(getAffectedWalletsForAddresses)
      .mockResolvedValue(new Set([A]) as never);
    // The last batch (400 marked) was cut off too: 200 next.
    jest.mocked(identityChainMirror.unfinishedRegroups).mockResolvedValue(400);
    await invoke(4 * 60_000 + 10_000);
    expect(identityChainMirror.pendingRegroups).toHaveBeenCalledWith(200);
  });

  it('halves the batch after one a run took up and did not finish', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    jest.mocked(identityChainMirror.run).mockResolvedValue(report([]) as never);
    jest.mocked(identityChainMirror.unfinishedRegroups).mockResolvedValue(800);
    jest.mocked(identityChainMirror.pendingRegroups).mockResolvedValue([A]);
    jest
      .mocked(getAffectedWalletsForAddresses)
      .mockResolvedValue(new Set([A]) as never);
    await invoke(4 * 60_000 + 10_000);
    expect(identityChainMirror.pendingRegroups).toHaveBeenCalledWith(400);
    expect(identityChainMirror.regroupsStarted).toHaveBeenCalledWith([A]);
    expect(
      jest.mocked(identityChainMirror.regroupsStarted).mock
        .invocationCallOrder[0]
    ).toBeLessThan(
      jest.mocked(getAffectedWalletsForAddresses).mock.invocationCallOrder[0]
    );
  });

  it('re-keys as many regrouped wallets as the time left allows', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    jest.mocked(identityChainMirror.run).mockResolvedValue(report([]) as never);
    // 4 min 10 s left: no mirror run; 3 min 10 s for re-keying at 50 ms each.
    await invoke(4 * 60_000 + 10_000);
    expect(identityChainMirror.pendingRegroups).toHaveBeenCalledWith(3_800);
    jest.clearAllMocks();
    await invoke(60_500);
    expect(identityChainMirror.pendingRegroups).toHaveBeenCalledWith(10);
    jest.clearAllMocks();
    await invoke(60_000);
    expect(identityChainMirror.pendingRegroups).not.toHaveBeenCalled();
  });

  it('runs the mirror when an earlier step fails, then fails the run', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    jest.mocked(identityChainMirror.run).mockResolvedValue(report([]) as never);
    jest
      .mocked(ens.discoverEnsDelegations)
      .mockRejectedValueOnce(new Error('ens lookup failed'));
    await expect(invoke()).rejects.toThrow('ens lookup failed');
    expect(identityChainMirror.run).toHaveBeenCalledTimes(1);
    expect(scheduledHealth().completed).not.toHaveBeenCalled();
    delete process.env.FEATURE_IDENTITY_CHAIN_MIRROR;
    jest.clearAllMocks();
    jest
      .mocked(ens.discoverEnsDelegations)
      .mockRejectedValueOnce(new Error('ens lookup failed'));
    await expect(invoke()).rejects.toThrow('ens lookup failed');
    expect(identityChainMirror.run).not.toHaveBeenCalled();
    expect(scheduledHealth().completed).not.toHaveBeenCalled();
  });

  it('re-keys the consolidated tables for regrouped wallets', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    jest
      .mocked(identityChainMirror.run)
      .mockResolvedValue(report([A, C]) as never);
    jest.mocked(identityChainMirror.pendingRegroups).mockResolvedValue([A, C]);
    jest
      .mocked(getAffectedWalletsForAddresses)
      .mockResolvedValue(new Set([A, C]));
    await invoke();
    expect(getAffectedWalletsForAddresses).toHaveBeenCalledWith([A, C], []);
    expect(updateTDH).toHaveBeenCalledTimes(1);
    expect(consolidateSubscriptions).toHaveBeenCalledWith(new Set([A, C]));
    // The profile site followers run last, after the re-keying.
    expect(
      jest.mocked(identityChainMirror.followProfileSites).mock
        .invocationCallOrder[0]
    ).toBeGreaterThan(
      jest.mocked(consolidateSubscriptions).mock.invocationCallOrder[0]
    );
  });
});
