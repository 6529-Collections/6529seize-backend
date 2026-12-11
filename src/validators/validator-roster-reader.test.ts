import fc from 'fast-check';
import {
  candidateAtKey,
  keyAuthAtKey,
  keyAuthKey,
  MAX_ROSTER_CANDIDATES,
  parseCandidate,
  parseKeyAuth,
  parseKeyAuthAt,
  parseListedKeys,
  parseRoster,
  parseRosterScan,
  RosterGateway,
  rosterKey,
  validatorAuthKey,
  ValidatorRosterReader
} from './validator-roster.reader';

const ACCOUNT = `0x${'0'.repeat(24)}${'ab'.repeat(20)}`;
const KEY_ID = `0x${'cd'.repeat(32)}`;

describe('state keys', () => {
  it('appends the index or day as a big-endian u32', () => {
    expect(candidateAtKey(0)).toBe('0x0c1500000000');
    expect(candidateAtKey(370)).toBe('0x0c1500000172');
    expect(rosterKey(20798)).toBe('0x0c170000513e');
  });

  it('refuses what is not a u32', () => {
    expect(() => candidateAtKey(-1)).toThrow('u32');
    expect(() => rosterKey(2 ** 32)).toThrow('u32');
    expect(() => rosterKey(1.5)).toThrow('u32');
  });

  it("keys an account's authorization and keys by its word, and a key by its id", () => {
    expect(validatorAuthKey(ACCOUNT)).toBe(`0x0c12${ACCOUNT.slice(2)}`);
    expect(keyAuthAtKey(ACCOUNT, 0)).toBe(`0x0c14${ACCOUNT.slice(2)}00`);
    expect(keyAuthAtKey(ACCOUNT, 255)).toBe(`0x0c14${ACCOUNT.slice(2)}ff`);
    expect(keyAuthKey(KEY_ID.toUpperCase().replace('0X', '0x'))).toBe(
      `0x0c13${KEY_ID.slice(2)}`
    );
  });

  it('refuses a word that is not 32 bytes and an index that is not a u8', () => {
    expect(() => validatorAuthKey('0x1234')).toThrow('32-byte');
    expect(() => keyAuthKey(`${KEY_ID}00`)).toThrow('32-byte');
    expect(() => keyAuthAtKey(ACCOUNT, 256)).toThrow('u8');
    expect(() => keyAuthAtKey(ACCOUNT, -1)).toThrow('u8');
  });

  it('keeps every u32 apart', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 0xffff_ffff }), (n) => {
        const key = rosterKey(n);
        expect(key).toMatch(/^0x0c17[0-9a-f]{8}$/);
        expect(Number.parseInt(key.slice(6), 16)).toBe(n);
      })
    );
  });
});

describe('parsing', () => {
  it('reads a CandidateAt entry as the gateway decodes it', () => {
    expect(
      parseCandidate(0, {
        account: ACCOUNT.toUpperCase().replace('0X', '0x'),
        authorizedMs: '1794571200000',
        excludedUntilDay: 0,
        flags: 1,
        keys: 1,
        lastVoteMs: '1796985690000',
        weight: '18446744073709551615'
      })
    ).toEqual({
      account: ACCOUNT,
      authorizedMs: 1794571200000,
      excludedUntilDay: 0,
      flags: 1,
      keys: 1,
      lastVoteMs: 1796985690000,
      weight: BigInt('18446744073709551615')
    });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['a missing field', { account: undefined }, 'no field account'],
    ['a short account', { account: '0x12' }, 'account is not a 32-byte word'],
    ['a negative number', { keys: -1 }, 'keys is not a whole number'],
    ['a fraction', { keys: 1.5 }, 'keys is not a whole number'],
    ['a hex string time', { authorizedMs: '0x10' }, 'authorizedMs is not'],
    ['an unsafe time', { lastVoteMs: '9007199254740993' }, 'lastVoteMs is not'],
    ['a negative weight', { weight: -1 }, 'weight is not a whole number']
  ])('refuses %s', (_, change, message) => {
    const fields = Object.fromEntries(
      Object.entries({
        account: ACCOUNT,
        authorizedMs: '1',
        excludedUntilDay: 0,
        flags: 1,
        keys: 1,
        lastVoteMs: '1',
        weight: '1',
        ...change
      }).filter(([, value]) => value !== undefined)
    );
    expect(() => parseCandidate(7, fields)).toThrow(
      `CandidateAt[7]: ${message}`
    );
  });

  it('reads RosterScan and Roster', () => {
    expect(
      parseRosterScan({
        candidates: 371,
        finishedDay: 20798,
        next: 0,
        oldestRoster: 20792,
        scanDay: 0
      })
    ).toEqual({ candidates: 371, finishedDay: 20798, scanDay: 0 });
    expect(parseRoster(20798, { accounts: 362, keys: 392 })).toEqual({
      accounts: 362
    });
    expect(() => parseRoster(20798, { keys: 392 })).toThrow(
      'Roster[20798]: no field accounts'
    );
  });

  it("reads an account's listed keys, a listed key's id and a key's status and day", () => {
    expect(
      parseListedKeys(ACCOUNT, {
        authDay: 20797,
        authorizedMs: '1796932770000',
        keys: 1,
        listed: 2
      })
    ).toBe(2);
    expect(
      parseKeyAuthAt(ACCOUNT, 1, {
        keyId: KEY_ID.toUpperCase().replace('0X', '0x')
      })
    ).toBe(KEY_ID);
    expect(
      parseKeyAuth(KEY_ID, {
        account: ACCOUNT,
        changedDay: 20405,
        index: 0,
        share: 10000,
        status: 1
      })
    ).toEqual({ status: 1, changedDay: 20405 });
  });

  it('refuses a key record without its fields', () => {
    expect(() => parseListedKeys(ACCOUNT, { keys: 1 })).toThrow(
      `ValidatorAuth[${ACCOUNT}]: no field listed`
    );
    expect(() => parseKeyAuthAt(ACCOUNT, 3, { keyId: '0x12' })).toThrow(
      `KeyAuthAt[${ACCOUNT}, 3]: keyId is not a 32-byte word`
    );
    expect(() => parseKeyAuth(KEY_ID, { status: 1 })).toThrow(
      `KeyAuth[${KEY_ID}]: no field changedDay`
    );
  });
});

describe('ValidatorRosterReader', () => {
  function gatewayOf(state: Map<string, Record<string, unknown> | null>) {
    let inFlight = 0;
    const gateway = {
      maxInFlight: 0,
      getHead: jest.fn(),
      getState: jest.fn(async (key: string) => {
        inFlight++;
        gateway.maxInFlight = Math.max(gateway.maxInFlight, inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight--;
        return { key, valueFields: state.get(key) ?? null };
      })
    };
    return gateway;
  }

  const pin = { height: 42, network: '0xabc' };

  it('reads every candidate in order, a few at a time, at the pin', async () => {
    const state = new Map<string, Record<string, unknown> | null>();
    for (let i = 0; i < 20; i++) {
      state.set(candidateAtKey(i), {
        account: `0x${i.toString(16).padStart(64, '0')}`,
        authorizedMs: '1',
        excludedUntilDay: 0,
        flags: 1,
        keys: 1,
        lastVoteMs: '1',
        weight: '1'
      });
    }
    const gateway = gatewayOf(state);
    const reader = new ValidatorRosterReader(
      gateway as unknown as RosterGateway,
      4
    );

    const candidates = await reader.readCandidates(20, pin);

    expect(candidates.map((it) => BigInt(it.account))).toEqual(
      Array.from({ length: 20 }, (_, i) => BigInt(i))
    );
    expect(gateway.maxInFlight).toBe(4);
    expect(gateway.getState).toHaveBeenCalledTimes(20);
    for (const call of gateway.getState.mock.calls as unknown[][]) {
      expect(call[1]).toEqual({ height: 42, network: '0xabc' });
    }
  });

  it('reads no candidate of an empty list', async () => {
    const gateway = gatewayOf(new Map());
    const reader = new ValidatorRosterReader(
      gateway as unknown as RosterGateway
    );
    await expect(reader.readCandidates(0, pin)).resolves.toEqual([]);
    expect(gateway.getState).not.toHaveBeenCalled();
  });

  it('refuses a candidate count far above any real list, before any read', async () => {
    const gateway = gatewayOf(new Map());
    const reader = new ValidatorRosterReader(
      gateway as unknown as RosterGateway
    );
    await expect(
      reader.readCandidates(MAX_ROSTER_CANDIDATES + 1, pin)
    ).rejects.toThrow(RangeError);
    expect(gateway.getState).not.toHaveBeenCalled();
  });

  it('reads an absent RosterScan as all zero and an absent Roster as none', async () => {
    const reader = new ValidatorRosterReader(
      gatewayOf(new Map()) as unknown as RosterGateway
    );
    await expect(reader.readScan(pin)).resolves.toEqual({
      candidates: 0,
      finishedDay: 0,
      scanDay: 0
    });
    await expect(reader.readRoster(5, pin)).resolves.toBeNull();
  });

  describe('readNamedDays', () => {
    const NAMED = 1;
    const DROPPED = 2;

    function accountOf(n: number): string {
      return `0x${n.toString(16).padStart(64, '0')}`;
    }

    function keyIdOf(n: number, i: number): string {
      return `0x${'e'.repeat(56)}${(n * 256 + i).toString(16).padStart(8, '0')}`;
    }

    /** Each account's keys, in KeyAuthAt order: [status, changedDay]. */
    function keysState(
      keysByAccount: Map<string, [number, number][]>
    ): Map<string, Record<string, unknown> | null> {
      const state = new Map<string, Record<string, unknown> | null>();
      let n = 0;
      for (const [account, keys] of Array.from(keysByAccount)) {
        state.set(validatorAuthKey(account), {
          keys: keys.filter(([status]) => status === NAMED).length,
          listed: keys.length
        });
        keys.forEach(([status, changedDay], i) => {
          const keyId = keyIdOf(n, i);
          state.set(keyAuthAtKey(account, i), { keyId });
          state.set(keyAuthKey(keyId), {
            account,
            changedDay,
            index: i,
            share: 10000,
            status
          });
        });
        n++;
      }
      return state;
    }

    it('gives the day of the NAMED key, not that of a DROPPED one', async () => {
      const account = accountOf(1);
      const reader = new ValidatorRosterReader(
        gatewayOf(
          keysState(
            new Map([
              [
                account,
                [
                  [NAMED, 20405],
                  [DROPPED, 20300]
                ]
              ]
            ])
          )
        ) as unknown as RosterGateway
      );

      await expect(reader.readNamedDays([account], pin)).resolves.toEqual(
        new Map([[account, 20405]])
      );
    });

    it('gives the smallest day among NAMED keys', async () => {
      const account = accountOf(1);
      const reader = new ValidatorRosterReader(
        gatewayOf(
          keysState(
            new Map([
              [
                account,
                [
                  [NAMED, 20700],
                  [DROPPED, 20100],
                  [NAMED, 20500]
                ]
              ]
            ])
          )
        ) as unknown as RosterGateway
      );

      await expect(reader.readNamedDays([account], pin)).resolves.toEqual(
        new Map([[account, 20500]])
      );
    });

    it('gives the smallest day among NAMED keys when a later one comes last', async () => {
      const account = accountOf(1);
      const reader = new ValidatorRosterReader(
        gatewayOf(
          keysState(
            new Map([
              [
                account,
                [
                  [NAMED, 20500],
                  [NAMED, 20700]
                ]
              ]
            ])
          )
        ) as unknown as RosterGateway
      );

      await expect(reader.readNamedDays([account], pin)).resolves.toEqual(
        new Map([[account, 20500]])
      );
    });

    it('gives null for an account whose listed keys are all dropped', async () => {
      const dropped = accountOf(1);
      const empty = accountOf(2);
      const reader = new ValidatorRosterReader(
        gatewayOf(
          keysState(
            new Map<string, [number, number][]>([
              [dropped, [[DROPPED, 20300]]],
              [empty, []]
            ])
          )
        ) as unknown as RosterGateway
      );

      await expect(
        reader.readNamedDays([dropped, empty], pin)
      ).resolves.toEqual(
        new Map([
          [dropped, null],
          [empty, null]
        ])
      );
    });

    it('reads every account at the pin, a few accounts at a time', async () => {
      const keysByAccount = new Map<string, [number, number][]>();
      for (let n = 0; n < 12; n++) {
        keysByAccount.set(accountOf(n), [
          [DROPPED, 20000],
          [NAMED, 20400 + n]
        ]);
      }
      const gateway = gatewayOf(keysState(keysByAccount));
      const reader = new ValidatorRosterReader(
        gateway as unknown as RosterGateway,
        4
      );

      const days = await reader.readNamedDays(
        Array.from(keysByAccount.keys()),
        pin
      );

      expect(Array.from(days.values())).toEqual(
        Array.from({ length: 12 }, (_, n) => 20400 + n)
      );
      // ValidatorAuth, then KeyAuthAt and KeyAuth for each of two keys.
      expect(gateway.getState).toHaveBeenCalledTimes(12 * 5);
      expect(gateway.maxInFlight).toBe(4);
      for (const call of gateway.getState.mock.calls as unknown[][]) {
        expect(call[1]).toEqual({ height: 42, network: '0xabc' });
      }
    });

    it('reads nothing for no accounts', async () => {
      const gateway = gatewayOf(new Map());
      const reader = new ValidatorRosterReader(
        gateway as unknown as RosterGateway
      );
      await expect(reader.readNamedDays([], pin)).resolves.toEqual(new Map());
      expect(gateway.getState).not.toHaveBeenCalled();
    });

    it.each<[string, (state: Map<string, unknown>) => void, string]>([
      [
        'its ValidatorAuth',
        (state) => state.delete(validatorAuthKey(accountOf(1))),
        `ValidatorAuth[${accountOf(1)}] is absent at height 42`
      ],
      [
        'a listed KeyAuthAt entry',
        (state) => state.delete(keyAuthAtKey(accountOf(1), 1)),
        `KeyAuthAt[${accountOf(1)}, 1] is absent in a list of 2 at height 42`
      ],
      [
        "a listed key's KeyAuth",
        (state) => state.delete(keyAuthKey(keyIdOf(0, 0))),
        `KeyAuth[${keyIdOf(0, 0)}] of ${accountOf(1)} is absent at height 42`
      ]
    ])('fails when %s is absent', async (_, remove, message) => {
      const state = keysState(
        new Map<string, [number, number][]>([
          [
            accountOf(1),
            [
              [NAMED, 20405],
              [NAMED, 20406]
            ]
          ]
        ])
      );
      remove(state);
      const reader = new ValidatorRosterReader(
        gatewayOf(state) as unknown as RosterGateway
      );

      await expect(reader.readNamedDays([accountOf(1)], pin)).rejects.toThrow(
        message
      );
    });
  });

  it('pins at the head finalized height, read afresh', async () => {
    const gateway = {
      getHead: jest
        .fn()
        .mockResolvedValue({ finalizedHeight: 77, network: '0xn' }),
      getState: jest.fn()
    };
    const reader = new ValidatorRosterReader(
      gateway as unknown as RosterGateway
    );
    await expect(reader.pin()).resolves.toEqual({ height: 77, network: '0xn' });
    expect(gateway.getHead).toHaveBeenCalledWith(true);
  });
});
