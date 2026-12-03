import { DISTRIBUTION_PHASE_AIRDROP_TEAM } from '@/airdrop-phases';
import { sqlExecutor } from '@/sql-executor';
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
