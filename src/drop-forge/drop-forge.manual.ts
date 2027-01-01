import { formatEther, TransactionDescription } from 'ethers';
import { DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM } from '@/airdrop-phases';
import {
  deferSupplyVerification,
  VERIFICATION_RETRY_SECONDS
} from '@/drop-forge/drop-forge.verification';
import {
  claimAbi,
  LaunchChain,
  ChainReceipt
} from '@/drop-forge/drop-forge.chain';
import {
  LaunchRecord,
  LaunchSafetyError,
  LaunchAction,
  clearAirdropCap
} from '@/drop-forge/drop-forge.types';
import {
  isPhaseAction,
  reportActionSkip,
  reportPhaseCompletion
} from '@/drop-forge/drop-forge.groups';
import { addLaunchEvent } from '@/drop-forge/drop-forge.repository';
import { DropForgeConfig } from '@/drop-forge/drop-forge.config';
import { manualClaimConfirmations } from '@/drop-forge/drop-forge.policy';
import {
  evidenceForClaim,
  isMuseumEvidence
} from '@/drop-forge/drop-forge.evidence';
import type { RequestContext } from '@/request.context';
import {
  creditManualResearch,
  isResearchAirdrop
} from '@/drop-forge/drop-forge.research';

export function plannedMuseumWallet(data?: LaunchRecord['data']) {
  return data?.actions.find(
    (it) => it.label === DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM
  )?.recipients[0]?.address;
}

export function isNetworkMuseumTransfer(
  decoded: TransactionDescription | null,
  museumWallet: string | undefined
): boolean {
  if (decoded?.name !== 'airdrop') return false;
  const wallets = decoded.args[2] as string[];
  const amounts = decoded.args[3] as bigint[];
  return (
    wallets.length === 1 &&
    wallets[0].toLowerCase() === museumWallet?.toLowerCase() &&
    amounts.length === 1 &&
    amounts[0] === BigInt(1)
  );
}

export function museumCopiesInTransfer(
  decoded: TransactionDescription | null,
  museumWallet: string | undefined
): bigint {
  if (decoded?.name !== 'airdrop') return BigInt(0);
  const recipients = decoded.args[2] as string[];
  const amounts = decoded.args[3] as bigint[];
  return recipients.reduce(
    (copies, address, index) =>
      address.toLowerCase() === museumWallet?.toLowerCase()
        ? copies + (amounts[index] ?? BigInt(0))
        : copies,
    BigInt(0)
  );
}

export function matchesManualAction(
  label: string | undefined,
  phase: number,
  hint: string | undefined,
  separatePublic: boolean
): boolean {
  if (!hint) return true;
  if (hint === 'ARTIST_AIRDROP') return label === 'Airdrop - Artist';
  if (hint === 'TEAM_AIRDROP') return label === 'Airdrop - Team';
  if (hint === 'NETWORK_MUSEUM_AIRDROP')
    return label === DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM;
  const isPublic = label?.toLowerCase().includes('public') === true;
  if (hint === 'PUBLIC_PHASE_AIRDROP')
    return isPublic || (!separatePublic && phase === 2);
  const index = /^PHASE([012])_AIRDROP$/.exec(hint)?.[1];
  return (
    index !== undefined &&
    phase === Number(index) &&
    !isPublic &&
    label?.includes('Subscription') === true
  );
}
function manualAllocationAvailable(action: LaunchAction): boolean {
  return (
    action.state === 'PENDING' ||
    (['FAILED', 'CANCELLED'].includes(action.state) &&
      !!action.recovery?.outcome &&
      action.recovery.outcome !== 'EXECUTED')
  );
}

type ManualProof = NonNullable<
  LaunchRecord['data']['manual_transactions']
>[number];

async function assertRecoveryCanonical(
  record: LaunchRecord,
  chain: LaunchChain,
  config: DropForgeConfig
): Promise<void> {
  for (const action of record.data.actions.filter(manualAllocationAvailable)) {
    if (!action.recovery?.outcome) continue;
    const winner = await chain.receipt(action.recovery.winner_hash!);
    if (
      (winner?.confirmations ?? 0) < config.confirmations ||
      winner?.blockHash !== action.recovery.block_hash
    )
      throw new LaunchSafetyError(
        'Recovery nonce settlement is no longer canonical; manual credits are prohibited'
      );
  }
}

export async function assertManualProofCanonical(
  proof: ManualProof,
  chain: LaunchChain,
  config: DropForgeConfig,
  verifiedReceipts?: Map<string, ChainReceipt>
): Promise<void> {
  const receipt =
    verifiedReceipts?.get(proof.hash) ?? (await chain.receipt(proof.hash));
  const expectedStatus = proof.state === 'FAILED' ? 0 : 1;
  if (
    receipt?.status !== expectedStatus ||
    receipt.blockHash !== proof.block_hash ||
    receipt.confirmations <
      manualClaimConfirmations(proof.method, config.confirmations)
  )
    throw new LaunchSafetyError(
      'A confirmed manual transaction is no longer canonical'
    );
  verifiedReceipts?.set(proof.hash, receipt);
}

export async function assertCanonicalManualHistory(
  record: LaunchRecord,
  chain: LaunchChain,
  config: DropForgeConfig,
  verifiedReceipts?: Map<string, ChainReceipt>
): Promise<void> {
  await assertRecoveryCanonical(record, chain, config);
  const latest = [...(record.data.manual_transactions ?? [])]
    .filter((it) => it.state === 'CONFIRMED' || it.state === 'FAILED')
    .sort((a, b) => (b.block_number ?? 0) - (a.block_number ?? 0))[0];
  if (latest)
    await assertManualProofCanonical(latest, chain, config, verifiedReceipts);
}

function manualAllocations(
  decoded: TransactionDescription,
  message: string
): Map<string, number> {
  const allocations = new Map<string, number>();
  const amounts = decoded.args[3] as bigint[];
  (decoded.args[2] as string[]).forEach((address, index) => {
    const amount = Number(amounts[index]);
    if (!Number.isSafeInteger(amount) || amount <= 0)
      throw new LaunchSafetyError(message);
    const key = address.toLowerCase();
    allocations.set(key, (allocations.get(key) ?? 0) + amount);
  });
  return allocations;
}

function availableAirdrops(record: LaunchRecord): LaunchAction[] {
  return record.data.actions.filter(
    (it) =>
      it.kind === 'AIRDROP' &&
      !isResearchAirdrop(it) &&
      manualAllocationAvailable(it)
  );
}

export function hasReservedNonMuseumAllocation(
  data: LaunchRecord['data'] | undefined,
  actionHint: string | undefined,
  museumWallet: string | undefined,
  copies = BigInt(1)
): boolean {
  if (!data || !museumWallet || actionHint === 'NETWORK_MUSEUM_AIRDROP')
    return false;
  const matchingActions = data.actions.filter(
    (action) =>
      action.kind === 'AIRDROP' &&
      action.label !== DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM &&
      !isResearchAirdrop(action) &&
      manualAllocationAvailable(action) &&
      matchesManualAction(
        action.label,
        action.phase,
        actionHint,
        !!data.separate_public_airdrops
      )
  );
  const remaining = matchingActions
    .flatMap((action) => action.remaining_recipients ?? action.recipients)
    .reduce(
      (count, row) =>
        row.address.toLowerCase() === museumWallet?.toLowerCase()
          ? count + BigInt(row.amount)
          : count,
      BigInt(0)
    );
  return remaining >= copies;
}

function assertUnambiguousAllocations(
  actions: LaunchAction[],
  allocations: Map<string, number>
): void {
  for (const address of Array.from(allocations.keys())) {
    const categories = actions
      .filter((it) =>
        (it.remaining_recipients ?? it.recipients).some(
          (row) => row.address.toLowerCase() === address
        )
      )
      .map((it) => `${it.phase}:${it.label ?? ''}`);
    if (new Set(categories).size > 1)
      throw new LaunchSafetyError(
        'Manual airdrop category is ambiguous; declare its category before reconciliation'
      );
  }
}

function assertAvailableAllocations(
  actions: LaunchAction[],
  allocations: Map<string, number>
): void {
  const available = new Map<string, number>();
  for (const action of actions) {
    for (const row of action.remaining_recipients ?? action.recipients) {
      const address = row.address.toLowerCase();
      available.set(address, (available.get(address) ?? 0) + row.amount);
    }
  }
  if (
    Array.from(allocations).some(
      ([address, amount]) => amount > (available.get(address) ?? 0)
    )
  )
    throw new LaunchSafetyError(
      'Manual airdrop exceeds remaining planned allocations; review before resuming'
    );
}

function creditAction(
  record: LaunchRecord,
  action: LaunchAction,
  allocations: Map<string, number>,
  proof: ManualProof,
  receipt: ChainReceipt
): boolean {
  const creditedBefore = action.credited_tokens ?? 0;
  const remaining = (action.remaining_recipients ?? action.recipients)
    .map((row) => {
      const address = row.address.toLowerCase();
      const available = allocations.get(address) ?? 0;
      const credit = Math.min(row.amount, available);
      allocations.set(address, available - credit);
      action.credited_tokens = (action.credited_tokens ?? 0) + credit;
      return { ...row, amount: row.amount - credit };
    })
    .filter((row) => row.amount > 0);
  action.remaining_recipients = remaining;
  if ((action.credited_tokens ?? 0) <= creditedBefore) return false;
  action.manual_hashes = [...(action.manual_hashes ?? []), proof.hash];
  if (remaining.length) return true;
  if (action.recovery?.outcome) {
    action.recovery_history = [
      ...(action.recovery_history ?? []),
      action.recovery
    ];
    delete action.recovery;
    delete action.signed_tx;
  }
  action.state = 'CONFIRMED';
  clearAirdropCap(action);
  action.hash = proof.hash;
  action.block_number = receipt.blockNumber;
  action.block_hash = receipt.blockHash;
  action.observed = true;
  reportActionSkip(record, action);
  return true;
}

function creditPlannedAirdrops(
  record: LaunchRecord,
  decoded: TransactionDescription,
  proof: ManualProof,
  receipt: ChainReceipt
): void {
  if (proof.batches) {
    for (const batch of proof.batches) {
      const allocations = new Map<string, number>();
      for (const row of batch.recipients) {
        const address = row.wallet.toLowerCase();
        allocations.set(address, (allocations.get(address) ?? 0) + row.amount);
      }
      creditCategory(
        record,
        availableAirdrops(record),
        allocations,
        { ...proof, action: batch.action },
        receipt
      );
    }
    return;
  }
  const allocations = manualAllocations(
    decoded,
    'Invalid manual airdrop amount'
  );
  const museum = plannedMuseumWallet(record.data);
  const copies = museumCopiesInTransfer(decoded, museum);
  const accountedFor =
    !proof.action &&
    copies > BigInt(0) &&
    hasReservedNonMuseumAllocation(record.data, undefined, museum, copies);
  const available = availableAirdrops(record).filter(
    (action) =>
      !accountedFor ||
      action.label !== DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM
  );
  creditCategory(record, available, allocations, proof, receipt);
}

function creditCategory(
  record: LaunchRecord,
  available: LaunchAction[],
  allocations: Map<string, number>,
  proof: ManualProof,
  receipt: ChainReceipt
) {
  if (!proof.action) assertUnambiguousAllocations(available, allocations);
  const selected = available.filter((it) =>
    matchesManualAction(
      it.label,
      it.phase,
      proof.action,
      !!record.data.separate_public_airdrops
    )
  );
  assertAvailableAllocations(selected, allocations);
  const creditedPhases = new Map<number, LaunchAction>();
  for (const action of selected) {
    if (
      creditAction(record, action, allocations, proof, receipt) &&
      isPhaseAction(action)
    )
      creditedPhases.set(action.phase, action);
  }
  if (Array.from(allocations.values()).some((it) => it !== 0))
    throw new LaunchSafetyError(
      'Manual airdrop exceeds remaining planned allocations; review before resuming'
    );
  creditedPhases.forEach((action) => reportPhaseCompletion(record, action));
}

function applyManualTransaction(
  record: LaunchRecord,
  decoded: TransactionDescription,
  proof: ManualProof,
  receipt: ChainReceipt,
  publishedMetadata: string
): void {
  if (decoded.name === 'airdrop') {
    if (proof.action === 'RESEARCH_AIRDROP')
      creditManualResearch(
        record.data,
        manualAllocations(decoded, 'Invalid manual research airdrop amount'),
        proof.hash
      );
    else if (
      record.data.actions.some(
        (it) => it.kind === 'AIRDROP' && it.state !== 'CONFIRMED'
      )
    )
      creditPlannedAirdrops(record, decoded, proof, receipt);
    else if (
      (!proof.action || proof.action === 'NETWORK_MUSEUM_AIRDROP') &&
      isNetworkMuseumTransfer(decoded, plannedMuseumWallet(record.data)) &&
      record.data.actions.some(
        (action) => action.label === DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM
      )
    )
      throw new LaunchSafetyError(
        'Network Museum airdrop already completed; review the additional transfer before resuming'
      );
  }
  if (
    decoded.name === 'updateClaim' &&
    decoded.args[2].location !== record.data.metadata
  ) {
    if (decoded.args[2].location !== publishedMetadata)
      throw new LaunchSafetyError(
        'Manual metadata update does not match the published Craft version'
      );
    record.data.metadata = publishedMetadata;
  }
  recordManualProof(record, decoded, proof, receipt);
}

function manualAirdropNotice(
  action: ManualProof['action']
): string | undefined {
  if (action === 'RESEARCH_AIRDROP')
    return 'Research airdrop confirmed manually';
  if (action === 'NETWORK_MUSEUM_AIRDROP')
    return 'Network Museum airdrop confirmed';
  return undefined;
}

function recordManualProof(
  record: LaunchRecord,
  decoded: TransactionDescription,
  proof: ManualProof,
  receipt: ChainReceipt
): void {
  // Initialize/update are observed from current chain configuration before the
  // next intent; receipts alone cannot adopt a different phase or metadata.
  tagManualConfiguration(record, proof, decoded);
  if (decoded.name !== 'airdrop')
    proof.metadata = String(decoded.args[2].location);
  proof.state = 'CONFIRMED';
  proof.block_number = receipt.blockNumber;
  proof.block_hash = receipt.blockHash;
  const notice =
    decoded.name === 'airdrop' ? manualAirdropNotice(proof.action) : undefined;
  const description = notice ?? `Manual ${decoded.name} confirmed`;
  addLaunchEvent(
    record,
    `Claim #${record.data.claim_id}: ${description}: ${proof.hash}`,
    false,
    {
      audit_only:
        decoded.name === 'initializeClaim' ||
        (decoded.name === 'updateClaim' && proof.phase !== undefined) ||
        (decoded.name === 'airdrop' && !notice),
      fee_wei: receipt.fee_wei,
      airdrop_counts:
        decoded.name === 'airdrop'
          ? {
              wallets: new Set(decoded.args[2] as string[]).size,
              tokens: (decoded.args[3] as bigint[]).reduce(
                (total, count) => total + Number(count),
                0
              )
            }
          : undefined
    }
  );
}

export function tagManualConfiguration(
  record: LaunchRecord,
  proof: ManualProof,
  decoded: TransactionDescription
): void {
  proof.method = decoded.name;
  if (decoded.name === 'airdrop') return;
  const params = decoded.args[2];
  const root = String(params.merkleRoot).toLowerCase();
  const phase = record.data.phases.findIndex(
    (it) =>
      it.start === Number(params.startDate) &&
      it.end === Number(params.endDate) &&
      it.root.toLowerCase() === root
  );
  if (phase >= 0) proof.phase = phase;
  else {
    const candidates = record.data.phases
      .map((it, index) => ({ it, index }))
      .filter(({ it }) => it.root.toLowerCase() === root);
    if (candidates.length === 1) proof.display_phase = candidates[0].index;
  }
}

function recordManualRevert(
  record: LaunchRecord,
  proof: ManualProof,
  receipt: ChainReceipt,
  operation: string,
  actionId?: string
): never {
  proof.state = 'FAILED';
  proof.reverted = true;
  proof.block_number = receipt.blockNumber;
  proof.block_hash = receipt.blockHash;
  const action = actionId ? ` (${actionId})` : '';
  const label =
    proof.action === 'PAY_ARTIST' ? operation : (proof.action ?? operation);
  const message = `Manual ${label} reverted${action}: ${proof.hash}`;
  proof.verification_error = message;
  addLaunchEvent(record, message, true, { fee_wei: receipt.fee_wei });
  throw new LaunchSafetyError(message);
}

async function reconcileArtistPayment(
  record: LaunchRecord,
  proof: ManualProof,
  chain: LaunchChain,
  config: DropForgeConfig
): Promise<boolean> {
  const action = record.data.actions.find((it) => it.kind === 'PAY_ARTIST');
  if (action?.state !== 'PENDING' || !chain.inspectPayment)
    throw new LaunchSafetyError(
      'Artist payment cannot be credited while its signed intent is unresolved'
    );
  const now = Math.floor(Date.now() / 1000);
  if ((proof.verification_retry_at ?? 0) > now) return false;
  delete proof.verification_retry_at;
  let receipt: ChainReceipt | null;
  try {
    receipt = await chain.inspectPayment(record.data, action, proof.hash);
  } catch (error) {
    if (!deferSupplyVerification(record, error, action)) throw error;
    proof.verification_retry_at = now + VERIFICATION_RETRY_SECONDS;
    return false;
  }
  proof.mined = receipt !== null;
  proof.confirmations = receipt?.confirmations;
  if (!receipt || receipt.confirmations < config.confirmations) return false;
  if (receipt.status !== 1)
    recordManualRevert(record, proof, receipt, 'artist payment', action.id);
  action.state = 'CONFIRMED';
  action.hash = proof.hash;
  action.block_number = receipt.blockNumber;
  action.block_hash = receipt.blockHash;
  action.observed = true;
  proof.state = 'CONFIRMED';
  proof.method = 'PAY_ARTIST';
  proof.block_number = receipt.blockNumber;
  proof.block_hash = receipt.blockHash;
  const amount = action.payment
    ? ` · ${formatEther(action.payment.amount_wei)} ETH`
    : '';
  addLaunchEvent(
    record,
    `Claim #${record.data.claim_id}: Artist payment confirmed manually${amount} · ${proof.hash}`,
    false,
    { fee_wei: receipt.fee_wei }
  );
  return true;
}

async function reconcileContractProof(
  record: LaunchRecord,
  proof: ManualProof,
  chain: LaunchChain,
  config: DropForgeConfig,
  publishedMetadata: string,
  waiting: Set<string>
): Promise<void> {
  if (!chain.inspectTransaction)
    throw new LaunchSafetyError(
      'Manual transaction verification is unavailable'
    );
  const { calldata, receipt } = await chain.inspectTransaction(
    record.data.contract,
    record.data.claim_id,
    proof.hash
  );
  proof.mined = receipt !== null;
  proof.confirmations = receipt?.confirmations;
  const decoded = claimAbi.parseTransaction({ data: calldata })!;
  tagManualConfiguration(record, proof, decoded);
  const scope =
    decoded.name === 'airdrop'
      ? (proof.action ?? 'unclassified-airdrop')
      : 'configuration';
  if (
    !receipt ||
    receipt.confirmations <
      manualClaimConfirmations(decoded.name, config.confirmations) ||
    waitsForEarlierProof(decoded.name, scope, waiting)
  ) {
    waiting.add(scope);
    return;
  }
  if (receipt.status !== 1)
    recordManualRevert(record, proof, receipt, decoded.name);
  try {
    applyManualTransaction(record, decoded, proof, receipt, publishedMetadata);
  } catch (error) {
    if (!(error instanceof LaunchSafetyError)) throw error;
    const operation = proof.action ?? decoded.name;
    proof.verification_error = `Manual ${operation} needs review: ${proof.hash}. ${error.message}`;
    throw new LaunchSafetyError(proof.verification_error);
  }
}

function waitsForEarlierProof(
  method: string,
  scope: string,
  waiting: Set<string>
): boolean {
  // Unclassified airdrops can overlap any declared airdrop allocation.
  return (
    waiting.has(scope) ||
    (method === 'airdrop' && waiting.has('unclassified-airdrop')) ||
    (scope === 'unclassified-airdrop' && waiting.size > 0)
  );
}

export async function reconcileManual(
  record: LaunchRecord,
  chain: LaunchChain,
  config: DropForgeConfig,
  publishedMetadata: string = record.data.metadata,
  verifiedReceipts?: Map<string, ChainReceipt>
): Promise<boolean> {
  if (record.data.manual_lease) return false;
  await assertCanonicalManualHistory(record, chain, config, verifiedReceipts);
  const pending = (record.data.manual_transactions ?? []).filter(
    (proof) => proof.state === 'PENDING'
  );
  if (pending.some((proof) => proof.verification_error)) return false;
  const waiting = new Set<string>();
  // Credit proofs in order so a second receipt sees the remaining allocations.
  for (const proof of pending) {
    proof.submitted_at ??= Math.floor(Date.now() / 1000);
    if (proof.action === 'PAY_ARTIST') {
      if (
        !waiting.has(proof.action) &&
        (await reconcileArtistPayment(record, proof, chain, config))
      )
        continue;
      waiting.add(proof.action);
    } else {
      await reconcileContractProof(
        record,
        proof,
        chain,
        config,
        publishedMetadata,
        waiting
      );
    }
  }
  return waiting.size === 0;
}

export class MuseumTransferEvidenceError extends LaunchSafetyError {}

export async function verifiedMuseumReverts(
  config: DropForgeConfig,
  chain: Pick<LaunchChain, 'receipt'>,
  claim: number,
  ctx: RequestContext
): Promise<Map<string, ChainReceipt>> {
  const requiredConfirmations = manualClaimConfirmations(
    'airdrop',
    config.confirmations
  );
  const proofs = (await evidenceForClaim(config, claim, ctx)).filter(
    isMuseumEvidence
  );
  // Check every result first. A faster failed lookup must not mask a successful transfer.
  const results = await Promise.allSettled(
    proofs.map(async ({ hash }) => ({
      hash,
      receipt: await chain.receipt(hash)
    }))
  );
  if (
    results.some(
      (result) =>
        result.status === 'fulfilled' && result.value.receipt?.status === 1
    )
  )
    throw new LaunchSafetyError(
      'The Network Museum airdrop is already completed. Review the recorded transaction before resuming.'
    );

  // Only confirmed reverts clear the guard.
  const reverts = results.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    const { hash, receipt } = result.value;
    if (receipt?.status !== 0 || receipt.confirmations < requiredConfirmations)
      throw new MuseumTransferEvidenceError(
        `The Network Museum airdrop outcome is still uncertain. Check transaction ${hash} in the sending wallet. Drop Forge requires a confirmed revert before it can retry.`
      );
    return [hash.toLowerCase(), receipt] as const;
  });
  return new Map(reverts);
}
