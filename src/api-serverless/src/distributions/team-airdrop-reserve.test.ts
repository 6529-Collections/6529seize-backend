import { DISTRIBUTION_PHASE_AIRDROP_TEAM } from '@/airdrop-phases';
import { sqlExecutor } from '@/sql-executor';
import { DbPoolName } from '@/db-query.options';
import {
  fetchMintingClaimByClaimId,
  hasSavedMuseumAllocation
} from '@/api/minting-claims/api.minting-claims.db';
import type { MintingClaimRow } from '@/api/minting-claims/api.minting-claims.db';
import {
  deleteAirdropDistributions,
  fetchWalletTdhData,
  insertDistributions
} from './api.distributions.db';
import { replaceMemesTeamAirdrops } from './api.distributions.service';

jest.mock('@/sql-executor', () => ({
  ...jest.requireActual('@/sql-executor'),
  sqlExecutor: { execute: jest.fn() }
}));
jest.mock('./api.distributions.db', () => ({
  deleteAirdropDistributions: jest.fn(),
  fetchWalletTdhData: jest.fn(),
  insertDistributions: jest.fn()
}));

jest.mock('@/api/minting-claims/api.minting-claims.db', () => ({
  ...jest.requireActual('@/api/minting-claims/api.minting-claims.db'),
  hasSavedMuseumAllocation: jest.fn().mockResolvedValue(false),
  fetchMintingClaimByClaimId: jest.fn()
}));

beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(fetchMintingClaimByClaimId)
    .mockResolvedValue({ claim_id: 534 } as MintingClaimRow);
});

it('keeps the Craft reserve when a replacement team CSV is uploaded', async () => {
  const museum = '0xc6400a5584db71e41b0e5dfbdc769b54b91256cd';
  const team = '0x0000000000000000000000000000000000000011';
  const connection = { connection: {} };
  jest.mocked(fetchWalletTdhData).mockResolvedValue(new Map());
  jest
    .mocked(sqlExecutor.execute)
    .mockResolvedValueOnce([{ wallet: museum }])
    .mockResolvedValueOnce([{ wallet: museum }]);

  await replaceMemesTeamAirdrops(
    '0xContract',
    534,
    [
      { address: team, count: 1 },
      { address: '0x' + museum.slice(2).toUpperCase(), count: 2 }
    ],
    { connection }
  );

  expect(deleteAirdropDistributions).toHaveBeenCalledWith(
    '0xContract',
    534,
    connection,
    DISTRIBUTION_PHASE_AIRDROP_TEAM,
    [museum]
  );
  expect(insertDistributions).toHaveBeenCalledWith(
    [expect.objectContaining({ wallet: team, count: 1 })],
    connection
  );
});

it.each([594, 595])(
  'rejects a Team CSV when a Museum allocation exists or is required for %i',
  async (id) => {
    jest.mocked(hasSavedMuseumAllocation).mockResolvedValueOnce(true);
    await expect(
      replaceMemesTeamAirdrops(
        '0xContract',
        id,
        [{ address: '0x0000000000000000000000000000000000000011', count: 1 }],
        { connection: { connection: {} } }
      )
    ).rejects.toThrow('Team airdrops are unavailable');
    expect(deleteAirdropDistributions).not.toHaveBeenCalled();
    expect(insertDistributions).not.toHaveBeenCalled();
  }
);

it('rejects a future claim before writing any Team allocations', async () => {
  const connection = { connection: {} };
  jest.mocked(fetchMintingClaimByClaimId).mockResolvedValue(null);
  await expect(
    replaceMemesTeamAirdrops(
      '0xContract',
      595,
      [{ address: '0x0000000000000000000000000000000000000011', count: 1 }],
      { connection }
    )
  ).rejects.toThrow('Build the claim before uploading Team airdrops');
  expect(fetchMintingClaimByClaimId).toHaveBeenCalledWith('0xContract', 595, {
    wrappedConnection: connection,
    forcePool: DbPoolName.WRITE
  });
  expect(deleteAirdropDistributions).not.toHaveBeenCalled();
  expect(insertDistributions).not.toHaveBeenCalled();
});
