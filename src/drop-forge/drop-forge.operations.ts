import { CustomApiCompliantException } from '@/exceptions';
import { airdropAttempts } from './drop-forge.airdrops.repository';
import { DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM } from '@/airdrop-phases';
import {
  usesSubscriptionQueues,
  verifyCompletedQueues
} from './drop-forge.subscription-queue';
import {
  fetchAllNftFinalSubscriptionsForContractAndToken,
  hasUnassignedFinalSubscriptions
} from '@/api/subscriptions/api.subscriptions.db';
import {
  fetchDistributionReserveWallets,
  refreshNormalizedAirdrops
} from '@/api/distributions/normalized-airdrops';
import {
  airdropPolicyForMint,
  NETWORK_MUSEUM_AIRDROP_POLICY
} from '@/minting-claims/memes-airdrop-policy';
import { mintCard } from '@/mint-log/mint-log-parts';
import { mintLogRecorder } from '@/mint-log/mint-log-recorder';
import { randomUUID, createHash } from 'node:crypto';
import {
  launchConfigured,
  getDropForgeConfig
} from '@/drop-forge/drop-forge.config';
import {
  dropForgeRepository,
  launchId,
  addLaunchEvent
} from '@/drop-forge/drop-forge.repository';
import {
  buildLaunchPlan,
  hashLaunchDistribution,
  sourceMatchesLaunch
} from '@/drop-forge/drop-forge.plan';
import { standardLaunchPlan } from '@/drop-forge/drop-forge.schedule';
import { assertCompletedProcessUnchanged } from '@/drop-forge/drop-forge.workflow';
import {
  ChainReceipt,
  claimAbi,
  EthereumLaunchChain
} from '@/drop-forge/drop-forge.chain';
import { dropForgePreparationRepository } from '@/drop-forge/drop-forge.preparation.repository';
import { validateForgeReporting } from '@/drop-forge/drop-forge.reporting-access';
import {
  evidenceForClaim,
  isMuseumEvidence,
  storeEvidence
} from '@/drop-forge/drop-forge.evidence';
import {
  plannedMuseumWallet,
  hasReservedNonMuseumAllocation,
  isNetworkMuseumTransfer,
  museumCopiesInTransfer,
  tagManualConfiguration,
  verifiedMuseumReverts
} from '@/drop-forge/drop-forge.manual';
import { LaunchRecord, LaunchSafetyError } from '@/drop-forge/drop-forge.types';
import { RequestContext } from '@/request.context';
import { readForgeSettings } from '@/drop-forge/drop-forge.settings';

export async function readyLaunch(
  claim: number,
  ctx: RequestContext
): Promise<LaunchRecord> {
  const config = getDropForgeConfig();
  const id = launchId(config.chainId, config.creator, claim);
  const existing = await dropForgeRepository.find(id, ctx);
  if (existing && existing.state !== 'DRAFT') return existing;
  if (!(await readForgeSettings(config, ctx)).automation_enabled)
    throw new LaunchSafetyError('Automatic launch is off');
  const source = await dropForgeRepository.source(config.creator, claim, ctx);
  if (!source.metadata)
    throw new LaunchSafetyError('Publish Craft changes before launching');
  const chain = new EthereumLaunchChain(config);
  const now = await chain.now();
  const input = standardLaunchPlan(claim, source, now);
  const data = buildLaunchPlan(config, claim, input, source, now, true);
  data.managed = true;
  data.distribution_hash = hashLaunchDistribution(source);
  await validateForgeReporting(config, ctx);
  const result = await dropForgePreparationRepository.run(
    config.creator,
    claim,
    async (prepared, txCtx) => {
      // The preparation lock serializes duplicate Ready clicks with publication.
      const current = await dropForgeRepository.find(id, txCtx);
      if (current && current.state !== 'DRAFT') return current;
      if (!(await readForgeSettings(config, txCtx)).automation_enabled)
        throw new LaunchSafetyError('Automatic launch is off');
      const currentSource = await dropForgeRepository.source(
        config.creator,
        claim,
        txCtx
      );
      if (!sourceMatchesLaunch(currentSource, data))
        throw new LaunchSafetyError(
          'Distribution changed while preparing launch; retry'
        );
      await assertCompletedProcessUnchanged(
        config.creator,
        claim,
        currentSource.rows,
        txCtx
      );
      if (usesSubscriptionQueues(config.creator, claim)) {
        const rows = await fetchAllNftFinalSubscriptionsForContractAndToken(
          config.creator,
          claim,
          undefined,
          txCtx
        );
        try {
          verifyCompletedQueues(rows, prepared);
        } catch (error) {
          if (error instanceof CustomApiCompliantException)
            throw new LaunchSafetyError(error.message);
          throw error;
        }
      } else if (
        await hasUnassignedFinalSubscriptions(config.creator, claim, txCtx)
      )
        throw new LaunchSafetyError(
          'Process Public subscriptions before launching'
        );
      // Older completed jobs can have a stale wallet summary after a Craft save.
      await refreshNormalizedAirdrops(
        config.creator,
        claim,
        await fetchDistributionReserveWallets(txCtx),
        txCtx,
        (write) =>
          mintLogRecorder.writeWithin(
            {
              kind: 'dist.airdrops',
              card: mintCard(config.creator, claim),
              actor: { type: 'service', wallet: null, authority: null },
              intent: {
                route: 'Drop Forge Launch airdrop reconciliation',
                params: {},
                body: null
              }
            },
            txCtx.connection!,
            write
          )
      );
      await dropForgeRepository.assertPrepared(data, currentSource.rows, txCtx);
      data.manual_transactions = (
        await evidenceForClaim(config, claim, txCtx)
      ).map((proof) => ({
        ...proof,
        state: 'PENDING' as const
      }));
      const saved: LaunchRecord = {
        id,
        revision: current?.revision ?? 0,
        state: 'ARMED',
        error: null,
        data,
        updated_at: Date.now()
      };
      addLaunchEvent(
        saved,
        `Claim #${claim}: Launch requested; initialization queued.`
      );
      await dropForgeRepository.save(saved, txCtx, true);
      return saved;
    },
    ctx,
    false,
    true
  );
  return result;
}
export async function requestMetadataUpdate(
  claim: number,
  ctx: RequestContext
): Promise<LaunchRecord> {
  const config = getDropForgeConfig();
  const id = launchId(config.chainId, config.creator, claim);
  const source = await dropForgeRepository.source(config.creator, claim, ctx);
  if (!source.metadata)
    throw new LaunchSafetyError('Publish updated Craft metadata first');
  const now = await new EthereumLaunchChain(config).now();
  await dropForgeRepository.change(
    id,
    (record) => {
      if (
        !record.data.managed ||
        record.state === 'CANCELLED' ||
        record.data.manual_lease
      )
        throw new LaunchSafetyError(
          'This launch cannot accept an automatic metadata update'
        );
      if (!sourceMatchesLaunch(source, record.data))
        throw new LaunchSafetyError(
          'Edition or distribution changed; metadata update cannot change launch allocations'
        );
      if (
        record.data.actions.some(
          (it) =>
            it.kind === 'METADATA' &&
            ['RESERVED', 'SIGNED'].includes(it.state) &&
            it.target_metadata !== source.metadata
        )
      ) {
        throw new LaunchSafetyError(
          'A metadata transaction is in flight; wait for its reconciliation before requesting a newer publication'
        );
      }
      const superseded = record.data.actions.filter(
        (it) =>
          it.kind === 'METADATA' &&
          it.state === 'PENDING' &&
          it.target_metadata !== source.metadata
      );
      if (superseded.length) {
        record.data.actions = record.data.actions.filter(
          (it) => !superseded.includes(it)
        );
        if (
          record.state === 'BLOCKED' &&
          [
            'A newer Craft publication exists; request its metadata update',
            'Craft publication changed before metadata signing'
          ].includes(record.error ?? '')
        ) {
          record.state = 'RUNNING';
          record.error = null;
        }
        addLaunchEvent(
          record,
          `Claim #${claim}: Unsubmitted metadata request superseded by the current publication.`
        );
      }
      const actionId = `metadata-${createHash('sha256').update(source.metadata).digest('hex').slice(0, 24)}`;
      if (
        record.data.metadata === source.metadata ||
        record.data.actions.some(
          (it) =>
            it.target_metadata === source.metadata && it.state !== 'CONFIRMED'
        )
      )
        return;
      const next = record.data.actions.findIndex(
        (it) => it.state !== 'CONFIRMED' && it.due > now + 600
      );
      const phase =
        [...record.data.actions]
          .reverse()
          .find(
            (it) =>
              it.kind !== 'AIRDROP' &&
              it.kind !== 'METADATA' &&
              it.state === 'CONFIRMED'
          )?.phase ?? 0;
      const action = {
        id: `${actionId}-${record.revision}`,
        label: 'Metadata update',
        kind: 'METADATA' as const,
        phase,
        due: now,
        deadline: now + 86400,
        recipients: [],
        state: 'PENDING' as const,
        target_metadata: source.metadata
      };
      if (next < 0) record.data.actions.push(action);
      else record.data.actions.splice(next, 0, action);
      if (record.state === 'COMPLETED') record.state = 'RUNNING';
      addLaunchEvent(
        record,
        `Claim #${claim}: Published metadata update queued.`
      );
    },
    ctx,
    true
  );
  return (await dropForgeRepository.find(id, ctx))!;
}
type ManualRequest = {
  wallet: string;
  operation: string;
  lease?: string;
  hash?: string;
  actionHint?: string;
  calldata?: string;
};

async function prepareManualSubmission(
  id: string,
  config: ReturnType<typeof getDropForgeConfig>,
  chain: EthereumLaunchChain,
  claim: number,
  request: ManualRequest,
  ctx: RequestContext
): Promise<ManualRequest> {
  const { hash, wallet, lease, actionHint } = request;
  if (!hash) throw new LaunchSafetyError('Transaction hash is required');
  const data = (await dropForgeRepository.find(id, ctx))?.data;
  const held = data?.manual_lease;
  const owned = held && ownsManualLease(held, wallet, lease) ? held : undefined;
  const hintedCategory = owned?.action ?? actionHint;
  let calldata: string | undefined;
  if (hintedCategory === 'PAY_ARTIST')
    await chain.inspectPaymentSubmission(hash, wallet);
  else
    calldata = (
      await chain.inspectTransaction(config.creator, claim, hash, wallet)
    ).calldata;
  let museumWallet = plannedMuseumWallet(data);
  if (
    !museumWallet &&
    calldata &&
    (hintedCategory === 'NETWORK_MUSEUM_AIRDROP' ||
      airdropPolicyForMint(claim) === NETWORK_MUSEUM_AIRDROP_POLICY)
  ) {
    const source = await dropForgeRepository.source(config.creator, claim, ctx);
    museumWallet = source.rows.find(
      (row) => row.phase === DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM
    )?.wallet;
  }
  const { category, museumTransfer } = classifyClaimSubmission(
    claim,
    calldata,
    data,
    museumWallet,
    hintedCategory
  );
  if (museumTransfer) {
    await archiveMuseumSubmission(config, id, claim, hash, category, ctx);
  } else {
    await storeEvidence(config, claim, hash, data ? undefined : category, ctx);
  }
  return {
    ...request,
    lease: owned?.id ?? lease,
    actionHint: category,
    calldata
  };
}

function classifyClaimSubmission(
  claim: number,
  calldata: string | undefined,
  data: LaunchRecord['data'] | undefined,
  museumWallet: string | undefined,
  category: string | undefined
): { category: string | undefined; museumTransfer: boolean } {
  const ordinary = { category, museumTransfer: false };
  if (
    category !== 'NETWORK_MUSEUM_AIRDROP' &&
    airdropPolicyForMint(claim) !== NETWORK_MUSEUM_AIRDROP_POLICY
  )
    return ordinary;
  const decoded = calldata
    ? claimAbi.parseTransaction({ data: calldata })
    : null;
  const exactMuseumTransfer = isNetworkMuseumTransfer(decoded, museumWallet);
  if (category === 'NETWORK_MUSEUM_AIRDROP' && !exactMuseumTransfer)
    throw new LaunchSafetyError(
      'The transaction must send exactly one copy to the Network Museum'
    );
  if (exactMuseumTransfer)
    return hasReservedNonMuseumAllocation(data, category, museumWallet)
      ? ordinary
      : { category: 'NETWORK_MUSEUM_AIRDROP', museumTransfer: true };

  // A mixed airdrop keeps its category for reconciliation. Guard the Museum
  // copy independently when the category cannot account for what was sent.
  const copies = museumCopiesInTransfer(decoded, museumWallet);
  return {
    category,
    museumTransfer:
      copies > BigInt(0) &&
      !hasReservedNonMuseumAllocation(data, category, museumWallet, copies)
  };
}

function manualSignerLockId(
  config: ReturnType<typeof getDropForgeConfig>
): string {
  return `${config.chainId}:${config.signer.toLowerCase()}`;
}

async function archiveMuseumSubmission(
  config: ReturnType<typeof getDropForgeConfig>,
  id: string,
  claim: number,
  hash: string,
  category: string | undefined,
  ctx: RequestContext
): Promise<void> {
  // Commit the hash before updating Launch, under the same lock as BEGIN.
  await dropForgeRepository.wallet(
    manualSignerLockId(config),
    async (_, txCtx) => {
      const current = await dropForgeRepository.find(id, txCtx);
      const action = submittedProof(current?.data, hash)?.action;
      // Preserve an existing category while recording the verified transfer.
      await storeEvidence(
        config,
        claim,
        hash,
        action ?? category,
        txCtx,
        undefined,
        true
      );
    },
    { timer: ctx.timer }
  );
}

async function assertMuseumEvidenceUnchanged(
  config: ReturnType<typeof getDropForgeConfig>,
  claim: number,
  reverts: ReadonlyMap<string, ChainReceipt>,
  ctx: RequestContext
): Promise<void> {
  const proofs = await evidenceForClaim(config, claim, ctx);
  if (
    proofs.some(
      (proof) =>
        isMuseumEvidence(proof) && !reverts.has(proof.hash.toLowerCase())
    )
  )
    throw new LaunchSafetyError(
      'Network Museum transaction evidence changed; refresh and try again'
    );
}

function recordMuseumReverts(
  record: LaunchRecord,
  reverts: ReadonlyMap<string, ChainReceipt>
): void {
  for (const proof of record.data.manual_transactions ?? []) {
    if (proof.state !== 'PENDING') continue;
    const receipt = reverts.get(proof.hash.toLowerCase());
    if (!receipt) continue;
    proof.state = 'FAILED';
    proof.method = 'airdrop';
    proof.block_number = receipt.blockNumber;
    proof.block_hash = receipt.blockHash;
    proof.confirmations = receipt.confirmations;
    proof.mined = true;
    delete proof.verification_error;
  }
}

async function beginManualOperation(
  record: LaunchRecord,
  chain: EthereumLaunchChain,
  { wallet, actionHint }: ManualRequest,
  pendingOnClaim: boolean,
  reverts: ReadonlyMap<string, ChainReceipt>
): Promise<string> {
  recordMuseumReverts(record, reverts);
  assertMuseumAirdropCanStart(record, actionHint);
  if (pendingOnClaim || record.data.manual_lease)
    throw new LaunchSafetyError(
      'A transaction is already in flight; wait for reconciliation before manual work'
    );
  const id = randomUUID();
  record.data.manual_lease = {
    id,
    wallet,
    action: actionHint,
    previous_state: record.state,
    nonce: await chain.nonce(wallet, true)
  };
  record.state = 'PAUSED';
  addLaunchEvent(
    record,
    `Claim #${record.data.claim_id}: Automatic execution paused for a manual transaction.`,
    false,
    { audit_only: true }
  );
  return id;
}

export async function coordinateManual(
  claim: number,
  wallet: string,
  operation: string,
  lease: string | undefined,
  hash: string | undefined,
  actionHint: string | undefined,
  ctx: RequestContext
): Promise<string | null> {
  // Existing manual operations remain usable before automation is configured.
  if (!launchConfigured()) return null;
  const config = getDropForgeConfig();
  const chain = new EthereumLaunchChain(config);
  const id = launchId(config.chainId, config.creator, claim);
  const request = { wallet, operation, lease, hash, actionHint };
  const submission =
    operation === 'SUBMIT'
      ? await prepareManualSubmission(id, config, chain, claim, request, ctx)
      : request;
  const museumBegin =
    operation === 'BEGIN' && actionHint === 'NETWORK_MUSEUM_AIRDROP';
  const reverts = museumBegin
    ? await verifiedMuseumReverts(config, chain, claim, ctx)
    : new Map<string, ChainReceipt>();

  let leaseId: string | null = null;
  const rejection = await dropForgeRepository.wallet(
    manualSignerLockId(config),
    async (pending, txCtx) => {
      const found = await dropForgeRepository.find(id, txCtx);
      if (operation === 'BEGIN' && actionHint?.endsWith('_AIRDROP')) {
        const attempts = await airdropAttempts.list(id, txCtx);
        if (
          attempts.some((a) => a.batches.some((b) => b.action === actionHint))
        )
          throw new LaunchSafetyError('Airdrop already reserved or completed');
      }
      if (museumBegin)
        await assertMuseumEvidenceUnchanged(config, claim, reverts, txCtx);
      if (!found) return;
      return dropForgeRepository.change(
        id,
        async (record) => {
          if (operation === 'BEGIN') {
            leaseId = await beginManualOperation(
              record,
              chain,
              request,
              pending.launch_id === id,
              reverts
            );
            return;
          }
          return finishManualOperation(
            record,
            chain,
            submission,
            txCtx,
            config
          );
        },
        txCtx,
        true
      );
    },
    ctx
  );
  if (rejection) throw rejection;
  return leaseId;
}

export function assertMuseumAirdropCanStart(
  record: LaunchRecord,
  actionHint: string | undefined
): void {
  if (actionHint !== 'NETWORK_MUSEUM_AIRDROP') return;
  const museum = record.data.actions.find(
    (action) =>
      action.kind === 'AIRDROP' &&
      action.label === DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM
  );
  if (
    museum?.state === 'CONFIRMED' ||
    record.data.manual_transactions?.some(
      (proof) => isMuseumEvidence(proof) && proof.state === 'PENDING'
    )
  )
    throw new LaunchSafetyError(
      'The Network Museum airdrop is already submitted or completed'
    );
}

function ownsManualLease(
  held: NonNullable<LaunchRecord['data']['manual_lease']>,
  wallet: string,
  lease: string | undefined
): boolean {
  return (
    (lease === undefined || held.id === lease) &&
    held.wallet.toLowerCase() === wallet.toLowerCase()
  );
}

async function assertManualNonceUnchanged(
  chain: EthereumLaunchChain,
  wallet: string,
  nonce: number
): Promise<void> {
  const [latest, pending] = await Promise.all([
    chain.nonce(wallet, false),
    chain.nonce(wallet, true)
  ]);
  if (latest !== nonce || pending !== nonce)
    throw new LaunchSafetyError(
      'Manual transaction outcome is uncertain; register its hash before resuming'
    );
}

async function finishManualOperation(
  record: LaunchRecord,
  chain: EthereumLaunchChain,
  submission: ManualRequest,
  ctx: RequestContext,
  config: ReturnType<typeof getDropForgeConfig>
): Promise<LaunchSafetyError | void> {
  const { wallet, operation, lease, hash, actionHint, calldata } = submission;
  const held = record.data.manual_lease;
  const ownershipChanged =
    held &&
    (!ownsManualLease(held, wallet, lease) ||
      (operation === 'SUBMIT' && lease === undefined));
  const verifiedMuseumSubmission =
    operation === 'SUBMIT' && hash && actionHint === 'NETWORK_MUSEUM_AIRDROP';
  if (ownershipChanged && !verifiedMuseumSubmission)
    throw new LaunchSafetyError('Manual operation ownership changed');
  if (operation === 'CANCEL' && held)
    await assertManualNonceUnchanged(chain, wallet, held.nonce);
  const registered =
    operation === 'SUBMIT' && hash
      ? await attachSubmittedProof(
          record,
          config,
          hash,
          actionHint,
          calldata,
          ctx
        )
      : false;
  // Commit an already broadcast Museum transaction for reconciliation before
  // reporting the stale lease. Leave the other operator’s hold untouched.
  if (ownershipChanged)
    return new LaunchSafetyError('Manual operation ownership changed');
  if (!held) return;
  record.state =
    held.previous_state === 'COMPLETED' ? 'RUNNING' : held.previous_state;
  delete record.data.manual_lease;
  if (!registered)
    addLaunchEvent(
      record,
      `Claim #${record.data.claim_id}: Manual wallet hold released.`,
      false,
      { audit_only: true }
    );
}

function submittedProof(data: LaunchRecord['data'] | undefined, hash: string) {
  return data?.manual_transactions?.find(
    (proof) => proof.hash.toLowerCase() === hash.toLowerCase()
  );
}

function replaceableProofAction(
  existing: ReturnType<typeof submittedProof>
): string | undefined {
  return existing?.state === 'PENDING' && existing.verification_error
    ? existing.action
    : undefined;
}

function museumProofReplacement(
  existing: ReturnType<typeof submittedProof>
): string | undefined {
  if (!existing?.action || existing.action === 'NETWORK_MUSEUM_AIRDROP')
    return undefined;
  const replaceAction = replaceableProofAction(existing);
  if (!replaceAction)
    throw new LaunchSafetyError(
      'Transaction evidence is already assigned to another claim or action'
    );
  return replaceAction;
}

async function attachSubmittedProof(
  record: LaunchRecord,
  config: ReturnType<typeof getDropForgeConfig>,
  hash: string,
  actionHint: string | undefined,
  calldata: string | undefined,
  ctx: RequestContext
): Promise<boolean> {
  if (actionHint) {
    const existing = submittedProof(record.data, hash);
    const replaceAction =
      actionHint === 'NETWORK_MUSEUM_AIRDROP'
        ? museumProofReplacement(existing)
        : replaceableProofAction(existing);
    await storeEvidence(
      config,
      record.data.claim_id,
      hash,
      actionHint,
      ctx,
      replaceAction
    );
  }
  const registered = registerManualTransaction(
    record,
    hash,
    actionHint,
    calldata
  );
  if (registered)
    addLaunchEvent(
      record,
      `Claim #${record.data.claim_id}: Manual transaction evidence recorded: ${hash}`,
      false,
      { audit_only: true }
    );
  return registered;
}

function registerManualTransaction(
  record: LaunchRecord,
  hash: string,
  actionHint: string | undefined,
  calldata: string | undefined
): boolean {
  record.data.manual_transactions ??= [];
  const existing = submittedProof(record.data, hash);
  if (existing) {
    if (existing.state !== 'PENDING') return false;
    const canAssign = !existing.action && actionHint;
    if (!existing.verification_error && !canAssign) return false;
    if (actionHint) existing.action = actionHint;
    delete existing.verification_error;
    return true;
  }
  const proof = {
    hash,
    state: 'PENDING' as const,
    action: actionHint,
    submitted_at: Math.floor(Date.now() / 1000)
  };
  if (calldata) {
    const decoded = claimAbi.parseTransaction({ data: calldata });
    if (decoded) tagManualConfiguration(record, proof, decoded);
  }
  record.data.manual_transactions.push(proof);
  return true;
}
