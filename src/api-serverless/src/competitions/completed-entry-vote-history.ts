import { identityReadsGatewayClient as gateway } from '@/chain-gateway/chain-gateway.client';
import type { ChainFeedBlock } from '@/chain-gateway/chain-gateway.types';
import { competitionDropVotesDb } from '@/competitions/competition-drop-votes.db';
import type { CompetitionEntry } from '@/competitions/competition.types';
import type { RequestContext } from '@/request.context';
import {
  deriveEvents,
  eventLookups,
  EVENT_ONLY_FAMILIES,
  parseEventCursor
} from '@/waves-chain-index/waves-chain-index.events';
import {
  WavesChainIndexState,
  wavesChainIndexDb as index
} from '@/waves-chain-index/waves-chain-index.db';
import {
  LoggedVote,
  wavesChainMirrorDb as mirror
} from '@/waves-chain-mirror/waves-chain-mirror.db';
import { integer, word } from '@/api/waves/wave-completed-display';
import { sameHead } from '@/api/waves/wave-pending-entries-scores';
import { WAVES_FEED_FAMILIES } from '@/waves-chain-index/waves-chain-index.feed';
import type { DecisionDisplayObservation } from './decision-display-observation';
import { mapVoters, VoteScope, VoteSnapshot } from './completed-entry-votes';

const MAX_EVENTS = 500;
const FAMILIES = ['0x0601', '0x0603', '0x0607', '0x0611', '0x0612', '0x0617'];

// Leave capacity for the completed branch in the 1,000-block gateway read.
const MAX_QUIET_PREFIX = 950;

function positiveHeight(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value > 0;
}

// feedNext is the applied SQL boundary. The index advances eventsNext
// only for a nonempty batch. A trailing log is a candidate, never proof:
// aboveIndex must still certify every intervening height before projection.
export function ballotBoundary(
  state: WavesChainIndexState,
  scope: VoteScope,
  observation?: DecisionDisplayObservation
) {
  if (observation) observation.stage = 'index';
  if (
    state.network !== scope.read.network ||
    state.lastFullAt === null ||
    state.lastError ||
    state.fullPhase ||
    !(state.generation >= state.trustFrom) ||
    Date.now() >= scope.deadline
  )
    return null;
  if (observation) observation.stage = 'index_reread';
  if (state.voteRereads.entries.length || state.voteRereads.votes.length)
    return null;
  if (observation) observation.stage = 'index_cursor';
  const { eventsNext, feedNext } = state;
  if (
    state.feedPart !== 0 ||
    !positiveHeight(eventsNext) ||
    !positiveHeight(feedNext) ||
    feedNext < eventsNext ||
    feedNext > scope.read.finalizedHeight + 1
  )
    return null;
  if (observation) observation.stage = 'index_distance';
  if (feedNext - eventsNext > MAX_QUIET_PREFIX) return null;
  return { from: feedNext, eventsNext };
}

function validate(
  blocks: ChainFeedBlock[],
  scope: VoteScope,
  selected: ReadonlySet<string>
) {
  for (const block of blocks) {
    const keys = new Set<string>();
    for (const record of block.records) {
      if (keys.has(record.key)) throw new Error('Duplicate Wave change');
      keys.add(record.key);
      const family = record.family.toLowerCase();
      const key = record.keyFields;
      if (
        family === '0x0617' &&
        word(key?.entryId) &&
        selected.has(key.entryId)
      )
        throw new Error('Replaced entry');
      if (family !== '0x0607') continue;
      if (!word(key?.entryId)) throw new Error('Unknown vote target');
      if (!selected.has(key.entryId)) continue;
      if (
        !word(key.voter) ||
        key.decisionId !== scope.decision ||
        (record.value !== null &&
          (integer(record.valueFields?.value) === null ||
            integer(record.valueFields?.updatedHeight) === null))
      )
        throw new Error('Incomplete entry vote');
    }
  }
}

function requireStableEntries(
  blocks: ChainFeedBlock[],
  scope: VoteScope,
  targets: ReadonlySet<string>
) {
  for (const block of blocks) {
    for (const record of block.records) {
      const key = record.keyFields;
      const family = record.family.toLowerCase();
      if (
        family === '0x0607' &&
        (!word(key?.decisionId) || !word(key.entryId) || !word(key.voter))
      )
        throw new Error('Unidentified decision ballot');
      if (
        family === '0x0607' &&
        key?.decisionId === scope.decision &&
        record.value !== null
      ) {
        const height = integer(record.valueFields?.updatedHeight);
        if (height === null || height < 0 || height > block.height)
          throw new Error('Unverified vote height');
      }
      if (family === '0x0617' && !word(key?.entryId))
        throw new Error('Unidentified replacement');
      if (
        family === '0x0607' &&
        key?.decisionId === scope.decision &&
        (!word(key.entryId) || !targets.has(key.entryId))
      )
        throw new Error('Vote outside visible decision directory');
      if (
        family === '0x0603' &&
        record.valueFields?.decisionId === scope.decision &&
        (!word(key?.entryId) || !targets.has(key.entryId))
      )
        throw new Error('Changed decision membership');
    }
  }
}

function voteRecords(block: ChainFeedBlock) {
  return {
    ...block,
    records: block.records.filter((r) =>
      FAMILIES.includes(r.family.toLowerCase())
    )
  };
}

function certifyPrefix(
  pageBlocks: ChainFeedBlock[],
  start: number,
  from: number,
  ceiling: number
) {
  // The gateway attests the requested start, through, complete blocks,
  // finality and linked head. Filtered finalized heights with no matching
  // writes can be omitted. No write in *any* index family may be skipped.
  const blocks: ChainFeedBlock[] = [];
  let previous = start - 1;
  for (const block of pageBlocks) {
    if (
      !Number.isSafeInteger(block.height) ||
      block.height <= previous ||
      block.height > ceiling ||
      block.complete === false
    )
      throw new Error('Invalid vote feed order');
    previous = block.height;
    if (block.height < from) {
      if (
        block.complete !== true ||
        block.recordsFrom !== 0 ||
        block.records.length
      )
        throw new Error('Unlogged Wave change');
      continue;
    }
    // Keep the same event sequence as the normal vote feed.
    blocks.push(start < from ? voteRecords(block) : block);
  }
  return blocks;
}

// Reuse the finalized indexer's interpretation of moves, reductions and
// credit releases. The local overlay never writes a cursor or an event.
export async function aboveIndex(
  scope: VoteScope,
  state: WavesChainIndexState,
  from: number,
  selected?: ReadonlySet<string>
) {
  const start = state.eventsNext;
  if (!start || from !== state.feedNext || from < start)
    throw new Error('Unknown vote boundary');
  const trailing = start < from;
  const page = await gateway.getCompletedChanges(start, {
    network: scope.read.network,
    families: trailing
      ? [...WAVES_FEED_FAMILIES, ...EVENT_ONLY_FAMILIES]
      : FAMILIES
  });
  if (
    !page.head ||
    !sameHead(scope.read, page.read) ||
    page.read.finalizedHeight !== scope.read.finalizedHeight
  )
    throw new Error('Incomplete or moved Wave branch');
  scope.remainingMs();
  const blocks = certifyPrefix(
    [...page.blocks, ...page.head],
    start,
    from,
    scope.read.height
  );
  const targets = selected ?? new Set([scope.entry]);
  validate(blocks, scope, targets);
  if (selected) {
    requireStableEntries(blocks, scope, selected);
  }
  const keys = Array.from(eventLookups(blocks).votes.values()).filter(
    (v) => targets.has(v.entryId) && v.decisionId === scope.decision
  );
  if (keys.length > MAX_EVENTS) throw new Error('Vote display budget');
  if (!keys.length) return [];
  scope.remainingMs();
  const [objects, votes] = await Promise.all([
    index.eventObjects({
      entries: Array.from(targets),
      decisions: [scope.decision]
    }),
    index.eventVotes(keys)
  ]);
  if (
    Array.from(targets).some(
      (key) => objects.entries.get(key)?.decisionId !== scope.decision
    )
  )
    throw new Error('Unrecognized entry version');
  const { events } = deriveEvents(
    blocks,
    from,
    { ...objects, votes, ballots: new Map() },
    {
      complete: true,
      generation: state.generation,
      trustFrom: state.trustFrom,
      covers: () => true
    },
    { scan: state.scanState, unknownVotes: new Set() }
  );
  return events.filter(
    (event) =>
      event.kind === 'VOTE' &&
      event.entryId !== null &&
      targets.has(event.entryId) &&
      event.decisionId === scope.decision
  );
}

function change(event: LoggedVote) {
  const old = integer(event.data.oldValue);
  const value = integer(event.data.newValue);
  if (
    !word(event.actor) ||
    !Number.isSafeInteger(event.blockTime) ||
    event.blockTime <= 0 ||
    integer(event.data.entryTotalAfter) === null ||
    value === null ||
    old === null ||
    old === value
  )
    throw new Error('Unknown vote change');
  return {
    height: event.height,
    seq: event.seq,
    created_at: event.blockTime,
    voter: event.actor,
    old_vote: old,
    new_vote: value
  };
}

async function logRows(events: LoggedVote[], snapshot: VoteSnapshot) {
  const changes = events.filter((e) => e.origin !== 'RELEASE').map(change);
  if (changes.length > MAX_EVENTS) throw new Error('Vote display budget');
  snapshot.scope.remainingMs();
  const profiles = await mapVoters(changes.map((e) => e.voter));
  const after = new Map(snapshot.votes.map((v) => [v.voter_id, v.vote]));
  // Check continuity back from the same-root vote list, including withdrawals.
  return changes.reverse().map((e) => {
    const voter = profiles.get(e.voter)!;
    if ((after.get(voter) ?? 0) !== e.new_vote)
      throw new Error('Inconsistent vote history');
    after.set(voter, e.old_vote);
    return {
      height: e.height,
      seq: e.seq,
      voter_profile_id: voter,
      created_at: e.created_at,
      old_vote: e.old_vote,
      new_vote: e.new_vote
    };
  });
}

export async function completedLogs(
  entry: CompetitionEntry,
  snapshot: VoteSnapshot,
  params: { offset: number; limit: number; sort_direction: string },
  ctx: RequestContext
) {
  const { scope } = snapshot;
  const [state, applied] = await Promise.all([
    index.loadState(),
    mirror.loadState()
  ]);
  const boundary = ballotBoundary(state, scope);
  if (
    !boundary ||
    applied.network !== scope.read.network ||
    applied.fullRunning ||
    applied.lastError ||
    applied.indexGeneration !== state.generation ||
    applied.retryIds.includes(scope.decision) ||
    scope.decision in applied.replayFrom ||
    scope.decision in applied.voteTimeWaits
  )
    return null;
  const cursor = parseEventCursor(applied.eventsCursor);
  const { from, eventsNext } = boundary;
  if (
    cursor &&
    (cursor.network !== scope.read.network || cursor.height >= eventsNext)
  )
    return null;
  scope.remainingMs();
  const [indexed, recent] = await Promise.all([
    mirror.decisionVoteEvents(
      scope.decision,
      [scope.entry],
      cursor,
      { height: eventsNext, seq: -1 },
      MAX_EVENTS + 1
    ),
    aboveIndex(scope, state, from)
  ]);
  if (indexed.length > MAX_EVENTS) return null;
  const changes = await logRows([...indexed, ...recent], snapshot);
  if (Date.now() >= scope.deadline) return null;
  const rows = await competitionDropVotesDb.logs(
    entry,
    params.offset,
    params.limit,
    params.sort_direction,
    ctx,
    {
      changes,
      from,
      network: scope.read.network,
      timeoutMs: scope.remainingMs()
    }
  );
  scope.remainingMs();
  const end = await index.loadState();
  return ballotBoundary(end, scope)?.from === from &&
    end.eventsNext === eventsNext &&
    end.trustFrom === state.trustFrom &&
    end.generation === state.generation
    ? rows
    : null;
}
