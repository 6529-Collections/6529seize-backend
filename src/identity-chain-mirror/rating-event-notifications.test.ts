import fc from 'fast-check';
import { RatingEventRow } from './identity-chain-mirror.db';
import {
  notifiableRatingEvents,
  notifyOfRatingEvents,
  RATING_NOTIFICATION_MAX_AGE_MS
} from './rating-event-notifications';

const NOW = 1_765_000_000_000;

function row(other: Partial<RatingEventRow> = {}): RatingEventRow {
  return {
    height: 101,
    block_time_ms: NOW - 60_000,
    rater_principal: '0xb0b',
    rater_profile_id: 'bob',
    target_principal: '0xa11ce',
    target_profile_id: 'alice',
    matter: 'REP',
    matter_category: 'Kind',
    old_rating: 5,
    new_rating: 7,
    total_after: 12,
    origin: 'OPERATION',
    by_import: false,
    writer: 'tx:RATING_SET',
    ...other
  };
}

describe('notifiableRatingEvents', () => {
  it("keeps a rater's fresh change of someone else's rating", () => {
    const fresh = [row(), row({ matter: 'CIC', matter_category: '' })];
    expect(notifiableRatingEvents(fresh, NOW)).toEqual(fresh);
  });

  it.each([
    ['the import', { origin: 'IMPORT' }],
    ['the daily cut', { origin: 'CAP_CUT' }],
    ['an unknown writer', { origin: 'UNKNOWN' }],
    ['an unmapped rater', { rater_profile_id: null }],
    ['an unmapped target', { target_profile_id: null }],
    ['a rating of oneself', { target_profile_id: 'bob' }],
    ['no change', { old_rating: 7 }],
    [
      'a change past the cut-off',
      { block_time_ms: NOW - RATING_NOTIFICATION_MAX_AGE_MS - 1 }
    ]
  ])('leaves out %s', (_, other) => {
    expect(
      notifiableRatingEvents([row(other as Partial<RatingEventRow>)], NOW)
    ).toEqual([]);
  });

  it('keeps a change at the cut-off', () => {
    const edge = row({ block_time_ms: NOW - RATING_NOTIFICATION_MAX_AGE_MS });
    expect(notifiableRatingEvents([edge], NOW)).toEqual([edge]);
  });

  it('keeps exactly the fresh changes, in order', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            age: fc.integer({
              min: -60_000,
              max: 2 * RATING_NOTIFICATION_MAX_AGE_MS
            }),
            old_rating: fc.integer({ min: -100, max: 100 }),
            new_rating: fc.integer({ min: -100, max: 100 })
          })
        ),
        (changes) => {
          const rows = changes.map((it, i) =>
            row({
              height: i,
              block_time_ms: NOW - it.age,
              old_rating: it.old_rating,
              new_rating: it.new_rating
            })
          );
          expect(notifiableRatingEvents(rows, NOW)).toEqual(
            rows.filter(
              (it) =>
                it.old_rating !== it.new_rating &&
                NOW - it.block_time_ms <= RATING_NOTIFICATION_MAX_AGE_MS
            )
          );
        }
      )
    );
  });
});

describe('notifyOfRatingEvents', () => {
  it('notifies REP with its category and NIC without one, in the transaction', async () => {
    const notifier = {
      notifyOfIdentityRep: jest.fn(async () => undefined),
      notifyOfIdentityNic: jest.fn(async () => undefined)
    };
    const connection = { connection: 'tx' };
    const rows = notifiableRatingEvents(
      [
        row(),
        row({
          matter: 'CIC',
          matter_category: '',
          old_rating: 100,
          new_rating: -50,
          total_after: -20
        })
      ],
      NOW
    );
    const onItsOwn = jest.fn(async (step: () => Promise<void>) => {
      await step();
      return null;
    });
    expect(
      await notifyOfRatingEvents(rows, notifier, connection, onItsOwn)
    ).toEqual([]);
    expect(onItsOwn).toHaveBeenCalledTimes(2);
    expect(notifier.notifyOfIdentityRep).toHaveBeenCalledWith(
      {
        rater_id: 'bob',
        rated_id: 'alice',
        amount: 2,
        rater_rating: 7,
        total: 12,
        category: 'Kind'
      },
      connection
    );
    expect(notifier.notifyOfIdentityNic).toHaveBeenCalledWith(
      {
        rater_id: 'bob',
        rated_id: 'alice',
        amount: -150,
        rater_rating: -50,
        total: -20
      },
      connection
    );
  });

  it('goes on past a notification that fails, and returns it', async () => {
    const error = new Error('no such target');
    const notifier = {
      notifyOfIdentityRep: jest
        .fn(async () => undefined)
        .mockRejectedValueOnce(error),
      notifyOfIdentityNic: jest.fn(async () => undefined)
    };
    const onItsOwn = async (step: () => Promise<void>) => {
      try {
        await step();
        return null;
      } catch (it) {
        return { error: it };
      }
    };
    const [first, second] = notifiableRatingEvents(
      [row(), row({ height: 102 })],
      NOW
    );
    expect(
      await notifyOfRatingEvents(
        [first, second],
        notifier,
        { connection: 'tx' },
        onItsOwn
      )
    ).toEqual([{ row: first, error }]);
    expect(notifier.notifyOfIdentityRep).toHaveBeenCalledTimes(2);
  });
});

describe('a rating set by a proxy', () => {
  it('names the proxy in REP and NIC, and only when there is one', async () => {
    const notifier = {
      notifyOfIdentityRep: jest.fn(async () => undefined),
      notifyOfIdentityNic: jest.fn(async () => undefined)
    };
    const connection = { connection: 'tx' };
    const proxied = { writer: 'tx:PTDH_RATE' };
    const [rep, nic, unnamed] = notifiableRatingEvents(
      [
        row(proxied),
        row({ ...proxied, matter: 'CIC', matter_category: '' }),
        row({ ...proxied, height: 102 })
      ],
      NOW
    );
    const onItsOwn = async (step: () => Promise<void>) => {
      await step();
      return null;
    };
    await notifyOfRatingEvents(
      [
        { ...rep, proxy_profile_id: 'carol' },
        { ...nic, proxy_profile_id: 'carol' },
        { ...unnamed, proxy_profile_id: null }
      ],
      notifier,
      connection,
      onItsOwn
    );
    expect(notifier.notifyOfIdentityRep).toHaveBeenNthCalledWith(
      1,
      {
        rater_id: 'bob',
        rated_id: 'alice',
        amount: 2,
        rater_rating: 7,
        total: 12,
        category: 'Kind',
        proxy_id: 'carol'
      },
      connection
    );
    expect(notifier.notifyOfIdentityNic).toHaveBeenCalledWith(
      {
        rater_id: 'bob',
        rated_id: 'alice',
        amount: 2,
        rater_rating: 7,
        total: 12,
        proxy_id: 'carol'
      },
      connection
    );
    // No proxy known: the notification names the rater only.
    expect(notifier.notifyOfIdentityRep).toHaveBeenNthCalledWith(
      2,
      {
        rater_id: 'bob',
        rated_id: 'alice',
        amount: 2,
        rater_rating: 7,
        total: 12,
        category: 'Kind'
      },
      connection
    );
    const calls = notifier.notifyOfIdentityRep.mock.calls as unknown[][];
    expect(calls[1][0]).not.toHaveProperty('proxy_id');
  });
});
