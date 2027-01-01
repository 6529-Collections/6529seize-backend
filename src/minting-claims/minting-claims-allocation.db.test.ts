import { MEMES_CONTRACT } from '@/constants';
import { dropsDb } from '@/drops/drops.db';
import type { DropEntity } from '@/entities/IDrop';
import { memeCollaborationsDb } from '@/meme-collaborations/meme-collaborations.db';
import { DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM } from '@/airdrop-phases';
import { fetchDistributionPhaseAirdrops } from '@/api/distributions/api.distributions.db';
import { mintingClaimsDb } from '@/minting-claims/minting-claims.db';
import { mintingClaimsService } from '@/minting-claims/minting-claims.service';

afterEach(() => jest.restoreAllMocks());

it('leaves the Museum allocation to EMMA when creating the first Epoch 2 claim', async () => {
  const dropId = 'museum-claim-rollback';
  jest
    .spyOn(dropsDb, 'findDropById')
    .mockResolvedValue({ id: dropId } as DropEntity);
  jest.spyOn(dropsDb, 'getDropMedia').mockResolvedValue({});
  jest.spyOn(dropsDb, 'findMetadataByDropIds').mockResolvedValue([]);
  jest.spyOn(memeCollaborationsDb, 'context').mockResolvedValue(null);
  jest.spyOn(mintingClaimsDb, 'getMaxClaimId').mockResolvedValue(594);
  jest.spyOn(mintingClaimsDb, 'getMaxSeasonId').mockResolvedValue(17);
  await mintingClaimsService.createClaimForDropIfMissing(dropId);

  await expect(
    fetchDistributionPhaseAirdrops(
      MEMES_CONTRACT,
      595,
      DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM
    )
  ).resolves.toEqual([]);
  await expect(
    mintingClaimsDb.findClaimIdByDropId(MEMES_CONTRACT, dropId)
  ).resolves.toBe(595);
});
