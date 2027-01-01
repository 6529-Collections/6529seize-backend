import {
  LaunchAction,
  LaunchRecord,
  SupplyEvidenceError,
  isLaunchActionSettled,
  transactionAirdropRecipients
} from '@/drop-forge/drop-forge.types';
import { isResearchAirdrop } from '@/drop-forge/drop-forge.research';
import { addLaunchEvent } from '@/drop-forge/drop-forge.repository';
import type { LaunchAttempt } from '@/drop-forge/drop-forge.attempt';

export function launchGroup(action: LaunchAction): string {
  if (action.kind === 'PAY_ARTIST') return 'post-mint';
  if (isResearchAirdrop(action)) return 'post-mint';
  if (action.kind === 'METADATA') return 'metadata';
  return `phase-${action.phase}`;
}

export function actionDescription(
  record: LaunchRecord,
  action: LaunchAction
): string {
  if (action.kind === 'PAY_ARTIST') return 'Pay Artist';
  if (action.label === 'Airdrop - Artist') return 'Artist airdrops';
  if (action.label === 'Airdrop - Team') return 'Team airdrops';
  if (action.label === 'Airdrop - Network Museum')
    return 'Network Museum airdrop';
  if (action.label) return action.label;
  if (action.kind === 'INITIALIZE') return 'claim initialization';
  if (action.kind === 'METADATA') return 'Update published metadata';
  return `${record.data.phases[action.phase].name} claim configuration`;
}

export function reportActionFailure(
  record: LaunchRecord,
  action: LaunchAction,
  now: number,
  message: string,
  error?: unknown,
  feeWei?: string,
  options?: {
    attempted?: LaunchAction;
    walletRetry?: number | null;
    attempt?: LaunchAttempt;
    auditOnly?: boolean;
  }
): void {
  action.attempt_count = (action.attempt_count ?? 0) + 1;
  action.attempt_error = message;
  let delay = 60;
  if (error instanceof SupplyEvidenceError) {
    action.supply_evidence = error.evidence;
    action.supply_retry_count = (action.supply_retry_count ?? 0) + 1;
    delay = [60, 300, 900][Math.min(action.supply_retry_count - 1, 2)];
  }
  action.retry_at = options?.walletRetry ?? now + delay;
  if (options?.walletRetry === null) delete action.retry_at;
  const attempted = options?.attempted ?? action;
  const recipients =
    attempted.kind === 'AIRDROP' ? transactionAirdropRecipients(attempted) : [];
  const wallets = new Set(
    recipients.map(({ address }) => address.toLowerCase())
  );
  addLaunchEvent(
    record,
    `Claim #${record.data.claim_id}: ${actionDescription(record, action)} attempt ${action.attempt_count} failed (${action.id}): ${message}`,
    true,
    {
      fee_wei: feeWei,
      audit_only: options?.auditOnly,
      next_wallet_retry: options?.walletRetry,
      attempt_id: options?.attempt?.logFailure(record, action, message, error),
      planned_airdrop:
        wallets.size > 0
          ? {
              wallets: wallets.size,
              tokens: recipients.reduce((total, row) => total + row.amount, 0),
              recipient: wallets.size === 1 ? recipients[0].address : undefined
            }
          : undefined
    }
  );
}

export function reportActionSkip(
  record: LaunchRecord,
  action: LaunchAction
): void {
  delete action.attempt_error;
  delete action.retry_at;
  addLaunchEvent(
    record,
    `Claim #${record.data.claim_id}: Skipped ${actionDescription(record, action)} (${action.id}); already completed, verified on-chain.${action.hash ? ' ' + action.hash : ''}`,
    false,
    { audit_only: isPhaseAction(action) }
  );
}

export function isPhaseAction(action: LaunchAction): boolean {
  return launchGroup(action).startsWith('phase-');
}

export function reportPhaseCompletion(
  record: LaunchRecord,
  settled: LaunchAction,
  incomplete = false
): void {
  if (!isPhaseAction(settled)) return;
  const phase = settled.phase;
  const actions = record.data.actions.filter(
    (action) => isPhaseAction(action) && action.phase === phase
  );
  const setup = actions.find((action) => action.kind !== 'AIRDROP');
  const events = record.data.events;
  if (events.some((event) => event.phase_summary === phase)) return;

  const complete = phaseVerified(setup, actions);
  if (
    !complete &&
    !incomplete &&
    !actions.some((action) => action.window_reported) &&
    !events.some((event) => event.phase_incomplete_summary === phase)
  )
    return;

  const reportedActions = complete
    ? actions
    : actions.filter(
        (action) => action.state === 'CONFIRMED' || action.credited_tokens
      );
  if (!reportedActions.length) return;
  const lines = phaseSummaryLines(record, setup, reportedActions, !complete);
  const heading = complete ? 'setup complete' : 'verified work so far';
  const content = `${complete ? '✅' : 'ℹ️'} **${record.data.phases[phase].name} ${heading}**\n${lines.join('\n')}`;
  // Later receipts can add verified transfers to a phase that remains incomplete.
  if (
    events.some(
      (event) =>
        event.phase_incomplete_summary === phase && event.content === content
    )
  )
    return;

  const summaryKey = complete ? 'phase_summary' : 'phase_incomplete_summary';
  addLaunchEvent(record, content, false, {
    formatted: true,
    [summaryKey]: phase
  });
}

function phaseSummaryLines(
  record: LaunchRecord,
  setup: LaunchAction | undefined,
  actions: LaunchAction[],
  incomplete: boolean
): string[] {
  const explorer =
    record.data.chain_id === 1
      ? 'https://etherscan.io'
      : 'https://sepolia.etherscan.io';
  function link(label: string, hashes: string[]) {
    return hashes.length === 0
      ? label
      : hashes
          .map((hash, index) => {
            const name = hashes.length > 1 ? `${label} ${index + 1}` : label;
            return `[${name}](${explorer}/tx/${hash})`;
          })
          .join(', ');
  }

  const lines: string[] = [];
  if (setup?.state === 'CONFIRMED') {
    const label =
      setup.kind === 'INITIALIZE' ? 'Initialized' : 'Configuration updated';
    lines.push(
      link(
        setup.observed ? `${label} manually` : label,
        setup.hash ? [setup.hash] : []
      )
    );
  }
  const airdrops = new Map<string, LaunchAction[]>();
  for (const action of actions) {
    if (action.kind !== 'AIRDROP') continue;
    const label = actionDescription(record, action);
    const group = airdrops.get(label) ?? [];
    group.push(action);
    airdrops.set(label, group);
  }
  for (const [label, group] of Array.from(airdrops.entries())) {
    const hashes = Array.from(
      new Set(
        group.flatMap((action) => [
          ...(action.manual_hashes ?? []),
          ...(action.hash && (!incomplete || action.state === 'CONFIRMED')
            ? [action.hash]
            : [])
        ])
      )
    );
    const tokens = group.reduce(
      (total, action) => total + settledAirdropTokens(action),
      0
    );
    lines.push(
      `${link(label, hashes)} · ${tokens} ${tokens === 1 ? 'card' : 'cards'}`
    );
  }
  return lines;
}

function phaseVerified(
  setup: LaunchAction | undefined,
  actions: LaunchAction[]
): boolean {
  return setup?.state === 'CONFIRMED' && actions.every(isLaunchActionSettled);
}

function settledAirdropTokens(action: LaunchAction): number {
  const manual = action.credited_tokens ?? 0;
  if (action.delivered_tokens !== undefined) return action.delivered_tokens;
  if (action.state !== 'CONFIRMED' || action.observed) return manual;
  return (
    manual +
    transactionAirdropRecipients(action).reduce(
      (sum, row) => sum + row.amount,
      0
    )
  );
}

export function capRankedAirdrop(
  action: LaunchAction,
  remaining: number
): LaunchAction {
  const outstanding = action.remaining_recipients ?? action.recipients;
  const recipients: LaunchAction['recipients'] = [];
  let available = remaining;
  let unfilled = 0;
  for (const row of outstanding) {
    const amount = Math.min(row.amount, available);
    if (amount > 0) recipients.push({ address: row.address, amount });
    available -= amount;
    unfilled += row.amount - amount;
  }
  return {
    ...action,
    capped_recipients: unfilled ? recipients : undefined,
    unfilled_tokens: unfilled || undefined
  };
}

export function skipSoldOutAction(
  record: LaunchRecord,
  action: LaunchAction
): void {
  action.state = 'SKIPPED';
  delete action.attempt_error;
  delete action.retry_at;
  delete action.disabled_reason;
  if (action.ranked_subscription) {
    const capped = capRankedAirdrop(action, 0);
    action.capped_recipients = capped.capped_recipients;
    action.unfilled_tokens = capped.unfilled_tokens;
  }
  const shortage = action.unfilled_tokens
    ? ` ${action.unfilled_tokens} requested cards went unfilled.`
    : '';
  addLaunchEvent(
    record,
    `Claim #${record.data.claim_id}: Skipped ${actionDescription(record, action)} (${action.id}): Sold out.${shortage}`
  );
  reportPhaseCompletion(record, action);
}

// Array order is the order within each phase group. Expired or unsuccessful
// actions remain outstanding without owning the next group's schedule.
export function dueActions(record: LaunchRecord, now: number): LaunchAction[] {
  return record.data.actions.filter(
    (action) => !isLaunchActionSettled(action) && action.due <= now
  );
}
