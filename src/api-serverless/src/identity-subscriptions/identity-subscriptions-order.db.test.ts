import { IDENTITIES_TABLE, IDENTITY_SUBSCRIPTIONS_TABLE } from '@/constants';
import {
  ActivityEventAction,
  ActivityEventTargetType
} from '@/entities/IActivityEvent';
import { IdentityEntity } from '@/entities/IIdentity';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { anIdentity, withIdentities } from '@/tests/fixtures/identity.fixture';
import { IdentitySubscriptionsDb } from './identity-subscriptions.db';
import { IncomingIdentitySubscriptionsParams } from './identity-subscriptions.routes';

const SUBSCRIBER_COUNT = 12;
const TARGET_ID = 'followed-profile';

function fakeAddress(n: number): string {
  return `0x${n.toString(16).padStart(40, '0')}`;
}

// Seven subscribers at level 0, three at 500, two apart.
function levelRaw(i: number): number {
  if (i < 7) {
    return 0;
  }
  return i < 10 ? 500 : 1000 + i;
}

// Made-up subscribers. Keys and profile ids are spread so that neither
// follows the insertion order or the other.
const subscribers: IdentityEntity[] = Array.from(
  { length: SUBSCRIBER_COUNT },
  (_, i) => {
    const address = fakeAddress(((i * 7) % SUBSCRIBER_COUNT) + 1);
    const profile = String(((i * 5) % SUBSCRIBER_COUNT) + 1).padStart(2, '0');
    return anIdentity(
      { level_raw: levelRaw(i) },
      {
        consolidation_key: address,
        primary_address: address,
        profile_id: `subscriber-${profile}`,
        handle: `subscriber-${profile}`
      }
    );
  }
);
const bystander = anIdentity(
  { level_raw: 0 },
  {
    consolidation_key: fakeAddress(100),
    primary_address: fakeAddress(100),
    profile_id: 'bystander',
    handle: 'bystander'
  }
);

const subscriptionRows = [
  ...subscribers.map((subscriber) => ({
    subscriber_id: subscriber.profile_id,
    target_id: TARGET_ID,
    target_type: ActivityEventTargetType.IDENTITY,
    target_action: ActivityEventAction.DROP_CREATED
  })),
  // A second action for some subscribers: still one row each.
  ...subscribers
    .filter((_, i) => i % 3 === 0)
    .map((subscriber) => ({
      subscriber_id: subscriber.profile_id,
      target_id: TARGET_ID,
      target_type: ActivityEventTargetType.IDENTITY,
      target_action: ActivityEventAction.WAVE_CREATED
    })),
  // A subscription to another target: never listed.
  {
    subscriber_id: bystander.profile_id,
    target_id: 'another-profile',
    target_type: ActivityEventTargetType.IDENTITY,
    target_action: ActivityEventAction.DROP_CREATED
  }
];

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : Number(a > b);
}

/** Level descending, then identity key descending, as subscriber ids. */
const expectedSubscriberIds = [...subscribers]
  .sort(
    (a, b) =>
      b.level_raw - a.level_raw ||
      compareKeys(b.consolidation_key, a.consolidation_key)
  )
  .map((subscriber) => subscriber.profile_id);

function params(
  page: number,
  pageSize: number
): IncomingIdentitySubscriptionsParams {
  return {
    page,
    page_size: pageSize,
    target_id: TARGET_ID,
    target_type: ActivityEventTargetType.IDENTITY
  };
}

/** Every page in turn, until a short one. */
async function readAllPages(
  db: IdentitySubscriptionsDb,
  pageSize: number
): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; page <= SUBSCRIBER_COUNT + 1; page++) {
    const rows = Object.keys(
      await db.findSubscriberIdsAndActionsForTarget(params(page, pageSize))
    );
    ids.push(...rows);
    if (rows.length < pageSize) {
      return ids;
    }
  }
  throw new Error('paging did not end');
}

/** Deletes the identities and inserts them again, last first. */
async function refillIdentitiesReversed(): Promise<void> {
  await sqlExecutor.execute(`delete from ${IDENTITIES_TABLE}`);
  for (const identity of [...subscribers, bystander].reverse()) {
    const columns = Object.keys(identity);
    await sqlExecutor.execute(
      `insert into ${IDENTITIES_TABLE} (${columns.join(', ')}) values (${columns
        .map((column) => `:${column}`)
        .join(', ')})`,
      identity
    );
  }
}

describeWithSeed(
  'Incoming subscribers order on tied levels',
  [
    withIdentities([...subscribers, bystander]),
    { table: IDENTITY_SUBSCRIPTIONS_TABLE, rows: subscriptionRows }
  ],
  () => {
    const db = () => new IdentitySubscriptionsDb(() => sqlExecutor);

    it('returns tied subscribers in key order before and after a refill', async () => {
      const before = await db().findSubscriberIdsAndActionsForTarget(
        params(1, 50)
      );
      await refillIdentitiesReversed();
      const after = await db().findSubscriberIdsAndActionsForTarget(
        params(1, 50)
      );

      expect(Object.keys(before)).toEqual(expectedSubscriberIds);
      expect(Object.keys(after)).toEqual(expectedSubscriberIds);
      expect([...before[subscribers[0].profile_id!]].sort(compareKeys)).toEqual(
        [ActivityEventAction.DROP_CREATED, ActivityEventAction.WAVE_CREATED]
      );
    });

    it('pages through a tie larger than the page without repeats or gaps', async () => {
      const ids = await readAllPages(db(), 3);

      expect(ids).toEqual(expectedSubscriberIds);
      expect(new Set(ids).size).toBe(SUBSCRIBER_COUNT);
    });
  }
);
