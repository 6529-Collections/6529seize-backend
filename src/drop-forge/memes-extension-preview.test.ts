import { MEMES_CONTRACT } from '@/constants';
import { syntheticRelease, wallet } from './memes-extension-fixture';
import { previewExtension } from './memes-extension-preview';
import {
  deliveryQueue,
  reconcileSubscriptions
} from './memes-extension-reconciliation';

const mockSource = jest.fn();
const mockFinal = jest.fn();
const mockPrepared = jest.fn();
const mockConnection = {};
jest.mock('@/sql-executor', () => ({
  sqlExecutor: {
    executeNativeQueriesInTransaction: (run: (connection: object) => unknown) =>
      run(mockConnection)
  }
}));
jest.mock('./drop-forge.repository', () => ({
  dropForgeRepository: {
    source: (...args: unknown[]) => mockSource(...args),
    assertPrepared: (...args: unknown[]) => mockPrepared(...args)
  }
}));
jest.mock('@/api/subscriptions/api.subscriptions.db', () => ({
  fetchAllNftFinalSubscriptionsForContractAndToken: (...args: unknown[]) =>
    mockFinal(...args)
}));

it('reads one prepared snapshot and stops on identity, approval or reservation drift', async () => {
  const { source, config, final } = syntheticRelease();
  mockSource.mockResolvedValue(source);
  mockFinal.mockResolvedValue(final);
  const deployment = { ...config, chainId: 1, core: MEMES_CONTRACT };
  const now = 1700000000;
  const preview = () => previewExtension(config, deployment, now, now);
  const plan = await preview();
  expect(mockSource).toHaveBeenCalledWith(MEMES_CONTRACT.toLowerCase(), 592, {
    connection: mockConnection
  });
  expect(mockFinal).toHaveBeenCalledWith(
    MEMES_CONTRACT.toLowerCase(),
    592,
    undefined,
    { connection: mockConnection }
  );
  expect(mockPrepared).toHaveBeenCalledWith(
    expect.objectContaining({ phases: plan.prepared }),
    source.rows,
    { connection: mockConnection }
  );
  const ledger = reconcileSubscriptions(plan, [], new Map(), wallet(44));
  const phases = new Map(
    plan.deliveries.map((d) => [
      d.phase,
      {
        subject: d.subject,
        approved: true,
        remaining: d.manifest.copies,
        delivered: d.batches.map(() => false)
      }
    ])
  );
  const state = {
    now,
    paused: false,
    settled: false,
    hash: plan.hash,
    reserved: 106,
    phases
  };
  const queue = () => deliveryQueue(plan, ledger, state, plan.funding);
  expect(queue()).toHaveLength(5);
  expect(() =>
    deliveryQueue(plan, ledger, state, plan.funding - BigInt(1))
  ).toThrow('Treasury');
  phases.get(0)!.approved = false;
  expect(queue).toThrow('approval');
  phases.get(0)!.approved = true;
  phases.get(0)!.delivered[0] = true;
  expect(queue).toThrow('bitmap');
  phases.get(0)!.delivered[0] = false;
  state.paused = true;
  expect(queue).toThrow('unavailable');
  state.paused = false;
  state.now = plan.release.phases[3].end + 7 * 86400;
  expect(queue).toThrow('deadline');
  final[1].consolidation_key = 'another-account';
  const changed = await preview();
  expect(changed.hash).toEqual(plan.hash);
  expect(changed.reviewId).not.toEqual(plan.reviewId);
  mockPrepared.mockRejectedValueOnce(new Error('Finalize first'));
  await expect(preview()).rejects.toThrow('Finalize first');
  deployment.network = wallet(77);
  await expect(preview()).rejects.toThrow('Deployment');
});
