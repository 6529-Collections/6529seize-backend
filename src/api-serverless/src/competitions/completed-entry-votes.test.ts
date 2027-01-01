import { wavesChainIndexDb as index } from '@/waves-chain-index/waves-chain-index.db';
import {
  UNKNOWN_SCAN,
  voteKey
} from '@/waves-chain-index/waves-chain-index.events';
import { chainIdResolver } from '@/chain-ids/chain-id.resolver';
import { identityReadsGatewayClient as gateway } from '@/chain-gateway/chain-gateway.client';
import { competitionAnonymityService } from '@/competitions/competition-anonymity';
import { competitionDropVotesDb as db } from '@/competitions/competition-drop-votes.db';
import { AuthenticationContext } from '@/auth-context';
import { ProfileProxyActionType } from '@/entities/IProfileProxyAction';
import { identitiesDb } from '@/identities/identities.db';
import { profileProxyApiService } from '@/api/proxies/proxy.api.service';
import {
  CompetitionCapability,
  CompetitionLifecycle,
  CompetitionEntryStatus
} from '@/entities/ICompetition';
import type {
  Competition,
  CompetitionEntry
} from '@/competitions/competition.types';
import { identityChainMirrorDb } from '@/identity-chain-mirror/identity-chain-mirror.db';
import type { RequestContext } from '@/request.context';
import { dbSupplier } from '@/sql-executor';
import { CustomTypeCaster } from '@/db/my-sql.helpers';
import { wavesChainMirrorDb as mirror } from '@/waves-chain-mirror/waves-chain-mirror.db';
import { assertWaveVisible } from '@/api/waves/wave-rep.handlers';
import { aDecisionConfig } from '@/tests/fixtures/waves-chain-mirror.objects.fixture';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import { loggerContext } from '@/logger-context';
import type { ApiCompetitionDropVoteSummary } from '@/api/generated/models/ApiCompetitionDropVoteSummary';
import type { DropEntity } from '@/entities/IDrop';
import { competitionEntryService } from './competition-entry.service';
import {
  completedSummary,
  competitionDropVoters,
  competitionDropVoteDistribution,
  competitionDropVoteLogs
} from './competition-drop-votes.service';
import { completedVotes } from './completed-entry-votes';
import { competitionRepository } from '@/competitions/competition.repository';
import { publicDecisionPage } from './public-decision-ballots';
import { ballotBoundary } from './completed-entry-vote-history';

jest.mock('@/identity-chain-mirror/chain-identity-reads', () => ({
  ...jest.requireActual('@/identity-chain-mirror/chain-identity-reads'),
  identityReadsFromChain: () => false
}));
jest.mock('@/waves-chain-index/waves-chain-mapping', () => ({
  ...jest.requireActual('@/waves-chain-index/waves-chain-mapping'),
  expectedChainNetwork: () => '0x' + 'ab'.repeat(32)
}));
jest.mock('@/waves-freeze/waves-freeze', () => ({
  ...jest.requireActual('@/waves-freeze/waves-freeze'),
  isWavesSwitchedOn: () => true
}));
jest.mock('@/api/waves/wave-rep.handlers', () => ({
  assertWaveVisible: jest.fn()
}));

jest.mock('@/sql-executor', () => ({
  ...jest.requireActual('@/sql-executor'),
  dbSupplier: jest.fn()
}));

const id = (x: number) => '0x' + x.toString(16).padStart(64, '0');
const network = '0x' + 'ab'.repeat(32);
const decision = id(99);
const target = id(98);
const wave = id(97);
const author = id(96);
const stamp = {
  network,
  height: 101,
  headHeight: 101,
  root: id(95),
  finalizedHeight: 100,
  at: 'head',
  time: 1800000000000
};
const c = {
  id: 'contest',
  wave_id: 'wave',
  chain_id: decision,
  lifecycle: 'PUBLISHED',
  config_version: 3,
  capabilities: [],
  type: 'RANK'
} as unknown as Competition;
const entry = {
  competition_id: c.id,
  wave_id: 'wave',
  drop_id: 'drop',
  status: CompetitionEntryStatus.ACTIVE,
  won_at: null,
  config_version: 3,
  submitter_id: 'submitter'
} as CompetitionEntry;
const drop = { wave_id: 'wave', id: 'drop' } as DropEntity;
const anon = {} as RequestContext;
function context(proxy: boolean, allowed = true) {
  return {
    authenticationContext: new AuthenticationContext({
      authenticatedWallet: '0x' + '17'.repeat(20),
      authenticatedProfileId: 'profile-2',
      roleProfileId: proxy ? 'profile-1' : null,
      activeProxyActions:
        proxy && allowed
          ? [
              {
                id: 'read',
                type: ProfileProxyActionType.READ_WAVE,
                credit_amount: null,
                credit_spent: null
              }
            ]
          : []
    })
  } as RequestContext;
}
const ctx = context(true);
const base = { user_vote: 2, rank: 7 } as ApiCompetitionDropVoteSummary;
const site = {
  id: 'wave',
  is_direct_message: false,
  parent_wave_id: null,
  visibility_group_id: null
};
const voters = (page: number) =>
  competitionDropVoters(
    drop,
    { page, page_size: 2, sort_direction: 'DESC' },
    ctx
  );
const read = () => completedVotes(c, entry, ctx, async (snapshot) => snapshot);
let votes: number[];
let branch = stamp.root;
let mismatch = false;
let locked = false;
let grouped = false;
let incomplete = false;
let announced = 0;
let presentation: unknown;
function update(next: number[]) {
  votes = next;
  announced = next.reduce((n, v) => n + v, 0);
}
function profiles(ids: readonly string[]) {
  return Object.fromEntries(ids.map((profile) => [profile, { profile }]));
}
beforeEach(() => {
  presentation = [];
  branch = stamp.root;
  mismatch = false;
  incomplete = false;
  update([9]);
  jest
    .spyOn(loggerContext, 'setWaveDisplay')
    .mockImplementation(() => undefined);
  jest.mocked(assertWaveVisible).mockResolvedValue(site as never);
  locked = false;
  grouped = false;
  jest.mocked(dbSupplier).mockReturnValue({
    execute: async () => [
      {
        ...c,
        execution_mode: 'DISABLED',
        legacy_wave_id: null,
        participation_config: {
          anonymous_submissions: false,
          group_id: null
        },
        voting_config: { group_id: null },
        decision_config: { time_lock_ms: null },
        presentation_config: presentation
      }
    ]
  } as never);
  jest.spyOn(chainIdResolver, 'toChainIds').mockResolvedValue(
    new Map([
      ['drop', target],
      ['wave', wave],
      ['profile-1', id(1)],
      ['profile-2', id(2)]
    ]) as never
  );
  jest
    .spyOn(identitiesDb, 'getProfileIdByWallet')
    .mockResolvedValue('profile-2');
  jest
    .spyOn(profileProxyApiService, 'hasActiveProxyAction')
    .mockResolvedValue(true);
  jest
    .spyOn(competitionAnonymityService, 'hiddenDropIds')
    .mockResolvedValue(new Set<string>());
  jest.spyOn(identityChainMirrorDb, 'getState').mockResolvedValue({
    chain_id: network,
    next_height: 101,
    sync_phase: null,
    events_rebuild_height: null
  } as never);
  jest
    .spyOn(mirror, 'profilesOfPrincipals')
    .mockImplementation(
      async (ids) =>
        new Map(
          ids.map(
            (p) =>
              [
                p,
                p === author
                  ? 'submitter'
                  : 'profile-' + parseInt(p.slice(-2), 16)
              ] as const
          )
        )
    );
  jest.spyOn(gateway, 'getHead').mockResolvedValue({
    ready: true,
    network,
    headHeight: 101,
    finalizedHeight: 100
  } as never);
  jest.spyOn(gateway, 'read').mockImplementation(async (path) => {
    const group = { groupId: id(0), version: 0 };
    const current = { ...stamp, root: branch };
    if (path === '/v1/waves/' + wave)
      return {
        read: current,
        data: {
          waveId: wave,
          status: 'open',
          membersOnly: grouped,
          readGroup: group
        }
      } as never;
    if (path === '/v1/decisions/' + decision)
      return {
        read: current,
        data: {
          decisionId: decision,
          waveId: wave,
          origin: 'native',
          status: 'published',
          configVersion: 3,
          kind: 'rank',
          frozen: true,
          livePauses: 0,
          submitGroup: group,
          voteGroup: group,
          config: aDecisionConfig({ timeLock: locked ? '500' : '0' })
        }
      } as never;
    if (path === '/v1/decisions/' + decision + '/entries')
      return {
        read: current,
        next: null,
        data: [
          {
            entryId: target,
            author,
            decisionId: decision,
            total: String(announced),
            status: 'active',
            origin: 'native'
          }
        ]
      } as never;
    const rows = path.endsWith('/votes');
    const root = rows && mismatch ? id(44) : branch;
    return {
      read: { ...stamp, root },
      next: rows && incomplete ? 'repeat' : null,
      data: rows
        ? votes.map((vote, i) => ({
            voter: id(i + 1),
            entryId: target,
            decisionId: decision,
            value: String(vote),
            updatedHeight: 101
          }))
        : {
            origin: 'native',
            entryId: target,
            decisionId: decision,
            author,
            status: 'active',
            score: String(announced),
            total: String(announced)
          }
    } as never;
  });
  jest
    .spyOn(competitionEntryService, 'getDropContext')
    .mockResolvedValue({ entry, competition: c } as never);
  jest
    .spyOn(identityFetcher, 'getOverviewsByIds')
    .mockImplementation(async (ids) => profiles(ids) as never);
  jest
    .spyOn(identityFetcher, 'getApiIdentityOverviewsByIds')
    .mockImplementation(async (ids) => profiles(ids) as never);
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

it('follows the acting profile and replaces a completed branch at the same height without modifying signing state', async () => {
  update([9, -3]);
  expect(await completedSummary(c, entry, ctx, base)).toMatchObject({
    rating: 6,
    realtime_rating: 6,
    rating_prediction: 6,
    raters_count: 2,
    rank: 7,
    user_vote: 2,
    completed_user_vote: 9
  });
  expect(await completedSummary(c, entry, anon, base)).not.toHaveProperty(
    'completed_user_vote'
  );
  branch = id(45);
  update([0, 3]);
  expect(await completedSummary(c, entry, ctx, base)).toMatchObject({
    rating: 3,
    raters_count: 1,
    user_vote: 2,
    completed_user_vote: 0
  });
  expect(base).toEqual({ user_vote: 2, rank: 7 });
  branch = id(46);
  update([]);
  expect(await voters(1)).toEqual({ count: 0, data: [], next: false, page: 1 });
  expect(await competitionDropVoteDistribution(drop, ctx)).toEqual([]);
  expect(loggerContext.setWaveDisplay).toHaveBeenCalledWith('completed');
});
it('requires a verified account and current proxy grant for a personal field', async () => {
  update([9, -3]);
  const viewer = context(false);
  expect(await completedSummary(c, entry, viewer, base)).toMatchObject({
    completed_user_vote: -3,
    user_vote: 2
  });
  expect(profileProxyApiService.hasActiveProxyAction).not.toHaveBeenCalled();
  expect(
    await completedSummary(c, entry, context(true, false), base)
  ).not.toHaveProperty('completed_user_vote');
  jest
    .mocked(profileProxyApiService.hasActiveProxyAction)
    .mockResolvedValueOnce(false);
  expect(await completedSummary(c, entry, ctx, base)).not.toHaveProperty(
    'completed_user_vote'
  );
  expect(profileProxyApiService.hasActiveProxyAction).toHaveBeenCalledWith({
    granted_by_profile_id: 'profile-1',
    granted_to_profile_id: 'profile-2',
    action: ProfileProxyActionType.READ_WAVE
  });
  jest
    .mocked(profileProxyApiService.hasActiveProxyAction)
    .mockRejectedValueOnce(new Error('unavailable'));
  expect(await completedSummary(c, entry, ctx, base)).not.toHaveProperty(
    'completed_user_vote'
  );
  jest
    .mocked(identitiesDb.getProfileIdByWallet)
    .mockResolvedValueOnce('changed');
  expect(await completedSummary(c, entry, viewer, base)).not.toHaveProperty(
    'completed_user_vote'
  );
  jest.mocked(chainIdResolver.toChainIds).mockResolvedValue(
    new Map([
      ['drop', target],
      ['wave', wave],
      ['profile-2', id(1)]
    ]) as never
  );
  expect(await completedSummary(c, entry, viewer, base)).not.toHaveProperty(
    'completed_user_vote'
  );
});
it('keeps tie order, top five, both sign totals and terminal pages coherent', async () => {
  update([10, -10, -8, 8, -7, 7, -5, 4]);
  const pages = await Promise.all([1, 2, 3, 4, 5].map(voters));
  expect(pages.map((p) => p.next)).toEqual([true, true, true, false, false]);
  expect(pages.flatMap((p) => p.data).map((r) => r.vote)).toEqual(votes);
  const summary = await completedSummary(c, entry, ctx, base);
  expect(summary?.top_raters?.map((r) => r.rating)).toEqual([
    10, -10, -8, 8, -7
  ]);
  const distribution = await competitionDropVoteDistribution(drop, ctx);
  expect(distribution.map((v) => v.vote)).toEqual(votes.slice(0, 6));
  expect(
    distribution.every(
      (v) => v.positive_total === 29 && v.negative_total === -30
    )
  ).toBe(true);
});
it('rejects inconsistent roots, incomplete lists, totals and ambiguous identities', async () => {
  mismatch = true;
  expect(await read()).toBeNull();
  mismatch = false;
  incomplete = true;
  expect(await read()).toBeNull();
  incomplete = false;
  announced++;
  expect(await read()).toBeNull();
  update([1, 2]);
  jest
    .mocked(mirror.profilesOfPrincipals)
    .mockResolvedValueOnce(new Map([[author, 'submitter']]))
    .mockResolvedValueOnce(
      new Map([
        [id(1), 'a'],
        [id(2), 'a']
      ])
    );
  expect(await read()).toBeNull();
});
it('defers hidden, direct, grouped, locked or already decided entries to the existing authorized result', async () => {
  for (const change of [
    { is_direct_message: true },
    { visibility_group_id: 'group' },
    { parent_wave_id: 'parent' }
  ]) {
    jest
      .mocked(assertWaveVisible)
      .mockResolvedValueOnce({ ...site, ...change } as never);
    expect(await read()).toBeNull();
  }
  expect(
    await completedVotes(
      c,
      { ...entry, status: CompetitionEntryStatus.WINNER },
      ctx,
      async () => 1
    )
  ).toBeNull();
  jest
    .mocked(competitionAnonymityService.hiddenDropIds)
    .mockResolvedValueOnce(new Set(['drop']));
  expect(await read()).toBeNull();
  expect(gateway.read).not.toHaveBeenCalled();
  locked = true;
  expect(await read()).toBeNull();
  locked = false;
  grouped = true;
  expect(await read()).toBeNull();
  expect(
    jest
      .mocked(gateway.read)
      .mock.calls.every(([path]) => !path.endsWith('/votes'))
  ).toBe(true);
});
it('retains access denial ahead of all reads and never manufactures an event for an unknown entry', async () => {
  jest
    .mocked(competitionEntryService.getDropContext)
    .mockRejectedValue(new Error('not visible'));
  const durable = jest.spyOn(db, 'logs');
  await expect(voters(1)).rejects.toThrow('not visible');
  await expect(
    competitionDropVoteLogs(
      drop,
      { offset: 0, limit: 50, sort_direction: 'DESC' },
      anon
    )
  ).rejects.toThrow('not visible');
  expect(durable).not.toHaveBeenCalled();
  expect(gateway.read).not.toHaveBeenCalled();
});
it('rejects ineligible entries before any readiness, gateway or database read', async () => {
  const project = jest.fn(async () => 1);
  const cases: [Competition, CompetitionEntry][] = [
    [{ ...c, capabilities: [CompetitionCapability.MAIN_STAGE] }, entry],
    [{ ...c, lifecycle: CompetitionLifecycle.ENDED }, entry],
    [{ ...c, config_version: 4 }, entry],
    [{ ...c, wave_id: 'other' }, entry],
    [{ ...c, id: 'other' }, entry],
    [c, { ...entry, won_at: 1 }],
    [c, { ...entry, status: CompetitionEntryStatus.WITHDRAWN }]
  ];
  for (const [competition, candidate] of cases) {
    expect(
      await completedVotes(competition, candidate, ctx, project)
    ).toBeNull();
  }
  expect(gateway.getHead).not.toHaveBeenCalled();
  expect(gateway.read).not.toHaveBeenCalled();
  expect(identityChainMirrorDb.getState).not.toHaveBeenCalled();
  expect(assertWaveVisible).not.toHaveBeenCalled();
  expect(chainIdResolver.toChainIds).not.toHaveBeenCalled();
  expect(dbSupplier).not.toHaveBeenCalled();
  expect(project).not.toHaveBeenCalled();
});

it('does not contact the gateway when the accessible Wave is restricted', async () => {
  for (const change of [
    { is_direct_message: true },
    { visibility_group_id: 'group' },
    { parent_wave_id: 'parent' }
  ]) {
    jest
      .mocked(assertWaveVisible)
      .mockResolvedValueOnce({ ...site, ...change } as never);
    expect(await read()).toBeNull();
  }
  expect(gateway.getHead).not.toHaveBeenCalled();
  expect(gateway.read).not.toHaveBeenCalled();
  expect(identityChainMirrorDb.getState).not.toHaveBeenCalled();
});

it('drops a completed page when the head root changes during projection despite unchanged readiness', async () => {
  historyState();
  const mark = jest.spyOn(loggerContext, 'setVoteStamp');
  jest.spyOn(gateway, 'getCompletedChanges').mockResolvedValue({
    read: stamp,
    blocks: [],
    head: []
  } as never);
  jest.mocked(db.logs).mockImplementationOnce(async () => {
    branch = id(66);
    return [];
  });
  await history();
  expect(db.logs).toHaveBeenCalledTimes(2);
  expect(db.logs).toHaveBeenLastCalledWith(entry, 0, 50, 'DESC', ctx);
  expect(mark).not.toHaveBeenCalled();
  expect(loggerContext.setWaveDisplay).toHaveBeenLastCalledWith('finalized');
  jest.mocked(gateway.getCompletedChanges).mockResolvedValue({
    read: { ...stamp, root: branch },
    blocks: [],
    head: []
  } as never);
  await history();
  expect(mark).toHaveBeenCalledWith(network + ':101:' + branch);
  expect(loggerContext.setWaveDisplay).toHaveBeenLastCalledWith('completed');
});

it('skips an unready gateway and accepts the next complete head without caching a failure', async () => {
  jest.mocked(gateway.getHead).mockResolvedValueOnce({ ready: false } as never);
  expect(await read()).toBeNull();
  expect(identityChainMirrorDb.getState).not.toHaveBeenCalled();
  expect(gateway.read).not.toHaveBeenCalled();
  update([3]);
  const next = { ...stamp, height: 102, headHeight: 102, root: id(55) };
  jest
    .mocked(gateway.getHead)
    .mockResolvedValue({ ...next, ready: true } as never);
  const original = jest.mocked(gateway.read).getMockImplementation()!;
  jest
    .mocked(gateway.read)
    .mockImplementation(async (path, params, options) => {
      const result = await original(path, params, options);
      return { ...result, read: next } as never;
    });
  expect((await read())?.scope.read).toEqual(next);
});

it('rejects a different same-height wave or decision before reading any votes', async () => {
  const original = jest.mocked(gateway.read).getMockImplementation()!;
  for (const mismatchPath of [
    '/v1/waves/' + wave,
    '/v1/decisions/' + decision
  ]) {
    jest
      .mocked(gateway.read)
      .mockImplementation(async (path, params, options) => {
        const result = await original(path, params, options);
        return (
          path === mismatchPath
            ? { ...result, read: { ...stamp, root: id(55) } }
            : result
        ) as never;
      });
    expect(await read()).toBeNull();
  }
  expect(
    jest
      .mocked(gateway.read)
      .mock.calls.some(([path]) => path.endsWith('/votes'))
  ).toBe(false);
});

it('never issues follow-up reads after a timed-out visibility check settles', async () => {
  jest.useFakeTimers();
  try {
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => {
      finish = resolve;
    });
    jest.mocked(assertWaveVisible).mockImplementationOnce(async () => {
      await wait;
      return site as never;
    });
    const result = read();
    await jest.advanceTimersByTimeAsync(1800);
    expect(await result).toBeNull();
    expect(assertWaveVisible).toHaveBeenCalledTimes(1);
    finish();
    await jest.advanceTimersByTimeAsync(1);
    expect(chainIdResolver.toChainIds).not.toHaveBeenCalled();
    expect(gateway.read).not.toHaveBeenCalled();
    expect(identityChainMirrorDb.getState).not.toHaveBeenCalled();
    expect(gateway.getHead).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});
it('binds each completed page to its own network, height and root', async () => {
  historyState();
  const mark = jest.spyOn(loggerContext, 'setVoteStamp');
  await voters(1);
  expect(mark).toHaveBeenLastCalledWith(network + ':101:' + stamp.root);
  branch = id(44);
  jest.spyOn(gateway, 'getCompletedChanges').mockResolvedValue({
    read: { ...stamp, root: branch },
    blocks: [],
    head: []
  } as never);
  await history();
  expect(mark).toHaveBeenLastCalledWith(network + ':101:' + branch);
  incomplete = true;
  await history();
  expect(mark).toHaveBeenCalledTimes(2);
});
function historyState(cursorHeight = 100) {
  const state = {
    network,
    lastFullAt: 1000,
    lastError: null,
    fullPhase: null,
    generation: 2,
    trustFrom: 1,
    feedPart: 0,
    feedNext: 101,
    eventsNext: 101,
    scanState: UNKNOWN_SCAN,
    voteRereads: { entries: [], votes: [] }
  };
  const applied = {
    network,
    fullRunning: false,
    lastError: null,
    indexGeneration: 2,
    retryIds: [],
    replayFrom: {},
    voteTimeWaits: {},
    lastFullAt: 1000,
    eventsCursor: cursorHeight + ':0@' + network
  };
  jest.spyOn(index, 'loadState').mockResolvedValue(state as never);
  jest.spyOn(mirror, 'loadState').mockResolvedValue(applied as never);
  jest.spyOn(mirror, 'decisionVoteEvents').mockResolvedValue([]);
  jest.spyOn(index, 'eventObjects').mockResolvedValue({
    entries: new Map([[target, { decisionId: decision }]]),
    decisions: new Map()
  } as never);
  jest.spyOn(index, 'eventVotes').mockResolvedValue(new Map());
  jest.spyOn(db, 'logs').mockResolvedValue([]);
  return state;
}
function decisionState(cursorHeight = 100) {
  const state = historyState(cursorHeight);
  jest
    .spyOn(competitionRepository, 'listNativeEntries')
    .mockResolvedValue({ data: [entry], has_more: false, next_cursor: null });
  jest
    .spyOn(index, 'readEvents')
    .mockResolvedValue({ network, events: [], appliedHeight: 100, next: null });
  const rows = jest.mocked(dbSupplier)().execute;
  jest.mocked(dbSupplier).mockReturnValue({
    execute: (sql: string) => {
      if (sql.includes('generation')) return Promise.resolve([]);
      if (sql.includes('WINNER')) return Promise.resolve([]);
      return rows(sql, {});
    }
  } as never);
  jest.spyOn(gateway, 'getCompletedChanges').mockImplementation(
    async () =>
      ({
        read: { ...stamp, root: branch },
        blocks: [],
        head: [
          {
            height: 101,
            time: stamp.time,
            records: [
              {
                family: '0x0603',
                key: 'entry',
                keyFields: { entryId: target },
                value: 'entry',
                valueFields: {
                  decisionId: decision,
                  author,
                  total: String(announced),
                  status: 1
                }
              },
              {
                family: '0x0607',
                key: 'ballot',
                keyFields: {
                  decisionId: decision,
                  entryId: target,
                  voter: id(1)
                },
                value: 'vote',
                valueFields: { value: String(announced), updatedHeight: 101 }
              }
            ]
          }
        ]
      }) as never
  );
  return state;
}

const customRules = {
  data_key: 'wave_display.rules.custom',
  data_value: 'Public entry guidelines'
};
const card = (recipe: unknown) => ({
  data_key: 'wave_display.proposals.card_recipe',
  data_value: JSON.stringify(recipe)
});
const summary = {
  version: 1,
  layout: 'summary',
  excerpt_max_characters: 120,
  show_media_thumbnail: false
};

it.each([
  { version: 1, layout: 'full' },
  summary,
  { ...summary, excerpt_max_characters: 1000, show_media_thumbnail: true }
])(
  'accepts public rules with a known presentation %j while keeping the scope checks',
  async (recipe) => {
    decisionState();
    presentation = JSON.stringify([customRules, card(recipe)]);
    const page = () =>
      publicDecisionPage(
        async () => c,
        anon,
        async (view) => view
      );
    const result = await page();
    expect(result?.voters).toEqual([
      { profile_id: 'profile-1', votes: 9, credit_spent: 9 }
    ]);
    expect(result?.tail.changes).toHaveLength(1);
    grouped = true;
    expect(await page()).toBeNull();
    grouped = false;
    locked = true;
    expect(await page()).toBeNull();
  }
);

it('accepts presentation text at each size limit and rejects one character over', async () => {
  decisionState();
  const visible = (rulesLength: number, cardLength: number) => {
    presentation = [
      { ...customRules, data_value: 'x'.repeat(rulesLength) },
      {
        ...card(summary),
        data_value: card(summary).data_value.padEnd(cardLength)
      }
    ];
    return publicDecisionPage(
      async () => c,
      anon,
      async () => true
    );
  };
  expect(await visible(2000, 50000)).toBe(true);
  expect(await visible(2001, 50000)).toBeNull();
  expect(await visible(2000, 50001)).toBeNull();
});

it.each([
  { items: [customRules, customRules] },
  { items: [{ ...customRules, data_value: ' ' }] },
  { items: [{ ...customRules, data_value: 3 }] },
  { items: [{ ...customRules, mask: true }] },
  { items: [{ ...customRules, data_key: 'hide_score' }] },
  { items: [{ ...card(summary), data_value: 'invalid' }] },
  { items: [card({ ...summary, version: 2 })] },
  { items: [card({ ...summary, layout: 'hidden' })] },
  { items: [card({ ...summary, layout: 'full' })] },
  { items: [card({ ...summary, mask: true })] },
  { items: [card({ ...summary, show_media_thumbnail: 1 })] },
  { items: [card({ ...summary, excerpt_max_characters: 119 })] },
  { items: [card({ ...summary, excerpt_max_characters: 200.5 })] },
  { items: [card({ ...summary, excerpt_max_characters: 1001 })] }
])(
  'withholds completed votes and edits for unknown presentation %j',
  async ({ items }) => {
    decisionState();
    presentation = items;
    const project = jest.fn(async () => true);
    expect(await publicDecisionPage(async () => c, anon, project)).toBeNull();
    expect(project).not.toHaveBeenCalled();
  }
);

it('keeps exact MySQL flag semantics, including null and absent direct-message evidence', async () => {
  decisionState();
  const cast = CustomTypeCaster as (
    field: { type: string; string: () => string | null },
    next: () => unknown
  ) => unknown;
  const page = (value: unknown) => {
    jest.mocked(assertWaveVisible).mockResolvedValue({
      ...site,
      is_direct_message: value
    } as never);
    return publicDecisionPage(
      async () => c,
      anon,
      async () => true
    );
  };
  const flag = (raw: string | null) =>
    cast({ type: 'TINY', string: () => raw }, () => raw);
  expect(await page(flag('0'))).toBe(true);
  expect(await page(flag('1'))).toBeNull();
  expect(await page(flag(null))).toBeNull();
  expect(await page(undefined)).toBeNull();
  expect(await page(0)).toBeNull();
});

it('writes only one closed outcome per page, without errors or identities', async () => {
  decisionState();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    AWS_LAMBDA_FUNCTION_NAME: 'test'
  });
  const writer = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
  expect(
    await publicDecisionPage(
      async () => c,
      anon,
      async () => true
    )
  ).toBe(true);
  expect(
    await publicDecisionPage(
      async () => c,
      anon,
      async () => {
        throw new Error('never log this value');
      }
    )
  ).toBeNull();
  grouped = true;
  expect(
    await publicDecisionPage(
      async () => c,
      anon,
      async () => true
    )
  ).toBeNull();
  const lines = writer.mock.calls.filter(
    ([line]) => typeof line === 'string' && line.includes('DecisionVoteRead')
  );
  expect(lines).toEqual(
    ['completed', 'page', 'wave_policy'].map((stage) => [
      JSON.stringify({ DecisionVoteRead: stage }) + '\n'
    ])
  );
  grouped = false;
  writer.mockImplementationOnce(() => {
    throw new Error('unavailable');
  });
  expect(
    await publicDecisionPage(
      async () => c,
      anon,
      async () => true
    )
  ).toBe(true);
});

it('projects signed-out decision ballots and actual edits, including a replacement at the same height', async () => {
  decisionState();
  const stamps = jest
    .spyOn(loggerContext, 'setVoteStamp')
    .mockImplementation(() => undefined);
  const page = () =>
    publicDecisionPage(
      async () => c,
      anon,
      async (view) => view
    );
  const first = await page();
  expect(first?.voters).toEqual([
    { profile_id: 'profile-1', votes: 9, credit_spent: 9 }
  ]);
  expect(first?.tail.changes).toHaveLength(1);
  expect(first?.tail.changes[0]).toMatchObject({
    previous_value: 0,
    value: 9,
    occurred_at: stamp.time
  });
  expect(stamps.mock.calls[0][0].split(':')).toEqual([
    network,
    '101',
    stamp.root,
    expect.stringMatching(/^[0-9a-f]{64}$/)
  ]);
  // Materializing a formerly pending edit changes the boundary even at the same root.
  const sameHead = await publicDecisionPage(
    async () => c,
    anon,
    async (view) => {
      view.tail.included.push(0);
      return view;
    }
  );
  expect(sameHead?.voters).toEqual(first?.voters);
  expect(stamps.mock.calls[1][0].split(':').slice(0, 3)).toEqual([
    network,
    '101',
    stamp.root
  ]);
  expect(stamps.mock.calls[1][0]).not.toBe(stamps.mock.calls[0][0]);
  branch = id(89);
  update([-4]);
  expect((await page())?.voters).toEqual([
    { profile_id: 'profile-1', votes: -4, credit_spent: 4 }
  ]);
  expect(stamps.mock.calls[2][0].split(':')[2]).toBe(branch);
});

function sparseState() {
  const state = decisionState(98);
  state.eventsNext = 99;
  return state;
}

const decisionView = () =>
  publicDecisionPage(
    async () => c,
    anon,
    async (view) => view
  );

it('certifies sparse and explicit empty finalized heights without dropping the head ballot', async () => {
  const state = sparseState();
  const mark = jest
    .spyOn(loggerContext, 'setVoteStamp')
    .mockImplementation(() => undefined);
  const sparse = await decisionView();
  expect(sparse?.voters).toEqual([
    { profile_id: 'profile-1', votes: 9, credit_spent: 9 }
  ]);
  expect(sparse?.tail.changes).toHaveLength(1);
  expect(sparse?.tail.from).toBe(101);
  expect(gateway.getCompletedChanges).toHaveBeenCalledWith(99, {
    network,
    families: expect.arrayContaining([
      '0x0401',
      '0x0506',
      '0x0607',
      '0x0612',
      '0x0701'
    ])
  });
  const read = jest.mocked(gateway.getCompletedChanges);
  const normal = read.getMockImplementation()!;
  read.mockImplementationOnce(
    async (...args) =>
      ({
        ...(await normal(...args)),
        blocks: [{ height: 99, complete: true, recordsFrom: 0, records: [] }]
      }) as never
  );
  expect(await decisionView()).toEqual(sparse);
  expect(mark.mock.calls[1][0]).toEqual(mark.mock.calls[0][0]);
  state.eventsNext++;
  expect(await decisionView()).toEqual(sparse);
  expect(mark.mock.calls[2][0]).not.toEqual(mark.mock.calls[0][0]);
});

it('uses the same certified sparse prefix for selected-entry history', async () => {
  sparseState();
  await history();
  expect(loggerContext.setWaveDisplay).toHaveBeenLastCalledWith('completed');
  expect(db.logs).toHaveBeenCalledWith(
    entry,
    0,
    50,
    'DESC',
    ctx,
    expect.objectContaining({
      network,
      from: 101,
      changes: [expect.objectContaining({ old_vote: 0, new_vote: 9 })]
    })
  );
});

it.each([
  {
    blocks: [
      {
        height: 99,
        complete: true,
        recordsFrom: 0,
        records: [{ family: '0x0401' }]
      }
    ]
  },
  { blocks: [{ height: 100, complete: false, records: [] }] },
  {
    blocks: [
      { height: 100, complete: true, recordsFrom: 0, records: [] },
      { height: 100, complete: true, recordsFrom: 0, records: [] }
    ]
  },
  { blocks: [{ height: 98, complete: true, recordsFrom: 0, records: [] }] },
  { head: null },
  { read: { ...stamp, finalizedHeight: 99 } },
  { read: { ...stamp, root: id(77) } }
])('refuses unproven feed coverage %j on both views', async (bad) => {
  sparseState();
  jest.mocked(gateway.getCompletedChanges).mockResolvedValue({
    read: stamp,
    blocks: [],
    head: [],
    ...bad
  } as never);
  expect(await decisionView()).toBeNull();
  await history();
  expect(db.logs).toHaveBeenLastCalledWith(entry, 0, 50, 'DESC', ctx);
  expect(loggerContext.setWaveDisplay).toHaveBeenLastCalledWith('finalized');
});

it.each([
  { feedPart: 1 },
  { eventsNext: 98 },
  { eventsNext: 102 },
  { eventsNext: null },
  { feedNext: 102 },
  { feedNext: null },
  { trustFrom: 3 },
  { fullPhase: 'decisions' },
  { lastError: 'retry' },
  { voteRereads: { entries: [target], votes: [] } },
  { voteRereads: { entries: [], votes: ['pending'] } }
])('never repairs an unsafe cursor or reread %j', async (bad) => {
  Object.assign(sparseState(), bad);
  expect(await decisionView()).toBeNull();
  expect(gateway.getCompletedChanges).not.toHaveBeenCalled();
});

it('rechecks both boundaries even if the source root and applied height stay stable', async () => {
  const state = sparseState();
  const project = jest.fn(async () => {
    state.eventsNext++;
    return true;
  });
  expect(await publicDecisionPage(async () => c, anon, project)).toBeNull();
  expect(project).toHaveBeenCalledTimes(1);
});

it('never labels a partial, private, inconsistent or moved decision page completed', async () => {
  const state = decisionState();
  const project = jest.fn(async () => true);
  const page = () => publicDecisionPage(async () => c, anon, project);
  jest.mocked(competitionRepository.listNativeEntries).mockResolvedValueOnce({
    data: [entry],
    has_more: true,
    next_cursor: 'next'
  });
  expect(await page()).toBeNull();
  grouped = true;
  expect(await page()).toBeNull();
  grouped = false;
  incomplete = true;
  expect(await page()).toBeNull();
  incomplete = false;
  jest.mocked(index.readEvents).mockResolvedValueOnce({
    network,
    events: [],
    appliedHeight: 99,
    next: null
  });
  expect(await page()).toBeNull();
  expect(project).not.toHaveBeenCalled();
  project.mockImplementationOnce(async () => {
    state.eventsNext++;
    return true;
  });
  expect(await page()).toBeNull();
  expect(project).toHaveBeenCalledTimes(1);
});

it('bounds the quiet interval independently of the event limit', async () => {
  historyState();
  const snapshot = await read();
  if (!snapshot) throw new Error('No snapshot');
  const scope = {
    ...snapshot.scope,
    read: {
      ...snapshot.scope.read,
      finalizedHeight: 1050,
      height: 1051,
      headHeight: 1051
    }
  };
  const state = { ...(await index.loadState()), feedNext: 1051 };
  expect(ballotBoundary(state, scope)).toEqual({ from: 1051, eventsNext: 101 });
  expect(ballotBoundary({ ...state, eventsNext: 100 }, scope)).toBeNull();
});

function history() {
  return competitionDropVoteLogs(
    drop,
    { offset: 0, limit: 50, sort_direction: 'DESC' },
    ctx
  );
}
it('passes the remaining milliseconds to SQL and discards a late query without more index work', async () => {
  jest.useFakeTimers();
  try {
    historyState();
    jest.spyOn(gateway, 'getCompletedChanges').mockImplementation(async () => {
      jest.setSystemTime(Date.now() + 375);
      return { read: stamp, blocks: [], head: [] } as never;
    });
    jest.mocked(db.logs).mockImplementationOnce(async () => {
      jest.setSystemTime(Date.now() + 1425);
      return [];
    });
    await history();
    expect(db.logs).toHaveBeenNthCalledWith(
      1,
      entry,
      0,
      50,
      'DESC',
      ctx,
      expect.objectContaining({ timeoutMs: 1425 })
    );
    expect(db.logs).toHaveBeenNthCalledWith(2, entry, 0, 50, 'DESC', ctx);
    expect(index.loadState).toHaveBeenCalledTimes(1);
    expect(identityChainMirrorDb.getState).toHaveBeenCalledTimes(1);
    expect(loggerContext.setWaveDisplay).toHaveBeenLastCalledWith('finalized');
  } finally {
    jest.useRealTimers();
  }
});
it('falls back to committed history on a same-height replacement or an index move during the read', async () => {
  const state = historyState();
  jest.spyOn(gateway, 'getCompletedChanges').mockResolvedValue({
    read: { ...stamp, root: id(70) },
    blocks: [],
    head: []
  } as never);
  await history();
  expect(db.logs).toHaveBeenLastCalledWith(entry, 0, 50, 'DESC', ctx);
  expect(loggerContext.setWaveDisplay).toHaveBeenLastCalledWith('finalized');
  jest.mocked(gateway.getCompletedChanges).mockResolvedValue({
    read: stamp,
    blocks: [],
    head: []
  } as never);
  jest
    .mocked(index.loadState)
    .mockResolvedValueOnce(state as never)
    .mockResolvedValueOnce({
      ...state,
      eventsNext: 102,
      feedNext: 102
    } as never);
  await history();
  expect(db.logs).toHaveBeenLastCalledWith(entry, 0, 50, 'DESC', ctx);
  expect(loggerContext.setWaveDisplay).toHaveBeenLastCalledWith('finalized');
});

it.each([
  [0, 9],
  [9, -3],
  [9, 0]
])(
  'projects a real event from %i to %i without modifying durable rows',
  async (prior, next) => {
    historyState();
    update([next]);
    if (prior !== 0)
      jest
        .mocked(index.eventVotes)
        .mockResolvedValue(
          new Map([
            [
              voteKey(decision, target, id(1)),
              { value: String(prior), updatedHeight: 100, generation: 2 }
            ]
          ]) as never
        );
    const time = 1800000000000;
    const records = [
      {
        family: '0x0603',
        key: '0x0603',
        keyFields: { entryId: target },
        value: '0x01',
        valueFields: {
          status: 1,
          total: String(next),
          decisionId: decision,
          author
        }
      },
      {
        family: '0x0607',
        key: '0x0607',
        keyFields: { entryId: target, decisionId: decision, voter: id(1) },
        value: next ? '0x01' : null,
        valueFields: next ? { value: String(next), updatedHeight: 101 } : null
      }
    ];
    jest.spyOn(gateway, 'getCompletedChanges').mockResolvedValue({
      read: stamp,
      blocks: [],
      head: [{ height: 101, time, root: stamp.root, slot: 101, records }]
    } as never);
    await history();
    expect(loggerContext.setWaveDisplay).toHaveBeenLastCalledWith('completed');
    expect(db.logs).toHaveBeenCalledTimes(1);
    expect(db.logs).toHaveBeenCalledWith(entry, 0, 50, 'DESC', ctx, {
      network,
      from: 101,
      timeoutMs: expect.any(Number),
      changes: [
        {
          height: 101,
          seq: expect.any(Number),
          voter_profile_id: 'profile-1',
          created_at: time,
          old_vote: prior,
          new_vote: next
        }
      ]
    });
  }
);
