import {
  CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE,
  MEMES_CONTRACT,
  MEMES_SEASONS_TABLE,
  NFT_OWNERS_CONSOLIDATION_TABLE,
  NFT_OWNERS_SYNC_STATE_TABLE,
  NULL_ADDRESS,
  TRANSACTIONS_TABLE,
  TRANSFER_RECONCILIATIONS_TABLE
} from '@/constants';
import { DbPoolName } from '@/db-query.options';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import {
  fetchDailySubscriptionEligibilityBasis,
  fetchSubscriptionEligibilityForecast,
  fetchSubscriptionEligibilityForKeys
} from './subscription-eligibility.db';

const season = (id: number, start: number, end: number) => ({
  id,
  start_index: start,
  end_index: end,
  count: end - start + 1,
  name: `S${id}`,
  display: `S${id}`,
  boost: 1
});

const holdings = (key: string, balances: number[]) =>
  balances.map((balance, index) => ({
    consolidation_key: key,
    contract: MEMES_CONTRACT,
    token_id: 101 + index,
    balance
  }));

const time = '2027-01-06 15:00:00';
const mint = (tokenId: number, block: number, recipient: string) => ({
  transaction: `mint-card-${tokenId}`,
  block,
  created_at: time,
  transaction_date: time,
  from_address: NULL_ADDRESS,
  to_address: recipient,
  contract: MEMES_CONTRACT,
  token_id: tokenId,
  token_count: 8,
  value: 0,
  primary_proceeds: 0,
  royalties: 0,
  gas_gwei: 0,
  gas_price: 0,
  gas_price_gwei: 0,
  gas: 0
});

describeWithSeed(
  'subscription rollover against indexed holdings',
  [
    { table: MEMES_SEASONS_TABLE, rows: [season(16, 61, 100)] },
    {
      table: CONSOLIDATED_OWNERS_BALANCES_MEMES_TABLE,
      rows: [
        {
          consolidation_key: 'regular',
          season: 16,
          balance: 480,
          unique: 40,
          sets: 12
        },
        // The cached total still covers the first two cards when card 3 is indexed.
        {
          consolidation_key: 'regular',
          season: 17,
          balance: 24,
          unique: 2,
          sets: 12
        },
        {
          consolidation_key: 'buyer',
          season: 17,
          balance: 100,
          unique: 1,
          sets: 100
        }
      ]
    },
    {
      table: NFT_OWNERS_CONSOLIDATION_TABLE,
      rows: [
        ...holdings('regular', [12, 12, 8]),
        ...holdings('buyer', [100]),
        ...holdings('missing-middle', [12, 0, 12]).filter(
          (row) => row.balance > 0
        )
      ]
    },
    {
      table: TRANSACTIONS_TABLE,
      rows: [
        mint(100, 90, 'wallet-0'),
        mint(102, 200, 'wallet-2'),
        mint(103, 300, 'wallet-3')
      ]
    },
    {
      table: NFT_OWNERS_SYNC_STATE_TABLE,
      rows: [{ id: 1, block_reference: 299 }]
    }
  ],
  () => {
    it('matches small and bulk holdings reads without including other owners', async () => {
      const read = (keys: string[]) =>
        fetchSubscriptionEligibilityForKeys(
          keys,
          { forcePool: DbPoolName.WRITE },
          { seasonId: 17, openingCards: { first: 101, last: 103, count: 3 } }
        );
      const members = ['regular', 'missing-middle'];
      const small = await read(members);
      expect(small).toEqual(
        new Map([
          ['regular', 8],
          ['missing-middle', 1]
        ])
      );
      const others = Array.from(
        { length: 5001 },
        (_, index) => `account-${index}`
      );
      const bulk = await read([...others, ...members]);
      expect(bulk.size).toBe(others.length + members.length);
      expect(bulk.get('regular')).toBe(8);
      expect(bulk.get('missing-middle')).toBe(1);
      expect((await read(others)).has('regular')).toBe(false);
    });

    it('updates the projected current-season count with purchases and newly indexed cards', async () => {
      await sqlExecutor.bulkInsert(
        MEMES_SEASONS_TABLE,
        [season(17, 101, 101)],
        Object.keys(season(17, 101, 101))
      );
      const forecast = () => fetchSubscriptionEligibilityForecast('regular');
      await expect(forecast()).resolves.toMatchObject({
        nextEligibility: 12,
        rollover: { currentSeasonEligibility: null }
      });

      const openingMint = mint(101, 100, 'wallet-1');
      await sqlExecutor.bulkInsert(
        TRANSACTIONS_TABLE,
        [openingMint],
        Object.keys(openingMint)
      );
      await sqlExecutor.execute(
        `UPDATE ${NFT_OWNERS_CONSOLIDATION_TABLE} SET balance = 5
         WHERE consolidation_key = 'regular' AND token_id = 101`
      );
      await expect(forecast()).resolves.toMatchObject({
        nextEligibility: 12,
        rollover: { nextCardPosition: 2, currentSeasonEligibility: 5 }
      });
      await sqlExecutor.execute(
        `UPDATE ${NFT_OWNERS_CONSOLIDATION_TABLE} SET balance = 7
         WHERE consolidation_key = 'regular' AND token_id = 101`
      );
      await expect(forecast()).resolves.toMatchObject({
        rollover: { nextCardPosition: 2, currentSeasonEligibility: 7 }
      });
      await sqlExecutor.execute(
        `UPDATE ${MEMES_SEASONS_TABLE} SET end_index = 102, \`count\` = 2 WHERE id = 17`
      );
      await sqlExecutor.execute(
        `UPDATE ${NFT_OWNERS_CONSOLIDATION_TABLE} SET balance = 4
         WHERE consolidation_key = 'regular' AND token_id = 102`
      );
      await expect(forecast()).resolves.toMatchObject({
        nextEligibility: 12,
        rollover: { nextCardPosition: 3, currentSeasonEligibility: 4 }
      });
    });

    it('uses 12 throughout the opening and only counts a complete new set for card 4', async () => {
      const eligibilityFor = async (target: number) => {
        const basis = await fetchDailySubscriptionEligibilityBasis(target);
        return fetchSubscriptionEligibilityForKeys(
          ['regular', 'buyer', 'missing-middle'],
          { forcePool: DbPoolName.WRITE },
          basis
        );
      };
      const oldSeason = new Map([
        ['regular', 12],
        ['buyer', 1],
        ['missing-middle', 1]
      ]);
      expect(await eligibilityFor(101)).toEqual(oldSeason);

      await sqlExecutor.execute(
        `INSERT INTO ${MEMES_SEASONS_TABLE} (id, start_index, end_index, \`count\`, name, display, boost)
         VALUES (17, 101, 101, 1, 'S17', 'S17', 1)`
      );
      expect(await eligibilityFor(102)).toEqual(oldSeason);
      await sqlExecutor.execute(
        `UPDATE ${MEMES_SEASONS_TABLE} SET end_index = 102, \`count\` = 2 WHERE id = 17`
      );
      expect(await eligibilityFor(103)).toEqual(oldSeason);
      await expect(eligibilityFor(104)).rejects.toThrow(
        'season index is not ready'
      );

      await sqlExecutor.execute(
        `UPDATE ${MEMES_SEASONS_TABLE} SET end_index = 103, \`count\` = 3 WHERE id = 17`
      );
      const initialization = {
        ...mint(101, 305, 'wallet-1'),
        transaction: 'initialize-card-101',
        token_count: 0
      };
      await sqlExecutor.bulkInsert(
        TRANSACTIONS_TABLE,
        [initialization],
        Object.keys(initialization)
      );
      await sqlExecutor.execute(
        `UPDATE ${NFT_OWNERS_SYNC_STATE_TABLE} SET block_reference = 305 WHERE id = 1`
      );
      await expect(eligibilityFor(104)).rejects.toThrow(
        'indexed opening cards 2/3'
      );
      const earlierCardMint = mint(101, 310, 'wallet-1');
      await sqlExecutor.bulkInsert(
        TRANSACTIONS_TABLE,
        [earlierCardMint],
        Object.keys(earlierCardMint)
      );
      await sqlExecutor.execute(
        `UPDATE ${NFT_OWNERS_SYNC_STATE_TABLE} SET block_reference = 300 WHERE id = 1`
      );
      await expect(eligibilityFor(104)).rejects.toThrow(
        'latest mint block 310, owner block 300'
      );

      await sqlExecutor.execute(
        `UPDATE ${NFT_OWNERS_SYNC_STATE_TABLE} SET block_reference = 310 WHERE id = 1`
      );
      await sqlExecutor.execute(
        `INSERT INTO ${TRANSFER_RECONCILIATIONS_TABLE} (consumer, wallet, revision, requested_at)
         VALUES ('owners', 'wallet-1', 'unrelated-transfer', 1)`
      );
      // A mint recipient can have unrelated work queued at this checkpoint.
      expect(await eligibilityFor(104)).toEqual(
        new Map([
          ['regular', 8],
          ['buyer', 1],
          ['missing-middle', 1]
        ])
      );
    });
  }
);
