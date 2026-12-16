import { coordinateDropForgeManualAction } from '@/api/drop-forge/drop-forge-operations.handlers';
import type { CoordinateDropForgeManualActionRequest } from '@/api/generated/routes/operations';
import * as airdrops from '@/drop-forge/drop-forge.airdrops';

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
