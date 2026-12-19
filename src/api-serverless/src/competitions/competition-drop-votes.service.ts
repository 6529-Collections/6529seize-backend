import { loggerContext } from '@/logger-context';
import { voteViewer } from './completed-vote-viewer';
import { completedLogs } from './completed-entry-vote-history';
import {
  completedVotes,
  DisplayVote,
  VoteCompetition,
  VoteSnapshot
} from './completed-entry-votes';
import { competitionDropVotesDb } from '@/competitions/competition-drop-votes.db';
import {
  Competition,
  CompetitionEntry
} from '@/competitions/competition.types';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { ApiCompetitionDropVoteSummary } from '@/api/generated/models/ApiCompetitionDropVoteSummary';
import { ApiDropVotersPage } from '@/api/generated/models/ApiDropVotersPage';
import { ApiDropVoteEditLog } from '@/api/generated/models/ApiDropVoteEditLog';
import { competitionEntryService } from './competition-entry.service';
import { RequestContext } from '@/request.context';
import { DropEntity } from '@/entities/IDrop';
import { NotFoundException } from '@/exceptions';
import { withoutLegacyCompetitionGetFacade } from '@/competitions/legacy-competition-get-facade';

export async function competitionDropVoteSummary(
  competition: Pick<Competition, 'decisions'>,
  entry: CompetitionEntry,
  ctx: RequestContext
): Promise<ApiCompetitionDropVoteSummary> {
  const [totals, score, voters] = await Promise.all([
    competitionDropVotesDb.totals(
      entry,
      ctx.authenticationContext?.getActingAsId() ?? null,
      ctx
    ),
    competitionDropVotesDb.score(entry, ctx),
    competitionDropVotesDb.voters(entry, 0, 5, 'DESC', ctx)
  ]);
  const profiles = await identityFetcher.getOverviewsByIds(
    voters.map((voter) => voter.voter_id),
    ctx
  );
  const rating =
    entry.status === 'WINNER' || (competition.decisions.time_lock_ms ?? 0) > 0
      ? (score?.rating ?? 0)
      : totals.total;
  const prediction =
    entry.status !== 'WINNER' && (competition.decisions.time_lock_ms ?? 0) > 0
      ? (score?.decision_rating ?? rating)
      : rating;
  return {
    rating,
    over_threshold_since_ms: score?.over_threshold_since ?? null,
    realtime_rating: totals.total,
    rating_prediction: prediction,
    raters_count: totals.count,
    voters_count_available: totals.voters_count_available,
    user_vote: totals.user_vote,
    rank: score?.rank ?? entry.rank,
    top_raters: voters
      .filter((voter) => profiles[voter.voter_id])
      .map((voter) => ({
        profile: profiles[voter.voter_id],
        rating: Number(voter.vote)
      }))
  };
}
function orderedVotes(votes: DisplayVote[], direction: string) {
  const sign = direction === 'ASC' ? 1 : -1;
  return [...votes].sort(
    (a, b) =>
      sign * (Math.abs(a.vote) - Math.abs(b.vote)) ||
      a.voter_id.localeCompare(b.voter_id, 'en')
  );
}

export async function completedSummary(
  competition: VoteCompetition,
  entry: CompetitionEntry,
  ctx: RequestContext,
  base: ApiCompetitionDropVoteSummary
) {
  return completedVotes<ApiCompetitionDropVoteSummary | null>(
    competition,
    entry,
    ctx,
    async (snapshot) => {
      const top = orderedVotes(snapshot.votes, 'DESC').slice(0, 5);
      const [profiles, viewer] = await Promise.all([
        identityFetcher.getOverviewsByIds(
          top.map((v) => v.voter_id),
          ctx
        ),
        voteViewer(ctx, snapshot.scope.remainingMs)
      ]);
      const ownVote = viewer
        ? snapshot.votes.find((v) => v.voter_id === viewer.voter)
        : undefined;
      const matched =
        viewer &&
        (!ownVote || snapshot.profiles.get(viewer.principal) === viewer.voter);
      if (top.some((v) => !profiles[v.voter_id])) return null;
      return {
        ...base,
        rating: snapshot.rating,
        realtime_rating: snapshot.total,
        rating_prediction: snapshot.rating,
        raters_count: snapshot.votes.length,
        ...(matched ? { completed_user_vote: ownVote?.vote ?? 0 } : {}),
        top_raters: top.map((v) => ({
          profile: profiles[v.voter_id],
          rating: v.vote
        }))
      };
    }
  );
}

async function visibleContext(drop: DropEntity, ctx: RequestContext) {
  const { entry, competition } = await withoutLegacyCompetitionGetFacade(() =>
    competitionEntryService.getDropContext(drop.wave_id, drop.id, ctx)
  );
  if (!entry || !competition)
    throw new NotFoundException('Decision entry not found');
  return { entry, competition };
}
// Keep the provenance attached to its exact result until every cursor check
// succeeds. A late projection can never mutate the response headers.
async function votePage<T>(
  competition: VoteCompetition,
  entry: CompetitionEntry,
  ctx: RequestContext,
  project: (snapshot: VoteSnapshot) => Promise<T | null>
) {
  const live = await completedVotes(
    competition,
    entry,
    ctx,
    async (snapshot) => {
      const page = await project(snapshot);
      return page === null ? null : { page, read: snapshot.scope.read };
    }
  );
  loggerContext.setWaveDisplay(live ? 'completed' : 'finalized');
  if (!live) return null;
  const { network, height, root } = live.read;
  loggerContext.setVoteStamp(`${network}:${height}:${root}`);
  return live.page;
}
export async function competitionDropVoters(
  drop: DropEntity,
  params: { page: number; page_size: number; sort_direction: string },
  ctx: RequestContext
): Promise<ApiDropVotersPage> {
  const { entry, competition } = await visibleContext(drop, ctx);
  const live = await votePage<ApiDropVotersPage>(
    competition,
    entry,
    ctx,
    async ({ votes }) => {
      const offset = (params.page - 1) * params.page_size;
      const page = orderedVotes(votes, params.sort_direction).slice(
        offset,
        offset + params.page_size
      );
      const profiles = await identityFetcher.getApiIdentityOverviewsByIds(
        page.map((v) => v.voter_id),
        ctx
      );
      if (page.some((v) => !profiles[v.voter_id])) return null;
      return {
        page: params.page,
        count: votes.length,
        next: votes.length > offset + params.page_size,
        data: page.map((v) => ({ voter: profiles[v.voter_id], vote: v.vote }))
      };
    }
  );
  if (live) return live;
  const [rows, totals] = await Promise.all([
    competitionDropVotesDb.voters(
      entry,
      (params.page - 1) * params.page_size,
      params.page_size,
      params.sort_direction,
      ctx
    ),
    competitionDropVotesDb.totals(entry, null, ctx)
  ]);
  const profiles = await identityFetcher.getApiIdentityOverviewsByIds(
    rows.map((row) => row.voter_id),
    ctx
  );
  return {
    page: params.page,
    count: totals.count,
    next: totals.count > params.page * params.page_size,
    data: rows.map((row) => ({
      voter: profiles[row.voter_id],
      vote: Number(row.vote)
    }))
  };
}
export async function competitionDropVoteLogs(
  drop: DropEntity,
  params: { offset: number; limit: number; sort_direction: string },
  ctx: RequestContext
): Promise<ApiDropVoteEditLog[]> {
  const { entry, competition } = await visibleContext(drop, ctx);
  const live = await votePage<ApiDropVoteEditLog[]>(
    competition,
    entry,
    ctx,
    async (snapshot) => {
      const changes = await completedLogs(entry, snapshot, params, ctx);
      if (!changes) return null;
      snapshot.scope.remainingMs();
      const people = await identityFetcher.getApiIdentityOverviewsByIds(
        changes.map((row) => row.voter_profile_id),
        ctx
      );
      if (changes.some((row) => !people[row.voter_profile_id])) return null;
      return changes.map((row) => ({
        id: row.id,
        old_vote: Number(row.old_vote),
        new_vote: Number(row.new_vote),
        created_at: Number(row.created_at),
        voter: people[row.voter_profile_id]
      }));
    }
  );
  if (live) return live;
  const rows = await competitionDropVotesDb.logs(
    entry,
    params.offset,
    params.limit,
    params.sort_direction,
    ctx
  );
  const profiles = await identityFetcher.getApiIdentityOverviewsByIds(
    rows.map((row) => row.voter_profile_id),
    ctx
  );
  return rows.map((row) => ({
    id: row.id,
    old_vote: Number(row.old_vote),
    new_vote: Number(row.new_vote),
    created_at: Number(row.created_at),
    voter: profiles[row.voter_profile_id]
  }));
}

export async function competitionDropVoteDistribution(
  drop: DropEntity,
  ctx: RequestContext
) {
  const { entry, competition } = await visibleContext(drop, ctx);
  if (competition.type !== 'RANK' || entry.status !== 'ACTIVE') return [];
  const live = await completedVotes<Awaited<
    ReturnType<typeof competitionDropVotesDb.distribution>
  > | null>(competition, entry, ctx, async ({ votes }) => {
    const ordered = orderedVotes(votes, 'DESC');
    const positive = ordered.filter((v) => v.vote > 0);
    const negative = ordered.filter((v) => v.vote < 0);
    const positiveTotal = positive.reduce((n, v) => n + v.vote, 0);
    const negativeTotal = -negative.reduce((n, v) => n + v.vote, 0);
    if (!Number.isSafeInteger(positiveTotal + negativeTotal)) return null;
    return orderedVotes(
      [...positive.slice(0, 3), ...negative.slice(0, 3)],
      'DESC'
    ).map((v) => ({
      ...v,
      drop_id: entry.drop_id,
      positive_total: positiveTotal,
      negative_total: -negativeTotal
    }));
  });
  loggerContext.setWaveDisplay(live ? 'completed' : 'finalized');
  return live ?? competitionDropVotesDb.distribution(entry, ctx);
}

export async function competitionDropVotersCsv(
  drop: DropEntity,
  ctx: RequestContext
) {
  const { entry } = await visibleContext(drop, ctx);
  const rows = await competitionDropVotesDb.allVoters(entry, ctx);
  const profiles = rows.length
    ? await identityFetcher.getApiIdentityOverviewsByIds(
        rows.map((row) => row.voter_id),
        ctx
      )
    : {};
  return rows.map((row) => {
    const voter = profiles[row.voter_id];
    return {
      handle: voter?.handle ?? '',
      level: voter?.level ?? 0,
      primary_address: voter?.primary_address ?? '',
      vote: Number(row.vote)
    };
  });
}
