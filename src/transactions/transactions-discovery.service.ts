import { GRADIENT_CONTRACT } from '@/constants';
import { applyGradientSettlements } from '@/transactions/gradient-dutch-sales';
import {
  transactionsDb,
  TransactionsDiscoveryDb
} from './transactions.discovery.db';
import {
  Alchemy,
  AssetTransfersCategory,
  AssetTransfersWithMetadataParams,
  AssetTransfersWithMetadataResult,
  SortingOrder,
  fromHex
} from '@/alchemy-sdk';
import { getAlchemyInstance } from '../alchemy';
import { getRpcChainId, Network } from '@/ethereum-rpc/ethereum-rpc-network';
import { Logger } from '../logging';
import { Transaction } from '../entities/ITransaction';
import {
  findDiscoveredTransactionValues,
  ReportUnverifiedMintPricing
} from '../transaction_values';
import { isConfigured as isPriorityWaveConfigured } from '@/priority-alerts.context';
import {
  collectUnverifiedMintPricing,
  reportUnconfiguredMintPricing
} from './unverified-mint-pricing-alerts';
import { consolidateTransactions } from '../db';
import { Time } from '../time';
import { discoverEns } from '../ens';

export class TransactionsDiscoveryService {
  private readonly logger = Logger.get(TransactionsDiscoveryService.name);

  constructor(
    private readonly transactionsDb: TransactionsDiscoveryDb,
    private readonly getAlchemyInstance: () => Alchemy,
    private readonly enhanceTransactionValues: (
      transactions: Transaction[],
      onUnverifiedMintPricing: ReportUnverifiedMintPricing,
      network: Network
    ) => Promise<Transaction[]>,
    private readonly reportMintPricing = reportUnconfiguredMintPricing
  ) {}

  async getAndSaveTransactionsForContract(
    contract: string,
    startingBlock: number | null,
    endBlock: number | null
  ): Promise<void> {
    const now = new Date();
    startingBlock =
      startingBlock ?? (await this.getBlockFromWhichToSearchFor(contract));
    this.logger.info(
      `Discovering new transactions for contract ${contract}. Looking from block ${startingBlock} to block ${endBlock}.`
    );
    const alchemy = this.getAlchemyInstance();
    const network = alchemy.config.network;
    for await (const transactionsFullBlock of this.getTransactionsFullBlocks(
      alchemy,
      contract,
      startingBlock,
      endBlock
    )) {
      if (transactionsFullBlock.length) {
        const start = Time.now();
        const minBlock = transactionsFullBlock.at(0)?.block;
        const maxBlock = transactionsFullBlock.at(-1)?.block;
        const mergedTransactions = this.mergeTransactions(
          transactionsFullBlock
        );
        // Receipt reconciliation must run after this semantic merge so each
        // row represents the complete transfer amount for its ownership key.
        const unverifiedPricing = new Map<Transaction, readonly string[]>();
        const transactions = await this.enhanceTransactionValues(
          mergedTransactions,
          (row, categories) => unverifiedPricing.set(row, categories),
          network
        );
        if (
          network === Network.ETH_MAINNET &&
          contract.toLowerCase() === GRADIENT_CONTRACT
        ) {
          applyGradientSettlements(transactions);
        }
        const savedRows = consolidateTransactions(transactions);
        const affected = collectUnverifiedMintPricing(
          savedRows,
          unverifiedPricing
        );
        const queueAlerts = isPriorityWaveConfigured();
        const affectedHashes = new Set(affected.map((mint) => mint.tx_hash));
        const savedHashes = new Set(
          savedRows.map((row) => row.transaction.toLowerCase())
        );
        await this.transactionsDb.batchUpsertTransactions(
          savedRows,
          queueAlerts
            ? {
                chainId: getRpcChainId(network),
                contract,
                mints: affected,
                resolvedHashes: Array.from(savedHashes).filter(
                  (hash) => !affectedHashes.has(hash)
                )
              }
            : undefined
        );
        this.logger.info(
          `Saved ${
            transactions.length
          } transactions (blocks ${minBlock}-${maxBlock}) in ${start.diffFromNow()}`
        );
        if (affected.length > 0 && !queueAlerts) {
          this.reportMintPricing(contract, affected);
        }
        this.logger.info(`Registering new addresses for ENS`);
        const ensStart = Time.now();
        await discoverEns(now);
        this.logger.info(
          `New addresses registered for ENS in ${ensStart.diffFromNow()}`
        );
      }
    }
    this.logger.info(
      `Transactions discovery complete for contract ${contract}`
    );
  }

  // Gets transactions from alchemy and yields them in batches. It never yields non-complete blocks data.
  // Finishes if it has gotten to current block and there are no more transactions.
  private async *getTransactionsFullBlocks(
    alchemy: Alchemy,
    contract: string,
    startingBlock: number,
    endBlock: number | null
  ): AsyncGenerator<Transaction[], void, void> {
    let pageKey: string | undefined = undefined;
    let transactionsBuffer: Transaction[] = [];
    const seenTransferIds = new Map<string, number>();
    let timer = Time.now(); // For measuring time between each yield
    do {
      const alchemyParams = this.getAlchemyAssetTransfersParams(
        startingBlock,
        endBlock,
        contract,
        pageKey
      );
      const { transfers, pageKey: nextPageKey } =
        await alchemy.core.getAssetTransfers(alchemyParams);

      const { transactions: newTransactions, duplicateCount } =
        this.mapNewAlchemyTransfers(transfers, seenTransferIds);
      transactionsBuffer.push(...newTransactions);
      if (duplicateCount > 0) {
        this.logger.info(
          `Ignored ${duplicateCount} duplicate Alchemy transfer events`
        );
      }
      const indexUntilWhichToCommit = !nextPageKey
        ? transactionsBuffer.length - 1
        : this.getLastFullBlockIndex(transactionsBuffer);
      if (indexUntilWhichToCommit >= 0) {
        const transactionsToFlush = transactionsBuffer.slice(
          0,
          indexUntilWhichToCommit + 1
        );
        transactionsBuffer = transactionsBuffer.slice(
          indexUntilWhichToCommit + 1
        );
        this.forgetCommittedAlchemyTransfers(
          seenTransferIds,
          transactionsBuffer.at(0)?.block
        );
        yield transactionsToFlush;
        this.logger.info(
          `Found and processed ${
            transactionsToFlush.length
          } transactions in ${timer.diffFromNow()}`
        );
        timer = Time.now(); // reset timer
      }
      pageKey = nextPageKey;
    } while (pageKey);
  }

  private mapNewAlchemyTransfers(
    transfers: AssetTransfersWithMetadataResult[],
    seenTransferIds: Map<string, number>
  ): { transactions: Transaction[]; duplicateCount: number } {
    const transactions: Transaction[] = [];
    let duplicateCount = 0;

    transfers.forEach((transfer) => {
      const mappedTransactions =
        this.mapAlchemyTransferToTransactionEntities(transfer);
      if (!mappedTransactions.length) {
        return;
      }
      const transferId = this.getRequiredAlchemyTransferId(transfer);
      if (
        !this.isNewAlchemyTransfer(
          transferId,
          transfer.blockNum,
          seenTransferIds
        )
      ) {
        duplicateCount++;
        return;
      }
      transactions.push(...mappedTransactions);
    });

    return { transactions, duplicateCount };
  }

  private getRequiredAlchemyTransferId(
    transfer: AssetTransfersWithMetadataResult
  ): string {
    const transferId = transfer.uniqueId?.trim().toLowerCase();
    if (!transferId) {
      throw new Error(
        `Alchemy returned a mappable transfer without uniqueId for transaction ${transfer.hash}; refusing to advance the contract checkpoint`
      );
    }
    return transferId;
  }

  private isNewAlchemyTransfer(
    transferId: string,
    blockNum: string,
    seenTransferIds: Map<string, number>
  ): boolean {
    if (seenTransferIds.has(transferId)) {
      return false;
    }

    const block = fromHex(blockNum);
    if (Number.isFinite(block)) {
      seenTransferIds.set(transferId, block);
    }
    return true;
  }

  private forgetCommittedAlchemyTransfers(
    seenTransferIds: Map<string, number>,
    firstPendingBlock: number | undefined
  ): void {
    if (firstPendingBlock === undefined) {
      seenTransferIds.clear();
      return;
    }

    seenTransferIds.forEach((block, transferId) => {
      // Results are explicitly requested in ascending block order. Keep the
      // boundary block because Alchemy can split one block across pages.
      if (block < firstPendingBlock) {
        seenTransferIds.delete(transferId);
      }
    });
  }

  private getLastFullBlockIndex(transactions: Transaction[]) {
    for (let i = transactions.length - 1; i >= 1; i--) {
      if (transactions[i].block !== transactions[i - 1].block) {
        return i - 1;
      }
    }
    return -1;
  }

  private getAlchemyAssetTransfersParams(
    startingBlock: number,
    endBlock: number | null,
    contract: string,
    pageKey?: string
  ): AssetTransfersWithMetadataParams {
    const startingBlockHex = `0x${startingBlock.toString(16)}`;
    const toBlock =
      typeof endBlock === 'number' ? `0x${endBlock.toString(16)}` : 'indexed';
    return {
      category: [AssetTransfersCategory.ERC1155, AssetTransfersCategory.ERC721],
      contractAddresses: [contract],
      order: SortingOrder.ASCENDING,
      withMetadata: true,
      maxCount: 150,
      fromBlock: startingBlockHex,
      toBlock,
      pageKey: pageKey
    };
  }

  private async getBlockFromWhichToSearchFor(
    contract: string
  ): Promise<number> {
    const latestBlock =
      await this.transactionsDb.getLatestTransactionsBlockForContract(contract);
    return latestBlock + 1;
  }

  private mapAlchemyTransferToTransactionEntities(
    t: AssetTransfersWithMetadataResult
  ): Transaction[] {
    if (t.erc721TokenId) {
      const tokenId = parseInt(t.erc721TokenId, 16);
      const tokenCount = 1;
      if (t.to && t.rawContract.address) {
        return [
          {
            created_at: new Date(),
            transaction: t.hash,
            block: fromHex(t.blockNum),
            transaction_date: new Date(t.metadata.blockTimestamp),
            from_address: t.from,
            to_address: t.to,
            contract: t.rawContract.address,
            token_id: tokenId,
            token_count: tokenCount,
            value: 0,
            primary_proceeds: 0,
            royalties: 0,
            gas_gwei: 0,
            gas_price: 0,
            gas_price_gwei: 0,
            gas: 0,
            eth_price_usd: 0,
            value_usd: 0,
            gas_usd: 0
          }
        ];
      }
    } else if (t.erc1155Metadata) {
      return t.erc1155Metadata
        .map((md) => {
          const tokenId = parseInt(md.tokenId, 16);
          const tokenCount = parseInt(md.value, 16);
          if (t.to && t.rawContract.address) {
            return {
              created_at: new Date(),
              transaction: t.hash,
              block: fromHex(t.blockNum),
              transaction_date: new Date(t.metadata.blockTimestamp),
              from_address: t.from,
              to_address: t.to,
              contract: t.rawContract.address,
              token_id: tokenId,
              token_count: tokenCount,
              value: 0,
              royalties: 0,
              primary_proceeds: 0,
              gas_gwei: 0,
              gas_price: 0,
              gas_price_gwei: 0,
              gas: 0,
              eth_price_usd: 0,
              value_usd: 0,
              gas_usd: 0
            };
          }
          return null;
        })
        .filter((t: Transaction | null) => t !== null) as Transaction[];
    }
    this.logger.warn(
      `Could not map transaction ${t.hash}. It was for neither ERC721 nor ERC1155.`
    );
    return [];
  }

  private mergeTransactions(transactions: Transaction[]): Transaction[] {
    const transactionMap = new Map<string, Transaction>();

    for (const tx of transactions) {
      const key =
        `${tx.transaction}-${tx.from_address}-${tx.to_address}-${tx.contract}-${tx.token_id}`.toLowerCase();

      if (transactionMap.has(key)) {
        transactionMap.get(key)!.token_count += tx.token_count;
      } else {
        transactionMap.set(key, { ...tx });
      }
    }

    return Array.from(transactionMap.values());
  }
}

export const TRANSACTIONS_DISCOVERY_NETWORK = Network.ETH_MAINNET;

export const transactionsDiscoveryService = new TransactionsDiscoveryService(
  transactionsDb,
  () => getAlchemyInstance(TRANSACTIONS_DISCOVERY_NETWORK),
  findDiscoveredTransactionValues
);
