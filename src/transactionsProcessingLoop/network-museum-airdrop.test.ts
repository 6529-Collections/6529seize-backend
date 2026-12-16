import { EntityManager } from 'typeorm';
import { DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM } from '@/airdrop-phases';
import { MEMES_CONTRACT } from '@/constants';
import { Transaction } from '@/entities/ITransaction';
import { NETWORK_MUSEUM_ALLOCATION } from '@/minting-claims/museum.test-fixtures';
import { validateNonSubscriptionAirdrop } from './subscriptions';

it('classifies the Museum copy as free and the next copy to that wallet as a subscription', async () => {
  const query = jest
    .fn()
    .mockResolvedValueOnce([{ count: 1 }])
    .mockResolvedValueOnce([{ previous_airdrops: null }])
    .mockResolvedValueOnce([{ count: 1 }])
    .mockResolvedValueOnce([{ previous_airdrops: '1' }]);
  const manager = { query } as unknown as EntityManager;
  const museum = Object.assign(new Transaction(), {
    contract: MEMES_CONTRACT,
    token_id: 595,
    to_address: NETWORK_MUSEUM_ALLOCATION.address,
    token_count: 1,
    block: 100
  });

  await expect(
    validateNonSubscriptionAirdrop(museum, manager)
  ).resolves.toMatchObject({ valid: true });
  await expect(
    validateNonSubscriptionAirdrop({ ...museum, block: 101 }, manager)
  ).resolves.toMatchObject({ valid: false });
  expect(query.mock.calls[0][0]).not.toMatch(/LOWER\(/i);
  expect(query).toHaveBeenNthCalledWith(1, expect.any(String), [
    MEMES_CONTRACT.toLowerCase(),
    595,
    'Airdrop',
    'Airdrop - Artist',
    'Airdrop - Team',
    DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM,
    museum.to_address.toLowerCase()
  ]);
});
