import { DISTRIBUTION_NORMALIZED_TABLE, MEMES_CONTRACT } from '@/constants';
import { describeWithSeed } from '@/tests/_setup/seed';
import { fetchDistributions } from '@/api/distributions/api.distributions.db';

const contract = MEMES_CONTRACT.toLowerCase();
const mixedCaseWallet = '0xAbCdEf0000000000000000000000000000000001';
const lowerCaseWallet = '0x0000000000000000000000000000000000000002';
const otherWallet = '0x0000000000000000000000000000000000000003';

function aDistribution(cardId: number, wallet: string, mintDate: string) {
  return {
    card_id: cardId,
    contract,
    wallet,
    wallet_display: wallet,
    card_name: `Card ${cardId}`,
    mint_date: mintDate,
    airdrops: 0,
    total_spots: 1,
    total_count: 1,
    minted: 0,
    allowlist: [],
    phases: ['Phase 1']
  };
}

describeWithSeed(
  'fetchDistributions wallet filter',
  {
    table: DISTRIBUTION_NORMALIZED_TABLE,
    rows: [
      aDistribution(1, mixedCaseWallet, '2026-01-01 00:00:00'),
      aDistribution(2, mixedCaseWallet, '2026-01-02 00:00:00'),
      aDistribution(2, lowerCaseWallet, '2026-01-02 00:00:00'),
      aDistribution(3, otherWallet, '2026-01-03 00:00:00')
    ]
  },
  () => {
    function fetchByWallets(wallets: string) {
      return fetchDistributions(
        {
          search: undefined,
          cards: undefined,
          contracts: undefined,
          wallets,
          phases: undefined,
          minted: undefined
        },
        10,
        1
      );
    }

    it('matches a wallet stored in mixed case', async () => {
      const result = await fetchByWallets(mixedCaseWallet.toLowerCase());

      expect(result.count).toBe(2);
      expect(result.data.map((row) => row.card_id)).toEqual([2, 1]);
      expect(result.data.every((row) => row.wallet === mixedCaseWallet)).toBe(
        true
      );
    });

    it('matches wallets given in any case and leaves others out', async () => {
      const upperCaseHex = (wallet: string) =>
        `0x${wallet.slice(2).toUpperCase()}`;
      const result = await fetchByWallets(
        `${upperCaseHex(mixedCaseWallet)},${upperCaseHex(lowerCaseWallet)}`
      );

      expect(result.count).toBe(3);
      expect(result.data.map((row) => row.wallet)).not.toContain(otherWallet);
    });
  }
);
