import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import type { ApiProfileMin } from '@/api/generated/models/ApiProfileMin';
import type { ApiCompetitionEntryContextPage } from '@/api/generated/models/ApiCompetitionEntryContextPage';
import type { ApiDropCompetitionContext } from '@/api/generated/models/ApiDropCompetitionContext';
import {
  displayDrops,
  displayFeed,
  displayPage,
  displayLeaderboard,
  displayEntryContexts,
  displayDropContext
} from './wave-completed-display';
import { displayRepOverview, displayRepRating } from './wave-completed-rep';
import type { ApiDropV2 } from '@/api/generated/models/ApiDropV2';
import type { ApiWaveRepOverview } from '@/api/generated/models/ApiWaveRepOverview';
import type { ApiCompetitionLeaderboardPage } from '@/api/generated/models/ApiCompetitionLeaderboardPage';
import { identityReadsGatewayClient } from '@/chain-gateway/chain-gateway.client';
import { isWavesSwitchedOn } from '@/waves-freeze/waves-freeze';
import { chainPollsOpen } from '@/waves-freeze/waves-chain-polls';
import { expectedChainNetwork } from '@/waves-chain-index/waves-chain-mapping';
import { toChainIdsForOutput } from '@/chain-ids/chain-id-output';
jest.mock('@/chain-ids/chain-id.resolver', () => ({
  chainIdResolver: { toSiteIds: jest.fn() }
}));
jest.mock('@/api/identities/identity.fetcher', () => ({
  identityFetcher: { getOverviewsByIds: jest.fn() }
}));
jest.mock('@/chain-gateway/chain-gateway.client', () => ({
  identityReadsGatewayClient: { read: jest.fn(), getHead: jest.fn() }
}));
jest.mock('@/waves-chain-index/waves-chain-mapping', () => ({
  expectedChainNetwork: jest.fn()
}));
jest.mock('@/waves-freeze/waves-freeze', () => ({
  isWavesSwitchedOn: jest.fn()
}));
jest.mock('@/waves-freeze/waves-chain-polls', () => ({
  chainPollsOpen: jest.fn()
}));
jest.mock('@/chain-ids/chain-id-output', () => ({
  toChainIdsForOutput: jest.fn()
}));
const id = (c: string) => '0x' + c.repeat(64);
const network = id('a'),
  root = id('b'),
  pollId = id('c'),
  entryId = id('d'),
  decisionId = id('e'),
  waveId = id('f'),
  rater = id('1');
const read = jest.mocked(identityReadsGatewayClient.read);
const stamp = {
  height: 80,
  headHeight: 80,
  finalizedHeight: 65,
  at: 'head' as const,
  network,
  root,
  slot: 80,
  time: 1000
};
const answer = <T>(data: T, changes: Partial<typeof stamp> = {}) => ({
  data,
  read: { ...stamp, ...changes },
  next: null
});
const poll = {
  poll: {
    id: pollId,
    closing_time: 55,
    voted: [2],
    options: [
      { option_no: 1, votes: 1 },
      { option_no: 2, votes: 0 }
    ]
  }
} as ApiDropV2;
const result = { pollId, closeTime: 55, optionCount: 2, tallies: [5, 2] };
const entry = {
  chain_id: entryId,
  submission_context: {
    status: 'ACTIVE',
    voting: {
      total_votes_given: 1,
      current_calculated_vote: 2,
      predicted_final_vote: 3,
      place: 5
    }
  }
} as ApiDropV2;
const active = answer({ entryId, decisionId, status: 'active' });
const board = { decisionId, rows: [{ entryId, total: '-12', score: '3' }] };
beforeEach(() => {
  jest.resetAllMocks();
  jest
    .mocked(chainIdResolver.toSiteIds)
    .mockResolvedValue(new Map([[rater, 'p']]));
  jest
    .mocked(identityFetcher.getOverviewsByIds)
    .mockResolvedValue({ p: { id: 'p', chain_id: rater } as ApiProfileMin });
  jest.mocked(identityReadsGatewayClient.getHead).mockResolvedValue({
    headHeight: 80,
    finalizedHeight: 65,
    finalizedTime: 1,
    pinnable: null,
    network,
    ready: true
  });
  jest.mocked(expectedChainNetwork).mockReturnValue(network);
  jest.mocked(isWavesSwitchedOn).mockReturnValue(true);
  jest.mocked(chainPollsOpen).mockReturnValue(true);
});
it('replaces canonical poll totals, including same-height rollback, never touching voter identity or cached inputs', async () => {
  read
    .mockResolvedValueOnce(answer(result))
    .mockResolvedValueOnce(
      answer({ ...result, tallies: [0, 0] }, { root: id('7') })
    );
  expect((await displayPage({ data: [poll] })).data[0].poll).toMatchObject({
    options: [{ votes: 5 }, { votes: 2 }],
    voted: [2]
  });
  expect(
    (await displayFeed({ drops: [poll] })).drops[0].poll?.options[0].votes
  ).toBe(0);
  expect(poll.poll?.options[0].votes).toBe(1);
  expect(read).toHaveBeenCalledWith(
    '/v1/polls/' + pollId,
    {},
    { network, at: 'head' }
  );
});
it.each([
  null,
  answer(result, { network: id('2') }),
  answer(result, { height: 78 }),
  answer(result, { root: 'bad' }),
  answer({ ...result, pollId: id('8') }),
  answer({ ...result, tallies: [-1, 3] }),
  answer({ ...result, tallies: [9] }),
  answer({ ...result, tallies: ['99999999999999999999', 2] }),
  answer({ ...result, closeTime: 22 })
])('falls back on invalid poll or read stamp %#', async (a) => {
  read.mockResolvedValueOnce(a);
  expect(await displayDrops([poll])).toEqual([poll]);
});
it('rejects mixed roots across a decision and its board', async () => {
  read
    .mockResolvedValueOnce(active)
    .mockResolvedValueOnce(answer(board, { root: id('1') }));
  expect(await displayDrops([entry])).toEqual([entry]);
});
it('updates current scores only, never a winner, rank, permission or forecast', async () => {
  read.mockResolvedValueOnce(active).mockResolvedValueOnce(answer(board));
  const winner = {
    ...entry,
    submission_context: { ...entry.submission_context, status: 'WINNER' }
  } as ApiDropV2;
  const output = await displayDrops([entry, winner]);
  expect(output[0].submission_context?.voting).toEqual({
    total_votes_given: -12,
    current_calculated_vote: 3,
    predicted_final_vote: 3,
    place: 5
  });
  expect(output[1]).toBe(winner);
});
it('preserves anonymous leaderboard rows, cursor and rank', async () => {
  read.mockResolvedValueOnce(active).mockResolvedValueOnce(answer(board));
  const page = {
    data: [
      { chain_id: null, rank: 1 },
      { chain_id: entryId, rank: 2 }
    ],
    next_cursor: 'opaque'
  } as ApiCompetitionLeaderboardPage;
  expect(await displayLeaderboard(page)).toEqual({
    ...page,
    data: [page.data[0], { ...page.data[1], rating: 3, real_time_rating: -12 }]
  });
});
it('does not fetch hidden, anonymous, local or disabled rows', async () => {
  await displayDrops([
    { ...entry, author: { is_anonymous: true } } as ApiDropV2,
    { ...poll, moderation: { can_view: false } } as ApiDropV2,
    { ...entry, chain_id: null }
  ]);
  jest.mocked(chainPollsOpen).mockReturnValue(false);
  await displayDrops([poll]);
  jest.mocked(isWavesSwitchedOn).mockReturnValue(false);
  await displayDrops([entry]);
  expect(read).not.toHaveBeenCalled();
});
it('retains site data on transport errors', async () => {
  read.mockRejectedValueOnce(new Error('offline'));
  expect(await displayDrops([entry])).toEqual([entry]);
});
it('sums complete REP lists with exact aliases and one contributor across categories', async () => {
  jest
    .mocked(toChainIdsForOutput)
    .mockImplementation(
      async (k, ids) => new Map([[ids[0], k === 'wave' ? waveId : rater]])
    );
  read.mockResolvedValue(
    answer([
      { rater, waveId, category: null, value: 4 },
      { rater, waveId, category: { name: 'art', id: id('9') }, value: -2 }
    ])
  );
  const overview = {
    authenticated_user_contribution: 1,
    contributors: {
      page: 1,
      next: false,
      data: [{ profile: { chain_id: rater }, contribution: 1 }]
    }
  } as ApiWaveRepOverview;
  expect(await displayRepOverview(overview, 'w', 'p', {}, 10)).toMatchObject({
    positive_rep: 4,
    negative_rep: -2,
    total_rep: 2,
    contributor_count: 1,
    authenticated_user_contribution: 2,
    contributors: { data: [{ contribution: 2 }] }
  });
  expect(await displayRepRating(8, 'w', 'p', 'art', {})).toBe(-2);
  read
    .mockResolvedValueOnce({ ...answer([]), next: 'page-2' })
    .mockResolvedValueOnce(null);
  expect(await displayRepOverview(overview, 'w', 'p', {}, 10)).toBe(overview);
});

it('replays duplicate ballot displays once and retains anonymous status', async () => {
  const a = { ...poll, poll: { ...poll.poll!, anonymous: true } };
  read.mockResolvedValue(answer(result));
  const out = await displayDrops([a, a]);
  expect(read).toHaveBeenCalledTimes(1);
  expect(out.map((x) => x.poll?.options[0].votes)).toEqual([5, 5]);
  expect(out.every((x) => x.poll?.anonymous)).toBe(true);
});
it('never applies a lagging response below the finalized floor', async () => {
  read.mockResolvedValue(answer(result, { finalizedHeight: 62 }));
  expect(await displayDrops([poll])).toEqual([poll]);
});
it('rejects an ambiguous repeated board row instead of double-counting it', async () => {
  read
    .mockResolvedValueOnce(active)
    .mockResolvedValueOnce(
      answer({ ...board, rows: [...board.rows, ...board.rows] })
    );
  expect(await displayDrops([entry])).toEqual([entry]);
});
it('walks linked poll pages on one root, applying only visible poll IDs', async () => {
  const data = ['1', '2', '3', '4'].map((c) => ({
    ...poll,
    poll: { ...poll.poll!, id: id(c) }
  }));
  const rows = data.map((d) => ({ ...result, pollId: d.poll.id, waveId }));
  read
    .mockResolvedValueOnce(answer(rows[0]))
    .mockResolvedValueOnce({ ...answer(rows.slice(0, 2)), next: 'more' })
    .mockResolvedValueOnce(
      answer([...rows.slice(2), { ...result, pollId: id('5'), waveId }])
    );
  const out = await displayDrops(data);
  expect(out.map((d) => d.poll?.options[1].votes)).toEqual([2, 2, 2, 2]);
  expect(read).toHaveBeenCalledTimes(3);
});
it('drops the entire presentation if the canonical root changes between poll pages', async () => {
  const data = ['1', '2', '3', '4'].map((c) => ({
    ...poll,
    poll: { ...poll.poll!, id: id(c) }
  }));
  const rows = data.map((d) => ({ ...result, pollId: d.poll.id, waveId }));
  read
    .mockResolvedValueOnce(answer(rows[0]))
    .mockResolvedValueOnce({ ...answer(rows.slice(0, 2)), next: 'more' })
    .mockResolvedValueOnce(answer(rows.slice(2), { root: id('1') }));
  expect(await displayDrops(data)).toBe(data);
});

it('preserves separate context for duplicate poll references', async () => {
  const other = { ...poll, poll: { ...poll.poll!, voted: [1] } };
  read.mockResolvedValue(answer(result));
  expect((await displayDrops([poll, other])).map((d) => d.poll?.voted)).toEqual(
    [[2], [1]]
  );
});
it('never queries for site-only rows', async () => {
  const local = { ...poll, wave: { stays_on_site: true } } as ApiDropV2;
  expect(await displayDrops([local])).toEqual([local]);
  expect(read).not.toHaveBeenCalled();
});
it('refuses duplicate REP rows rather than double-counting', async () => {
  jest
    .mocked(toChainIdsForOutput)
    .mockImplementation(
      async (k, ids) => new Map([[ids[0], k === 'wave' ? waveId : rater]])
    );
  const row = { rater, waveId, category: null, value: 5 };
  read.mockResolvedValue(answer([row, row]));
  expect(await displayRepRating(8, 'w', 'p', null, {})).toBe(8);
});

const activeCard = {
  entry: {
    id: 'site-entry',
    competition_id: 'site-comp',
    chain_id: entryId,
    drop_id: 'site-drop',
    status: 'ACTIVE',
    won_at: null
  },
  drop: { ...entry, id: 'site-drop' },
  vote_summary: {
    rating: 1,
    realtime_rating: 1,
    rank: 5,
    rating_prediction: 3,
    user_vote: 4
  }
};
const row = {
  entry_id: 'site-entry',
  drop_id: 'site-drop',
  competition_id: 'site-comp',
  rank: 5,
  chain_id: entryId
};
it('updates included cards by authorized entry identity despite sparse ordering, with one root', async () => {
  read.mockResolvedValueOnce(active).mockResolvedValueOnce(answer(board));
  const other = { ...activeCard, entry: { ...activeCard.entry, id: 'other' } };
  const page = {
    data: [row],
    cards: [other, activeCard]
  } as unknown as ApiCompetitionLeaderboardPage;
  const out = await displayLeaderboard(page);
  expect(out.cards?.[0]).toBe(other);
  expect(out.cards?.[1].vote_summary).toEqual({
    ...activeCard.vote_summary,
    rating: 3,
    realtime_rating: -12
  });
  expect(out.cards?.[1].drop?.submission_context?.voting).toEqual({
    ...entry.submission_context!.voting,
    current_calculated_vote: 3,
    total_votes_given: -12
  });
  expect(out.data[0]).toMatchObject({
    rating: 3,
    real_time_rating: -12,
    rank: 5
  });
  expect(read).toHaveBeenCalledTimes(2);
  expect(activeCard.vote_summary.rating).toBe(1);
});
it.each([
  { status: 'WINNER' },
  { won_at: 2 },
  { submitter: { is_anonymous: true } },
  { chain_id: null },
  { competition_id: 'other' },
  { drop_id: 'other' }
])('preserves masked, historical and mismatched cards %#', async (change) => {
  read.mockResolvedValueOnce(active).mockResolvedValueOnce(answer(board));
  const card = { ...activeCard, entry: { ...activeCard.entry, ...change } };
  const out = await displayLeaderboard({
    data: [row],
    cards: [card]
  } as unknown as ApiCompetitionLeaderboardPage);
  expect(out.cards?.[0]).toBe(card);
});
it('keeps entry context refresh and individual drop summaries consistent', async () => {
  const competition = { chain_id: decisionId, stays_on_site: false };
  read
    .mockResolvedValueOnce(active)
    .mockResolvedValueOnce(answer(board))
    .mockResolvedValueOnce(
      answer({ ...active.data, score: '3', total: '-12' })
    );
  const page = await displayEntryContexts({
    competition,
    data: [activeCard]
  } as unknown as ApiCompetitionEntryContextPage);
  const one = await displayDropContext({
    ...activeCard,
    competition
  } as unknown as ApiDropCompetitionContext);
  expect(page.data[0].vote_summary).toEqual({
    ...activeCard.vote_summary,
    rating: 3,
    realtime_rating: -12
  });
  expect(one.vote_summary).toEqual(page.data[0].vote_summary);
});
it('leaves individual entry summaries unchanged on Decision mismatch', async () => {
  const context = {
    ...activeCard,
    competition: { chain_id: id('8') }
  } as unknown as ApiDropCompetitionContext;
  read.mockResolvedValueOnce(
    answer({ ...active.data, score: '3', total: '-12' })
  );
  expect(await displayDropContext(context)).toBe(context);
});

it('repaginates new and removed REP contributors using mapped profiles, then rolls back', async () => {
  const overview = {
    authenticated_user_contribution: null,
    contributors: { page: 1, next: false, data: [] }
  } as unknown as ApiWaveRepOverview;
  const newRater = id('5');
  jest.mocked(toChainIdsForOutput).mockResolvedValue(new Map([['w', waveId]]));
  jest.mocked(chainIdResolver.toSiteIds).mockResolvedValue(
    new Map([
      [rater, 'p'],
      [newRater, 'q']
    ])
  );
  jest.mocked(identityFetcher.getOverviewsByIds).mockResolvedValue({
    p: { id: 'p', chain_id: rater } as ApiProfileMin,
    q: { id: 'q', chain_id: newRater } as ApiProfileMin
  });
  const ratings = [
    { rater, waveId, value: 1, category: null },
    { rater: newRater, waveId, value: 2, category: null }
  ];
  read
    .mockResolvedValueOnce(answer(ratings))
    .mockResolvedValueOnce(answer(ratings.slice(0, 1), { root: id('4') }));
  expect(
    (await displayRepOverview(overview, 'w', null, {}, 1)).contributors
  ).toMatchObject({
    next: true,
    page: 1,
    data: [{ profile: { id: 'q' }, contribution: 2 }]
  });
  expect(
    (await displayRepOverview(overview, 'w', null, {}, 1)).contributors
  ).toMatchObject({
    next: false,
    page: 1,
    data: [{ profile: { id: 'p' }, contribution: 1 }]
  });
});
it('retains the whole site overview when a principal mapping is unavailable', async () => {
  const overview = {
    contributors: { page: 1, next: false, data: [] }
  } as unknown as ApiWaveRepOverview;
  jest.mocked(toChainIdsForOutput).mockResolvedValue(new Map([['w', waveId]]));
  read.mockResolvedValue(
    answer([{ rater: id('2'), waveId, value: 4, category: null }])
  );
  expect(await displayRepOverview(overview, 'w', null, {}, 1)).toBe(overview);
});
it('removes the last contributor without requesting an empty profile page', async () => {
  const overview = {
    contributors: { page: 1, next: false, data: [] }
  } as unknown as ApiWaveRepOverview;
  jest.mocked(toChainIdsForOutput).mockResolvedValue(new Map([['w', waveId]]));
  read.mockResolvedValue(answer([]));
  expect(await displayRepOverview(overview, 'w', null, {}, 1)).toMatchObject({
    total_rep: 0,
    contributor_count: 0,
    contributors: { page: 1, next: false, data: [] }
  });
  expect(identityFetcher.getOverviewsByIds).not.toHaveBeenCalled();
});

it('refreshes later Decisions and duplicate rows from one canonical entry read', async () => {
  const other = { ...entry, chain_id: id('8') };
  read
    .mockResolvedValueOnce(active)
    .mockResolvedValueOnce(answer(board))
    .mockResolvedValueOnce(
      answer({
        entryId: other.chain_id,
        decisionId: id('9'),
        status: 'active',
        score: '44',
        total: '50'
      })
    );
  const out = await displayDrops([entry, other, other]);
  expect(
    out.map((d) => d.submission_context?.voting.total_votes_given)
  ).toEqual([-12, 50, 50]);
  expect(read).toHaveBeenCalledTimes(3);
});
it('batches remaining poll Waves across a mixed feed without a first-Wave cutoff', async () => {
  const data = ['1', '2', '3', '4', '5', '6', '7'].map((c) => ({
    ...poll,
    poll: { ...poll.poll!, id: id(c) }
  }));
  const rows = data.map((d, i) => ({
    ...result,
    pollId: d.poll.id,
    waveId: id(String(i + 1))
  }));
  read
    .mockResolvedValueOnce(answer(rows[0]))
    .mockResolvedValueOnce(answer(rows.slice(0, 1)));
  for (const row of rows.slice(1)) read.mockResolvedValueOnce(answer(row));
  const out = await displayDrops(data);
  expect(out.map((d) => d.poll?.options[0].votes)).toEqual([
    5, 5, 5, 5, 5, 5, 5
  ]);
  expect(read).toHaveBeenCalledTimes(8);
});
it('discards the whole mixed feed if a later decision uses a different root', async () => {
  const other = { ...entry, chain_id: id('8') };
  const data = [entry, other];
  read
    .mockResolvedValueOnce(active)
    .mockResolvedValueOnce(answer(board))
    .mockResolvedValueOnce(
      answer(
        {
          entryId: other.chain_id,
          decisionId: id('9'),
          status: 'active',
          score: '44',
          total: '50'
        },
        { root: id('7') }
      )
    );
  expect(await displayDrops(data)).toBe(data);
});

it('refreshes both tallies on an entry with a poll without mutating it', async () => {
  const item = { ...entry, ...poll };
  read
    .mockResolvedValueOnce(active)
    .mockResolvedValueOnce(answer(result))
    .mockResolvedValueOnce(answer(board));
  const [out] = await displayDrops([item]);
  expect(out.submission_context?.voting.total_votes_given).toBe(-12);
  expect(out.poll?.options[0].votes).toBe(5);
  expect(item.submission_context?.voting.total_votes_given).toBe(1);
  expect(item.poll?.options[0].votes).toBe(1);
});

it('bounds gateway pages across both lanes and discards a partial feed', async () => {
  const mixed = [
    entry,
    ...Array.from({ length: 16 }, (_, i) => ({
      ...poll,
      poll: { ...poll.poll!, id: id(i.toString(16)) }
    }))
  ];
  read.mockImplementation(async (path) => {
    if (path.startsWith('/v1/entries/')) return active;
    if (path.startsWith('/v1/decisions/')) return answer(board);
    if (path.startsWith('/v1/waves/')) return answer([]);
    return answer({ ...result, waveId, pollId: path.slice(-66) });
  });
  expect(await displayDrops(mixed)).toBe(mixed);
  expect(read).toHaveBeenCalledTimes(16);
});
