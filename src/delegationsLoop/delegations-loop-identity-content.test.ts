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
  fetchAllConsolidatedTdh: jest.fn(),
  fetchLatestNftDelegationBlock: jest.fn(),
  persistConsolidations: jest.fn(),
  persistDelegations: jest.fn(),
  persistNftDelegationBlock: jest.fn(),
  getDataSource: jest.fn()
}));
jest.mock('../delegations', () => ({
  findDelegationTransactions: jest.fn(),
  scanDelegationLogs: jest.fn(),
  fetchBlockTimestamp: jest.fn(),
  fetchDelegationTransaction: jest.fn()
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
  getAffectedWallets: jest.fn(),
  getAffectedWalletsForAddresses: jest.fn()
}));
jest.mock('./delegations-loop-health', () => ({
  DelegationsLoopHealth: {
    start: jest.fn(async () => ({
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
import * as delegations from '../delegations';
import { identityChainMirror } from '../identity-chain-mirror/identity-chain-mirror.service';
import { getAffectedWalletsForAddresses } from './reconsolidation';
import { IdentityContentWatcher } from '../identity-content/identity-content-watcher';
import { IpfsAddPinner } from '../identity-content/ipfs-add-pinner';
import { handler } from './index';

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
    delete process.env.DELEGATIONS_EXPIRY_TOKEN_SCOPE_BACKFILL;
    delete process.env.NFTDELEGATION_FREEZE_BLOCK;
    delete process.env.IDENTITY_FREEZE_AT;
    delete process.env.DELEGATIONS_RESET_BLOCK;
    delete process.env.IDENTITY_SWITCH_ON_AT;
    delete process.env.FEATURE_IDENTITY_CHAIN_MIRROR;
    process.env.FEATURE_IDENTITY_ON_CHAIN = 'true';
    process.env.FEATURE_IDENTITY_CONTENT_PINNING = 'true';
    delete process.env.IPFS_API_ENDPOINT;
    jest.mocked(db.fetchLatestNftDelegationBlock).mockResolvedValue(90);
    jest.mocked(delegations.findDelegationTransactions).mockResolvedValue({
      latestBlock: 100,
      latestBlockTimestamp: 1,
      consolidations: [],
      registrations: [],
      revocation: []
    });
    jest.mocked(db.fetchAllConsolidatedTdh).mockResolvedValue([]);
    jest
      .mocked(db.persistNftDelegationBlock)
      .mockResolvedValue(undefined as never);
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
    expect(db.persistNftDelegationBlock).toHaveBeenCalledWith(100, 1);
  });

  it('runs after the delegations work with the mirror off, for at most 2 minutes', async () => {
    await invoke(15 * 60_000);
    expect(run).toHaveBeenCalledWith({ budgetMs: 120_000 });
    expect(run.mock.invocationCallOrder[0]).toBeGreaterThan(
      jest.mocked(db.persistNftDelegationBlock).mock.invocationCallOrder[0]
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
    expect(db.persistNftDelegationBlock).toHaveBeenCalled();
  });

  it('still runs when the delegations work failed, and the run then fails', async () => {
    process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
    // A write failure: a failed read is retried by the loop itself.
    jest
      .mocked(db.persistNftDelegationBlock)
      .mockRejectedValue(new Error('made-up write failure'));
    await expect(invoke(15 * 60_000)).rejects.toThrow('made-up write failure');
    expect(run).toHaveBeenCalledTimes(1);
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
