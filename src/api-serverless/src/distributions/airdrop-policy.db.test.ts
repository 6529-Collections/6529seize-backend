import { DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM } from '@/airdrop-phases';
import { ApiMemesAirdropPolicy } from '@/api/generated/models/ApiMemesAirdropPolicy';
import { rowToMintingClaim } from '@/api/minting-claims/api.minting-claims.mappers';
import { DISTRIBUTION_TABLE, MEMES_CONTRACT } from '@/constants';
import { NETWORK_MUSEUM_ALLOCATION } from '@/minting-claims/museum.test-fixtures';
import { sqlExecutor } from '@/sql-executor';
import { fetchDistributionOverview } from './api.distributions.db';

it.each([
  [594, ApiMemesAirdropPolicy.Epoch1],
  [595, ApiMemesAirdropPolicy.NetworkMuseum]
] as const)(
  'keeps EMMA and claim policy aligned for card %i even with a saved Museum row',
  async (claim, policy) => {
    const params = {
      claim,
      contract: MEMES_CONTRACT.toLowerCase(),
      phase: DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM,
      wallet: NETWORK_MUSEUM_ALLOCATION.address.toLowerCase()
    };
    const card = rowToMintingClaim({
      claim_id: claim,
      contract: MEMES_CONTRACT,
      drop_id: 'test',
      media_uploading: false,
      edition_size: null,
      name: 'Test',
      description: '',
      image_location: null,
      animation_location: null,
      metadata_location: null,
      image_url: null,
      animation_url: null,
      external_url: null,
      attributes: '[]',
      image_details: null,
      animation_details: null
    });
    expect(card.airdrop_policy).toBe(policy);
    await sqlExecutor.execute(
      `INSERT INTO ${DISTRIBUTION_TABLE} (card_id, contract, phase, wallet, count, count_airdrop, count_allowlist)
     VALUES (:claim, :contract, :phase, :wallet, 1, 1, 0)`,
      params
    );
    try {
      await expect(
        fetchDistributionOverview(MEMES_CONTRACT, claim)
      ).resolves.toMatchObject({
        airdrop_policy: policy,
        network_museum_airdrops_count: 1
      });
    } finally {
      await sqlExecutor.execute(
        `DELETE FROM ${DISTRIBUTION_TABLE} WHERE contract=:contract AND card_id=:claim AND phase=:phase AND wallet=:wallet`,
        params
      );
    }
  }
);
