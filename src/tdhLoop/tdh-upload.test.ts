import fc from 'fast-check';
import { json2csv } from 'json-2-csv';
import {
  ConsolidatedOwnerBalances,
  OwnerBalances
} from '../entities/IOwnerBalances';
import { ConsolidatedTDH, TDH } from '../entities/ITDH';
import { equalIgnoreCase } from '../strings';

const mockFetchAllOwnerBalances = jest.fn();
const mockFetchAllConsolidatedOwnerBalances = jest.fn();
const mockUploadTdhCsvToArweave = jest.fn();
const mockPersistTdhUpload = jest.fn();
const mockPersistConsolidatedTdhUpload = jest.fn();

jest.mock('../ownersBalancesLoop/db.owners_balances', () => ({
  fetchAllOwnerBalances: (...args: unknown[]) =>
    mockFetchAllOwnerBalances(...args),
  fetchAllConsolidatedOwnerBalances: (...args: unknown[]) =>
    mockFetchAllConsolidatedOwnerBalances(...args)
}));
jest.mock('../db', () => ({
  persistTdhUpload: (...args: unknown[]) => mockPersistTdhUpload(...args),
  persistConsolidatedTdhUpload: (...args: unknown[]) =>
    mockPersistConsolidatedTdhUpload(...args)
}));
jest.mock('./tdh-arweave-upload', () => ({
  uploadTdhCsvToArweave: (...args: unknown[]) =>
    mockUploadTdhCsvToArweave(...args)
}));
jest.mock('../helpers/s3_helpers', () => ({
  s3ObjectExists: jest.fn(),
  s3UploadObject: jest.fn()
}));

import { buildUpload, uploadTDH } from './tdh_upload';

const BLOCK_TIMESTAMP = new Date('2026-11-29T23:59:59.000Z');
const BALANCE_COLUMNS = [
  'total_balance',
  'memes_balance',
  'unique_memes',
  'memes_cards_sets',
  'memes_cards_sets_minus1',
  'memes_cards_sets_minus2',
  'genesis',
  'nakamoto',
  'gradients_balance',
  'nextgen_balance'
] as const;

// Obviously fake wallets.
const W1 = '0x00000000000000000000000000000000000000a1';
const W2 = '0x00000000000000000000000000000000000000b2';
const W3 = '0x00000000000000000000000000000000000000c3';

function tdhValues(seed: number) {
  return {
    block: 23_000_000,
    tdh: 100 * seed,
    tdh__raw: 90 * seed,
    boost: 1.1,
    boosted_tdh: 110 * seed,
    tdh_rank: seed,
    balance: 7 * seed,
    memes_balance: 5 * seed,
    unique_memes: 4 * seed,
    memes_cards_sets: seed,
    genesis: 1,
    nakamoto: 0,
    boosted_memes_tdh: 55 * seed,
    memes_tdh: 50 * seed,
    memes_tdh__raw: 45 * seed,
    tdh_rank_memes: seed,
    memes: [{ id: 1, balance: 1, tdh: 10, tdh__raw: 9 }],
    memes_ranks: [{ id: 1, rank: seed }],
    gradients_balance: 1,
    boosted_gradients_tdh: 2,
    gradients_tdh: 2,
    gradients_tdh__raw: 2,
    tdh_rank_gradients: seed,
    gradients: [],
    gradients_ranks: [],
    nextgen_balance: 1,
    boosted_nextgen_tdh: 3,
    nextgen_tdh: 3,
    nextgen_tdh__raw: 3,
    nextgen: [{ id: 10000000001, balance: 1, tdh: 3, tdh__raw: 3 }],
    nextgen_ranks: [],
    boost_breakdown: { memes_card_sets: { available: 0.1, acquired: 0.1 } }
  };
}

function walletTdh(wallet: string, seed: number): TDH {
  return { wallet, ...tdhValues(seed) } as unknown as TDH;
}

function consolidatedTdh(
  wallets: string[],
  seed: number,
  key = wallets.join('-')
): ConsolidatedTDH {
  return {
    consolidation_key: key,
    consolidation_display: wallets.join(' - '),
    wallets,
    ...tdhValues(seed)
  } as unknown as ConsolidatedTDH;
}

function balances(seed: number) {
  return {
    total_balance: 1000 + seed,
    memelab_balance: 3,
    memes_balance: 900 + seed,
    unique_memes: 400 + seed,
    memes_cards_sets: 4,
    memes_cards_sets_minus1: 5,
    memes_cards_sets_minus2: 6,
    genesis: 3,
    nakamoto: 1,
    gradients_balance: 8,
    nextgen_balance: 9,
    unique_memelab: 2
  };
}

function walletBalance(wallet: string, seed: number): OwnerBalances {
  return {
    wallet,
    block_reference: 1,
    ...balances(seed)
  } as OwnerBalances;
}

function consolidatedBalance(
  consolidation_key: string,
  seed: number
): ConsolidatedOwnerBalances {
  return { consolidation_key, ...balances(seed) } as ConsolidatedOwnerBalances;
}

function pick(row: object, columns: readonly string[]) {
  return Object.fromEntries(
    columns.map((c) => [c, (row as Record<string, unknown>)[c]])
  );
}

function withoutBalanceColumns(row: object) {
  return Object.fromEntries(
    Object.entries(row).filter(
      ([c]) => !(BALANCE_COLUMNS as readonly string[]).includes(c)
    )
  );
}

describe('TDH upload CSV rows', () => {
  const consolidated = [consolidatedTdh([W1, W2], 1), consolidatedTdh([W3], 2)];
  const walletBalances = [walletBalance(W1, 1), walletBalance(W3, 3)];
  const consolidatedBalances = [
    consolidatedBalance(`${W1}-${W2}`.toUpperCase().replace('0X', '0x'), 10),
    consolidatedBalance(W3, 20)
  ];

  it('before: the consolidated CSV matched wallet balances, and every row kept its fallbacks', () => {
    const { tdhUpload } = buildUpload(
      BLOCK_TIMESTAMP,
      consolidated,
      true,
      walletBalances
    );

    // A single wallet's consolidation key equals its wallet, but the wallet
    // balances carry no consolidation_key, so nothing matched.
    for (const [row, tdh] of tdhUpload.map(
      (r, i) => [r, consolidated[i]] as const
    )) {
      expect(pick(row, BALANCE_COLUMNS)).toEqual({
        total_balance: tdh.balance,
        memes_balance: tdh.memes_balance,
        unique_memes: tdh.unique_memes,
        memes_cards_sets: tdh.memes_cards_sets,
        memes_cards_sets_minus1: 0,
        memes_cards_sets_minus2: 0,
        genesis: tdh.genesis,
        nakamoto: tdh.nakamoto,
        gradients_balance: tdh.gradients_balance,
        nextgen_balance: tdh.nextgen_balance
      });
    }
  });

  it('after: the consolidated CSV takes its balance columns from the consolidated balances, matched without case', () => {
    const before = buildUpload(
      BLOCK_TIMESTAMP,
      consolidated,
      true,
      walletBalances
    ).tdhUpload;
    const after = buildUpload(
      BLOCK_TIMESTAMP,
      consolidated,
      true,
      consolidatedBalances
    ).tdhUpload;

    expect(after.map((row) => pick(row, BALANCE_COLUMNS))).toEqual([
      {
        total_balance: 1010 - 3,
        memes_balance: 910,
        unique_memes: 410,
        memes_cards_sets: 4,
        memes_cards_sets_minus1: 5,
        memes_cards_sets_minus2: 6,
        genesis: 3,
        nakamoto: 1,
        gradients_balance: 8,
        nextgen_balance: 9
      },
      {
        total_balance: 1020 - 3,
        memes_balance: 920,
        unique_memes: 420,
        memes_cards_sets: 4,
        memes_cards_sets_minus1: 5,
        memes_cards_sets_minus2: 6,
        genesis: 3,
        nakamoto: 1,
        gradients_balance: 8,
        nextgen_balance: 9
      }
    ]);
    // Every other column, the TDH values among them, is as it was.
    expect(after.map(withoutBalanceColumns)).toEqual(
      before.map(withoutBalanceColumns)
    );
    // Same header, rows and order in the CSV.
    const [beforeHeader] = json2csv(before).split('\n');
    const [afterHeader] = json2csv(after).split('\n');
    expect(afterHeader).toEqual(beforeHeader);
    expect(after.map((r) => (r as any).consolidation_key)).toEqual(
      before.map((r) => (r as any).consolidation_key)
    );
  });

  it('keeps the wallet CSV rows exactly as they were', () => {
    const tdh = [walletTdh(W1, 1), walletTdh(W2, 2), walletTdh(W3, 3)];
    const rows = buildUpload(
      BLOCK_TIMESTAMP,
      tdh,
      false,
      walletBalances
    ).tdhUpload;
    const csv = json2csv(rows);

    expect(csv.split('\n')).toHaveLength(4);
    expect(rows.map((r) => (r as any).wallet)).toEqual([W1, W2, W3]);
    expect(pick(rows[0], BALANCE_COLUMNS)).toEqual({
      total_balance: 1001 - 3,
      memes_balance: 901,
      unique_memes: 401,
      memes_cards_sets: 4,
      memes_cards_sets_minus1: 5,
      memes_cards_sets_minus2: 6,
      genesis: 3,
      nakamoto: 1,
      gradients_balance: 8,
      nextgen_balance: 9
    });
    // W2 has no balance row: its fallbacks.
    expect(pick(rows[1], BALANCE_COLUMNS)).toEqual({
      total_balance: 14,
      memes_balance: 10,
      unique_memes: 8,
      memes_cards_sets: 2,
      memes_cards_sets_minus1: 0,
      memes_cards_sets_minus2: 0,
      genesis: 1,
      nakamoto: 0,
      gradients_balance: 1,
      nextgen_balance: 1
    });
    expect(rows.map((r) => r.date)).toEqual([
      '20261130',
      '20261130',
      '20261130'
    ]);
  });

  it('picks the same balance row as a case-insensitive find over the list', () => {
    const key = fc.constantFrom(W1, W2, W3, `${W1}-${W2}`, '');
    const anyCase = (k: string) =>
      fc
        .boolean()
        .map((upper) =>
          upper ? k.toUpperCase().replace('0X', '0x') : k.toLowerCase()
        );
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.array(
          key.chain((k) => anyCase(k)),
          { maxLength: 6 }
        ),
        fc.array(
          fc.tuple(
            key.chain((k) => anyCase(k)),
            fc.integer({ min: 0, max: 50 })
          ),
          { maxLength: 8 }
        ),
        (isConsolidation, rowKeys, balanceKeys) => {
          const tdh = rowKeys.map((k, i) =>
            isConsolidation
              ? consolidatedTdh([W1], i + 1, k)
              : walletTdh(k, i + 1)
          );
          const list = balanceKeys.map(([k, seed]) =>
            isConsolidation
              ? consolidatedBalance(k, seed)
              : walletBalance(k, seed)
          );
          const rows = buildUpload(
            BLOCK_TIMESTAMP,
            tdh as TDH[] | ConsolidatedTDH[],
            isConsolidation,
            list as OwnerBalances[] | ConsolidatedOwnerBalances[]
          ).tdhUpload;
          // Ranks 1..n: the rows keep the order of the TDH rows.
          tdh.forEach((t, i) => {
            const rowKey = isConsolidation
              ? (t as ConsolidatedTDH).consolidation_key
              : (t as TDH).wallet;
            const found = list.find((b) =>
              equalIgnoreCase(
                isConsolidation
                  ? (b as ConsolidatedOwnerBalances).consolidation_key
                  : (b as OwnerBalances).wallet,
                rowKey
              )
            );
            const row = rows[i];
            expect(row.memes_cards_sets_minus1).toBe(
              found?.memes_cards_sets_minus1 ?? 0
            );
            expect(row.memes_balance).toBe(
              found?.memes_balance ?? t.memes_balance
            );
            expect(row.total_balance).toBe(
              found ? found.total_balance - found.memelab_balance : t.balance
            );
          });
        }
      )
    );
  });
});

describe('uploadTDH balance source', () => {
  const previousKey = process.env.ARWEAVE_KEY;
  const previousBucket = process.env.AWS_6529_IMAGES_BUCKET_NAME;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ARWEAVE_KEY = '{}';
    delete process.env.AWS_6529_IMAGES_BUCKET_NAME;
    mockUploadTdhCsvToArweave.mockResolvedValue({
      url: 'https://example.invalid/tx',
      transactionId: 'tx'
    });
    mockFetchAllOwnerBalances.mockResolvedValue([walletBalance(W3, 3)]);
    mockFetchAllConsolidatedOwnerBalances.mockResolvedValue([
      consolidatedBalance(W3, 20)
    ]);
  });

  afterAll(() => {
    if (previousKey === undefined) delete process.env.ARWEAVE_KEY;
    else process.env.ARWEAVE_KEY = previousKey;
    if (previousBucket !== undefined)
      process.env.AWS_6529_IMAGES_BUCKET_NAME = previousBucket;
  });

  function uploadedCsv(): string {
    return mockUploadTdhCsvToArweave.mock.calls[0][0] as string;
  }

  it('reads the consolidated balances for the consolidated CSV', async () => {
    await uploadTDH(1, BLOCK_TIMESTAMP, [consolidatedTdh([W3], 2)], true, true);

    expect(mockFetchAllConsolidatedOwnerBalances).toHaveBeenCalledTimes(1);
    expect(mockFetchAllOwnerBalances).not.toHaveBeenCalled();
    expect(uploadedCsv()).toContain('memes_cards_sets_minus1');
    // total_balance 1020 - 3 and memes_balance 920 come from the
    // consolidated balance row.
    expect(uploadedCsv()).toContain(',1017,');
    expect(uploadedCsv()).toContain(',920,');
    expect(mockPersistConsolidatedTdhUpload).toHaveBeenCalledWith(
      1,
      '20261130',
      'https://example.invalid/tx'
    );
  });

  it('reads the wallet balances for the wallet CSV', async () => {
    await uploadTDH(1, BLOCK_TIMESTAMP, [walletTdh(W3, 3)], false, true);

    expect(mockFetchAllOwnerBalances).toHaveBeenCalledTimes(1);
    expect(mockFetchAllConsolidatedOwnerBalances).not.toHaveBeenCalled();
    expect(uploadedCsv()).toContain(',1000,');
    expect(mockPersistTdhUpload).toHaveBeenCalledTimes(1);
  });

  it('reads no balances when told not to', async () => {
    await uploadTDH(
      1,
      BLOCK_TIMESTAMP,
      [consolidatedTdh([W3], 2)],
      true,
      false
    );

    expect(mockFetchAllOwnerBalances).not.toHaveBeenCalled();
    expect(mockFetchAllConsolidatedOwnerBalances).not.toHaveBeenCalled();
  });

  it('runs the hook after the CSV is built and right before the paid upload', async () => {
    const order: string[] = [];
    mockFetchAllOwnerBalances.mockImplementation(async () => {
      order.push('balances');
      return [];
    });
    mockUploadTdhCsvToArweave.mockImplementation(async () => {
      order.push('upload');
      return { url: 'https://example.invalid/tx', transactionId: 'tx' };
    });

    await uploadTDH(1, BLOCK_TIMESTAMP, [walletTdh(W3, 3)], false, true, {
      beforePaidUpload: async () => {
        order.push('hook');
      }
    });

    expect(order).toEqual(['balances', 'hook', 'upload']);
  });

  it('does not upload when the hook throws', async () => {
    await expect(
      uploadTDH(1, BLOCK_TIMESTAMP, [walletTdh(W3, 3)], false, true, {
        beforePaidUpload: async () => {
          throw new Error('marker held');
        }
      })
    ).rejects.toThrow('marker held');

    expect(mockUploadTdhCsvToArweave).not.toHaveBeenCalled();
    expect(mockPersistTdhUpload).not.toHaveBeenCalled();
  });
});
