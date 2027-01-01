import { createHash } from 'node:crypto';
import { getAddress, ZeroHash } from 'ethers';
import { computeAllowlistMerkle } from '@/api/minting-claims/allowlist-merkle';
import {
  DISTRIBUTION_AUTOMATIC_AIRDROP_PHASES,
  DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM,
  DISTRIBUTION_PHASE_AIRDROP_TEAM
} from '@/airdrop-phases';
import {
  isNetworkMuseumDelivery,
  usesNetworkMuseumPolicy
} from '@/minting-claims/memes-airdrop-policy';
import { DropForgeConfig } from '@/drop-forge/drop-forge.config';
import { launchActionConfirmations } from '@/drop-forge/drop-forge.policy';
import {
  DistributionRow,
  RankedSubscription,
  LaunchAction,
  LaunchData,
  LaunchPhase,
  DROP_FORGE_PLAN_VERSION,
  LaunchSafetyError
} from '@/drop-forge/drop-forge.types';
import { RESEARCH_DELAY_SECONDS } from '@/drop-forge/drop-forge.research';

const automaticPhases = new Set<string>(DISTRIBUTION_AUTOMATIC_AIRDROP_PHASES);

export interface LaunchPlanInput {
  calendar?: { version: string; time_zone: string };
  initialize_at: number;
  phases: Array<{
    name: string;
    start: number;
    end: number;
    price_wei: string;
    is_public: boolean;
  }>;
  include_artist_airdrops: boolean;
  include_team_airdrops: boolean;
}
export interface LaunchSource {
  metadata: string;
  edition: number;
  rows: DistributionRow[];
  subscriptions?: RankedSubscription[];
}
export const hashLaunchSource = (source: LaunchSource) =>
  createHash('sha256').update(JSON.stringify(source)).digest('hex');

export function validateLaunchInput(
  claim: number,
  input: LaunchPlanInput,
  source: LaunchSource,
  now: number,
  immediate: boolean
): void {
  if (!source.metadata || source.edition < 1 || !source.rows.length)
    throw new LaunchSafetyError(
      'Published metadata, edition and prepared distribution are required'
    );
  if (
    !Number.isSafeInteger(claim) ||
    claim < 1 ||
    !Number.isSafeInteger(source.edition) ||
    source.edition > 0xffffffff
  )
    throw new LaunchSafetyError('Invalid claim or edition');
  if (
    !Number.isSafeInteger(input.initialize_at) ||
    input.initialize_at < now + (immediate ? 0 : 300) ||
    input.phases.length < 1 ||
    input.phases.length > 20
  )
    throw new LaunchSafetyError(
      'Initialization must be at least five minutes ahead; one to twenty phases are required'
    );
}

function buildPhase(
  input: LaunchPlanInput,
  source: LaunchSource,
  names: Set<string>,
  phase: LaunchPlanInput['phases'][number],
  index: number
): LaunchPhase {
  if (names.has(phase.name) || automaticPhases.has(phase.name))
    throw new LaunchSafetyError('Phase names must be unique minting phases');
  names.add(phase.name);
  if (phase.is_public && index !== input.phases.length - 1)
    throw new LaunchSafetyError('Only the final minting phase can be public');
  const earliest =
    index === 0 ? input.initialize_at + 1 : input.phases[index - 1].end;
  if (
    !Number.isSafeInteger(phase.start) ||
    !Number.isSafeInteger(phase.end) ||
    phase.start < earliest ||
    phase.end <= phase.start ||
    phase.end > 0xffffffffffff
  )
    throw new LaunchSafetyError(
      'Phases need ordered, non-overlapping windows after initialization'
    );
  if (
    !/^\d+$/.test(phase.price_wei) ||
    BigInt(phase.price_wei) >= BigInt('0x1' + '0'.repeat(64))
  )
    throw new LaunchSafetyError('Invalid mint price');
  const entries = source.rows
    .filter(
      (row) => row.phase === phase.name && Number(row.count_allowlist) > 0
    )
    .map((row) => ({
      address: getAddress(row.wallet),
      amount: Number(row.count_allowlist)
    }));
  if (phase.is_public && entries.length)
    throw new LaunchSafetyError('Public phase cannot contain an allowlist');
  const root = phase.is_public
    ? ZeroHash
    : computeAllowlistMerkle(entries).merkleRoot;
  if (!root)
    throw new LaunchSafetyError('An allowlist phase cannot have an empty root');
  return { ...phase, price_wei: BigInt(phase.price_wei).toString(), root };
}

export function buildPhases(
  input: LaunchPlanInput,
  source: LaunchSource
): LaunchPhase[] {
  const names = new Set<string>();
  const phases = input.phases.map((phase, index) =>
    buildPhase(input, source, names, phase, index)
  );
  const unmapped = source.rows.some(
    (row) =>
      !automaticPhases.has(row.phase) &&
      (Number(row.count_allowlist) > 0 || Number(row.count_airdrop) > 0) &&
      !names.has(row.phase)
  );
  if (unmapped)
    throw new LaunchSafetyError(
      'Every prepared allowlist phase must be configured'
    );
  return phases;
}

export const PUBLIC_SUBSCRIPTION_AIRDROP_LABEL = 'Public Subscription Airdrops';

type AirdropGroup = {
  label: string;
  ranked?: true;
  recipients: LaunchAction['recipients'];
};

function airdropActions(
  groups: AirdropGroup[],
  phase: number,
  due: number,
  deadline: number
): LaunchAction[] {
  const actions: LaunchAction[] = [];
  for (const [groupIndex, group] of Array.from(groups.entries())) {
    for (let offset = 0; offset < group.recipients.length; offset += 100)
      actions.push({
        id: `phase-${phase}-group-${groupIndex}-airdrop-${offset / 100}`,
        label: group.label,
        kind: 'AIRDROP',
        ...(group.ranked && { ranked_subscription: true }),
        phase,
        due,
        deadline,
        recipients: group.recipients.slice(offset, offset + 100),
        state: 'PENDING'
      });
  }
  return actions;
}

function phaseActionWindow(
  phase: LaunchPhase,
  previous: LaunchPhase | undefined,
  isPublic: boolean | undefined,
  initializeAt: number,
  minimumLead: number
): { due: number; deadline: number } {
  if (!previous) return { due: initializeAt, deadline: phase.start };
  const due = previous.end + (isPublic ? 1 : 60);
  // A gapless public cutover becomes eligible only after Phase 2 closes.
  // It can therefore open late while its update obtains confirmations.
  const deadline =
    isPublic && phase.start === previous.end
      ? Math.min(phase.end, due + minimumLead)
      : phase.start;
  return { due, deadline };
}

function buildPhaseActions(
  config: DropForgeConfig,
  input: LaunchPlanInput,
  phases: LaunchPhase[],
  phaseGroups: AirdropGroup[][],
  categoryRecipients: AirdropGroup[],
  edition: number
): LaunchAction[] {
  const actions: LaunchAction[] = [];
  for (let phase = 0; phase < phases.length; phase++) {
    const groups = [
      ...(phase === 0 ? categoryRecipients : []),
      ...phaseGroups[phase]
    ];
    const batches = groups.reduce((n, group) => {
      const wallets = group.ranked
        ? Math.min(edition, group.recipients.length)
        : group.recipients.length;
      return n + Math.ceil(wallets / 100);
    }, 0);
    const confirmations = launchActionConfirmations(
      phase === 0 ? 'INITIALIZE' : 'UPDATE',
      config.confirmations
    );
    const minimumLead = launchPreparationSeconds(
      { confirmations },
      batches + 1
    );
    const { due, deadline } = phaseActionWindow(
      phases[phase],
      phases[phase - 1],
      input.phases[phase].is_public,
      input.initialize_at,
      minimumLead
    );
    if (deadline - due < minimumLead)
      throw new LaunchSafetyError(
        `Phase ${phases[phase].name} needs at least ${minimumLead} seconds for its update/initialization and ${batches} airdrop batches`
      );
    actions.push(
      {
        id: phase === 0 ? 'initialize' : `phase-${phase}`,
        kind: phase === 0 ? 'INITIALIZE' : 'UPDATE',
        phase,
        due,
        deadline,
        recipients: [],
        state: 'PENDING'
      },
      ...airdropActions(groups, phase, due, deadline)
    );
  }
  return actions;
}

function validateNetworkMuseumAllocation(
  claim: number,
  rows: DistributionRow[]
): boolean {
  const museum = deriveAirdropRecipients(rows, [
    DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM
  ]);
  const required = usesNetworkMuseumPolicy(claim);
  const valid = required
    ? isNetworkMuseumDelivery(museum) &&
      !rows.some((row) => row.phase === DISTRIBUTION_PHASE_AIRDROP_TEAM)
    : museum.length === 0;
  if (!valid)
    throw new LaunchSafetyError(
      'Network Museum allocations do not match the airdrop policy'
    );
  return required;
}

export function buildLaunchPlan(
  config: DropForgeConfig,
  claim: number,
  input: LaunchPlanInput,
  source: LaunchSource,
  now: number,
  immediate = false
): LaunchData {
  validateLaunchInput(claim, input, source, now, immediate);
  const phases = buildPhases(input, source);
  const networkMuseum = validateNetworkMuseumAllocation(claim, source.rows);
  const categories = DISTRIBUTION_AUTOMATIC_AIRDROP_PHASES.filter(
    (name) =>
      name === 'Airdrop' ||
      (name === DISTRIBUTION_PHASE_AIRDROP_NETWORK_MUSEUM && networkMuseum) ||
      (name === 'Airdrop - Artist' && input.include_artist_airdrops) ||
      (name === 'Airdrop - Team' && input.include_team_airdrops)
  );
  // A gapless Public phase shares the preceding transition's time window.
  // Keep its allocations in their own batches, even for overlapping wallets.
  const ranked = source.subscriptions !== undefined;
  if (
    ranked &&
    networkMuseum &&
    phases.some(
      (phase, i) =>
        i > 0 &&
        input.phases[i].is_public &&
        phases[i - 1].end === phase.start &&
        source.subscriptions?.some(
          (row) => row.phase === 'Public' && row.amount > 0
        )
    )
  ) {
    throw new LaunchSafetyError(
      'Public subscriptions require their own transition window'
    );
  }
  const phaseGroups = phases.map((phase, index): AirdropGroup[] => {
    if (input.phases[index].is_public && phases[index - 1]?.end === phase.start)
      return [];
    const next = input.phases[index + 1];
    const group = (name: string, isPublic: boolean): AirdropGroup => ({
      label: isPublic
        ? PUBLIC_SUBSCRIPTION_AIRDROP_LABEL
        : `${name} Subscription Airdrops`,
      ...(ranked && { ranked: true }),
      recipients: subscriptionRecipients(
        source,
        name,
        usesNetworkMuseumPolicy(claim)
      )
    });
    const current = group(phase.name, input.phases[index].is_public);
    return next?.is_public && next.start === phase.end
      ? [current, group(next.name, true)]
      : [current];
  });
  const categoryRecipients = categories.map((category) => ({
    label: category,
    recipients: deriveAirdropRecipients(source.rows, [category])
  }));
  const allRecipients = [
    ...phaseGroups.flatMap((groups) => groups.flatMap((it) => it.recipients)),
    ...categoryRecipients.flatMap((it) => it.recipients)
  ];
  const fixedRecipients = ranked
    ? categoryRecipients.flatMap((group) => group.recipients)
    : allRecipients;
  if (
    fixedRecipients.reduce((sum, row) => sum + row.amount, 0) > source.edition
  )
    throw new LaunchSafetyError('Airdrops exceed edition size');
  if (allRecipients.length > 20000)
    throw new LaunchSafetyError(
      'Airdrop plan exceeds the 20000 recipient safety limit'
    );
  const actions = buildPhaseActions(
    config,
    input,
    phases,
    phaseGroups,
    categoryRecipients,
    source.edition
  );
  const finalPhase = phases.length - 1;
  const researchDue = phases[finalPhase].end + RESEARCH_DELAY_SECONDS;
  actions.push(
    {
      id: 'research-airdrop',
      label: 'Research airdrop',
      kind: 'AIRDROP',
      phase: finalPhase,
      due: researchDue,
      deadline: researchDue + 24 * 60 * 60,
      recipients: [],
      state: 'PENDING'
    },
    {
      id: 'pay-artist',
      label: 'Pay Artist',
      kind: 'PAY_ARTIST',
      phase: finalPhase,
      due: researchDue,
      deadline: researchDue + 24 * 60 * 60,
      recipients: [],
      state: 'PENDING'
    }
  );
  return {
    plan_version: DROP_FORGE_PLAN_VERSION,
    separate_public_airdrops: true,
    ...(ranked && { ranked_subscription_airdrops: true }),
    ...(input.calendar ? { calendar: { ...input.calendar } } : {}),
    chain_id: config.chainId,
    contract: config.creator,
    claim_id: claim,
    signer: config.signer,
    proxy: config.proxy,
    receiver: config.receiver,
    metadata: source.metadata,
    edition_size: source.edition,
    distribution_hash: hashLaunchSource(source),
    phases,
    categories,
    actions,
    events: []
  };
}

export function subscriptionRecipients(
  source: LaunchSource,
  name: string,
  preserveRank = false
): LaunchAction['recipients'] {
  if (!source.subscriptions)
    return deriveAirdropRecipients(source.rows, [name]);
  const key = (phase: string) => phase.toLowerCase().replace(/\s/g, '');
  const phase = key(name);
  const ranked: LaunchAction['recipients'] = [];
  const wallets = new Map<string, number>();
  for (const row of source.subscriptions) {
    if (key(row.phase) !== phase) continue;
    const amount = Number(row.amount);
    if (!Number.isSafeInteger(amount) || amount < 0)
      throw new LaunchSafetyError('Invalid ranked subscription amount');
    if (amount === 0) continue;
    const address = getAddress(row.wallet);
    if (preserveRank) ranked.push({ address, amount });
    wallets.set(address, (wallets.get(address) ?? 0) + amount);
  }
  if (
    !wallets.size &&
    source.rows.some(
      (row) => key(row.phase) === phase && Number(row.count_airdrop) > 0
    )
  )
    throw new LaunchSafetyError(`Ranked subscriptions are missing for ${name}`);
  if (preserveRank) return ranked;
  return Array.from(wallets, ([address, amount]) => ({ address, amount }));
}

export function deriveAirdropRecipients(
  rows: DistributionRow[],
  categories: readonly string[]
): Array<{ address: string; amount: number }> {
  const recipients = new Map<string, number>();
  for (const row of rows) {
    const selected = categories.includes(row.phase);
    const amount = Number(row.count_airdrop);
    if (!Number.isSafeInteger(amount) || amount < 0)
      throw new LaunchSafetyError('Invalid distribution amount');
    if (selected && amount) {
      const address = getAddress(row.wallet);
      recipients.set(address, (recipients.get(address) ?? 0) + amount);
    }
  }
  return Array.from(recipients, ([address, amount]) => ({
    address,
    amount
  })).sort((a, b) => a.address.localeCompare(b.address));
}

export const RECEIPT_POLL_SECONDS = 15;
export const SUBMISSION_CUTOFF_SECONDS = 120;

// Budget the scheduler's delivery window once. Every transaction must have
// time to confirm, and the last transaction must start before the cutoff.
export function launchPreparationSeconds(
  config: Pick<DropForgeConfig, 'confirmations'>,
  transactions: number
): number {
  const confirmation = config.confirmations * 12 + RECEIPT_POLL_SECONDS;
  return (
    60 +
    Math.max(
      transactions * confirmation,
      (transactions - 1) * confirmation + SUBMISSION_CUTOFF_SECONDS
    )
  );
}

export const hashLaunchDistribution = (source: LaunchSource) =>
  hashLaunchSource({ ...source, metadata: '' });
export function sourceMatchesLaunch(
  source: LaunchSource,
  data: LaunchData
): boolean {
  const { subscriptions, ...legacySource } = source;
  const frozenSource = data.ranked_subscription_airdrops
    ? { ...legacySource, subscriptions }
    : legacySource;
  return (
    (data.managed
      ? hashLaunchDistribution(frozenSource)
      : hashLaunchSource(frozenSource)) === data.distribution_hash
  );
}
