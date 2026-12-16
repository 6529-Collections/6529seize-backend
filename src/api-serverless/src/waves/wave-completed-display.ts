import type { ApiCompetitionEntryContext } from '@/api/generated/models/ApiCompetitionEntryContext';
import type { ApiCompetitionEntryContextPage } from '@/api/generated/models/ApiCompetitionEntryContextPage';
import type { ApiDropCompetitionContext } from '@/api/generated/models/ApiDropCompetitionContext';
import type { ApiCompetitionEntry } from '@/api/generated/models/ApiCompetitionEntry';
import type { ApiCompetitionDropVoteSummary } from '@/api/generated/models/ApiCompetitionDropVoteSummary';
import { ApiCompetitionEntryStatus } from '@/api/generated/models/ApiCompetitionEntryStatus';
import { identityReadsGatewayClient } from '@/chain-gateway/chain-gateway.client';
import type { ChainReadStamp } from '@/chain-gateway/chain-gateway.types';
import { expectedChainNetwork } from '@/waves-chain-index/waves-chain-mapping';
import { isWavesSwitchedOn } from '@/waves-freeze/waves-freeze';
import { chainPollsOpen } from '@/waves-freeze/waves-chain-polls';
import { talliesOf, withChainTallies } from '@/api/drops/drop-polls.db';
import type { ApiDropV2 } from '@/api/generated/models/ApiDropV2';
import type { ApiDropPoll } from '@/api/generated/models/ApiDropPoll';
import type { ApiCompetitionLeaderboardPage } from '@/api/generated/models/ApiCompetitionLeaderboardPage';
import { ApiSubmissionDropStatus } from '@/api/generated/models/ApiSubmissionDropStatus';

type RecordValue = Record<string, unknown>;
export const word = (s: unknown): s is string =>
  typeof s === 'string' && /^0x[0-9a-f]{64}$/.test(s);
export function integer(v: unknown): number | null {
  const n = typeof v === 'string' && /^-?[0-9]+$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isSafeInteger(n) ? n : null;
}

function validStamp(s: ChainReadStamp, network: string): boolean {
  return (
    s.network === network &&
    s.at === 'head' &&
    s.height === s.headHeight &&
    Number.isSafeInteger(s.height) &&
    Number.isSafeInteger(s.finalizedHeight) &&
    s.height >= s.finalizedHeight &&
    s.finalizedHeight >= 0 &&
    word(s.root)
  );
}

/** One response, one canonical branch. No shared cache, cursors or writes.
 * If the head moves between constituent reads discard the whole overlay. */
class DisplayRead {
  private stamp?: ChainReadStamp;
  constructor(private readonly network: string) {}
  private readonly deadline = Date.now() + 1200;
  async get<T = RecordValue>(
    path: string,
    query: Record<string, number> = {}
  ): Promise<T> {
    const a = await this.page<T>(path, query);
    if (a.next) throw new Error('Incomplete object');
    return a.data;
  }
  async list<T>(path: string, limit: number): Promise<T[]> {
    const items: T[] = [];
    let after: string | undefined;
    for (let i = 0; i < 4; i++) {
      const a = await this.page<T[]>(
        path,
        after ? { limit, after } : { limit }
      );
      if (!Array.isArray(a.data) || a.data.length > limit)
        throw new Error('Malformed Wave page');
      items.push(...a.data);
      if (!a.next) return items;
      after = a.next;
    }
    throw new Error('Incomplete Wave list');
  }
  private async page<T>(path: string, query: Record<string, number | string>) {
    if (Date.now() > this.deadline) throw new Error('Wave display deadline');
    const a = await identityReadsGatewayClient.read<T>(path, query, {
      at: 'head',
      network: this.network
    });
    const head = await identityReadsGatewayClient.getHead();
    if (
      !a ||
      !head.ready ||
      head.network !== this.network ||
      a.read.finalizedHeight < head.finalizedHeight ||
      !validStamp(a.read, this.network) ||
      (this.stamp &&
        (a.read.height !== this.stamp.height ||
          a.read.root !== this.stamp.root))
    ) {
      throw new Error('Inconsistent Wave display read');
    }
    this.stamp = a.read;
    return a;
  }
}

export async function displayOnly<T>(
  fallback: T,
  project: (r: DisplayRead) => Promise<T>
): Promise<T> {
  const network = expectedChainNetwork();
  if (!word(network) || !isWavesSwitchedOn()) return fallback;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      project(new DisplayRead(network)),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), 1200);
      })
    ]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

type Score = { total: number; score: number };
async function board(
  r: DisplayRead,
  id: string,
  decision?: string | null
): Promise<Map<string, Score>> {
  const entry = await r.get('/v1/entries/' + id);
  const values = new Map<string, Score>();
  if (
    entry.entryId !== id ||
    entry.status !== 'active' ||
    (decision && decision !== entry.decisionId) ||
    !word(entry.decisionId)
  )
    return values;
  const page = await r.get(
    '/v1/decisions/' + entry.decisionId + '/leaderboard',
    { limit: 1024 }
  );
  if (page.decisionId !== entry.decisionId || !Array.isArray(page.rows))
    return values;
  for (const row of page.rows) {
    const total = integer(row.total),
      score = integer(row.score);
    if (
      !word(row.entryId) ||
      total === null ||
      score === null ||
      values.has(row.entryId)
    )
      throw new Error('Invalid Wave board');
    values.set(row.entryId, { total, score });
  }
  return values;
}

function pollDisplay(p: ApiDropPoll, current: RecordValue): ApiDropPoll {
  const tallies = talliesOf(current);
  if (
    current.pollId !== p.id ||
    current.closeTime !== p.closing_time ||
    current.optionCount !== p.options.length ||
    tallies?.length !== p.options.length ||
    p.options.some((o, i) => o.option_no !== i + 1)
  )
    return p;
  return { ...p, options: withChainTallies(p.options, tallies) };
}

async function pollTotals(r: DisplayRead, polls: ApiDropPoll[]) {
  const unique = Array.from(new Map(polls.map((p) => [p.id, p])).values());
  if (unique.length <= 3) {
    return new Map(
      await Promise.all(
        unique.map(
          async (p) => [p.id, await r.get('/v1/polls/' + p.id)] as const
        )
      )
    );
  }
  // One per-Wave walk instead of a request per drop. Mixed feeds retain
  // the site's rows for any other Wave. Only site-visible IDs are joined.
  const first = await r.get('/v1/polls/' + unique[0].id);
  if (first.pollId !== unique[0].id || !word(first.waveId))
    return new Map<string, RecordValue>();
  const rows = await r.list<RecordValue>(
    '/v1/waves/' + first.waveId + '/polls',
    100
  );
  const byId = new Map<string, RecordValue>();
  for (const row of rows) {
    if (
      row.waveId !== first.waveId ||
      !word(row.pollId) ||
      byId.has(row.pollId)
    )
      throw new Error('Unexpected Wave poll');
    byId.set(row.pollId, row);
  }
  return byId;
}

function visible(d: ApiDropV2) {
  return d.moderation?.can_view !== false && d.wave?.stays_on_site !== true;
}

function readableEntry(d: ApiDropV2) {
  return (
    visible(d) &&
    !d.author?.is_anonymous &&
    d.submission_context?.status === ApiSubmissionDropStatus.Active &&
    word(d.chain_id)
  );
}

function displayVoting(d: ApiDropV2, score: Score): ApiDropV2 {
  const submission = d.submission_context;
  if (submission?.status !== ApiSubmissionDropStatus.Active) return d;
  return {
    ...d,
    submission_context: {
      ...submission,
      voting: {
        ...submission.voting,
        total_votes_given: score.total,
        current_calculated_vote: score.score
      }
    }
  };
}
function withDisplay(
  d: ApiDropV2,
  scores: Map<string, Score>,
  polls: Map<string, RecordValue>
): ApiDropV2 {
  if (readableEntry(d) && d.chain_id) {
    const score = scores.get(d.chain_id);
    if (score) return displayVoting(d, score);
  }
  const poll = visible(d) && d.poll ? polls.get(d.poll.id) : undefined;
  return poll && d.poll ? { ...d, poll: pollDisplay(d.poll, poll) } : d;
}

/** Called only after site authorization, moderation, alias and anonymity mapping.
 * Keep voter identities, winner state, place, cursors and eligibility finalized. */
export function displayDrops(drops: ApiDropV2[]): Promise<ApiDropV2[]> {
  return displayOnly(drops, async (r) => {
    const id = drops.find(readableEntry)?.chain_id;
    // Bound fan-out on mixed feeds. Additional rows retain the durable totals.
    const polls = chainPollsOpen()
      ? drops.flatMap((d) =>
          visible(d) && word(d.poll?.id) && d.poll ? [d.poll] : []
        )
      : [];
    if (!id && !polls.length) return drops;
    const [scores, updated] = await Promise.all([
      id ? board(r, id) : new Map<string, Score>(),
      pollTotals(r, polls)
    ]);
    return drops.map((d) => withDisplay(d, scores, updated));
  });
}

function activeEntry(entry: ApiCompetitionEntry) {
  return (
    entry.status === ApiCompetitionEntryStatus.Active &&
    entry.won_at == null &&
    !entry.submitter?.is_anonymous &&
    word(entry.chain_id)
  );
}
function displaySummary(summary: ApiCompetitionDropVoteSummary, score: Score) {
  return { ...summary, rating: score.score, realtime_rating: score.total };
}
function eligibleCard({ entry, drop }: ApiCompetitionEntryContext) {
  if (!activeEntry(entry)) return false;
  return (
    !drop ||
    (drop.id === entry.drop_id &&
      visible(drop) &&
      !drop.author?.is_anonymous &&
      !drop.viewer_context?.drop_hidden &&
      !drop.viewer_context?.author_blocked &&
      drop.submission_context?.status !== ApiSubmissionDropStatus.Winner)
  );
}
function displayCard(
  card: ApiCompetitionEntryContext,
  score: Score | undefined
): ApiCompetitionEntryContext {
  if (!score || !eligibleCard(card)) return card;
  return {
    ...card,
    vote_summary: displaySummary(card.vote_summary, score),
    ...(card.drop ? { drop: displayVoting(card.drop, score) } : {})
  };
}

/** Entry-context refetches must use the same display fields as seeded leaderboard cards. */
export function displayEntryContexts(
  page: ApiCompetitionEntryContextPage
): Promise<ApiCompetitionEntryContextPage> {
  return displayOnly(page, async (r) => {
    if (page.competition.stays_on_site) return page;
    const id = page.data.find(eligibleCard)?.entry.chain_id;
    if (!id) return page;
    const values = await board(r, id, page.competition.chain_id);
    return {
      ...page,
      data: page.data.map((c) =>
        displayCard(c, values.get(c.entry.chain_id ?? ''))
      )
    };
  });
}

export function displayDropContext(
  context: ApiDropCompetitionContext
): Promise<ApiDropCompetitionContext> {
  return displayOnly(context, async (r) => {
    const { entry, competition, vote_summary } = context;
    if (
      !competition ||
      competition.stays_on_site ||
      !entry ||
      !activeEntry(entry) ||
      !vote_summary
    )
      return context;
    const live = await r.get('/v1/entries/' + entry.chain_id);
    if (
      live.entryId !== entry.chain_id ||
      live.status !== 'active' ||
      !word(live.decisionId) ||
      (competition.chain_id && competition.chain_id !== live.decisionId)
    )
      return context;
    const total = integer(live.total),
      score = integer(live.score);
    if (total === null || score === null) return context;
    return {
      ...context,
      vote_summary: displaySummary(vote_summary, { score, total })
    };
  });
}

export function displayLeaderboard(
  page: ApiCompetitionLeaderboardPage
): Promise<ApiCompetitionLeaderboardPage> {
  return displayOnly(page, async (r) => {
    const id = page.data.find((e) => word(e.chain_id))?.chain_id;
    if (!id) return page;
    const values = await board(r, id);
    // The site returns a sparse, potentially reordered set of authorized cards.
    const rows = new Map(page.data.map((e) => [e.entry_id, e]));
    const cards = page.cards?.map((card) => {
      const row = rows.get(card.entry.id);
      if (
        !row?.chain_id ||
        row.chain_id !== card.entry.chain_id ||
        row.drop_id !== card.entry.drop_id ||
        row.competition_id !== card.entry.competition_id
      )
        return card;
      return displayCard(card, values.get(row.chain_id));
    });
    return {
      ...page,
      ...(cards ? { cards } : {}),
      data: page.data.map((e) => {
        const live = e.chain_id ? values.get(e.chain_id) : undefined;
        return live
          ? { ...e, real_time_rating: live.total, rating: live.score }
          : e;
      })
    };
  });
}

export async function displayPage<T extends { data: ApiDropV2[] }>(
  page: T
): Promise<T> {
  const data = await displayDrops(page.data);
  return data === page.data ? page : { ...page, data };
}
export async function displayFeed<
  T extends { drops: ApiDropV2[]; root_drop?: ApiDropV2 }
>(page: T): Promise<T> {
  if (!page.root_drop) {
    const drops = await displayDrops(page.drops);
    return drops === page.drops ? page : { ...page, drops };
  }
  const original = [page.root_drop, ...page.drops];
  const updated = await displayDrops(original);
  if (updated === original) return page;
  const [root_drop, ...drops] = updated;
  return { ...page, root_drop, drops };
}
