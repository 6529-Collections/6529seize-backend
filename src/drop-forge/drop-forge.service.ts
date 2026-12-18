import {
  awaitsManualResearchSupply,
  isResearchAirdrop
} from '@/drop-forge/drop-forge.research';
import { launchGroup } from '@/drop-forge/drop-forge.groups';
import {
  ApiDropForgeManualProgress,
  ApiDropForgeManualProgressStateEnum as ManualState
} from '@/api/generated/models/ApiDropForgeManualProgress';
import { matchesManualAction } from '@/drop-forge/drop-forge.manual';
import { ApiDropForgeRecovery } from '@/api/generated/models/ApiDropForgeRecovery';
import { ApiDropForgeRecoveryAttempt } from '@/api/generated/models/ApiDropForgeRecoveryAttempt';
import { originalRecovery } from '@/drop-forge/drop-forge.recovery';
import { ApiDropForgeControlRequest } from '@/api/generated/models/ApiDropForgeControlRequest';
import { ApiDropForgeLaunch } from '@/api/generated/models/ApiDropForgeLaunch';
import { ApiDropForgeSupplyEvidence } from '@/api/generated/models/ApiDropForgeSupplyEvidence';
import { ApiDropForgePlanRequest } from '@/api/generated/models/ApiDropForgePlanRequest';
import { getClaimsAdminWallets } from '@/api/seize-settings';
import {
  EthereumLaunchChain,
  creatorAdmin
} from '@/drop-forge/drop-forge.chain';
import {
  DROP_FORGE_CONFIRMATIONS,
  findDropForgePolicy,
  launchActionConfirmations,
  manualClaimConfirmations,
  getDropForgePolicy
} from '@/drop-forge/drop-forge.policy';
import { getEthereumRpcProvider } from '@/ethereum-rpc/ethereum-rpc-provider';
import { getDropForgeConfig } from '@/drop-forge/drop-forge.config';
import { redactStoredText } from '@/provider-secret-redaction';
import {
  buildLaunchPlan,
  sourceMatchesLaunch
} from '@/drop-forge/drop-forge.plan';
import {
  dropForgeRepository,
  launchId,
  setLaunchState
} from '@/drop-forge/drop-forge.repository';
import {
  LaunchAction,
  LaunchRecord,
  LaunchSafetyError,
  LaunchRevisionConflict,
  assertPhaseScopedPlan,
  isLaunchActionSettled
} from '@/drop-forge/drop-forge.types';
import { ForbiddenException, NotFoundException } from '@/exceptions';
import { RequestContext } from '@/request.context';
import { dropForgePreparationRepository } from '@/drop-forge/drop-forge.preparation.repository';
import { validateForgeReporting } from '@/drop-forge/drop-forge.reporting-access';
import { readForgeSettings } from '@/drop-forge/drop-forge.settings';
import { canRetryWalletBlock } from '@/drop-forge/drop-forge.wallet-retry';

function manualProgress(
  record: LaunchRecord,
  action: LaunchAction,
  confirmations: number
): ApiDropForgeManualProgress | undefined {
  const proofs = [...(record.data.manual_transactions ?? [])].reverse();
  const configuration =
    action.kind === 'INITIALIZE' || action.kind === 'UPDATE';
  const attributed = proofs.find(
    (it) => it.hash === action.hash || action.manual_hashes?.includes(it.hash)
  );
  const fallback = () =>
    proofs.find((it) => {
      const phase = it.phase ?? it.display_phase;
      if (action.kind === 'INITIALIZE') return it.method === 'initializeClaim';
      if (action.kind === 'UPDATE')
        return it.method === 'updateClaim' && phase === action.phase;
      if (action.kind === 'PAY_ARTIST') return it.action === 'PAY_ARTIST';
      if (
        action.kind !== 'AIRDROP' ||
        action.state === 'CONFIRMED' ||
        it.state === 'CONFIRMED' ||
        !it.action ||
        (it.method && it.method !== 'airdrop')
      )
        return false;
      if (isResearchAirdrop(action)) return it.action === 'RESEARCH_AIRDROP';
      return matchesManualAction(
        action.label,
        action.phase,
        it.action,
        !!record.data.separate_public_airdrops
      );
    });
  const pendingConfiguration =
    configuration && !isLaunchActionSettled(action) ? fallback() : undefined;
  const proof =
    pendingConfiguration ??
    attributed ??
    (configuration ? undefined : fallback());
  if (!proof) return undefined;
  let state = ManualState.Submitted;
  if (proof.reverted) state = ManualState.Reverted;
  else if (proof.verification_error) state = ManualState.NeedsReview;
  else if (proof.state === 'FAILED') state = ManualState.Reverted;
  else if (proof.state === 'CONFIRMED' && proof === attributed)
    state = ManualState.Confirmed;
  else if (
    proof.state === 'CONFIRMED' &&
    configuration &&
    proof.phase === undefined &&
    proof.display_phase !== undefined
  )
    state = ManualState.NeedsReview;
  else if (proof.mined || proof.state === 'CONFIRMED')
    state = ManualState.Mined;
  return {
    hash: proof.hash,
    state,
    confirmations: proof.confirmations,
    required_confirmations:
      proof.confirmations === undefined
        ? undefined
        : manualClaimConfirmations(proof.method, confirmations),
    error: redactStoredText(proof.verification_error) ?? undefined
  };
}

function automatedReceiptProgress(action: LaunchAction, confirmations: number) {
  if (
    action.state !== 'SIGNED' ||
    action.recovery ||
    action.confirmations === undefined
  )
    return {};
  return {
    confirmations: action.confirmations,
    required_confirmations: launchActionConfirmations(
      action.kind,
      confirmations
    )
  };
}

function supplyProgress(record: LaunchRecord, action: LaunchAction) {
  const manualWait = awaitsManualResearchSupply(record.data, action);
  const evidence = action.supply_evidence;
  if (!evidence) return { waitingForSupply: manualWait, supply: undefined };
  const { wait_for, ...fields } = evidence;
  return {
    waitingForSupply:
      manualWait ||
      (!!wait_for &&
        ['PENDING', 'SIGNED'].includes(action.state) &&
        !action.attempt_error &&
        !action.settlement_error),
    supply: {
      ...fields,
      status: fields.status as ApiDropForgeSupplyEvidence['status']
    }
  };
}

export function mapLaunch(record: LaunchRecord): ApiDropForgeLaunch {
  const policy = findDropForgePolicy();
  const confirmations = policy?.confirmations ?? DROP_FORGE_CONFIRMATIONS;
  const now = Math.floor(Date.now() / 1000);
  return {
    metadata_location: record.data.metadata,
    manual_pending:
      !!record.data.manual_lease ||
      !!record.data.manual_transactions?.some((it) => it.state === 'PENDING'),
    manual_wallet_hold: !!record.data.manual_lease,
    recoverable_manual_transaction_hashes: (
      record.data.manual_transactions ?? []
    )
      .filter((proof) => proof.state === 'PENDING' && proof.verification_error)
      .map((proof) => proof.hash),
    id: record.id,
    revision: record.revision,
    state: record.state as ApiDropForgeLaunch['state'],
    error: redactStoredText(record.error),
    chain_id: record.data.chain_id,
    contract: record.data.contract,
    claim_id: record.data.claim_id,
    signer: record.data.signer,
    payment_receiver: record.data.receiver,
    distribution_hash: record.data.distribution_hash,
    phases: record.data.phases,
    actions: record.data.actions.map(
      ({
        id,
        label,
        kind,
        state,
        phase,
        due,
        deadline,
        recipients,
        hash,
        block_number,
        recovery,
        remaining_recipients,
        capped_recipients,
        attempt_count,
        attempt_error,
        retry_at,
        disabled_reason,
        unfilled_tokens,
        payment,
        observed
      }) => {
        const inspection =
          recovery ??
          (['SIGNED', 'FAILED'].includes(state) && hash
            ? originalRecovery(
                record.data.actions.find((action) => action.id === id)!
              )
            : undefined);
        const original = record.data.actions.find(
          (action) => action.id === id
        )!;
        const group = launchGroup(original);
        const { waitingForSupply, supply } = supplyProgress(record, original);
        const walletBlock =
          ['PENDING', 'SIGNED'].includes(state) &&
          !waitingForSupply &&
          !original.research_review_block
            ? record.data.wallet_blocks?.[group]
            : undefined;
        const proposedRetry = walletBlock ? walletBlock.retry_at : retry_at;
        // A due retry can still be outstanding until the worker handles it.
        const outstandingRetry =
          ['PENDING', 'SIGNED'].includes(state) &&
          !disabled_reason &&
          !original.window_reported &&
          !waitingForSupply &&
          !original.research_review_block &&
          proposedRetry != null &&
          (state === 'SIGNED' ||
            original.late_delivery ||
            (now < deadline && proposedRetry < deadline))
            ? proposedRetry
            : null;
        return {
          recovery: inspection
            ? {
                nonce: inspection.nonce,
                cancel_requested: inspection.cancel_requested,
                winner_hash: inspection.winner_hash,
                supply: inspection.supply,
                block_number: inspection.block_number,
                block_hash: inspection.block_hash,
                outcome: inspection.outcome as ApiDropForgeRecovery['outcome'],
                attempts: inspection.attempts.map(
                  ({ id, operation, requested_by, requested_at, hash }) => ({
                    id,
                    operation:
                      operation as ApiDropForgeRecoveryAttempt['operation'],
                    requested_by,
                    requested_at,
                    hash: hash ?? null
                  })
                ),
                allocations:
                  capped_recipients ?? remaining_recipients ?? recipients
              }
            : undefined,
          id,
          supply_evidence: supply,
          disabled_reason:
            isLaunchActionSettled(original) || waitingForSupply
              ? null
              : (disabled_reason ?? null),
          unfilled_tokens: ['CONFIRMED', 'SKIPPED'].includes(state)
            ? unfilled_tokens
            : undefined,
          payment_recipient: payment?.recipient ?? null,
          payment_amount_wei: payment?.amount_wei ?? null,
          group,
          wallet_blocked: walletBlock !== undefined,
          wallet_retry_available:
            policy && walletBlock
              ? canRetryWalletBlock(record, original, policy, now)
              : false,
          attempt_count: attempt_count ?? 0,
          attempt_error:
            isLaunchActionSettled(original) || waitingForSupply
              ? null
              : redactStoredText(attempt_error),
          retry_at: outstandingRetry,
          waiting_for_finalized_supply: waitingForSupply || undefined,
          observed: observed ?? false,
          manual_transaction: manualProgress(record, original, confirmations),
          ...automatedReceiptProgress(original, confirmations),
          label,
          kind: kind as ApiDropForgeLaunch['actions'][number]['kind'],
          state: state as ApiDropForgeLaunch['actions'][number]['state'],
          phase,
          due,
          deadline,
          recipients: (capped_recipients ?? recipients).length,
          hash: hash ?? null,
          block_number: block_number ?? null
        };
      }
    ),
    updated_at: record.updated_at
  };
}
export async function assertLaunchAccess(
  wallet: string | null,
  contract: string
): Promise<void> {
  const config = getDropForgePolicy();
  if (config.creator.toLowerCase() !== contract.toLowerCase())
    throw new ForbiddenException(
      'Contract is outside the configured Drop Forge scope'
    );
  if (!wallet)
    throw new ForbiddenException('Claims administrator access required');
  if (
    getClaimsAdminWallets().some(
      (admin) => admin.toLowerCase() === wallet.toLowerCase()
    )
  )
    return;
  if (
    !(await creatorAdmin(
      getEthereumRpcProvider(config.chainId),
      config.creator,
      wallet
    ))
  )
    throw new ForbiddenException('Claims administrator access required');
}
export async function getLaunch(
  contract: string,
  claim: number,
  ctx: RequestContext
): Promise<LaunchRecord> {
  const record = await dropForgeRepository.find(
    launchId(getDropForgePolicy().chainId, contract, claim),
    ctx
  );
  if (!record) throw new NotFoundException('Launch not found');
  return record;
}
export async function putLaunch(
  contract: string,
  claim: number,
  request: ApiDropForgePlanRequest,
  ctx: RequestContext
): Promise<LaunchRecord> {
  const config = getDropForgeConfig();
  const source = await dropForgeRepository.source(contract, claim, ctx);
  const data = buildLaunchPlan(
    config,
    claim,
    request,
    source,
    Math.floor(Date.now() / 1000)
  );
  return dropForgeRepository.putDraft(
    launchId(config.chainId, contract, claim),
    request.revision,
    data,
    ctx
  );
}
function pauseLaunch(record: LaunchRecord): void {
  if (!['ARMED', 'RUNNING', 'BLOCKED'].includes(record.state))
    throw new LaunchSafetyError(
      'Control is not valid for the current launch state'
    );
  setLaunchState(
    record,
    'PAUSED',
    'Launch paused; previously signed transactions may still mine and will be reconciled.'
  );
}
export async function controlLaunch(
  contract: string,
  claim: number,
  request: ApiDropForgeControlRequest,
  ctx: RequestContext
): Promise<LaunchRecord> {
  const config = getDropForgeConfig();
  const id = launchId(config.chainId, contract, claim);
  if (request.operation === 'RETRY') {
    await dropForgeRepository.wallet(
      `${config.chainId}:${config.signer.toLowerCase()}`,
      async (pending, walletCtx) => {
        const settings = await readForgeSettings(config, walletCtx, true);
        if (!settings.automation_enabled)
          throw new LaunchSafetyError('Automatic launch is off');
        await dropForgeRepository.change(
          id,
          async (record) => {
            if (record.revision !== request.revision)
              throw new LaunchRevisionConflict(
                'Launch revision changed; reload before retrying'
              );
            if (
              !['ARMED', 'RUNNING'].includes(record.state) ||
              record.data.manual_lease ||
              record.data.manual_transactions?.some(
                (proof) => proof.state === 'PENDING'
              )
            )
              throw new LaunchSafetyError(
                'Wait for existing launch work to reconcile before retrying'
              );
            const now = await new EthereumLaunchChain(config).now();
            const retryable = record.data.actions.find(
              (action) =>
                canRetryWalletBlock(record, action, config, now) &&
                (!pending.launch_id ||
                  (pending.launch_id === id &&
                    pending.action_id === action.id &&
                    action.state === 'SIGNED' &&
                    !action.recovery))
            );
            if (!retryable)
              throw new LaunchSafetyError(
                'No blocked action can still be retried in its execution window'
              );
            const group = launchGroup(retryable);
            record.data.wallet_blocks![group].retry_at = now;
            for (const action of record.data.actions)
              if (
                launchGroup(action) === group &&
                ['PENDING', 'SIGNED'].includes(action.state)
              )
                delete action.retry_at;
          },
          walletCtx,
          true
        );
      },
      ctx
    );
    return getLaunch(contract, claim, ctx);
  }
  const applyControl = (controlCtx: RequestContext) =>
    dropForgeRepository.change(
      id,
      async (record, txCtx) => {
        if (record.revision !== request.revision)
          throw new LaunchRevisionConflict(
            'Launch revision changed; reload before applying control'
          );
        const terminal =
          record.state === 'COMPLETED' || record.state === 'CANCELLED';
        if (terminal)
          throw new LaunchSafetyError(
            'Terminal launch ledgers cannot be restarted'
          );
        if (request.operation === 'CANCEL') {
          setLaunchState(
            record,
            'CANCELLED',
            'Launch cancelled; previously signed transactions may still mine and will be reconciled.'
          );
          return;
        }
        if (request.operation === 'PAUSE') {
          pauseLaunch(record);
          return;
        }
        const arming = request.operation === 'ARM';
        if (
          arming
            ? record.state !== 'DRAFT'
            : !['PAUSED', 'BLOCKED'].includes(record.state)
        )
          throw new LaunchSafetyError(
            'Control is not valid for the current launch state'
          );
        assertPhaseScopedPlan(record.data);
        const source = await dropForgeRepository.source(contract, claim, txCtx);
        if (!sourceMatchesLaunch(source, record.data))
          throw new LaunchSafetyError(
            'Distribution or metadata changed; recreate the draft before arming'
          );
        await dropForgeRepository.assertPrepared(
          record.data,
          source.rows,
          txCtx
        );
        if (record.data.actions.every(isLaunchActionSettled))
          throw new LaunchSafetyError('No remaining launch action');
        if (arming) {
          const next = record.data.actions[0];
          const now = await new EthereumLaunchChain(config).now();
          if (now >= next.due || now >= next.deadline - 120)
            throw new LaunchSafetyError(
              'Execution window is too close or has passed'
            );
        }
        setLaunchState(
          record,
          arming ? 'ARMED' : 'RUNNING',
          arming
            ? 'Launch armed with a frozen distribution and schedule.'
            : 'Launch resumed after operator review.'
        );
      },
      controlCtx,
      true
    );
  if (request.operation === 'ARM') {
    await validateForgeReporting(config, ctx);
    await dropForgePreparationRepository.run(
      contract,
      claim,
      async (_, preparationCtx) => applyControl(preparationCtx),
      ctx
    );
  } else {
    await applyControl(ctx);
  }
  return getLaunch(contract, claim, ctx);
}
