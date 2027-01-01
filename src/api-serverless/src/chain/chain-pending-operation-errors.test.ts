// The routes module registers its handlers on import.
jest.mock('../auth/auth', () => ({
  needsAuthenticatedUser:
    () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  getWalletOrThrow: jest.fn()
}));

import { toApiPendingOperation } from '@/api/chain/chain.routes';
import type { PendingOperation } from '@/chain-relay/chain-pending-operations.db';

const KEY = 'PlantedChainGatewayKey0123456789';

function operation(lastError: string | null): PendingOperation {
  return {
    tx_id: 'tx-1',
    op_type: 'POLL_CREATE',
    principal: null,
    unsigned_hex: '0x',
    typed_data_json: '{}',
    created_by: '0x0000000000000000000000000000000000000001',
    expires_at: 2,
    status: 'FAILED',
    result_json: null,
    last_error: lastError,
    created_at: 1,
    updated_at: 1,
    signers: []
  };
}

describe('toApiPendingOperation', () => {
  it('redacts provider credentials from a stored last error', () => {
    expect(
      toApiPendingOperation(
        operation(`submit failed: https://gateway.example.test/?apikey=${KEY}`),
        1
      ).last_error
    ).toBe('submit failed: https://gateway.example.test/?apikey=[redacted]');
    expect(toApiPendingOperation(operation(null), 1).last_error).toBeNull();
  });
});
