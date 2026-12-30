import { identityReadsGatewayClient as gateway } from '@/chain-gateway/chain-gateway.client';
import type { ChainReadStamp } from '@/chain-gateway/chain-gateway.types';
import { integer, word } from '@/api/waves/wave-completed-display';
import { chainDecisionConfigOf } from '@/waves-chain-mirror/waves-chain-mirror.decisions';

type Policy = Record<string, unknown>;
export interface PendingCompetition {
  id: string;
  chain_id: string;
  config_version: number;
  type: string;
  execution_mode: string;
  legacy_wave_id: string | null;
  participation_config: unknown;
  voting_config: unknown;
  decision_config: unknown;
  presentation_config: unknown;
}

function decode(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function knownOnly(value: unknown, keys: readonly string[]): value is Policy {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((k) => keys.includes(k))
  );
}

function openParticipation(value: unknown) {
  return (
    knownOnly(value, [
      'anonymous_submissions',
      'group_id',
      'signature_required',
      'max_entries_per_participant',
      'required_metadata',
      'required_media',
      'submission_type',
      'identity_submission_strategy',
      'identity_submission_duplicates',
      'starts_at',
      'ends_at',
      'terms'
    ]) &&
    value.anonymous_submissions === false &&
    value.group_id === null
  );
}

function openVoting(value: unknown) {
  return (
    knownOnly(value, [
      'group_id',
      'credit_type',
      'credit_scope',
      'credit_category',
      'credit_creditor',
      'credit_nfts',
      'signature_required',
      'starts_at',
      'ends_at',
      'max_votes_per_identity_to_entry',
      'forbid_negative_votes'
    ]) && value.group_id === null
  );
}

function instant(value: unknown) {
  return (
    knownOnly(value, [
      'strategy',
      'next_decision_time',
      'winning_min_threshold',
      'winning_max_threshold',
      'winning_threshold_min_duration_ms',
      'max_winners',
      'time_lock_ms'
    ]) &&
    (value.time_lock_ms === null || value.time_lock_ms === 0)
  );
}

// Only the presentation formats with known, purely visual effects qualify.
// New recipe versions and fields require review before displaying weights.
function knownCardRecipe(value: string) {
  const recipe = decode(value);
  if (
    !knownOnly(recipe, [
      'version',
      'layout',
      'excerpt_max_characters',
      'show_media_thumbnail'
    ]) ||
    recipe.version !== 1
  )
    return false;
  if (recipe.layout === 'full') return Object.keys(recipe).length === 2;
  const length = recipe.excerpt_max_characters;
  return (
    recipe.layout === 'summary' &&
    typeof length === 'number' &&
    Number.isInteger(length) &&
    length >= 120 &&
    length <= 1000 &&
    typeof recipe.show_media_thumbnail === 'boolean'
  );
}

function knownPresentation(item: unknown) {
  if (!knownOnly(item, ['data_key', 'data_value'])) return false;
  const value = item.data_value;
  if (typeof value !== 'string') return false;
  switch (item.data_key) {
    case 'wave_display.submission.button_label':
      return true;
    case 'wave_display.rules.custom':
      return value.length <= 2000 && value.trim().length > 0;
    case 'wave_display.proposals.card_recipe':
      return value.length <= 50000 && knownCardRecipe(value);
    default:
      return false;
  }
}

function unmasked(c: PendingCompetition) {
  const display = decode(c.presentation_config);
  return (
    Array.isArray(display) &&
    display.every(knownPresentation) &&
    new Set(display.map((item) => item.data_key)).size === display.length &&
    openParticipation(decode(c.participation_config)) &&
    openVoting(decode(c.voting_config)) &&
    instant(decode(c.decision_config))
  );
}

function unrestricted(group: unknown) {
  return (
    group !== null &&
    typeof group === 'object' &&
    'groupId' in group &&
    group.groupId === '0x' + '00'.repeat(32) &&
    'version' in group &&
    group.version === 0
  );
}

export function sameHead(stamp: ChainReadStamp, current: ChainReadStamp) {
  return (
    (!('stale' in stamp) || stamp.stale === false) &&
    (!('stale' in current) || current.stale === false) &&
    current.at === 'head' &&
    stamp.network === current.network &&
    stamp.root === current.root &&
    current.height === stamp.height &&
    current.height === current.headHeight &&
    Number.isSafeInteger(current.height) &&
    current.finalizedHeight === stamp.finalizedHeight &&
    Number.isSafeInteger(current.finalizedHeight) &&
    current.finalizedHeight >= 0 &&
    current.finalizedHeight <= current.height
  );
}

function openDecision(d: Policy, wave: string, c: PendingCompetition) {
  const config = chainDecisionConfigOf(d.config);
  return (
    d.decisionId === c.chain_id &&
    d.waveId === wave &&
    d.configVersion === c.config_version &&
    d.origin === 'native' &&
    d.status === 'published' &&
    d.kind === 'rank' && // A native submission freezes the policy, not the voting results.
    d.frozen === true &&
    d.livePauses === 0 &&
    unrestricted(d.submitGroup) &&
    unrestricted(d.voteGroup) &&
    config?.kind === 1 &&
    config.timeLock === BigInt(0)
  );
}

// The content passed the caller's visibility checks. Publishing its weights
// additionally requires an unrestricted native ranking at the same version.
async function publicRanking(
  c: PendingCompetition,
  decision: string,
  wave: string,
  stamp: ChainReadStamp,
  observe?: RankingObserver
) {
  try {
    observe?.('configuration');
    if (
      c.type !== 'RANK' ||
      c.execution_mode !== 'DISABLED' ||
      c.legacy_wave_id !== null ||
      c.chain_id !== decision ||
      !word(decision) ||
      !Number.isSafeInteger(c.config_version) ||
      c.config_version <= 0
    )
      return false;
    observe?.('presentation');
    if (!unmasked(c)) return false;
    observe?.('decision_policy');
    const result = await gateway.read<Policy>(
      '/v1/decisions/' + decision,
      {},
      { at: 'head', network: stamp.network }
    );
    return (
      !!result &&
      !result.next &&
      sameHead(stamp, result.read) &&
      openDecision(result.data, wave, c)
    );
  } catch {
    return false;
  }
}

async function publicWave(wave: string, stamp: ChainReadStamp) {
  try {
    const result = await gateway.read<Policy>(
      '/v1/waves/' + wave,
      {},
      { at: 'head', network: stamp.network }
    );
    return (
      !!result &&
      !result.next &&
      sameHead(stamp, result.read) &&
      result.data.waveId === wave &&
      result.data.status === 'open' &&
      result.data.membersOnly === false &&
      unrestricted(result.data.readGroup)
    );
  } catch {
    return false;
  }
}

type RankingObserver = (
  stage:
    | 'configuration'
    | 'presentation'
    | 'decision_policy'
    | 'wave_policy'
    | 'policy_deadline'
) => void;

// Charge at most one batch to optional policy reads. Never hold an
// authorized preview past the endpoint budget or mutate it after return.
export async function verifiedRankings(
  decisions: Map<string, PendingCompetition>,
  wave: string,
  stamp: ChainReadStamp,
  deadline: number,
  observe?: RankingObserver
) {
  const wait = Math.min(500, deadline - Date.now());
  if (!decisions.size || decisions.size > 3 || wait <= 0)
    return new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const checks = Array.from(decisions, async ([id, c]) =>
      (await publicRanking(c, id, wave, stamp, observe)) ? id : null
    );
    const allowed = await Promise.race([
      Promise.all([publicWave(wave, stamp), Promise.all(checks)]).then(
        ([visible, ids]) => (visible ? ids : null)
      ),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), wait);
      })
    ]);
    if (allowed === undefined) observe?.('policy_deadline');
    if (allowed === null) observe?.('wave_policy');
    return new Set(allowed?.filter((id): id is string => id !== null));
  } finally {
    clearTimeout(timer);
  }
}

export function pendingScore(
  entry: { score?: unknown; total?: unknown },
  participation: Policy
) {
  const rating = integer(entry.score);
  const total = integer(entry.total);
  if (rating === null || total === null || !openParticipation(participation))
    return {};
  return { rating, real_time_rating: total };
}
