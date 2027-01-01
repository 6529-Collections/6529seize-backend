import {
  MINT_LOG_CARD_HEADS_TABLE,
  MINT_LOG_HEAD_TABLE,
  TRANSACTIONS_PROCESSED_DISTRIBUTION_BLOCKS_TABLE
} from '@/constants';
import { AREA_MANIFESTS } from '@/rebuild/manifests';
import { mintManifest } from '@/rebuild/manifests/mint.manifest';
import { mintRebuiltTables } from './mint-log-rebuild.run';

describe('the mint area in the rebuild check', () => {
  it("gives the planned mint.chain the log's minting tables and the cursor, and leaves the log's heads EXEMPT", () => {
    // The mint log is off in production: its rebuild runs in no manifest.
    // The minting tables it rebuilt go to mint.chain, planned, which will
    // rebuild them from the 6529 chain; its two heads are EXEMPT.
    const heads = [MINT_LOG_HEAD_TABLE, MINT_LOG_CARD_HEADS_TABLE];
    const step = mintManifest.rebuilders.find((it) => it.id === 'mint.chain');
    expect(step?.origin).toBe('planned');
    expect([...(step?.writes ?? [])].sort()).toEqual(
      [
        ...mintRebuiltTables().filter((table) => !heads.includes(table)),
        TRANSACTIONS_PROCESSED_DISTRIBUTION_BLOCKS_TABLE
      ].sort()
    );
    for (const table of heads) {
      expect(mintManifest.tables[table]?.class).toBe('EXEMPT');
    }
  });

  it('runs with the mint log off: no area turns it or FEATURE_REMEMES_KEEP_ADDED on', () => {
    // Production runs with the mint log off. Each step gets its own area's
    // flags and the probe API gets all of them, so a log flag in any area
    // would log that area's minting writes and turn the log on in the API.
    const set = AREA_MANIFESTS.flatMap((manifest) =>
      Object.keys(manifest.flags)
        .filter(
          (flag) =>
            flag.startsWith('FEATURE_MINT_LOG_') ||
            flag === 'FEATURE_REMEMES_KEEP_ADDED'
        )
        .map((flag) => `${manifest.area}: ${flag}`)
    );
    expect(set).toEqual([]);
  });
});
