import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { identityReadsGatewayClient as gateway } from '@/chain-gateway/chain-gateway.client';
import type { ChainReadStamp } from '@/chain-gateway/chain-gateway.types';
import { competitionAnonymityService } from '@/competitions/competition-anonymity';
import type {
  Competition,
  CompetitionEntry
} from '@/competitions/competition.types';
import { COMPETITIONS_TABLE } from '@/constants';
import { identityChainMirrorDb } from '@/identity-chain-mirror/identity-chain-mirror.db';
import { CompetitionCapability } from '@/entities/ICompetition';
import type { RequestContext } from '@/request.context';
import { dbSupplier } from '@/sql-executor';
import { expectedChainNetwork } from '@/waves-chain-index/waves-chain-mapping';
import { wavesChainMirrorDb } from '@/waves-chain-mirror/waves-chain-mirror.db';
import { isWavesSwitchedOn } from '@/waves-freeze/waves-freeze';
import { assertWaveVisible } from '@/api/waves/wave-rep.handlers';
import { integer, validStamp, word } from '@/api/waves/wave-completed-display';
import {
  PendingCompetition,
  sameHead,
  verifiedRankings
} from '@/api/waves/wave-pending-entries-scores';

import { DecisionDisplayObservation } from './decision-display-observation';

type RecordValue = Record<string, unknown>;

export type VoteCompetition = Pick<
  Competition,
  | 'chain_id'
  | 'id'
  | 'wave_id'
  | 'lifecycle'
  | 'config_version'
  | 'capabilities'
>;

export type VoteScope = {
  decision: string;
  entry: string;
  read: ChainReadStamp;
  deadline: number;
  remainingMs: () => number;
};

export type DisplayVote = { voter_id: string; vote: number };
export type VoteSnapshot = {
  scope: VoteScope;
  votes: DisplayVote[];
  profiles: ReadonlyMap<string, string>;
  rating: number;
  total: number;
};

const PAGE = 500;
const DEADLINE_MS = 1800;

// Reject unsupported entries before even the cached head/readiness probe.
// Check the same inputs again after readiness before reading vote data.
function displayCandidate(
  c: VoteCompetition,
  entry: CompetitionEntry,
  ctx: RequestContext,
  observation: DecisionDisplayObservation
) {
  observation.stage = 'network';
  const network = expectedChainNetwork();
  if (!word(network)) return null;
  observation.stage = 'candidate';
  const decision = c.chain_id;
  if (
    !word(decision) ||
    !isWavesSwitchedOn() ||
    ctx.connection ||
    entry.status !== 'ACTIVE' ||
    entry.won_at !== null ||
    c.id !== entry.competition_id ||
    c.wave_id !== entry.wave_id ||
    c.lifecycle !== 'PUBLISHED' ||
    c.config_version !== entry.config_version ||
    c.capabilities.includes(CompetitionCapability.MAIN_STAGE)
  )
    return null;
  return { network, decision };
}

async function eligible(
  c: VoteCompetition,
  entry: CompetitionEntry,
  ctx: RequestContext,
  deadline: number,
  remainingMs: () => number,
  observation: DecisionDisplayObservation
) {
  const candidate = displayCandidate(c, entry, ctx, observation);
  if (!candidate) return null;
  const { network, decision } = candidate;
  observation.stage = 'mapping';
  const [waves, entries, hidden, rows] = await Promise.all([
    chainIdResolver.toChainIds('wave', [entry.wave_id], ctx),
    chainIdResolver.toChainIds('entry', [entry.drop_id], ctx),
    competitionAnonymityService.hiddenDropIds([entry.drop_id], ctx),
    dbSupplier().execute<PendingCompetition>(
      `select id, chain_id, config_version, type, execution_mode, legacy_wave_id,
        participation_config, voting_config, decision_config, presentation_config
        from ${COMPETITIONS_TABLE}
       where id=:id and wave_id=:wave and lifecycle='PUBLISHED'`,
      { id: c.id, wave: c.wave_id }
    )
  ]);
  const wave = waves.get(entry.wave_id);
  const id = entries.get(entry.drop_id);
  if (
    !word(wave) ||
    !word(id) ||
    hidden.has(entry.drop_id) ||
    rows.length !== 1 ||
    rows[0].chain_id !== decision ||
    rows[0].config_version !== c.config_version ||
    Date.now() >= deadline
  )
    return null;

  observation.stage = 'entry';
  const live = await gateway.read<RecordValue>(
    '/v1/entries/' + id,
    {},
    { at: 'head', network }
  );
  if (
    !live ||
    live.next ||
    !validStamp(live.read, network) ||
    ('stale' in live.read && live.read.stale !== false) ||
    live.data.origin !== 'native' ||
    live.data.entryId !== id ||
    live.data.decisionId !== decision ||
    live.data.status !== 'active' ||
    !word(live.data.author)
  )
    return null;
  remainingMs();
  observation.stage = 'author';
  const author = await mapVoters([live.data.author]);
  if (author.get(live.data.author) !== entry.submitter_id) return null;
  // The wave and decision must both independently match the entry stamp.
  remainingMs();
  observation.stage = 'ranking';
  const allowed = await verifiedRankings(
    new Map([[decision, rows[0]]]),
    wave,
    live.read,
    deadline,
    (stage) => {
      observation.stage = stage;
    }
  );
  if (!allowed.has(decision)) return null;
  observation.stage = 'score';
  const total = integer(live.data.total);
  const rating = integer(live.data.score);
  if (total === null || rating === null) return null;
  return {
    scope: { entry: id, decision, read: live.read, deadline, remainingMs },
    rating,
    total
  };
}

async function current(scope: VoteScope) {
  const values = new Map<string, number>();
  let after: string | undefined;
  for (let i = 0; i < 4 && Date.now() < scope.deadline; i++) {
    scope.remainingMs();
    const page = await gateway.read<RecordValue[]>(
      '/v1/entries/' + scope.entry + '/votes',
      { after, limit: PAGE },
      { at: 'head', network: scope.read.network }
    );
    if (
      !page ||
      !sameHead(scope.read, page.read) ||
      !Array.isArray(page.data) ||
      page.data.length > PAGE
    )
      return null;
    for (const row of page.data) {
      const vote = integer(row.value);
      const height = integer(row.updatedHeight);
      if (
        !word(row.voter) ||
        row.entryId !== scope.entry ||
        row.decisionId !== scope.decision ||
        values.has(row.voter) ||
        vote === null ||
        height === null ||
        height < 0 ||
        height > scope.read.height
      )
        return null;
      values.set(row.voter, vote);
    }
    if (page.next === null || page.next === undefined) return values;
    if (!page.next || page.next === after) return null;
    after = page.next;
  }
  return null;
}

// The account link comes from finalized mappings only. Never use a wallet,
// signer or caller-provided profile as a substitute for the vote principal.
export async function mapVoters(principals: string[]) {
  const distinct = Array.from(new Set(principals));
  const profiles = await wavesChainMirrorDb.profilesOfPrincipals(distinct);
  if (
    distinct.some((principal) => !profiles.get(principal)) ||
    new Set(profiles.values()).size !== distinct.length
  )
    throw new Error('Unresolved vote identity');
  return profiles;
}

async function snapshot(
  c: VoteCompetition,
  entry: CompetitionEntry,
  ctx: RequestContext,
  deadline: number,
  remainingMs: () => number,
  observation: DecisionDisplayObservation
): Promise<VoteSnapshot | null> {
  const info = await eligible(
    c,
    entry,
    ctx,
    deadline,
    remainingMs,
    observation
  );
  if (!info || Date.now() >= deadline) return null;
  remainingMs();
  observation.stage = 'ballots';
  const values = await current(info.scope);
  if (!values || Date.now() >= deadline) return null;
  remainingMs();
  observation.stage = 'profiles';
  const [profiles, head] = await Promise.all([
    mapVoters(Array.from(values.keys())),
    gateway.getHead()
  ]);
  observation.stage = 'height';
  if (
    !head.ready ||
    head.network !== info.scope.read.network ||
    head.headHeight !== info.scope.read.height ||
    head.finalizedHeight > info.scope.read.finalizedHeight
  )
    return null;
  const votes = Array.from(values, ([voter, vote]) => ({
    voter_id: profiles.get(voter)!,
    vote
  })).filter((v) => v.vote !== 0);
  observation.stage = 'sum';
  const sum = votes.reduce((n, v) => n + BigInt(v.vote), BigInt(0));
  if (sum !== BigInt(info.total)) return null;
  return { ...info, votes, profiles };
}

/** Display only, from one complete, authorized branch per request. */
export async function completedVotes<T>(
  c: VoteCompetition,
  entry: CompetitionEntry,
  ctx: RequestContext,
  project: (value: VoteSnapshot) => Promise<T>,
  observation = new DecisionDisplayObservation()
): Promise<T | null> {
  const deadline = Date.now() + DEADLINE_MS;
  // An in-flight read may settle late. Close the request budget on every exit
  // so no continuation starts another I/O operation after fallback.
  let closed = false;
  const remainingMs = () => {
    const ms = deadline - Date.now();
    if (closed || ms <= 0 || ms > DEADLINE_MS)
      throw new Error('Vote display deadline');
    return ms;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const candidate = displayCandidate(c, entry, ctx, observation);
    if (!candidate) return null;
    observation.stage = 'wave';
    return await Promise.race([
      assertWaveVisible(entry.wave_id, ctx).then(async (site) => {
        if (
          site.id !== entry.wave_id ||
          site.is_direct_message !== false ||
          site.parent_wave_id !== null ||
          site.visibility_group_id !== null
        )
          return null;
        remainingMs();
        observation.stage = 'head';
        const head = await gateway.getHead();
        if (!head.ready || head.network !== candidate.network) return null;
        remainingMs();
        observation.stage = 'identity';
        const base = await identityChainMirrorDb.getState();
        if (
          !base?.chain_id ||
          base.chain_id !== candidate.network ||
          base.events_rebuild_height !== null ||
          base.next_height === null ||
          base.sync_phase !== null ||
          Date.now() >= deadline
        )
          return null;
        remainingMs();
        const value = await snapshot(
          c,
          entry,
          ctx,
          deadline,
          remainingMs,
          observation
        );
        if (!value || Date.now() >= deadline) return null;
        remainingMs();
        const result = await project(value);
        remainingMs();
        observation.stage = 'identity_end';
        const end = await identityChainMirrorDb.getState();
        if (
          result === null ||
          end?.chain_id !== base.chain_id ||
          end.events_rebuild_height !== null ||
          end.next_height !== base.next_height ||
          end.sync_phase !== null
        )
          return null;
        // Status can be cached and has no root. Confirm the branch again
        // after the last history, identity and cursor reads, inside the budget.
        remainingMs();
        observation.stage = 'branch';
        const finalEntry = await gateway.read<RecordValue>(
          '/v1/entries/' + value.scope.entry,
          {},
          { at: 'head', network: value.scope.read.network }
        );
        return Date.now() < deadline &&
          finalEntry &&
          !finalEntry.next &&
          finalEntry.data.entryId === value.scope.entry &&
          finalEntry.data.decisionId === value.scope.decision &&
          finalEntry.data.status === 'active' &&
          sameHead(value.scope.read, finalEntry.read)
          ? result
          : null;
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), DEADLINE_MS);
      })
    ]);
  } catch {
    return null;
  } finally {
    closed = true;
    if (Date.now() >= deadline) observation.stage = 'deadline';
    clearTimeout(timer);
  }
}
