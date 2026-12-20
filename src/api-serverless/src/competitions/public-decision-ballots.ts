import { createHash } from 'node:crypto';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { identityReadsGatewayClient } from '@/chain-gateway/chain-gateway.client';
import { competitionRepository } from '@/competitions/competition.repository';
import { competitionAnonymityService } from '@/competitions/competition-anonymity';
import { competitionEntryVisibleSql } from '@/competitions/competition-entry-visibility';
import type { CompetitionEntry } from '@/competitions/competition.types';
import type { VoteHistoryTail } from '@/competitions/competition-vote-activity.repository';
import {
  CHAIN_VOTES_TABLE,
  COMPETITION_VOTES_TABLE,
  COMPETITION_ENTRIES_TABLE
} from '@/constants';
import { chunkSqlInListValues } from '@/db/sql-in-list-chunks';
import { CompetitionEntryStatus } from '@/entities/ICompetition';
import { identityChainMirrorDb } from '@/identity-chain-mirror/identity-chain-mirror.db';
import { loggerContext } from '@/logger-context';
import type { RequestContext } from '@/request.context';
import { dbSupplier } from '@/sql-executor';
import { wavesChainIndexDb as index } from '@/waves-chain-index/waves-chain-index.db';
import { parseEventCursor } from '@/waves-chain-index/waves-chain-index.events';
import {
  wavesChainMirrorDb as mirror,
  type LoggedVote
} from '@/waves-chain-mirror/waves-chain-mirror.db';
import { isWavesSwitchedOn } from '@/waves-freeze/waves-freeze';
import { sameHead } from '@/api/waves/wave-pending-entries-scores';
import { word } from '@/api/waves/wave-completed-display';
import { DecisionDisplayObservation } from './decision-display-observation';
import { aboveIndex, ballotBoundary } from './completed-entry-vote-history';
import {
  completedVotes,
  mapVoters,
  type VoteScope,
  type VoteSnapshot,
  type VoteCompetition
} from './completed-entry-votes';
import {
  amount,
  check,
  checkAnchor,
  projectWeights,
  voteTotals,
  WINDOW,
  type Weight,
  type FinalWeight
} from './decision-tallies';

type LiveEntry = {
  entryId: string;
  decisionId: string;
  author: string;
  origin: string;
  status: string;
  total: string;
};

async function verifyDirectory(
  scope: VoteScope,
  entries: readonly CompetitionEntry[],
  ctx: RequestContext,
  observation: DecisionDisplayObservation
) {
  const drops = entries.map((e) => e.drop_id);
  scope.remainingMs();
  const [mapping, hidden, answer] = await Promise.all([
    chainIdResolver.toChainIds('entry', drops, ctx),
    competitionAnonymityService.hiddenDropIds(drops, ctx),
    identityReadsGatewayClient.read<LiveEntry[]>(
      '/v1/decisions/' + scope.decision + '/entries',
      { status: 'active', limit: WINDOW },
      { network: scope.read.network, at: 'head' }
    )
  ]);
  check(
    hidden.size === 0 &&
      answer &&
      answer.next == null &&
      sameHead(scope.read, answer.read) &&
      Array.isArray(answer.data) &&
      answer.data.length === entries.length
  );
  const site = new Map<string, CompetitionEntry>();
  for (const entry of entries) {
    const chain = mapping.get(entry.drop_id);
    check(word(chain) && !site.has(chain));
    site.set(chain, entry);
  }
  const totals = new Map<string, number>();
  for (const row of answer.data) {
    check(
      word(row.author) &&
        row.origin === 'native' &&
        row.decisionId === scope.decision &&
        row.status === 'active' &&
        site.has(row.entryId) &&
        !totals.has(row.entryId)
    );
    totals.set(row.entryId, amount(row.total));
  }
  scope.remainingMs();
  observation.stage = 'authors';
  const authors = await mapVoters(answer.data.map((e) => e.author));
  for (const row of answer.data)
    check(site.get(row.entryId)?.submitter_id === authors.get(row.author));
  return { site, totals };
}

async function checkpoint(
  scope: VoteScope,
  observation: DecisionDisplayObservation
) {
  observation.stage = 'checkpoint';
  scope.remainingMs();
  const [state, applied, accounts] = await Promise.all([
    index.loadState(),
    mirror.loadState(),
    identityChainMirrorDb.getState()
  ]);
  check(
    accounts?.chain_id === scope.read.network &&
      accounts.next_height !== null &&
      accounts.sync_phase === null &&
      accounts.events_rebuild_height === null
  );
  const boundary = ballotBoundary(state, scope, observation);
  check(boundary);
  const { from, eventsNext } = boundary;
  const cursor = parseEventCursor(applied.eventsCursor);
  const key = scope.decision;
  observation.stage = 'mirror';
  check(
    applied.network === scope.read.network &&
      applied.lastFullAt !== null &&
      !applied.fullRunning &&
      !applied.lastError &&
      applied.indexGeneration === state.generation &&
      !applied.retryIds.includes(key) &&
      !(key in applied.replayFrom) &&
      !(key in applied.voteTimeWaits) &&
      (!cursor ||
        (cursor.network === state.network && cursor.height < eventsNext))
  );
  return {
    from,
    state,
    eventsNext,
    after: applied.eventsCursor,
    position: [
      from,
      eventsNext,
      state.generation,
      state.trustFrom,
      applied.eventsCursor,
      applied.indexHeight,
      accounts.next_height,
      scope.read.finalizedHeight
    ].join('/')
  };
}

// Bound the entire decision, including ballots that did not change. This
// avoids per-entry gateway walks or guessing a voter's edits from net scores.
async function indexedWeights(scope: VoteScope, entries: string[]) {
  const weights: Weight[] = [];
  for (const ids of chunkSqlInListValues(entries)) {
    const budget = scope.remainingMs();
    // One overflow row across all chunks suffices to reject the snapshot.
    const rows = await dbSupplier().execute<Weight>(
      `select /*+ MAX_EXECUTION_TIME(${budget}) */ entry_id, voter, cast(value as char) as value, updated_height, generation
       from ${CHAIN_VOTES_TABLE}
       where decision_id=:decision and entry_id in (:ids) limit :remaining`,
      { decision: scope.decision, ids, remaining: WINDOW + 1 - weights.length }
    );
    weights.push(...rows);
    check(weights.length <= WINDOW);
  }
  return weights;
}

async function sourceRows(
  scope: VoteScope,
  competitionId: string,
  ids: string[]
) {
  const budget = scope.remainingMs();
  return Promise.all([
    indexedWeights(scope, ids),
    dbSupplier().execute<FinalWeight>(
      `select /*+ MAX_EXECUTION_TIME(${budget}) */ v.voter_profile_id,v.value,v.credit_spent
    from ${COMPETITION_VOTES_TABLE} v join ${COMPETITION_ENTRIES_TABLE} e
      on e.competition_id=v.competition_id and e.id=v.entry_id
    where v.competition_id=:competitionId and e.status='WINNER' and ${competitionEntryVisibleSql('e')} limit 501`,
      { competitionId }
    )
  ]);
}

function historyChanges(
  events: LoggedVote[],
  site: ReadonlyMap<string, CompetitionEntry>,
  profiles: ReadonlyMap<string, string>
) {
  return events.map((event) => {
    const { height, seq, origin } = event;
    const entry = event.entryId && site.get(event.entryId);
    const profile = event.actor && profiles.get(event.actor);
    check(entry && profile);
    const oldVote = amount(event.data.oldValue);
    const newVote = amount(event.data.newValue);
    const reason =
      origin === 'SCAN'
        ? 'chain_scan'
        : origin === 'AMBIGUOUS'
          ? 'chain_ambiguous'
          : undefined;
    return {
      height,
      seq,
      sequence: 'vote-' + height + '-' + seq,
      drop_id: entry.drop_id,
      submitter_id: entry.submitter_id,
      voter_profile_id: profile,
      previous_value: oldVote,
      value: newVote,
      occurred_at: event.blockTime,
      legacy_contents: JSON.stringify({
        oldVote,
        newVote,
        ...(reason ? { reason } : {})
      })
    };
  });
}

type View = { voters: ReturnType<typeof voteTotals>; tail: VoteHistoryTail };

async function decisionRead<T>(
  snapshot: VoteSnapshot,
  entries: readonly CompetitionEntry[],
  ctx: RequestContext,
  project: (view: View) => Promise<T>,
  observation: DecisionDisplayObservation
) {
  const { scope } = snapshot;
  const start = await checkpoint(scope, observation);
  const { state, from } = start;
  observation.stage = 'directory';
  const { site, totals } = await verifyDirectory(
    scope,
    entries,
    ctx,
    observation
  );
  scope.remainingMs();
  observation.stage = state.eventsNext === from ? 'sources' : 'sparse_sources';
  const [batch, branch, [weights, winners]] = await Promise.all([
    index.readEvents(start.after, WINDOW + 1),
    aboveIndex(scope, state, from, new Set(site.keys())),
    sourceRows(scope, entries[0].competition_id, Array.from(site.keys()))
  ]);
  observation.stage = 'window';
  check(
    batch.network === scope.read.network &&
      batch.appliedHeight === from - 1 &&
      batch.events.length <= WINDOW &&
      !batch.events.some(
        (e) => e.kind === 'GAP' || e.height >= start.eventsNext
      ) &&
      weights.length + winners.length <= WINDOW
  );
  const logged = batch.events.filter((e) => e.decisionId === scope.decision);
  observation.stage = 'weights';
  const ballots = projectWeights(
    totals,
    weights,
    logged,
    branch,
    from,
    state.trustFrom,
    state.generation
  );
  const events = [...logged, ...branch];
  const principals = new Set(weights.map((w) => w.voter));
  for (const event of events) {
    check(word(event.actor));
    principals.add(event.actor);
  }
  scope.remainingMs();
  observation.stage = 'principals';
  const profiles = await mapVoters(Array.from(principals));
  observation.stage = 'anchor';
  checkAnchor(ballots, snapshot, profiles);
  observation.stage = 'totals';
  const voters = voteTotals(ballots, profiles, winners);
  observation.stage = 'history';
  const tail: VoteHistoryTail = {
    network: scope.read.network,
    from,
    changes: historyChanges(events, site, profiles),
    included: []
  };
  scope.remainingMs();
  observation.stage = 'page';
  const page = await project({ voters, tail });
  const end = await checkpoint(scope, observation);
  observation.stage = 'boundary';
  check(start.position === end.position);
  const { network, height, root } = scope.read;
  // Include the public branch and materialization boundary, never the
  // requesting account. A cursor cannot confer access to another page.
  const digest = createHash('sha256')
    .update(JSON.stringify([scope.decision, start.position, tail.included]))
    .digest('hex');
  return { page, stamp: [network, height, root, digest].join(':') };
}

// The caller has already passed the normal wave/decision visibility checks.
// One selected entry anchors the existing completed reader's policy, identity,
// budget and final root checks. Never fan out to every entry's voter endpoint.
export async function publicDecisionPage<T>(
  resolve: () => Promise<VoteCompetition>,
  ctx: RequestContext,
  project: (view: View) => Promise<T>
): Promise<T | null> {
  const observation = new DecisionDisplayObservation();
  try {
    if (ctx.connection || !isWavesSwitchedOn()) return null;
    observation.stage = 'competition';
    const competition = await resolve();
    if (!word(competition.chain_id)) return null;
    observation.stage = 'entries';
    const { data, has_more } = await competitionRepository.listNativeEntries(
      competition.id,
      { offset: 0, limit: WINDOW, direction: 'ASC' },
      ctx,
      [CompetitionEntryStatus.ACTIVE]
    );
    if (
      has_more ||
      !data.length ||
      data.length > WINDOW ||
      data.some(
        (entry) =>
          entry.status !== CompetitionEntryStatus.ACTIVE ||
          entry.won_at !== null ||
          entry.config_version !== competition.config_version ||
          entry.wave_id !== competition.wave_id ||
          entry.competition_id !== competition.id
      )
    )
      return null;
    const result = await completedVotes(
      competition,
      data[0],
      ctx,
      (snapshot) => decisionRead(snapshot, data, ctx, project, observation),
      observation
    );
    if (!result) return null;
    loggerContext.setWaveDisplay('completed');
    loggerContext.setVoteStamp(result.stamp);
    observation.stage = 'completed';
    return result.page;
  } catch {
    return null;
  } finally {
    observation.finish();
  }
}
