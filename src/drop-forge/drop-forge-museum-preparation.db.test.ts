import {
  fetchFinalSubscriptionsByPhase,
  fetchRankedFinalSubscriptions
} from '@/api/subscriptions/api.subscriptions.db';
import { SUBSCRIPTIONS_NFTS_FINAL_TABLE } from '@/constants';
import { prepareDistributionPhase } from './drop-forge.preparation';
import { fetchMintingAirdrops } from '@/api/minting-claims/api.minting-claims.db';
import { randomUUID } from 'node:crypto';
import type { JsonRpcProvider } from 'ethers';
import { DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM as museumPhase } from '@/airdrop-phases';
import { fetchDistributionPhaseAirdrops } from '@/api/distributions/api.distributions.db';
import {
  populateDistribution,
  populateDistributionNormalized,
  upsertAutomaticAirdropsForPhase
} from '@/api/distributions/api.distributions.service';
import * as emma from '@/api/subscriptions/api.subscriptions.allowlist';
import { MEMES_CONTRACT, MINTING_CLAIMS_TABLE } from '@/constants';
import { DropForgeJobEntity } from '@/entities/IDropForgeLaunch';
import * as ethereum from '@/ethereum-rpc/ethereum-rpc-provider';
import { buildMintingClaimRowFromDrop } from '@/minting-claims/minting-claim-from-drop.builder';
import { mintingClaimsDb } from '@/minting-claims/minting-claims.db';
import { NETWORK_MUSEUM_ALLOCATION } from '@/minting-claims/museum.test-fixtures';
import { loggedPreparationWrite } from '@/mint-log/mint-log-preparation';
import { mintCard } from '@/mint-log/mint-log-parts';
import type { MintLogKind } from '@/mint-log/mint-log.types';
import type { RequestContext } from '@/request.context';
import { describeWithSeed } from '@/tests/_setup/seed';
import { chainDaySeed } from '@/tests/fixtures/chain-tdh.fixture';
import { sqlExecutor } from '@/sql-executor';
import { airdropAttempts } from './drop-forge.airdrops.repository';
import { clearDropForgeTestTables } from './drop-forge.db-test-fixtures';
import { dropForgeJobsRepository } from './drop-forge.jobs.repository';
import { dropForgePreparationRepository } from './drop-forge.preparation.repository';
import { launchId } from './drop-forge.repository';
import { createProcess, processStep } from './drop-forge.workflow';

const claim = 595;
const contract = MEMES_CONTRACT.toLowerCase();
const museum = NETWORK_MUSEUM_ALLOCATION.address.toLowerCase();
const newMuseum = '0x' + '77'.repeat(20);
const phaseOutput = {
  allowlists: [{ wallet: '0x' + '11'.repeat(20), amount: 1 }],
  airdrops: [],
  airdrops_unconsolidated: []
};
const museumRows = () =>
  fetchDistributionPhaseAirdrops(contract, claim, museumPhase);

function mockEns() {
  const resolveName = jest.fn();
  jest
    .spyOn(ethereum, 'getEthereumRpcProvider')
    .mockReturnValue({ resolveName } as unknown as JsonRpcProvider);
  return resolveName;
}

function manualWrite(
  kind: MintLogKind,
  write: (ctx: RequestContext) => Promise<void>
) {
  return loggedPreparationWrite({
    spec: {
      kind,
      card: mintCard(contract, claim),
      actor: { type: 'service', wallet: null, authority: 'test' },
      intent: { route: 'EMMA manual', params: {}, body: null }
    },
    contract,
    claim,
    write,
    start: 'MANUAL'
  });
}

describeWithSeed('Network Museum EMMA preparation', chainDaySeed, () => {
  beforeEach(async () => {
    await clearDropForgeTestTables();
    process.env.JWT_SECRET = 'emma-preparation-test-secret';
    await sqlExecutor.executeNativeQueriesInTransaction((connection) =>
      mintingClaimsDb.createMintingClaim(
        [
          buildMintingClaimRowFromDrop(
            'museum-emma',
            contract,
            claim,
            [],
            [],
            18
          )
        ],
        { connection }
      )
    );
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    delete process.env.JWT_SECRET;
    await clearDropForgeTestTables();
    await emma.resetAllowlist(contract, claim);
    await sqlExecutor.execute(
      `DELETE FROM ${MINTING_CLAIMS_TABLE} WHERE contract = :contract AND claim_id = :claim`,
      { contract, claim }
    );
    jest.restoreAllMocks();
  });

  it('persists slices, replays the locked split and resets without duplicating a payer', async () => {
    const wallet = phaseOutput.allowlists[0].wallet;
    const destination = newMuseum;
    const params = { contract, claim, wallet, destination };
    await sqlExecutor.execute(
      `INSERT INTO ${SUBSCRIPTIONS_NFTS_FINAL_TABLE}
      (consolidation_key,contract,token_id,subscribed_count,airdrop_address,balance,subscribed_at)
      VALUES (:wallet,:contract,:claim,5,:destination,1,'2026-10-01T12:00:00.000Z')`,
      params
    );
    const run = (phase: string, n: number) =>
      prepareDistributionPhase(
        contract,
        claim,
        'review',
        phase,
        '',
        {},
        {
          name: phase,
          rows: n
            ? [
                {
                  id: 'id',
                  wallet,
                  amount: n,
                  phaseId: phase,
                  allowlistId: 'review',
                  phaseComponentId: 'component'
                }
              ]
            : []
        }
      );
    try {
      await expect(run('Phase 1', 1)).rejects.toThrow('in order');
      const first = await run('Phase 0', 2);
      expect(first).not.toHaveProperty('queue');
      expect(await run('Phase 0', 2)).toEqual(first);
      await expect(run('Phase 0', 3)).rejects.toThrow('changed');
      await run('Phase 1', 1);
      await run('Phase 2', 0);
      await run('public', 0);
      expect(await fetchRankedFinalSubscriptions(contract, claim, {})).toEqual([
        { phase: 'Phase 0', wallet: destination, amount: 2 },
        { phase: 'Phase 1', wallet: destination, amount: 1 },
        { phase: 'Public', wallet: destination, amount: 2 }
      ]);
      expect(
        await fetchFinalSubscriptionsByPhase(contract, claim, 'Public')
      ).toEqual([{ wallet: destination, amount: 2 }]);
      const pub = (await fetchMintingAirdrops(claim, contract)).filter((r) =>
        r.phase.startsWith('Public')
      );
      expect(pub).toHaveLength(1);
      expect(Number(pub[0].total)).toBe(2);
      expect(
        await sqlExecutor.execute(
          `SELECT phase,subscribed_count,redeemed_count FROM ${SUBSCRIPTIONS_NFTS_FINAL_TABLE} WHERE contract=:contract AND token_id=:claim`,
          params
        )
      ).toEqual([{ phase: 'Phase 0', subscribed_count: 5, redeemed_count: 0 }]);
      await emma.resetAllowlist(contract, claim);
      expect(await fetchRankedFinalSubscriptions(contract, claim, {})).toEqual(
        []
      );
      expect(await run('Phase 0', 2)).toEqual(first);
    } finally {
      await sqlExecutor.execute(
        `DELETE FROM ${SUBSCRIPTIONS_NFTS_FINAL_TABLE} WHERE contract=:contract AND token_id=:claim AND consolidation_key=:wallet`,
        params
      );
    }
  });

  it('rejects a stale destination before writing phases and saves one Safe copy after reset', async () => {
    const resolveName = mockEns();
    await sqlExecutor.executeNativeQueriesInTransaction((connection) =>
      upsertAutomaticAirdropsForPhase(
        contract,
        claim,
        museumPhase,
        [{ address: newMuseum, count: 1 }],
        connection
      )
    );
    jest.spyOn(emma, 'validateDistribution').mockResolvedValue({
      valid: true,
      statusText: 'OK',
      allowlist_id: 'plan'
    });
    jest.spyOn(emma, 'fetchDistributionPhases').mockResolvedValue([
      { id: 'zero', name: 'Phase 0' },
      { id: 'one', name: 'Phase 1' },
      { id: 'two', name: 'Phase 2' }
    ]);
    jest
      .spyOn(emma, 'fetchPhaseResults')
      .mockImplementation(async (_auth, plan, phaseId) => [
        {
          id: phaseId,
          wallet:
            '0x' +
            String(['zero', 'one', 'two'].indexOf(phaseId) + 1).repeat(40),
          amount: 1,
          phaseId,
          allowlistId: plan,
          phaseComponentId: 'component'
        }
      ]);
    const split = jest.spyOn(emma, 'prepareSubscriptionQueue');
    const start = () =>
      createProcess(
        Object.assign(new DropForgeJobEntity(), {
          id: randomUUID(),
          contract,
          claim_id: claim,
          kind: 'PROCESS_ALL',
          plan_id: 'plan',
          phase_id: null,
          phase_ids: ['zero', 'one', 'two'],
          updated_at: Date.now()
        }),
        {},
        'Bearer operator-token'
      );
    const run = (id: string) =>
      dropForgeJobsRepository.processOne(
        (job, ctx) => processStep(job, 'auth', ctx),
        {},
        id
      );
    const failed = await start();
    await run(failed.id);
    await expect(
      dropForgeJobsRepository.find(failed.id, {})
    ).resolves.toMatchObject({
      status: 'FAILED',
      step: 0,
      error: expect.stringContaining('Expected one Network Museum')
    });
    expect(split).not.toHaveBeenCalled();
    await expect(museumRows()).resolves.toEqual([
      { wallet: newMuseum, amount: 1 }
    ]);
    await emma.resetAllowlist(contract, claim);

    const retry = await start();
    for (let step = 0; step < 5; step++) await run(retry.id);
    await expect(
      dropForgeJobsRepository.find(retry.id, {})
    ).resolves.toMatchObject({
      status: 'COMPLETED'
    });
    await expect(museumRows()).resolves.toEqual([
      { wallet: museum, amount: 1 }
    ]);
    expect(resolveName).not.toHaveBeenCalled();
  });

  it('rolls back a failed manual write and restores the same Safe after reset without ENS', async () => {
    const resolveName = mockEns().mockResolvedValue(newMuseum);
    const phase = jest.fn((ctx: RequestContext) =>
      populateDistribution(contract, claim, 'Phase 0', phaseOutput, ctx)
    );
    await expect(
      manualWrite('dist.phase', async () => {
        throw new Error('phase write failed');
      })
    ).rejects.toThrow('phase write failed');
    await expect(museumRows()).resolves.toEqual([]);
    await expect(
      dropForgePreparationRepository.readMode(contract, claim)
    ).resolves.toBe('UNSTARTED');

    await manualWrite('dist.phase', phase);
    const finalize = (ctx: RequestContext) =>
      populateDistributionNormalized(contract, claim, ctx);
    await manualWrite('dist.normalize', finalize);
    await expect(museumRows()).resolves.toEqual([
      { wallet: museum, amount: 1 }
    ]);
    expect(resolveName).not.toHaveBeenCalled();

    await emma.resetAllowlist(contract, claim);
    await expect(museumRows()).resolves.toEqual([]);
    // Finalize may be the first action in the manual fallback.
    await manualWrite('dist.normalize', finalize);
    await expect(museumRows()).resolves.toEqual([
      { wallet: museum, amount: 1 }
    ]);
    expect(resolveName).not.toHaveBeenCalled();
  });

  it('preserves the Museum recipient when a manual-only send is reserved', async () => {
    await manualWrite('dist.phase', (ctx) =>
      populateDistribution(contract, claim, 'Phase 0', phaseOutput, ctx)
    );
    await sqlExecutor.executeNativeQueriesInTransaction((connection) =>
      airdropAttempts.insert(
        launchId(1, contract, claim),
        1,
        {
          id: randomUUID(),
          wallet: phaseOutput.allowlists[0].wallet,
          nonce: 0,
          batches: [
            {
              action: 'NETWORK_MUSEUM_AIRDROP',
              recipients: [{ wallet: museum, amount: 1 }]
            }
          ]
        },
        { connection }
      )
    );
    await expect(emma.resetAllowlist(contract, claim)).rejects.toThrow(
      'The Network Museum allocation cannot be reset'
    );
    await expect(museumRows()).resolves.toEqual([
      { wallet: museum, amount: 1 }
    ]);
  });
});
