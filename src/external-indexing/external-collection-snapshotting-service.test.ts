import type { ExternalIndexerRpc } from '@/external-indexing/external-indexer-rpc';
import type { ExternalIndexingRepository } from '@/external-indexing/external-indexing.repository';
import { ExternalCollectionSnapshottingService } from '@/external-indexing/external-collection-snapshotting.service';

const CRYPTOPUNKS = '0xb47e3cd837ddf8e4c57f05d70ab865de6e193bbb';
const ENV = {
  NFT_INDEXER_REORG_DEPTH_BLOCKS: '5',
  PUNKS_SUPPLY: '1'
};

describe('ExternalCollectionSnapshottingService failures', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const [name, value] of Object.entries(ENV)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
  });
  afterEach(() => {
    for (const name of Object.keys(ENV)) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it('stores provider failures without provider credentials', async () => {
    const secret = 'PlantedIndexerKey0123456789abcdef';
    const failure = new Error(
      `server response 401 Unauthorized (info={ "requestUrl": "https://eth-mainnet.g.alchemy.com/v2/${secret}" })`
    );
    const rpc = {
      provider: {
        getBlockNumber: jest.fn().mockResolvedValue(1000),
        getBlock: jest.fn().mockRejectedValue(failure)
      }
    } as unknown as ExternalIndexerRpc;
    const failSnapshotAndUnlockWithMessage = jest
      .fn()
      .mockResolvedValue(undefined);
    const repository = {
      failSnapshotAndUnlockWithMessage
    } as unknown as ExternalIndexingRepository;
    const service = new ExternalCollectionSnapshottingService(repository, rpc);

    await expect(
      service.snapshot({
        type: 'SnapshotCollection',
        chain: 1,
        contract: CRYPTOPUNKS,
        lockOwner: 'snapshot-test'
      })
    ).rejects.toBe(failure);

    expect(failSnapshotAndUnlockWithMessage).toHaveBeenCalledTimes(1);
    const [{ error_message }] = failSnapshotAndUnlockWithMessage.mock.calls[0];
    expect(error_message).not.toContain(secret);
    expect(error_message).toContain(
      'server response 401 Unauthorized (info={ "requestUrl": "https://eth-mainnet.g.alchemy.com/v2/[redacted]" })'
    );
  });
});
