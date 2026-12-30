import { getAuthenticatedWalletOrNull } from '@/api/auth/auth';
import { fetchMintingClaimsPage } from '@/api/minting-claims/api.minting-claims.db';
import { MEMES_CONTRACT } from '@/constants';
import { findDropForgePolicy } from '@/drop-forge/drop-forge.policy';
import { handleGetMintingClaims } from '@/api/minting-claims/minting-claims-reads.handlers';
import type { GetMintingClaimsRequest } from '@/api/generated/routes/operations';

jest.mock('@/api/auth/auth', () => ({
  needsAuthenticatedUser: jest.fn(() => jest.fn()),
  maybeAuthenticatedUser: jest.fn(() => jest.fn()),
  getAuthenticatedWalletOrNull: jest.fn()
}));
jest.mock('@/api/minting-claims/api.minting-claims.db', () => ({
  fetchMintingClaimsPage: jest.fn(),
  fetchMintingClaimsTotalCount: jest.fn(async () => 6)
}));
jest.mock('@/api/seize-settings', () => ({
  getDistributionAdminWallets: () => [MEMES_CONTRACT]
}));
jest.mock('@/drop-forge/drop-forge.policy', () => ({
  findDropForgePolicy: jest.fn()
}));

// GET /minting-claims/{contract}/claims is a generated route since wave 4:
// it sends the handler's result.
const otherContract = '0x0000000000000000000000000000000000000001';
type PageRow = Awaited<ReturnType<typeof fetchMintingClaimsPage>>[number];

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getAuthenticatedWalletOrNull).mockReturnValue(MEMES_CONTRACT);
});

it.each([
  ['matching creator', MEMES_CONTRACT, 1],
  ['different creator', otherContract, null],
  ['no policy', null, null]
] as const)('returns explicit plan flags for %s', async (_, creator, chain) => {
  jest
    .mocked(findDropForgePolicy)
    .mockReturnValue(
      creator
        ? ({ creator, chainId: 1 } as ReturnType<typeof findDropForgePolicy>)
        : null
    );
  const flags: PageRow['has_auto_launch_plan'][] =
    chain === 1 ? [1, 0, true, false, '1', '0'] : [0, 0, 0, 0, 0, 0];
  jest.mocked(fetchMintingClaimsPage).mockResolvedValue(
    flags.map((flag, index) => ({
      claim_id: index + 1,
      contract: MEMES_CONTRACT,
      has_auto_launch_plan: flag
    })) as PageRow[]
  );
  const result = await handleGetMintingClaims({
    params: { contract: MEMES_CONTRACT },
    query: {}
  } as unknown as GetMintingClaimsRequest);

  expect(fetchMintingClaimsPage).toHaveBeenCalledWith(
    MEMES_CONTRACT,
    10,
    0,
    chain
  );
  const { claims, count } = result;
  expect(count).toBe(6);
  expect(claims).toHaveLength(6);
  expect(claims.map((claim) => claim.has_auto_launch_plan)).toEqual(
    chain === 1
      ? [true, false, true, false, true, false]
      : [false, false, false, false, false, false]
  );
});
