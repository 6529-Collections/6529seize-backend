import { MEMES_CONTRACT } from '@/constants';
import { dropsDb } from '@/drops/drops.db';
import type { DropEntity } from '@/entities/IDrop';
import { memeCollaborationsDb } from '@/meme-collaborations/meme-collaborations.db';
import * as policy from '@/minting-claims/memes-airdrop-policy';
import { mintingClaimsDb } from '@/minting-claims/minting-claims.db';
import { mintingClaimsService } from '@/minting-claims/minting-claims.service';

afterEach(() => jest.restoreAllMocks());

it('commits the Network Museum claim even when ENS is unavailable', async () => {
  const dropId = 'museum-claim-rollback';
  jest
    .spyOn(dropsDb, 'findDropById')
    .mockResolvedValue({ id: dropId } as DropEntity);
  jest.spyOn(dropsDb, 'getDropMedia').mockResolvedValue({});
  jest.spyOn(dropsDb, 'findMetadataByDropIds').mockResolvedValue([]);
  jest.spyOn(memeCollaborationsDb, 'context').mockResolvedValue(null);
  jest.spyOn(mintingClaimsDb, 'getMaxClaimId').mockResolvedValue(594);
  jest.spyOn(mintingClaimsDb, 'getMaxSeasonId').mockResolvedValue(17);
  const resolution = jest
    .spyOn(policy, 'resolveNetworkMuseumAllocation')
    .mockRejectedValue(new Error('ENS unavailable'));

  await mintingClaimsService.createClaimForDropIfMissing(dropId);

  expect(resolution).not.toHaveBeenCalled();
  await expect(
    mintingClaimsDb.findClaimIdByDropId(MEMES_CONTRACT, dropId)
  ).resolves.toBe(595);
});
