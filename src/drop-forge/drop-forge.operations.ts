import { DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM } from '@/airdrop-phases';
import { hasUnassignedFinalSubscriptions } from '@/api/subscriptions/api.subscriptions.db';
import {
  fetchDistributionReserveWallets,
  refreshNormalizedAirdrops
} from '@/api/distributions/normalized-airdrops';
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
import { claimAbi, EthereumLaunchChain } from '@/drop-forge/drop-forge.chain';
import { dropForgePreparationRepository } from '@/drop-forge/drop-forge.preparation.repository';
import { validateForgeReporting } from '@/drop-forge/drop-forge.reporting-access';
import {
  evidenceForClaim,
  storeEvidence
} from '@/drop-forge/drop-forge.evidence';
import {
  isNetworkMuseumTransfer,
  tagManualConfiguration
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
    async (_, txCtx) => {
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
      if (await hasUnassignedFinalSubscriptions(config.creator, claim, txCtx))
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
      ).map((proof) => ({ ...proof, state: 'PENDING' as const }));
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
  let calldata: string | undefined;
  let submittedCategory: string | undefined;
  let submittedLease = lease;
  if (operation === 'SUBMIT') {
    if (!hash) throw new LaunchSafetyError('Transaction hash is required');
    const data = (await dropForgeRepository.find(id, ctx))?.data;
    const held = data?.manual_lease;
    if (held && ownsManualLease(held, wallet, lease)) {
      submittedLease = held.id;
      submittedCategory = held.action;
    }
    submittedCategory ??= actionHint;
    if (submittedCategory === 'PAY_ARTIST')
      await chain.inspectPaymentSubmission(hash, wallet);
    else
      calldata = (
        await chain.inspectTransaction(config.creator, claim, hash, wallet)
      ).calldata;
    if (
      submittedCategory === 'NETWORK_MUSEUM_AIRDROP' &&
      (!calldata ||
        !isNetworkMuseumTransfer(claimAbi.parseTransaction({ data: calldata })))
    )
      throw new LaunchSafetyError(
        'The transaction must send exactly one copy to the Network Museum'
      );
    // Archive a managed transaction independently of the lease. Assign its
    // category in the same transaction that accepts the submission.
    await storeEvidence(
      config,
      claim,
      hash,
      data ? undefined : submittedCategory,
      ctx
    );
  }
  const museumBegin =
    operation === 'BEGIN' && actionHint === 'NETWORK_MUSEUM_AIRDROP';
  const checkedMuseumEvidence = new Set<string>();
  if (museumBegin) {
    const current = await dropForgeRepository.find(id, ctx);
    if (!current || current.state === 'DRAFT') {
      const proofs = (await evidenceForClaim(config, claim, ctx)).filter(
        (proof) => proof.action === actionHint
      );
      // Check the chain before taking the shared signer lock. An absent hash can
      // be retried once the node has dropped it; known or mined sends still block.
      const active = await Promise.all(
        proofs.map(async ({ hash }) => {
          const receipt = await chain.receipt(hash);
          if (receipt) return receipt.status !== 0;
          return chain.hasTransaction(hash);
        })
      );
      if (active.some(Boolean))
        throw new LaunchSafetyError(
          'The Network Museum airdrop is already submitted or completed'
        );
      proofs.forEach(({ hash }) =>
        checkedMuseumEvidence.add(hash.toLowerCase())
      );
    }
  }

  let leaseId: string | null = null;
  await dropForgeRepository.wallet(
    `${config.chainId}:${config.signer.toLowerCase()}`,
    async (pending, txCtx) => {
      const found = await dropForgeRepository.find(id, txCtx);
      if (museumBegin && (!found || found.state === 'DRAFT')) {
        const previous = await evidenceForClaim(config, claim, txCtx);
        if (
          previous.some(
            (proof) =>
              proof.action === actionHint &&
              !checkedMuseumEvidence.has(proof.hash.toLowerCase())
          )
        )
          throw new LaunchSafetyError(
            'Network Museum transaction evidence changed; refresh and try again'
          );
      }
      if (!found) return;
      await dropForgeRepository.change(
        id,
        async (record) => {
          if (operation === 'BEGIN') {
            assertMuseumAirdropCanStart(record, actionHint);
            if (pending.launch_id === id || record.data.manual_lease)
              throw new LaunchSafetyError(
                'A transaction is already in flight; wait for reconciliation before manual work'
              );
            leaseId = randomUUID();
            record.data.manual_lease = {
              id: leaseId,
              wallet,
              action: actionHint,
              previous_state: record.state,
              nonce: await chain.nonce(wallet, true)
            };
            record.state = 'PAUSED';
            addLaunchEvent(
              record,
              `Claim #${claim}: Automatic execution paused for a manual transaction.`,
              false,
              { audit_only: true }
            );
            return;
          }
          await finishManualOperation(
            record,
            chain,
            {
              wallet,
              operation,
              lease: submittedLease,
              hash,
              actionHint: submittedCategory,
              calldata
            },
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
  return leaseId;
}

export function assertMuseumAirdropCanStart(
  record: LaunchRecord,
  actionHint: string | undefined
): void {
  if (actionHint !== 'NETWORK_MUSEUM_AIRDROP' || record.state === 'DRAFT')
    return;
  const museum = record.data.actions.find(
    (action) =>
      action.kind === 'AIRDROP' &&
      action.label === DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM
  );
  if (
    museum?.state === 'CONFIRMED' ||
    record.data.manual_transactions?.some(
      (proof) => proof.action === actionHint && proof.state === 'PENDING'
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

async function finishManualOperation(
  record: LaunchRecord,
  chain: EthereumLaunchChain,
  submission: {
    wallet: string;
    operation: string;
    lease: string | undefined;
    hash: string | undefined;
    actionHint: string | undefined;
    calldata: string | undefined;
  },
  ctx: RequestContext,
  config: ReturnType<typeof getDropForgeConfig>
): Promise<void> {
  const { wallet, operation, lease, hash, actionHint, calldata } = submission;
  const held = record.data.manual_lease;
  if (
    held &&
    (!ownsManualLease(held, wallet, lease) ||
      (operation === 'SUBMIT' && lease === undefined))
  )
    throw new LaunchSafetyError('Manual operation ownership changed');
  if (operation === 'CANCEL' && held) {
    const [latest, pendingNonce] = await Promise.all([
      chain.nonce(wallet, false),
      chain.nonce(wallet, true)
    ]);
    if (latest !== held.nonce || pendingNonce !== held.nonce)
      throw new LaunchSafetyError(
        'Manual transaction outcome is uncertain; register its hash before resuming'
      );
  }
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
  if (held) {
    record.state =
      held.previous_state === 'COMPLETED' ? 'RUNNING' : held.previous_state;
    delete record.data.manual_lease;
  }
  if (!registered && !held) return;
  const message = registered
    ? 'Manual transaction evidence recorded: ' + hash
    : 'Manual wallet hold released.';
  addLaunchEvent(record, `Claim #${record.data.claim_id}: ${message}`, false, {
    audit_only: true
  });
}

function submittedProof(data: LaunchRecord['data'] | undefined, hash: string) {
  return data?.manual_transactions?.find(
    (proof) => proof.hash.toLowerCase() === hash.toLowerCase()
  );
}

async function attachSubmittedProof(
  record: LaunchRecord,
  config: ReturnType<typeof getDropForgeConfig>,
  hash: string,
  actionHint: string | undefined,
  calldata: string | undefined,
  ctx: RequestContext
): Promise<boolean> {
  const existing = submittedProof(record.data, hash);
  if (actionHint) {
    const replaceAction =
      existing?.state === 'PENDING' && existing.verification_error
        ? existing.action
        : undefined;
    await storeEvidence(
      config,
      record.data.claim_id,
      hash,
      actionHint,
      ctx,
      replaceAction
    );
  }
  return registerManualTransaction(record, hash, actionHint, calldata);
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
