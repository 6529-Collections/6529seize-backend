import { sendIdentityNotificationsBatch } from './identityPushNotifications';
import { getDataSource } from '@/db';
import { pushNotificationCancellationsDb } from '@/notifications/push-notification-cancellations.db';
import { identityMutesDb } from '@/api/identity-mutes/identity-mutes.db';
import { identityFetcher } from '@/api/identities/identity.fetcher';
import type { ApiIdentity } from '@/api/generated/models/ApiIdentity';
import { sendIdentityPushGroups } from './identity-push-delivery';
import { contentModerationDb } from '@/content-moderation/content-moderation.db';
import {
  IdentityNotificationCause,
  IdentityNotificationEntity
} from '@/entities/IIdentityNotification';
import { PushNotificationDevice } from '@/entities/IPushNotification';
import { Logger } from '@/logging';

jest.mock('@/db', () => ({ getDataSource: jest.fn() }));
jest.mock('@/api/identities/identity.fetcher', () => ({
  identityFetcher: { getIdentityAndConsolidationsByIdentityKey: jest.fn() }
}));
jest.mock('@/notifications/push-notification-cancellations.db', () => ({
  pushNotificationCancellationsDb: { findCancelledIds: jest.fn() }
}));
jest.mock('@/api/ws/ws-listeners-notifier', () => ({
  wsListenersNotifier: {
    notifyAboutIdentityNotificationsChanged: jest
      .fn()
      .mockResolvedValue(undefined)
  }
}));
jest.mock('@/api/identity-mutes/identity-mutes.db', () => ({
  identityMutesDb: {
    filterMutedNotificationRows: jest.fn(),
    findMutedIdentityIds: jest.fn()
  }
}));
jest.mock('@/content-moderation/content-moderation.db', () => ({
  contentModerationDb: {
    filterBlockedNotificationRows: jest.fn(),
    filterUnavailableDropNotificationRows: jest.fn(),
    findBlockedProfilePairs: jest.fn()
  }
}));
jest.mock('./identity-push-delivery', () => ({
  sendIdentityPushGroups: jest.fn()
}));

const change = { amount: 5, rater_rating: 5, total: 50 };

/** A queued notification, its additional data as read from the row. */
type Queued = Omit<Partial<IdentityNotificationEntity>, 'additional_data'> & {
  additional_data: Record<string, unknown>;
};

/** The pushes the notifications send to the recipient's one device. */
async function pushesOf(
  notifications: Queued[],
  missing: readonly string[] = [],
  failures: Readonly<Record<string, Error>> = {}
) {
  const device = {
    profile_id: 'recipient',
    device_id: 'phone',
    token: 'phone',
    platform: 'ios'
  };
  const registrations = {
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockResolvedValue([device])
  };
  jest.mocked(getDataSource).mockReturnValue({
    getRepository: (entity: unknown) => {
      if (entity === IdentityNotificationEntity) {
        return { find: async () => notifications };
      }
      if (entity === PushNotificationDevice) {
        return {
          findBy: async () => [device],
          createQueryBuilder: () => registrations
        };
      }
      return { findOneBy: async () => null };
    }
  } as unknown as ReturnType<typeof getDataSource>);
  jest
    .mocked(identityFetcher.getIdentityAndConsolidationsByIdentityKey)
    .mockImplementation(async ({ identityKey }) => {
      if (missing.includes(identityKey)) return null as never;
      if (failures[identityKey]) throw failures[identityKey];
      return {
        id: identityKey,
        handle: identityKey,
        normalised_handle: identityKey
      } as ApiIdentity;
    });
  jest.mocked(sendIdentityPushGroups).mockResolvedValue([]);
  expect(
    await sendIdentityNotificationsBatch(
      notifications.map((it) => Number(it.id))
    )
  ).toEqual([]);
  const [messages] = jest.mocked(sendIdentityPushGroups).mock.calls[0];
  return messages.map(({ input }) => [input.title, input.body]);
}

beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(pushNotificationCancellationsDb.findCancelledIds)
    .mockResolvedValue(new Set());
  jest
    .mocked(identityMutesDb.filterMutedNotificationRows)
    .mockImplementation(async (rows) => rows);
  jest
    .mocked(contentModerationDb.filterBlockedNotificationRows)
    .mockImplementation(async (rows) => rows);
  jest
    .mocked(contentModerationDb.filterUnavailableDropNotificationRows)
    .mockImplementation(async (rows) => rows);
  jest.mocked(identityMutesDb.findMutedIdentityIds).mockResolvedValue([]);
  jest
    .mocked(contentModerationDb.findBlockedProfilePairs)
    .mockResolvedValue([]);
});

it("names who set a REP or NIC rating as the rater's proxy", async () => {
  expect(
    await pushesOf([
      {
        id: 1,
        identity_id: 'recipient',
        additional_identity_id: 'bob',
        cause: IdentityNotificationCause.IDENTITY_REP,
        additional_data: { ...change, category: 'Memes', proxy_id: 'carol' }
      },
      {
        id: 2,
        identity_id: 'recipient',
        additional_identity_id: 'bob',
        cause: IdentityNotificationCause.IDENTITY_NIC,
        additional_data: { ...change, proxy_id: 'carol' }
      }
    ])
  ).toEqual([
    [
      expect.stringContaining('bob updated your REP'),
      [
        "Set by carol as bob's proxy",
        'Category: Memes',
        'Change: +5',
        "bob's rating: +5",
        'Total REP: +50'
      ].join('\n')
    ],
    [
      expect.stringContaining('bob updated your NIC rating'),
      [
        "Set by carol as bob's proxy",
        'Change: +5',
        "bob's rating: +5",
        'Total NIC: +50'
      ].join('\n')
    ]
  ]);
});

it('sends the rating push without the line when there is no proxy, or its identity is not found or not read', async () => {
  const warn = jest.spyOn(
    Logger.get('PUSH_NOTIFICATIONS_HANDLER_IDENTITY'),
    'warn'
  );
  const nic = (id: number, proxy: Record<string, unknown>): Queued => ({
    id,
    identity_id: 'recipient',
    additional_identity_id: 'bob',
    cause: IdentityNotificationCause.IDENTITY_NIC,
    additional_data: { ...change, ...proxy }
  });
  const pushes = await pushesOf(
    [
      nic(1, {}),
      nic(2, { proxy_id: 'gone' }),
      nic(3, { proxy_id: 'down' }),
      nic(4, { proxy_id: 'behind' })
    ],
    ['gone'],
    {
      down: new Error('db down'),
      // A failure, though its words say "not found".
      behind: new Error('Profile not found: the replica is behind')
    }
  );
  const body = ['Change: +5', "bob's rating: +5", 'Total NIC: +50'].join('\n');
  expect(pushes.map(([, it]) => it)).toEqual([body, body, body, body]);
  // Not found stays quiet; any other failure is logged.
  expect(warn.mock.calls).toEqual([
    ['[PUSH 3] [PROXY down NOT READ] Error: db down'],
    [
      '[PUSH 4] [PROXY behind NOT READ] Error: Profile not found: the replica is behind'
    ]
  ]);
  warn.mockRestore();
});

it('sends the rating push without the line when the recipient muted or blocked the proxy, or that is not read', async () => {
  const warn = jest.spyOn(
    Logger.get('PUSH_NOTIFICATIONS_HANDLER_IDENTITY'),
    'warn'
  );
  const nic = (id: number, recipient: string, proxyId: string): Queued => ({
    id,
    identity_id: recipient,
    additional_identity_id: 'bob',
    cause: IdentityNotificationCause.IDENTITY_NIC,
    additional_data: { ...change, proxy_id: proxyId }
  });
  jest
    .mocked(identityMutesDb.findMutedIdentityIds)
    .mockImplementation(async ({ muterId, mutedIdentityIds }) =>
      muterId === 'recipient' && mutedIdentityIds.includes('muted')
        ? ['muted']
        : []
    );
  jest
    .mocked(contentModerationDb.findBlockedProfilePairs)
    .mockImplementation(async (blockerIds, actorIds) => {
      if (actorIds.includes('unread')) throw new Error('db down');
      return blockerIds.includes('recipient') && actorIds.includes('blocked')
        ? [{ blocker_profile_id: 'recipient', blocked_profile_id: 'blocked' }]
        : [];
    });
  const pushes = await pushesOf([
    nic(1, 'recipient', 'muted'),
    nic(2, 'recipient', 'blocked'),
    nic(3, 'recipient', 'unread'),
    nic(4, 'recipient', 'carol')
  ]);
  const body = ['Change: +5', "bob's rating: +5", 'Total NIC: +50'].join('\n');
  expect(pushes.map(([, it]) => it)).toEqual([
    body,
    body,
    body,
    ["Set by carol as bob's proxy", body].join('\n')
  ]);
  // Each lookup is the recipient's own, for the one proxy.
  expect(
    jest
      .mocked(identityMutesDb.findMutedIdentityIds)
      .mock.calls.map(([it]) => it)
      .sort((a, b) =>
        a.mutedIdentityIds[0].localeCompare(b.mutedIdentityIds[0])
      )
  ).toEqual(
    ['blocked', 'carol', 'muted', 'unread'].map((proxyId) => ({
      muterId: 'recipient',
      mutedIdentityIds: [proxyId]
    }))
  );
  // A hidden or unchecked proxy's identity isn't read.
  const read = jest
    .mocked(identityFetcher.getIdentityAndConsolidationsByIdentityKey)
    .mock.calls.map(([{ identityKey }]) => identityKey);
  expect(read).toContain('carol');
  expect(
    read.filter((key) => ['muted', 'blocked', 'unread'].includes(key))
  ).toEqual([]);
  // An unread lookup is logged.
  expect(warn.mock.calls).toEqual([
    ['[PUSH 3] [PROXY unread MUTES NOT READ] Error: db down']
  ]);
  warn.mockRestore();
});
