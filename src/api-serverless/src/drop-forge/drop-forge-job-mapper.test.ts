import { mapJob } from '@/api/drop-forge/drop-forge.handlers';

const KEY = 'PlantedDropForgeKey0123456789abc';

function job(error: string | null) {
  return {
    id: 'job-1',
    contract: '0x0000000000000000000000000000000000000001',
    claim_id: 1,
    kind: 'PREPARE',
    phase_ids: null,
    step: 0,
    status: 'FAILED',
    error,
    updated_at: 1
  };
}

describe('mapJob', () => {
  it('redacts provider credentials from a stored job error', () => {
    expect(
      mapJob(job(`rpc failed: https://eth-mainnet.g.alchemy.com/v2/${KEY}`))
        .error
    ).toBe('rpc failed: https://eth-mainnet.g.alchemy.com/v2/[redacted]');
    expect(mapJob(job(null)).error).toBeNull();
  });
});
