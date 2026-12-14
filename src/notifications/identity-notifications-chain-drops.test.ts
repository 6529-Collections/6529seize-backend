import {
  IDENTITY_NOTIFICATION_RELATED_DROP_ID_MAX_LENGTH,
  IdentityNotificationCause
} from '@/entities/IIdentityNotification';
import { Logger } from '@/logging';
import { ConnectionWrapper, SqlExecutor } from '@/sql-executor';
import {
  IdentityNotificationsDb,
  NewIdentityNotification
} from './identity-notifications.db';

jest.mock('@/api/push-notifications/push-notifications.service', () => ({
  isActivated: jest.fn().mockReturnValue(false)
}));

const connection: ConnectionWrapper<null> = { connection: null };
/** A drop made on the 6529 Network: its 6529.io id is its chain id. */
const CHAIN_DROP = `0x${'cd'.repeat(32)}`;
const REPLY = '0c9a3a52-55d4-4b0e-8a39-2c5c1d2f7b10';

function notification(
  overrides: Partial<NewIdentityNotification> = {}
): NewIdentityNotification {
  return {
    identity_id: 'recipient-1',
    additional_identity_id: 'actor-1',
    related_drop_id: null,
    related_drop_part_no: null,
    related_drop_2_id: null,
    related_drop_2_part_no: null,
    wave_id: null,
    cause: IdentityNotificationCause.DROP_REACTED,
    additional_data: {},
    visibility_group_id: null,
    ...overrides
  };
}

/** The repository over doubles that let every row through. */
function aRepo() {
  const db = {
    execute: jest.fn().mockResolvedValue([{ id: 301 }]),
    executeNativeQueriesInTransaction: jest.fn(async (run) => run(connection)),
    bulkInsert: jest.fn()
  } as unknown as jest.Mocked<SqlExecutor>;
  const identityMutesDb = {
    filterMutedNotificationRows: jest.fn(async (rows: unknown[]) => rows)
  };
  const contentModerationDb = {
    filterBlockedNotificationRows: jest.fn(async (rows: unknown[]) => rows),
    filterUnavailableDropNotificationRows: jest.fn(
      async (rows: unknown[]) => rows
    )
  };
  const profilePreferencesDb = { getMany: jest.fn(async () => new Map()) };
  const repo = new IdentityNotificationsDb(
    () => db,
    identityMutesDb as any,
    contentModerationDb as any,
    profilePreferencesDb as any
  );
  return { db, identityMutesDb, repo };
}

describe('IdentityNotificationsDb: a notification naming a drop made on the 6529 Network', () => {
  const notifierActivated = process.env.USER_NOTIFIER_ACTIVATED;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    process.env.USER_NOTIFIER_ACTIVATED = 'true';
    warn = jest
      .spyOn(Logger.get(IdentityNotificationsDb.name), 'warn')
      .mockImplementation(() => undefined);
  });
  afterEach(() => {
    if (notifierActivated === undefined) {
      delete process.env.USER_NOTIFIER_ACTIVATED;
    } else {
      process.env.USER_NOTIFIER_ACTIVATED = notifierActivated;
    }
    jest.restoreAllMocks();
  });

  it('leaves out a reply to it, with a WARN, and writes nothing', async () => {
    expect(CHAIN_DROP.length).toBeGreaterThan(
      IDENTITY_NOTIFICATION_RELATED_DROP_ID_MAX_LENGTH
    );
    const reply = notification({
      cause: IdentityNotificationCause.DROP_REPLIED,
      related_drop_id: REPLY,
      related_drop_part_no: 1,
      related_drop_2_id: CHAIN_DROP,
      related_drop_2_part_no: 1
    });
    const { db, identityMutesDb, repo } = aRepo();

    // Before the fix the insert ran, MySQL refused the 66-character id, and
    // the reply's own transaction failed with it.
    await expect(
      repo.insertNotification(reply, connection)
    ).resolves.toBeUndefined();

    expect(db.execute).not.toHaveBeenCalled();
    expect(identityMutesDb.filterMutedNotificationRows).not.toHaveBeenCalled();
    // It names only the id that doesn't fit, not the reply's own.
    expect(warn).toHaveBeenCalledWith(
      `Notification DROP_REPLIED to recipient-1 left out: drop ${CHAIN_DROP} is longer than ${IDENTITY_NOTIFICATION_RELATED_DROP_ID_MAX_LENGTH} characters`
    );
  });

  it('bulk inserts the other notifications and leaves out a reaction to it', async () => {
    const reaction = notification({
      identity_id: 'recipient-1',
      related_drop_id: CHAIN_DROP
    });
    // An id exactly as long as the column still fits.
    const atLimit = 'x'.repeat(
      IDENTITY_NOTIFICATION_RELATED_DROP_ID_MAX_LENGTH
    );
    const kept = notification({
      identity_id: 'recipient-2',
      related_drop_id: atLimit
    });
    const { db, identityMutesDb, repo } = aRepo();

    await repo.insertManyNotifications([reaction, kept], connection);

    expect(identityMutesDb.filterMutedNotificationRows).toHaveBeenCalledWith(
      [kept],
      connection,
      { allowPendingCompetitionEntry: true }
    );
    expect(db.bulkInsert).toHaveBeenCalledTimes(1);
    expect(db.bulkInsert.mock.calls[0][1]).toEqual([
      expect.objectContaining({
        identity_id: 'recipient-2',
        related_drop_id: atLimit
      })
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('writes a notification naming a 6529.io drop as before', async () => {
    const { db, repo } = aRepo();
    await repo.insertNotification(
      notification({ related_drop_id: REPLY }),
      connection
    );
    expect(db.execute).toHaveBeenCalledWith(
      expect.stringContaining('insert into identity_notifications'),
      expect.objectContaining({ related_drop_id: REPLY }),
      { wrappedConnection: connection }
    );
    expect(warn).not.toHaveBeenCalled();
  });
});
