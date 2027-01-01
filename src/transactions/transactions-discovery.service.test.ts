import { GRADIENT_CONTRACT } from '@/constants';
import { Alchemy, AssetTransfersWithMetadataResult } from '@/alchemy-sdk';
import { Transaction } from '@/entities/ITransaction';
import { Network } from '@/ethereum-rpc/ethereum-rpc-network';
import { TransactionsDiscoveryService } from '@/transactions/transactions-discovery.service';
import { TransactionsDiscoveryDb } from '@/transactions/transactions.discovery.db';
import { ReportUnverifiedMintPricing } from '@/transaction_values';
import { isConfigured } from '@/priority-alerts.context';

jest.mock('@/priority-alerts.context', () => ({
  ...jest.requireActual('@/priority-alerts.context'),
  isConfigured: jest.fn()
}));

jest.mock('@/ens', () => ({
  discoverEns: jest.fn().mockResolvedValue(undefined)
}));

const CONTRACT = '0x1111111111111111111111111111111111111111';
const FROM = '0x2222222222222222222222222222222222222222';
const TO = '0x3333333333333333333333333333333333333333';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const HASH = `0x${'a'.repeat(64)}`;

function makeErc1155Transfer(
  uniqueId: string | undefined,
  metadata: { tokenId: string; value: string }[],
  blockNum = '0x1'
): AssetTransfersWithMetadataResult {
  return {
    blockNum,
    uniqueId: uniqueId as string,
    hash: HASH,
    from: FROM,
    to: TO,
    metadata: {
      blockTimestamp: '2026-07-27T00:00:00.000Z'
    },
    rawContract: {
      address: CONTRACT
    },
    erc1155Metadata: metadata
  };
}

function createService(
  pages: AssetTransfersWithMetadataResult[][],
  network = Network.ETH_MAINNET
) {
  const batchUpsertTransactions = jest.fn().mockResolvedValue(undefined);
  const getAssetTransfers = jest.fn();
  const reportMintPricing = jest.fn();
  pages.forEach((transfers, index) => {
    getAssetTransfers.mockResolvedValueOnce({
      transfers,
      pageKey: index < pages.length - 1 ? `page-${index + 2}` : undefined
    });
  });
  const enhanceTransactionValues = jest
    .fn<
      Promise<Transaction[]>,
      [Transaction[], ReportUnverifiedMintPricing, Network]
    >()
    .mockImplementation(async (transactions) => transactions);

  const service = new TransactionsDiscoveryService(
    {
      batchUpsertTransactions
    } as unknown as TransactionsDiscoveryDb,
    () =>
      ({
        config: { network },
        core: {
          getAssetTransfers
        }
      }) as unknown as Alchemy,
    enhanceTransactionValues,
    reportMintPricing
  );

  return {
    service,
    batchUpsertTransactions,
    enhanceTransactionValues,
    reportMintPricing,
    getAssetTransfers
  };
}

describe('TransactionsDiscoveryService', () => {
  beforeEach(() => {
    jest.mocked(isConfigured).mockReturnValue(false);
  });
  it('preserves the Gradient #35 settlement when discovery replays the submitted ETH', async () => {
    const transfer = {
      ...makeErc1155Transfer('event', [], '0x' + (13710945).toString(16)),
      hash: '0x58eb6a17b75e4ce39b5d329621a877d819430fe47c0bf05eca6a1f2c23aad2c5',
      rawContract: { address: GRADIENT_CONTRACT },
      from: '0xfd22004806a6846ea67ad883356be810f0428793',
      to: '0xbbdd72fcce73c2626719be00259ddffef0d5673d',
      erc721TokenId: '0x23'
    };
    const { service, enhanceTransactionValues, batchUpsertTransactions } =
      createService([[transfer]]);
    enhanceTransactionValues.mockImplementationOnce(async (rows) =>
      rows.map((row) => ({
        ...row,
        value: 2.49211043,
        eth_price_usd: 4000,
        value_usd: 2.49211043 * 4000
      }))
    );
    await service.getAndSaveTransactionsForContract(
      GRADIENT_CONTRACT,
      13710945,
      13710945
    );
    expect(batchUpsertTransactions.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        token_id: 35,
        value: 1.22416991,
        value_usd: 1.22416991 * 4000
      })
    ]);
  });

  it('queues unverified prices on the scan chain in the mint write', async () => {
    jest.mocked(isConfigured).mockReturnValue(true);
    const transfer = makeErc1155Transfer('event', [
      { tokenId: '0x1', value: '0x1' }
    ]);
    const resolvedHash = `0x${'b'.repeat(64)}`;
    const resolved = {
      ...transfer,
      uniqueId: 'resolved-event',
      hash: resolvedHash
    };
    const {
      service,
      batchUpsertTransactions,
      enhanceTransactionValues,
      reportMintPricing
    } = createService([[transfer, resolved]], Network.ETH_SEPOLIA);
    let release!: () => void;
    let writeStarted!: () => void;
    const writing = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    batchUpsertTransactions.mockImplementationOnce(() => {
      writeStarted();
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    enhanceTransactionValues.mockImplementationOnce(async (rows, report) => {
      report(rows[0], ['TIMEOUT']);
      return rows;
    });
    const saving = service.getAndSaveTransactionsForContract(CONTRACT, 1, 1);
    await writing;
    expect(reportMintPricing).not.toHaveBeenCalled();
    release();
    await saving;
    const [rows, alertBatch] = batchUpsertTransactions.mock.calls[0];
    expect(enhanceTransactionValues).toHaveBeenCalledWith(
      expect.any(Array),
      expect.any(Function),
      Network.ETH_SEPOLIA
    );
    expect(alertBatch).toEqual({
      chainId: 11155111,
      contract: CONTRACT,
      mints: [
        { block: 1, tx_hash: HASH, row_count: 1, trace_categories: 'TIMEOUT' }
      ],
      resolvedHashes: [resolvedHash]
    });
    expect(rows).toHaveLength(2);
    expect(reportMintPricing).not.toHaveBeenCalled();
  });

  it('does not report unverified prices if saving mint rows fails', async () => {
    const transfer = makeErc1155Transfer('event', [
      { tokenId: '0x1', value: '0x1' }
    ]);
    const {
      service,
      batchUpsertTransactions,
      enhanceTransactionValues,
      reportMintPricing
    } = createService([[transfer]]);
    enhanceTransactionValues.mockImplementationOnce(async (rows, report) => {
      report(rows[0], ['TIMEOUT']);
      return rows;
    });
    batchUpsertTransactions.mockRejectedValueOnce(new Error('save failed'));
    await expect(
      service.getAndSaveTransactionsForContract(CONTRACT, 1, 1)
    ).rejects.toThrow('save failed');
    expect(reportMintPricing).not.toHaveBeenCalled();
  });

  it('counts each Alchemy event once while aggregating distinct events in one transaction', async () => {
    const duplicateBatchEvent = makeErc1155Transfer('event-1', [
      { tokenId: '0x87', value: '0x1' },
      { tokenId: '0xfe', value: '0x1' }
    ]);
    const distinctEvent = makeErc1155Transfer('event-2', [
      { tokenId: '0x87', value: '0x2' }
    ]);
    const { service, batchUpsertTransactions, enhanceTransactionValues } =
      createService([
        [duplicateBatchEvent],
        [{ ...duplicateBatchEvent }, distinctEvent]
      ]);

    await service.getAndSaveTransactionsForContract(CONTRACT, 1, 1);

    expect(enhanceTransactionValues).toHaveBeenCalledTimes(1);
    expect(enhanceTransactionValues.mock.calls[0][0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ token_id: 135, token_count: 3 }),
        expect.objectContaining({ token_id: 254, token_count: 1 })
      ])
    );
    expect(enhanceTransactionValues.mock.calls[0][0]).toHaveLength(2);
    expect(batchUpsertTransactions).toHaveBeenCalledTimes(1);

    const savedTransactions = batchUpsertTransactions.mock.calls[0][0];
    expect(savedTransactions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ token_id: 135, token_count: 3 }),
        expect.objectContaining({ token_id: 254, token_count: 1 })
      ])
    );
    expect(savedTransactions).toHaveLength(2);
  });

  it('defers ingestion when Alchemy omits required event identity', async () => {
    const transferWithoutIdentity = makeErc1155Transfer(undefined, [
      { tokenId: '0x87', value: '0x1' }
    ]);
    const { service, batchUpsertTransactions, enhanceTransactionValues } =
      createService([
        [transferWithoutIdentity, { ...transferWithoutIdentity }]
      ]);

    await expect(
      service.getAndSaveTransactionsForContract(CONTRACT, 1, 1)
    ).rejects.toThrow('without uniqueId');

    expect(enhanceTransactionValues).not.toHaveBeenCalled();
    expect(batchUpsertTransactions).not.toHaveBeenCalled();
  });

  it('retains boundary-block identities while pruning committed blocks', async () => {
    const blockOneEvent = makeErc1155Transfer(
      'block-1-event',
      [{ tokenId: '0x87', value: '0x1' }],
      '0x1'
    );
    const blockTwoEvent = makeErc1155Transfer(
      'block-2-event',
      [{ tokenId: '0xfe', value: '0x1' }],
      '0x2'
    );
    const blockThreeEvent = makeErc1155Transfer(
      'block-3-event',
      [{ tokenId: '0x12c', value: '0x1' }],
      '0x3'
    );
    const {
      service,
      batchUpsertTransactions,
      enhanceTransactionValues,
      getAssetTransfers
    } = createService([
      [blockOneEvent, blockTwoEvent],
      [{ ...blockTwoEvent }, blockThreeEvent],
      []
    ]);

    await service.getAndSaveTransactionsForContract(CONTRACT, 1, 3);

    expect(enhanceTransactionValues.mock.calls).toHaveLength(3);
    expect(
      enhanceTransactionValues.mock.calls.map((call) =>
        call[0].map(({ block, token_id, token_count }) => ({
          block,
          token_id,
          token_count
        }))
      )
    ).toEqual([
      [{ block: 1, token_id: 135, token_count: 1 }],
      [{ block: 2, token_id: 254, token_count: 1 }],
      [{ block: 3, token_id: 300, token_count: 1 }]
    ]);
    expect(batchUpsertTransactions).toHaveBeenCalledTimes(3);
    getAssetTransfers.mock.calls.forEach(([params]) => {
      expect(params.order).toBe('asc');
      expect(params.toBlock).toBe('0x3');
      expect(params.excludeZeroValue).toBeUndefined();
    });
  });

  it('discovers and saves supported zero-value ERC1155 initialization transfers', async () => {
    const initializationTransfer = makeErc1155Transfer('event-1', [
      { tokenId: '0x211', value: '0x0' }
    ]);
    initializationTransfer.from = ZERO_ADDRESS;
    const {
      service,
      batchUpsertTransactions,
      enhanceTransactionValues,
      getAssetTransfers
    } = createService([[initializationTransfer]]);

    await service.getAndSaveTransactionsForContract(CONTRACT, 1, 1);

    expect(getAssetTransfers.mock.calls[0][0].excludeZeroValue).toBeUndefined();
    expect(enhanceTransactionValues.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        from_address: initializationTransfer.from,
        token_id: 529,
        token_count: 0
      })
    ]);
    expect(batchUpsertTransactions.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        from_address: initializationTransfer.from,
        token_id: 529,
        token_count: 0
      })
    ]);
  });

  it('uses Alchemy indexed state when tailing the chain', async () => {
    const { service, getAssetTransfers } = createService([[]]);

    await service.getAndSaveTransactionsForContract(CONTRACT, 1, null);

    expect(getAssetTransfers).toHaveBeenCalledWith(
      expect.objectContaining({ fromBlock: '0x1', toBlock: 'indexed' })
    );
  });

  it('uses Alchemy indexed state when an untyped caller omits endBlock', async () => {
    const { service, getAssetTransfers } = createService([[]]);

    await service.getAndSaveTransactionsForContract(
      CONTRACT,
      1,
      undefined as unknown as null
    );

    expect(getAssetTransfers).toHaveBeenCalledWith(
      expect.objectContaining({ fromBlock: '0x1', toBlock: 'indexed' })
    );
  });

  it('saves the receipt-reconciled token count returned by enhancement', async () => {
    const firstCandidate = makeErc1155Transfer('event-1', [
      { tokenId: '0x87', value: '0x1' }
    ]);
    const secondCandidate = makeErc1155Transfer('event-2', [
      { tokenId: '0x87', value: '0x1' }
    ]);
    const { service, batchUpsertTransactions, enhanceTransactionValues } =
      createService([[firstCandidate, secondCandidate]]);
    enhanceTransactionValues.mockImplementationOnce(async (transactions) =>
      transactions.map((transaction) => ({
        ...transaction,
        token_count: 1
      }))
    );

    await service.getAndSaveTransactionsForContract(CONTRACT, 1, 1);

    expect(enhanceTransactionValues.mock.calls[0][0]).toEqual([
      expect.objectContaining({ token_id: 135, token_count: 2 })
    ]);
    expect(batchUpsertTransactions.mock.calls[0][0]).toEqual([
      expect.objectContaining({ token_id: 135, token_count: 1 })
    ]);
  });

  it('does not upsert when bidirectional receipt reconciliation fails', async () => {
    const transfer = makeErc1155Transfer('event-1', [
      { tokenId: '0x87', value: '0x1' }
    ]);
    const { service, batchUpsertTransactions, enhanceTransactionValues } =
      createService([[transfer]]);
    enhanceTransactionValues.mockRejectedValueOnce(
      new Error('No Alchemy transaction row for receipt transfer')
    );

    await expect(
      service.getAndSaveTransactionsForContract(CONTRACT, 1, 1)
    ).rejects.toThrow('No Alchemy transaction row for receipt transfer');

    expect(batchUpsertTransactions).not.toHaveBeenCalled();
  });

  it('does not reserve an identity for a transfer that maps to no rows', async () => {
    const emptyTransfer = makeErc1155Transfer('event-1', []);
    const validTransfer = makeErc1155Transfer('event-1', [
      { tokenId: '0x87', value: '0x1' }
    ]);
    const { service, batchUpsertTransactions } = createService([
      [emptyTransfer],
      [validTransfer]
    ]);

    await service.getAndSaveTransactionsForContract(CONTRACT, 1, 1);

    expect(batchUpsertTransactions.mock.calls[0][0]).toEqual([
      expect.objectContaining({ token_id: 135, token_count: 1 })
    ]);
  });
});
