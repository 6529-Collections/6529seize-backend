import { isNetworkMuseumDelivery } from '@/minting-claims/memes-airdrop-policy';
import { reconcileAirdrops } from './drop-forge.airdrops';
import { airdropAttempts } from './drop-forge.airdrops.repository';
import { DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM } from '@/airdrop-phases';
import {
  dueActions,
  reportActionFailure,
  reportPhaseCompletion,
  isPhaseAction,
  capRankedAirdrop,
  skipSoldOutAction,
  launchGroup
} from '@/drop-forge/drop-forge.groups';
import {
  DropForgeRecovery,
  originalRecovery
} from '@/drop-forge/drop-forge.recovery';
import { Transaction } from 'ethers';
import { isRetryableProviderError } from '@/ethereum-rpc/ethereum-rpc-client';
import { DropForgeConfig } from '@/drop-forge/drop-forge.config';
import { LaunchChain, ChainReceipt } from '@/drop-forge/drop-forge.chain';
import { LaunchAttempt } from '@/drop-forge/drop-forge.attempt';
import {
  completeLaunchIfSettled,
  matchesObservedProof,
  mirrorCompletion,
  recordObservedCompletion
} from '@/drop-forge/drop-forge.completion';
import {
  assertManualProofCanonical,
  MuseumTransferEvidenceError,
  reconcileManual,
  verifiedMuseumReverts
} from '@/drop-forge/drop-forge.manual';
import { recordWalletBlock } from '@/drop-forge/drop-forge.wallet-retry';
import { launchActionConfirmations } from '@/drop-forge/drop-forge.policy';
import {
  PUBLIC_SUBSCRIPTION_AIRDROP_LABEL,
  launchPreparationSeconds,
  sourceMatchesLaunch,
  SUBMISSION_CUTOFF_SECONDS
} from '@/drop-forge/drop-forge.plan';
import {
  addLaunchEvent,
  DropForgeRepository,
  setLaunchState
} from '@/drop-forge/drop-forge.repository';
import {
  isPendingLaunchReport,
  LaunchAction,
  clearAirdropCap,
  LaunchRecord,
  LaunchRpcReadError,
  LaunchRpcUnavailableError,
  SupplyEvidenceError,
  LaunchSafetyError,
  LaunchWalletBlockError,
  DROP_FORGE_PLAN_VERSION,
  assertPhaseScopedPlan,
  isLaunchActionSettled,
  transactionAirdropRecipients
} from '@/drop-forge/drop-forge.types';
import { RequestContext } from '@/request.context';
import { Logger } from '@/logging';
import {
  awaitsManualResearchSupply,
  blocksResearchDelivery,
  manualResearchCheck,
  researchAirdropAmount
} from '@/drop-forge/drop-forge.research';
import {
  artistPaymentLimit,
  readForgeSettings,
  disabledActionReason,
  recordDisabledAction
} from '@/drop-forge/drop-forge.settings';
import { DropForgeSettingsEntity } from '@/entities/IDropForgeSettings';
import { FINALIZED_INDEXING_LAG_WARNING } from '@/drop-forge/drop-forge.supply';
import {
  deferSupplyVerification,
  isSupplyWait,
  VERIFICATION_RETRY_SECONDS
} from '@/drop-forge/drop-forge.verification';

const logger = Logger.get('DROP_FORGE_LAUNCH');
const MANUAL_RESEARCH_RETRY_DELAYS = [60, 300, 900, 900, 900];

type Work = { record: LaunchRecord; action: LaunchAction };
type PendingSigner = { launch_id: string | null; action_id: string | null };
const runnable = (record: LaunchRecord) =>
  ['ARMED', 'RUNNING'].includes(record.state);

const legacyIndexingBlock = (record: LaunchRecord) =>
  record.state === 'BLOCKED' && record.error === FINALIZED_INDEXING_LAG_WARNING;

function canFinalizeInactive(record: LaunchRecord): boolean {
  if (
    !record.data.actions.length ||
    !record.data.actions.every(isLaunchActionSettled)
  )
    return false;
  if (record.state === 'BLOCKED') return legacyIndexingBlock(record);
  return (
    (record.state === 'PAUSED' || runnable(record)) &&
    !!record.data.manual_transactions?.some(
      (proof) =>
        proof.state === 'CONFIRMED' &&
        (proof.action === 'PAY_ARTIST' || proof.action === 'RESEARCH_AIRDROP')
    )
  );
}

function clearObsoleteIndexingBlock(record: LaunchRecord): void {
  if (!legacyIndexingBlock(record) || record.data.indexing_delay) return;
  // Only clear the old indexing error after a fresh check narrows the wait
  // to Ethereum finality. Never infer permission to resume scheduling.
  if (
    record.data.actions.some(
      (action) => action.supply_evidence?.wait_for === 'FINALITY'
    )
  ) {
    record.state = 'PAUSED';
    record.error = null;
  }
}

function needsInactiveReconciliation(record: LaunchRecord): boolean {
  const proofs = record.data.manual_transactions ?? [];
  if (canFinalizeInactive(record)) {
    return (
      !record.data.manual_lease &&
      !proofs.some(
        (proof) => proof.state === 'PENDING' && proof.verification_error
      )
    );
  }
  return (
    proofs.some((proof) => proof.state === 'PENDING') ||
    manualResearchCheck(record, SUBMISSION_CUTOFF_SECONDS) !== undefined
  );
}

function isTemporaryLaunchRead(error: unknown): boolean {
  return (
    error instanceof LaunchRpcReadError ||
    error instanceof LaunchRpcUnavailableError ||
    (!(error instanceof LaunchSafetyError) && isRetryableProviderError(error))
  );
}

function researchReadFailure(error: unknown) {
  const temporary = isTemporaryLaunchRead(error);
  if (!temporary && !(error instanceof LaunchSafetyError)) throw error;
  return {
    retryable:
      temporary ||
      (error instanceof SupplyEvidenceError && error.issue !== 'INVALID'),
    message:
      error instanceof LaunchSafetyError
        ? error.message
        : 'RPC verification temporarily unavailable'
  };
}

const RETRYABLE_RECONCILIATION_SQL_CODES = new Set([
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT',
  'ER_CON_COUNT_ERROR',
  'ER_TOO_MANY_USER_CONNECTIONS',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'PROTOCOL_SEQUENCE_TIMEOUT',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN'
]);

type MysqlErrorDetails = { code?: string; errno?: number };

function isRetryableReconciliationSqlError(error: unknown): boolean {
  const details = error as
    | (MysqlErrorDetails & {
        cause?: MysqlErrorDetails;
        driverError?: MysqlErrorDetails;
      })
    | null
    | undefined;
  return [details, details?.driverError, details?.cause].some(
    (candidate) =>
      RETRYABLE_RECONCILIATION_SQL_CODES.has(candidate?.code ?? '') ||
      candidate?.errno === 1205 ||
      candidate?.errno === 1213
  );
}

function handleInactiveReconciliationError(
  record: LaunchRecord,
  error: unknown,
  targeted: boolean,
  checkingReceipts: boolean
): boolean {
  const finalizing = canFinalizeInactive(record);
  if (
    finalizing &&
    !checkingReceipts &&
    isRetryableReconciliationSqlError(error)
  ) {
    // Let the wallet transaction roll back before retrying, including when
    // MySQL already aborted it or completion flags were partially written.
    throw error;
  }
  if (finalizing && checkingReceipts && isTemporaryLaunchRead(error)) {
    if (targeted) throw error;
    logger.warn(
      `Claim #${record.data.claim_id}: settled launch verification deferred after a temporary RPC read failure`
    );
    return false;
  }
  if (error instanceof LaunchRpcUnavailableError) throw error;
  setLaunchState(
    record,
    'BLOCKED',
    error instanceof LaunchSafetyError
      ? error.message
      : 'Manual transaction reconciliation failed'
  );
  return true;
}

export function waitingForPhaseAirdrops(
  record: LaunchRecord,
  action: LaunchAction
): boolean {
  if (
    action.kind === 'AIRDROP' &&
    (action.phase === 0 || action.label?.endsWith(' Subscription Airdrops')) &&
    record.data.actions.some(
      (setup) =>
        setup.phase === action.phase &&
        (setup.kind === 'INITIALIZE' || setup.kind === 'UPDATE') &&
        setup.state !== 'CONFIRMED'
    )
  )
    return true;
  if (action.ranked_subscription) {
    const preceding = record.data.actions.slice(
      0,
      record.data.actions.indexOf(action)
    );
    return preceding.some(
      (earlier) =>
        earlier.phase === action.phase && !isLaunchActionSettled(earlier)
    );
  }
  return (
    action.label === PUBLIC_SUBSCRIPTION_AIRDROP_LABEL &&
    !!record.data.separate_public_airdrops &&
    record.data.actions.some(
      (earlier) =>
        earlier.phase === action.phase &&
        !isLaunchActionSettled(earlier) &&
        (earlier.kind === 'UPDATE' ||
          (earlier.kind === 'AIRDROP' &&
            earlier.label !== action.label &&
            earlier.label?.endsWith(' Subscription Airdrops')))
    )
  );
}

function hasPendingManualWork(record: LaunchRecord): boolean {
  return (
    !!record.data.manual_lease ||
    !!record.data.manual_transactions?.some(
      (proof) => proof.state === 'PENDING'
    )
  );
}

function waitingForWalletRetry(
  record: LaunchRecord,
  action: LaunchAction,
  now: number
): boolean {
  const block = record.data.wallet_blocks?.[launchGroup(action)];
  return !!block && (block.retry_at === null || block.retry_at > now);
}

function clearUnsubmittedAction(
  action: LaunchAction,
  pending: PendingSigner
): void {
  action.state = 'PENDING';
  clearAirdropCap(action);
  delete action.unsigned_tx;
  delete action.signed_tx;
  delete action.hash;
  delete action.confirmations;
  delete action.broadcast_possible;
  pending.launch_id = null;
  pending.action_id = null;
}

export class DropForgeWorker {
  constructor(
    private readonly config: DropForgeConfig,
    private readonly repository: DropForgeRepository,
    private readonly chain: LaunchChain,
    private readonly signer: { sign(unsigned: string): Promise<string> }
  ) {}

  async tick(target?: string): Promise<void> {
    const walletId = `${this.config.chainId}:${this.config.signer.toLowerCase()}`;
    const targeted = !!target;
    const work = await this.repository.wallet(
      walletId,
      async (pending, ctx): Promise<Work | null> => {
        const settings = await readForgeSettings(this.config, ctx, true);
        if (pending.launch_id)
          return !target || pending.launch_id === target
            ? this.pendingWork(pending, ctx, settings)
            : null;
        const candidates = target
          ? [await this.repository.find(target, ctx)].filter(
              (it): it is LaunchRecord => !!it
            )
          : await this.repository.active(await this.chain.now(), ctx);
        for (const candidate of candidates) {
          const record = await this.repository.lockLaunch(candidate.id, ctx);
          if (
            !(await this.canReserveCandidate(record, ctx, settings, targeted))
          )
            continue;
          const reserved = await this.reserveCandidate(
            record,
            pending,
            ctx,
            settings
          );
          if (reserved) return reserved;
        }
        return null;
      },
      {}
    );
    if (!work) return;
    if (work.action.recovery) {
      await new DropForgeRecovery(
        this.config,
        this.repository,
        this.chain,
        this.signer
      ).tick(work.record.id);
      return;
    }
    if (work.action.state === 'RESERVED') {
      if (work.record.data.events.some(isPendingLaunchReport)) return;
      await this.sign(walletId, work);
    }
    await this.reconcile(walletId, work.record.id);
  }

  private async canReserveCandidate(
    record: LaunchRecord,
    ctx: RequestContext,
    settings: DropForgeSettingsEntity,
    targeted: boolean
  ): Promise<boolean> {
    if (await this.reconcileAirdropReservations(record, ctx)) return false;
    if (await this.reconcileDisabled(record, ctx, settings, targeted))
      return false;
    if (!runnable(record)) {
      await this.reconcileInactive(record, ctx, targeted);
      return false;
    }
    return !record.data.events.some(isPendingLaunchReport);
  }

  private async reconcileAirdropReservations(
    record: LaunchRecord,
    ctx: RequestContext
  ): Promise<boolean> {
    const attempts = await airdropAttempts.list(record.id, ctx);
    const { changed, held } = await reconcileAirdrops(
      attempts,
      this.config,
      record.data.claim_id,
      record,
      (...args) => this.chain.inspectTransaction!(...args),
      ctx
    );
    if (changed) await this.repository.save(record, ctx);
    return held;
  }

  private async reconcileDisabled(
    record: LaunchRecord,
    ctx: RequestContext,
    settings: DropForgeSettingsEntity,
    targeted: boolean
  ): Promise<boolean> {
    if (
      settings.automation_enabled ||
      ['DRAFT', 'COMPLETED', 'CANCELLED'].includes(record.state)
    )
      return false;
    await this.reportDisabledPending(record, settings, ctx);
    await this.reconcileInactive(record, ctx, targeted);
    return true;
  }

  private async reportDisabledPending(
    record: LaunchRecord,
    settings: DropForgeSettingsEntity,
    ctx: RequestContext
  ): Promise<void> {
    if (settings.automation_enabled) return;
    const before = record.data.events.length;
    for (const due of dueActions(record, await this.chain.now()).filter(
      (it) => it.state !== 'SIGNED'
    ))
      recordDisabledAction(record, due, settings);
    if (record.data.events.length !== before)
      await this.repository.save(record, ctx);
  }

  private async reserveCandidate(
    record: LaunchRecord,
    pending: PendingSigner,
    ctx: RequestContext,
    settings: DropForgeSettingsEntity
  ): Promise<Work | null> {
    try {
      const reserved = await this.reserve(record, pending, ctx, settings);
      return reserved;
    } catch (error) {
      if (error instanceof LaunchRpcUnavailableError) throw error;
      if (pending.launch_id === record.id) throw error;
      setLaunchState(
        record,
        'BLOCKED',
        error instanceof LaunchSafetyError
          ? error.message
          : 'RPC or preparation check failed; review before resuming'
      );
      await this.repository.save(record, ctx);
    }
    return null;
  }

  private async reconcileInactive(
    record: LaunchRecord,
    ctx: RequestContext,
    targeted: boolean
  ): Promise<void> {
    if (!needsInactiveReconciliation(record)) return;
    let checkingReceipts = false;
    try {
      const { metadata } = await this.repository.source(
        record.data.contract,
        record.data.claim_id,
        ctx
      );
      checkingReceipts = true;
      const verifiedReceipts = new Map<string, ChainReceipt>();
      const ready = await reconcileManual(
        record,
        this.chain,
        this.config,
        metadata,
        verifiedReceipts
      );
      await this.observeVerifiedManualConfiguration(record, ready);
      if (ready) {
        await this.reconcileResearchAfterManual(record);
        clearObsoleteIndexingBlock(record);
      }
      const canCloseLaunch = ready && canFinalizeInactive(record);
      if (canCloseLaunch) {
        assertPhaseScopedPlan(record.data);
        await this.assertCanonical(record, verifiedReceipts);
      }
      checkingReceipts = false;
      await mirrorCompletion(record, ctx);
      if (canCloseLaunch && canFinalizeInactive(record))
        completeLaunchIfSettled(record);
    } catch (error) {
      if (
        !handleInactiveReconciliationError(
          record,
          error,
          targeted,
          checkingReceipts
        )
      )
        return;
    }
    await this.repository.save(record, ctx);
  }

  private async pendingWork(
    pending: PendingSigner,
    ctx: RequestContext,
    settings: DropForgeSettingsEntity
  ): Promise<Work | null> {
    const record = await this.repository.lockLaunch(pending.launch_id!, ctx);
    const action = record.data.actions.find(
      (it) => it.id === pending.action_id
    );
    await this.reportDisabledPending(record, settings, ctx);
    if (!action || !['RESERVED', 'SIGNED'].includes(action.state))
      throw new LaunchSafetyError(
        'Signer ledger is inconsistent; manual recovery required'
      );
    if (record.data.plan_version !== DROP_FORGE_PLAN_VERSION)
      setLaunchState(
        record,
        'BLOCKED',
        'Legacy launch plan requires manual reconciliation before phase/research execution'
      );
    const expiredUnsigned =
      action.state === 'RESERVED' &&
      runnable(record) &&
      (await this.chain.now()) >= action.deadline - SUBMISSION_CUTOFF_SECONDS;
    if (
      action.state === 'RESERVED' &&
      (!runnable(record) ||
        !!disabledActionReason(settings, action) ||
        hasPendingManualWork(record) ||
        expiredUnsigned)
    ) {
      if (expiredUnsigned) {
        reportActionFailure(
          record,
          action,
          await this.chain.now(),
          'Unsigned reservation expired; no transaction was submitted',
          undefined,
          undefined,
          {
            attempt: new LaunchAttempt(
              'check_signing_window',
              'prepare_transaction'
            )
          }
        );
        action.window_reported = true;
        reportPhaseCompletion(record, action, true);
      }
      action.state = 'PENDING';
      clearAirdropCap(action);
      recordDisabledAction(record, action, settings);
      delete action.unsigned_tx;
      pending.launch_id = null;
      pending.action_id = null;
      await this.repository.save(record, ctx);
      return null;
    }
    return { record, action };
  }

  private async assertRecoveryWinners(record: LaunchRecord): Promise<void> {
    for (const action of record.data.actions) {
      for (const recovery of [
        ...(action.recovery_history ?? []),
        ...(action.recovery?.outcome ? [action.recovery] : [])
      ]) {
        const evidence = await this.chain.receipt(recovery.winner_hash!);
        if (
          !evidence ||
          evidence.blockHash !== recovery.block_hash ||
          evidence.confirmations < this.config.confirmations
        )
          throw new LaunchSafetyError(
            'A finalized recovery winner is no longer canonical; further writes are prohibited'
          );
      }
    }
  }

  private async assertCanonical(
    record: LaunchRecord,
    closingReceipts?: Map<string, ChainReceipt>
  ): Promise<void> {
    await this.assertRecoveryWinners(record);
    // At closure, also verify earlier partial credits that have no action hash.
    // Reuse reads only within this tick and still check each proof's metadata.
    if (closingReceipts) {
      for (const proof of record.data.manual_transactions ?? []) {
        if (proof.state === 'CONFIRMED')
          await assertManualProofCanonical(
            proof,
            this.chain,
            this.config,
            closingReceipts
          );
      }
    }
    const confirmed = record.data.actions.filter(
      (it) => it.state === 'CONFIRMED' && !!it.hash
    );
    // Closing an inactive launch can include receipts mined out of plan order.
    for (const previous of closingReceipts ? confirmed : confirmed.slice(-1)) {
      const receipt =
        closingReceipts?.get(previous.hash!) ??
        (await this.chain.receipt(previous.hash!));
      if (
        !receipt ||
        receipt.blockHash !== previous.block_hash ||
        receipt.status !== 1 ||
        receipt.confirmations <
          launchActionConfirmations(previous.kind, this.config.confirmations)
      )
        throw new LaunchSafetyError(
          'A previously confirmed transaction is no longer canonical'
        );
    }
  }

  private async reserve(
    record: LaunchRecord,
    pending: PendingSigner,
    ctx: RequestContext,
    settings: DropForgeSettingsEntity
  ): Promise<Work | null> {
    assertPhaseScopedPlan(record.data);
    await this.assertCanonical(record);
    const ready = await reconcileManual(
      record,
      this.chain,
      this.config,
      (
        await this.repository.source(
          record.data.contract,
          record.data.claim_id,
          ctx
        )
      ).metadata
    );
    await this.observeVerifiedManualConfiguration(record, ready);
    if (ready) await this.reconcileResearchAfterManual(record);
    await mirrorCompletion(record, ctx);
    if (!ready) {
      await this.repository.save(record, ctx);
      return null;
    }
    if (record.data.events.some(isPendingLaunchReport)) {
      await this.repository.save(record, ctx);
      return null;
    }
    if (completeLaunchIfSettled(record)) {
      await this.repository.save(record, ctx);
      return null;
    }
    let now: number;
    try {
      now = await this.chain.now();
    } catch (error) {
      if (!isTemporaryLaunchRead(error)) throw error;
      logger.warn(
        `Claim #${record.data.claim_id}: Ethereum clock unavailable; launch scheduling deferred`
      );
      await this.repository.save(record, ctx);
      return null;
    }
    for (const action of dueActions(record, now)) {
      const work = await this.tryAction(
        record,
        action,
        pending,
        ctx,
        now,
        settings
      );
      if (work) {
        await this.repository.save(record, ctx);
        return work;
      }
    }
    await mirrorCompletion(record, ctx);
    await this.repository.save(record, ctx);
    return null;
  }

  // A stored plan may predate the fixed Safe. Check the actual batch at both boundaries.
  private async verifyMuseumDelivery(
    record: LaunchRecord,
    action: LaunchAction,
    ctx: RequestContext
  ) {
    if (!isNetworkMuseumDelivery(transactionAirdropRecipients(action)))
      throw new LaunchSafetyError(
        'Expected one copy for the Network Museum Safe'
      );
    await verifiedMuseumReverts(
      this.config,
      this.chain,
      record.data.claim_id,
      ctx
    );
  }

  private async tryAction(
    record: LaunchRecord,
    action: LaunchAction,
    pending: PendingSigner,
    ctx: RequestContext,
    now: number,
    settings: DropForgeSettingsEntity
  ): Promise<Work | null> {
    if (
      blocksResearchDelivery(record.data, action) ||
      recordDisabledAction(record, action, settings)
    )
      return null;
    delete action.disabled_reason;
    const waitingForWallet = waitingForWalletRetry(record, action, now);
    if (!waitingForWallet && (action.retry_at ?? 0) > now) return null;
    const attempt = new LaunchAttempt('check_existing_configuration');
    let prepared = action;
    try {
      if (await this.observe(record, action)) return null;
      if (waitingForWallet) {
        this.expireAction(record, action, now, attempt);
        return null;
      }
      if (action.label === DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM)
        await this.verifyMuseumDelivery(record, action, ctx);
      attempt.enter('check_supply');
      const remaining = await this.eligibleAirdropCapacity(record, action, now);
      if (remaining === null || this.deferAction(record, action, now, attempt))
        return null;
      prepared =
        action.ranked_subscription && remaining !== undefined
          ? capRankedAirdrop(action, remaining)
          : action;
      const work = await this.prepareAction(
        record,
        prepared,
        pending,
        ctx,
        artistPaymentLimit(settings),
        attempt
      );
      if (record.data.wallet_blocks)
        delete record.data.wallet_blocks[launchGroup(action)];
      if (prepared !== action) {
        Object.assign(action, prepared);
        work.action = action;
      }
      return work;
    } catch (error) {
      if (!waitingForWallet)
        this.reportPreparationFailure(
          record,
          action,
          now,
          error,
          prepared,
          attempt
        );
      return null;
    }
  }

  private async eligibleAirdropCapacity(
    record: LaunchRecord,
    action: LaunchAction,
    now: number
  ): Promise<number | undefined | null> {
    const waitingForPhase = waitingForPhaseAirdrops(record, action);
    // Before initialization there is no supply to read. In later phases it
    // can still prove a sellout while a phase update is outstanding.
    const remaining =
      waitingForPhase && action.phase === 0
        ? undefined
        : await this.rankedAirdropCapacity(record, action);
    if (remaining === 0) {
      skipSoldOutAction(record, action);
      return null;
    }
    if (!waitingForPhase) return remaining;
    if (now >= action.deadline - SUBMISSION_CUTOFF_SECONDS)
      action.window_reported = true;
    return null;
  }

  private reportPreparationFailure(
    record: LaunchRecord,
    action: LaunchAction,
    now: number,
    error: unknown,
    attempted: LaunchAction,
    attempt: LaunchAttempt
  ): void {
    const outsideWindow = now >= action.deadline - SUBMISSION_CUTOFF_SECONDS;
    if (outsideWindow && action.window_reported) return;
    if (this.deferBeforeSubmission(record, action, error, now)) return;
    const message =
      error instanceof LaunchSafetyError
        ? error.message
        : 'RPC or readiness check failed';
    const walletBlock =
      error instanceof LaunchWalletBlockError
        ? recordWalletBlock(record, action, this.config, error.reason, now)
        : undefined;
    const walletRetry = walletBlock?.retryAt;
    reportActionFailure(record, action, now, message, error, undefined, {
      attempted,
      walletRetry,
      attempt,
      auditOnly: !outsideWindow && walletBlock?.report === false
    });
    if (outsideWindow || walletRetry === null)
      reportPhaseCompletion(record, action, true);
    if (outsideWindow) action.window_reported = true;
  }

  private deferBeforeSubmission(
    record: LaunchRecord,
    action: LaunchAction,
    error: unknown,
    now: number
  ): boolean {
    if (now >= action.deadline - SUBMISSION_CUTOFF_SECONDS) return false;
    const atRisk =
      now + launchPreparationSeconds(this.config, 1) >= action.deadline;
    if (!deferSupplyVerification(record, error, action, atRisk)) return false;
    action.retry_at = now + VERIFICATION_RETRY_SECONDS;
    return true;
  }

  private async rankedAirdropCapacity(
    record: LaunchRecord,
    action: LaunchAction
  ): Promise<number | undefined> {
    if (
      !record.data.ranked_subscription_airdrops ||
      action.state !== 'PENDING' ||
      (action.kind !== 'UPDATE' && !action.ranked_subscription)
    )
      return undefined;
    if (!this.chain.remainingEditions)
      throw new LaunchSafetyError('On-chain remaining supply is unavailable');
    return this.chain.remainingEditions(record.data);
  }

  private async reconcileResearchAfterManual(
    record: LaunchRecord
  ): Promise<void> {
    const check = manualResearchCheck(record, SUBMISSION_CUTOFF_SECONDS);
    if (!check || check.waitingForAirdrops) return;
    const { action, block } = check;
    let now = Math.floor(Date.now() / 1000);
    try {
      now = await this.chain.now();
      if (check.at > now) return;
      delete action.research_review_block;
      if (await this.observe(record, action)) {
        delete action.research_recheck;
        return;
      }
    } catch (error) {
      const { retryable, message } = researchReadFailure(error);
      // If the chain clock failed, the wall clock can only gate error reporting.
      if (check.at > now) return;
      if (deferSupplyVerification(record, error, action)) {
        action.research_recheck = {
          block,
          failures: 0,
          retry_at: now + VERIFICATION_RETRY_SECONDS
        };
        return;
      }
      if (retryable)
        this.deferManualResearchCheck(record, action, block, now, message);
      else this.flagManualResearchReview(record, action, block, now, message);
      return;
    }
    await this.finishManualResearchCheck(record, action, block, now);
  }

  private async finishManualResearchCheck(
    record: LaunchRecord,
    action: LaunchAction,
    block: number,
    verifiedAt: number
  ): Promise<void> {
    const recheck = action.research_recheck;
    delete action.research_recheck;
    if (recheck && recheck.failures > MANUAL_RESEARCH_RETRY_DELAYS.length)
      delete action.attempt_error;
    const total = action.supply_evidence?.rpc_total;
    if (total === undefined || awaitsManualResearchSupply(record.data, action))
      return;
    const cutoff = action.deadline - SUBMISSION_CUTOFF_SECONDS;
    // Verification can cross the cutoff. If the clock is unavailable, the
    // scheduled follow-up checks again without spending a supply retry.
    const now =
      verifiedAt < cutoff
        ? await this.chain.now().catch((error: unknown) => {
            if (!isTemporaryLaunchRead(error)) throw error;
            return verifiedAt;
          })
        : verifiedAt;
    if (now < cutoff) return;
    const missing = researchAirdropAmount(total, record.data.edition_size);
    this.flagManualResearchReview(
      record,
      action,
      block,
      now,
      `Research target is still short by ${missing} after the manual airdrop`
    );
  }

  private deferManualResearchCheck(
    record: LaunchRecord,
    action: LaunchAction,
    block: number,
    now: number,
    message: string
  ): void {
    const previous = action.research_recheck;
    const previousFailures = previous?.block === block ? previous.failures : 0;
    const delays = MANUAL_RESEARCH_RETRY_DELAYS;
    const failures = Math.min(previousFailures + 1, delays.length + 1);
    if (failures > delays.length && previousFailures === delays.length)
      reportActionFailure(
        record,
        action,
        now,
        `Unable to verify finalized supply after the manual Research airdrop: ${message}`,
        undefined,
        undefined,
        { walletRetry: null }
      );
    const delay = delays[Math.min(failures, delays.length) - 1];
    action.research_recheck = { block, failures, retry_at: now + delay };
  }

  private flagManualResearchReview(
    record: LaunchRecord,
    action: LaunchAction,
    block: number,
    now: number,
    message: string
  ): void {
    delete action.research_recheck;
    action.research_review_block = block;
    action.window_reported = true;
    reportActionFailure(record, action, now, message, undefined, undefined, {
      walletRetry: null
    });
  }

  private async observeVerifiedManualConfiguration(
    record: LaunchRecord,
    ready: boolean
  ): Promise<void> {
    if (record.data.manual_lease) return;
    for (const action of record.data.actions) {
      if (
        action.state === 'PENDING' &&
        (action.kind === 'INITIALIZE' || (ready && action.kind === 'UPDATE')) &&
        record.data.manual_transactions?.some((proof) =>
          matchesObservedProof(record, action, proof)
        )
      )
        await this.observe(record, action);
    }
  }

  private async observe(
    record: LaunchRecord,
    action: LaunchAction
  ): Promise<boolean> {
    const completed = await this.chain.completed?.(record.data, action);
    if (!completed) return false;
    recordObservedCompletion(record, action, completed);
    return true;
  }

  private expireAction(
    record: LaunchRecord,
    action: LaunchAction,
    now: number,
    attempt: LaunchAttempt
  ): boolean {
    if (
      now < action.deadline - SUBMISSION_CUTOFF_SECONDS ||
      action.late_delivery
    )
      return false;
    if (!action.window_reported) {
      attempt.enter('check_execution_window');
      reportActionFailure(
        record,
        action,
        now,
        'Safe execution window closed; outstanding work requires operator reconciliation',
        undefined,
        undefined,
        { attempt }
      );
      action.window_reported = true;
      reportPhaseCompletion(record, action, true);
    }
    return true;
  }

  private deferAction(
    record: LaunchRecord,
    action: LaunchAction,
    now: number,
    attempt: LaunchAttempt
  ): boolean {
    if (this.expireAction(record, action, now, attempt)) return true;
    attempt.enter('check_execution_window');
    if (['FAILED', 'CANCELLED'].includes(action.state)) {
      if (!action.attempt_error)
        reportActionFailure(
          record,
          action,
          now,
          'Finalized unsuccessful transaction; outstanding work requires authorized recovery',
          undefined,
          undefined,
          { attempt }
        );
      return true;
    }
    return (action.retry_at ?? 0) > now;
  }

  private async prepareAction(
    record: LaunchRecord,
    action: LaunchAction,
    pending: PendingSigner,
    ctx: RequestContext,
    artistPaymentCap: bigint,
    attempt: LaunchAttempt
  ): Promise<Work> {
    attempt.enter('verify_frozen_source');
    if (action.state !== 'PENDING')
      throw new LaunchSafetyError('Action state differs from signer ledger');
    const source = await this.repository.source(
      record.data.contract,
      record.data.claim_id,
      ctx
    );
    if (!sourceMatchesLaunch(source, record.data))
      throw new LaunchSafetyError(
        'Prepared distribution or metadata changed after the launch was frozen'
      );
    if (
      action.kind === 'METADATA' &&
      source.metadata !== action.target_metadata
    )
      throw new LaunchSafetyError(
        'A newer Craft publication exists; request its metadata update'
      );
    if (action.kind === 'UPDATE') {
      delete action.expected_supply;
      delete action.airdrop_baseline;
    }
    attempt.enter('verify_readiness');
    action.unsigned_tx = await this.chain.prepare(
      record.data,
      action,
      artistPaymentCap,
      attempt
    );
    action.state = 'RESERVED';
    delete action.supply_retry_count;
    delete action.settlement_error;
    delete action.settlement_retry_at;
    delete action.attempt_error;
    delete action.retry_at;
    pending.launch_id = record.id;
    pending.action_id = action.id;
    setLaunchState(record, 'RUNNING', `Reserved transaction for ${action.id}`);
    return { record, action };
  }

  private async sign(walletId: string, work: Work): Promise<void> {
    const attempt = new LaunchAttempt(
      'check_signing_window',
      'prepare_transaction'
    );
    let signed: Transaction;
    let raw: string;
    try {
      if (
        (await this.chain.now()) >=
        work.action.deadline - SUBMISSION_CUTOFF_SECONDS
      )
        throw new LaunchSafetyError('Signing deadline passed');
      attempt.enter('read_launch_settings');
      const settings = await readForgeSettings(this.config);
      if (disabledActionReason(settings, work.action)) {
        // The next tick releases the unsigned reservation under the wallet lock.
        return;
      }
      attempt.enter('verify_signing_readiness');
      await this.chain.verify(
        work.record.data,
        work.action,
        false,
        artistPaymentLimit(settings)
      );
      attempt.enter('verify_frozen_source');
      const source = await this.repository.source(
        work.record.data.contract,
        work.record.data.claim_id,
        {}
      );
      if (!sourceMatchesLaunch(source, work.record.data))
        throw new LaunchSafetyError(
          'Prepared distribution or metadata changed before signing'
        );
      if (
        work.action.kind === 'METADATA' &&
        source.metadata !== work.action.target_metadata
      )
        throw new LaunchSafetyError(
          'Craft publication changed before metadata signing'
        );
      attempt.enter('verify_signer_nonce');
      const nonce = Transaction.from(work.action.unsigned_tx!).nonce;
      const [latest, pending] = await Promise.all([
        this.chain.nonce(work.record.data.signer, false),
        this.chain.nonce(work.record.data.signer, true)
      ]);
      if (latest !== nonce || pending !== nonce)
        throw new LaunchSafetyError('Signer nonce changed before signing');
      attempt.enter('kms_signing');
      raw = await this.signer.sign(work.action.unsigned_tx!);
      attempt.enter('verify_signature');
      signed = Transaction.from(raw);
      if (
        signed.unsignedSerialized !== work.action.unsigned_tx ||
        signed.from?.toLowerCase() !== this.config.signer.toLowerCase()
      )
        throw new LaunchSafetyError(
          'Signer returned a different transaction or wallet'
        );
    } catch (error) {
      await this.releaseUnsigned(
        walletId,
        work,
        error,
        await this.chain.now().catch(() => Math.floor(Date.now() / 1000)),
        attempt
      );
      return;
    }
    attempt.enter('commit_signature');
    await this.repository.wallet(
      walletId,
      async (pending, ctx) => {
        if (
          pending.launch_id !== work.record.id ||
          pending.action_id !== work.action.id
        )
          return;
        const record = await this.repository.lockLaunch(work.record.id, ctx);
        const action = record.data.actions.find(
          (it) => it.id === work.action.id
        )!;
        if (
          action.state !== 'RESERVED' ||
          !runnable(record) ||
          record.data.events.some(isPendingLaunchReport)
        )
          return;
        const settings = await readForgeSettings(this.config, ctx, true);
        if (
          recordDisabledAction(record, action, settings) ||
          hasPendingManualWork(record)
        ) {
          action.state = 'PENDING';
          clearAirdropCap(action);
          delete action.unsigned_tx;
          pending.launch_id = null;
          pending.action_id = null;
          await this.repository.save(record, ctx);
          return;
        }
        if (
          (await this.chain.now()) >=
          action.deadline - SUBMISSION_CUTOFF_SECONDS
        ) {
          action.state = 'PENDING';
          clearAirdropCap(action);
          delete action.unsigned_tx;
          pending.launch_id = null;
          pending.action_id = null;
          reportActionFailure(
            record,
            action,
            await this.chain.now(),
            'Signing deadline passed; no signed intent committed',
            undefined,
            undefined,
            { attempt }
          );
          await this.repository.save(record, ctx);
          return;
        }
        action.signed_tx = raw;
        action.hash = signed.hash!;
        delete action.confirmations;
        action.broadcast_possible = false;
        delete action.broadcast_accepted;
        action.state = 'SIGNED';
        addLaunchEvent(record, `Signed ${action.id}: ${action.hash}`);
        await this.repository.save(record, ctx);
      },
      {}
    );
  }

  private async releaseUnsigned(
    walletId: string,
    work: Work,
    error: unknown,
    now: number,
    attempt: LaunchAttempt
  ): Promise<void> {
    await this.repository.wallet(
      walletId,
      async (pending, ctx) => {
        if (
          pending.launch_id !== work.record.id ||
          pending.action_id !== work.action.id
        )
          return;
        const record = await this.repository.lockLaunch(work.record.id, ctx);
        const action = record.data.actions.find(
          (it) => it.id === work.action.id
        )!;
        if (action.state !== 'RESERVED' || action.signed_tx) return;
        const attempted = { ...action };
        if (error instanceof LaunchWalletBlockError) {
          clearUnsubmittedAction(action, pending);
          this.reportPreparationFailure(
            record,
            action,
            now,
            error,
            attempted,
            attempt
          );
          await this.repository.save(record, ctx);
          return;
        }
        if (this.deferBeforeSubmission(record, action, error, now)) {
          clearUnsubmittedAction(action, pending);
          await this.repository.save(record, ctx);
          return;
        }
        action.state = 'PENDING';
        clearAirdropCap(action);
        delete action.unsigned_tx;
        pending.launch_id = null;
        pending.action_id = null;
        reportActionFailure(
          record,
          action,
          now,
          error instanceof LaunchSafetyError
            ? error.message
            : 'KMS signing failed',
          error,
          undefined,
          { attempt }
        );
        await this.repository.save(record, ctx);
      },
      {}
    );
  }

  private async reconcile(walletId: string, launch: string): Promise<void> {
    // Receipt reads are safe to repeat. Broadcast happens only after the raw
    // transaction and its hash have committed to the durable ledger.
    const proceed = await this.repository.wallet(
      walletId,
      async (pending, ctx) => {
        if (pending.launch_id !== launch) return;
        const record = await this.repository.lockLaunch(launch, ctx);
        const action = record.data.actions.find(
          (it) => it.id === pending.action_id
        )!;
        if (action.state !== 'SIGNED' || action.recovery) return;
        const receipt = await this.chain.receipt(action.hash!);
        const work = { action, pending };
        if (await this.reconcileReceipt(record, work, receipt, ctx)) return;
        if (hasPendingManualWork(record)) {
          await this.deferSignedActionToManualWork(
            record,
            action,
            pending,
            ctx
          );
          return;
        }
        if (record.data.plan_version !== DROP_FORGE_PLAN_VERSION) {
          setLaunchState(
            record,
            'BLOCKED',
            'Legacy signed intent requires manual reconciliation; rebroadcast is prohibited'
          );
          await this.repository.save(record, ctx);
          return;
        }
        if (receipt || !runnable(record)) return;
        const settings = await readForgeSettings(this.config, ctx, true);
        if (disabledActionReason(settings, action)) return;
        const nonce = Transaction.from(action.signed_tx!).nonce;
        if ((await this.chain.nonce(record.data.signer, false)) > nonce) {
          // Inclusion may happen between the first receipt and nonce reads.
          const included = await this.chain.receipt(action.hash!);
          if (included) {
            await this.reconcileReceipt(record, work, included, ctx);
            return;
          }
          setLaunchState(
            record,
            'BLOCKED',
            'Signer nonce was consumed without a canonical receipt; manual recovery required'
          );
          await this.repository.save(record, ctx);
          return;
        }
        return this.broadcastAction(
          record,
          { action, pending },
          ctx,
          artistPaymentLimit(settings)
        );
      },
      {}
    );
    if (proceed) await this.reconcile(walletId, launch);
  }

  private async reconcileReceipt(
    record: LaunchRecord,
    { action, pending }: { action: LaunchAction; pending: PendingSigner },
    receipt: ChainReceipt | null,
    ctx: RequestContext
  ): Promise<boolean> {
    if (!receipt && action.settlement_retry_at !== undefined) {
      // We already saw a confirmed transaction. A missing receipt is never
      // permission to broadcast it again while verifying delivery.
      delete action.supply_evidence?.wait_for;
      setLaunchState(
        record,
        'BLOCKED',
        'Confirmed transaction receipt disappeared during verification. Check the transaction before continuing.'
      );
      await this.repository.save(record, ctx);
      return true;
    }
    const required = launchActionConfirmations(
      action.kind,
      this.config.confirmations
    );
    if (!receipt || receipt.confirmations < required) {
      if (this.updateReceiptProgress(action, receipt))
        await this.repository.saveConfirmationProgress(record, ctx);
      return false;
    }
    const settlementChanged = await this.applyVerifiedReceipt(
      record,
      action,
      receipt,
      pending,
      await this.chain.now()
    );
    const progressChanged =
      action.state === 'SIGNED' && this.updateReceiptProgress(action, receipt);
    if (settlementChanged) {
      await mirrorCompletion(record, ctx);
      await this.repository.save(record, ctx);
    } else if (progressChanged) {
      await this.repository.saveConfirmationProgress(record, ctx);
    }
    return true;
  }

  private updateReceiptProgress(
    action: LaunchAction,
    receipt: ChainReceipt | null
  ): boolean {
    if (action.kind !== 'INITIALIZE' && action.kind !== 'AIRDROP') return false;
    if (action.confirmations === receipt?.confirmations) return false;
    action.confirmations = receipt?.confirmations;
    return true;
  }

  private async deferSignedActionToManualWork(
    record: LaunchRecord,
    action: LaunchAction,
    pending: PendingSigner,
    ctx: RequestContext
  ): Promise<void> {
    if (action.broadcast_possible === false) {
      // Reconcile and credit manual delivery before rebuilding this intent.
      clearUnsubmittedAction(action, pending);
    } else {
      if (!runnable(record)) return;
      setLaunchState(
        record,
        'BLOCKED',
        'Manual transaction reported while a signed transaction is unresolved. Reconcile the signed transaction before continuing.'
      );
    }
    await this.repository.save(record, ctx);
  }

  private async stopExpiredBroadcast(
    record: LaunchRecord,
    action: LaunchAction,
    ctx: RequestContext,
    now: number
  ): Promise<boolean> {
    if (now < action.deadline - SUBMISSION_CUTOFF_SECONDS) return false;
    // Stop all submissions at the cutoff. An acknowledged transaction can
    // still land during the confirmation window, so keep watching its hash.
    if (action.broadcast_accepted && now < action.deadline) {
      if (action.retry_at !== undefined || action.supply_evidence?.wait_for) {
        delete action.retry_at;
        delete action.supply_evidence?.wait_for;
        await this.repository.save(record, ctx);
      }
      return true;
    }
    action.window_reported = true;
    delete action.supply_evidence?.wait_for;
    delete action.retry_at;
    setLaunchState(
      record,
      'BLOCKED',
      `Execution deadline reached for ${action.id}; outstanding transaction still requires reconciliation`
    );
    await this.repository.save(record, ctx);
    return true;
  }

  private async broadcastAction(
    record: LaunchRecord,
    { action, pending }: { action: LaunchAction; pending: PendingSigner },
    ctx: RequestContext,
    artistPaymentCap: bigint
  ): Promise<true | void> {
    const now = await this.chain.now();
    if (
      (await this.stopExpiredBroadcast(record, action, ctx, now)) ||
      waitingForWalletRetry(record, action, now) ||
      (action.retry_at ?? 0) > now
    )
      return;
    const attempt = new LaunchAttempt(
      'verify_broadcast_readiness',
      'commit_signature'
    );
    if (
      !(await this.verifyBeforeBroadcast(
        record,
        { action, pending },
        ctx,
        artistPaymentCap,
        now,
        attempt
      ))
    )
      return;
    if (action.broadcast_possible === false) {
      // Persist the possibility of submission before handing the intent to RPC.
      action.broadcast_possible = true;
      await this.repository.save(record, ctx);
      return true;
    }
    action.retry_at = now + 60;
    // Keep the settings lock until submission returns so Off and cap reductions
    // take effect before any later broadcast. Always retain the original hash.
    attempt.enter('broadcast_transaction');
    try {
      await this.chain.broadcast(action.signed_tx!);
      action.broadcast_accepted = true;
      if (record.data.wallet_blocks)
        delete record.data.wallet_blocks[launchGroup(action)];
    } catch (error) {
      if (error instanceof LaunchWalletBlockError) {
        this.reportPreparationFailure(
          record,
          action,
          now,
          error,
          action,
          attempt
        );
      } else {
        addLaunchEvent(
          record,
          `Claim #${record.data.claim_id}: Broadcast attempt failed for ${action.id}: ${action.hash}; exact signed transaction retained pending receipt reconciliation.`,
          true,
          {
            attempt_id: attempt.logFailure(
              record,
              action,
              'Broadcast failed',
              error
            )
          }
        );
      }
    }
    await this.repository.save(record, ctx);
  }

  private async supplyWaitClock(previous: number): Promise<number> {
    try {
      return await this.chain.now();
    } catch (error) {
      if (!isTemporaryLaunchRead(error)) throw error;
      // Only used to persist a wait. Sending still requires a fresh clock.
      return previous;
    }
  }

  private async verifyBeforeBroadcast(
    record: LaunchRecord,
    { action, pending }: { action: LaunchAction; pending: PendingSigner },
    ctx: RequestContext,
    artistPaymentCap: bigint,
    now: number,
    attempt: LaunchAttempt
  ): Promise<boolean> {
    try {
      if (action.label === DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM)
        await this.verifyMuseumDelivery(record, action, ctx);
      await this.chain.verify(record.data, action, false, artistPaymentCap);
    } catch (error) {
      // Finality and indexing reads can cross the cutoff while we wait.
      if (isSupplyWait(error)) {
        const checkedAt = await this.supplyWaitClock(now);
        if (await this.stopExpiredBroadcast(record, action, ctx, checkedAt))
          return false;
        this.deferBeforeSubmission(record, action, error, checkedAt);
      } else if (
        error instanceof LaunchWalletBlockError ||
        error instanceof MuseumTransferEvidenceError
      ) {
        const attempted = { ...action };
        if (action.broadcast_possible === false)
          clearUnsubmittedAction(action, pending);
        this.reportPreparationFailure(
          record,
          action,
          now,
          error,
          attempted,
          attempt
        );
      } else {
        reportActionFailure(
          record,
          action,
          now,
          error instanceof Error
            ? error.message
            : 'Readiness changed before broadcast',
          error,
          undefined,
          { attempt }
        );
      }
      await this.repository.save(record, ctx);
      return false;
    }
    const checkedAt = await this.chain.now();
    return !(await this.stopExpiredBroadcast(record, action, ctx, checkedAt));
  }

  private async applyVerifiedReceipt(
    record: LaunchRecord,
    action: LaunchAction,
    receipt: ChainReceipt,
    pending: PendingSigner,
    now: number
  ): Promise<boolean> {
    if (action.settlement_error) return false;
    if (receipt.status === 1 && this.chain.verifySettlement) {
      if ((action.settlement_retry_at ?? 0) > now) return false;
      const attempt = new LaunchAttempt('verify_settlement', 'read_receipt');
      try {
        await this.chain.verifySettlement(
          record.data,
          action,
          action.hash!,
          receipt
        );
      } catch (error) {
        if (deferSupplyVerification(record, error, action)) {
          action.settlement_retry_at = now + VERIFICATION_RETRY_SECONDS;
          return true;
        }
        this.reportSettlementFailure(
          record,
          action,
          now,
          error,
          receipt,
          attempt
        );
        return true;
      }
    }
    delete action.settlement_retry_at;
    this.applyReceipt(record, action, receipt, pending, now);
    return true;
  }

  private reportSettlementFailure(
    record: LaunchRecord,
    action: LaunchAction,
    now: number,
    error: unknown,
    receipt: ChainReceipt,
    attempt: LaunchAttempt
  ): void {
    reportActionFailure(
      record,
      action,
      now,
      error instanceof Error ? error.message : 'Settlement verification failed',
      error,
      receipt.fee_wei,
      { attempt }
    );
    action.settlement_retry_at = action.retry_at;
    if (error instanceof SupplyEvidenceError) return;
    action.settlement_error = action.attempt_error;
    setLaunchState(
      record,
      'BLOCKED',
      'Confirmed transaction evidence differs from the intended delivery; retain its hash and wallet reservation for operator reconciliation'
    );
  }

  private applyReceipt(
    record: LaunchRecord,
    action: LaunchAction,
    receipt: ChainReceipt,
    pending: PendingSigner,
    confirmedAt: number
  ): void {
    action.block_number = receipt.blockNumber;
    action.block_hash = receipt.blockHash;
    delete action.confirmations;
    action.state = receipt.status === 1 ? 'CONFIRMED' : 'FAILED';
    pending.launch_id = null;
    pending.action_id = null;
    if (receipt.status === 1) {
      if (action.kind === 'METADATA')
        record.data.metadata = action.target_metadata!;
      if (action.kind === 'AIRDROP' && isPhaseAction(action))
        action.delivered_tokens =
          (action.credited_tokens ?? 0) +
          transactionAirdropRecipients(action).reduce(
            (n, row) => n + row.amount,
            0
          );
      addLaunchEvent(
        record,
        `Confirmed ${action.id}: ${action.hash} (${receipt.confirmations} confirmations)`,
        false,
        { fee_wei: receipt.fee_wei, audit_only: isPhaseAction(action) }
      );
      reportPhaseCompletion(record, action);
      delete action.attempt_error;
      delete action.retry_at;
      if (confirmedAt >= action.deadline)
        addLaunchEvent(
          record,
          `Claim #${record.data.claim_id}: ${action.id} confirmed after its deadline; completed work will not be repeated. ${action.hash}`,
          false,
          { fee_wei: receipt.fee_wei }
        );
    } else {
      action.recovery = {
        ...originalRecovery(action),
        outcome: 'REVERTED',
        winner_hash: action.hash,
        block_number: receipt.blockNumber,
        block_hash: receipt.blockHash
      };
      reportActionFailure(
        record,
        action,
        confirmedAt,
        `Transaction reverted: ${action.hash}; manual recovery required`,
        undefined,
        receipt.fee_wei,
        { attempt: new LaunchAttempt('check_receipt_status', 'read_receipt') }
      );
    }
  }
}
