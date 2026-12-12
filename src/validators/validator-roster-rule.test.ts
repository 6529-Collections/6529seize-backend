import fc from 'fast-check';
import {
  accountOfWallet,
  admitsAt,
  DAY_MS,
  dayStartMs,
  leaseEnded,
  listedAtFix,
  RosterCandidate,
  rosterFixAt,
  ROSTER_RULE_VALUES,
  utcDayOf,
  walletOfAccount
} from './validator-roster.rule';

const WALLET = '0xabc0000000000000000000000000000000000001';
const ACCOUNT = `0x${'0'.repeat(24)}${WALLET.slice(2)}`;
const DAY = 20798; // 2026-12-11
const AT = rosterFixAt(DAY);

function aCandidate(props: Partial<RosterCandidate> = {}): RosterCandidate {
  return {
    account: ACCOUNT,
    weight: BigInt(237_747),
    keys: 1,
    flags: 1,
    authorizedMs: AT.leaseAtMs - DAY_MS,
    lastVoteMs: AT.leaseAtMs - 60_000,
    excludedUntilDay: 0,
    ...props
  };
}

describe('rosterFixAt', () => {
  it('judges the fix of day D at the slot before 22:00 UTC on day D - 1', () => {
    expect(new Date(AT.leaseAtMs).toISOString()).toBe(
      '2026-12-10T21:59:30.000Z'
    );
    expect(AT).toEqual({
      leaseAtMs: AT.leaseAtMs,
      leaseMs: 7 * DAY_MS,
      rosterDay: DAY
    });
  });

  it('is one day apart for consecutive days', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100_000 }), (day) => {
        expect(
          rosterFixAt(day + 1).leaseAtMs - rosterFixAt(day).leaseAtMs
        ).toBe(DAY_MS);
        expect(utcDayOf(rosterFixAt(day).leaseAtMs)).toBe(day - 1);
      })
    );
  });

  it('follows the rule values given', () => {
    const at = rosterFixAt(10, {
      rosterFixMs: 3_600_000,
      slotMs: 1_000,
      leaseMs: 5
    });
    expect(at).toEqual({
      leaseAtMs: 9 * DAY_MS + 3_600_000 - 1_000,
      leaseMs: 5,
      rosterDay: 10
    });
  });
});

describe('leaseEnded', () => {
  it('ends exactly when max(authorized, last vote) + lease reaches the lease time', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 2_000_000_000_000 }),
        fc.integer({ min: 0, max: 2_000_000_000_000 }),
        fc.integer({ min: -1_000, max: 1_000 }),
        (authorizedMs, lastVoteMs, offset) => {
          const leaseMs = ROSTER_RULE_VALUES.leaseMs;
          const leaseAtMs =
            Math.max(authorizedMs, lastVoteMs) + leaseMs + offset;
          expect(leaseEnded(authorizedMs, lastVoteMs, leaseAtMs, leaseMs)).toBe(
            offset >= 0
          );
        }
      )
    );
  });
});

describe('admitsAt', () => {
  const leaseMs = ROSTER_RULE_VALUES.leaseMs;

  it.each<[string, Partial<RosterCandidate>, boolean]>([
    ['a voting candidate', {}, true],
    ['zero keys', { keys: 0 }, false],
    ['zero weight', { weight: BigInt(0) }, false],
    [
      'a lease ending exactly at the lease time',
      { authorizedMs: 0, lastVoteMs: AT.leaseAtMs - leaseMs },
      false
    ],
    [
      'a lease ending one millisecond after the lease time',
      { authorizedMs: 0, lastVoteMs: AT.leaseAtMs - leaseMs + 1 },
      true
    ],
    [
      'no vote, authorized within the lease',
      { authorizedMs: AT.leaseAtMs - leaseMs + 1, lastVoteMs: 0 },
      true
    ],
    [
      'no vote, authorized a lease before',
      { authorizedMs: AT.leaseAtMs - leaseMs, lastVoteMs: 0 },
      false
    ],
    ['excluded through the day before', { excludedUntilDay: DAY - 1 }, true],
    ['excluded through the day', { excludedUntilDay: DAY }, false],
    ['excluded past the day', { excludedUntilDay: DAY + 30 }, false],
    ['an identity account', { flags: 0, account: `0x${'1'.repeat(64)}` }, true]
  ])('%s: %s', (_, props, admitted) => {
    expect(admitsAt(aCandidate(props), AT)).toBe(admitted);
  });

  it('admits exactly the candidates with keys, weight, a running lease and no exclusion', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 3 }),
        fc.bigInt({ min: BigInt(0), max: BigInt(10) }),
        fc.integer({ min: -2 * leaseMs, max: leaseMs }),
        fc.integer({ min: -2 * leaseMs, max: leaseMs }),
        fc.integer({ min: 0, max: DAY + 5 }),
        (keys, weight, authorizedOffset, voteOffset, excludedUntilDay) => {
          const candidate = aCandidate({
            keys,
            weight,
            authorizedMs: AT.leaseAtMs + authorizedOffset,
            lastVoteMs: AT.leaseAtMs + voteOffset,
            excludedUntilDay
          });
          const leaseRuns =
            Math.max(authorizedOffset, voteOffset) + leaseMs > 0;
          expect(admitsAt(candidate, AT)).toBe(
            keys > 0 &&
              weight > BigInt(0) &&
              leaseRuns &&
              excludedUntilDay < DAY
          );
        }
      )
    );
  });
});

describe('listedAtFix', () => {
  it('lists exactly the candidates authorized at or before the lease time', () => {
    fc.assert(
      fc.property(fc.integer({ min: -DAY_MS, max: DAY_MS }), (offset) => {
        const candidate = aCandidate({ authorizedMs: AT.leaseAtMs + offset });
        expect(listedAtFix(candidate, AT)).toBe(offset <= 0);
      })
    );
  });
});

describe('walletOfAccount', () => {
  it('reads an address account as its wallet', () => {
    expect(walletOfAccount(ACCOUNT, 1)).toBe(WALLET);
    expect(walletOfAccount(ACCOUNT.toUpperCase().replace('0X', '0x'), 1)).toBe(
      WALLET
    );
  });

  it('gives every 20-byte wallet back from its account word', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 20, maxLength: 20 }),
        fc.integer({ min: 0, max: 255 }),
        (bytes, flags) => {
          const wallet = `0x${Buffer.from(bytes).toString('hex')}`;
          const account = `0x${'0'.repeat(24)}${wallet.slice(2)}`;
          expect(walletOfAccount(account, flags | 1)).toBe(wallet);
        }
      )
    );
  });

  it('names no wallet for an account without the address flag', () => {
    expect(walletOfAccount(ACCOUNT, 0)).toBeNull();
    expect(walletOfAccount(ACCOUNT, 2)).toBeNull();
  });

  it('names no wallet for a word whose first 12 bytes are not zero', () => {
    expect(walletOfAccount(`0x01${ACCOUNT.slice(4)}`, 1)).toBeNull();
    expect(walletOfAccount('0x1234', 1)).toBeNull();
  });
});

describe('accountOfWallet', () => {
  it('gives a wallet its address account, lowercase', () => {
    expect(accountOfWallet(WALLET)).toBe(ACCOUNT);
    expect(accountOfWallet(WALLET.toUpperCase().replace('0X', '0x'))).toBe(
      ACCOUNT
    );
  });

  it('gives back the account word every wallet is read from', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 20, maxLength: 20 }), (bytes) => {
        const wallet = `0x${Buffer.from(bytes).toString('hex')}`;
        expect(walletOfAccount(accountOfWallet(wallet), 1)).toBe(wallet);
      })
    );
  });

  it('refuses a value that is not a wallet address', () => {
    expect(() => accountOfWallet('0x1234')).toThrow(
      'Not a wallet address: 0x1234'
    );
    expect(() => accountOfWallet(ACCOUNT)).toThrow(/Not a wallet address/);
  });
});

describe('days', () => {
  it('maps a day number to its 00:00 UTC and back', () => {
    expect(new Date(dayStartMs(DAY)).toISOString()).toBe(
      '2026-12-11T00:00:00.000Z'
    );
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: DAY_MS - 1 }),
        (day, into) => {
          expect(utcDayOf(dayStartMs(day) + into)).toBe(day);
        }
      )
    );
  });
});
