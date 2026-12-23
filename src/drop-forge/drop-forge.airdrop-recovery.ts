import { keccak256 } from 'ethers';
import { getEthereumRpcProvider } from '@/ethereum-rpc/ethereum-rpc-provider';
import type { RequestContext } from '@/request.context';
import {
  airdropAttempts,
  type AirdropAttempt
} from './drop-forge.airdrops.repository';
import { assertReservedTransfer } from './drop-forge.airdrop-allocations';
import {
  inspectDropForgeTransaction,
  readDropForgeReceipt,
  rpcWithDeadline
} from './drop-forge.chain';
import type { DropForgeConfig } from './drop-forge.config';
import { manualClaimConfirmations } from './drop-forge.policy';
import { LaunchSafetyError, type LaunchRecord } from './drop-forge.types';

export type AirdropPolicy = Pick<
  DropForgeConfig,
  'creator' | 'chainId' | 'proxy' | 'confirmations'
>;

// The pending count at reservation time is a lower bound. Only a verified
// submission identifies the actual nonce used by the wallet.
export async function rememberSubmission(
  attempt: AirdropAttempt,
  calldata: string,
  nonce: number | undefined,
  ctx: RequestContext
) {
  if (attempt.submission || nonce === undefined || attempt.confirmed) return;
  const submission = { nonce, digest: keccak256(calldata) };
  await airdropAttempts.rememberSubmission(attempt.id, submission, ctx);
  attempt.submission = submission;
}

async function inspectEnteredHash(
  policy: AirdropPolicy,
  claim: number,
  attempt: AirdropAttempt,
  hash: string
) {
  const tx = await inspectDropForgeTransaction(
    policy,
    getEthereumRpcProvider(policy.chainId),
    policy.creator,
    claim,
    hash,
    attempt.wallet,
    // Persist the verified submission even when receipt verification is unavailable.
    async () => null
  );
  assertReservedTransfer(attempt.batches, tx.calldata);
  if (tx.nonce === undefined || tx.nonce < attempt.nonce)
    throw new LaunchSafetyError(
      'Transaction predates this airdrop reservation.'
    );
  return tx;
}

export async function recordAirdropSubmission(
  policy: AirdropPolicy,
  claim: number,
  attempt: AirdropAttempt,
  hash: string,
  ctx: RequestContext
) {
  const tx = await inspectEnteredHash(policy, claim, attempt, hash);
  await airdropAttempts.record(attempt.id, hash, ctx);
  await rememberSubmission(attempt, tx.calldata, tx.nonce, ctx);
}

async function checkReplacement(
  policy: AirdropPolicy,
  attempt: AirdropAttempt,
  hash: string
) {
  const provider = getEthereumRpcProvider(policy.chainId);
  const tx = await rpcWithDeadline(provider.getTransaction(hash));
  if (
    !tx ||
    !attempt.submission ||
    tx.chainId !== BigInt(policy.chainId) ||
    tx.from.toLowerCase() !== attempt.wallet.toLowerCase() ||
    tx.nonce !== attempt.submission.nonce ||
    tx.value !== BigInt(0)
  )
    throw new LaunchSafetyError(
      'The replacement must use the original wallet, network and nonce.'
    );
  const target = tx.to?.toLowerCase();
  if (target === attempt.wallet.toLowerCase() && tx.data === '0x')
    return 'cancel';
  if (
    target !== policy.proxy.toLowerCase() ||
    keccak256(tx.data) !== attempt.submission.digest
  )
    throw new LaunchSafetyError(
      'The replacement does not match the reserved airdrop.'
    );
  return 'speedup';
}

export function airdropProof(
  record: LaunchRecord | null,
  attempt: AirdropAttempt
) {
  const hash = attempt.hash?.toLowerCase();
  return record?.data.manual_transactions?.find(
    (proof) => proof.hash.toLowerCase() === hash
  );
}

export async function recoverAirdrop(
  policy: AirdropPolicy,
  claim: number,
  attempt: AirdropAttempt,
  enteredHash: string,
  ctx: RequestContext
) {
  if (attempt.confirmed)
    throw new LaunchSafetyError('This batch is already confirmed.');
  const hash = enteredHash.toLowerCase();
  if (
    hash === attempt.hash?.toLowerCase() ||
    hash === attempt.replacement_hash?.toLowerCase()
  )
    return;
  if (!attempt.hash) {
    await recordAirdropSubmission(policy, claim, attempt, hash, ctx);
    return;
  }
  if (!attempt.submission) {
    const original = await inspectEnteredHash(
      policy,
      claim,
      attempt,
      attempt.hash
    );
    await rememberSubmission(attempt, original.calldata, original.nonce, ctx);
  }
  await checkReplacement(policy, attempt, hash);
  await airdropAttempts.candidate(attempt.id, hash, ctx);
}

async function replacementOutcome(
  policy: AirdropPolicy,
  attempt: AirdropAttempt,
  hash: string
) {
  const provider = getEthereumRpcProvider(policy.chainId);
  const needed = manualClaimConfirmations('airdrop', policy.confirmations);
  const receipt = await readDropForgeReceipt(provider, hash);
  if (!receipt) {
    // A dropped replacement lets reconcileAttempt verify the original transfer.
    // It credits a success or releases a confirmed revert after checking calldata.
    const original = await readDropForgeReceipt(provider, attempt.hash!);
    return original && original.confirmations >= needed
      ? 'inspect-original'
      : 'waiting';
  }
  if (receipt.confirmations < needed) return 'waiting';
  const kind = await checkReplacement(policy, attempt, hash);
  if (
    kind === 'cancel' &&
    (receipt.status !== 1 ||
      (await rpcWithDeadline(
        provider.getCode(attempt.wallet, receipt.blockNumber)
      )) !== '0x')
  )
    throw new LaunchSafetyError(
      'Cancellation needs review. The airdrop remains reserved.'
    );
  return kind;
}

// Only RPC checks can fail independently for a single batch. Database failures
// must roll back the entire change, including the pending Launch proof.
export async function resolveReplacement(
  policy: AirdropPolicy,
  attempt: AirdropAttempt,
  record: LaunchRecord | null,
  ctx: RequestContext
): Promise<{
  changed?: boolean;
  released?: boolean;
  waiting?: boolean;
  error?: string;
}> {
  const hash = attempt.replacement_hash;
  if (!hash || attempt.confirmed) return {};
  let kind;
  try {
    kind = await replacementOutcome(policy, attempt, hash);
  } catch (error) {
    return {
      error:
        error instanceof LaunchSafetyError
          ? error.message
          : 'Replacement verification unavailable. The batch remains reserved.'
    };
  }
  if (kind === 'waiting') return { waiting: true };
  if (kind === 'inspect-original') return {};
  const proofs = record?.data.manual_transactions;
  const prior = airdropProof(record, attempt);
  if (prior && prior.state !== 'PENDING')
    return { error: 'The original transaction has already been reconciled.' };
  if (kind === 'cancel') {
    await airdropAttempts.release(attempt.id, ctx);
  } else {
    await airdropAttempts.adopt(attempt.id, hash, ctx);
    attempt.hash = hash;
    attempt.replacement_hash = undefined;
  }
  if (prior && proofs) proofs.splice(proofs.indexOf(prior), 1);
  return { changed: Boolean(prior), released: kind === 'cancel' };
}
