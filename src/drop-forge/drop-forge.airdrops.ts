import {
  type AirdropPolicy,
  airdropProof,
  recordAirdropSubmission,
  recoverAirdrop,
  rememberSubmission,
  resolveReplacement
} from './drop-forge.airdrop-recovery';
import { getMintSchedule } from '@/memes-calendar';
import { usesSubscriptionQueues } from './drop-forge.subscription-queue';
import { randomUUID } from 'node:crypto';
import type { RequestContext } from '@/request.context';
import type { ApiDropForgeManualRequest as Request } from '@/api/generated/models/ApiDropForgeManualRequest';
import type { ApiDropForgeManualResponse as Response } from '@/api/generated/models/ApiDropForgeManualResponse';
import { ApiDropForgeAirdropReservationStateEnum as State } from '@/api/generated/models/ApiDropForgeAirdropReservation';
import { getEthereumRpcProvider } from '@/ethereum-rpc/ethereum-rpc-provider';
import {
  getDropForgePolicy,
  manualClaimConfirmations
} from './drop-forge.policy';
import { launchConfigured, getDropForgeConfig } from './drop-forge.config';
import { dropForgeRepository, launchId } from './drop-forge.repository';
import { LaunchRecord, LaunchSafetyError } from './drop-forge.types';
import {
  inspectDropForgeTransaction,
  readDropForgeClaim,
  claimRemaining,
  readDropForgeReceipt,
  rpcWithDeadline,
  ChainReceipt
} from './drop-forge.chain';
import {
  airdropAttempts,
  AirdropAttempt
} from './drop-forge.airdrops.repository';
import {
  assertAvailableBatches,
  assertReservedTransfer
} from './drop-forge.airdrop-allocations';
import {
  evidenceForClaim,
  isMuseumEvidence,
  storeEvidence
} from './drop-forge.evidence';

type Policy = ReturnType<typeof getDropForgePolicy>;
type Inspect = (
  contract: string,
  claim: number,
  hash: string,
  wallet: string
) => Promise<{
  calldata: string;
  receipt: ChainReceipt | null;
  nonce?: number;
}>;
const museum = 'NETWORK_MUSEUM_AIRDROP';

function owned(attempt: AirdropAttempt, wallet: string) {
  return attempt.wallet === wallet.toLowerCase();
}

function describe(attempt: AirdropAttempt, wallet: string, error?: string) {
  let state = State.Reserved;
  if (attempt.confirmed) state = State.Confirmed;
  else if (attempt.hash) state = State.Submitted;
  return {
    id: attempt.id,
    batches: attempt.batches,
    owned: owned(attempt, wallet),
    state,
    hash: attempt.hash,
    replacement_hash: attempt.replacement_hash,
    error
  };
}

async function assertLegacyMuseumClear(
  policy: Policy,
  claim: number,
  ctx: RequestContext
) {
  const proofs = (await evidenceForClaim(policy, claim, ctx)).filter(
    isMuseumEvidence
  );
  for (const proof of proofs) {
    const receipt = await readDropForgeReceipt(
      getEthereumRpcProvider(policy.chainId),
      proof.hash
    );
    if (
      receipt?.status !== 0 ||
      receipt.confirmations <
        manualClaimConfirmations('airdrop', policy.confirmations)
    )
      throw new LaunchSafetyError(
        'Network Museum transfer is already complete or pending verification'
      );
  }
}

type ReconciliationPolicy = AirdropPolicy;
type ManualProof = NonNullable<
  LaunchRecord['data']['manual_transactions']
>[number];

async function inspectReservation(
  attempt: AirdropAttempt,
  hash: string,
  policy: ReconciliationPolicy,
  claim: number,
  inspect: Inspect
): Promise<
  | { receipt: ChainReceipt | null; calldata: string; nonce?: number }
  | { error: string }
> {
  try {
    const result = await inspect(policy.creator, claim, hash, attempt.wallet);
    if (result.nonce !== undefined && result.nonce < attempt.nonce)
      throw new LaunchSafetyError(
        'This transaction predates the airdrop reservation. Review the submitted hash.'
      );
    assertReservedTransfer(attempt.batches, result.calldata);
    const receipt = result.receipt;
    return {
      calldata: result.calldata,
      nonce: result.nonce,
      receipt:
        receipt &&
        receipt.confirmations >=
          manualClaimConfirmations('airdrop', policy.confirmations)
          ? receipt
          : null
    };
  } catch (error) {
    return {
      error:
        error instanceof LaunchSafetyError
          ? error.message
          : 'Transaction verification unavailable. Keep the transaction hash.'
    };
  }
}

function markReverted(proof: ManualProof | undefined, receipt: ChainReceipt) {
  if (proof?.state !== 'PENDING') return false;
  Object.assign(proof, {
    state: 'FAILED',
    reverted: true,
    block_hash: receipt.blockHash,
    block_number: receipt.blockNumber
  });
  return true;
}

function attachProof(
  record: LaunchRecord | null,
  proof: ManualProof | undefined,
  hash: string,
  batches: AirdropAttempt['batches'],
  action?: string
) {
  if (record && !proof) {
    record.data.manual_transactions ??= [];
    record.data.manual_transactions.push({
      hash,
      state: 'PENDING',
      action,
      batches,
      method: 'airdrop',
      submitted_at: Math.floor(Date.now() / 1000)
    });
    return true;
  }
  if (proof?.state === 'PENDING' && !proof.batches) {
    proof.batches = batches;
    proof.action = action;
    return true;
  }
  return false;
}

function settled(attempt: AirdropAttempt, record: LaunchRecord | null) {
  if (!attempt.confirmed) return false;
  const proof = airdropProof(record, attempt);
  return !record || !!proof?.batches || proof?.state === 'CONFIRMED';
}

async function reconcileAttempt(
  attempt: AirdropAttempt,
  policy: ReconciliationPolicy,
  claim: number,
  record: LaunchRecord | null,
  inspect: Inspect,
  ctx: RequestContext
): Promise<{ changed?: boolean; released?: boolean; error?: string }> {
  const { hash, batches, id } = attempt;
  if (!hash) return {};
  const proof = airdropProof(record, attempt);
  if (settled(attempt, record)) return {};
  const result = await inspectReservation(
    attempt,
    hash,
    policy,
    claim,
    inspect
  );
  if ('error' in result) return result;
  const { receipt } = result;
  if (!receipt)
    await rememberSubmission(attempt, result.calldata, result.nonce, ctx);
  if (!attempt.confirmed && receipt?.status === 0) {
    await airdropAttempts.release(id, ctx);
    return { released: true, changed: markReverted(proof, receipt) };
  }
  const action = batches.length === 1 ? batches[0].action : undefined;
  if (!attempt.confirmed && receipt?.status === 1) {
    await storeEvidence(
      policy,
      claim,
      hash,
      action,
      ctx,
      undefined,
      batches.some((b) => b.action === museum)
    );
    await airdropAttempts.confirm(id, ctx);
    attempt.confirmed = true;
    attempt.replacement_hash = undefined;
  }
  return { changed: attachProof(record, proof, hash, batches, action) };
}

// A proof is attached only after checking sender, contract, claim and every
// recipient. The worker shares this path if the API stopped after recording a hash.
export async function reconcileAirdrops(
  attempts: AirdropAttempt[],
  policy: ReconciliationPolicy,
  claim: number,
  record: LaunchRecord | null,
  inspect: Inspect,
  ctx: RequestContext
) {
  const errors = new Map<string, string>();
  const released = new Set<string>();
  let changed = false;
  let waiting = false;
  for (const attempt of attempts) {
    const replacement = await resolveReplacement(policy, attempt, record, ctx);
    if (replacement.error) {
      errors.set(attempt.id, replacement.error);
      continue;
    }
    if (replacement.waiting) {
      waiting = true;
      continue;
    }
    if (replacement.changed) changed = true;
    if (replacement.released) {
      released.add(attempt.id);
      continue;
    }
    const result = await reconcileAttempt(
      attempt,
      policy,
      claim,
      record,
      inspect,
      ctx
    );
    if (result.error !== undefined) errors.set(attempt.id, result.error);
    if (result.released) released.add(attempt.id);
    if (result.changed) changed = true;
  }
  return {
    changed,
    errors,
    retained: attempts.filter((a) => !released.has(a.id)),
    held: waiting || errors.size > 0 || attempts.some((a) => !a.hash)
  };
}

async function reserve(
  policy: Policy,
  claim: number,
  id: string,
  wallet: string,
  request: Request,
  attempts: AirdropAttempt[],
  ctx: RequestContext
) {
  const batches = request.batches!;
  const current = await dropForgeRepository.find(id, ctx);
  if (current?.data.manual_lease)
    throw new LaunchSafetyError('A wallet action is in progress');
  if (
    batches.some((b) => b.action === 'PUBLIC_PHASE_AIRDROP') &&
    usesSubscriptionQueues(policy.creator, claim)
  ) {
    const saved = current?.data.phases;
    const priorEnd =
      saved?.length === 4
        ? saved[2].end * 1000
        : +getMintSchedule(claim).phases[2].end;
    if (Date.now() < priorEnd)
      throw new LaunchSafetyError(
        'Wait for Phase 2 to close before sending Public subscriptions'
      );
  }
  const source = await dropForgeRepository.source(policy.creator, claim, ctx);
  await assertAvailableBatches(
    claim,
    source,
    batches,
    attempts,
    current?.data,
    async () => {
      const live = await readDropForgeClaim(
        getEthereumRpcProvider(policy.chainId),
        {
          proxy: policy.proxy,
          contract: policy.creator,
          claim_id: claim
        }
      );
      return claimRemaining(
        { claim_id: claim, edition_size: source.edition },
        live
      );
    }
  );
  if (batches.some((b) => b.action === museum))
    await assertLegacyMuseumClear(policy, claim, ctx);
  const provider = getEthereumRpcProvider(policy.chainId);
  const nonce = await rpcWithDeadline(
    provider.getTransactionCount(wallet, 'pending')
  );
  const attempt = {
    id: randomUUID(),
    wallet: wallet.toLowerCase(),
    nonce,
    batches
  };
  await airdropAttempts.insert(id, policy.chainId, attempt, ctx);
  return { lease_id: attempt.id, reservations: [describe(attempt, wallet)] };
}

async function releaseUnsent(
  attempt: AirdropAttempt,
  policy: Policy,
  claim: number,
  explicit: boolean,
  ctx: RequestContext
) {
  if (
    attempt.hash ||
    attempt.confirmed ||
    attempt.replacement_hash ||
    attempt.submission
  )
    throw new LaunchSafetyError('A submitted airdrop cannot be cancelled');
  const provider = getEthereumRpcProvider(policy.chainId);
  const pending = await rpcWithDeadline(
    provider.getTransactionCount(attempt.wallet, 'pending')
  );
  if (pending !== attempt.nonce)
    throw new LaunchSafetyError(
      'Wallet activity changed. Recover the transaction hash before retrying.'
    );
  if (explicit) {
    // This operation is an explicit owner attestation, never a timeout.
    const latest = await rpcWithDeadline(
      provider.getTransactionCount(attempt.wallet, 'latest')
    );
    const needsReview =
      'Wallet activity needs review. Keep the reservation and register the transaction.';
    if (latest !== attempt.nonce) throw new LaunchSafetyError(needsReview);

    const record = await dropForgeRepository.find(
      launchId(policy.chainId, policy.creator, claim),
      ctx
    );
    const actions = new Set<string>(attempt.batches.map((b) => b.action));
    const conflict = record?.data.manual_transactions?.some(
      (p) =>
        p.state === 'PENDING' &&
        p.method === 'airdrop' &&
        (!p.action || actions.has(p.action))
    );
    if (conflict) throw new LaunchSafetyError(needsReview);
  }
  await airdropAttempts.release(attempt.id, ctx);
}

async function updateAttempt(
  claim: number,
  request: Request,
  wallet: string,
  policy: Policy,
  attempts: AirdropAttempt[],
  ctx: RequestContext
) {
  const attempt = attempts.find((a) => a.id === request.lease_id);
  if (!attempt || !owned(attempt, wallet))
    throw new LaunchSafetyError(
      'Airdrop reservation does not belong to this wallet'
    );
  if (
    request.operation === 'REJECT_AIRDROP' ||
    request.operation === 'ABANDON_AIRDROP'
  )
    return releaseUnsent(
      attempt,
      policy,
      claim,
      request.operation === 'ABANDON_AIRDROP',
      ctx
    );
  if (request.operation === 'RECOVER_AIRDROP')
    return recoverAirdrop(policy, claim, attempt, request.hash!, ctx);
  const hash = request.hash!.toLowerCase();
  if (attempt.hash && attempt.hash.toLowerCase() !== hash)
    throw new LaunchSafetyError(
      'A different transaction is already registered for this batch'
    );
  if (!attempt.hash)
    await recordAirdropSubmission(policy, claim, attempt, hash, ctx);
}

// Snapshot reads are advisory. A new send always rechecks under the signer lock.
async function statusSnapshot(
  id: string,
  wallet: string,
  ctx: RequestContext
): Promise<Response | null> {
  const attempts = await airdropAttempts.list(id, ctx, 'snapshot');
  if (attempts.some((a) => a.hash && !a.confirmed)) return null;
  if (attempts.some((a) => a.confirmed)) {
    const record = await dropForgeRepository.find(id, ctx);
    if (attempts.some((a) => a.confirmed && !settled(a, record))) return null;
  }
  return {
    lease_id: null,
    reservations: attempts.map((a) => describe(a, wallet))
  };
}

export async function coordinateAirdrop(
  claim: number,
  wallet: string,
  request: Request,
  ctx: RequestContext
): Promise<Response> {
  const policy = getDropForgePolicy();
  const id = launchId(policy.chainId, policy.creator, claim);
  if (request.operation === 'AIRDROP_STATUS') {
    const snapshot = await statusSnapshot(id, wallet, ctx);
    if (snapshot) return snapshot;
  }
  const lock = launchConfigured()
    ? `${policy.chainId}:${getDropForgeConfig().signer.toLowerCase()}`
    : `manual:${policy.chainId}`;
  if (request.operation !== 'AIRDROP_STATUS') {
    // Commit the verified hash before receipt reconciliation or Launch updates.
    const response = await dropForgeRepository.wallet(
      lock,
      async (pending, tx) => {
        if (
          request.operation === 'RESERVE_AIRDROP' &&
          request.batches?.some((batch) => batch.action === museum)
        )
          await dropForgeRepository.lockClaim(policy.creator, claim, tx);
        const attempts = await airdropAttempts.list(id, tx);
        if (request.operation === 'RESERVE_AIRDROP') {
          if (pending.launch_id === id)
            throw new LaunchSafetyError(
              'An automatic transaction is in progress'
            );
          return reserve(policy, claim, id, wallet, request, attempts, tx);
        }
        await updateAttempt(claim, request, wallet, policy, attempts, tx);
        return undefined;
      },
      ctx
    );
    if (response) return response;
  }
  return dropForgeRepository.wallet(
    lock,
    async (_, tx) => {
      const attempts = await airdropAttempts.list(id, tx);
      if (!attempts.length) return { lease_id: null, reservations: [] };
      const existing = await dropForgeRepository.find(id, tx);
      const record = existing
        ? await dropForgeRepository.lockLaunch(id, tx)
        : null;
      const { errors, changed, retained } = await reconcileAirdrops(
        attempts,
        policy,
        claim,
        record,
        (contract, number, hash, sender) =>
          inspectDropForgeTransaction(
            policy,
            getEthereumRpcProvider(policy.chainId),
            contract,
            number,
            hash,
            sender
          ),
        tx
      );
      if (record && changed)
        await dropForgeRepository.save(record, tx, launchConfigured());
      return {
        lease_id: null,
        reservations: retained.map((a) => describe(a, wallet, errors.get(a.id)))
      };
    },
    ctx
  );
}
