// Every side-effecting dependency of the delegations loop is mocked, so the
// test can check which ones each path reaches.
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
jest.mock('../identity-tdh-sync', () => ({
  resumePendingIdentityTdhSync: jest.fn(),
  startIdentitySyncBudget: jest.fn()
}));

import * as db from '../db';
import * as ens from '../ens';
import { consolidateActivity } from '../aggregatedActivityLoop/aggregated_activity';
import { identitiesService } from '../api-serverless/src/identities/identities.service';
import { consolidateNftOwners } from '../nftOwnersLoop/nft_owners';
import { consolidateOwnerBalances } from '../ownersBalancesLoop/owners_balances';
import { consolidateSubscriptions } from '../subscriptionsDaily/subscriptions';
import { updateTDH } from '../tdhLoop/tdh';
import { consolidateAndPersistTDH } from '../tdhLoop/tdh_consolidation';
import { handler } from './index';
import {
  resumePendingIdentityTdhSync,
  startIdentitySyncBudget
} from '../identity-tdh-sync';
import { doInDbContext } from '../secrets';
import { Logger } from '../logging';
import { DelegationsLoopHealth } from './delegations-loop-health';
import { getAffectedWalletsForAddresses } from './reconsolidation';
import type { ConsolidatedTDH } from '../entities/ITDH';

const COLD = '0xc01d000000000000000000000000000000000c01';
const HOT = '0x1111111111111111111111111111111111111111';

describe('delegations loop handler', () => {
  const env = process.env;
  const affected = new Set([COLD, HOT]);
  const originalSnapshot = [{ consolidation_key: COLD }] as ConsolidatedTDH[];
  const replacementSnapshot = [{ consolidation_key: HOT }] as ConsolidatedTDH[];
  const blockTimestamp = new Date('2026-10-13T00:00:00Z');
  const invoke = (event: unknown) =>
    (handler as unknown as (event: unknown) => Promise<unknown>)(event);

  beforeEach(() => {
    jest.resetAllMocks();
    process.env = { ...env, SENTRY_ENVIRONMENT: 'delegationsLoop_staging' };
    // Before switch-on, unless a test switches identities onto the chain.
    delete process.env.FEATURE_IDENTITY_ON_CHAIN;
    delete process.env.FEATURE_IDENTITY_CHAIN_MIRROR;
    delete process.env.IDENTITY_SWITCH_ON_AT;
    delete process.env.IDENTITY_FREEZE_AT;
    jest.mocked(doInDbContext).mockImplementation(async (work) => work());
    jest
      .mocked(db.fetchAllConsolidatedTdh)
      .mockResolvedValueOnce(originalSnapshot)
      .mockResolvedValueOnce(replacementSnapshot);
    jest.mocked(getAffectedWalletsForAddresses).mockResolvedValue(affected);
    jest.mocked(updateTDH).mockResolvedValue({
      block: 26_000_000,
      blockTimestamp,
      tdh: []
    });
  });

  afterAll(() => {
    process.env = env;
  });

  it('runs the complete shared pipeline and primary update without indexing', async () => {
    const result = await invoke({ action: 'reconsolidate', wallets: [COLD] });
    expect(getAffectedWalletsForAddresses).toHaveBeenCalledWith(
      [COLD],
      originalSnapshot
    );
    expect(consolidateAndPersistTDH).toHaveBeenCalledWith(
      26_000_000,
      blockTimestamp,
      {
        mode: 'PARTIAL',
        wallets: [COLD, HOT],
        currentConsolidatedTdh: replacementSnapshot
      }
    );
    const pipeline = [
      updateTDH,
      consolidateAndPersistTDH,
      consolidateNftOwners,
      consolidateOwnerBalances,
      consolidateActivity,
      consolidateSubscriptions,
      identitiesService.updatePrimaryAddresses
    ];
    pipeline.forEach((fn) => expect(fn).toHaveBeenCalledTimes(1));
    const calls = pipeline.map(
      (fn) => jest.mocked(fn).mock.invocationCallOrder[0]
    );
    expect(calls).toEqual([...calls].sort((a, b) => a - b));
    [
      consolidateNftOwners,
      consolidateOwnerBalances,
      consolidateActivity,
      consolidateSubscriptions,
      identitiesService.updatePrimaryAddresses
    ].forEach((fn) => expect(fn).toHaveBeenCalledWith(affected));
    [ens.discoverEnsConsolidations, ens.discoverEnsDelegations].forEach((fn) =>
      expect(fn).not.toHaveBeenCalled()
    );
    expect(result).toEqual({
      action: 'reconsolidate',
      status: 'completed',
      requested_wallets: [COLD],
      affected_wallets: [COLD, HOT],
      block: 26_000_000
    });
  });

  describe('a scheduled run', () => {
    let completed: jest.SpyInstance;

    beforeEach(() => {
      completed = jest.spyOn(DelegationsLoopHealth.prototype, 'completed');
    });

    afterEach(() => {
      completed.mockRestore();
    });

    it('discovers ENS names, then finishes a pending identities sync, and reconsolidates nothing', async () => {
      await invoke({ source: 'aws.events' });
      const steps = [
        startIdentitySyncBudget,
        ens.discoverEnsDelegations,
        ens.discoverEnsConsolidations,
        resumePendingIdentityTdhSync
      ];
      steps.forEach((fn) => expect(fn).toHaveBeenCalledTimes(1));
      const calls = steps.map(
        (fn) => jest.mocked(fn).mock.invocationCallOrder[0]
      );
      expect(calls).toEqual([...calls].sort((a, b) => a - b));
      [
        db.fetchAllConsolidatedTdh,
        getAffectedWalletsForAddresses,
        updateTDH,
        consolidateAndPersistTDH,
        consolidateNftOwners,
        consolidateOwnerBalances,
        consolidateActivity,
        consolidateSubscriptions,
        identitiesService.updatePrimaryAddresses
      ].forEach((fn) => expect(fn).not.toHaveBeenCalled());
      // Indexing is reported complete once, after the last step.
      expect(completed).toHaveBeenCalledTimes(1);
      expect(completed.mock.invocationCallOrder[0]).toBeGreaterThan(
        jest.mocked(resumePendingIdentityTdhSync).mock.invocationCallOrder[0]
      );
    });

    it('still resumes the pending identities sync when ENS discovery fails, and fails with that error', async () => {
      jest
        .mocked(ens.discoverEnsDelegations)
        .mockRejectedValue(new Error('ens failure'));
      jest
        .mocked(resumePendingIdentityTdhSync)
        .mockRejectedValue(new Error('resume failure'));

      await expect(invoke({ source: 'aws.events' })).rejects.toThrow(
        'ens failure'
      );
      expect(resumePendingIdentityTdhSync).toHaveBeenCalledTimes(1);
      expect(completed).not.toHaveBeenCalled();
    });

    it('fails the invocation when only the resume fails', async () => {
      jest
        .mocked(resumePendingIdentityTdhSync)
        .mockRejectedValue(new Error('resume failure'));

      await expect(invoke({ source: 'aws.events' })).rejects.toThrow(
        'resume failure'
      );
      expect(ens.discoverEnsConsolidations).toHaveBeenCalledTimes(1);
      expect(completed).not.toHaveBeenCalled();
    });
  });

  describe('the garbage collection that ends a reconsolidation', () => {
    const gc = jest.fn();

    // A test file that ran earlier in the same Jest worker may have turned
    // on --expose-gc, which leaves a gc that can be overwritten but not
    // deleted: put back the gc this file started with, or remove the one
    // the test added.
    const startingGc = Object.getOwnPropertyDescriptor(globalThis, 'gc');

    beforeEach(() => {
      (globalThis as { gc?: () => void }).gc = gc;
    });

    afterEach(() => {
      if (startingGc) {
        Object.defineProperty(globalThis, 'gc', startingGc);
      } else {
        delete (globalThis as { gc?: () => void }).gc;
      }
    });

    it('runs once, last, after a requested reconsolidation', async () => {
      await invoke({ action: 'reconsolidate', wallets: [COLD] });
      expect(gc).toHaveBeenCalledTimes(1);
      expect(gc.mock.invocationCallOrder[0]).toBeGreaterThan(
        jest.mocked(identitiesService.updatePrimaryAddresses).mock
          .invocationCallOrder[0]
      );
    });

    it('still runs when a reconsolidation stage fails', async () => {
      jest
        .mocked(consolidateOwnerBalances)
        .mockRejectedValue(new Error('balance failure'));
      await expect(
        invoke({ action: 'reconsolidate', wallets: [COLD] })
      ).rejects.toThrow('balance failure');
      expect(gc).toHaveBeenCalledTimes(1);
    });

    it('runs once after a minute that resumed an identities sync', async () => {
      jest.mocked(resumePendingIdentityTdhSync).mockResolvedValue(true);
      await invoke({ source: 'aws.events' });
      expect(gc).toHaveBeenCalledTimes(1);
      expect(gc.mock.invocationCallOrder[0]).toBeGreaterThan(
        jest.mocked(resumePendingIdentityTdhSync).mock.invocationCallOrder[0]
      );
    });

    it('leaves the invocation result and error as they are when it fails', async () => {
      const memory = jest
        .spyOn(process, 'memoryUsage')
        .mockImplementation(() => {
          throw new Error('memory read failure');
        });
      try {
        await expect(
          invoke({ action: 'reconsolidate', wallets: [COLD] })
        ).resolves.toEqual({
          action: 'reconsolidate',
          status: 'completed',
          requested_wallets: [COLD],
          affected_wallets: [COLD, HOT],
          block: 26_000_000
        });
        jest
          .mocked(db.fetchAllConsolidatedTdh)
          .mockResolvedValueOnce(originalSnapshot)
          .mockResolvedValueOnce(replacementSnapshot);
        jest
          .mocked(consolidateOwnerBalances)
          .mockRejectedValue(new Error('balance failure'));
        await expect(
          invoke({ action: 'reconsolidate', wallets: [COLD] })
        ).rejects.toThrow('balance failure');
      } finally {
        memory.mockRestore();
      }
    });

    it('does not run on a minute that reconsolidates nothing', async () => {
      await invoke({ source: 'aws.events' });
      jest.mocked(getAffectedWalletsForAddresses).mockResolvedValue(new Set());
      await invoke({ action: 'reconsolidate', wallets: [COLD] });
      expect(updateTDH).not.toHaveBeenCalled();
      expect(gc).not.toHaveBeenCalled();
    });
  });

  it('stops the pipeline and rejects the invocation when a stage fails', async () => {
    jest
      .mocked(consolidateOwnerBalances)
      .mockRejectedValue(new Error('balance failure'));
    await expect(
      invoke({ action: 'reconsolidate', wallets: [COLD] })
    ).rejects.toThrow('balance failure');
    expect(consolidateActivity).not.toHaveBeenCalled();
    expect(consolidateSubscriptions).not.toHaveBeenCalled();
    expect(identitiesService.updatePrimaryAddresses).not.toHaveBeenCalled();
  });

  it.each([
    'delegationsLoop_staging',
    'delegationsLoop_prod',
    'staging',
    'prod'
  ])('runs maintenance with environment label %s', async (environment) => {
    process.env.SENTRY_ENVIRONMENT = environment;
    await expect(
      invoke({ action: 'reconsolidate', wallets: [COLD] })
    ).resolves.toMatchObject({ action: 'reconsolidate', status: 'completed' });
    expect(consolidateSubscriptions).toHaveBeenCalledWith(affected);
    expect(identitiesService.updatePrimaryAddresses).toHaveBeenCalledWith(
      affected
    );
  });

  it.each(['staging', 'prod'])(
    'runs maintenance after a scheduled invocation loads %s secrets in the same runtime',
    async (environment) => {
      process.env.SENTRY_ENVIRONMENT = `delegationsLoop_${environment}`;
      jest.mocked(doInDbContext).mockImplementation(async (work) => {
        process.env.SENTRY_ENVIRONMENT = environment;
        return work();
      });

      await invoke({ source: 'aws.events' });
      expect(process.env.SENTRY_ENVIRONMENT).toBe(environment);
      await expect(
        invoke({ action: 'reconsolidate', wallets: [COLD] })
      ).resolves.toMatchObject({
        action: 'reconsolidate',
        status: 'completed'
      });
      expect(doInDbContext).toHaveBeenCalledTimes(2);
      expect(getAffectedWalletsForAddresses).toHaveBeenCalledWith(
        [COLD],
        originalSnapshot
      );
      expect(consolidateSubscriptions).toHaveBeenCalledWith(affected);
      expect(identitiesService.updatePrimaryAddresses).toHaveBeenCalledWith(
        affected
      );
    }
  );

  describe('the switch-on gate', () => {
    let warn: jest.SpyInstance;
    let healthStart: jest.SpyInstance;

    beforeEach(() => {
      warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      healthStart = jest.spyOn(DelegationsLoopHealth, 'start');
    });

    afterEach(() => {
      warn.mockRestore();
      healthStart.mockRestore();
    });

    const expectRefused = (result: unknown, wallets: string[]) => {
      const refused = {
        action: 'reconsolidate',
        status: 'refused',
        reason: 'identities are on the chain',
        requested_wallets: wallets
      };
      expect(result).toEqual(refused);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        `[RECONSOLIDATE REFUSED] [IDENTITIES ARE ON THE CHAIN] [${wallets.length} WALLETS NOT RECONSOLIDATED]`,
        refused
      );
      expect(healthStart).not.toHaveBeenCalled();
      expect(getAffectedWalletsForAddresses).not.toHaveBeenCalled();
      loopPaths().forEach((fn) => expect(fn).not.toHaveBeenCalled());
    };

    const switchOns: [string, () => void][] = [
      [
        'the on-chain flag',
        () => {
          process.env.FEATURE_IDENTITY_ON_CHAIN = 'true';
        }
      ],
      [
        'a switch-on time that has come',
        () => {
          // Not before 2026-11-24: an earlier switch-on time is refused.
          process.env.IDENTITY_SWITCH_ON_AT = '2026-11-25T00:00:00Z';
        }
      ]
    ];

    describe.each(['true', 'false'])('with the mirror flag %s', (mirror) => {
      it.each(switchOns)(
        'refuses a requested reconsolidation after switch-on (%s): a log line and no writes',
        async (_switch, switchOn) => {
          process.env.FEATURE_IDENTITY_CHAIN_MIRROR = mirror;
          switchOn();
          const result = await invoke({
            action: 'reconsolidate',
            wallets: [COLD, HOT]
          });
          expectRefused(result, [COLD, HOT]);
        }
      );
    });

    it('reads the gate after the database context loads the settings', async () => {
      // The switch-on settings arrive with the secret doInDbContext loads: a
      // gate read before it would miss them and run the action.
      jest.mocked(doInDbContext).mockImplementation(async (work) => {
        process.env.FEATURE_IDENTITY_ON_CHAIN = 'true';
        return work();
      });
      const result = await invoke({ action: 'reconsolidate', wallets: [COLD] });
      expectRefused(result, [COLD]);
    });

    it('still runs the reconsolidation while frozen, before the switch-on time comes', async () => {
      process.env.FEATURE_IDENTITY_CHAIN_MIRROR = 'true';
      process.env.IDENTITY_FREEZE_AT = '2026-11-24T00:00:00Z';
      process.env.IDENTITY_SWITCH_ON_AT = '2099-01-01T00:00:00Z';
      const result = await invoke({ action: 'reconsolidate', wallets: [COLD] });
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining('[RECONSOLIDATE REFUSED]'),
        expect.anything()
      );
      expect(healthStart).toHaveBeenCalledWith(true);
      expect(consolidateAndPersistTDH).toHaveBeenCalledTimes(1);
      expect(identitiesService.updatePrimaryAddresses).toHaveBeenCalledWith(
        affected
      );
      expect(result).toMatchObject({
        action: 'reconsolidate',
        status: 'completed'
      });
    });
  });

  it('rejects malformed maintenance input before indexing or opening the database', async () => {
    await expect(
      invoke({ action: 'reconsolidate', wallets: [] })
    ).rejects.toThrow();
    expect(doInDbContext).not.toHaveBeenCalled();
    loopPaths().forEach((fn) => expect(fn).not.toHaveBeenCalled());
  });
});

const loopPaths = () => [
  db.fetchAllConsolidatedTdh,
  ens.discoverEnsDelegations,
  ens.discoverEnsConsolidations,
  updateTDH,
  consolidateAndPersistTDH,
  consolidateNftOwners,
  consolidateOwnerBalances,
  consolidateActivity,
  consolidateSubscriptions,
  identitiesService.updatePrimaryAddresses
];
