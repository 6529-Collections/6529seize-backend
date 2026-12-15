import { Logger } from '@/logging';
import * as sentryContext from '@/sentry.context';
import {
  VALIDATOR_BADGES_CACHE_MS,
  VALIDATOR_ROSTER_MAX_AGE_DAYS,
  ValidatorBadges,
  validatorSinceOf
} from './validator-badges';
import { DAY_MS } from './validator-roster.rule';

jest.mock('@/sentry.context', () => ({
  captureException: jest.fn()
}));

function setUp(
  rows: { profile_id: string; first_day: number }[] | Error = [
    { profile_id: 'a', first_day: 20770 },
    { profile_id: 'b', first_day: 20798 }
  ]
) {
  let now = 20798 * DAY_MS + 3_600_000;
  const db = {
    findValidatingIdentities: jest.fn(async (_oldestCurrentDay: number) => {
      if (rows instanceof Error) throw rows;
      return rows;
    })
  };
  const badges = new ValidatorBadges(db, () => now);
  return {
    db,
    badges,
    advance: (ms: number) => {
      now += ms;
    }
  };
}

describe('ValidatorBadges', () => {
  beforeEach(() => jest.clearAllMocks());

  it('answers 00:00 UTC of the first day, for validators only', async () => {
    const { badges } = setUp();
    await expect(
      badges.getValidatorSinceByProfileIds(['a', 'b', 'c', null, undefined])
    ).resolves.toEqual({ a: 20770 * DAY_MS, b: 20798 * DAY_MS });
    expect(new Date(20770 * DAY_MS).toISOString()).toBe(
      '2026-11-13T00:00:00.000Z'
    );
  });

  it('asks for the roster of today or the day before at the oldest', async () => {
    const { badges, db } = setUp();
    await badges.getValidatorSinceByProfileIds(['a']);
    expect(VALIDATOR_ROSTER_MAX_AGE_DAYS).toBe(1);
    expect(db.findValidatingIdentities).toHaveBeenCalledWith(20797);
  });

  it('asks nothing for no identities', async () => {
    const { badges, db } = setUp();
    await expect(badges.getValidatorSinceByProfileIds([null])).resolves.toEqual(
      {}
    );
    expect(db.findValidatingIdentities).not.toHaveBeenCalled();
  });

  it('reads once a minute, sharing a read in flight', async () => {
    const { badges, db, advance } = setUp();
    await Promise.all([
      badges.getValidatorSinceByProfileIds(['a']),
      badges.getValidatorSinceByProfileIds(['b'])
    ]);
    advance(VALIDATOR_BADGES_CACHE_MS - 1);
    await badges.getValidatorSinceByProfileIds(['a']);
    expect(db.findValidatingIdentities).toHaveBeenCalledTimes(1);
    advance(1);
    await badges.getValidatorSinceByProfileIds(['a']);
    expect(db.findValidatingIdentities).toHaveBeenCalledTimes(2);
  });

  it('answers no validators for a minute when the read fails, and reports it', async () => {
    const failure = new Error('db down');
    const { badges, db, advance } = setUp(failure);

    await expect(badges.getValidatorSinceByProfileIds(['a'])).resolves.toEqual(
      {}
    );
    expect(sentryContext.captureException).toHaveBeenCalledWith(failure);
    advance(VALIDATOR_BADGES_CACHE_MS - 1);
    await badges.getValidatorSinceByProfileIds(['a']);
    expect(db.findValidatingIdentities).toHaveBeenCalledTimes(1);
    advance(1);
    await badges.getValidatorSinceByProfileIds(['a']);
    expect(db.findValidatingIdentities).toHaveBeenCalledTimes(2);
  });

  it('answers no validators without reporting while the tables are missing', async () => {
    const missing = Object.assign(new Error('no table'), {
      driverError: { code: 'ER_NO_SUCH_TABLE' }
    });
    const { badges } = setUp(missing);

    await expect(badges.getValidatorSinceByProfileIds(['a'])).resolves.toEqual(
      {}
    );
    expect(sentryContext.captureException).not.toHaveBeenCalled();
  });

  it.each([
    [
      'validator_accounts',
      'Run dbMigrationsLoop with db_schema_scope=validator-accounts'
    ],
    ['identity_chain_wallets', "Badges need the identity chain mirror's tables"]
  ])(
    'logs the missing table %s by name, with what it needs',
    async (table, hint) => {
      const missing = Object.assign(new Error('query failed'), {
        driverError: Object.assign(
          new Error(`Table 'OM6529.${table}' doesn't exist`),
          { code: 'ER_NO_SUCH_TABLE' }
        )
      });
      const { badges } = setUp(missing);
      const warn = jest.spyOn(Logger.get('ValidatorBadges'), 'warn');

      try {
        await badges.getValidatorSinceByProfileIds(['a']);

        expect(warn).toHaveBeenCalledWith(
          `[TABLE MISSING] [${table}] [ANSWERING NONE] ${hint}`
        );
      } finally {
        warn.mockRestore();
      }
    }
  );
});

describe('validatorSinceOf', () => {
  it('gives the field only for a validator', () => {
    const since = { a: 5 };
    expect(validatorSinceOf(since, 'a')).toEqual({ validator_since: 5 });
    expect(validatorSinceOf(since, 'b')).toStrictEqual({});
    expect(validatorSinceOf(since, null)).toStrictEqual({});
  });
});
