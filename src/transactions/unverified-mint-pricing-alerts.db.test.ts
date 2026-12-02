import { UNVERIFIED_MINT_PRICING_ALERTS_TABLE } from '@/constants';
import { sqlExecutor } from '@/sql-executor';
import { TransactionsDiscoveryDb } from './transactions.discovery.db';

const CONTRACT = '0x' + '11'.repeat(20);
const B = '0x' + 'bb'.repeat(32);
const C = '0x' + 'cc'.repeat(32);

describe('durable unverified mint pricing alert claims', () => {
  const db = new TransactionsDiscoveryDb(() => sqlExecutor);

  beforeEach(async () => {
    await sqlExecutor.execute(
      `DELETE FROM ${UNVERIFIED_MINT_PRICING_ALERTS_TABLE} WHERE contract = :contract`,
      { contract: CONTRACT }
    );
  });

  it('releases the hash if alert posting rolls back, then claims it only once', async () => {
    await expect(
      sqlExecutor.executeNativeQueriesInTransaction(async (connection) => {
        const claimed = await db.claimUnverifiedMintPricingAlerts(
          1,
          CONTRACT,
          [B],
          'failed-drop',
          { connection }
        );
        expect(claimed).toEqual(new Set([B]));
        throw new Error('notification insert failed');
      })
    ).rejects.toThrow('notification insert failed');

    const claim = (hashes: string[], dropId: string) =>
      sqlExecutor.executeNativeQueriesInTransaction((connection) =>
        db.claimUnverifiedMintPricingAlerts(1, CONTRACT, hashes, dropId, {
          connection
        })
      );
    expect(await claim([B], 'live-drop')).toEqual(new Set([B]));
    expect(await claim([B], 'replay-drop')).toEqual(new Set());
    expect(await claim([B, C], 'finalized-drop')).toEqual(new Set([C]));
  });

  it('grants the same hash to only one concurrent transaction', async () => {
    const claim = (dropId: string) =>
      sqlExecutor.executeNativeQueriesInTransaction((connection) =>
        db.claimUnverifiedMintPricingAlerts(1, CONTRACT, [B], dropId, {
          connection
        })
      );
    const racingClaims = await Promise.all([
      claim('live-drop'),
      claim('finalized-drop')
    ]);
    expect(racingClaims.flatMap((hashes) => Array.from(hashes))).toEqual([B]);
  });
});
