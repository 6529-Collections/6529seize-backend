import {
  RecoveryChain,
  RecoveryEvidence,
  verifyRecoveryMints
} from '@/drop-forge/drop-forge.recovery-chain';
import {
  Interface,
  isError,
  JsonRpcProvider,
  Transaction,
  ZeroAddress,
  Result
} from 'ethers';
import { DropForgeConfig } from '@/drop-forge/drop-forge.config';
import { launchActionConfirmations } from '@/drop-forge/drop-forge.policy';
import type { LaunchAttempt } from '@/drop-forge/drop-forge.attempt';
import {
  LaunchAction,
  LaunchData,
  LaunchRpcReadError,
  LaunchRpcUnavailableError,
  LaunchSafetyError,
  LaunchWalletBlockError,
  RecoveryAttempt,
  SupplyEvidence,
  SupplyEvidenceError,
  assertPhaseScopedPlan,
  isLaunchActionSettled,
  transactionAirdropRecipients
} from '@/drop-forge/drop-forge.types';
import { getEthereumRpcProvider } from '@/ethereum-rpc/ethereum-rpc-provider';
import { isRetryableProviderError } from '@/ethereum-rpc/ethereum-rpc-client';
import { isTransientRpcInternalError } from '@/ethereum-rpc/transient-rpc-retry';
import {
  artistPaymentQuote,
  assertPaymentQuote,
  verifyPaymentTiming
} from '@/drop-forge/drop-forge.payment';
import {
  assertResearchTiming,
  hasOutstandingResearchPrerequisites,
  isResearchAirdrop,
  manualResearchReceiptBlock,
  researchAirdropAmount,
  verifyResearchSupply
} from '@/drop-forge/drop-forge.research';
import { verifyIndexedSupply } from '@/drop-forge/drop-forge.supply';

export async function rpcWithDeadline<T>(request: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new LaunchRpcReadError('RPC verification timed out')),
          10000
        );
      })
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function isProviderAccessDenied(error: unknown): boolean {
  if (!isError(error, 'SERVER_ERROR')) return false;
  const status: unknown =
    error.response?.statusCode ?? error.info?.responseStatus;
  return (
    status === 401 ||
    status === 403 ||
    (typeof status === 'string' && /^(401|403)(?:\s|$)/.test(status))
  );
}

const params =
  '(uint32 totalMax,uint32 walletMax,uint48 startDate,uint48 endDate,uint8 storageProtocol,bytes32 merkleRoot,string location,uint256 cost,address paymentReceiver,address erc20,address signingAddress)';
export const claimAbi = new Interface([
  `function initializeClaim(address,uint256,${params})`,
  `function updateClaim(address,uint256,${params})`,
  'function airdrop(address,uint256,address[],uint256[])',
  'function getClaim(address,uint256) view returns ((uint32 total,uint32 totalMax,uint32 walletMax,uint48 startDate,uint48 endDate,uint8 storageProtocol,bytes32 merkleRoot,string location,uint256 tokenId,uint256 cost,address paymentReceiver,address erc20,address signingAddress))',
  'error ClaimNotInitialized()'
]);
const adminAbi = new Interface([
  'function isAdmin(address) view returns (bool)'
]);
export interface ChainReceipt {
  status: number | null;
  blockNumber: number;
  blockHash: string;
  confirmations: number;
  fee_wei?: string;
}
export interface LaunchChain {
  verifySettlement?(
    data: LaunchData,
    action: LaunchAction,
    hash: string,
    receipt: ChainReceipt
  ): Promise<void>;
  inspectPayment?(
    data: LaunchData,
    action: LaunchAction,
    hash: string
  ): Promise<ChainReceipt | null>;
  now(): Promise<number>;
  remainingEditions?(data: LaunchData): Promise<number>;
  nonce(address: string, pending: boolean): Promise<number>;
  prepare(
    data: LaunchData,
    action: LaunchAction,
    artistPaymentCap?: bigint,
    attempt?: LaunchAttempt
  ): Promise<string>;
  receipt(hash: string): Promise<ChainReceipt | null>;
  broadcast(raw: string): Promise<void>;
  verify(
    data: LaunchData,
    action: LaunchAction,
    captureSupply?: boolean,
    artistPaymentCap?: bigint
  ): Promise<void>;
  inspectTransaction?(
    contract: string,
    claim: number,
    hash: string,
    sender?: string
  ): Promise<{
    calldata: string;
    receipt: ChainReceipt | null;
    nonce?: number;
  }>;
  inspectRecovery?(hash: string): Promise<string>;
  prepareRecovery?(
    data: LaunchData,
    action: LaunchAction,
    operation: 'SPEED_UP' | 'CANCEL',
    artistPaymentCap?: bigint
  ): Promise<string>;
  recoveryEvidence?(
    data: LaunchData,
    action: LaunchAction,
    attempt: RecoveryAttempt
  ): Promise<RecoveryEvidence | null>;
  completed?(
    data: LaunchData,
    action: LaunchAction
  ): Promise<{ total: number; metadata?: string } | null>;
}
export function encodeLaunchAction(
  data: LaunchData,
  action: LaunchAction
): string {
  if (action.kind === 'AIRDROP') {
    const recipients = transactionAirdropRecipients(action);
    return claimAbi.encodeFunctionData('airdrop', [
      data.contract,
      data.claim_id,
      recipients.map((row) => row.address),
      recipients.map((row) => row.amount)
    ]);
  }
  const phase = data.phases[action.phase];
  return claimAbi.encodeFunctionData(
    action.kind === 'INITIALIZE' ? 'initializeClaim' : 'updateClaim',
    [
      data.contract,
      data.claim_id,
      [
        data.edition_size,
        0,
        phase.start,
        phase.end,
        2,
        phase.root,
        action.target_metadata ?? data.metadata,
        phase.price_wei,
        data.receiver,
        ZeroAddress,
        ZeroAddress
      ]
    ]
  );
}

export async function creatorAdmin(
  provider: JsonRpcProvider,
  creator: string,
  wallet: string
): Promise<boolean> {
  const result = await rpcWithDeadline(
    provider.call({
      to: creator,
      data: adminAbi.encodeFunctionData('isAdmin', [wallet])
    })
  );
  return adminAbi.decodeFunctionResult('isAdmin', result)[0] === true;
}

export function claimRemaining(
  data: Pick<LaunchData, 'claim_id' | 'edition_size'>,
  claim: Result | null
): number {
  const total = Number(claim?.total);
  if (
    !claim ||
    Number(claim.tokenId) !== data.claim_id ||
    Number(claim.totalMax) !== data.edition_size ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    total > data.edition_size
  )
    throw new LaunchSafetyError(
      'On-chain supply does not match the frozen claim'
    );
  return data.edition_size - total;
}

export async function readDropForgeClaim(
  provider: JsonRpcProvider,
  data: Pick<LaunchData, 'contract' | 'claim_id' | 'proxy'>,
  blockTag?: number
): Promise<Result | null> {
  try {
    const result = await rpcWithDeadline(
      provider.call({
        to: data.proxy,
        blockTag,
        data: claimAbi.encodeFunctionData('getClaim', [
          data.contract,
          data.claim_id
        ])
      })
    );
    return claimAbi.decodeFunctionResult('getClaim', result)[0] as Result;
  } catch (error) {
    if (
      isError(error, 'CALL_EXCEPTION') &&
      (error.data === claimAbi.getError('ClaimNotInitialized')?.selector ||
        error.reason === 'Claim not initialized')
    )
      return null;
    throw error;
  }
}

export async function readDropForgeReceipt(
  provider: JsonRpcProvider,
  hash: string
): Promise<ChainReceipt | null> {
  const receipt = await rpcWithDeadline(provider.getTransactionReceipt(hash));
  if (!receipt) return null;
  const block = await rpcWithDeadline(provider.getBlock(receipt.blockNumber));
  if (!block?.hash)
    throw new LaunchRpcUnavailableError(
      'Receipt block is unavailable; transaction evidence and wallet reservation retained for retry'
    );
  if (block.hash !== receipt.blockHash) return null;
  return {
    status: receipt.status,
    blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash,
    confirmations: await rpcWithDeadline(receipt.confirmations()),
    fee_wei: (receipt.gasUsed * receipt.gasPrice).toString()
  };
}

export async function inspectDropForgeTransaction(
  config: Pick<DropForgeConfig, 'chainId' | 'proxy' | 'confirmations'>,
  provider: JsonRpcProvider,
  contract: string,
  claim: number,
  hash: string,
  sender?: string,
  readReceipt = (hash: string) => readDropForgeReceipt(provider, hash)
): Promise<{ calldata: string; receipt: ChainReceipt | null; nonce?: number }> {
  const tx = await rpcWithDeadline(provider.getTransaction(hash));
  if (!tx)
    throw new LaunchSafetyError(
      'Manual transaction is not yet available; retain its hash and retry'
    );
  const decoded = claimAbi.parseTransaction({
    data: tx.data,
    value: tx.value
  });
  if (
    tx.chainId !== BigInt(config.chainId) ||
    tx.to?.toLowerCase() !== config.proxy.toLowerCase() ||
    tx.value !== BigInt(0) ||
    !decoded ||
    !['initializeClaim', 'updateClaim', 'airdrop'].includes(decoded.name) ||
    decoded.args[0].toLowerCase() !== contract.toLowerCase() ||
    Number(decoded.args[1]) !== claim ||
    (sender && tx.from.toLowerCase() !== sender.toLowerCase())
  )
    throw new LaunchSafetyError(
      'Manual transaction does not match this wallet, chain, proxy and claim'
    );
  const receipt = await readReceipt(hash);
  if (
    decoded.name === 'airdrop' &&
    receipt?.status === 1 &&
    receipt.confirmations >=
      launchActionConfirmations('AIRDROP', config.confirmations)
  ) {
    const mined = await rpcWithDeadline(provider.getTransactionReceipt(hash));
    if (mined?.blockHash !== receipt.blockHash)
      throw new LaunchSafetyError(
        'Manual airdrop receipt changed during verification'
      );
    const recipients = (decoded.args[2] as string[]).map((address, index) => ({
      address,
      amount: Number(decoded.args[3][index])
    }));
    verifyRecoveryMints(
      { contract, claim_id: claim },
      { recipients },
      mined.logs
    );
  }
  return { calldata: tx.data, receipt, nonce: tx.nonce };
}

export class EthereumLaunchChain implements LaunchChain {
  constructor(
    private readonly config: DropForgeConfig,
    private readonly provider: JsonRpcProvider = getEthereumRpcProvider(
      config.chainId
    )
  ) {}
  async now(): Promise<number> {
    const block = await rpcWithDeadline(this.provider.getBlock('latest'));
    if (!block || Math.abs(Date.now() / 1000 - block.timestamp) > 120)
      throw new LaunchRpcReadError('RPC latest block is stale');
    return block.timestamp;
  }
  async remainingEditions(data: LaunchData): Promise<number> {
    this.assertBinding(data);
    const head = await rpcWithDeadline(this.provider.getBlockNumber());
    const current = await this.readClaim(data, head);
    const remaining = claimRemaining(data, current);
    if (remaining > 0) return remaining;

    // A temporary chain tip must not irreversibly skip the rest of a launch.
    const confirmed = await this.readClaim(
      data,
      Math.max(0, head - this.config.confirmations + 1)
    );
    if (claimRemaining(data, confirmed) !== 0)
      throw new LaunchSafetyError('Waiting for sold-out supply to confirm');
    return 0;
  }

  async nonce(address: string, pending: boolean): Promise<number> {
    return rpcWithDeadline(
      this.provider.getTransactionCount(address, pending ? 'pending' : 'latest')
    );
  }
  receipt(hash: string): Promise<ChainReceipt | null> {
    return readDropForgeReceipt(this.provider, hash);
  }
  async inspectRecovery(hash: string): Promise<string> {
    const tx = await rpcWithDeadline(this.provider.getTransaction(hash));
    if (!tx)
      throw new LaunchSafetyError(
        'Recovery transaction is not available; retain the hash and retry'
      );
    if (![0, 1, 2].includes(tx.type))
      throw new LaunchSafetyError('Unsupported recovery transaction type');
    const raw = Transaction.from({
      type: tx.type,
      to: tx.to,
      chainId: tx.chainId,
      nonce: tx.nonce,
      value: tx.value,
      data: tx.data,
      gasLimit: tx.gasLimit,
      gasPrice: tx.type < 2 ? tx.gasPrice : null,
      maxFeePerGas: tx.maxFeePerGas,
      maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
      accessList: tx.accessList,
      signature: tx.signature
    }).serialized;
    if (Transaction.from(raw).hash !== hash)
      throw new LaunchSafetyError('RPC recovery transaction hash differs');
    return raw;
  }
  async prepareRecovery(
    data: LaunchData,
    action: LaunchAction,
    operation: 'SPEED_UP' | 'CANCEL',
    artistPaymentCap?: bigint
  ): Promise<string> {
    this.assertBinding(data);
    if (
      operation === 'SPEED_UP' &&
      (isResearchAirdrop(action) || action.kind === 'PAY_ARTIST')
    )
      await this.verify(data, action, false, artistPaymentCap);
    return rpcWithDeadline(
      new RecoveryChain(this.config, this.provider).prepare(
        data,
        action,
        operation
      )
    );
  }
  async recoveryEvidence(
    data: LaunchData,
    action: LaunchAction,
    attempt: RecoveryAttempt
  ): Promise<RecoveryEvidence | null> {
    this.assertBinding(data);
    const evidence = await rpcWithDeadline(
      new RecoveryChain(this.config, this.provider).evidence(
        data,
        action,
        attempt
      )
    );
    if (
      evidence?.finalized &&
      evidence.receipt.status === 1 &&
      attempt.operation !== 'CANCEL'
    ) {
      await this.verifySettlement(
        data,
        action,
        attempt.hash!,
        evidence.receipt
      );
    }
    return evidence;
  }
  async broadcast(raw: string): Promise<void> {
    try {
      await rpcWithDeadline(this.provider.broadcastTransaction(raw));
    } catch (error) {
      if (isError(error, 'INSUFFICIENT_FUNDS'))
        throw new LaunchWalletBlockError('INSUFFICIENT_ETH');
      throw error;
    }
  }
  async assertAdmin(wallet: string): Promise<boolean> {
    return creatorAdmin(this.provider, this.config.creator, wallet);
  }

  private async verifyOperationalWallet(
    signer: string,
    unsignedTransaction?: string
  ): Promise<void> {
    if (!(await this.assertAdmin(signer)))
      throw new LaunchWalletBlockError('ADMIN_REQUIRED');
    if (!unsignedTransaction) return;
    const tx = Transaction.from(unsignedTransaction);
    const fee = tx.maxFeePerGas ?? tx.gasPrice ?? BigInt(0);
    const balance = await rpcWithDeadline(this.provider.getBalance(signer));
    if (balance < tx.value + tx.gasLimit * fee)
      throw new LaunchWalletBlockError('INSUFFICIENT_ETH');
  }

  async verify(
    data: LaunchData,
    action: LaunchAction,
    captureSupply = false,
    artistPaymentCap?: bigint
  ): Promise<void> {
    assertPhaseScopedPlan(data);
    this.assertBinding(data);
    await this.verifyOperationalWallet(
      data.signer,
      captureSupply ? undefined : action.unsigned_tx
    );
    if (action.kind === 'PAY_ARTIST') {
      await this.verifyArtistPayment(
        data,
        action,
        captureSupply,
        artistPaymentCap
      );
      return;
    }
    let result: string;
    try {
      result = await rpcWithDeadline(
        this.provider.call({
          to: data.proxy,
          data: claimAbi.encodeFunctionData('getClaim', [
            data.contract,
            data.claim_id
          ])
        })
      );
    } catch (error) {
      if (
        isError(error, 'CALL_EXCEPTION') &&
        (error.data === claimAbi.getError('ClaimNotInitialized')?.selector ||
          error.reason === 'Claim not initialized')
      ) {
        if (action.kind === 'INITIALIZE') return;
        throw new LaunchSafetyError(
          'Claim is not initialized; this action is not ready'
        );
      }
      throw error;
    }
    if (action.kind === 'INITIALIZE')
      throw new LaunchSafetyError(
        'Claim is already initialized; automatic adoption is prohibited'
      );
    const claim = claimAbi.decodeFunctionResult('getClaim', result)[0];
    const phase = action.late_delivery
      ? data.phases.find(
          (it) =>
            it.start === Number(claim.startDate) &&
            it.end === Number(claim.endDate) &&
            it.root === claim.merkleRoot
        )
      : this.requiredPhase(data, action, claim);
    if (!phase)
      throw new LaunchSafetyError(
        'Current mint configuration is outside the frozen launch'
      );
    const equalAddress = (actual: string, expected: string) =>
      actual.toLowerCase() === expected.toLowerCase();
    const matches = [
      Number(claim.tokenId) === data.claim_id,
      Number(claim.totalMax) === data.edition_size,
      Number(claim.walletMax) === 0,
      Number(claim.startDate) === phase.start,
      Number(claim.endDate) === phase.end,
      Number(claim.storageProtocol) === 2,
      claim.merkleRoot === phase.root,
      claim.location === data.metadata,
      claim.cost.toString() === phase.price_wei,
      equalAddress(claim.paymentReceiver, data.receiver),
      equalAddress(claim.erc20, ZeroAddress),
      equalAddress(claim.signingAddress, ZeroAddress)
    ].every(Boolean);
    if (!matches)
      throw new LaunchSafetyError(
        'Claim configuration changed outside this launch'
      );
    if (isResearchAirdrop(action))
      await this.verifyResearchAccounting(data, action, Number(claim.total));
    if (action.late_delivery) {
      await this.verifyLateDelivery(
        data,
        action,
        Number(claim.total),
        captureSupply
      );
      return;
    }
    await this.verifySupply(data, action, Number(claim.total), captureSupply);
  }

  private requiredPhase(
    data: LaunchData,
    action: LaunchAction,
    claim: Result
  ): LaunchData['phases'][number] | undefined {
    if (action.kind !== 'UPDATE') return data.phases[action.phase];
    // A skipped earlier update must not prevent a later scheduled group from
    // advancing a compatible initialized claim while the earlier window is closed.
    const index = data.phases.findIndex(
      (phase) =>
        phase.start === Number(claim.startDate) &&
        phase.end === Number(claim.endDate) &&
        phase.root === claim.merkleRoot
    );
    if (index < 0 || index >= action.phase) return undefined;
    return data.phases[index];
  }

  private async verifyLateDelivery(
    data: LaunchData,
    action: LaunchAction,
    total: number,
    capture: boolean
  ): Promise<void> {
    if (
      action.kind !== 'AIRDROP' ||
      (await this.now()) < data.phases.at(-1)!.end
    )
      throw new LaunchSafetyError(
        'Outstanding allocations can be delivered only after all minting closes'
      );
    if (isResearchAirdrop(action)) {
      verifyResearchSupply(data, action, total, await this.now(), capture);
      return;
    }
    const remaining = transactionAirdropRecipients(action).reduce(
      (sum, row) => sum + row.amount,
      0
    );
    if (remaining <= 0 || total + remaining > data.edition_size)
      throw new LaunchSafetyError(
        'Outstanding allocations exceed remaining edition supply'
      );
    if (capture) action.expected_supply = total;
    if (action.expected_supply !== total)
      throw new LaunchSafetyError(
        'Claim supply changed before recovery delivery'
      );
  }
  private expectedAirdropSupply(
    action: LaunchAction,
    phaseActions: LaunchAction[]
  ): number {
    const update = phaseActions.find((it) => it.kind === 'UPDATE');
    const baseline =
      action.phase === 0
        ? 0
        : (update?.airdrop_baseline ?? update?.expected_supply);
    if (baseline === undefined || (update && update.state !== 'CONFIRMED'))
      throw new LaunchSafetyError(
        'Phase supply checkpoint is missing or unconfirmed'
      );
    return (
      baseline +
      phaseActions
        .filter((it) => it.kind === 'AIRDROP' && it.state === 'CONFIRMED')
        .reduce(
          (sum, it) =>
            sum +
            it.recipients.reduce((n, row) => n + row.amount, 0) -
            (it.unfilled_tokens ?? 0),
          0
        ) +
      phaseActions
        .filter((it) => it.kind === 'AIRDROP' && it.state !== 'CONFIRMED')
        .reduce((sum, it) => sum + (it.credited_tokens ?? 0), 0)
    );
  }
  private async verifySupply(
    data: LaunchData,
    action: LaunchAction,
    total: number,
    capture: boolean
  ): Promise<void> {
    if (isResearchAirdrop(action)) {
      verifyResearchSupply(data, action, total, await this.now(), capture);
      return;
    }
    const phaseActions = data.actions.filter((it) => it.phase === action.phase);
    let expected = action.expected_supply;
    if (action.kind === 'METADATA') return;
    if (action.kind === 'AIRDROP') {
      expected = this.expectedAirdropSupply(action, phaseActions);
    }
    if (expected !== undefined && total !== expected)
      throw new LaunchSafetyError(
        'Claim supply changed before the planned transaction'
      );
    const fixed = phaseActions.filter(
      (it) =>
        it.kind === 'AIRDROP' &&
        !it.ranked_subscription &&
        !isLaunchActionSettled(it)
    );
    const deliveries = action.ranked_subscription ? [...fixed, action] : fixed;
    const remaining = deliveries.reduce(
      (sum, it) =>
        transactionAirdropRecipients(it).reduce(
          (count, row) => count + row.amount,
          sum
        ),
      0
    );
    if (total + remaining > data.edition_size)
      throw new LaunchSafetyError(
        'Remaining phase airdrops exceed available edition supply'
      );
    // Capture real mints from the preceding phase once, while its window is
    // closed. Persist this checkpoint with the reserved unsigned transaction.
    if (capture || action.state === 'RESERVED') {
      const now = await this.now();
      if (
        now < action.due ||
        (action.kind === 'AIRDROP' && now >= data.phases[action.phase].start)
      )
        throw new LaunchSafetyError(
          'Phase transaction is outside its closed minting gap'
        );
    }
    if (capture) {
      action.expected_supply = total;
      if (action.kind === 'UPDATE')
        action.airdrop_baseline =
          total -
          phaseActions.reduce((sum, it) => sum + (it.credited_tokens ?? 0), 0);
    }
  }
  private async verifyResearchAccounting(
    data: LaunchData,
    action: LaunchAction,
    total: number
  ): Promise<void> {
    const evidence = await this.verifiedSupply(data, action);
    if (evidence.rpc_total !== total)
      throw new SupplyEvidenceError(
        { ...evidence, status: 'WAITING' },
        'Live supply differs from finalized accounting; defer Research'
      );
  }

  private assertBinding(data: LaunchData): void {
    if (
      data.chain_id !== this.config.chainId ||
      data.contract !== this.config.creator ||
      data.signer !== this.config.signer ||
      data.proxy !== this.config.proxy ||
      data.receiver !== this.config.receiver
    )
      throw new LaunchSafetyError(
        'Runtime configuration differs from the frozen launch'
      );
  }
  readClaim(
    data: Pick<LaunchData, 'contract' | 'claim_id' | 'proxy'>,
    blockTag?: number
  ): Promise<Result | null> {
    return readDropForgeClaim(this.provider, data, blockTag);
  }
  inspectTransaction(
    contract: string,
    claim: number,
    hash: string,
    sender?: string
  ): Promise<{
    calldata: string;
    receipt: ChainReceipt | null;
    nonce?: number;
  }> {
    return inspectDropForgeTransaction(
      this.config,
      this.provider,
      contract,
      claim,
      hash,
      sender,
      (txHash) => this.receipt(txHash)
    );
  }
  private async verifyArtistPayment(
    data: LaunchData,
    action: LaunchAction,
    capture: boolean,
    cap?: bigint
  ): Promise<void> {
    verifyPaymentTiming(data, action, await this.now());
    const quote = await this.paymentQuote(data);
    assertPaymentQuote(action, quote, capture);
    if (!cap || BigInt(quote.amount_wei) > cap)
      throw new LaunchSafetyError(
        'Artist payment exceeds the configured payment limit'
      );
  }
  async inspectPaymentSubmission(hash: string, sender: string): Promise<void> {
    const tx = await rpcWithDeadline(this.provider.getTransaction(hash));
    if (!tx)
      throw new LaunchSafetyError(
        'Manual artist payment is not yet visible; retain its hash and retry'
      );
    if (
      tx.chainId !== BigInt(this.config.chainId) ||
      tx.from.toLowerCase() !== sender.toLowerCase() ||
      !tx.to ||
      tx.value <= BigInt(0) ||
      tx.data !== '0x'
    )
      throw new LaunchSafetyError(
        'Manual artist payment must be a direct ETH transfer from this wallet on the configured chain'
      );
  }
  private async paymentQuote(
    data: LaunchData
  ): Promise<NonNullable<LaunchAction['payment']>> {
    const evidence = await this.verifiedSupply(
      data,
      data.actions.find((it) => it.kind === 'PAY_ARTIST')
    );
    try {
      return await artistPaymentQuote(
        data,
        evidence.rpc_total!,
        evidence.block_number!
      );
    } catch (error) {
      throw new SupplyEvidenceError(
        { ...evidence, status: 'WAITING' },
        error instanceof LaunchSafetyError
          ? error.message
          : 'Artist accounting is unavailable'
      );
    }
  }

  async verifiedSupply(
    data: LaunchData,
    action?: LaunchAction,
    minimumBlock = 0
  ): Promise<SupplyEvidence> {
    try {
      const evidence = await rpcWithDeadline(
        verifyIndexedSupply(
          data,
          this.provider,
          async (hash) => {
            const result = await rpcWithDeadline(
              this.provider.send('eth_call', [
                {
                  to: data.proxy,
                  data: claimAbi.encodeFunctionData('getClaim', [
                    data.contract,
                    data.claim_id
                  ])
                },
                { blockHash: hash, requireCanonical: true }
              ])
            );
            const claim = claimAbi.decodeFunctionResult('getClaim', result)[0];
            return {
              total: Number(claim.total),
              edition: Number(claim.totalMax),
              token: Number(claim.tokenId),
              end: Number(claim.endDate)
            };
          },
          minimumBlock
        )
      );
      if (
        data.indexing_delay &&
        evidence.block_number !== undefined &&
        evidence.block_number >= (data.indexing_delay.minimum_block ?? 0)
      )
        delete data.indexing_delay;
      if (action) action.supply_evidence = evidence;
      return evidence;
    } catch (error) {
      const reason =
        error instanceof LaunchSafetyError
          ? error.message
          : 'Supply verification unavailable';
      const failure =
        error instanceof SupplyEvidenceError
          ? error
          : new SupplyEvidenceError(
              { status: 'WAITING', checked_at: Date.now() },
              reason
            );
      if (action) action.supply_evidence = failure.evidence;
      throw failure;
    }
  }

  async previewPostMint(
    data: LaunchData,
    includePayment: boolean
  ): Promise<{
    evidence: SupplyEvidence;
    research: number;
    payment?: Awaited<ReturnType<typeof artistPaymentQuote>>;
  }> {
    const evidence = await this.verifiedSupply(data);
    return {
      evidence,
      research: researchAirdropAmount(evidence.rpc_total!, data.edition_size),
      ...(includePayment
        ? {
            payment: await artistPaymentQuote(
              data,
              evidence.rpc_total!,
              evidence.block_number!
            )
          }
        : {})
    };
  }

  async verifySettlement(
    data: LaunchData,
    action: LaunchAction,
    hash: string,
    receipt: ChainReceipt
  ): Promise<void> {
    if (!isResearchAirdrop(action) && action.kind !== 'PAY_ARTIST') return;
    const evidence = await this.verifiedSupply(
      data,
      action,
      receipt.blockNumber
    );
    if (isResearchAirdrop(action)) {
      const mined = await rpcWithDeadline(
        this.provider.getTransactionReceipt(hash)
      );
      if (mined?.blockHash !== receipt.blockHash)
        throw new LaunchSafetyError(
          'Research receipt changed before delivery verification'
        );
      verifyRecoveryMints(data, action, mined.logs);
      const expected =
        action.expected_supply! +
        transactionAirdropRecipients(action).reduce(
          (sum, row) => sum + row.amount,
          0
        );
      if (evidence.rpc_total !== expected)
        throw new LaunchSafetyError(
          'Confirmed Research supply differs from the expected delivered total; operator reconciliation required'
        );
    } else {
      const proof = await this.inspectPayment(data, action, hash);
      if (proof?.status !== 1 || proof.blockHash !== receipt.blockHash)
        throw new LaunchSafetyError(
          'Artist payment evidence changed before completion'
        );
    }
  }
  async inspectPayment(
    data: LaunchData,
    action: LaunchAction,
    hash: string
  ): Promise<ChainReceipt | null> {
    if ((await this.now()) < data.phases.at(-1)!.end) return null;
    const quote = await this.paymentQuote(data);
    assertPaymentQuote(action, quote, true);
    const tx = await rpcWithDeadline(this.provider.getTransaction(hash));
    if (!tx) return null;
    if (
      tx.chainId !== BigInt(data.chain_id) ||
      tx.to?.toLowerCase() !== quote.recipient.toLowerCase() ||
      tx.value !== BigInt(quote.amount_wei) ||
      tx.data !== '0x'
    )
      throw new LaunchSafetyError(
        'Manual artist payment does not match the exact chain, recipient and amount'
      );
    return this.receipt(hash);
  }
  private async researchCompleted(
    data: LaunchData,
    action: LaunchAction
  ): Promise<{ total: number } | null> {
    assertResearchTiming(data, action, await this.now());
    if (hasOutstandingResearchPrerequisites(data))
      throw new LaunchSafetyError(
        'Reconcile outstanding subscriber, artist and team deliveries before Research top-up'
      );
    const configured = await this.completed(data, {
      ...action,
      kind: 'METADATA',
      target_metadata: data.metadata
    });
    if (!configured)
      throw new LaunchSafetyError(
        'Claim configuration changed before research reconciliation'
      );
    const evidence = await this.verifiedSupply(
      data,
      action,
      manualResearchReceiptBlock(data, action)
    );
    return researchAirdropAmount(evidence.rpc_total!, data.edition_size) === 0
      ? { total: evidence.rpc_total! }
      : null;
  }
  private completedPhase(
    data: LaunchData,
    action: LaunchAction,
    claim: Result
  ): number | null {
    const observedPhase = data.phases.findIndex(
      (phase) =>
        Number(claim.startDate) === phase.start &&
        Number(claim.endDate) === phase.end &&
        claim.merkleRoot === phase.root
    );
    const phaseIndex = action.kind === 'UPDATE' ? action.phase : observedPhase;
    if (action.kind === 'METADATA' && phaseIndex >= 0)
      action.phase = phaseIndex;
    const phase = data.phases[phaseIndex];
    if (!phase)
      throw new LaunchSafetyError(
        'Initialized claim configuration is outside the frozen launch'
      );
    if (action.kind === 'METADATA') {
      if (claim.location !== action.target_metadata) return null;
    } else if (
      Number(claim.startDate) !== phase.start ||
      Number(claim.endDate) !== phase.end ||
      claim.merkleRoot !== phase.root
    ) {
      if (action.kind === 'INITIALIZE')
        throw new LaunchSafetyError(
          'Claim is already initialized with a different configuration; reconcile it rather than initialize again'
        );
      return null;
    }
    return phaseIndex;
  }

  private async readConfirmedConfiguration(
    data: LaunchData,
    confirmations: number
  ): Promise<Result | null> {
    try {
      const head = await rpcWithDeadline(this.provider.getBlockNumber());
      return await this.readClaim(data, Math.max(0, head - confirmations + 1));
    } catch (error) {
      if (isProviderAccessDenied(error)) throw error;
      const retryable = isError(error, 'CALL_EXCEPTION')
        ? isTransientRpcInternalError(error)
        : isRetryableProviderError(error);
      if (!retryable) throw error;
      throw new LaunchRpcUnavailableError(
        'Confirmed claim configuration is temporarily unavailable'
      );
    }
  }

  async completed(
    data: LaunchData,
    action: LaunchAction
  ): Promise<{ total: number; metadata?: string } | null> {
    this.assertBinding(data);
    if (action.kind === 'PAY_ARTIST') {
      if ((await this.now()) < action.due) return null;
      const quote = await this.paymentQuote(data);
      if (BigInt(quote.amount_wei) !== BigInt(0)) return null;
      assertPaymentQuote(action, quote, true);
      return { total: 0 };
    }
    if (isResearchAirdrop(action)) return this.researchCompleted(data, action);
    if (!['INITIALIZE', 'UPDATE', 'METADATA'].includes(action.kind))
      return null;
    const claim = await this.readConfirmedConfiguration(
      data,
      launchActionConfirmations(action.kind, this.config.confirmations)
    );
    if (!claim) return null;
    if (Number(claim.tokenId) !== data.claim_id)
      throw new LaunchSafetyError(
        'Initialized claim token does not match the prepared claim'
      );
    const phaseIndex = this.completedPhase(data, action, claim);
    if (phaseIndex === null) return null;
    const params = [
      Number(claim.totalMax),
      Number(claim.walletMax),
      Number(claim.startDate),
      Number(claim.endDate),
      Number(claim.storageProtocol),
      claim.merkleRoot,
      claim.location,
      claim.cost.toString(),
      claim.paymentReceiver,
      claim.erc20,
      claim.signingAddress
    ];
    const observedAction =
      action.kind === 'INITIALIZE'
        ? {
            ...action,
            phase: phaseIndex,
            target_metadata: String(claim.location)
          }
        : action;
    const intended = claimAbi.parseTransaction({
      data: encodeLaunchAction(data, observedAction)
    })!;
    if (
      claimAbi.encodeFunctionData('updateClaim', [
        data.contract,
        data.claim_id,
        params
      ]) !==
      claimAbi.encodeFunctionData('updateClaim', [
        data.contract,
        data.claim_id,
        intended.args[2]
      ])
    )
      return null;
    return {
      total: Number(claim.total),
      ...(action.kind === 'INITIALIZE'
        ? { metadata: String(claim.location) }
        : {})
    };
  }
  async prepare(
    data: LaunchData,
    action: LaunchAction,
    artistPaymentCap?: bigint,
    attempt?: LaunchAttempt
  ): Promise<string> {
    if (action.kind === 'METADATA') {
      const current = await this.readClaim(data);
      if (!current)
        throw new LaunchSafetyError(
          'Initialize the claim before updating metadata'
        );
      const phase = data.phases.findIndex(
        (it) =>
          it.start === Number(current.startDate) &&
          it.end === Number(current.endDate) &&
          it.root === current.merkleRoot
      );
      if (phase < 0)
        throw new LaunchSafetyError(
          'Current mint configuration is outside the launch plan'
        );
      action.phase = phase;
    }
    await this.verify(data, action, true, artistPaymentCap);
    attempt?.enter('verify_fees_and_nonce');
    const [latest, pending, fee] = await Promise.all([
      this.nonce(data.signer, false),
      this.nonce(data.signer, true),
      rpcWithDeadline(this.provider.getFeeData())
    ]);
    if (latest !== pending)
      throw new LaunchSafetyError(
        'Signer has an untracked pending transaction'
      );
    if (
      fee.maxFeePerGas === null ||
      fee.maxPriorityFeePerGas === null ||
      fee.maxFeePerGas > this.config.maxFee
    )
      throw new LaunchSafetyError('Network gas fee exceeds configured budget');
    const request = {
      from: data.signer,
      to: action.kind === 'PAY_ARTIST' ? action.payment!.recipient : data.proxy,
      data:
        action.kind === 'PAY_ARTIST' ? '0x' : encodeLaunchAction(data, action),
      value:
        action.kind === 'PAY_ARTIST'
          ? BigInt(action.payment!.amount_wei)
          : BigInt(0),
      type: 2,
      chainId: data.chain_id,
      nonce: pending,
      maxFeePerGas: fee.maxFeePerGas,
      maxPriorityFeePerGas: fee.maxPriorityFeePerGas
    };
    attempt?.enter('estimate_gas');
    const estimate = await rpcWithDeadline(
      this.provider.estimateGas(request).catch((error: unknown) => {
        if (isError(error, 'INSUFFICIENT_FUNDS'))
          throw new LaunchWalletBlockError('INSUFFICIENT_ETH');
        throw error;
      })
    );
    const gasLimit = (estimate * BigInt(120)) / BigInt(100);
    if (
      gasLimit > this.config.maxGas ||
      gasLimit * fee.maxFeePerGas > this.config.maxCost
    )
      throw new LaunchSafetyError('Transaction exceeds configured gas budget');
    attempt?.enter('verify_wallet_balance');
    if (
      (await rpcWithDeadline(this.provider.getBalance(data.signer))) <
      request.value + gasLimit * fee.maxFeePerGas
    )
      throw new LaunchWalletBlockError('INSUFFICIENT_ETH');
    return Transaction.from({ ...request, from: undefined, gasLimit })
      .unsignedSerialized;
  }
}
