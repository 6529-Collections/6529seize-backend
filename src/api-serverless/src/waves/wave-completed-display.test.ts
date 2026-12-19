import { loggerContext } from '@/logger-context';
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
import {
  displayRepCategories,
  displayRepCategoryContributors,
  displayRepOverview,
  displayRepRating
} from './wave-completed-rep';
import { AuthenticationContext } from '@/auth-context';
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
const scope = {
  competitionId: 'site-comp',
  decision: async () => decisionId,
  next: async () => {
    throw new Error('unexpected page');
  }
};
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
const answer = <T,>(data: T, changes: Partial<typeof stamp> = {}) => ({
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
  read.mockResolvedValueOnce(answer(board));
  const page = {
    data: [
      {
        entry_id: 'anonymous',
        competition_id: scope.competitionId,
        chain_id: null,
        rank: 1
      },
      {
        entry_id: 'linked',
        competition_id: scope.competitionId,
        chain_id: entryId,
        rank: 2
      }
    ],
    next_cursor: 'opaque'
  } as ApiCompetitionLeaderboardPage;
  expect(await displayLeaderboard(page, scope)).toEqual({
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
  read.mockResolvedValueOnce(answer(board));
  const other = { ...activeCard, entry: { ...activeCard.entry, id: 'other' } };
  const page = {
    data: [row],
    cards: [other, activeCard]
  } as unknown as ApiCompetitionLeaderboardPage;
  const out = await displayLeaderboard(page, scope);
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
  expect(read).toHaveBeenCalledTimes(1);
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
  read.mockResolvedValueOnce(answer(board));
  const card = { ...activeCard, entry: { ...activeCard.entry, ...change } };
  const out = await displayLeaderboard(
    {
      data: [row],
      cards: [card]
    } as unknown as ApiCompetitionLeaderboardPage,
    scope
  );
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

it('marks completed scores while preserving site order across a score inversion', async () => {
  const next = { ...row, entry_id: 'second', chain_id: id('8'), rank: 6 };
  const page = {
    data: [row, next],
    next_cursor: 'site-cursor',
    has_more: true
  } as unknown as ApiCompetitionLeaderboardPage;
  read.mockResolvedValueOnce(
    answer({
      decisionId,
      rows: [
        { entryId: next.chain_id, total: '80', score: '75' },
        ...board.rows
      ]
    })
  );
  await loggerContext.run({}, async () => {
    const updated = await displayLeaderboard(page, scope);
    expect(loggerContext.get()?.waveDisplay).toBe('completed');
    expect(updated).toMatchObject({
      data: [
        { entry_id: row.entry_id, rank: 5, rating: 3 },
        { entry_id: next.entry_id, rank: 6, rating: 75 }
      ],
      next_cursor: 'site-cursor',
      has_more: true
    });
  });
});

it.each([
  { entryId: id('9') },
  { status: 'inactive' },
  { decisionId: 'invalid' },
  { total: 'not-a-number' }
])(
  'rejects an invalid secondary entry for the entire feed %#',
  async (change) => {
    const other = { ...entry, chain_id: id('8') };
    const data = [entry, other];
    read
      .mockResolvedValueOnce(active)
      .mockResolvedValueOnce(answer(board))
      .mockResolvedValueOnce(
        answer({
          ...active.data,
          entryId: other.chain_id,
          score: '4',
          total: '8',
          ...change
        })
      );
    await loggerContext.run({}, async () => {
      expect(await displayDrops(data)).toBe(data);
      expect(loggerContext.get()?.waveDisplay).toBe('finalized');
    });
  }
);

it('rejects a mismatched first entry without using a second lookup', async () => {
  const data = [entry];
  read.mockResolvedValueOnce(answer({ ...active.data, entryId: id('1') }));
  expect(await displayDrops(data)).toBe(data);
  expect(read).toHaveBeenCalledTimes(1);
});

it('rejects a board for a different Decision even with valid rows', async () => {
  const data = [entry];
  read
    .mockResolvedValueOnce(active)
    .mockResolvedValueOnce(answer({ ...board, decisionId: id('9') }));
  expect(await displayDrops(data)).toBe(data);
  expect(read).toHaveBeenCalledTimes(2);
});

it('discards both lanes for incomplete poll totals', async () => {
  const data = [entry, poll];
  read.mockImplementation(async (path) => {
    if (path.startsWith('/v1/entries/')) return active;
    if (path.startsWith('/v1/decisions/')) return answer(board);
    return answer({ ...result, tallies: [7] });
  });
  expect(await displayDrops(data)).toBe(data);
});

it('retains all site REP fields when the signed-in alias is unresolved', async () => {
  const overview = {
    authenticated_user_contribution: 4,
    contributors: { page: 1, next: false, data: [] }
  } as unknown as ApiWaveRepOverview;
  jest.mocked(toChainIdsForOutput).mockResolvedValue(new Map([['w', waveId]]));
  read.mockResolvedValue(answer([]));
  await loggerContext.run({}, async () => {
    expect(await displayRepOverview(overview, 'w', 'p', {}, 1)).toBe(overview);
    expect(loggerContext.get()?.waveDisplay).toBe('finalized');
  });
  expect(read).not.toHaveBeenCalled();
});

it('does not relabel a fallback on late gateway completion', async () => {
  jest.useFakeTimers();
  try {
    await loggerContext.run({}, async () => {
      const data = [poll];
      read.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 1300));
        return answer(result);
      });
      const pending = displayDrops(data);
      await jest.advanceTimersByTimeAsync(1200);
      expect(await pending).toBe(data);
      await jest.advanceTimersByTimeAsync(101);
      expect(loggerContext.get()?.waveDisplay).toBe('finalized');
    });
  } finally {
    jest.useRealTimers();
  }
});

const oldEntry = {
  ...row,
  entry_id: 'old',
  drop_id: 'previous',
  chain_id: id('7'),
  rank: 6
};
const oldCard = {
  ...activeCard,
  entry: {
    ...activeCard.entry,
    id: oldEntry.entry_id,
    drop_id: oldEntry.drop_id,
    chain_id: oldEntry.chain_id
  },
  drop: { ...entry, id: oldEntry.drop_id, chain_id: oldEntry.chain_id }
};
const withdrawn = {
  decisionId,
  entryId: oldEntry.chain_id,
  status: 'withdrawn'
};
const linkedPage = {
  data: [row, oldEntry],
  cards: [oldCard, activeCard],
  next_cursor: 'first-cursor',
  has_more: true
} as unknown as ApiCompetitionLeaderboardPage;

it('refreshes other scores when a linked leaderboard entry is withdrawn at head', async () => {
  read
    .mockResolvedValueOnce(answer(board))
    .mockResolvedValueOnce(answer(withdrawn));
  await loggerContext.run({}, async () => {
    const out = await displayLeaderboard(linkedPage, scope);
    expect(out.data).toEqual([{ ...row, rating: 3, real_time_rating: -12 }]);
    expect(out.cards?.map((c) => c.entry.id)).toEqual([row.entry_id]);
    expect(out.cards?.[0].vote_summary).toMatchObject({
      rating: 3,
      realtime_rating: -12
    });
    expect(out.has_more).toBe(true);
    expect(out.next_cursor).toBe('first-cursor');
    expect(loggerContext.get()?.waveDisplay).toBe('completed');
    expect(linkedPage.cards).toHaveLength(2);
    expect(linkedPage.data).toHaveLength(2);
  });
});

const onlyOld = {
  ...linkedPage,
  data: [oldEntry],
  cards: [oldCard]
} as unknown as ApiCompetitionLeaderboardPage;
const onlyActive = {
  ...linkedPage,
  data: [row],
  cards: [activeCard],
  has_more: false,
  next_cursor: null
} as unknown as ApiCompetitionLeaderboardPage;
const removedBoard = { ...board, rows: [] };

it('follows an empty projection with the original cursor and restores the first page on rollback', async () => {
  const next = jest.fn().mockResolvedValue(onlyActive);
  read
    .mockResolvedValueOnce(answer(board))
    .mockResolvedValueOnce(answer(withdrawn));
  const out = await displayLeaderboard(onlyOld, { ...scope, next });
  expect(next).toHaveBeenCalledWith('first-cursor');
  expect(out).toMatchObject({
    data: [{ entry_id: row.entry_id, rating: 3, rank: 5 }],
    cards: [{ entry: { id: row.entry_id } }],
    has_more: false,
    next_cursor: null
  });
  read.mockResolvedValueOnce(
    answer(
      {
        decisionId,
        rows: [{ entryId: oldEntry.chain_id, total: 7, score: 2 }]
      },
      { root: id('4') }
    )
  );
  expect(await displayLeaderboard(onlyOld, { ...scope, next })).toMatchObject({
    data: [{ entry_id: oldEntry.entry_id, real_time_rating: 7, rank: 6 }],
    cards: [{ entry: { id: oldEntry.entry_id } }],
    next_cursor: 'first-cursor',
    has_more: true
  });
  expect(next).toHaveBeenCalledTimes(1);
});

it('preserves a genuine empty end after withdrawal', async () => {
  read
    .mockResolvedValueOnce(answer(removedBoard))
    .mockResolvedValueOnce(answer(withdrawn));
  const tail = { ...onlyOld, has_more: false, next_cursor: null };
  const out = await displayLeaderboard(tail, scope);
  expect(out).toEqual({ ...tail, data: [], cards: [] });
});

it.each([
  { entryId: id('8') },
  { status: 'pending' },
  { status: 'inactive' },
  { status: 'winner' },
  { status: 'active', score: 0 },
  { decisionId: id('8') }
])(
  'retains the entire authorized page on unresolved status %#',
  async (changes) => {
    read
      .mockResolvedValueOnce(answer(board))
      .mockResolvedValueOnce(answer({ ...withdrawn, ...changes }));
    expect(await displayLeaderboard(linkedPage, scope)).toBe(linkedPage);
  }
);

it('never applies a withdrawal from a different root or decision', async () => {
  read
    .mockResolvedValueOnce(answer(board))
    .mockResolvedValueOnce(answer(withdrawn, { root: id('3') }));
  expect(await displayLeaderboard(linkedPage, scope)).toBe(linkedPage);
  read.mockResolvedValueOnce(answer({ ...board, decisionId: id('4') }));
  expect(await displayLeaderboard(linkedPage, scope)).toBe(linkedPage);
});

it('falls back for inconsistent card linkage, winners and repeated entries', async () => {
  for (const card of [
    { ...oldCard, entry: { ...oldCard.entry, drop_id: 'other' } },
    { ...oldCard, entry: { ...oldCard.entry, won_at: 9 } },
    { ...oldCard, drop: { ...oldCard.drop, id: 'other' } }
  ]) {
    const page = {
      ...linkedPage,
      cards: [card]
    } as unknown as ApiCompetitionLeaderboardPage;
    read
      .mockResolvedValueOnce(answer(board))
      .mockResolvedValueOnce(answer(withdrawn));
    expect(await displayLeaderboard(page, scope)).toBe(page);
  }
  const repeated = {
    ...linkedPage,
    data: linkedPage.data.concat(linkedPage.data)
  };
  expect(await displayLeaderboard(repeated, scope)).toBe(repeated);
});

it.each([
  { moderation: { can_view: false } },
  { viewer_context: { drop_hidden: true } },
  { viewer_context: { author_blocked: true } }
])(
  'omits confirmed withdrawn cards without revealing hidden content %j',
  async (changes) => {
    const page = {
      ...linkedPage,
      cards: [{ ...oldCard, drop: { ...oldCard.drop, ...changes } }, activeCard]
    } as unknown as ApiCompetitionLeaderboardPage;
    read
      .mockResolvedValueOnce(answer(board))
      .mockResolvedValueOnce(answer(withdrawn));
    const out = await displayLeaderboard(page, scope);
    expect(out.data).toEqual([{ ...row, rating: 3, real_time_rating: -12 }]);
    expect(out.cards?.map((c) => c.entry.id)).toEqual([row.entry_id]);
  }
);

const anonymousRow = {
  ...row,
  entry_id: 'masked',
  drop_id: 'hidden',
  rank: 7,
  chain_id: null
};
const anonymousCard = {
  ...activeCard,
  entry: {
    ...activeCard.entry,
    id: anonymousRow.entry_id,
    drop_id: anonymousRow.drop_id,
    chain_id: null,
    submitter: { is_anonymous: true }
  },
  drop: { ...entry, id: anonymousRow.drop_id, chain_id: null }
};

it.each([null, 42])(
  'preserves an anonymous card beside a visible entry (won_at=%s) and a withdrawn one',
  async (won_at) => {
    const visible = {
      ...activeCard,
      entry: { ...activeCard.entry, won_at, submitter: { is_anonymous: false } }
    };
    const page = {
      ...linkedPage,
      data: [row, oldEntry, anonymousRow],
      cards: [anonymousCard, oldCard, visible]
    } as unknown as ApiCompetitionLeaderboardPage;
    read
      .mockResolvedValueOnce(answer(board))
      .mockResolvedValueOnce(answer(withdrawn));
    const out = await displayLeaderboard(page, scope);
    expect(out.data).toEqual([
      { ...row, rating: 3, real_time_rating: -12 },
      anonymousRow
    ]);
    expect(out.data[1]).toBe(anonymousRow);
    expect(out.cards).toHaveLength(2);
    expect(out.cards?.[0]).toBe(anonymousCard);
    if (won_at) expect(out.cards?.[1]).toBe(visible);
    else expect(out.cards?.[1].vote_summary.rating).toBe(3);
    expect(out.next_cursor).toBe(page.next_cursor);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1][0]).toBe('/v1/entries/' + oldEntry.chain_id);
  }
);

it('does not guess mixed page links or expose masked scores on mismatch', async () => {
  const card = anonymousCard;
  for (const cards of [
    [card, card],
    [{ ...card, entry: { ...card.entry, id: 'other' } }],
    [{ ...card, entry: { ...card.entry, competition_id: 'other' } }],
    [{ ...card, entry: { ...card.entry, drop_id: 'other' } }],
    [{ ...card, drop: { ...card.drop, id: 'other' } }],
    [{ ...card, entry: { ...card.entry, chain_id: row.chain_id } }],
    [{ ...activeCard, entry: { ...activeCard.entry, chain_id: null } }]
  ]) {
    const page = {
      ...linkedPage,
      data: [row, oldEntry, anonymousRow],
      cards: [...cards, oldCard]
    } as unknown as ApiCompetitionLeaderboardPage;
    read
      .mockResolvedValueOnce(answer(board))
      .mockResolvedValueOnce(answer(withdrawn));
    expect(await displayLeaderboard(page, scope)).toBe(page);
  }
});

it('does not load an anonymous or site-only page from the network', async () => {
  const page = {
    ...onlyOld,
    data: onlyOld.data.map((e) => ({ ...e, chain_id: null })),
    cards: []
  };
  const decision = jest.fn();
  expect(await displayLeaderboard(page, { ...scope, decision })).toBe(page);
  expect(decision).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it('refuses to infer a decision when its site mapping is absent', async () => {
  expect(
    await displayLeaderboard(linkedPage, {
      ...scope,
      decision: async () => undefined
    })
  ).toBe(linkedPage);
  expect(read).not.toHaveBeenCalled();
});

const older = {
  ...oldEntry,
  entry_id: 'older',
  chain_id: id('2'),
  drop_id: 'older-drop'
};
const secondPage = {
  ...onlyOld,
  data: [older],
  cards: [],
  next_cursor: 'second-cursor'
} as unknown as ApiCompetitionLeaderboardPage;
const anotherWithdrawal = { ...withdrawn, entryId: older.chain_id };

it('advances through consecutive withdrawn pages without changing ranks or dropping the next cursor', async () => {
  const next = jest
    .fn()
    .mockResolvedValueOnce(secondPage)
    .mockResolvedValueOnce({
      ...onlyActive,
      has_more: true,
      next_cursor: 'third-cursor'
    });
  read
    .mockResolvedValueOnce(answer(board))
    .mockResolvedValueOnce(answer(withdrawn))
    .mockResolvedValueOnce(answer(anotherWithdrawal));
  const out = await displayLeaderboard(onlyOld, { ...scope, next });
  expect(next.mock.calls).toEqual([['first-cursor'], ['second-cursor']]);
  expect(out).toMatchObject({
    data: [{ entry_id: row.entry_id, rank: 5, rating: 3 }],
    has_more: true,
    next_cursor: 'third-cursor'
  });
  expect(read).toHaveBeenCalledTimes(3);
});

it('discards continuations with a root change, repeated cursor, repeated ID or another competition', async () => {
  for (const mode of ['root', 'cursor', 'id', 'competition']) {
    const next = jest.fn().mockResolvedValueOnce({
      ...secondPage,
      data: [
        {
          ...older,
          ...(mode === 'competition' ? { competition_id: 'unrelated' } : {}),
          ...(mode === 'id' ? { chain_id: oldEntry.chain_id } : {})
        }
      ],
      next_cursor: mode === 'cursor' ? 'first-cursor' : 'second-cursor'
    });
    read
      .mockReset()
      .mockResolvedValueOnce(answer(board))
      .mockResolvedValueOnce(answer(withdrawn))
      .mockResolvedValueOnce(
        answer(anotherWithdrawal, mode === 'root' ? { root: id('4') } : {})
      );
    expect(await displayLeaderboard(onlyOld, { ...scope, next })).toBe(onlyOld);
    expect(next).toHaveBeenCalledTimes(1);
  }
});
it('bounds continuation even if every page is withdrawn', async () => {
  const last = { ...older, chain_id: id('3'), entry_id: 'last' };
  const next = jest
    .fn()
    .mockResolvedValueOnce(secondPage)
    .mockResolvedValueOnce({
      ...secondPage,
      data: [last],
      next_cursor: 'third'
    });
  read
    .mockResolvedValueOnce(answer(board))
    .mockResolvedValueOnce(answer(withdrawn))
    .mockResolvedValueOnce(answer(anotherWithdrawal))
    .mockResolvedValueOnce(answer({ ...withdrawn, entryId: last.chain_id }));
  expect(await displayLeaderboard(onlyOld, { ...scope, next })).toBe(onlyOld);
  expect(next).toHaveBeenCalledTimes(2);
});
it('reads an active entry outside the bulk board without changing its identity', async () => {
  read
    .mockResolvedValueOnce(answer(board))
    .mockResolvedValueOnce(
      answer({ ...withdrawn, status: 'active', total: '6', score: '4' })
    );
  const out = await displayLeaderboard(onlyOld, scope);
  expect(out.data).toEqual([{ ...oldEntry, rating: 4, real_time_rating: 6 }]);
  expect(out.cards?.[0].vote_summary).toMatchObject({
    rating: 4,
    realtime_rating: 6
  });
});

describe('Wave REP category display', () => {
  const artist = id('2');
  const art = { id: id('3'), name: 'Art' };
  const good = { id: id('4'), name: 'Good' };
  const votes = [
    { rater, waveId, value: -3, category: art },
    { rater: artist, waveId, value: 7, category: art },
    { rater, waveId, value: 4, category: good },
    { rater: artist, waveId, value: 0, category: good }
  ];
  const page = { page: 1, data: [], next: false };
  const options = { page_size: 1, top_contributors_limit: 1 };
  const params = { id: 'w', category: 'Art', page_size: 1 };
  beforeEach(() => {
    jest
      .mocked(toChainIdsForOutput)
      .mockImplementation(
        async (kind, ids) =>
          new Map([[ids[0], kind === 'wave' ? waveId : rater]])
      );
    jest.mocked(chainIdResolver.toSiteIds).mockResolvedValue(
      new Map([
        [rater, 'p'],
        [artist, 'q']
      ])
    );
    jest.mocked(identityFetcher.getOverviewsByIds).mockResolvedValue({
      p: { id: 'p', chain_id: rater } as ApiProfileMin,
      q: { id: 'q', chain_id: artist } as ApiProfileMin
    });
  });

  it('repaginates signed ties, caps previews and keeps signed-out contributions null', async () => {
    read.mockResolvedValue(answer(votes));
    expect(await displayRepCategories(page, 'w', {}, options)).toMatchObject({
      next: true,
      data: [
        {
          category: 'Art',
          total_rep: 4,
          contributor_count: 2,
          authenticated_user_contribution: null,
          top_contributors: [{ profile: { id: 'q' }, contribution: 7 }]
        }
      ]
    });
    expect(
      await displayRepCategories(
        { ...page, page: 2 },
        'w',
        { authenticationContext: AuthenticationContext.fromProfileId('p') },
        options
      )
    ).toMatchObject({
      next: false,
      data: [
        {
          category: 'Good',
          authenticated_user_contribution: 4,
          contributor_count: 1
        }
      ]
    });
    expect(
      await displayRepCategoryContributors({ ...page, page: 2 }, {}, params)
    ).toMatchObject({
      next: false,
      data: [{ profile: { id: 'p' }, contribution: -3 }]
    });
    expect(page.data).toEqual([]);
  });

  it('uses the full list across pages and replaces it on same-height rollback', async () => {
    read
      .mockResolvedValueOnce({ ...answer(votes.slice(0, 1)), next: 'cursor' })
      .mockResolvedValueOnce(answer(votes.slice(1)))
      .mockResolvedValueOnce(answer([], { root: id('8') }));
    const current = await displayRepCategoryContributors(page, {}, params);
    expect(current).toMatchObject({ next: true, data: [{ contribution: 7 }] });
    expect(await displayRepCategoryContributors(current, {}, params)).toEqual(
      page
    );
  });

  it('preserves uncategorized and empty groups consistently', async () => {
    read.mockResolvedValue(
      answer([
        { rater, waveId, value: -8, category: { id: id('0'), name: null } },
        { rater, waveId, value: 0, category: good }
      ])
    );
    expect(await displayRepCategories(page, 'w', {}, options)).toMatchObject({
      data: [{ category: '', total_rep: -8 }],
      next: false
    });
  });

  it('retains the entire authorized response on incomplete or inconsistent data', async () => {
    for (const rows of [
      [...votes, votes[0]],
      [...votes, { ...votes[0], waveId: id('8') }],
      [{ ...votes[0], category: { ...art, name: null } }],
      [{ ...votes[0], category: { ...art, name: '<invalid>' } }],
      [votes[0], { ...votes[1], category: { ...art, name: 'Other' } }],
      [votes[0], { ...votes[1], category: { ...good, name: 'art' } }],
      [{ ...votes[0], value: Number.MAX_SAFE_INTEGER }, votes[1]]
    ]) {
      read.mockResolvedValue(answer(rows));
      expect(await displayRepCategories(page, 'w', {}, options)).toBe(page);
      expect(await displayRepCategoryContributors(page, {}, params)).toBe(page);
    }
    read
      .mockResolvedValueOnce({ ...answer(votes.slice(0, 1)), next: 'cursor' })
      .mockResolvedValueOnce(answer(votes.slice(1), { root: id('8') }));
    expect(await displayRepCategories(page, 'w', {}, options)).toBe(page);
    read.mockRejectedValue(new Error('unavailable'));
    expect(await displayRepCategoryContributors(page, {}, params)).toBe(page);
  });

  it('never substitutes unknown, anonymous or mismatched contributors', async () => {
    read.mockResolvedValue(answer(votes));
    for (const profile of [
      { id: 'q', chain_id: artist, is_anonymous: true },
      { id: 'q', chain_id: rater }
    ]) {
      jest
        .mocked(identityFetcher.getOverviewsByIds)
        .mockResolvedValue({ q: profile as ApiProfileMin });
      expect(await displayRepCategories(page, 'w', {}, options)).toBe(page);
      expect(await displayRepCategoryContributors(page, {}, params)).toBe(page);
    }
    jest.mocked(chainIdResolver.toSiteIds).mockResolvedValue(new Map());
    expect(await displayRepCategories(page, 'w', {}, options)).toBe(page);
  });

  it('keeps tied contributors in site-id order, preserves zero-net categories and drops removed groups', async () => {
    const signed = {
      authenticationContext: AuthenticationContext.fromProfileId('p')
    };
    const changed = [
      { rater: artist, waveId, value: 3, category: art },
      { rater, waveId, value: 3, category: art },
      { rater, waveId, value: -4, category: good },
      { rater: artist, waveId, value: 4, category: good }
    ];
    read
      .mockResolvedValueOnce(answer(changed))
      .mockResolvedValueOnce(answer(changed.slice(2), { root: id('8') }));
    const current = await displayRepCategories(page, 'w', signed, options);
    expect(current).toMatchObject({
      next: true,
      data: [
        {
          category: 'Art',
          total_rep: 6,
          authenticated_user_contribution: 3,
          top_contributors: [{ profile: { id: 'p' }, contribution: 3 }]
        }
      ]
    });
    expect(
      await displayRepCategories(current, 'w', signed, options)
    ).toMatchObject({
      next: false,
      data: [
        {
          category: 'Good',
          total_rep: 0,
          contributor_count: 2,
          authenticated_user_contribution: -4
        }
      ]
    });
  });

  it('rejects foreign networks and unresolved signed-in identities', async () => {
    const signed = {
      authenticationContext: AuthenticationContext.fromProfileId('p')
    };
    read.mockResolvedValue(answer(votes, { network: id('7') }));
    expect(await displayRepCategories(page, 'w', signed, options)).toBe(page);
    expect(await displayRepCategoryContributors(page, {}, params)).toBe(page);
    read.mockClear();
    jest
      .mocked(toChainIdsForOutput)
      .mockImplementation(async (kind, ids) =>
        kind === 'wave' ? new Map([[ids[0], waveId]]) : new Map()
      );
    expect(await displayRepCategories(page, 'w', signed, options)).toBe(page);
    expect(read).not.toHaveBeenCalled();
  });
});
