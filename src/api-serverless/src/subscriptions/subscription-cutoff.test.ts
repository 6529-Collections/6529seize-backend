import {
  MEMES_CONTRACT,
  SUBSCRIPTIONS_BALANCES_TABLE,
  SUBSCRIPTIONS_MODE_TABLE,
  SUBSCRIPTIONS_NFTS_FINAL_TABLE,
  SUBSCRIPTIONS_NFTS_TABLE
} from '@/constants';
import { getMaxMemeId } from '@/nftsLoop/db.nfts';
import { sqlExecutor } from '@/sql-executor';
import { makeChoice } from '@/subscriptions-identity/identity/identity-choices';
import { fetchSubscriptionEligibilityForecast } from '@/subscriptionsDaily/subscription-eligibility.db';
import {
  fetchDetailsForConsolidationKey,
  fetchUpcomingMemeSubscriptions,
  fetchUpcomingMemeSubscriptionStatusForConsolidationKey,
  fetchMemeSubscriptionCount,
  updateSubscriptionMode,
  updateSubscription,
  updateSubscriptionCount
} from './api.subscriptions.db';
import { getSubscriptionCutoffMemeId } from './subscription-cutoff';

jest.mock('@/db-api', () => ({}));
jest.mock('@/nftsLoop/db.nfts', () => ({ getMaxMemeId: jest.fn() }));
jest.mock('@/sql-executor', () => ({
  sqlExecutor: {
    execute: jest.fn(),
    oneOrNull: jest.fn(),
    executeNativeQueriesInTransaction: jest.fn()
  }
}));
jest.mock('@/subscriptionsDaily/db.subscriptions', () => ({
  fetchSubscriptionEligibilityForKeys: jest.fn().mockResolvedValue(new Map())
}));
jest.mock('@/subscriptionsDaily/subscription-eligibility.db', () => ({
  ...jest.requireActual('@/subscriptionsDaily/subscription-eligibility.db'),
  fetchSubscriptionEligibilityForecast: jest.fn()
}));
jest.mock('@/subscription-coverage/subscription-coverage-dirty', () => ({
  markSubscriptionCoverageDirty: jest.fn()
}));
jest.mock('@/subscriptions-identity/timeline/journal', () => ({
  insertIdentityLog: jest.fn()
}));

const profileKey = '0xsubscriber';
const execute = jest.mocked(sqlExecutor.execute);
let automatic: boolean;
let savedSubscriptions: Array<{
  consolidation_key: string;
  contract: string;
  token_id: number;
  subscribed: boolean;
  subscribed_count: number;
  automatic_subscription?: boolean;
}>;

beforeEach(() => {
  jest.resetAllMocks();
  jest
    .useFakeTimers({ doNotFake: ['setTimeout', 'clearTimeout'] })
    .setSystemTime(new Date('2026-09-14T08:00:00Z'));
  automatic = true;
  savedSubscriptions = [];
  jest.mocked(getMaxMemeId).mockResolvedValue(547);
  jest.mocked(sqlExecutor.oneOrNull).mockResolvedValue({
    id: 547,
    mint_timestamp: Date.parse('2026-09-11T15:40:00Z') / 1000
  });
  const eligibility = jest.requireMock('@/subscriptionsDaily/db.subscriptions');
  eligibility.fetchSubscriptionEligibilityForKeys.mockResolvedValue(new Map());
  jest.mocked(fetchSubscriptionEligibilityForecast).mockResolvedValue({
    nextEligibility: 3
  });
  execute.mockImplementation(async (sql, params) => {
    if (
      sql.startsWith('SELECT') &&
      sql.includes(`FROM ${SUBSCRIPTIONS_MODE_TABLE}`)
    ) {
      return [
        {
          automatic,
          consolidation_key: profileKey,
          subscribe_all_editions: true
        }
      ];
    }
    if (
      sql.startsWith('SELECT') &&
      sql.includes(`FROM ${SUBSCRIPTIONS_BALANCES_TABLE}`)
    ) {
      return [{ consolidation_key: profileKey, balance: 1 }];
    }
    if (
      sql.startsWith('SELECT') &&
      sql.includes(`FROM ${SUBSCRIPTIONS_NFTS_FINAL_TABLE}`)
    ) {
      return [{ count: 7 }];
    }
    if (sql.startsWith('SELECT subscription.id')) {
      // Only automatic rows participate in the joined quantity sync.
      return savedSubscriptions
        .filter((sub) => sub.automatic_subscription && sub.subscribed)
        .map((sub) => ({ ...sub, subscribe_all_editions: true }));
    }
    if (
      sql.trimStart().startsWith('SELECT') &&
      sql.includes(SUBSCRIPTIONS_NFTS_TABLE)
    ) {
      return savedSubscriptions.filter(
        (sub) =>
          params?.tokenId === undefined || sub.token_id === params.tokenId
      );
    }
    return [];
  });
  jest
    .mocked(sqlExecutor.executeNativeQueriesInTransaction)
    .mockImplementation(async (fn) => fn({ connection: {} }));
});
afterEach(() => jest.useRealTimers());

it('previews the next season in Upcoming while settings still describe the closing mint', async () => {
  jest.setSystemTime(new Date('2026-12-30T00:00:00Z'));
  jest.mocked(getMaxMemeId).mockResolvedValue(593);
  jest.mocked(sqlExecutor.oneOrNull).mockResolvedValue({
    id: 593,
    mint_timestamp: Date.parse('2026-12-28T15:40:00Z') / 1000
  });
  jest.mocked(fetchSubscriptionEligibilityForecast).mockResolvedValue({
    nextEligibility: 10,
    rollover: {
      firstTokenId: 595,
      lastTokenId: 633,
      nextCardPosition: 0,
      previousSeasonEligibility: 10,
      currentSeasonEligibility: null
    }
  });
  const details = await fetchDetailsForConsolidationKey(profileKey);
  expect(details.subscription_eligibility_count).toBe(10);
  expect(details).not.toHaveProperty('eligibility_rollover');
  const rows = await fetchUpcomingMemeSubscriptions(profileKey, 40);
  expect(rows[0]).not.toHaveProperty('eligibility_count');
  expect(rows[0].token_id).toBe(594);
  for (const row of rows.slice(1)) {
    expect(row.eligibility_count).toBe(row.token_id <= 597 ? 10 : null);
    expect(row.eligibility_is_estimate).toBe(true);
  }
  expect(rows.at(-1)?.token_id).toBe(633);
});

it.each([5, 15])(
  'presents the projected %i for an open automatic row while keeping closed and manual counts',
  async (estimate) => {
    jest.mocked(fetchSubscriptionEligibilityForecast).mockResolvedValue({
      nextEligibility: 10,
      rollover: {
        firstTokenId: 547,
        lastTokenId: 586,
        nextCardPosition: 2,
        previousSeasonEligibility: 10,
        currentSeasonEligibility: estimate
      }
    });
    savedSubscriptions = [548, 550, 551].map((token_id) => ({
      consolidation_key: profileKey,
      contract: MEMES_CONTRACT,
      token_id,
      subscribed: true,
      subscribed_count: 7,
      automatic_subscription: token_id !== 551
    }));
    const rows = await fetchUpcomingMemeSubscriptions(profileKey, 4);
    expect(rows.map((row) => row.subscribed_count)).toEqual([
      7,
      10,
      estimate,
      7
    ]);
    await expect(
      fetchUpcomingMemeSubscriptionStatusForConsolidationKey(profileKey, 550)
    ).resolves.toMatchObject({ count: estimate, source: 'automatic' });
    await expect(
      fetchUpcomingMemeSubscriptionStatusForConsolidationKey(profileKey, 551)
    ).resolves.toMatchObject({ count: 7, source: 'manual' });
  }
);

it('returns card-specific rollover estimates without replacing a saved request', async () => {
  jest.mocked(fetchSubscriptionEligibilityForecast).mockResolvedValue({
    nextEligibility: 10,
    rollover: {
      firstTokenId: 547,
      lastTokenId: 586,
      nextCardPosition: 2,
      previousSeasonEligibility: 10,
      currentSeasonEligibility: 5
    }
  });
  savedSubscriptions = [
    {
      consolidation_key: profileKey,
      contract: MEMES_CONTRACT,
      token_id: 550,
      subscribed: true,
      subscribed_count: 10
    }
  ];
  const rows = await fetchUpcomingMemeSubscriptions(profileKey, 4);
  expect(
    rows.map((row) => [
      row.token_id,
      row.eligibility_count,
      row.eligibility_is_estimate,
      row.subscribed_count
    ])
  ).toEqual([
    [548, 10, false, 10],
    [549, 10, false, 10],
    [550, 5, true, 10],
    [551, 5, true, 5]
  ]);
  await expect(
    fetchUpcomingMemeSubscriptionStatusForConsolidationKey(profileKey, 550)
  ).resolves.toEqual({
    subscribed: true,
    eligibility: 5,
    count: 10,
    source: 'manual'
  });
  await expect(
    fetchUpcomingMemeSubscriptionStatusForConsolidationKey(profileKey, 551)
  ).resolves.toEqual({
    subscribed: true,
    eligibility: 5,
    count: 5,
    source: 'automatic'
  });
  await expect(
    fetchDetailsForConsolidationKey(profileKey)
  ).resolves.toMatchObject({
    subscription_eligibility_count: 10,
    eligibility_rollover: {
      next_card_position: 2,
      current_season_eligibility: 5
    }
  });
});

it.each([
  [10, 5, 10],
  [2, 5, 5]
])(
  'uses the card estimate for opt-in and accepts a request up to the higher of %i and %i',
  async (previous, forecast, limit) => {
    jest.mocked(fetchSubscriptionEligibilityForecast).mockResolvedValue({
      nextEligibility: previous,
      rollover: {
        firstTokenId: 547,
        lastTokenId: 586,
        nextCardPosition: 2,
        previousSeasonEligibility: previous,
        currentSeasonEligibility: forecast
      }
    });
    await expect(
      updateSubscription(profileKey, MEMES_CONTRACT, 550, true)
    ).resolves.toMatchObject({ subscribed_count: forecast });
    await expect(
      updateSubscriptionCount(profileKey, MEMES_CONTRACT, 550, limit)
    ).resolves.toMatchObject({ count: limit });
    await expect(
      updateSubscriptionCount(profileKey, MEMES_CONTRACT, 550, limit + 1)
    ).rejects.toMatchObject({
      code: 'OVER_ELIGIBILITY',
      message: expect.stringContaining(
        `Eligibility count for Meme #550 is ${limit}`
      )
    });
  }
);

it('revalidates eligibility in both write paths and preserves a saved request', async () => {
  savedSubscriptions = [
    {
      consolidation_key: profileKey,
      contract: MEMES_CONTRACT,
      token_id: 550,
      subscribed: true,
      subscribed_count: 7
    }
  ];
  jest.mocked(fetchSubscriptionEligibilityForecast).mockResolvedValue({
    nextEligibility: 10
  });
  await expect(
    fetchDetailsForConsolidationKey(profileKey)
  ).resolves.toMatchObject({ subscription_eligibility_count: 10 });
  jest.mocked(fetchSubscriptionEligibilityForecast).mockResolvedValue({
    nextEligibility: 5
  });

  await expect(
    updateSubscriptionCount(profileKey, MEMES_CONTRACT, 550, 9)
  ).rejects.toMatchObject({ code: 'OVER_ELIGIBILITY' });
  await expect(
    makeChoice(
      {
        identityKey: profileKey,
        consolidationKey: profileKey,
        atText: '2026-09-14 08:00:00',
        options: {},
        rules: true
      },
      { type: 'subs.count', contract: MEMES_CONTRACT, tokenId: 550, count: 9 }
    )
  ).rejects.toMatchObject({ code: 'OVER_ELIGIBILITY' });
  expect(sqlExecutor.executeNativeQueriesInTransaction).not.toHaveBeenCalled();
  expect(
    execute.mock.calls.some(([sql]) => /^\s*(INSERT|UPDATE|DELETE)/i.test(sql))
  ).toBe(false);
  await expect(
    fetchUpcomingMemeSubscriptionStatusForConsolidationKey(profileKey, 550)
  ).resolves.toMatchObject({ eligibility: 5, count: 7, source: 'manual' });
});

it.each([
  '2026-09-14T00:00:00Z',
  '2026-09-16T08:00:00Z',
  '2026-09-18T23:59:59Z'
])('closes the unreleased card on mint day at %s', async (instant) => {
  jest.setSystemTime(new Date(instant));
  await expect(getSubscriptionCutoffMemeId()).resolves.toBe(548);
});
it.each(['2026-09-13T23:59:59Z', '2026-09-15T08:00:00Z'])(
  'leaves the next card open before its mint day at %s',
  async (instant) => {
    jest.setSystemTime(new Date(instant));
    await expect(getSubscriptionCutoffMemeId()).resolves.toBe(547);
  }
);
it('does not skip the following card after today has dropped', async () => {
  jest.mocked(getMaxMemeId).mockResolvedValue(548);
  jest.mocked(sqlExecutor.oneOrNull).mockResolvedValue({
    id: 548,
    mint_timestamp: Date.parse('2026-09-14T15:40:00Z') / 1000
  });
  await expect(getSubscriptionCutoffMemeId()).resolves.toBe(548);
});
it.each([true, false])(
  'does not infer today from automatic mode %s when no card record exists',
  async (mode) => {
    automatic = mode;
    const rows = await fetchUpcomingMemeSubscriptions(profileKey, 2);
    expect(
      rows.map(({ token_id, subscribed }) => ({ token_id, subscribed }))
    ).toEqual([
      { token_id: 548, subscribed: false },
      { token_id: 549, subscribed: mode }
    ]);
    await expect(
      fetchUpcomingMemeSubscriptionStatusForConsolidationKey(profileKey, 548)
    ).resolves.toEqual({ subscribed: false, eligibility: 3 });
  }
);
it('uses automatic mode for the same card before cutoff', async () => {
  jest.setSystemTime(new Date('2026-09-13T23:59:59Z'));
  expect(
    (await fetchUpcomingMemeSubscriptions(profileKey, 1))[0].subscribed
  ).toBe(true);
  await expect(
    fetchUpcomingMemeSubscriptionStatusForConsolidationKey(profileKey, 548)
  ).resolves.toMatchObject({ subscribed: true, count: 3, source: 'automatic' });
});
it.each([true, false])(
  'preserves a saved card choice of %s independently of current mode',
  async (subscribed) => {
    automatic = !subscribed;
    savedSubscriptions = [
      {
        consolidation_key: profileKey,
        contract: MEMES_CONTRACT,
        token_id: 548,
        subscribed,
        subscribed_count: 2
      }
    ];
    expect(
      (await fetchUpcomingMemeSubscriptions(profileKey, 1))[0]
    ).toMatchObject({ subscribed, subscribed_count: 2 });
    expect(
      await fetchUpcomingMemeSubscriptionStatusForConsolidationKey(
        profileKey,
        548
      )
    ).toMatchObject({ subscribed });
  }
);
it.each([false, true])(
  'enabling automatic mode via %s transaction path does not enroll today',
  async (existingTransaction) => {
    // First top-up passes its transaction to the same mode updater used by the API.
    await updateSubscriptionMode(
      profileKey,
      true,
      existingTransaction ? { connection: {} } : undefined
    );
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('token_id > :maxMemeId'),
      expect.objectContaining({ maxMemeId: 548 }),
      expect.anything()
    );
    expect(
      (await fetchUpcomingMemeSubscriptions(profileKey, 1))[0].subscribed
    ).toBe(false);
  }
);
it.each([
  { automaticMode: true, existingTransaction: false },
  { automaticMode: false, existingTransaction: false },
  { automaticMode: true, existingTransaction: true },
  { automaticMode: false, existingTransaction: true }
])(
  'completes a mode change to $automaticMode accepted before midnight (existing transaction: $existingTransaction)',
  async ({ automaticMode, existingTransaction }) => {
    jest.setSystemTime(new Date('2026-09-13T23:59:59Z'));
    savedSubscriptions = [
      {
        consolidation_key: profileKey,
        contract: MEMES_CONTRACT,
        token_id: 548,
        subscribed: !automaticMode,
        subscribed_count: 1
      }
    ];
    const wrappedConnection = { connection: {} };
    const defaultExecute = execute.getMockImplementation()!;
    execute.mockImplementation(async (sql, params, options) => {
      if (sql.includes(`UPDATE ${SUBSCRIPTIONS_NFTS_TABLE}`)) {
        jest.setSystemTime(new Date('2026-09-14T00:00:01Z'));
        savedSubscriptions[0].subscribed = params!.subscribed;
      }
      return defaultExecute(sql, params, options);
    });
    jest
      .mocked(sqlExecutor.executeNativeQueriesInTransaction)
      .mockImplementation(async (fn) => fn(wrappedConnection));

    await expect(
      updateSubscriptionMode(
        profileKey,
        automaticMode,
        existingTransaction ? wrappedConnection : undefined
      )
    ).resolves.toMatchObject({ automatic: automaticMode });
    expect(new Date().toISOString()).toBe('2026-09-14T00:00:01.000Z');
    expect(savedSubscriptions[0].subscribed).toBe(automaticMode);
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('subscription.token_id > :cutoff'),
      expect.objectContaining({ cutoff: 547 }),
      { wrappedConnection }
    );
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('token_id > :maxMemeId'),
      expect.objectContaining({ maxMemeId: 547 }),
      { wrappedConnection }
    );
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining(`UPDATE ${SUBSCRIPTIONS_NFTS_TABLE}`),
      expect.objectContaining({
        tokenId: 548,
        subscribed: automaticMode
      }),
      { wrappedConnection }
    );
  }
);
it('uses the frozen final count on mint day instead of new automatic subscribers or top-ups', async () => {
  await expect(fetchMemeSubscriptionCount(548)).resolves.toMatchObject({
    count: 7
  });
});
it.each([true, false])(
  'rejects a direct subscription change to %s after cutoff',
  async (subscribed) => {
    await expect(
      updateSubscription(profileKey, MEMES_CONTRACT, 548, subscribed)
    ).rejects.toThrow('Subscriptions are closed');
    expect(
      sqlExecutor.executeNativeQueriesInTransaction
    ).not.toHaveBeenCalled();
  }
);
it('rejects quantity changes after cutoff', async () => {
  await expect(
    updateSubscriptionCount(profileKey, MEMES_CONTRACT, 548, 2)
  ).rejects.toThrow('Subscriptions are closed');
  expect(sqlExecutor.executeNativeQueriesInTransaction).not.toHaveBeenCalled();
});

it.each([
  ['2026-09-13T23:59:59Z', 548],
  ['2026-09-14T00:00:00Z', 547]
])(
  'compares the timestamp epoch at the UTC boundary (%s)',
  async (mintedAt, cutoff) => {
    jest.mocked(sqlExecutor.oneOrNull).mockResolvedValue({
      id: 547,
      mint_timestamp: Date.parse(mintedAt) / 1000
    });
    await expect(getSubscriptionCutoffMemeId()).resolves.toBe(cutoff);
  }
);
it.each([null, { id: 547, mint_timestamp: null }])(
  'does not infer an unreleased card without a mint timestamp (%j)',
  async (latest) => {
    jest.mocked(sqlExecutor.oneOrNull).mockResolvedValue(latest);
    await expect(getSubscriptionCutoffMemeId()).resolves.toBe(latest?.id ?? 0);
  }
);
it.each(['selection', 'quantity'])(
  'rechecks a %s write inside its transaction when midnight passes',
  async (change) => {
    jest.setSystemTime(new Date('2026-09-13T23:59:59Z'));
    const wrappedConnection = { connection: {} };
    jest
      .mocked(sqlExecutor.executeNativeQueriesInTransaction)
      .mockImplementation(async (fn) => {
        jest.setSystemTime(new Date('2026-09-14T00:00:00Z'));
        return fn(wrappedConnection);
      });
    const update =
      change === 'selection'
        ? updateSubscription(profileKey, MEMES_CONTRACT, 548, true)
        : updateSubscriptionCount(profileKey, MEMES_CONTRACT, 548, 2);
    await expect(update).rejects.toThrow('Subscriptions are closed');
    expect(sqlExecutor.oneOrNull).toHaveBeenLastCalledWith(
      expect.any(String),
      { contract: MEMES_CONTRACT },
      { wrappedConnection }
    );
  }
);
it.each(['selection', 'quantity'])(
  'allows a %s write for a future card',
  async (change) => {
    const update =
      change === 'selection'
        ? updateSubscription(profileKey, MEMES_CONTRACT, 549, true)
        : updateSubscriptionCount(profileKey, MEMES_CONTRACT, 549, 2);
    await expect(update).resolves.toMatchObject({ token_id: 549 });
  }
);
