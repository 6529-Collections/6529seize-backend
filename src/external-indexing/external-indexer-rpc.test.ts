import { ExternalIndexerRpc } from '@/external-indexing/external-indexer-rpc';
import { expectOffchainLookupRefused } from '@/tests/fixtures/offchain-lookup.fixture';

describe('ExternalIndexerRpc', () => {
  const original = process.env.NFT_INDEXER_RPC;
  beforeEach(() => {
    process.env.NFT_INDEXER_RPC = 'https://indexer.example.test';
  });
  afterEach(() => {
    if (original === undefined) delete process.env.NFT_INDEXER_RPC;
    else process.env.NFT_INDEXER_RPC = original;
  });

  it('never follows off-chain lookups from indexed contracts', async () => {
    const rpc = new ExternalIndexerRpc();
    const provider = rpc.provider;
    try {
      expect(provider.disableCcipRead).toBe(true);
      expect(rpc.provider).toBe(provider);
      await expectOffchainLookupRefused(provider);
    } finally {
      provider.destroy();
    }
  });
});
