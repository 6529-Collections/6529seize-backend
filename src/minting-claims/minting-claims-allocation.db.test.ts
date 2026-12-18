import { MEMES_CONTRACT } from '@/constants';
import { dropsDb } from '@/drops/drops.db';
import type { DropEntity } from '@/entities/IDrop';
import { memeCollaborationsDb } from '@/meme-collaborations/meme-collaborations.db';
import * as policy from '@/minting-claims/memes-airdrop-policy';
import { mintingClaimsDb } from '@/minting-claims/minting-claims.db';
import { mintingClaimsService } from '@/minting-claims/minting-claims.service';

afterEach(() => jest.restoreAllMocks());

it('secures the claim ID before resolving ENS and rolls the insert back if resolution fails', async () => {
  const dropId = 'museum-claim-rollback';
  jest
    .spyOn(dropsDb, 'findDropById')
    .mockResolvedValue({ id: dropId } as DropEntity);
  jest.spyOn(dropsDb, 'getDropMedia').mockResolvedValue({});
  jest.spyOn(dropsDb, 'findMetadataByDropIds').mockResolvedValue([]);
  jest.spyOn(memeCollaborationsDb, 'context').mockResolvedValue(null);
  jest.spyOn(mintingClaimsDb, 'getMaxClaimId').mockResolvedValue(594);
  jest.spyOn(mintingClaimsDb, 'getMaxSeasonId').mockResolvedValue(17);
  const insert = jest.spyOn(mintingClaimsDb, 'createMintingClaim');
  const resolution = jest
    .spyOn(policy, 'resolveNetworkMuseumAllocation')
    .mockImplementation(async () => {
      const [, ctx] = insert.mock.calls[0];
      const id = await mintingClaimsDb.findClaimIdByDropId(
        MEMES_CONTRACT,
        dropId,
        ctx.connection
      );
      expect(id).toBe(595);
      throw new Error('ENS unavailable');
    });

  await expect(
    mintingClaimsService.createClaimForDropIfMissing(dropId)
  ).rejects.toThrow('ENS unavailable');
  expect(resolution).toHaveBeenCalledTimes(1);
  await expect(
    mintingClaimsDb.findClaimIdByDropId(MEMES_CONTRACT, dropId)
  ).resolves.toBeNull();
});
