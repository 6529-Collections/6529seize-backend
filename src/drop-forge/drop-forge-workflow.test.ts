import { DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM } from '@/airdrop-phases';
import { NETWORK_MUSEUM_ALLOCATION } from '@/minting-claims/memes-airdrop-policy';
import * as emma from '@/api/subscriptions/api.subscriptions.allowlist';
import * as preparation from '@/drop-forge/drop-forge.preparation';
import {
  assertCompletedProcessUnchanged,
  processStep
} from '@/drop-forge/drop-forge.workflow';
import { dropForgeJobsRepository } from '@/drop-forge/drop-forge.jobs.repository';
import { DropForgeJobEntity } from '@/entities/IDropForgeLaunch';

jest.mock('@/api/subscriptions/api.subscriptions.allowlist');
jest.mock('@/drop-forge/drop-forge.preparation');

jest.mock('@/drop-forge/drop-forge.jobs.repository', () => ({
  dropForgeJobsRepository: { latest: jest.fn() }
}));

const job = Object.assign(new DropForgeJobEntity(), {
  contract: 'contract',
  claim_id: 1,
  plan_id: 'plan',
  phase_ids: ['zero', 'one', 'two'],
  step: 0
});
const phases = [
  { id: 'two', name: '2' },
  { id: 'zero', name: ' p0 ' },
  { id: 'one', name: 'PHASE1' }
];

beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(emma.validateDistribution)
    .mockResolvedValue({ valid: true, allowlist_id: 'plan' });
  jest.mocked(emma.fetchPhaseResults).mockResolvedValue([]);
  jest.mocked(preparation.prepareDistributionPhase).mockResolvedValue({
    phase: 'Phase 0',
    airdrops: [],
    airdrops_unconsolidated: [],
    allowlists: []
  });
});

it('captures mixed phase aliases in phase order, including empty phases', async () => {
  jest.mocked(emma.fetchDistributionPhases).mockResolvedValue(phases);
  const result = await processStep(job, 'auth', {});
  expect(result.inputs).toEqual({
    zero: { name: ' p0 ', rows: [] },
    one: { name: 'PHASE1', rows: [] },
    two: { name: '2', rows: [] }
  });
  expect(preparation.prepareDistributionPhase).toHaveBeenCalledWith(
    'contract',
    1,
    'plan',
    'zero',
    'auth',
    {},
    { name: ' p0 ', rows: [] }
  );
});

it.each([
  { name: 'missing', plan: phases.slice(1), message: 'Missing Phase 2' },
  {
    name: 'duplicate',
    plan: [...phases, { id: 'duplicate', name: '1' }],
    message: 'Multiple phases match Phase 1'
  }
])(
  'rejects a $name phase before retrieving results or preparing a phase',
  async ({ plan, message }) => {
    jest.mocked(emma.fetchDistributionPhases).mockResolvedValue(plan);
    await expect(processStep(job, 'auth', {})).rejects.toThrow(message);
    expect(emma.fetchPhaseResults).not.toHaveBeenCalled();
    expect(preparation.prepareDistributionPhase).not.toHaveBeenCalled();
  }
);

describe('checking a completed EMMA distribution at Launch', () => {
  const wallet = '0x00000000000000000000000000000000000000aa';
  const museum = '0x0000000000000000000000000000000000000022';
  const phaseRow = {
    phase: 'Phase 0',
    wallet,
    count: 3,
    count_airdrop: 1,
    count_allowlist: 2
  };
  const reserveRow = {
    phase: 'Airdrop - Team',
    wallet: museum,
    count: 33,
    count_airdrop: 33,
    count_allowlist: 0
  };
  const secondPhaseRow = { ...phaseRow, phase: 'Phase 1' };

  beforeEach(() => {
    jest.mocked(dropForgeJobsRepository.latest).mockResolvedValue(
      Object.assign(new DropForgeJobEntity(), {
        status: 'COMPLETED',
        result: JSON.stringify({
          distribution_hash: 'legacy checksum covering every distribution row',
          lists: Object.fromEntries(
            ['Phase 0', 'Phase 1', 'Phase 2', 'Public'].map((phase) => {
              const hasAllocation =
                phase === phaseRow.phase || phase === secondPhaseRow.phase;
              return [
                phase,
                {
                  phase,
                  airdrops: hasAllocation ? [{ wallet, amount: 1 }] : [],
                  allowlists: hasAllocation ? [{ wallet, amount: 2 }] : []
                }
              ];
            })
          )
        })
      })
    );
  });

  it('accepts a Museum reserve added after a completed background job', async () => {
    await expect(
      assertCompletedProcessUnchanged(
        'contract',
        582,
        [reserveRow, phaseRow, secondPhaseRow],
        {}
      )
    ).resolves.toBeUndefined();
  });

  it('keeps the fixed Network Museum allocation outside EMMA subscription checkpoints', async () => {
    const networkMuseum = {
      ...reserveRow,
      phase: DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM,
      wallet: NETWORK_MUSEUM_ALLOCATION.address,
      count: 1,
      count_airdrop: 1
    };
    await expect(
      assertCompletedProcessUnchanged(
        'contract',
        595,
        [networkMuseum, phaseRow, secondPhaseRow],
        {}
      )
    ).resolves.toBeUndefined();
  });

  it.each([
    { ...phaseRow, wallet: museum },
    { ...phaseRow, count_airdrop: 2, count_allowlist: 1 },
    { ...phaseRow, count: 4 }
  ])('rejects a changed EMMA row %#', async (changed) => {
    await expect(
      assertCompletedProcessUnchanged(
        'contract',
        582,
        [reserveRow, changed, secondPhaseRow],
        {}
      )
    ).rejects.toThrow('EMMA phase allocations changed');
  });

  it('rejects a case-variant duplicate that masks a missing phase allocation', async () => {
    const duplicate = {
      ...phaseRow,
      wallet: `0x${wallet.slice(2).toUpperCase()}`
    };
    await expect(
      assertCompletedProcessUnchanged(
        'contract',
        582,
        [reserveRow, phaseRow, duplicate],
        {}
      )
    ).rejects.toThrow('EMMA phase allocations changed');
  });
});
