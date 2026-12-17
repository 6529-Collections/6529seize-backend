import { fetchMintingClaimByClaimId } from '@/api/minting-claims/api.minting-claims.db';
import { BadRequestException, CustomApiCompliantException } from '@/exceptions';
import { numbers } from '@/numbers';

export function parseClaimIdOrThrow(claimIdRaw: string): number {
  const claimId = numbers.parseIntOrNull(claimIdRaw);
  if (claimId === null || claimId < 0) {
    throw new BadRequestException('claim_id must be a non-negative integer');
  }
  return claimId;
}

export async function assertMintingClaimExists(
  contract: string,
  claimId: number
): Promise<void> {
  const claim = await fetchMintingClaimByClaimId(contract, claimId);
  if (!claim) {
    throw new CustomApiCompliantException(404, 'Claim not found');
  }
}
