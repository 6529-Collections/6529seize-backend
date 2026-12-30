export const DROP_FORGE_PLAN_VERSION = 4;
export type LaunchState =
  | 'DRAFT'
  | 'ARMED'
  | 'RUNNING'
  | 'PAUSED'
  | 'BLOCKED'
  | 'COMPLETED'
  | 'CANCELLED';
export type ActionState =
  | 'PENDING'
  | 'RESERVED'
  | 'SIGNED'
  | 'CONFIRMED'
  | 'FAILED'
  | 'CANCELLED'
  | 'SKIPPED';
export type WalletBlockReason = 'ADMIN_REQUIRED' | 'INSUFFICIENT_ETH';
export interface LaunchPhase {
  name: string;
  start: number;
  end: number;
  price_wei: string;
  root: string;
}
export interface RecoveryAttempt {
  id: string;
  operation: 'ORIGINAL' | 'SPEED_UP' | 'CANCEL';
  requested_by: string;
  requested_at: number;
  unsigned_tx?: string;
  signed_tx?: string;
  hash?: string;
}
export interface RecoveryLedger {
  resume_scheduled?: boolean;
  nonce: number;
  cancel_requested: boolean;
  attempts: RecoveryAttempt[];
  outcome?: 'EXECUTED' | 'CANCELLED' | 'REVERTED';
  winner_hash?: string;
  supply?: number;
  block_number?: number;
  block_hash?: string;
}
export interface LaunchAction {
  supply_evidence?: SupplyEvidence & { wait_for?: 'INDEXING' | 'FINALITY' };
  supply_retry_count?: number;
  research_review_block?: number;
  research_recheck?: { block: number; failures: number; retry_at: number };
  settlement_error?: string;
  settlement_retry_at?: number;
  disabled_revision?: number;
  disabled_reason?: string;
  payment?: {
    recipient: string;
    amount_wei: string;
    paid_count: number;
    subscriptions_count: number;
  };
  attempt_count?: number;
  attempt_error?: string;
  retry_at?: number;
  window_reported?: boolean;
  recovery?: RecoveryLedger;
  recovery_history?: RecoveryLedger[];
  recovery_requests?: Array<{
    id: string;
    operation: string;
    wallet: string;
    expected_hash: string;
    transaction_hash?: string;
  }>;
  late_delivery?: boolean;
  ranked_subscription?: true;
  unfilled_tokens?: number;
  id: string;
  kind: 'INITIALIZE' | 'AIRDROP' | 'UPDATE' | 'METADATA' | 'PAY_ARTIST';
  label?: string;
  target_metadata?: string;
  observed?: boolean;
  manual_hashes?: string[];
  phase: number;
  due: number;
  deadline: number;
  recipients: Array<{ address: string; amount: number }>;
  state: ActionState;
  expected_supply?: number;
  airdrop_baseline?: number;
  remaining_recipients?: LaunchAction['recipients'];
  capped_recipients?: LaunchAction['recipients'];
  credited_tokens?: number;
  delivered_tokens?: number;
  unsigned_tx?: string;
  signed_tx?: string;
  // An older signed action without this field may already have been submitted.
  broadcast_possible?: boolean;
  // Only an RPC acknowledgement of this signed transaction sets this flag.
  broadcast_accepted?: true;
  hash?: string;
  confirmations?: number;
  block_number?: number;
  block_hash?: string;
}
export const isLaunchActionSettled = (action: Pick<LaunchAction, 'state'>) =>
  action.state === 'CONFIRMED' || action.state === 'SKIPPED';

export function transactionAirdropRecipients(
  action: Pick<
    LaunchAction,
    'recipients' | 'remaining_recipients' | 'capped_recipients'
  >
): LaunchAction['recipients'] {
  return (
    action.capped_recipients ?? action.remaining_recipients ?? action.recipients
  );
}

export function clearAirdropCap(action: LaunchAction): void {
  delete action.capped_recipients;
  delete action.unfilled_tokens;
}

export interface RankedSubscription {
  phase: string;
  wallet: string;
  amount: number;
}

export interface LaunchEvent {
  formatted?: boolean;
  audit_only?: boolean;
  phase_summary?: number;
  phase_incomplete_summary?: number;
  attempt_id?: string;
  fee_wei?: string;
  airdrop_counts?: { wallets: number; tokens: number };
  planned_airdrop?: { wallets: number; tokens: number; recipient?: string };
  next_wallet_retry?: number | null;
  id: string;
  content: string;
  error: boolean;
  at: number;
  drop_id?: string;
}
export const isPendingLaunchReport = (event: LaunchEvent): boolean =>
  !event.audit_only && !event.drop_id;

export interface LaunchData {
  indexing_delay?: { since: number; alerted?: true; minimum_block?: number };
  preview_retry_at?: number;
  wallet_blocks?: Record<
    string,
    {
      reason: WalletBlockReason;
      attempts: number;
      retry_at: number | null;
      exhaustion_reported?: true;
    }
  >;
  calendar?: { version: string; time_zone: string };
  post_mint_preview?: {
    checked_at: number;
    error?: string;
    evidence?: SupplyEvidence;
  };
  plan_version?: number;
  separate_public_airdrops?: true;
  ranked_subscription_airdrops?: true;
  managed?: boolean;
  completion_flags?: string[];
  manual_transactions?: Array<{
    hash: string;
    museum_transfer?: true;
    state: 'PENDING' | 'CONFIRMED' | 'FAILED';
    submitted_at?: number;
    verification_retry_at?: number;
    mined?: boolean;
    confirmations?: number;
    reverted?: boolean;
    verification_error?: string;
    action?: string;
    batches?: import('@/api/generated/models/ApiDropForgeAirdropBatch').ApiDropForgeAirdropBatch[];
    method?: string;
    phase?: number;
    display_phase?: number;
    metadata?: string;
    block_hash?: string;
    block_number?: number;
  }>;
  manual_lease?: {
    id: string;
    wallet: string;
    action?: string;
    previous_state: LaunchState;
    nonce: number;
  };
  chain_id: number;
  contract: string;
  claim_id: number;
  signer: string;
  proxy: string;
  receiver: string;
  metadata: string;
  edition_size: number;
  distribution_hash: string;
  phases: LaunchPhase[];
  categories: string[];
  actions: LaunchAction[];
  events: LaunchEvent[];
}
export interface LaunchRecord {
  id: string;
  revision: number;
  state: LaunchState;
  error: string | null;
  data: LaunchData;
  updated_at: number;
}
export interface DistributionRow {
  phase: string;
  wallet: string;
  count: number;
  count_airdrop: number;
  count_allowlist: number;
}
export class LaunchSafetyError extends Error {
  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = new.target.name;
  }
}

export class LaunchRevisionConflict extends LaunchSafetyError {}

export class LaunchTransactionNotVisible extends LaunchSafetyError {
  constructor() {
    super('Manual transaction is not yet available; retain its hash and retry');
  }
}

export class LaunchWalletBlockError extends LaunchSafetyError {
  constructor(readonly reason: WalletBlockReason) {
    super(
      reason === 'ADMIN_REQUIRED'
        ? 'Operational signer lacks creator-admin permission'
        : 'Operational signer has insufficient gas funds'
    );
  }
}

export class LaunchRpcUnavailableError extends LaunchSafetyError {}

export class LaunchRpcReadError extends LaunchSafetyError {}

export interface SupplyEvidence {
  status: 'VERIFIED' | 'WAITING';
  checked_at: number;
  block_number?: number;
  block_hash?: string;
  block_timestamp?: number;
  indexed_through?: number;
  rpc_total?: number;
  db_total?: number;
  reason?: string;
}

export class SupplyEvidenceError extends LaunchSafetyError {
  constructor(
    public readonly evidence: SupplyEvidence,
    reason: string,
    readonly issue?: 'INDEXING' | 'FINALITY' | 'INVALID',
    readonly minimumBlock = 0
  ) {
    super(reason);
    evidence.reason = reason;
  }
}

export function assertPhaseScopedPlan(data: LaunchData): void {
  if (data.plan_version !== DROP_FORGE_PLAN_VERSION)
    throw new LaunchSafetyError(
      'Legacy launch plan lacks the current phase/research workflow; recreate an unstarted draft or reconcile started work manually'
    );
}
