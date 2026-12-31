import { NETWORK_MUSEUM_ALLOCATION } from '@/minting-claims/museum.test-fixtures';
import * as distributions from '@/api/distributions/api.distributions.db';
import * as launch from '@/drop-forge/drop-forge.service';
import {
  getDropForgeMuseumAirdrop,
  coordinateDropForgeManualAction
} from '@/api/drop-forge/drop-forge-operations.handlers';
import type { CoordinateDropForgeManualActionRequest } from '@/api/generated/routes/operations';
import * as airdrops from '@/drop-forge/drop-forge.airdrops';
import {
  LaunchSafetyError,
  LaunchTransactionNotVisible
} from '@/drop-forge/drop-forge.types';

const wallet = '0x' + '11'.repeat(20);
const lease_id = '5f4e8270-452f-440a-8da5-8e685c235875';
const batch = { action: 'ARTIST_AIRDROP', recipients: [{ wallet, amount: 1 }] };
const request = (body: object) =>
  coordinateDropForgeManualAction({
    user: { wallet },
    params: { contract: '0x' + '22'.repeat(20), claim_id: 595 },
    body
  } as unknown as CoordinateDropForgeManualActionRequest);

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    DROP_FORGE_STAGE: 'staging'
  });
  delete process.env.DROP_FORGE_KMS_KEY_ID;
  jest
    .spyOn(airdrops, 'coordinateAirdrop')
    .mockResolvedValue({ lease_id: null });
});
afterEach(() => jest.restoreAllMocks());

it.each([
  { operation: 'RESERVE_AIRDROP', batches: [batch] },
  { operation: 'RECORD_AIRDROP', lease_id, hash: '0x' + 'ab'.repeat(32) },
  { operation: 'REJECT_AIRDROP', lease_id },
  { operation: 'ABANDON_AIRDROP', lease_id },
  { operation: 'RECOVER_AIRDROP', lease_id, hash: '0x' + 'ab'.repeat(32) },
  { operation: 'AIRDROP_STATUS' }
])(
  'refuses $operation outside the configured contract even without automation',
  async (body) => {
    await expect(request(body)).rejects.toThrow(
      'outside the configured Drop Forge scope'
    );
    expect(airdrops.coordinateAirdrop).not.toHaveBeenCalled();
  }
);

it.each([
  {
    error: new LaunchTransactionNotVisible(),
    status: 409,
    code: 'AIRDROP_TRANSACTION_NOT_VISIBLE'
  },
  {
    error: new LaunchSafetyError(
      'Transaction does not match the reserved recipients'
    ),
    status: 400,
    code: undefined
  }
])(
  'distinguishes an invisible hash from an invalid transfer',
  async ({ error, status, code }) => {
    jest.spyOn(launch, 'assertLaunchAccess').mockResolvedValue();
    jest.mocked(airdrops.coordinateAirdrop).mockRejectedValue(error);

    const response = request({
      operation: 'RECORD_AIRDROP',
      lease_id,
      hash: '0x' + 'ab'.repeat(32)
    });
    await expect(response).rejects.toMatchObject({
      message: error.message,
      code
    });
    await response.catch((reason) =>
      expect(reason.getStatusCode()).toBe(status)
    );
  }
);

it('loads only the requested claim allocation and requires one wallet with one copy', async () => {
  const access = jest.spyOn(launch, 'assertLaunchAccess').mockResolvedValue();
  const contract = '0x' + '22'.repeat(20);
  const requestFor = (claimId: number) =>
    ({
      user: { wallet },
      params: { contract, claim_id: claimId }
    }) as unknown as Parameters<typeof getDropForgeMuseumAirdrop>[0];
  const fetch = jest.spyOn(distributions, 'fetchDistributionPhaseAirdrops');
  await expect(getDropForgeMuseumAirdrop(requestFor(594))).rejects.toThrow(
    'do not apply'
  );
  expect(fetch).not.toHaveBeenCalled();
  const row = { wallet: NETWORK_MUSEUM_ALLOCATION.address, amount: 1 };
  for (const rows of [
    [],
    [row, row],
    [{ wallet, amount: 1 }],
    [{ ...row, amount: 2 }],
    [{ wallet: '0x' + '00'.repeat(20), amount: 1 }]
  ]) {
    fetch.mockResolvedValueOnce(rows);
    await expect(getDropForgeMuseumAirdrop(requestFor(595))).rejects.toThrow(
      'one Network Museum'
    );
  }
  fetch.mockResolvedValueOnce([row]);
  await expect(getDropForgeMuseumAirdrop(requestFor(595))).resolves.toEqual(
    row
  );
  expect(access).toHaveBeenCalledWith(wallet, contract);
  expect(fetch).toHaveBeenCalledWith(contract, 595, 'Airdrop - Network Museum');
});
