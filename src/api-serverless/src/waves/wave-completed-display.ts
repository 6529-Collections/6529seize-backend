import { loggerContext } from '@/logger-context';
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

export function validStamp(s: ChainReadStamp, network: string): boolean {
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
  get hasRead(): boolean {
    return this.stamp !== undefined;
  }

  // Bound bulk pages and both mixed-feed lanes together. Fall back to the
  // entire original page on exhaustion rather than splicing partial scores.
  private pagesLeft = 16;
  constructor(private readonly network: string) {}
  private readonly deadline = Date.now() + 1200;
  requireBudget(count: number): void {
    if (Date.now() >= this.deadline) throw new Error('Wave display deadline');
    if (count > this.pagesLeft) throw new Error('Wave display page budget');
  }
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
    this.requireBudget(1);
    this.pagesLeft--;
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  let source: 'completed' | 'finalized' = 'finalized';
  try {
    const network = expectedChainNetwork();
    if (!word(network) || !isWavesSwitchedOn()) return fallback;
    const reader = new DisplayRead(network);
    const value = await Promise.race([
      project(reader),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Wave display timeout')),
          1200
        );
      })
    ]);
    if (reader.hasRead) source = 'completed';
    return value;
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
    // Mark only the winning path. A late gateway response cannot change this.
    loggerContext.setWaveDisplay(source);
  }
}

type Score = { total: number; score: number };
/** The first bulk read commonly covers the page. For mixed feeds and
 * entries below the leaderboard window, read only the remaining authorized
 * IDs. Each lane has two concurrent requests under the same root and deadline. */
async function fillMissing<T>(
  ids: readonly string[],
  values: Map<string, T>,
  read: (id: string) => Promise<T>
) {
  const missing = Array.from(new Set(ids.filter((id) => !values.has(id))));
  for (let i = 0; i < missing.length; i += 2) {
    await Promise.all(
      missing.slice(i, i + 2).map(async (id) => {
        values.set(id, await read(id));
      })
    );
  }
  return values;
}
async function activeDecisionEntry(
  r: DisplayRead,
  id: string,
  decision?: string | null
) {
  const live = await r.get('/v1/entries/' + id);
  if (
    live.entryId !== id ||
    live.status !== 'active' ||
    !word(live.decisionId) ||
    (decision != null && decision !== live.decisionId)
  )
    throw new Error('Unexpected Wave entry');
  return live;
}
async function entryScore(
  r: DisplayRead,
  id: string,
  decision?: string | null
): Promise<Score> {
  const live = await activeDecisionEntry(r, id, decision);
  return checkedScore(live);
}
function checkedScore(live: RecordValue): Score {
  const total = integer(live.total),
    score = integer(live.score);
  if (total === null || score === null) throw new Error('Invalid live entry');
  return { score, total };
}
async function scoresFor(
  r: DisplayRead,
  ids: readonly string[],
  decision?: string | null
) {
  const values = ids.length
    ? await board(r, ids[0], decision)
    : new Map<string, Score>();
  return fillMissing(ids, values, (id) => entryScore(r, id, decision));
}
async function board(
  r: DisplayRead,
  id: string,
  decision?: string | null
): Promise<Map<string, Score>> {
  const entry = await activeDecisionEntry(r, id, decision);
  return decisionBoard(r, entry.decisionId as string);
}
async function decisionBoard(r: DisplayRead, decisionId: string) {
  const values = new Map<string, Score>();
  const page = await r.get('/v1/decisions/' + decisionId + '/leaderboard', {
    limit: 1024
  });
  if (page.decisionId !== decisionId || !Array.isArray(page.rows))
    throw new Error('Unexpected Wave board');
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
    throw new Error('Inconsistent Wave poll totals');
  return { ...p, options: withChainTallies(p.options, tallies) };
}

async function pollTotals(r: DisplayRead, polls: ApiDropPoll[]) {
  const ids = Array.from(new Set(polls.map((p) => p.id)));
  const read = async (id: string) => {
    const row = await r.get('/v1/polls/' + id);
    if (row.pollId !== id) throw new Error('Unexpected poll ID');
    return row;
  };
  if (ids.length <= 3)
    return fillMissing(ids, new Map<string, RecordValue>(), read);
  const first = await read(ids[0]);
  if (!word(first.waveId)) throw new Error('Unexpected poll Wave');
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
  return fillMissing(ids, byId, read);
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
  const score =
    readableEntry(d) && d.chain_id ? scores.get(d.chain_id) : undefined;
  const updated = score ? displayVoting(d, score) : d;
  const poll = visible(d) && d.poll ? polls.get(d.poll.id) : undefined;
  return poll && d.poll
    ? { ...updated, poll: pollDisplay(d.poll, poll) }
    : updated;
}

/** Called only after site authorization, moderation, alias and anonymity mapping.
 * Keep voter identities, winner state, place, cursors and eligibility finalized. */
export function displayDrops(drops: ApiDropV2[]): Promise<ApiDropV2[]> {
  return displayOnly(drops, async (r) => {
    const ids = drops.flatMap((d) =>
      readableEntry(d) && d.chain_id ? [d.chain_id] : []
    );
    const polls = chainPollsOpen()
      ? drops.flatMap((d) =>
          visible(d) && word(d.poll?.id) && d.poll ? [d.poll] : []
        )
      : [];
    if (!ids.length && !polls.length) return drops;
    const [scores, updated] = await Promise.all([
      scoresFor(r, ids),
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
    const ids = page.data.flatMap((c) =>
      eligibleCard(c) && c.entry.chain_id ? [c.entry.chain_id] : []
    );
    if (!ids.length) return page;
    const values = await scoresFor(r, ids, page.competition.chain_id);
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
    const live = await entryScore(r, entry.chain_id!, competition.chain_id);
    return { ...context, vote_summary: displaySummary(vote_summary, live) };
  });
}

type LeaderboardPage = ApiCompetitionLeaderboardPage;
type LeaderboardScope = {
  competitionId: string;
  decision: () => Promise<string | undefined>;
  next: (cursor: string) => Promise<LeaderboardPage>;
};

async function leaderboardWithdrawals(
  r: DisplayRead,
  values: Map<string, Score>,
  ids: string[],
  decision: string
) {
  const withdrawn = new Set<string>();
  const missing = ids.filter((id) => !values.has(id));
  r.requireBudget(missing.length);
  const parallel = 4;
  for (let i = 0; i < missing.length; i += parallel) {
    await Promise.all(
      missing.slice(i, i + parallel).map(async (id) => {
        const live = await r.get('/v1/entries/' + id);
        if (live.entryId !== id || live.decisionId !== decision)
          throw new Error('Unexpected leaderboard entry');
        if (live.status === 'withdrawn') withdrawn.add(id);
        else if (live.status === 'active') values.set(id, checkedScore(live));
        else throw new Error('Unknown leaderboard status');
      })
    );
  }
  return withdrawn;
}

function projectLeaderboard(
  page: LeaderboardPage,
  values: Map<string, Score>,
  withdrawn: Set<string>
): LeaderboardPage {
  const rows = new Map(page.data.map((e) => [e.entry_id, e]));
  if (rows.size !== page.data.length)
    throw new Error('Repeated leaderboard row');
  const cardIds = page.cards?.map((c) => c.entry.id) ?? [];
  if (withdrawn.size && new Set(cardIds).size !== cardIds.length)
    throw new Error('Repeated leaderboard card');
  const cards = page.cards?.flatMap((card) => {
    const row = rows.get(card.entry.id);
    if (
      !row ||
      row.chain_id !== card.entry.chain_id ||
      row.drop_id !== card.entry.drop_id ||
      row.competition_id !== card.entry.competition_id
    ) {
      if (withdrawn.size) throw new Error('Unmatched leaderboard card');
      return [card];
    }
    // A site-masked entry has no network lookup. Preserve its exact card
    // without enriching it when a different row was withdrawn.
    if (row.chain_id === null) {
      if (withdrawn.size && card.drop && card.drop.id !== row.drop_id)
        throw new Error('Mismatched masked drop');
      return [card];
    }
    if (!withdrawn.has(row.chain_id))
      return [displayCard(card, values.get(row.chain_id))];
    // A hidden drop must never be shown or enriched, but an exact match can
    // still be omitted alongside its independently confirmed withdrawal.
    if (
      !activeEntry(card.entry) ||
      (card.drop && card.drop.id !== card.entry.drop_id) ||
      card.drop?.wave?.stays_on_site ||
      card.drop?.submission_context?.status === ApiSubmissionDropStatus.Winner
    )
      throw new Error('Ineligible withdrawn card');
    return [];
  });
  return {
    ...page,
    ...(cards ? { cards } : {}),
    data: page.data.flatMap((e) => {
      if (e.chain_id && withdrawn.has(e.chain_id)) return [];
      const live = e.chain_id ? values.get(e.chain_id) : undefined;
      return [
        live ? { ...e, real_time_rating: live.total, rating: live.score } : e
      ];
    })
  };
}

function leaderboardPageIds(
  current: LeaderboardPage,
  competitionId: string,
  seen: Set<string>
) {
  const ids = current.data.map((e) => e.chain_id).filter(word);
  if (
    current.data.some(
      (e) =>
        e.competition_id !== competitionId ||
        (e.chain_id !== null && !word(e.chain_id))
    ) ||
    ids.some((id) => seen.has(id)) ||
    new Set(ids).size !== ids.length
  )
    throw new Error('Inconsistent leaderboard scope');
  for (const id of ids) seen.add(id);
  return ids;
}
async function followLeaderboard(
  r: DisplayRead,
  page: LeaderboardPage,
  scope: LeaderboardScope,
  decision: string,
  values: Map<string, Score>
): Promise<LeaderboardPage> {
  let current = page;
  const seen = new Set<string>();
  const cursors = new Set<string>();
  // Only continue if the entire authorized page was withdrawn. Keep the SQL offset.
  for (let n = 0; n < 3; n++) {
    const ids = leaderboardPageIds(current, scope.competitionId, seen);
    if (!ids.length) {
      if (!current.data.length && current.has_more)
        throw new Error('Empty site page');
      return current;
    }
    const withdrawn = await leaderboardWithdrawals(r, values, ids, decision);
    const out = projectLeaderboard(current, values, withdrawn);
    if (out.data.length || !out.has_more) return out;
    if (!out.next_cursor || cursors.has(out.next_cursor) || n === 2)
      throw new Error('Incomplete leaderboard');
    cursors.add(out.next_cursor);
    r.requireBudget(0);
    current = await scope.next(out.next_cursor);
  }
  throw new Error('Incomplete leaderboard');
}

export function displayLeaderboard(
  page: LeaderboardPage,
  scope: LeaderboardScope
): Promise<LeaderboardPage> {
  return displayOnly(page, async (r) => {
    if (!page.data.some((e) => word(e.chain_id))) return page;
    const decision = await scope.decision();
    if (!word(decision)) throw new Error('Missing leaderboard Decision');
    const values = await decisionBoard(r, decision);
    return followLeaderboard(r, page, scope, decision, values);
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
