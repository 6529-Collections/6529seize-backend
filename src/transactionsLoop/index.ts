import * as sentryContext from '../sentry.context';
import { Transaction } from '../entities/ITransaction';
import { Logger } from '../logging';
import {
  transactionsDiscoveryService,
  TRANSACTIONS_DISCOVERY_NETWORK
} from '../transactions/transactions-discovery.service';
import { publishPendingMintPricingAlerts } from '@/transactions/unverified-mint-pricing-alerts';
import { getRpcChainId } from '@/ethereum-rpc/ethereum-rpc-network';
import { doInDbContext } from '../secrets';
import { numbers } from '../numbers';
import { getDropForgePolicy } from '@/drop-forge/drop-forge.policy';
import { TransactionScanCheckpoint } from '@/entities/ITransactionScanCheckpoint';
import { UnverifiedMintPricingAlertEntity } from '@/entities/IUnverifiedMintPricingAlert';
import {
  checkpointTransactionScan,
  needsDropForgeCoverage
} from '@/transactions/transaction-scan-checkpoint';
import { getEthereumRpcProvider } from '@/ethereum-rpc/ethereum-rpc-provider';

const logger = Logger.get('TRANSACTIONS_LOOP');

export const handler = sentryContext.wrapLambdaHandler(async () => {
  await doInDbContext(
    async () => {
      const contract = process.env.TRANSACTIONS_CONTRACT_ADDRESS as string;
      if (!contract) {
        throw new Error(
          'TRANSACTIONS_CONTRACT_ADDRESS env variable is not set'
        );
      }

      try {
        await discoverTransactions(contract);
      } finally {
        await publishPendingMintPricingAlerts({
          chainId: getRpcChainId(TRANSACTIONS_DISCOVERY_NETWORK),
          contract
        });
      }
    },
    {
      logger,
      entities: [
        Transaction,
        TransactionScanCheckpoint,
        UnverifiedMintPricingAlertEntity
      ]
    }
  );
});

async function discoverTransactions(contract: string): Promise<void> {
  const startingBlock = numbers.parseIntOrNull(
    process.env.TRANSACTIONS_LOOP_START_BLOCK
  );
  const endBlock = numbers.parseIntOrNull(
    process.env.TRANSACTIONS_LOOP_END_BLOCK
  );
  await transactionsDiscoveryService.getAndSaveTransactionsForContract(
    contract,
    startingBlock,
    endBlock
  );
  try {
    const policy = process.env.DROP_FORGE_STAGE ? getDropForgePolicy() : null;
    if (
      policy?.chainId === 1 &&
      contract.toLowerCase() === policy.creator.toLowerCase() &&
      startingBlock === null &&
      endBlock === null &&
      (await needsDropForgeCoverage(policy.chainId, contract))
    ) {
      await checkpointTransactionScan(
        policy.chainId,
        contract,
        getEthereumRpcProvider(policy.chainId),
        (start, end) =>
          transactionsDiscoveryService.getAndSaveTransactionsForContract(
            contract,
            start,
            end
          )
      );
    }
  } catch (error) {
    logger.warn('Drop Forge finalized transaction scan failed');
    sentryContext.captureException(error);
  }
}
