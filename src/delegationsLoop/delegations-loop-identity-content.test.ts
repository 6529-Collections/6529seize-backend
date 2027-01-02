jest.mock('@/identity-chain-mirror/daily-tdh.db', () => ({
  dailyTdhDb: { refresh: jest.fn() }
}));
// The delegations loop runs the identity content watcher after its identity
// steps, behind its flag, within the time the Lambda has left. Every side
// effect is mocked.
const mockWatcherRun = jest.fn();
jest.mock('../identity-content/identity-content-watcher', () => ({
  IdentityContentWatcher: jest.fn(() => ({ run: mockWatcherRun }))
}));
jest.mock('../identity-content/identity-content.db', () => ({
  identityContentDb: {}
}));
jest.mock('../identity-content/ipfs-add-pinner', () => ({
  IpfsAddPinner: jest.fn(() => ({ pin: jest.fn() }))
}));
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
import { identityChainMirror } from '../identity-chain-mirror/identity-chain-mirror.service';
import { getAffectedWalletsForAddresses } from './reconsolidation';
import { IdentityContentWatcher } from '../identity-content/identity-content-watcher';
import { IpfsAddPinner } from '../identity-content/ipfs-add-pinner';
import { DelegationsLoopHealth } from './delegations-loop-health';
import { handler } from './index';

/** The scheduled run's health: `completed` says the run ended well. */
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

describe('delegations loop and the identity content watcher', () => {
  const env = process.env;
  const run = jest.mocked(mockWatcherRun);
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...env };
    delete process.env.IDENTITY_FREEZE_AT;
    delete process.env.IDENTITY_SWITCH_ON_AT;
    delete process.env.FEATURE_IDENTITY_CHAIN_MIRROR;
    process.env.FEATURE_IDENTITY_ON_CHAIN = 'true';
    process.env.FEATURE_IDENTITY_CONTENT_PINNING = 'true';
    delete process.env.IPFS_API_ENDPOINT;
    jest.mocked(db.fetchAllConsolidatedTdh).mockResolvedValue([]);
    jest.mocked(ens.discoverEnsDelegations).mockResolvedValue(undefined);
    jest.mocked(identityChainMirror.pendingRegroups).mockResolvedValue([]);
    jest.mocked(identityChainMirror.unfinishedRegroups).mockResolvedValue(0);
    jest
      .mocked(getAffectedWalletsForAddresses)
      .mockResolvedValue(new Set<string>());
    run.mockResolvedValue({ atHead: true } as never);
  });
  afterAll(() => {
    process.env = env;
  });

  it('does not run while its flag is off', async () => {
    delete process.env.FEATURE_IDENTITY_CONTENT_PINNING;
    await invoke(15 * 60_000);
    expect(IdentityContentWatcher).not.toHaveBeenCalled();
    expect(scheduledHealth().completed).toHaveBeenCalledTimes(1);
  });

  it('runs after the earlier steps with the mirror off, for at most 2 minutes', async () => {
    await invoke(15 * 60_000);
    expect(run).toHaveBeenCalledWith({ budgetMs: 120_000 });
    expect(run.mock.invocationCallOrder[0]).toBeGreaterThan(
      jest.mocked(resumePendingIdentityTdhSync).mock.invocationCallOrder[0]
    );
  });

  it('runs after the mirror with the mirror on', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    await invoke(15 * 60_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.invocationCallOrder[0]).toBeGreaterThan(
      jest.mocked(identityChainMirror.run).mock.invocationCallOrder[0]
    );
  });

  it('leaves the Lambda its last minute', async () => {
    await invoke(100_000);
    expect(run).toHaveBeenCalledWith({ budgetMs: 40_000 });
  });

  it('waits for the next run with under 30 s to spare', async () => {
    await invoke(80_000);
    expect(run).not.toHaveBeenCalled();
  });

  it('logs its failure and never fails the run', async () => {
    run.mockRejectedValue(new Error('made-up gateway outage'));
    await invoke(15 * 60_000);
    expect(run).toHaveBeenCalled();
    expect(scheduledHealth().completed).toHaveBeenCalledTimes(1);
  });

  it('still runs when an earlier step failed, and the run then fails', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    jest
      .mocked(ens.discoverEnsDelegations)
      .mockRejectedValue(new Error('made-up lookup failure'));
    await expect(invoke(15 * 60_000)).rejects.toThrow('made-up lookup failure');
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduledHealth().completed).not.toHaveBeenCalled();
  });

  it('pins only with an IPFS API set', async () => {
    await invoke(15 * 60_000);
    expect(jest.mocked(IdentityContentWatcher).mock.calls[0][0].pinner).toBe(
      null
    );
    expect(IpfsAddPinner).not.toHaveBeenCalled();

    process.env.IPFS_API_ENDPOINT = 'https://ipfs-api.example.test';
    await invoke(15 * 60_000);
    expect(IpfsAddPinner).toHaveBeenCalledWith({
      endpoint: 'https://ipfs-api.example.test'
    });
    expect(
      jest.mocked(IdentityContentWatcher).mock.calls[1][0].pinner
    ).not.toBeNull();
  });
});
