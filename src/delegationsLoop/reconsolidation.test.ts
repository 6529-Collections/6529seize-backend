import { retrieveConsolidationsForWallets } from '@/db';
import { ConsolidatedTDH } from '@/entities/ITDH';
import { getAffectedWalletsForAddresses } from './reconsolidation';

jest.mock('@/db', () => ({
  retrieveConsolidationsForWallets: jest.fn()
}));

const mockedRetrieveConsolidationsForWallets =
  retrieveConsolidationsForWallets as jest.MockedFunction<
    typeof retrieveConsolidationsForWallets
  >;

const A = '0x3c8a67ff9d751c3cce50c9acf617959396daacd3';
const B = '0xd7342ea20a5afbf24352b5ca61e09844167914cb';
const C = '0x145717c6af8f36060344f3725e6e5911ca4e0921';

function currentTdhRow(wallets: string[]): ConsolidatedTDH {
  return {
    consolidation_key: wallets.join('-'),
    wallets
  } as ConsolidatedTDH;
}

describe('getAffectedWalletsForAddresses', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('expands an explicit seed through its old group and the new groups', async () => {
    const D = '0x000000000000000000000000000000000000000d';
    mockedRetrieveConsolidationsForWallets.mockResolvedValue({
      [A]: `${A}-${C}`,
      [B]: `${B}-${D}`
    });
    const affected = await getAffectedWalletsForAddresses(
      [A.toUpperCase(), A],
      [currentTdhRow([A, B]), currentTdhRow([C, D])]
    );
    expect(affected).toEqual(new Set([A, B, C, D]));
    expect(mockedRetrieveConsolidationsForWallets).toHaveBeenCalledWith([A, B]);
  });

  it('includes a restored cluster member missing from the old derived row', async () => {
    mockedRetrieveConsolidationsForWallets.mockResolvedValue({
      [A]: `${A}-${B}`,
      [C]: C
    });

    const affected = await getAffectedWalletsForAddresses(
      [C.toUpperCase(), A.toUpperCase()],
      [currentTdhRow([A, C]), currentTdhRow([B])]
    );

    expect(Array.from(affected).sort((a, b) => a.localeCompare(b))).toEqual(
      [A, B, C].sort((a, b) => a.localeCompare(b))
    );
    expect(mockedRetrieveConsolidationsForWallets).toHaveBeenCalledWith([C, A]);
  });

  it('normalizes address case and handles several seeds together', async () => {
    const D = '0x000000000000000000000000000000000000000d';
    const E = '0x000000000000000000000000000000000000000e';
    mockedRetrieveConsolidationsForWallets.mockImplementation(async (wallets) =>
      Object.fromEntries(
        wallets.map((wallet) => {
          if (wallet === A || wallet === B) {
            return [wallet, `${A}-${B}`];
          }
          if (wallet === D || wallet === E) {
            return [wallet, `${D}-${E}`];
          }
          return [wallet, wallet];
        })
      )
    );

    const affected = await getAffectedWalletsForAddresses(
      [B.toUpperCase(), A, D.toUpperCase(), E],
      []
    );

    expect(affected).toEqual(new Set([A, B, D, E]));
  });

  it('falls back to the consolidation key when stored wallets JSON is malformed', async () => {
    mockedRetrieveConsolidationsForWallets.mockImplementation(async (wallets) =>
      Object.fromEntries(wallets.map((wallet) => [wallet, wallet]))
    );
    const malformedRow = {
      consolidation_key: `${A}-${C}`,
      wallets: 'not-json'
    } as ConsolidatedTDH;

    const affected = await getAffectedWalletsForAddresses(
      [A, B],
      [malformedRow]
    );

    expect(affected).toEqual(new Set([A, B, C]));
  });

  it('accepts every member from the complete confirmed-cluster key without re-querying members', async () => {
    const D = '0x000000000000000000000000000000000000000d';
    mockedRetrieveConsolidationsForWallets.mockResolvedValue({
      [A]: `${A}-${B}-${C}`,
      [D]: D
    });

    const affected = await getAffectedWalletsForAddresses([A, D], []);

    expect(affected).toEqual(new Set([A, D, B, C]));
    expect(mockedRetrieveConsolidationsForWallets).toHaveBeenCalledTimes(1);
  });

  it('bounds confirmed-cluster lookups to batches of 100 wallets', async () => {
    mockedRetrieveConsolidationsForWallets.mockImplementation(async (wallets) =>
      Object.fromEntries(wallets.map((wallet) => [wallet, wallet]))
    );
    const wallets = Array.from({ length: 51 }, (_, index) => [
      `wallet-${index}-a`,
      `wallet-${index}-b`
    ]).flat();

    await getAffectedWalletsForAddresses(wallets, []);

    expect(mockedRetrieveConsolidationsForWallets).toHaveBeenCalledTimes(2);
    mockedRetrieveConsolidationsForWallets.mock.calls.forEach(([wallets]) => {
      expect(wallets.length).toBeLessThanOrEqual(100);
    });
  });
});
